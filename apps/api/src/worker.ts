import {
  formatEventDate,
  formatSeatLabel,
  type Reservation,
} from "@pas/shared";
import type { BookingService } from "./booking";
import type { EventCatalog } from "./catalog";
import type { AppConfig } from "./config";
import { type JobQueue, type JobRecord, REFUND_POINTS_TASK, SEND_TICKET_EMAIL_TASK } from "./jobs";
import { LoyaltyThrottledError, type LoyaltyService } from "./loyalty";
import { LoyaltyUnavailableError } from "./errors";
import { MailDeliveryError, type Mailer, type TicketMail } from "./mail";
import { CircuitBreaker, CircuitOpenError, withRetry } from "./resilience";
import { SEND_WAITLIST_OFFER_TASK, type WaitlistOffer, type WaitlistService } from "./waitlist";

interface WorkerDependencies {
  queue: JobQueue;
  bookings: BookingService;
  catalog: EventCatalog;
  mailer: Mailer;
  breaker: CircuitBreaker;
  loyalty: LoyaltyService;
  /** Etap IV: oferty miejsc z listy oczekujących. */
  waitlist?: WaitlistService;
  config: AppConfig;
  clock: () => number;
}

export interface WorkerSnapshot {
  enabled: boolean;
  lastRunAt: string | null;
  processed: number;
  failed: number;
  dlq: number;
  lastError: string | null;
}

/**
 * Worker kolejki: claim → praca → ack. Ack jest po wysyłce, więc job
 * nie zginie. Powtórka jest bezpieczna, bo dostawca dostaje ten sam
 * Idempotency-Key (job.id).
 */
export class TicketMailWorker {
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  private lastRunAt: string | null = null;
  private processed = 0;
  private failed = 0;
  private dlq = 0;
  private lastError: string | null = null;

  constructor(private readonly dependencies: WorkerDependencies) {}

