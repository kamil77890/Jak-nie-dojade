import { afterEach, describe, expect, it } from "vitest";
import { signResendWebhook } from "../src/resend-webhook";
import {
  checkoutCompletedEvent,
  createTestContext,
  FakeMailer,
  permanentMailError,
  sendWebhook,
  startCheckout,
  type TestContext,
} from "./helpers";

const EVENT = "waitlist-test";
const RESEND_SECRET = `whsec_${Buffer.from("pas-s01-resend-test-secret").toString("base64")}`;
const TTL_MS = 2 * 60_000;

let ctx: TestContext;
let open = false;

afterEach(async () => {
  if (open) await ctx.close();
  open = false;
});

async function setup(overrides: Parameters<typeof createTestContext>[0] = {}) {
  ctx = await createTestContext({
    ...overrides,
    overrides: {
      ttlMs: TTL_MS,
      resend: { webhookSecret: RESEND_SECRET, apiKey: "re_test_key" },
      ...overrides.overrides,
    },
  });
  open = true;
  return ctx;
}

async function reserve(seatId: string, email = `holder-${seatId}@example.com`) {
  const response = await ctx.app.inject({
    method: "POST",
    url: "/api/reservations",
    payload: { eventId: EVENT, seatId, customerName: "Jan Testowy", email },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ reservationId: string; expiresAt: string }>();
}

async function sellOut() {
  return [await reserve("1-1"), await reserve("1-2")];
}

function join(email: string, customerName = "Osoba z listy", eventId = EVENT) {
  return ctx.app.inject({
    method: "POST",
    url: `/api/events/${eventId}/waitlist`,
    payload: { email, customerName },
  });
}

async function joined(email: string) {
  const response = await join(email);
  expect(response.statusCode, response.body).toBe(201);
  return response.json<{ waitlistId: string; position: number }>();
}

async function entry(id: string) {
  const response = await ctx.app.inject({ method: "GET", url: `/api/waitlist/${id}` });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{
    status: string;
    position: number;
    reservationId?: string;
    offerExpiresAt?: string;
  }>();
}

/** Worker: wysyła wszystkie gotowe joby. */
async function drain() {
  while (await ctx.services.worker.runOnce()) {
    // kolejny job
  }
}

function offerMails() {
  return ctx.mailer.calls.filter((call) => call.message.subject.startsWith("Zwolniło się miejsce"));
}

function resendEvent(type: string, data: Record<string, unknown>) {
  const payload = JSON.stringify({ type, created_at: new Date(ctx.now()).toISOString(), data });
  const id = `msg_${Math.random().toString(36).slice(2)}`;
  const timestamp = Math.floor(ctx.now() / 1000);
  return ctx.app.inject({
    method: "POST",
    url: "/api/webhooks/resend",
    headers: {
      "content-type": "application/json",
      "svix-id": id,
      "svix-timestamp": String(timestamp),
      "svix-signature": signResendWebhook(payload, RESEND_SECRET, id, timestamp),
    },
    payload,
  });
}

describe("Etap IV — wydarzenie testowe i soldOut", () => {
  it("GET /api/events zawiera waitlist-test z dokładnie dwoma miejscami", async () => {
    await setup();
    const events = (await ctx.app.inject({ method: "GET", url: "/api/events" })).json<
      Array<{ id: string; seatCount: number; soldOut: boolean }>
    >();
    const test = events.find((event) => event.id === EVENT);
    expect(test).toMatchObject({ seatCount: 2, soldOut: false });
  });

  it("soldOut: true, gdy każde miejsce ma ważną rezerwację; po wygaśnięciu false", async () => {
    await setup();
    const detail = async () =>
      (await ctx.app.inject({ method: "GET", url: `/api/events/${EVENT}` })).json<{ soldOut: boolean }>();
    expect((await detail()).soldOut).toBe(false);
    await sellOut();
    expect((await detail()).soldOut).toBe(true);
    ctx.advance(TTL_MS + 1);
    expect((await detail()).soldOut).toBe(false);
  });
});

describe("IV.A — zapis na listę", () => {
  it("IV.A1: ten sam e-mail 2× po kolei → jeden wpis, ten sam waitlistId i pozycja", async () => {
    await setup();
    await sellOut();
    const first = await join("delivered+a@resend.dev");
    const second = await join("Delivered+A@resend.dev ");
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(first.json()).toMatchObject({ position: 1 });
    expect(ctx.services.waitlist.stats().waiting).toBe(1);
  });

  it("IV.A1: ten sam e-mail 2× równolegle → jeden wpis", async () => {
    await setup();
    await sellOut();
    const [a, b, c] = await Promise.all([
      join("delivered+p@resend.dev"),
      join("delivered+p@resend.dev"),
      join("delivered+p@resend.dev"),
    ]);
    const ids = new Set([a, b, c].map((response) => response.json<{ waitlistId: string }>().waitlistId));
    expect(ids.size).toBe(1);
    expect([a, b, c].map((response) => response.statusCode).sort()).toEqual([200, 200, 201]);
    expect(ctx.services.waitlist.stats().waiting).toBe(1);
  });

  it("pozycje liczą się od 1 i przesuwają się po wypisaniu", async () => {
    await setup();
    await sellOut();
    const a = await joined("a@example.com");
    const b = await joined("b@example.com");
    const c = await joined("c@example.com");
    expect([a.position, b.position, c.position]).toEqual([1, 2, 3]);
    await ctx.app.inject({ method: "DELETE", url: `/api/waitlist/${a.waitlistId}` });
    expect((await entry(c.waitlistId)).position).toBe(2);
  });

  it("IV.A2: zły request → 4xx i nic nie zapisane", async () => {
    await setup();
    // wydarzenie niewyprzedane
    expect((await join("x@example.com")).statusCode).toBe(409);
    await sellOut();
    // nieistniejące wydarzenie
    expect((await join("x@example.com", "X", "nie-ma-takiego")).statusCode).toBe(404);
    // pusty i błędny e-mail
    for (const payload of [
      { email: "", customerName: "X" },
      { email: "nie-email", customerName: "X" },
      { email: 42, customerName: "X" },
      { customerName: "X" },
      {},
    ]) {
      const response = await ctx.app.inject({ method: "POST", url: `/api/events/${EVENT}/waitlist`, payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const noBody = await ctx.app.inject({ method: "POST", url: `/api/events/${EVENT}/waitlist` });
    expect(noBody.statusCode).toBe(400);
    // DELETE nieistniejącego wpisu
    const del = await ctx.app.inject({ method: "DELETE", url: "/api/waitlist/nie-ma-takiego" });
    expect(del.statusCode).toBe(404);
    expect(del.json()).toMatchObject({ error: "WAITLIST_ENTRY_NOT_FOUND" });
    const get = await ctx.app.inject({ method: "GET", url: "/api/waitlist/nie-ma-takiego" });
    expect(get.statusCode).toBe(404);

    const stats = ctx.services.waitlist.stats();
    expect(stats.waiting + stats.offered + stats.left + stats.missed + stats.done).toBe(0);
  });

  it("zapis bez imienia też działa (imię z adresu)", async () => {
    await setup();
    await sellOut();
    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/events/${EVENT}/waitlist`,
      payload: { email: "delivered+bezimienny@resend.dev" },
    });
    expect(response.statusCode).toBe(201);
  });

  it("IV.A3: 200 zapisów w minutę z jednego IP → 429 z Retry-After; inny klient się zapisuje", async () => {
    await setup({ overrides: { rateLimit: { enabled: true } } });
    await sellOut();
    const statuses: number[] = [];
    let retryAfter: string | undefined;
    for (let index = 0; index < 200; index += 1) {
      const response = await ctx.app.inject({
        method: "POST",
        url: `/api/events/${EVENT}/waitlist`,
        payload: { email: `delivered+flood${index}@resend.dev`, customerName: "Flood" },
        remoteAddress: "10.0.0.1",
      });
      statuses.push(response.statusCode);
      if (response.statusCode === 429) retryAfter ??= response.headers["retry-after"] as string;
      if (index % 20 === 0) ctx.advance(6_000);
    }
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(100);
    expect(statuses.filter((status) => status >= 500)).toHaveLength(0);
    expect(Number(retryAfter)).toBeGreaterThan(0);

    const other = await ctx.app.inject({
      method: "POST",
      url: `/api/events/${EVENT}/waitlist`,
      payload: { email: "delivered+normal@resend.dev", customerName: "Normalny" },
      remoteAddress: "10.0.0.2",
    });
    expect(other.statusCode).toBe(201);
  });
});

describe("IV.B — miejsce dla pierwszej osoby", () => {
  it("IV.B1: bez żadnych żądań przebieg w tle daje ofertę i mail tuż po expiresAt", async () => {
    await setup();
    await sellOut();
    const first = await joined("delivered+first@resend.dev");
    await joined("delivered+second@resend.dev");

    ctx.advance(TTL_MS + 500);
    // Zamiast żądań HTTP — jeden przebieg WaitlistPromoter (co sekundę w aplikacji).
    ctx.services.waitlistPromoter.runOnce();
    await drain();

    const mails = offerMails();
    expect(mails).toHaveLength(2);
    expect(mails.map((mail) => mail.message.to).sort()).toEqual([
      "delivered+first@resend.dev",
      "delivered+second@resend.dev",
    ]);
    const firstEntry = await entry(first.waitlistId);
    expect(firstEntry.status).toBe("offered");
    expect(firstEntry.reservationId).toBeTruthy();
    expect(Date.parse(firstEntry.offerExpiresAt!)).toBe(ctx.now() + TTL_MS);
    // Mail ma wydarzenie, miejsce, link do zapłaty i godzinę.
    const text = mails.find((mail) => mail.message.to === "delivered+first@resend.dev")!.message.text;
    expect(text).toContain("Kurs testowy listy oczekujących");
    expect(text).toMatch(/Miejsce: Wagon 1, miejsce [12]/);
    expect(text).toContain(`/reservations/${firstEntry.reservationId}`);
    expect(text).toMatch(/czeka na Ciebie do \d{2}:\d{2}/);
  });

  it("aplikacja z workerem sama uruchamia przebieg listy (bez żądań)", async () => {
    // Prawdziwy zegar i timery: TTL 300 ms, przebieg co 100 ms.
    const { buildApp } = await import("../src/app");
    const { openDatabase } = await import("../src/db");
    const mailer = new FakeMailer();
    const db = openDatabase(":memory:");
    const built = await buildApp({
      db,
      mailer,
      paymentGateway: null,
      startWorker: true,
      config: {
        ttlMs: 300,
        webDistPath: null,
        rateLimit: { enabled: false },
        waitlist: { enabled: true, intervalMs: 100 },
        worker: { enabled: true, intervalMs: 50 },
      },
    });
    try {
      for (const seatId of ["1-1", "1-2"]) {
        await built.app.inject({
          method: "POST",
          url: "/api/reservations",
          payload: { eventId: EVENT, seatId, customerName: "Jan", email: `h${seatId}@example.com` },
        });
      }
      await built.app.inject({
        method: "POST",
        url: `/api/events/${EVENT}/waitlist`,
        payload: { email: "delivered+bg@resend.dev", customerName: "Tło" },
      });
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && mailer.calls.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(mailer.calls.map((call) => call.message.to)).toContain("delivered+bg@resend.dev");
    } finally {
      await built.app.close();
      db.close();
    }
  });

  it("IV.B2: oba miejsca zwalniają się naraz → dwie pierwsze osoby po jednym miejscu", async () => {
    await setup();
    await sellOut();
    const a = await joined("a@example.com");
    const b = await joined("b@example.com");
    const c = await joined("c@example.com");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();

    const [ea, eb, ec] = await Promise.all([entry(a.waitlistId), entry(b.waitlistId), entry(c.waitlistId)]);
    expect(ea.status).toBe("offered");
    expect(eb.status).toBe("offered");
    expect(ec.status).toBe("waiting");
    expect(ec.position).toBe(1);
    expect(ea.reservationId).not.toBe(eb.reservationId);
    const seats = await Promise.all(
      [ea.reservationId, eb.reservationId].map(async (id) =>
        (await ctx.app.inject({ method: "GET", url: `/api/reservations/${id}/details` })).json<{ seatId: string }>().seatId,
      ),
    );
    expect(seats.sort()).toEqual(["1-1", "1-2"]);
  });

  it("IV.B3: 20 równoległych odczytów w chwili wygaśnięcia → jedna oferta i jeden mail", async () => {
    await setup();
    const [first] = await sellOut();
    await joined("delivered+one@resend.dev");
    await joined("delivered+two@resend.dev");
    // Przedłużamy tylko jedną rezerwację: druga wygaśnie później.
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), first!.reservationId, EVENT);
    ctx.advance(TTL_MS + 1);

    await Promise.all(
      Array.from({ length: 20 }, () => ctx.app.inject({ method: "GET", url: `/api/events/${EVENT}` })),
    );
    ctx.services.waitlistPromoter.runOnce();
    await drain();
    expect(offerMails()).toHaveLength(1);
    expect(ctx.services.waitlist.stats()).toMatchObject({ offered: 1, waiting: 1 });
  });

  it("zwolnione miejsce nie wraca do puli, gdy ktoś czeka: zwykła rezerwacja dostaje 409", async () => {
    await setup();
    await sellOut();
    await joined("delivered+q@resend.dev");
    ctx.advance(TTL_MS + 1);
    const steal = await ctx.app.inject({
      method: "POST",
      url: "/api/reservations",
      payload: { eventId: EVENT, seatId: "1-1", customerName: "Złodziej", email: "thief@example.com" },
    });
    const steal2 = await ctx.app.inject({
      method: "POST",
      url: "/api/reservations",
      payload: { eventId: EVENT, seatId: "1-2", customerName: "Złodziej", email: "thief@example.com" },
    });
    // Jedno miejsce poszło do kolejki, drugie (nikt już nie czeka) jest wolne.
    expect([steal.statusCode, steal2.statusCode].sort()).toEqual([201, 409]);
  });

  it("IV.B4: pierwsza osoba nie płaci, druga się wypisała → missed i oferta dla trzeciej", async () => {
    await setup();
    const [r1] = await sellOut();
    // Zwalnia się tylko jedno miejsce.
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("delivered+1@resend.dev");
    const second = await joined("delivered+2@resend.dev");
    const third = await joined("delivered+3@resend.dev");

    const left = await ctx.app.inject({ method: "DELETE", url: `/api/waitlist/${second.waitlistId}` });
    expect(left.statusCode).toBe(200);
    expect(left.json()).toMatchObject({ status: "left" });
    // Powtórne wypisanie też 200.
    expect((await ctx.app.inject({ method: "DELETE", url: `/api/waitlist/${second.waitlistId}` })).statusCode).toBe(200);

    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    await drain();
    const offer = await entry(first.waitlistId);
    expect(offer.status).toBe("offered");

    // Oferta mija, nikt nie wysyła żądań — przebieg w tle przekazuje miejsce dalej.
    ctx.advance(Date.parse(offer.offerExpiresAt!) - ctx.now() + 1);
    ctx.services.waitlistPromoter.runOnce();
    await drain();

    expect((await entry(first.waitlistId)).status).toBe("missed");
    expect((await entry(second.waitlistId)).status).toBe("left");
    const thirdEntry = await entry(third.waitlistId);
    expect(thirdEntry.status).toBe("offered");
    expect(offerMails().map((mail) => mail.message.to)).toEqual(["delivered+1@resend.dev", "delivered+3@resend.dev"]);
  });

  it("osoba z ofertą może się wypisać — miejsce od razu dostaje następna", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("a@example.com");
    const second = await joined("b@example.com");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    expect((await entry(first.waitlistId)).status).toBe("offered");
    await ctx.app.inject({ method: "DELETE", url: `/api/waitlist/${first.waitlistId}` });
    expect((await entry(first.waitlistId)).status).toBe("left");
    expect((await entry(second.waitlistId)).status).toBe("offered");
  });

  it("oferta opłacona (także z punktami) → bilet i status done", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("delivered+buyer@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    const offer = await entry(first.waitlistId);

    const status = await ctx.app.inject({ method: "GET", url: `/api/reservations/${offer.reservationId}/details` });
    expect(status.json()).toMatchObject({
      status: "held",
      eventId: EVENT,
      email: "delivered+buyer@resend.dev",
    });

    const checkout = await ctx.app.inject({
      method: "POST",
      url: `/api/reservations/${offer.reservationId}/checkout`,
      headers: { "idempotency-key": "waitlist-pay-0001" },
      payload: { points: 1000 },
    });
    expect(checkout.statusCode, checkout.body).toBe(200);
    const session = ctx.payments.sessions.at(-1)!;
    expect(session.input.amount).toBe(8900 - 1000);
    const webhook = await sendWebhook(
      ctx,
      checkoutCompletedEvent(ctx, {
        sessionId: session.result.id,
        reservationId: offer.reservationId!,
        amount: session.input.amount,
      }),
    );
    expect(webhook.statusCode).toBe(200);
    expect((await entry(first.waitlistId)).status).toBe("done");
  });

  it("IV.B5: zapłata po wygaśnięciu oferty → zwrot pieniędzy, miejsce u następnej osoby", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("delivered+late@resend.dev");
    const second = await joined("delivered+next@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    const offer = await entry(first.waitlistId);
    const checkout = await startCheckout(ctx, offer.reservationId!);
    expect(checkout.statusCode).toBe(200);
    const session = ctx.payments.sessions.at(-1)!;

    // Oferta wygasa, przebieg w tle daje miejsce następnej osobie…
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    // …a płatność pierwszej osoby (zrobiona w chwili wygaśnięcia) dochodzi chwilę później.
    const webhook = await sendWebhook(
      ctx,
      checkoutCompletedEvent(ctx, {
        sessionId: session.result.id,
        reservationId: offer.reservationId!,
        amount: session.input.amount,
        paidAt: Date.parse(offer.offerExpiresAt!) + 100,
      }),
    );
    expect(webhook.statusCode).toBe(200);
    expect(ctx.payments.refunds).toHaveLength(1);
    expect((await entry(first.waitlistId)).status).toBe("missed");
    expect((await entry(second.waitlistId)).status).toBe("offered");
    const paid = await ctx.app.inject({ method: "GET", url: `/api/reservations/${offer.reservationId}` });
    expect(paid.json()).toMatchObject({ status: "expired" });
  });

  it("IV.B5: zapłata tuż przed wygaśnięciu, webhook po przekazaniu miejsca → jeden właściciel i zwrot", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("delivered+edge@resend.dev");
    const second = await joined("delivered+edge2@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    const offer = await entry(first.waitlistId);
    await startCheckout(ctx, offer.reservationId!);
    const session = ctx.payments.sessions.at(-1)!;
    ctx.advance(TTL_MS + 2_000);
    ctx.services.waitlistPromoter.runOnce();
    const webhook = await sendWebhook(
      ctx,
      checkoutCompletedEvent(ctx, {
        sessionId: session.result.id,
        reservationId: offer.reservationId!,
        amount: session.input.amount,
        paidAt: Date.parse(offer.offerExpiresAt!) - 500,
      }),
    );
    expect(webhook.statusCode).toBe(200);
    expect(ctx.payments.refunds).toHaveLength(1);
    const owners = ctx.services.db
      .prepare(`SELECT COUNT(*) AS n FROM reservations WHERE event_id = ? AND seat_id = ? AND status IN ('active','purchased')`)
      .get(EVENT, (await ctx.app.inject({ method: "GET", url: `/api/reservations/${offer.reservationId}/details` })).json<{ seatId: string }>().seatId) as { n: number };
    expect(Number(owners.n)).toBe(1);
    expect((await entry(second.waitlistId)).status).toBe("offered");
  });
});

describe("IV.B5 — spóźniony webhook przy pustej kolejce", () => {
  it("płatność przed offerExpiresAt, webhook po oznaczeniu missed → bilet i status done", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const only = await joined("delivered+solo@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    const offer = await entry(only.waitlistId);
    await startCheckout(ctx, offer.reservationId!);
    const session = ctx.payments.sessions.at(-1)!;
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    expect((await entry(only.waitlistId)).status).toBe("missed");
    const webhook = await sendWebhook(
      ctx,
      checkoutCompletedEvent(ctx, {
        sessionId: session.result.id,
        reservationId: offer.reservationId!,
        amount: session.input.amount,
        paidAt: Date.parse(offer.offerExpiresAt!) - 500,
      }),
    );
    expect(webhook.statusCode).toBe(200);
    expect((await entry(only.waitlistId)).status).toBe("done");
  });
});

describe("IV.C — powiadomienie", () => {
  it("IV.C1: webhook email.bounced → missed i oferta dla następnej osoby od razu", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const bounced = await joined("bounced@resend.dev");
    const next = await joined("delivered+after-bounce@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    await drain();
    expect(offerMails().map((mail) => mail.message.to)).toEqual(["bounced@resend.dev"]);
    // FakeMailer zwraca id mail-N — tak jak Resend.
    const emailId = `mail-${ctx.mailer.calls.length}`;

    ctx.advance(3_000);
    const response = await resendEvent("email.bounced", { email_id: emailId, to: ["bounced@resend.dev"] });
    expect(response.statusCode).toBe(200);
    expect((await entry(bounced.waitlistId)).status).toBe("missed");
    expect((await entry(next.waitlistId)).status).toBe("offered");
    await drain();
    expect(offerMails().map((mail) => mail.message.to)).toEqual([
      "bounced@resend.dev",
      "delivered+after-bounce@resend.dev",
    ]);
    // Powtórka zdarzenia nic nie zmienia.
    expect((await resendEvent("email.bounced", { email_id: emailId, to: ["bounced@resend.dev"] })).statusCode).toBe(200);
    expect((await entry(next.waitlistId)).status).toBe("offered");
  });

  it("webhook Resenda: zły podpis → 400 i nic się nie zmienia; inne zdarzenia → 200", async () => {
    await setup();
    const bad = await ctx.app.inject({
      method: "POST",
      url: "/api/webhooks/resend",
      headers: {
        "content-type": "application/json",
        "svix-id": "msg_1",
        "svix-timestamp": String(Math.floor(ctx.now() / 1000)),
        "svix-signature": "v1,AAAA",
      },
      payload: JSON.stringify({ type: "email.bounced", data: { email_id: "x" } }),
    });
    expect(bad.statusCode).toBe(400);
    const unsigned = await ctx.app.inject({
      method: "POST",
      url: "/api/webhooks/resend",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ type: "email.bounced", data: { email_id: "x" } }),
    });
    expect(unsigned.statusCode).toBe(400);
    expect((await resendEvent("email.delivered", { email_id: "abc", to: ["a@b.pl"] })).statusCode).toBe(200);
    // Odbicie maila z biletem (nie z listy) → 200 i nic.
    expect((await resendEvent("email.bounced", { email_id: "ticket-1", to: ["bounced@resend.dev"] })).statusCode).toBe(200);
  });

  it("bez Resenda (dev) adres bounced@resend.dev od razu przekazuje ofertę dalej", async () => {
    await setup({ overrides: { resend: { apiKey: null, webhookSecret: null } } });
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const bounced = await joined("bounced@resend.dev");
    const next = await joined("delivered+n@resend.dev");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    await drain();
    expect((await entry(bounced.waitlistId)).status).toBe("missed");
    expect((await entry(next.waitlistId)).status).toBe("offered");
  });

  it("trwały błąd wysyłki (np. 422) → missed i oferta dalej", async () => {
    const mailer = new FakeMailer();
    await setup({ mailer });
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("broken@example.com");
    const next = await joined("ok@example.com");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    mailer.failWith = permanentMailError();
    await ctx.services.worker.runOnce();
    mailer.failWith = null;
    expect((await entry(first.waitlistId)).status).toBe("missed");
    expect((await entry(next.waitlistId)).status).toBe("offered");
  });

  it("mail nie idzie do osoby, która wypisała się przed wysyłką", async () => {
    await setup();
    const [r1] = await sellOut();
    ctx.services.db
      .prepare("UPDATE reservations SET expires_at = ? WHERE id <> ? AND event_id = ?")
      .run(new Date(ctx.now() + 60 * 60_000).toISOString(), r1!.reservationId, EVENT);
    const first = await joined("a@example.com");
    ctx.advance(TTL_MS + 1);
    ctx.services.waitlistPromoter.runOnce();
    await ctx.app.inject({ method: "DELETE", url: `/api/waitlist/${first.waitlistId}` });
    await drain();
    expect(offerMails()).toHaveLength(0);
  });
});

describe("panel ops", () => {
  it("reset wydarzenia testowego zwalnia oba miejsca i czyści kolejkę", async () => {
    await setup();
    await sellOut();
    await joined("a@example.com");
    const reset = await ctx.app.inject({ method: "POST", url: `/api/ops/waitlist/${EVENT}/reset` });
    expect(reset.statusCode).toBe(200);
    const detail = (await ctx.app.inject({ method: "GET", url: `/api/events/${EVENT}` })).json<{
      takenSeats: string[];
      soldOut: boolean;
    }>();
    expect(detail).toMatchObject({ takenSeats: [], soldOut: false });
    expect(ctx.services.waitlist.stats().waiting).toBe(0);
    const other = await ctx.app.inject({ method: "POST", url: "/api/ops/waitlist/ic-7310-2026-11-21/reset" });
    expect(other.statusCode).toBe(400);
  });
});
