import { randomInt, randomUUID } from "node:crypto";
import {
  isReservationActive,
  type CreateReservationInput,
  type PaymentStatus,
  type Reservation,
  type ReservationDetailsResponse,
  type ReservationStatusResponse,
} from "@pas/shared";
import type { EventCatalog } from "./catalog";
import { type Db, transaction } from "./db";
import {
  EventOrSeatNotFoundError,
  PaymentRequiredError,
  ReservationExpiredError,
  ReservationNotFoundError,
  ReservationPaidError,
  SeatUnavailableError,
} from "./errors";
import type { JobQueue } from "./jobs";

interface ReservationRow {
  id: string;
  event_id: string;
  seat_id: string;
  customer_name: string;
  email: string;
  created_at: string;
  expires_at: string;
  status: Reservation["status"];
  code: string | null;
  amount: number;
  paid_session_id: string | null;
  points_used: number;
  points_earned: number;
  points_awarded_at: string | null;
}

interface SessionRow {
  amount: number;
  points_used: number;
  points_refunded_at: string | null;
}

const CODE_ALPHABET ="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** `created: false` — powtórka identycznego requestu dostała istniejącą rezerwację. */
export interface CreateReservationResult {
  reservation: Reservation;
  created: boolean;
}

/** E-mail do porównania: bez spacji na brzegach, małymi literami (tak też go zapisujemy). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Imię do porównania: bez spacji na brzegach, ciągi białych znaków zwinięte do jednej spacji, NFC. */
export function normalizeName(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ");
}

/**
 * „Ten sam klient” przy powtórce rezerwacji: zgodne OBA pola po normalizacji.
 * Sam e-mail nie wystarcza — prowadzący wysyła identyczny request, a ścisła zgodność
 * utrudnia przejęcie cudzej rezerwacji (i jej `reservationId`) po samym adresie.
 * Wielkość liter w imieniu ma znaczenie: „jan” i „Jan” to dwa różne requesty.
 */
function sameCustomer(row: ReservationRow, input: CreateReservationInput): boolean {
  return (
    normalizeEmail(row.email) === normalizeEmail(input.email) &&
    normalizeName(row.customer_name) === normalizeName(input.customerName)
  );
}

export interface PurchaseResult {
  code: string;
  reservation: Reservation;
  duplicate: boolean;
}

/** Płatność z webhooka. `paidAt` to czas zdarzenia u Stripe'a, nie chwila dostarczenia. */
export interface PaymentConfirmation {
  reservationId: string;
  sessionId: string;
  amount: number;
  currency: string;
  paidAt: number;
}

/**
 * Wynik zaksięgowania płatności. `refund` znaczy, że pieniądze przyszły,
 * ale biletu nie wydamy — trzeba je oddać.
 */
export type PaymentOutcome =
  | { kind: "paid"; code: string }
  | { kind: "duplicate"; code: string }
  | {
      kind: "refund";
      reason:
        | "unknown_reservation"
        | "already_paid"
        | "amount_mismatch"
        | "late_payment"
        | "seat_taken"
        // Punkty tej sesji już wróciły na kartę (sesja wygasła albo została zastąpiona),
        // więc wydanie biletu ze zniżką oznaczałoby darmowe punkty.
        | "points_returned";
    };

const CLIENT_STATUS: Record<Reservation["status"], PaymentStatus> = {
  active: "held",
  purchased: "paid",
  expired: "expired",
};

export interface ReservationStats {
  active: number;
  purchased: number;
  expired: number;
  total: number;
}

export class BookingService {
  /**
   * Etap IV: wołane w tej samej transakcji co każde wygaszenie rezerwacji — zwolnione
   * miejsce od razu trafia do pierwszej osoby z listy oczekujących, zanim ktokolwiek
   * inny zdąży je zarezerwować.
   */
  private afterExpire: ((nowIso: string) => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly catalog: EventCatalog,
    private readonly jobs: JobQueue,
    private readonly ttlMs: number,
    private readonly clock: () => number,
  ) {}

