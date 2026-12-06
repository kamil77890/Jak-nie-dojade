export type SeatPosition = "window" | "aisle";

export interface Seat {
  /** Pełny identyfikator miejsca, np. "5-12". */
  id: string;
  /** Numer miejsca w wagonie, 1–20. */
  number: number;
  position: SeatPosition;
}

export interface Wagon {
  /** Identyfikator wagonu, np. "5". */
  id: string;
  number: number;
  seats: Seat[];
}

export interface Event {
  /** Identyfikator kursu, np. "ic-7310-2026-11-21". */
  id: string;
  /** Relacja, np. "Warszawa Wschodnia → Kraków Główny". */
  relation: string;
  /** Data odjazdu w formacie YYYY-MM-DD. */
  date: string;
  /** Godzina odjazdu w formacie HH:MM. */
  departureTime: string;
  /** Godzina przyjazdu w formacie HH:MM. */
  arrivalTime: string;
  /** Cena miejsca na cały kurs w groszach (8900 = 89 zł). Etap II. */
  price: number;
  wagons: Wagon[];
}

export type EventSummary = Omit<Event, "wagons">;

/** Pozycja `GET /api/events`: summary + pojemność i wolne miejsca z tego samego store'u co takenSeats. */
export interface EventListItem extends EventSummary {
  wagonCount: number;
  seatCount: number;
  freeSeats: number;
  /** Etap IV: każde miejsce kupione albo z ważną rezerwacją. */
  soldOut: boolean;
}

export type ReservationStatus = "active" | "purchased" | "expired";

export interface Reservation {
  id: string;
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
  /** ISO 8601, UTC. */
  createdAt: string;
  /** ISO 8601, UTC. */
  expiresAt: string;
  status: ReservationStatus;
  /** Cena w groszach zapisana w chwili rezerwacji; później się nie zmienia. */
  amount: number;
  code?: string;
}

export interface CreateReservationInput {
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
}

export interface CreateReservationResponse {
  reservationId: string;
  expiresAt: string;
  /** Kwota do zapłaty w groszach, zamrożona w chwili rezerwacji. */
  amount: number;
}

/** `POST /api/reservations/:id/checkout` — adres strony płatności Stripe'a. */
export interface CheckoutResponse {
  url: string;
}

/** Status rezerwacji widziany przez klienta w Etapie II. */
export type PaymentStatus = "held" | "paid" | "expired";

/** `GET /api/reservations/:id`. `code` i `pointsEarned` są tylko przy `paid`. */
export interface ReservationStatusResponse {
  status: PaymentStatus;
  amount: number;
  expiresAt: string;
  /**
   * Przy `paid` — ile punktów klient wydał na ten zakup. Wcześniej — ile punktów jest
   * pobranych z karty na sesje płatności tej rezerwacji i jeszcze nie wróciło
   * (0 bez punktów albo po ich zwrocie).
   */
  pointsUsed: number;
  /** Ile punktów naliczono za zakup — tylko przy `paid` (wcześniej pole nie występuje). */
  pointsEarned?: number;
  code?: string;
}

/**
 * Etap IV: `GET /api/reservations/:id/details` — dane potrzebne, żeby otworzyć płatność
 * z samego linku (mail z ofertą z listy oczekujących), bez stanu zapisanego w przeglądarce.
 */
export interface ReservationDetailsResponse {
  reservationId: string;
  eventId: string;
  seatId: string;
  customerName: string;
  email: string;
  expiresAt: string;
  amount: number;
  status: PaymentStatus;
}

/** `GET /api/loyalty?email=…` — saldo punktowe klienta (źródło: Voucherify). */
export interface LoyaltyResponse {
  email: string;
  /** 1 punkt = 1 grosz; nowy klient zaczyna od 1000 punktów. */
  points: number;
}

/** `POST /api/reservations/:id/checkout` — opcjonalna liczba punktów do wydania. */
export interface CheckoutRequest {
  points?: number;
}

export interface PurchaseResponse {
  code: string;
}

/** Jeden obiekt przekazywany między ekranem B i C. */
export interface ReservationView {
  reservationId: string;
  expiresAt: string;
  event: EventSummary;
  seatId: string;
  customerName: string;
  email: string;
  /** Kwota w groszach z odpowiedzi rezerwacji. */
  amount: number;
}
export interface EventDetailResponse {
  event: Event;
  takenSeats: string[];
  /** Etap IV: każde miejsce kupione albo z ważną rezerwacją. */
  soldOut: boolean;
}

/** Etap IV: stan wpisu na liście oczekujących. */
export type WaitlistStatus = "waiting" | "offered" | "done" | "missed" | "left";

/** `POST /api/events/:id/waitlist`. */
export interface JoinWaitlistInput {
  email: string;
  customerName: string;
}

/** `POST /api/events/:id/waitlist` — `position` liczy się od 1. */
export interface JoinWaitlistResponse {
  waitlistId: string;
  position: number;
}

/**
 * `GET /api/waitlist/:id` i `DELETE /api/waitlist/:id`.
 * `position` — miejsce w kolejce (od 1) przy `waiting`; przy innych statusach 0.
 * `reservationId` i `offerExpiresAt` — przy `offered` (oraz `done`/`missed` po ofercie).
 */
