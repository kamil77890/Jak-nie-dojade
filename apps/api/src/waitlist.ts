import { randomUUID } from "node:crypto";
import type { WaitlistEntryResponse, WaitlistStatus } from "@pas/shared";
import type { BookingService } from "./booking";
import type { EventCatalog } from "./catalog";
import { type Db, transaction } from "./db";
import { EventNotFoundError, EventNotSoldOutError, WaitlistEntryNotFoundError } from "./errors";
import type { JobQueue } from "./jobs";

/** Mail z ofertą miejsca dla osoby z listy oczekujących (Etap IV, karta C). */
export const SEND_WAITLIST_OFFER_TASK = "send-waitlist-offer";

interface EntryRow {
  id: string;
  event_id: string;
  email: string;
  customer_name: string;
  status: WaitlistStatus;
  seq: number;
  created_at: string;
  updated_at: string;
  reservation_id: string | null;
  offered_at: string | null;
  offer_expires_at: string | null;
  offer_email_id: string | null;
  offer_mail_sent_at: string | null;
  missed_reason: string | null;
}

export interface JoinResult {
  entry: WaitlistEntryResponse;
  created: boolean;
}

/** Oferta do wysłania mailem — wszystko, czego potrzebuje worker. */
export interface WaitlistOffer {
  waitlistId: string;
  eventId: string;
  email: string;
  customerName: string;
  reservationId: string;
  seatId: string;
  offerExpiresAt: string;
}

export interface WaitlistStats {
  waiting: number;
  offered: number;
  done: number;
  missed: number;
  left: number;
}

export interface WaitlistServiceOptions {
  db: Db;
  catalog: EventCatalog;
  bookings: BookingService;
  jobs: JobQueue;
  ttlMs: number;
  clock: () => number;
}

/**
 * Lista oczekujących (Etap IV).
 *
 * Cały stan siedzi w SQLite, a każda zmiana idzie przez `reconcile` w transakcji
 * `BEGIN IMMEDIATE`, więc wynik nie zależy od tego, kto go wywoła i ile razy:
 *
 * 1. oferta, której rezerwacja została kupiona → `done`,
 * 2. oferta, której rezerwacja wygasła (nie zapłacił) → `missed`,
 * 3. każde wolne miejsce wydarzenia + pierwsza osoba `waiting` → nowa rezerwacja z
 *    Etapu I dla niej, status `offered` i job z mailem — w tej samej transakcji.
 *
 * `reconcile` woła hook `BookingService.expireStale` (każdy odczyt i zapis rezerwacji)
 * oraz cykliczny `WaitlistPromoter` (co sekundę, także bez żadnego ruchu w systemie).
 * Jedno zwolnione miejsce daje więc jedną ofertę i jeden job z mailem, nawet przy
 * 20 równoległych odczytach (IV.B3), a dwa wolne miejsca trafiają do dwóch pierwszych
 * osób (IV.B2).
 */
export class WaitlistService {
  constructor(private readonly options: WaitlistServiceOptions) {}

  /**
   * `POST /api/events/:id/waitlist`. Powtórny zapis tego samego e-maila (po kolei albo
   * równolegle) zwraca ten sam wpis i pozycję (IV.A1).
   */
  join(eventId: string, email: string, customerName: string): JoinResult {
    const { db, catalog, bookings, clock } = this.options;
    const event = catalog.getEvent(eventId);
    if (!event) throw new EventNotFoundError();

    const now = clock();
    const nowIso = new Date(now).toISOString();

    return transaction(db, () => {
      // Najpierw stan na teraz: wygasłe rezerwacje i zaległe oferty.
      this.reconcileLocked(nowIso);

      const existing = db
        .prepare(
          `SELECT * FROM waitlist_entries
           WHERE event_id = ? AND email = ? AND status IN ('waiting', 'offered')
           LIMIT 1`,
        )
        .get(eventId, email) as unknown as EntryRow | undefined;
      if (existing) return { entry: this.view(existing), created: false };

      const seatCount = event.wagons.reduce((count, wagon) => count + wagon.seats.length, 0);
      if (bookings.liveSeats(eventId).length < seatCount) throw new EventNotSoldOutError();

      const seqRow = db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM waitlist_entries WHERE event_id = ?")
        .get(eventId) as unknown as { seq: number };
      const id = randomUUID();
      db.prepare(
        `INSERT INTO waitlist_entries
           (id, event_id, email, customer_name, status, seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)`,
      ).run(id, eventId, email, customerName, Number(seqRow.seq) + 1, nowIso, nowIso);

      return { entry: this.view(this.getRow(id)!), created: true };
    });
  }