  setAfterExpireHook(hook: ((nowIso: string) => void) | null): void {
    this.afterExpire = hook;
  }

  /**
   * Rezerwacja miejsca, idempotentna względem identycznego requestu (kryterium B1).
   *
   * - Miejsce wolne → nowa rezerwacja (`created: true`).
   * - Miejsce trzyma WAŻNA, nieopłacona rezerwacja tego samego klienta — ten sam
   *   `eventId`, `seatId`, e-mail i imię po normalizacji (`sameCustomer`) → zwracamy
   *   tę samą rezerwację bez zmian: ten sam `id`, `expiresAt` (TTL się nie przedłuża)
   *   i `amount` (`created: false`).
   * - Każdy inny przypadek zajętego miejsca → 409: inny klient, ten sam e-mail
   *   z innym imieniem, a także opłacona rezerwacja tego samego klienta (bilet
   *   już jest — druga rezerwacja tego miejsca byłaby fałszywą obietnicą).
   *
   * Wygasła rezerwacja nie jest „tą samą”: `expireStale` gasi ją na początku
   * transakcji, więc powtórka po TTL tworzy nową, jeśli miejsce jest wolne.
   * Sprawdzenie i insert są w jednej transakcji `BEGIN IMMEDIATE`, więc równoległe
   * identyczne requesty widzą się nawzajem: pierwszy tworzy, reszta dostaje tę samą.
   */
  createReservation(input: CreateReservationInput): CreateReservationResult {
    const event = this.catalog.getEvent(input.eventId);
    if (!event || !this.catalog.getSeat(input.eventId, input.seatId)) {
      throw new EventOrSeatNotFoundError();
    }
    // Cena zamrożona w chwili rezerwacji: zmiana cennika nie ruszy już tej kwoty.
    const amount = event.price;

    const now = this.clock();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + this.ttlMs).toISOString();
    const id = randomUUID();

