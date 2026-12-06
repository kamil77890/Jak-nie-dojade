import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook Resenda jest podpisany przez Svix (tak jak webhook Stripe'a — sekret endpointu,
 * HMAC z surowego body). Nagłówki: `svix-id`, `svix-timestamp`, `svix-signature`.
 * Podpisywana treść: `${svix-id}.${svix-timestamp}.${body}`, klucz: base64 z sekretu
 * `whsec_…` (bez prefiksu), wynik: base64 HMAC-SHA256. Nagłówek podpisu może nieść kilka
 * wersji oddzielonych spacją: `v1,<sig> v1,<sig2>` (rotacja sekretu).
 */
export interface ResendWebhookHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

/** Interesujący nas wycinek zdarzenia Resenda — po weryfikacji podpisu. */
export interface ResendWebhookEvent {
  type: string;
  emailId: string | null;
  to: string[];
  /** Tagi maila (`waitlist_id`), jeśli dostawca je odesłał. */
  tags: Record<string, string>;
}

export class InvalidResendSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidResendSignatureError";
  }
}

/** Dopuszczalna różnica zegarów (ochrona przed odtworzeniem starego zdarzenia). */
const TOLERANCE_SECONDS = 5 * 60;

export function verifyResendWebhook(
  rawBody: Buffer,
  headers: ResendWebhookHeaders,
  secret: string,
  nowMs: number = Date.now(),
): ResendWebhookEvent {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) throw new InvalidResendSignatureError("Brak nagłówków svix-*.");

  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > TOLERANCE_SECONDS) {
    throw new InvalidResendSignatureError("Znacznik czasu poza tolerancją.");
  }

  const key = Buffer.from(secret.trim().replace(/^whsec_/, ""), "base64");
  if (key.length === 0) throw new InvalidResendSignatureError("Pusty sekret webhooka.");
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.`)
    .update(rawBody)
    .digest();

  const matches = signature
    .split(" ")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1,"))
    .some((part) => {
      const given = Buffer.from(part.slice(3), "base64");
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  if (!matches) throw new InvalidResendSignatureError("Podpis się nie zgadza.");

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new InvalidResendSignatureError("Body nie jest JSON-em.");
  }
  return parseEvent(payload);
}

/** Podpis do testów i do ręcznego wysłania zdarzenia (np. z panelu /lab). */
export function signResendWebhook(rawBody: string, secret: string, id: string, timestampSeconds: number): string {
  const key = Buffer.from(secret.trim().replace(/^whsec_/, ""), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${timestampSeconds}.${rawBody}`).digest("base64");
  return `v1,${sig}`;
}

function parseEvent(payload: unknown): ResendWebhookEvent {
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : {}) as Record<string, unknown>;
  const to = Array.isArray(data.to)
    ? data.to.filter((item): item is string => typeof item === "string")
    : typeof data.to === "string"
      ? [data.to]
      : [];
  const tags: Record<string, string> = {};
  // Resend odsyła tagi jako obiekt { name: value } albo tablicę { name, value }.
  if (Array.isArray(data.tags)) {
    for (const tag of data.tags) {
      if (tag && typeof tag === "object") {
        const { name, value } = tag as Record<string, unknown>;
        if (typeof name === "string" && typeof value === "string") tags[name] = value;
      }
    }
  } else if (data.tags && typeof data.tags === "object") {
    for (const [name, value] of Object.entries(data.tags as Record<string, unknown>)) {
      if (typeof value === "string") tags[name] = value;
    }
  }
  return {
    type: typeof root.type === "string" ? root.type : "",
    emailId: typeof data.email_id === "string" ? data.email_id : null,
    to,
    tags,
  };
}
