import type {
  CheckoutResponse,
  CreateReservationInput,
  CreateReservationResponse,
  EventDetailResponse,
  EventListItem,
  JobView,
  JoinWaitlistInput,
  JoinWaitlistResponse,
  LoyaltyResponse,
  MailMessageView,
  OpsSnapshot,
  OpsStatus,
  PurchaseResponse,
  ReservationDetailsResponse,
  ReservationStatusResponse,
  WaitlistEntryResponse,
} from "@pas/shared";

const BASE_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly retryAfter?: number,
    /** Komunikat odmowy z API (po polsku); front używa go, gdy nie ma własnego tekstu. */
    public readonly serverMessage?: string,
  ) {
    super(`${status} ${code}`);
    this.name = "ApiRequestError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiRequestError(0, "NETWORK_ERROR");
  }

  const raw = await response.text();
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const errorBody = body as { error?: string; message?: string; retryAfter?: number } | null;
    const headerRetryAfter = Number(response.headers.get("retry-after"));
    const retryAfter =
      errorBody?.retryAfter ??
      (Number.isFinite(headerRetryAfter) && headerRetryAfter > 0 ? headerRetryAfter : undefined);
    throw new ApiRequestError(
      response.status,
      errorBody?.error ?? "INTERNAL_ERROR",
      retryAfter,
      typeof errorBody?.message === "string" && errorBody.message.trim() ? errorBody.message : undefined,
    );
  }

  return body as T;
}

export function getEvents(): Promise<EventListItem[]> {
  return request<EventListItem[]>("/api/events");
}

export function getEvent(eventId: string): Promise<EventDetailResponse> {
  return request<EventDetailResponse>(`/api/events/${encodeURIComponent(eventId)}`);
}

export function createReservation(
  input: CreateReservationInput,
): Promise<CreateReservationResponse> {
  return request<CreateReservationResponse>("/api/reservations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function purchaseReservation(reservationId: string): Promise<PurchaseResponse> {
  return request<PurchaseResponse>(
    `/api/reservations/${encodeURIComponent(reservationId)}/purchase`,
    { method: "POST" },
  );
}

/**
 * Karta A: sesja Stripe Checkout. Ten sam `idempotencyKey` przy powtórce
 * (podwójne kliknięcie, zerwane połączenie) daje tę samą sesję.
 * Karta B: `points` zmniejsza kwotę sesji; punkty schodzą w Voucherify.
 */
export function startCheckout(
  reservationId: string,
  idempotencyKey: string,
  points = 0,
): Promise<CheckoutResponse> {
  return request<CheckoutResponse>(`/api/reservations/${encodeURIComponent(reservationId)}/checkout`, {
    method: "POST",
    headers: { "idempotency-key": idempotencyKey },
    body: JSON.stringify({ points }),
  });
}

/** Karta A: saldo punktów dla e-maila (nowy klient dostaje 1000 punktów). */
export function getLoyalty(email: string): Promise<LoyaltyResponse> {
  return request<LoyaltyResponse>(`/api/loyalty?email=${encodeURIComponent(email)}`);
}

/** Karta C: stan rezerwacji po powrocie ze Stripe'a — held, paid albo expired. */
export function getReservationStatus(reservationId: string): Promise<ReservationStatusResponse> {
  return request<ReservationStatusResponse>(`/api/reservations/${encodeURIComponent(reservationId)}`);
}

/** Etap IV: dane rezerwacji do ekranu płatności otwartego z linku w mailu z ofertą. */
export function getReservationDetails(reservationId: string): Promise<ReservationDetailsResponse> {
  return request<ReservationDetailsResponse>(`/api/reservations/${encodeURIComponent(reservationId)}/details`);
}

/** Etap IV, karta A: zapis na listę oczekujących wyprzedanego kursu. */
export function joinWaitlist(eventId: string, input: JoinWaitlistInput): Promise<JoinWaitlistResponse> {
  return request<JoinWaitlistResponse>(`/api/events/${encodeURIComponent(eventId)}/waitlist`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function getWaitlistEntry(waitlistId: string): Promise<WaitlistEntryResponse> {
  return request<WaitlistEntryResponse>(`/api/waitlist/${encodeURIComponent(waitlistId)}`);
}

export function leaveWaitlist(waitlistId: string): Promise<WaitlistEntryResponse> {
  return request<WaitlistEntryResponse>(`/api/waitlist/${encodeURIComponent(waitlistId)}`, { method: "DELETE" });
}

export function resetWaitlistTest(): Promise<{ ok: boolean; entries: number; reservations: number }> {
  return request<{ ok: boolean; entries: number; reservations: number }>("/api/ops/waitlist/waitlist-test/reset", {
    method: "POST",
  });
}

export function getOpsSnapshot(): Promise<OpsSnapshot> {
  return request<OpsSnapshot>("/api/ops/snapshot");
}

export function getOpsStatus(): Promise<OpsStatus> {
  return request<OpsStatus>("/api/ops/status");
}

export function getOpsJobs(): Promise<JobView[]> {
  return request<JobView[]>("/api/ops/jobs?limit=25");
}

export interface MailMessagesResponse {
  available: boolean;
  messages: MailMessageView[];
}

export function getMailMessages(): Promise<MailMessagesResponse> {
  return request<MailMessagesResponse>("/api/ops/mail/messages");
}

export interface MailModeResponse {
  mode: string;
  sent: number;
  lastModeChangeAt: string | null;
  delayMs?: number;
}

export function setMailMode(mode: string): Promise<MailModeResponse> {
  return request<MailModeResponse>("/api/ops/mail/control", {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
}

export function resetMailbox(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>("/api/ops/mail/reset", { method: "POST" });
}

export function retryJob(jobId: string): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>(`/api/ops/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: "POST",
  });
}