  /** `GET /api/waitlist/:id` — zawsze po `reconcile`, więc status jest aktualny. */
  get(id: string): WaitlistEntryResponse {
    const { db, clock } = this.options;
    const nowIso = new Date(clock()).toISOString();
    return transaction(db, () => {
      this.reconcileLocked(nowIso);
      const row = this.getRow(id);
      if (!row) throw new WaitlistEntryNotFoundError();
      return this.view(row);
    });
  }

  /**
   * `DELETE /api/waitlist/:id`. Osoba z ofertą oddaje też miejsce: jej rezerwacja
   * wygasa od razu, a miejsce dostaje następna osoba z kolejki. Powtórka zwraca `left`.
   * Kupiony bilet (`done`) i `missed` zostają bez zmian.
   */
  leave(id: string): WaitlistEntryResponse {
    const { db, clock } = this.options;
    const nowIso = new Date(clock()).toISOString();
    return transaction(db, () => {
      this.reconcileLocked(nowIso);
      const row = this.getRow(id);
      if (!row) throw new WaitlistEntryNotFoundError();

      if (row.status === "waiting" || row.status === "offered") {
        db.prepare("UPDATE waitlist_entries SET status = 'left', updated_at = ? WHERE id = ?").run(nowIso, id);
        if (row.status === "offered" && row.reservation_id) {
          this.releaseReservation(row.reservation_id, nowIso);
          this.reconcileLocked(nowIso);
        }
      }
      return this.view(this.getRow(id)!);
    });
  }

  /**
   * Mail z ofertą nie doszedł (webhook `email.bounced` albo trwały błąd wysyłki):
   * osoba dostaje `missed`, jej rezerwacja wygasa, a miejsce idzie do następnej osoby.
   * Szukamy po identyfikatorze maila, a gdy go nie ma — po adresie odbiorcy wśród ofert.
   * Zwraca, czy coś się zmieniło (powtórka zdarzenia nic nie robi).
   */
  markBounced(match: { emailId?: string | null; recipients?: string[]; waitlistId?: string }): boolean {
    const { db, clock } = this.options;
    const nowIso = new Date(clock()).toISOString();
    return transaction(db, () => {
      this.reconcileLocked(nowIso);

      let row: EntryRow | undefined;
      if (match.waitlistId) {
        row = this.getRow(match.waitlistId) ?? undefined;
      }
      if (!row && match.emailId) {
        row = db
          .prepare("SELECT * FROM waitlist_entries WHERE offer_email_id = ? LIMIT 1")
          .get(match.emailId) as unknown as EntryRow | undefined;
      }
      // Po adresie tylko wtedy, gdy zdarzenie nie niesie id maila: odbicie maila z biletem
      // (inne id) nie może zabrać oferty osobie z tym samym adresem.
      if (!row && !match.emailId && match.recipients && match.recipients.length > 0) {
        const emails = match.recipients.map((item) => item.trim().toLowerCase()).filter(Boolean);
        if (emails.length > 0) {
          row = db
            .prepare(
              `SELECT * FROM waitlist_entries
               WHERE status = 'offered' AND offer_mail_sent_at IS NOT NULL
                 AND email IN (${emails.map(() => "?").join(", ")})
               ORDER BY offered_at DESC LIMIT 1`,
            )
            .get(...emails) as unknown as EntryRow | undefined;
        }
      }
      if (!row || row.status !== "offered") return false;

      db.prepare(
        `UPDATE waitlist_entries SET status = 'missed', missed_reason = 'bounced', updated_at = ?
         WHERE id = ? AND status = 'offered'`,
      ).run(nowIso, row.id);
      if (row.reservation_id) this.releaseReservation(row.reservation_id, nowIso);
      this.reconcileLocked(nowIso);
      return true;
    });
  }