export interface WaitlistEntryResponse {
  waitlistId: string;
  eventId: string;
  status: WaitlistStatus;
  position: number;
  reservationId?: string;
  offerExpiresAt?: string;
}

export type ApiErrorCode =
  | "VALIDATION_ERROR"
  | "EVENT_NOT_FOUND"
  | "EVENT_NOT_SOLD_OUT"
  | "WAITLIST_ENTRY_NOT_FOUND"
  | "EVENT_OR_SEAT_NOT_FOUND"
  | "SEAT_UNAVAILABLE"
  | "RESERVATION_NOT_FOUND"
  | "RESERVATION_EXPIRED"
  | "RESERVATION_PAID"
  | "PAYMENT_REQUIRED"
  | "PAYMENTS_UNAVAILABLE"
  | "INSUFFICIENT_POINTS"
  | "POINTS_LIMIT_EXCEEDED"
  | "LOYALTY_UNAVAILABLE"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "INVALID_SIGNATURE"
  | "RATE_LIMITED"
  | "OVERLOADED"
  | "BUSY"
  | "MAIL_UNAVAILABLE"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "INTERNAL_ERROR";

export interface ApiError {
  /** Stały kod do obsługi w programie (np. `INSUFFICIENT_POINTS`). */
  error: ApiErrorCode | string;
  /** Komunikat po polsku dla człowieka; nigdy nie zawiera szczegółów technicznych. */
  message: string;
  retryAfter?: number;
}

export interface Ticket {
  code: string;
  reservationId: string;
  event: EventSummary;
  seatId: string;
  customerName: string;
  email: string;
  issuedAt: string;
  /** Podsumowanie Etapu III — uzupełniane po odczytaniu statusu rezerwacji. */
  amount?: number;
  pointsUsed?: number;
  pointsEarned?: number;
}

export type JobState = "ready" | "retry" | "done" | "dlq";

export interface JobView {
  id: string;
  task: string;
  input: unknown;
  createdAt: string;
  visibleAt: string;
  totalTried: number;
  completedAt: string | null;
  hasError: boolean;
  lastError: string | null;
  state: JobState;
}

export interface QueueStats {
  ready: number;
  retry: number;
  done: number;
  dlq: number;
  total: number;
}

export interface BreakerSnapshot {
  state: "closed" | "open" | "half_open";
  failures: number;
  openedAt: number | null;
  lastError: string | null;
}

export interface OpsStatus {
  now: string;
  uptimeSeconds: number;
  config: {
    ttlMinutes: number;
    ttlSeconds: number;
    mailTimeoutMs: number;
    mailRetryAttempts: number;
    workerMaxAttempts: number;
    loadShedMaxInFlight: number;
    readBulkheadConcurrency: number;
    writeBulkheadConcurrency: number;
  };
  reservations: {
    active: number;
    purchased: number;
    expired: number;
    total: number;
  };
  queue: QueueStats;
  worker: {
    enabled: boolean;
    lastRunAt: string | null;
    processed: number;
    failed: number;
    dlq: number;
    lastError: string | null;
  };
  breaker: BreakerSnapshot;
  guards: {
    inFlight: number;
    maxInFlight: number;
    loadShedRejected: number;
    rateLimited: number;
    readPool: PoolSnapshot;
    writePool: PoolSnapshot;
  };
  mail: {
    available: boolean;
    mode: string;
    sent: number;
    lastModeChangeAt: string | null;
  };
  /** Etap III: dostawca punktów, budżet wywołań Voucherify i cache salda. */
  loyalty?: LoyaltyOpsSnapshot;
  /** Etap IV: wpisy listy oczekujących wg statusu i ostatni przebieg. */
  waitlist?: {
    waiting: number;
    offered: number;
    done: number;
    missed: number;
    left: number;
    lastRunAt: string | null;
  };
}

/** Budżet wywołań zewnętrznego API w oknie przesuwnym (Voucherify Sandbox: 100/h). */
export interface CallBudgetSnapshot {
  /** Nasz limit w oknie (z zapasem względem limitu dostawcy). */
  limit: number;
  windowSeconds: number;
  /** Wywołania w bieżącym oknie. */
  used: number;
  /** Progi priorytetów: odczyt salda < checkout < operacje krytyczne (= limit). */
  readCap: number;
  checkoutCap: number;
  /** Do kiedy dostawca kazał czekać (429 + Retry-After); null = nie blokuje. */
  blockedUntil: string | null;
  /** Ile wywołań odmówiliśmy, zanim poszły do dostawcy. */
  denied: number;
}

export interface LoyaltyOpsSnapshot {
  provider: "voucherify" | "memory";
  budget: CallBudgetSnapshot;
  cache: {
    entries: number;
    ttlSeconds: number;
    hits: number;
    misses: number;
    staleServed: number;
  };
}

export interface PoolSnapshot {
  active: number;
  queued: number;
  concurrency: number;
  rejected: number;
}

export interface MailMessageView {
  id: string;
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
  reservationId?: string;
  sentAt: string;
}

export interface OpsSnapshot {
  status: OpsStatus;
  jobs: JobView[];
  mail: {
    available: boolean;
    messages: MailMessageView[];
  };
}