  start(): void {
    if (this.timer || !this.dependencies.config.worker.enabled) return;

    this.timer = setInterval(() => {
      void this.tick();
    }, this.dependencies.config.worker.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.current;
  }

  /** Jedno przejście pętli — używane też bezpośrednio w testach. */
  async runOnce(): Promise<boolean> {
    const { queue, config } = this.dependencies;
    const job = queue.claim(config.worker.leaseMs);
    if (!job) return false;

    this.lastRunAt = new Date(this.dependencies.clock()).toISOString();

    try {
      if (job.task === REFUND_POINTS_TASK) {
        // Zaległy zwrot punktów: tylko Voucherify, bez maila. Błąd idzie do wspólnej
        // obsługi niżej — backoff, czekanie na limit wywołań albo DLQ w /lab.
        const refund = readRefundInput(job);
        await this.dependencies.loyalty.awardPoints(refund.email, refund.points);
        queue.ack(job.id);
        this.processed += 1;
        return true;
      }
      if (job.task === SEND_WAITLIST_OFFER_TASK) {
        await this.sendWaitlistOffer(job);
        queue.ack(job.id);
        this.processed += 1;
        return true;
      }
      if (job.task !== SEND_TICKET_EMAIL_TASK) {
        throw new UnsupportedJobError(`Nieznane zadanie: ${job.task}`);
      }
      // Mail wysłany w poprzedniej próbie (job wrócił tylko po punkty): nie wysyłamy drugi raz.
      // Gdyby proces padł między wysyłką a zapisem znacznika, Resend i tak zdeduplikuje
      // powtórkę po Idempotency-Key = job.id.
      const mailSent = job.input.mailSentAt !== undefined;

      // Punkty najpierw (III.A2: saldo z punktami za zakup najpóźniej 15 s po zapłacie) —
      // wolny albo niedostępny Resend (timeouty, retry) nie może opóźniać naliczenia.
      // Błąd punktów nie blokuje maila: zapamiętujemy go i zgłaszamy po wysyłce.
      let pointsError: unknown = null;
      try {
        await this.awardPoints(job);
      } catch (error) {
        pointsError = error;
      }

      let mailError: unknown = null;
      if (!mailSent) {
        const message = this.compose(job);
        try {
          await withRetry(
            () => this.dependencies.breaker.fire(() => this.dependencies.mailer.send(message, job.id)),
            {
              attempts: config.mail.retryAttempts,
              baseDelayMs: config.mail.retryBaseDelayMs,
              shouldRetry: (error) =>
                !(error instanceof CircuitOpenError) &&
                (!(error instanceof MailDeliveryError) || error.retryable),
              onRetry: (error) => {
                this.lastError = error instanceof Error ? error.message : String(error);
              },
            },
          );
          queue.patchInput(job.id, { mailSentAt: new Date(this.dependencies.clock()).toISOString() });
        } catch (error) {
          mailError = error;
        }
      }

      // Punkty mają pierwszeństwo: gdy Voucherify padł, job wraca z odroczeniem (bez
      // zużywania prób), a mail — już wysłany i oznaczony — nie pójdzie drugi raz.
      // Trwały błąd adresu (bounced, 403 Sandboxa) nigdy nie odbiera klientowi punktów.
      if (pointsError) throw pointsError;
      if (mailError) throw mailError;

      queue.ack(job.id);
      this.processed += 1;
      return true;
    } catch (error) {
      const permanent =
        error instanceof MailDeliveryError && !error.retryable
          ? true
          : error instanceof MissingReservationError || error instanceof UnsupportedJobError;
      const deferMs = this.loyaltyDeferMs(job, error);
      const result = queue.fail(job.id, error, {
        maxAttempts: config.worker.maxAttempts,
        baseBackoffMs: config.worker.baseBackoffMs,
        maxBackoffMs: config.worker.maxBackoffMs,
        permanent,
        ...(deferMs !== null ? { deferMs } : {}),
      });

      this.failed += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      if (result === "dlq") this.dlq += 1;
      return true;
    }
  }

  snapshot(): WorkerSnapshot {
    return {
      enabled: this.dependencies.config.worker.enabled,
      lastRunAt: this.lastRunAt,
      processed: this.processed,
      failed: this.failed,
      dlq: this.dlq,
      lastError: this.lastError,
    };
  }

  /**
   * Voucherify niedostępny (awaria, 401/5xx, timeout, otwarty bezpiecznik, limit): punkty
   * czekają na zależność, a nie lądują w DLQ po kilku szybkich próbach. Zwraca czas do
   * następnej próby albo null (zwykły błąd — liczony do `maxAttempts`).
   *
   * - limit (budżet albo 429): dokładnie tyle, ile kazał czekać (`Retry-After`),
   * - awaria: odstęp rośnie z czasem życia joba (połowa dotychczasowego czekania,
   *   od `loyaltyRetryBaseMs` do `loyaltyRetryMaxMs`) — bez licznika w bazie,
   * - po `loyaltyRetryHorizonMs` od utworzenia joba: null, więc zwykłe próby i w końcu DLQ
   *   (np. usunięta kampania nie może wisieć w kolejce w nieskończoność).
   */
  private loyaltyDeferMs(job: JobRecord, error: unknown): number | null {
    if (!(error instanceof LoyaltyUnavailableError)) return null;
    const { worker } = this.dependencies.config;
    const age = Math.max(0, this.dependencies.clock() - Date.parse(job.createdAt));
    if (age >= worker.loyaltyRetryHorizonMs) return null;
    if (error.cause instanceof LoyaltyThrottledError) return (error.retryAfter ?? 60) * 1000;
    return Math.min(worker.loyaltyRetryMaxMs, Math.max(worker.loyaltyRetryBaseMs, Math.round(age / 2)));
  }

  /**
   * Etap IV, karta C: mail z ofertą miejsca. Oferta, która już nie jest ważna (osoba się
   * wypisała, minął czas, kupiła), nie dostaje maila. Trwały błąd wysyłki (zły adres)
   * oznacza mail jako niedoręczony — oferta od razu przechodzi do następnej osoby.
   * Odbicie zgłoszone później przez Resend obsługuje webhook `email.bounced`.
   */
  private async sendWaitlistOffer(job: JobRecord): Promise<void> {
    const { waitlist, config } = this.dependencies;
    const waitlistId = typeof job.input.waitlistId === "string" ? job.input.waitlistId : "";
    if (!waitlist || !waitlistId) throw new UnsupportedJobError("Job oferty bez waitlistId.");
    if (job.input.mailSentAt !== undefined) return;

    const offer = waitlist.offerFor(waitlistId);
    if (!offer) return;

    // Bez Resenda (dev, testy) nikt nie przyśle webhooka o odbiciu — adres testowy
    // bounced@resend.dev zachowuje się wtedy tak, jak w Resendzie: mail nie dochodzi.
    if (!config.resend.apiKey && BOUNCED_TEST_ADDRESS.test(offer.email)) {
      waitlist.markBounced({ waitlistId });
      return;
    }

    const message = this.composeOffer(offer);
    try {
      const result = await withRetry(
        () => this.dependencies.breaker.fire(() => this.dependencies.mailer.send(message, job.id)),
        {
          attempts: config.mail.retryAttempts,
          baseDelayMs: config.mail.retryBaseDelayMs,
          shouldRetry: (error) =>
            !(error instanceof CircuitOpenError) &&
            (!(error instanceof MailDeliveryError) || error.retryable),
          onRetry: (error) => {
            this.lastError = error instanceof Error ? error.message : String(error);
          },
        },
      );
      waitlist.recordOfferMail(waitlistId, result.id);
      this.dependencies.queue.patchInput(job.id, { mailSentAt: new Date(this.dependencies.clock()).toISOString() });
    } catch (error) {
      if (error instanceof MailDeliveryError && !error.retryable) {
        waitlist.markBounced({ waitlistId });
      }
      throw error;
    }
  }

  private composeOffer(offer: WaitlistOffer): TicketMail {
    const event = this.dependencies.catalog.getEvent(offer.eventId);
    if (!event) throw new MissingReservationError("Wydarzenie z oferty już nie istnieje.");
    const base = this.dependencies.config.payments.publicUrl.replace(/\/+$/, "");
    return buildWaitlistOfferMail(offer, {
      relation: event.relation,
      date: formatEventDate(event.date),
      departureTime: event.departureTime,
      seatLabel: formatSeatLabel(offer.seatId),
      amount: event.price,
      paymentUrl: `${base}/reservations/${encodeURIComponent(offer.reservationId)}`,
    });
  }

  /** Naliczanie punktów jest idempotentne: znacznik w bazie i ponowna próba joba. */
  private async awardPoints(job: JobRecord): Promise<void> {
    const reservationId =
      typeof job.input.reservationId === "string" ? job.input.reservationId : "";
    if (!reservationId) return;
    const pending = this.dependencies.bookings.pendingPointsAward(reservationId);
    if (!pending) return;
    await this.dependencies.loyalty.awardPoints(pending.email, pending.points);
    this.dependencies.bookings.markPointsAwarded(reservationId);
  }

  private compose(job: JobRecord): TicketMail {
    const reservationId =
      typeof job.input.reservationId === "string" ? job.input.reservationId : "";
    if (!reservationId) throw new MissingReservationError("Job bez reservationId.");

    const reservation = this.dependencies.bookings.getReservation(reservationId);
    if (!reservation) throw new MissingReservationError("Rezerwacja z joba już nie istnieje.");
    if (!reservation.code) throw new MissingReservationError("Rezerwacja nie ma jeszcze kodu biletu.");

    const event = this.dependencies.catalog.getEvent(reservation.eventId);
    if (!event) throw new MissingReservationError("Kurs z rezerwacji już nie istnieje.");

    const status = this.dependencies.bookings.getStatus(reservationId);

    return buildTicketMail(reservation, {
      relation: event.relation,
      date: formatEventDate(event.date),
      departureTime: event.departureTime,
      seatLabel: formatSeatLabel(reservation.seatId),
      pointsUsed: status.pointsUsed,
      // Job powstaje dopiero po opłaceniu, więc pole jest; `?? 0` tylko dla typu.
      pointsEarned: status.pointsEarned ?? 0,
    });
  }

  private async tick(): Promise<void> {
    if (this.current) return;

    this.current = this.drain().finally(() => {
      this.current = null;
    });
    await this.current;
  }

  private async drain(): Promise<void> {
    for (let processed = 0; processed < 20; processed += 1) {
      const hadJob = await this.runOnce();
      if (!hadJob) return;
    }
  }
}

class MissingReservationError extends Error {}

/** Adres testowy Resenda, na który mail nigdy nie dochodzi (także z etykietą po +). */
const BOUNCED_TEST_ADDRESS = /^bounced(\+[^@]*)?@resend\.dev$/i;

/** Godzina w strefie sklepu — do kiedy miejsce czeka. */
function formatWarsawTime(iso: string): string {
  return new Intl.DateTimeFormat("pl-PL", {
    timeZone: "Europe/Warsaw",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(iso));
}

export function buildWaitlistOfferMail(
  offer: WaitlistOffer,
  details: {
    relation: string;
    date: string;
    departureTime: string;
    seatLabel: string;
    amount: number;
    paymentUrl: string;
  },
): TicketMail {
  const until = formatWarsawTime(offer.offerExpiresAt);
  return {
    to: offer.email,
    reservationId: offer.reservationId,
    tags: { waitlist_id: offer.waitlistId.replace(/[^A-Za-z0-9_-]/g, "") },
    subject: `Zwolniło się miejsce: ${details.relation} — czeka do ${until}`,
    text: [
      `Dzień dobry, ${offer.customerName}!`,
      "",
      "Na kursie, na który czekasz, zwolniło się miejsce. Zarezerwowaliśmy je dla Ciebie.",
      "",
      `Kurs: ${details.relation}`,
      `Data: ${details.date}`,
      `Odjazd: ${details.departureTime}`,
      `Miejsce: ${details.seatLabel}`,
      `Cena: ${formatPln(details.amount)} (możesz zapłacić częściowo punktami)`,
      "",
      `Miejsce czeka na Ciebie do ${until} (czas polski).`,
      `Zapłać tutaj: ${details.paymentUrl}`,
      "",
      "Jeśli nie zapłacisz do tej godziny, miejsce dostanie następna osoba z listy.",
      "",
      "PAS / Kasa biletowa",
    ].join("\n"),
  };
}

/** Wejście joba zwrotu punktów; zły kształt to błąd trwały (od razu DLQ, bez prób). */
function readRefundInput(job: JobRecord): { email: string; points: number } {
  const { email, points } = job.input;
  if (typeof email !== "string" || !email || !Number.isSafeInteger(points) || (points as number) <= 0) {
    throw new UnsupportedJobError("Job zwrotu punktów bez poprawnego e-maila lub liczby punktów.");
  }
  return { email, points: points as number };
}

class UnsupportedJobError extends Error {}

export function buildTicketMail(
  reservation: Reservation,
  details: {
    relation: string;
    date: string;
    departureTime: string;
    seatLabel: string;
    pointsUsed?: number;
    pointsEarned?: number;
  },
): TicketMail {
  const pointsUsed = details.pointsUsed ?? 0;
  const pointsEarned = details.pointsEarned ?? 0;
  const paidByCard = Math.max(0, reservation.amount - pointsUsed);
  const summary = [
    `Zapłacono kartą: ${formatPln(paidByCard)}`,
    `Zapłacono punktami: ${pointsUsed} pkt (${formatPln(pointsUsed)})`,
    `Punkty za ten zakup: ${pointsEarned} pkt`,
  ];

  return {
    to: reservation.email,
    reservationId: reservation.id,
    subject: `Twój bilet ${reservation.code} — ${details.relation}`,
    text: [
      `Dzień dobry, ${reservation.customerName}!`,
      "",
      "Dziękujemy za płatność — Twój bilet jest gotowy.",
      "",
      `Kurs: ${details.relation}`,
      `Data: ${details.date}`,
      `Odjazd: ${details.departureTime}`,
      `Miejsce: ${details.seatLabel}`,
      `Kod biletu: ${reservation.code}`,
      "",
      "Podsumowanie zakupu:",
      ...summary,
      "",
      `Saldo punktów sprawdzisz na stronie biletu i w aplikacji.`,
      "",
      "Bilet jest ważny niezależnie od tego, czy e-mail dotrze od razu — potwierdzenie wysyłamy w tle.",
      "",
      "Do zobaczenia na peronie!",
      "PAS / Kasa biletowa",
    ].join("\n"),
  };
}

/** 1 punkt = 1 grosz; kwoty w mailu pokazujemy w złotych. */
function formatPln(grosze: number): string {
  return `${(grosze / 100).toFixed(2).replace(".", ",")} zł`;
}