  /** Oferta do wysłania — null, gdy wpis nie ma już ważnej oferty (wypisał się, missed, kupił). */
  offerFor(waitlistId: string): WaitlistOffer | null {
    const { db, clock } = this.options;
    const nowIso = new Date(clock()).toISOString();
    return transaction(db, () => {
      this.reconcileLocked(nowIso);
      const row = this.getRow(waitlistId);
      if (!row || row.status !== "offered" || !row.reservation_id || !row.offer_expires_at) return null;
      const reservation = db
        .prepare("SELECT seat_id FROM reservations WHERE id = ?")
        .get(row.reservation_id) as unknown as { seat_id: string } | undefined;
      if (!reservation) return null;
      return {
        waitlistId: row.id,
        eventId: row.event_id,
        email: row.email,
        customerName: row.customer_name,
        reservationId: row.reservation_id,
        seatId: reservation.seat_id,
        offerExpiresAt: row.offer_expires_at,
      };
    });
  }

  /** Mail z ofertą przyjęty przez dostawcę — zapamiętujemy jego id dla webhooka. */
  recordOfferMail(waitlistId: string, emailId: string | null): void {
    const nowIso = new Date(this.options.clock()).toISOString();
    this.options.db
      .prepare(
        `UPDATE waitlist_entries SET offer_email_id = COALESCE(?, offer_email_id), offer_mail_sent_at = ?,
           updated_at = ? WHERE id = ?`,
      )
      .run(emailId && emailId !== "unknown" ? emailId : null, nowIso, nowIso, waitlistId);
  }

  /** Cykliczny przebieg (`WaitlistPromoter`): wygaszenie rezerwacji uruchamia hook z `reconcile`. */
  tick(): void {
    this.options.bookings.expireNow();
  }

  /**
   * Hook `BookingService.expireStale` — działa wewnątrz już otwartej transakcji.
   * Nie wolno tu wołać metod, które same otwierają transakcję.
   */
  reconcileLocked(nowIso: string): void {
    const { db, catalog, jobs, ttlMs } = this.options;

    // Wygasłe rezerwacje mogły jeszcze nie zostać oznaczone (hook przychodzi po UPDATE,
    // ale `reconcileLocked` wołamy też sami), więc wygaszamy je i tutaj.
    db.prepare(
      `UPDATE reservations SET status = 'expired' WHERE status = 'active' AND expires_at <= ?`,
    ).run(nowIso);

    // 1. Kupione oferty → done. Także `missed`: płatność zrobiona przed `offerExpiresAt`
    // (czas Stripe'a ma sekundową dokładność) może dojść, gdy wpis jest już oznaczony,
    // a miejsca nikt nie przejął — wtedy bilet jest ważny i wpis musi to pokazać.
    db.prepare(
      `UPDATE waitlist_entries SET status = 'done', missed_reason = NULL, updated_at = ?
       WHERE status IN ('offered', 'missed') AND reservation_id IN
         (SELECT id FROM reservations WHERE status = 'purchased')`,
    ).run(nowIso);

    // 2. Oferty, za które nikt nie zapłacił na czas → missed.
    db.prepare(
      `UPDATE waitlist_entries SET status = 'missed', missed_reason = 'expired', updated_at = ?
       WHERE status = 'offered' AND reservation_id IN
         (SELECT id FROM reservations WHERE status = 'expired')`,
    ).run(nowIso);

    // 3. Wolne miejsca → pierwsze osoby z kolejki.
    const events = db
      .prepare("SELECT DISTINCT event_id FROM waitlist_entries WHERE status = 'waiting'")
      .all() as unknown as Array<{ event_id: string }>;

    for (const { event_id: eventId } of events) {
      const event = catalog.getEvent(eventId);
      if (!event) continue;
      const taken = new Set(this.options.bookings.liveSeats(eventId));
      const freeSeats = event.wagons.flatMap((wagon) => wagon.seats).filter((seat) => !taken.has(seat.id));
      if (freeSeats.length === 0) continue;

      const waiting = db
        .prepare(
          `SELECT * FROM waitlist_entries WHERE event_id = ? AND status = 'waiting'
           ORDER BY seq ASC LIMIT ?`,
        )
        .all(eventId, freeSeats.length) as unknown as EntryRow[];

      const now = Date.parse(nowIso);
      const expiresAt = new Date(now + ttlMs).toISOString();
      waiting.forEach((entry, index) => {
        const seat = freeSeats[index]!;
        const reservationId = randomUUID();
        db.prepare(
          `INSERT INTO reservations
             (id, event_id, seat_id, customer_name, email, created_at, expires_at, status, code, purchased_at, amount)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?)`,
        ).run(reservationId, eventId, seat.id, entry.customer_name, entry.email, nowIso, expiresAt, event.price);
        db.prepare(
          `UPDATE waitlist_entries
           SET status = 'offered', reservation_id = ?, offered_at = ?, offer_expires_at = ?, updated_at = ?
           WHERE id = ? AND status = 'waiting'`,
        ).run(reservationId, nowIso, expiresAt, nowIso, entry.id);
        // Job w tej samej transakcji co oferta: oferta bez maila albo mail bez oferty nie istnieją.
        jobs.enqueue(SEND_WAITLIST_OFFER_TASK, { waitlistId: entry.id, reservationId }, { now });
      });
    }
  }