    return transaction(this.db, () => {
      this.expireStale(createdAt);

      const holder = this.db
        .prepare(
          `SELECT * FROM reservations
           WHERE event_id = ? AND seat_id = ? AND status IN ('active', 'purchased')
           LIMIT 1`,
        )
        .get(input.eventId, input.seatId) as unknown as ReservationRow | undefined;

      if (holder) {
        // Powtórka identycznego requestu (podwójne kliknięcie, ponowienie po zerwanym
        // połączeniu, curl 2×) dostaje tę samą rezerwację zamiast 409.
        if (holder.status === "active" && sameCustomer(holder, input)) {
          return { reservation: this.mapRow(holder), created: false };
        }
        throw new SeatUnavailableError();
      }

      try {
        this.db
          .prepare(
            `INSERT INTO reservations
               (id, event_id, seat_id, customer_name, email, created_at, expires_at, status, code, purchased_at, amount)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?)`,
          )
          .run(
            id,
            input.eventId,
            input.seatId,
            input.customerName,
            input.email,
            createdAt,
            expiresAt,
            amount,
          );
      } catch (error) {
        // Unique index na (event_id, seat_id) jest ostatnią linią obrony.
        if (String(error).includes("UNIQUE constraint failed")) throw new SeatUnavailableError();
        throw error;
      }

      return {
        reservation: {
          id,
          eventId: input.eventId,
          seatId: input.seatId,
          customerName: input.customerName,
          email: input.email,
          createdAt,
          expiresAt,
          status: "active",
          amount,
        },
        created: true,
      };
    });
  }

  /**
   * Etap I: `POST /purchase` wydawał bilet bez płatności. Od Etapu II bilet wydaje
   * tylko webhook Stripe'a. Endpoint zostaje dla zgodności: opłacona rezerwacja
   * zwraca ten sam kod (idempotencja), nieopłacona dostaje 402.
   */
  purchase(reservationId: string): PurchaseResult {
    const nowIso = new Date(this.clock()).toISOString();

    return transaction(this.db, () => {
      this.expireStale(nowIso);

      const row = this.getRow(reservationId);
      if (!row) throw new ReservationNotFoundError();
      if (row.status === "purchased" && row.code) {
        return { code: row.code, reservation: this.mapRow(row), duplicate: true };
      }
      if (row.status === "expired") throw new ReservationExpiredError();
      throw new PaymentRequiredError();
    });
  }

  /** Sprawdza, czy rezerwację można teraz opłacić. Zwraca ją, jeśli tak. */
  assertPayable(reservationId: string): Reservation {
    const nowIso = new Date(this.clock()).toISOString();

    return transaction(this.db, () => {
      this.expireStale(nowIso);

      const row = this.getRow(reservationId);
      if (!row) throw new ReservationNotFoundError();
      if (row.status === "purchased") throw new ReservationPaidError();
      if (row.status === "expired") throw new ReservationExpiredError();
      return this.mapRow(row);
    });
  }

  /**
   * `GET /api/reservations/:id` — stan widziany przez klienta po powrocie ze Stripe'a.
   *
   * - `pointsUsed`: po opłaceniu — punkty wydane na zakup; wcześniej — punkty pobrane
   *   z karty na sesje płatności tej rezerwacji i jeszcze niezwrócone (zgadza się
   *   ze spadkiem salda w Voucherify; po zwrocie punktów wraca do 0).
   * - `pointsEarned`: tylko po opłaceniu (CONTRACT.md §11.2).
   */
  getStatus(reservationId: string): ReservationStatusResponse {
    const nowIso = new Date(this.clock()).toISOString();

    return transaction(this.db, () => {
      this.expireStale(nowIso);

      const row = this.getRow(reservationId);
      if (!row) throw new ReservationNotFoundError();
      const base = {
        status: CLIENT_STATUS[row.status],
        amount: row.amount,
        expiresAt: row.expires_at,
      };
      if (row.status === "purchased" && row.code) {
        return { ...base, pointsUsed: row.points_used, pointsEarned: row.points_earned, code: row.code };
      }
      return { ...base, pointsUsed: this.pointsHeld(row.id) };
    });
  }

  /**
   * Etap IV: `GET /api/reservations/:id/details` — wszystko, czego potrzebuje ekran
   * płatności otwarty z linku w mailu (bez stanu zapisanego w przeglądarce).
   */
  getDetails(reservationId: string): ReservationDetailsResponse {
    const nowIso = new Date(this.clock()).toISOString();
    return transaction(this.db, () => {
      this.expireStale(nowIso);
      const row = this.getRow(reservationId);
      if (!row) throw new ReservationNotFoundError();
      return {
        reservationId: row.id,
        eventId: row.event_id,
        seatId: row.seat_id,
        customerName: row.customer_name,
        email: row.email,
        expiresAt: row.expires_at,
        amount: row.amount,
        status: CLIENT_STATUS[row.status],
      };
    });
  }

  /**
   * Księguje płatność z webhooka w jednej transakcji: status, kod biletu i job e-mail.
   * O tym, czy klient zdążył, decyduje czas płatności u Stripe'a. Webhook może
   * dojść po `expiresAt`, choć klient zapłacił przed nim — wtedy bilet się należy,
   * o ile nikt w międzyczasie nie zajął miejsca.
   */
  confirmPayment(payment: PaymentConfirmation): PaymentOutcome {
    const now = this.clock();
    const nowIso = new Date(now).toISOString();

    return transaction(this.db, () => {
      this.expireStale(nowIso);

      const row = this.getRow(payment.reservationId);
      if (!row) return { kind: "refund", reason: "unknown_reservation" };

      if (row.status === "purchased" && row.code) {
        // Ta sama sesja drugi raz to powtórka. Inna sesja to druga zapłata za to samo miejsce.
        return row.paid_session_id === payment.sessionId
          ? { kind: "duplicate", code: row.code }
          : { kind: "refund", reason: "already_paid" };
      }

      // Kwota, którą klient faktycznie zapłacił kartą, jest w sesji: mogła być
      // pomniejszona o punkty. Bez sesji (stara baza) zostaje kwota rezerwacji.
      const session = this.getSession(payment.sessionId);
      const charged = session?.amount ?? row.amount;
      const pointsUsed = session?.points_used ?? 0;

      // Ta sama transakcja (BEGIN IMMEDIATE) co rezerwacja zwrotu punktów w CheckoutService:
      // albo punkty wróciły i płatność idzie do zwrotu, albo bilet jest wydany i punktów
      // tej sesji nikt już nie odda.
      if (session && session.points_used > 0 && session.points_refunded_at) {
        return { kind: "refund", reason: "points_returned" };
      }

      if (payment.amount !== charged || payment.currency.toLowerCase() !== "pln") {
        return { kind: "refund", reason: "amount_mismatch" };
      }

      if (payment.paidAt >= Date.parse(row.expires_at)) {
        return { kind: "refund", reason: "late_payment" };
      }

      // 10 punktów za każdy pełny złoty zapłacony kartą (po odjęciu punktów).
      const pointsEarned = Math.floor(charged / 100) * 10;

      const code = this.generateCode();
      try {
        this.db
          .prepare(
            `UPDATE reservations
             SET status = 'purchased', code = ?, purchased_at = ?, paid_session_id = ?,
                 points_used = ?, points_earned = ?
             WHERE id = ? AND status IN ('active', 'expired')`,
          )
          .run(code, nowIso, payment.sessionId, pointsUsed, pointsEarned, payment.reservationId);
      } catch (error) {
        // Rezerwacja wygasła leniwie, a ktoś w tym czasie zajął miejsce.
        if (String(error).includes("UNIQUE constraint failed")) {
          return { kind: "refund", reason: "seat_taken" };
        }
        throw error;
      }

      // Jeden job na zakup: e-mail i naliczenie punktów robi worker (E06), więc
      // webhook nie czeka na Voucherify, a powtórka joba nie dubluje punktów.
      this.jobs.enqueue("send-ticket-email", { reservationId: payment.reservationId }, { now });
      return { kind: "paid", code };
    });
  }

  getReservation(reservationId: string): Reservation | null {
    const row = this.getRow(reservationId);
    return row ? this.mapRow(row) : null;
  }

  /**
   * Ile punktów trzeba jeszcze dopisać klientowi. `null` = nie ma czego robić:
   * zakup nieopłacony, 0 punktów albo już naliczone. Dzięki znacznikowi job
   * e-mail może być powtarzany bez podwójnego naliczania.
   */
  pendingPointsAward(reservationId: string): { email: string; points: number } | null {
    const row = this.db
      .prepare(
        `SELECT email, points_earned FROM reservations
         WHERE id = ? AND status = 'purchased' AND points_earned > 0 AND points_awarded_at IS NULL`,
      )
      .get(reservationId) as unknown as { email: string; points_earned: number } | undefined;
    return row ? { email: row.email, points: Number(row.points_earned) } : null;
  }

  markPointsAwarded(reservationId: string): void {
    this.db
      .prepare(
        "UPDATE reservations SET points_awarded_at = ? WHERE id = ? AND points_awarded_at IS NULL",
      )
      .run(new Date(this.clock()).toISOString(), reservationId);
  }

  takenSeats(eventId: string): string[] {
    const nowIso = new Date(this.clock()).toISOString();
    return transaction(this.db, () => {
      this.expireStale(nowIso);
      return this.liveSeats(eventId);
    });
  }

  /** Zajęte miejsca i „wyprzedane” z jednego odczytu (Etap IV: `soldOut`). */
  seatState(eventId: string): { takenSeats: string[]; seatCount: number; soldOut: boolean } {
    const event = this.catalog.getEvent(eventId);
    const seatCount = event ? event.wagons.reduce((count, wagon) => count + wagon.seats.length, 0) : 0;
    const takenSeats = this.takenSeats(eventId);
    return { takenSeats, seatCount, soldOut: seatCount > 0 && takenSeats.length >= seatCount };
  }

  /** Miejsca z aktywną albo kupioną rezerwacją — bez wygaszania (wołający trzyma transakcję). */
  liveSeats(eventId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT seat_id FROM reservations
         WHERE event_id = ? AND status IN ('active', 'purchased')
         ORDER BY seat_id`,
      )
      .all(eventId) as unknown as Array<{ seat_id: string }>;
    return rows.map((row) => row.seat_id);
  }

  /**
   * Wygaszenie zaległych rezerwacji poza zwykłym odczytem — cykliczny przebieg listy
   * oczekujących (bez ruchu w systemie miejsce i tak musi przejść dalej).
   */
  expireNow(): void {
    const nowIso = new Date(this.clock()).toISOString();
    transaction(this.db, () => this.expireStale(nowIso));
  }

  stats(): ReservationStats {
    const nowIso = new Date(this.clock()).toISOString();
    return transaction(this.db, () => {
      this.expireStale(nowIso);
      const row = this.db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active,
             COALESCE(SUM(CASE WHEN status = 'purchased' THEN 1 ELSE 0 END), 0) AS purchased,
             COALESCE(SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END), 0) AS expired,
             COUNT(*) AS total
           FROM reservations`,
        )
        .get() as unknown as ReservationStats;

      return {
        active: Number(row.active),
        purchased: Number(row.purchased),
        expired: Number(row.expired),
        total: Number(row.total),
      };
    });
  }

  /**
   * Leniwe wygaszanie: każdy odczyt i zakup sprawdza czas (od Etapu IV dodatkowo
   * cykliczny przebieg listy oczekujących). Hook listy oczekujących działa w tej samej
   * transakcji, więc zwolnione miejsce nie ma chwili „wolne dla wszystkich”.
   */
  private expireStale(nowIso: string): void {
    this.db
      .prepare(
        `UPDATE reservations
         SET status = 'expired'
         WHERE status = 'active' AND expires_at <= ?`,
      )
      .run(nowIso);
    this.afterExpire?.(nowIso);
  }

  private getRow(id: string): ReservationRow | null {
    const row = this.db
      .prepare("SELECT * FROM reservations WHERE id = ?")
      .get(id) as unknown as ReservationRow | undefined;
    return row ?? null;
  }

  private getSession(sessionId: string): SessionRow | null {
    const row = this.db
      .prepare("SELECT amount, points_used, points_refunded_at FROM checkout_sessions WHERE id = ?")
      .get(sessionId) as unknown as SessionRow | undefined;
    return row ?? null;
  }

  /** Punkty pobrane na sesje tej rezerwacji, które jeszcze nie wróciły na kartę. */
  private pointsHeld(reservationId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(points_used), 0) AS held FROM checkout_sessions
         WHERE reservation_id = ? AND points_refunded_at IS NULL`,
      )
      .get(reservationId) as unknown as { held: number };
    return Number(row.held);
  }

  private mapRow(row: ReservationRow): Reservation {
    return {
      id: row.id,
      eventId: row.event_id,
      seatId: row.seat_id,
      customerName: row.customer_name,
      email: row.email,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      status: row.status,
      amount: row.amount,
      ...(row.code ? { code: row.code } : {}),
    };
  }

  private generateCode(): string {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      let suffix = "";
      for (let index = 0; index < 6; index += 1) {
        suffix += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
      }
      const code = `PAS-${suffix}`;
      const exists = this.db.prepare("SELECT 1 FROM reservations WHERE code = ?").get(code);
      if (!exists) return code;
    }
    throw new Error("Nie udało się wygenerować unikalnego kodu biletu.");
  }
}
