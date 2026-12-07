import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { signResendWebhook } from "../../../apps/api/src/resend-webhook";
import type { Ctx, Resp } from "./core";

interface StripeWebhooks {
  generateTestHeaderString(options: { payload: string; secret: string; timestamp?: number }): string;
}

/** `stripe` jest zależnością apps/api — ładujemy go stamtąd (root nie ma go w node_modules). */
function loadStripeWebhooks(): StripeWebhooks {
  const require = createRequire(new URL("../../../apps/api/package.json", import.meta.url));
  const mod = require("stripe") as { webhooks?: StripeWebhooks; default?: { webhooks?: StripeWebhooks } };
  const webhooks = mod.webhooks ?? mod.default?.webhooks;
  if (!webhooks) throw new Error("Nie znalazłem Stripe.webhooks w pakiecie stripe z apps/api.");
  return webhooks;
}

let webhooks: StripeWebhooks | null = null;

export function sessionIdFromUrl(url: string | undefined | null): string | null {
  const match = url?.match(/cs_(?:test|live)_[A-Za-z0-9]+/);
  return match ? match[0] : null;
}

export interface SimulatedEvent {
  payload: string;
  eventId: string;
  sessionId: string;
}

/**
 * Symulacja panelu Stripe'a: podpisane `checkout.session.completed` dla sesji z URL-a
 * checkoutu. `payment_intent: null` — API nie próbuje wtedy zwracać prawdziwych pieniędzy
 * (symulowana płatność nic nie pobrała), ale decyzję bilet/zwrot podejmuje tak samo.
 */
export function buildCompletedEvent(
  ctx: Ctx,
  input: { sessionId: string; reservationId: string | null; amount: number; createdMs?: number; currency?: string },
): SimulatedEvent {
  const eventId = `evt_chaos_${ctx.tag}_${randomBytes(6).toString("hex")}`;
  const event = {
    id: eventId,
    object: "event",
    api_version: "2025-01-27.acacia",
    type: "checkout.session.completed",
    created: Math.floor((input.createdMs ?? ctx.now()) / 1000),
    livemode: false,
    data: {
      object: {
        id: input.sessionId,
        object: "checkout.session",
        client_reference_id: input.reservationId,
        metadata: input.reservationId ? { reservationId: input.reservationId } : {},
        amount_total: input.amount,
        currency: input.currency ?? "pln",
        payment_status: "paid",
        status: "complete",
        payment_intent: null,
      },
    },
  };
  return { payload: JSON.stringify(event), eventId, sessionId: input.sessionId };
}

/** Dostarcza (albo ponawia) zdarzenie z nowym podpisem — jak „Resend” w panelu Stripe'a. */
export function deliverStripe(ctx: Ctx, event: SimulatedEvent, secret?: string): Promise<Resp> {
  const key = secret ?? ctx.opts.stripeWebhookSecret;
  if (!key) throw new Error("brak --stripe-webhook-secret");
  webhooks ??= loadStripeWebhooks();
  const signature = webhooks.generateTestHeaderString({
    payload: event.payload,
    secret: key,
    timestamp: Math.floor(ctx.now() / 1000),
  });
  return ctx.request("POST", "/api/webhooks/stripe", {
    raw: event.payload,
    headers: { "content-type": "application/json", "stripe-signature": signature },
  });
}

/** Opłaca rezerwację symulowanym webhookiem; kwota = amount − pointsUsed (jak sesja). */
export async function simulatePayment(
  ctx: Ctx,
  reservationId: string,
  checkoutUrl: string | undefined,
  options: { createdMs?: number; amount?: number } = {},
): Promise<{ event: SimulatedEvent; response: Resp }> {
  const sessionId = sessionIdFromUrl(checkoutUrl);
  if (!sessionId) throw new Error(`nie widzę id sesji w URL-u checkoutu: ${checkoutUrl}`);
  let amount = options.amount;
  if (amount === undefined) {
    const status = await ctx.status(reservationId);
    if (status.status !== 200 || !status.json) throw new Error(`GET /api/reservations/${reservationId} → ${status.status}`);
    amount = status.json.amount - (status.json.pointsUsed ?? 0);
  }
  const event = buildCompletedEvent(ctx, {
    sessionId,
    reservationId,
    amount,
    ...(options.createdMs !== undefined ? { createdMs: options.createdMs } : {}),
  });
  const response = await deliverStripe(ctx, event);
  return { event, response };
}

/** Symulacja webhooka Resenda `email.bounced` (podpis Svix, jak w panelu Resenda). */
export function deliverResendBounce(ctx: Ctx, input: { waitlistId: string; to: string }): Promise<Resp> {
  const secret = ctx.opts.resendWebhookSecret;
  if (!secret) throw new Error("brak --resend-webhook-secret");
  const body = JSON.stringify({
    type: "email.bounced",
    created_at: new Date(ctx.now()).toISOString(),
    data: {
      to: [input.to],
      subject: "Zwolniło się miejsce",
      tags: { waitlist_id: input.waitlistId.replace(/[^A-Za-z0-9_-]/g, "") },
      bounce: { message: "Simulated bounce (chaos rehearsal)", type: "Permanent" },
    },
  });
  const id = `msg_chaos_${randomBytes(8).toString("hex")}`;
  const timestamp = Math.floor(ctx.now() / 1000);
  return ctx.request("POST", "/api/webhooks/resend", {
    raw: body,
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": String(timestamp),
      "svix-signature": signResendWebhook(body, secret, id, timestamp),
    },
  });
}