  stats(): WaitlistStats {
    const rows = this.options.db
      .prepare("SELECT status, COUNT(*) AS count FROM waitlist_entries GROUP BY status")
      .all() as unknown as Array<{ status: WaitlistStatus; count: number }>;
    const stats: WaitlistStats = { waiting: 0, offered: 0, done: 0, missed: 0, left: 0 };
    for (const row of rows) stats[row.status] = Number(row.count);
    return stats;
  }

  /**
   * Panel ops: czyści listę i rezerwacje wydarzenia testowego, żeby kolejny scenariusz
   * prowadzącego zaczynał od dwóch wolnych miejsc. Kupione bilety też znikają —
   * tylko dla wydarzenia testowego.
   */
  resetEvent(eventId: string): { entries: number; reservations: number } {
    const { db, clock } = this.options;
    const nowIso = new Date(clock()).toISOString();
    return transaction(db, () => {
      const entries = db
        .prepare(
          `UPDATE waitlist_entries SET status = 'left', updated_at = ?
           WHERE event_id = ? AND status IN ('waiting', 'offered')`,
        )
        .run(nowIso, eventId);
      const reservations = db
        .prepare(
          `UPDATE reservations SET status = 'expired', expires_at = ?
           WHERE event_id = ? AND status IN ('active', 'purchased')`,
        )
        .run(nowIso, eventId);
      return { entries: Number(entries.changes), reservations: Number(reservations.changes) };
    });
  }

  private releaseReservation(reservationId: string, nowIso: string): void {
    this.options.db
      .prepare(
        `UPDATE reservations SET status = 'expired', expires_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(nowIso, reservationId);
  }

  private position(row: EntryRow): number {
    if (row.status !== "waiting") return 0;
    const result = this.options.db
      .prepare(
        `SELECT COUNT(*) AS ahead FROM waitlist_entries
         WHERE event_id = ? AND status = 'waiting' AND seq <= ?`,
      )
      .get(row.event_id, row.seq) as unknown as { ahead: number };
    return Number(result.ahead);
  }

  private getRow(id: string): EntryRow | null {
    const row = this.options.db
      .prepare("SELECT * FROM waitlist_entries WHERE id = ?")
      .get(id) as unknown as EntryRow | undefined;
    return row ?? null;
  }

  private view(row: EntryRow): WaitlistEntryResponse {
    return {
      waitlistId: row.id,
      eventId: row.event_id,
      status: row.status,
      position: this.position(row),
      ...(row.reservation_id ? { reservationId: row.reservation_id } : {}),
      ...(row.offer_expires_at ? { offerExpiresAt: row.offer_expires_at } : {}),
    };
  }
}

/**
 * Cykliczny przebieg listy oczekujących: co `intervalMs` (domyślnie 1 s) wygasza
 * zaległe rezerwacje, a hook przekazuje zwolnione miejsca dalej. Dzięki temu mail z
 * ofertą wychodzi kilka sekund po `expiresAt`, nawet gdy nikt nie wysyła żądań (IV.B1).
 */
export class WaitlistPromoter {
  private timer: NodeJS.Timeout | null = null;
  private lastRunAt: string | null = null;
  private runs = 0;

  constructor(
    private readonly options: {
      waitlist: WaitlistService;
      intervalMs: number;
      clock: () => number;
      onError?: (error: unknown) => void;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.runOnce(), this.options.intervalMs);
    this.timer.unref?.();
    this.runOnce();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  runOnce(): void {
    try {
      this.options.waitlist.tick();
      this.lastRunAt = new Date(this.options.clock()).toISOString();
      this.runs += 1;
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  snapshot(): { lastRunAt: string | null; runs: number } {
    return { lastRunAt: this.lastRunAt, runs: this.runs };
  }
}
