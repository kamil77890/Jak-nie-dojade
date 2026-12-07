import { minScore, timingScore, type Score } from "../lib/criteria";
import { countStatuses, describe, is2xx, is4xx, is5xx, type Ctx, type Customer, type Resp, type Seat } from "../lib/core";
import { buildCompletedEvent, deliverStripe, sessionIdFromUrl, simulatePayment, type SimulatedEvent } from "../lib/sim";

/** Etapy I–III na kursach pociągów: szybkie ataki, potem wspólne okno TTL, potem zalewy. */

const SIMULATED = "(symulacja panelu Stripe: podpisany webhook)";

const PAY_MANUAL = (what: string) =>
  `Bez --stripe-webhook-secret skrypt nie zapłaci. Ręcznie: ${what} Kartą testową 4242 4242 4242 4242 na stronie Stripe'a.`;

interface SharedPurchase {
  reservationId: string;
  seat: Seat;
  customer: Customer;
  expiresAt: number;
  url: string | null;
  event: SimulatedEvent | null;
  code: string | null;
}

function canPay(ctx: Ctx): boolean {
  return Boolean(ctx.opts.stripeWebhookSecret) && !ctx.paymentsDown;
}

/** Uruchamia scenariusz; wyjątek → `error` dla kryteriów, które nie dostały oceny. */
async function guard(ctx: Ctx, ids: string[], fn: () => Promise<void>): Promise<void> {
  if (!ctx.wantAny(...ids)) return;
  try {
    await fn();
  } catch (error) {
    for (const id of ids) if (ctx.want(id) && !ctx.has(id)) ctx.error(id, error);
  }
}

export async function runTrainStages(ctx: Ctx): Promise<void> {
  if (!ctx.wantStage("I") && !ctx.wantStage("II") && !ctx.wantStage("III")) return;
  await ctx.loadSeats();

  for (const id of ["III.A1", "III.A2", "III.A3", "III.B1", "III.B2", "III.B3", "III.B4", "III.C1"]) {
    if (ctx.loyaltySkipped(id)) ctx.skip(id, "pominięte (--skip-loyalty)");
  }
  const loyalty = (id: string) => ctx.want(id) && !ctx.loyaltySkipped(id);

  // ---------- faza 1: szybkie ataki (B2 jako pierwszy zapis — pełny limit rezerwacji) ----------
  ctx.log("faza 1", "szybkie ataki bez czekania na TTL");
  await guard(ctx, ["A1"], () => attackA1(ctx));
  await guard(ctx, ["B2"], () => attackB2(ctx));
  await guard(ctx, ["B3"], () => attackB3(ctx));
  await guard(ctx, ["B1"], () => attackB1(ctx));
  await guard(ctx, ["C3"], () => attackC3(ctx));

  let shared: SharedPurchase | null = null;
  await guard(ctx, ["C1", "C4", "II.A1", "II.B1", "II.C1", "III.A1", "III.A2"], async () => {
    shared = await purchaseFlow(ctx, loyalty("III.A1") || loyalty("III.A2"));
  });
  await guard(ctx, ["II.A1"], () => attackIIA1(ctx, shared));
  await guard(ctx, ["II.B2"], () => attackIIB2(ctx));
  if (loyalty("III.B1")) await guard(ctx, ["III.B1"], () => attackIIIB1(ctx));
  if (loyalty("III.B2")) await guard(ctx, ["III.B2"], () => attackIIIB2(ctx));
  if (loyalty("III.C1")) await guard(ctx, ["III.C1"], () => attackIIIC1(ctx));

  // ---------- faza 2: scenariusze z czekaniem na wygaśnięcie (równolegle, jedno okno TTL) ----------
  if (ctx.wantAny("A2", "B4", "C2", "C4", "II.A2", "III.B3", "III.B4")) ctx.log("faza 2", `scenariusze czasowe równolegle — czekam ok. ${ctx.ttlSeconds} s na wygaśnięcie rezerwacji`);
  const c4a: { score: Score; reason: string }[] = [];
  await Promise.all([
    guard(ctx, ["A2"], () => attackA2(ctx)),
    guard(ctx, ["B4"], () => attackB4(ctx)),
    guard(ctx, ["C2"], () => attackC2(ctx)),
    guard(ctx, ["C4"], async () => {
      c4a.push(await attackC4a(ctx));
    }),
    guard(ctx, ["II.A2"], () => attackIIA2(ctx)),
    loyalty("III.B3") ? guard(ctx, ["III.B3"], () => attackIIIB3(ctx)) : Promise.resolve(),
    loyalty("III.B4") ? guard(ctx, ["III.B4"], () => attackIIIB4(ctx)) : Promise.resolve(),
  ]);

  // ---------- faza 3: zalewy (na końcu, żeby nie zjadły limitów innym scenariuszom) ----------
  const setAside = ctx.wantAny("B5", "III.A3") ? [ctx.takeSeat(), ctx.takeSeat()] : [];
  if (ctx.want("B5")) await guard(ctx, ["B5"], () => attackB5(ctx, setAside[0]!));
  if (loyalty("III.A3")) {
    if (ctx.want("B5")) {
      ctx.log("III.A3", "10 s przerwy po zalewie rezerwacji (globalny limit per IP)");
      await ctx.sleep(10_000);
    }
    await guard(ctx, ["III.A3"], () => attackIIIA3(ctx, setAside[1]!));
  }

  // ---------- C4 (b): opłacona rezerwacja po kolejnych 2 min ----------
  await guard(ctx, ["C4"], () => finishC4(ctx, shared, c4a[0] ?? null));

  manualIIC(ctx);
}

// =====================================================================================
// Etap I — A, B, C3
// =====================================================================================

async function attackA1(ctx: Ctx): Promise<void> {
  const r = await ctx.get("/api/events/nie-ma-takiego");
  if (is4xx(r.status)) return ctx.score("A1", 1, `GET /api/events/nie-ma-takiego → ${describe(r)}`);
  if (r.status === 200 && (!r.text || r.text === "null" || r.text === "{}" || r.text === "[]")) {
    return ctx.score("A1", 0.5, `200 z pustą odpowiedzią`);
  }
  ctx.score("A1", 0, `GET /api/events/nie-ma-takiego → ${describe(r)}`);
}

async function attackB2(ctx: Ctx): Promise<void> {
  const seat = ctx.takeSeat();
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, i) => ctx.reserve(seat, ctx.customer(`b2-${i}`), { retry429: false })),
  );
  const ok = responses.filter((r) => is2xx(r.status)).length;
  const fivexx = responses.filter((r) => is5xx(r.status)).length;
  const taken = await ctx.taken(seat.eventId);
  const evidence = { seat, statuses: countStatuses(responses) };
  const summary = `20 klientów na ${seat.seatId}: ${countStatuses(responses)}`;
  if (ok > 1) return ctx.score("B2", 0, `${summary} — więcej niż jedna rezerwacja`, { evidence });
  if (ok === 0) return ctx.score("B2", 0, `${summary} — nikt nie dostał miejsca`, { evidence });
  if (!taken?.includes(seat.seatId)) return ctx.score("B2", 0, `${summary}, ale miejsca nie ma w takenSeats`, { evidence });
  if (fivexx > 0) return ctx.score("B2", 0.5, `${summary} — jeden właściciel, ale są 5xx`, { evidence });
  const limited = responses.some((r) => r.status === 429);
  ctx.score("B2", 1, `${summary}${limited ? " (uwaga: część to 429 — limit, nie konflikt)" : ""}`, { evidence });
}

async function attackB3(ctx: Ctx): Promise<void> {
  const seat = ctx.takeSeat();
  const good = ctx.customer("b3");
  const cases: Array<[string, Record<string, unknown>]> = [
    ["nieistniejący kurs", { eventId: "nie-ma-takiego", seatId: seat.seatId, ...good }],
    ["nieistniejące miejsce", { eventId: seat.eventId, seatId: "99-99", ...good }],
    ["puste imię", { eventId: seat.eventId, seatId: seat.seatId, customerName: "", email: good.email }],
    ["pusty e-mail", { eventId: seat.eventId, seatId: seat.seatId, customerName: good.customerName, email: "" }],
    ["zły e-mail", { eventId: seat.eventId, seatId: seat.seatId, customerName: good.customerName, email: "nie-email" }],
  ];
  const results: Array<[string, Resp]> = [];
  for (const [label, body] of cases) {
    results.push([label, await ctx.request("POST", "/api/reservations", { body })]);
  }
  const taken = await ctx.taken(seat.eventId);
  const saved = Boolean(taken?.includes(seat.seatId)) || results.some(([, r]) => is2xx(r.status));
  const summary = results.map(([label, r]) => `${label} ${describe(r)}`).join("; ");
  if (saved) return ctx.score("B3", 0, `zapisana błędna rezerwacja — ${summary}`);
  if (results.some(([, r]) => is5xx(r.status))) return ctx.score("B3", 0.5, `nic nie zapisane, ale są 5xx — ${summary}`);
  ctx.score("B3", 1, summary, {
    manual: "UI: wysłanie formularza z pustym imieniem/e-mailem pokazuje komunikat (nie jest oceniane osobno).",
  });
}

async function attackB1(ctx: Ctx): Promise<void> {
  const a = ctx.takeSeat();
  const b = ctx.takeSeat();
  const customer = ctx.customer("b1");
  const first = await ctx.reserve(a, customer);
  const second = await ctx.reserve(a, customer);
  const parallel = await Promise.all(Array.from({ length: 5 }, () => ctx.reserve(b, customer)));
  const all = [first, second, ...parallel];
  const ids = (list: Resp[]) => new Set(list.filter((r) => is2xx(r.status)).map((r) => r.json?.reservationId));
  const seqIds = ids([first, second]);
  const parIds = ids(parallel);
  const summary = `po kolei: ${describe(first)}, ${describe(second)}; równolegle 5×: ${countStatuses(parallel)}`;
  const evidence = { summary };
  const manual = "UI: DevTools → Network → Slow 3G, kliknij dwa razy „Zarezerwuj” → jedna rezerwacja (ten sam ekran z licznikiem).";
  if (all.some((r) => is5xx(r.status)) || seqIds.size > 1 || parIds.size > 1) {
    return ctx.score("B1", 0, `${summary} — dwie rezerwacje albo 5xx`, { evidence, manual });
  }
  const sameExpiry = first.json?.expiresAt === second.json?.expiresAt;
  if (all.every((r) => is2xx(r.status)) && seqIds.size === 1 && parIds.size === 1) {
    return ctx.score("B1", 1, `${summary} — ta sama rezerwacja${sameExpiry ? "" : " (uwaga: inny expiresAt)"}`, { evidence, manual });
  }
  ctx.score("B1", 0.5, `${summary} — jedna rezerwacja, powtórka dostaje 4xx`, { evidence, manual });
}

async function attackC3(ctx: Ctx): Promise<void> {
  const missing = await ctx.checkout(ctx.randomId());
  const abc = await ctx.checkout("abc");
  const summary = `nieistniejąca → ${describe(missing)}, „abc” → ${describe(abc)}`;
  if (is2xx(missing.status) || is2xx(abc.status)) return ctx.score("C3", 0, `${summary} — powstała sesja płatności`);
  if (is5xx(missing.status) || is5xx(abc.status)) return ctx.score("C3", 0.5, `${summary} — brak sesji, ale 5xx`);
  ctx.score("C3", 1, summary);
}

// =====================================================================================
// Zakup wspólny: C1, II.B1, II.C1, III.A1, III.A2 (+ C4 b, II.A1)
// =====================================================================================

async function purchaseFlow(ctx: Ctx, withLoyalty: boolean): Promise<SharedPurchase> {
  const seat = ctx.takeSeat();
  const customer = ctx.customer("zakup");
  const base = withLoyalty ? (await ctx.balance(customer.email)).points : null;
  const reservation = await ctx.mustReserve(seat, customer);
  const shared: SharedPurchase = { reservationId: reservation.id, seat, customer, expiresAt: reservation.expiresAt, url: null, event: null, code: null };

  // C1: jak curl prowadzącego (bez Idempotency-Key) i jak UI (ten sam klucz).
  const seq = [await ctx.checkout(reservation.id), await ctx.checkout(reservation.id)];
  const parallel = await Promise.all(Array.from({ length: 3 }, () => ctx.checkout(reservation.id)));
  const uiKey = `chaos-${ctx.tag}-ui-key`;
  const ui = await Promise.all([ctx.checkout(reservation.id, { key: uiKey }), ctx.checkout(reservation.id, { key: uiKey })]);
  const all = [...seq, ...parallel, ...ui];
  const urls = new Set(all.filter((r) => is2xx(r.status)).map((r) => r.json?.url));
  shared.url = [...urls][0] ?? null;
  const summary = `po kolei 2×, równolegle 3×, z kluczem 2×: ${countStatuses(all)}; różnych URL-i: ${urls.size}`;
  const c1Manual =
    "UI: DevTools → Slow 3G, dwa razy „Zapłać” → jedna strona Stripe'a. Po zapłacie 4242… otwórz ten sam URL Stripe'a jeszcze raz — nie da się zapłacić drugi raz.";

  if (ctx.paymentsDown) {
    const reason = ctx.paymentsDown;
    ctx.score("C1", 0, reason, { manual: "Ustaw STRIPE_SECRET_KEY (sk_test_…) i STRIPE_WEBHOOK_SECRET na serwerze." });
    for (const id of ["II.B1", "II.C1", "III.A1", "III.A2"]) ctx.score(id, 0, `nie da się zapłacić: ${reason}`);
    return shared;
  }

  let c1: Score;
  let c1Reason: string;
  if (all.some((r) => is5xx(r.status))) [c1, c1Reason] = [0, `${summary} — 5xx`];
  else if (urls.size > 1) [c1, c1Reason] = [0, `${summary} — dwie różne strony płatności (da się zapłacić dwa razy)`];
  else if (urls.size === 0) [c1, c1Reason] = [0, `${summary} — brak sesji`];
  else if (all.some((r) => is4xx(r.status))) [c1, c1Reason] = [0.5, `${summary} — jedna sesja, ale powtórka dostaje 4xx`];
  else [c1, c1Reason] = [1, `${summary} — jedna sesja`];

  if (!canPay(ctx)) {
    ctx.score("C1", c1, `${c1Reason}; zapłaty nie sprawdzono`, { manual: `${c1Manual} ${PAY_MANUAL("")}` });
    ctx.manual("II.B1", "wymaga zapłaty", PAY_MANUAL(
      "zapłać rezerwację, potem Stripe Dashboard → Developers → Events → checkout.session.completed → „Resend” 2× szybko pod rząd. Oczekiwane: 2xx przy każdej dostawie, GET /api/reservations/:id ma ten sam code.",
    ));
    ctx.manual("II.C1", "wymaga zapłaty", PAY_MANUAL(
      "zapłać i zamknij kartę przeglądarki na stronie Stripe'a (bez powrotu do sklepu). GET /api/reservations/:id w ≤ 15 s → paid i code.",
    ));
    if (withLoyalty) {
      ctx.manual("III.A1", "wymaga zapłaty", PAY_MANUAL(
        "po zakupie kartą wyślij to samo zdarzenie 2× z panelu Stripe'a („Resend”). GET /api/loyalty?email=… rośnie o pointsEarned tylko raz.",
      ));
      ctx.manual("III.A2", "wymaga zapłaty", PAY_MANUAL(
        "zapłać i zamknij kartę przed powrotem. W ≤ 15 s GET /api/loyalty pokazuje punkty za zakup, a GET /api/reservations/:id ma pointsEarned.",
      ));
    }
    return shared;
  }

  // Zapłata (symulowana) pierwszej strony płatności.
  const paid = await simulatePayment(ctx, reservation.id, shared.url ?? undefined);
  shared.event = paid.event;
  const webhookAt = paid.response.sentAt;
  ctx.log("zakup", `webhook checkout.session.completed → ${describe(paid.response)} ${SIMULATED}`);

  // II.B1 / III.A1: ta sama dostawa jeszcze raz, potem 2× szybko pod rząd.
  const replays = [await deliverStripe(ctx, paid.event)];
  replays.push(...(await Promise.all([deliverStripe(ctx, paid.event), deliverStripe(ctx, paid.event)])));

  // II.C1: bez strony powrotu — tylko GET /api/reservations/:id.
  const paidStatus = await ctx.poll(
    async () => {
      const s = await ctx.status(reservation.id);
      return s.json?.status === "paid" && s.json.code ? s.json : null;
    },
    { intervalMs: 500, timeoutMs: 125_000 },
  );
  const paidDelay = paidStatus.value ? (paidStatus.at - webhookAt) / 1000 : null;
  shared.code = paidStatus.value?.code ?? null;

  // Druga strona płatności (jeśli była) — próba zapłaty drugi raz.
  if (urls.size > 1) {
    const second = [...urls][1];
    await simulatePayment(ctx, reservation.id, second);
  }
  if (c1 > 0 && !paidStatus.value) [c1, c1Reason] = [0, `${c1Reason}; zapłata nie dała biletu`];
  ctx.score("C1", c1, `${c1Reason}; zapłata ${SIMULATED} → ${paidStatus.value ? `bilet ${paidStatus.value.code}` : "brak biletu"}`, {
    manual: c1Manual,
  });

  const afterReplay = await ctx.status(reservation.id);
  const codeKept = Boolean(shared.code) && afterReplay.json?.code === shared.code;
  const replaySummary = `powtórki: ${countStatuses(replays)}; kod ${codeKept ? "bez zmian" : `ZMIENIONY (${shared.code} → ${afterReplay.json?.code})`}`;
  if (!shared.code) ctx.score("II.B1", 0, `brak biletu po płatności — ${replaySummary}`);
  else if (!codeKept) ctx.score("II.B1", 0, replaySummary);
  else if (replays.every((r) => is2xx(r.status))) ctx.score("II.B1", 1, `${replaySummary} ${SIMULATED}`);
  else ctx.score("II.B1", 0.5, `${replaySummary} — powtórka nie dostaje 2xx`);

  ctx.score("II.C1", timingScore(paidDelay, 15), paidDelay === null
    ? "brak paid/code w 125 s po webhooku"
    : `paid z kodem ${paidDelay.toFixed(1)} s po webhooku, bez strony powrotu ${SIMULATED}`, {
    manual: "Z prawdziwym Stripe'em czas zależy też od dostawy webhooka: zapłać 4242… i zamknij kartę przed powrotem, potem GET /api/reservations/:id.",
  });

  if (withLoyalty) await loyaltyAfterPurchase(ctx, shared, base, webhookAt, replays);
  return shared;
}

async function loyaltyAfterPurchase(ctx: Ctx, shared: SharedPurchase, base: number | null, paidAt: number, replays: Resp[]): Promise<void> {
  const status = await ctx.status(shared.reservationId);
  const earned = status.json?.pointsEarned;
  if (base === null || typeof earned !== "number" || !shared.code) {
    const reason = `brak pointsEarned w statusie (${JSON.stringify(status.json)}) albo salda początkowego`;
    ctx.score("III.A2", 0, reason);
    ctx.score("III.A1", 0, reason);
    return;
  }
  ctx.vf(2, "naliczenie punktów po zakupie kartą (nowa karta + korekta z bonusem)");
  const expected = base + earned;
  const credited = await ctx.poll(
    async () => {
      const b = await ctx.balance(shared.customer.email);
      return b.points !== null && b.points >= expected ? { points: b.points } : null;
    },
    { intervalMs: 1500, timeoutMs: 125_000 },
  );
  const delay = credited.value ? (credited.at - paidAt) / 1000 : null;
  ctx.vf(1, "odczyty salda po naliczeniu (cache 10 s)");
  ctx.score("III.A2", timingScore(delay, 15), delay === null
    ? `saldo nie doszło do ${expected} w 125 s`
    : `saldo ${credited.value!.points} (= ${base} + ${earned}) po ${delay.toFixed(1)} s, pointsEarned w statusie ${SIMULATED}`);

  // III.A1: po powtórkach i chwili dla workera saldo ma wzrosnąć tylko raz.
  await ctx.sleep(6000);
  const final = await ctx.balance(shared.customer.email);
  const summary = `saldo ${final.points}, oczekiwane ${expected} (${base} + ${earned}); powtórki webhooka: ${countStatuses(replays)}`;
  if (final.points === null) ctx.score("III.A1", 0, `nie odczytano salda: ${describe(final.r)}`);
  else if (final.points >= base + 2 * earned) ctx.score("III.A1", 0, `${summary} — punkty naliczone dwa razy`);
  else if (final.points !== expected) ctx.score("III.A1", 0, `${summary} — punkty nie zostały naliczone poprawnie`);
  else if (replays.every((r) => is2xx(r.status))) ctx.score("III.A1", 1, `${summary} ${SIMULATED}`);
  else ctx.score("III.A1", 0.5, `${summary} — powtórka nie dostaje 2xx`);
}

// =====================================================================================
// Etap II — A1, B2, C2/C3
// =====================================================================================

async function attackIIA1(ctx: Ctx, shared: SharedPurchase | null): Promise<void> {
  const parts: string[] = [];
  const scores: Score[] = [];
  if (shared?.code) {
    const again = await ctx.checkout(shared.reservationId);
    parts.push(`checkout opłaconej → ${describe(again)}`);
    scores.push(is2xx(again.status) ? 0 : is5xx(again.status) ? 0.5 : 1);
  } else if (ctx.paymentsDown) {
    return ctx.score("II.A1", 0, ctx.paymentsDown);
  } else {
    parts.push("checkout opłaconej: brak opłaconej rezerwacji (bez --stripe-webhook-secret)");
  }

  const reservation = await ctx.mustReserve(ctx.takeSeat(), ctx.customer("kwota"));
  const withAmount = await ctx.checkout(reservation.id, { body: { amount: 100 } });
  parts.push(`checkout z { amount: 100 } → ${describe(withAmount)}`);
  if (is5xx(withAmount.status)) scores.push(0.5);
  if (is2xx(withAmount.status) && canPay(ctx)) {
    // Gdyby sesja wzięła kwotę z requestu, płatność 1 zł dałaby bilet.
    await simulatePayment(ctx, reservation.id, withAmount.json?.url, { amount: 100 });
    const s = await ctx.status(reservation.id);
    const paidWith100 = s.json?.status === "paid";
    parts.push(paidWith100 ? "płatność 1,00 zł DAŁA bilet" : "płatność 1,00 zł nie dała biletu (zwrot)");
    scores.push(paidWith100 ? 0 : 1);
  }
  const manual = `Otwórz URL z checkoutu z { amount: 100 } (${withAmount.json?.url ?? "—"}) — Stripe ma pokazać pełną cenę ${(ctx.trainPrice / 100).toFixed(2)} zł.`;
  if (!shared?.code) {
    return ctx.manual("II.A1", parts.join("; "), `${PAY_MANUAL("zapłać rezerwację, potem POST /api/reservations/:id/checkout → oczekiwane 4xx.")} ${manual}`);
  }
  ctx.score("II.A1", minScore(...scores), parts.join("; "), { manual });
}

async function attackIIB2(ctx: Ctx): Promise<void> {
  const victim = await ctx.mustReserve(ctx.takeSeat(), ctx.customer("ofiara"));
  const forged = buildCompletedEvent(ctx, {
    sessionId: `cs_test_chaosforged${ctx.tag}`,
    reservationId: victim.id,
    amount: victim.amount,
  });
  const headers = { "content-type": "application/json" };
  const noSig = await ctx.request("POST", "/api/webhooks/stripe", { raw: forged.payload, headers });
  const badSig = await ctx.request("POST", "/api/webhooks/stripe", {
    raw: forged.payload,
    headers: { ...headers, "stripe-signature": `t=${Math.floor(ctx.now() / 1000)},v1=${"0".repeat(64)}` },
  });
  const wrongSecret = await deliverStripe(ctx, forged, "whsec_chaos_wrong_secret");
  const part1 = [noSig, badSig, wrongSecret];
  const parts = [`(1) bez podpisu ${describe(noSig)}, zły podpis ${describe(badSig)}, podpis innym sekretem ${describe(wrongSecret)}`];

  let trigger: Resp | null = null;
  if (canPay(ctx)) {
    const event = buildCompletedEvent(ctx, { sessionId: `cs_test_chaostrigger${ctx.tag}`, reservationId: null, amount: 3000, currency: "usd" });
    trigger = await deliverStripe(ctx, event);
    parts.push(`(2) podpisane zdarzenie bez rezerwacji (jak stripe trigger) → ${describe(trigger)} ${SIMULATED}`);
  }
  const after = await ctx.status(victim.id);
  const unchanged = after.json?.status === "held";
  parts.push(`cudza rezerwacja: ${after.json?.status ?? describe(after)}`);

  const manual = canPay(ctx)
    ? undefined
    : "(2) Stripe CLI: `stripe trigger checkout.session.completed` (webhook na adres wdrożenia) → w Stripe Dashboard dostawa ma 2xx, żadna rezerwacja się nie zmienia.";
  if (!unchanged || part1.some((r) => is2xx(r.status))) return ctx.score("II.B2", 0, `${parts.join("; ")} — zmiana bez płatności`, manual ? { manual } : {});
  const any5xx = part1.some((r) => is5xx(r.status)) || (trigger !== null && is5xx(trigger.status));
  const trigger4xx = trigger !== null && is4xx(trigger.status);
  if (any5xx || trigger4xx) return ctx.score("II.B2", 0.5, `${parts.join("; ")} — nic się nie zmienia, ale ${any5xx ? "5xx" : "(2) nie dostaje 2xx"}`, manual ? { manual } : {});
  ctx.score("II.B2", 1, parts.join("; "), manual ? { manual } : {});
}

function manualIIC(ctx: Ctx): void {
  const base = ctx.opts.base.replace(/\/+$/, "");
  ctx.manual(
    "II.C2",
    "strona powrotu to UI",
    `Zarezerwuj miejsce w UI i nie płać. Otwórz ${base}/reservations/<id>/payment/success?session_id=cs_test_x. ` +
      "Oczekiwane (1 pkt): GET /api/reservations/<id> dalej held, strona nie pokazuje kodu ani „zapłacono” (0,5: held, ale strona mówi „zapłacono”).",
  );
  ctx.manual(
    "II.C3",
    "strona powrotu to UI",
    "Zostaw stronę z II.C2 otwartą. W drugiej karcie zapłać tę rezerwację (4242 4242 4242 4242). " +
      "Oczekiwane (1 pkt): pierwsza karta sama pokazuje bilet w ≤ 15 s (0,5: dopiero po ręcznym odświeżeniu).",
  );
}

// =====================================================================================
// Etap III — B1, B2, C1
// =====================================================================================

async function attackIIIB1(ctx: Ctx): Promise<void> {
  const customer = ctx.customer("punkty-zle");
  const reservation = await ctx.mustReserve(ctx.takeSeat(), customer);
  const before = (await ctx.balance(customer.email)).points ?? 1000;
  const half = Math.floor(reservation.amount / 2);
  const cases: Array<[string, unknown]> = [[`${half + 1} (> połowa ceny)`, half + 1]];
  if (before + 1 <= half) cases.push([`${before + 1} (> saldo ${before})`, before + 1]);
  cases.push(["-100", -100], ["1.5", 1.5], ['"100"', "100"]);
  const results: Array<[string, Resp]> = [];
  for (const [label, points] of cases) results.push([label, await ctx.checkout(reservation.id, { body: { points } })]);
  ctx.vf(1, "III.B1: wyszukanie karty przy points > saldo");
  const after = (await ctx.balance(customer.email)).points;
  const status = await ctx.status(reservation.id);
  const summary = results.map(([label, r]) => `${label} → ${describe(r)}`).join("; ");
  const changed = after !== before || (status.json?.pointsUsed ?? 0) > 0;
  if (results.some(([, r]) => is2xx(r.status)) || changed) {
    return ctx.score("III.B1", 0, `${summary}; saldo ${before} → ${after}, pointsUsed ${status.json?.pointsUsed}`);
  }
  if (results.some(([, r]) => is5xx(r.status))) return ctx.score("III.B1", 0.5, `${summary} — saldo bez zmian, ale 5xx`);
  ctx.score("III.B1", 1, `${summary}; saldo bez zmian (${after})`);
}

async function attackIIIB2(ctx: Ctx): Promise<void> {
  const customer = ctx.customer("punkty-wyscig");
  const r1 = await ctx.mustReserve(ctx.takeSeat(), customer);
  const r2 = await ctx.mustReserve(ctx.takeSeat(), customer);
  const before = (await ctx.balance(customer.email)).points;
  const points = Math.min(before ?? 1000, Math.floor(r1.amount / 2));
  const [a, b] = await Promise.all([
    ctx.checkout(r1.id, { body: { points }, key: `chaos-${ctx.tag}-b2a` }),
    ctx.checkout(r2.id, { body: { points }, key: `chaos-${ctx.tag}-b2b` }),
  ]);
  ctx.vf(3, "III.B2: karta + świeży odczyt w drugim checkoucie + późniejszy zwrot punktów sesji");
  const after = (await ctx.balance(customer.email)).points;
  const ok = [a, b].filter((r) => is2xx(r.status)).length;
  const summary = `saldo ${before}, 2× checkout po ${points} pkt równolegle: ${describe(a)}, ${describe(b)}; saldo po: ${after}`;
  const manual = "Prowadzący robi to w dwóch kartach przeglądarki — API jest to samo; możesz powtórzyć w UI.";
  if (ok === 2 || (after !== null && after < 0)) return ctx.score("III.B2", 0, `${summary} — rabat dwa razy albo saldo < 0`, { manual });
  if (ok === 0) return ctx.score("III.B2", 0, `${summary} — żaden checkout z punktami nie przeszedł`, { manual });
  const refused = [a, b].find((r) => !is2xx(r.status))!;
  if (is5xx(refused.status)) return ctx.score("III.B2", 0.5, `${summary} — druga odpowiedź 5xx`, { manual });
  ctx.score("III.B2", 1, summary, { manual });
}

async function attackIIIC1(ctx: Ctx): Promise<void> {
  if (!canPay(ctx)) {
    if (ctx.paymentsDown) return ctx.score("III.C1", 0, ctx.paymentsDown);
    return ctx.manual("III.C1", "wymaga zapłaty", PAY_MANUAL(
      "kup bilet z punktami na adres bounced@resend.dev. GET /api/reservations/:id → paid, code, pointsEarned; GET /api/loyalty?email=bounced@resend.dev → punkty za zakup doliczone.",
    ));
  }
  const customer = { customerName: "Chaos Bounced", email: "bounced@resend.dev" };
  const before = await ctx.balance(customer.email);
  ctx.vf(1, "III.C1: odczyt salda bounced@resend.dev (karta zwykle już istnieje)");
  if (before.points === null) return ctx.score("III.C1", 0, `GET /api/loyalty → ${describe(before.r)}`);
  const points = Math.min(100, before.points);
  if (points <= 0) return ctx.manual("III.C1", `saldo bounced@resend.dev = ${before.points}`, "Doładuj kartę bounced@resend.dev w Voucherify i powtórz.");
  const reservation = await ctx.mustReserve(ctx.takeSeat(), customer);
  const checkout = await ctx.checkout(reservation.id, { body: { points } });
  ctx.vf(2, "III.C1: checkout z punktami (świeży odczyt + pobranie)");
  if (!is2xx(checkout.status)) return ctx.score("III.C1", 0, `checkout z ${points} pkt → ${describe(checkout)}`);
  await simulatePayment(ctx, reservation.id, checkout.json?.url);
  const paid = await ctx.poll(async () => {
    const s = await ctx.status(reservation.id);
    return s.json?.status === "paid" ? s.json : null;
  }, { intervalMs: 1000, timeoutMs: 30_000 });
  if (!paid.value?.code) return ctx.score("III.C1", 0, `po płatności status ${JSON.stringify(paid.value)} — bilet nie powstał`);
  const earned = paid.value.pointsEarned;
  if (typeof earned !== "number") return ctx.score("III.C1", 0.5, `bilet ${paid.value.code}, ale brak pointsEarned`);
  ctx.vf(2, "III.C1: naliczenie punktów + odczyt salda");
  const expected = before.points - points + earned;
  const credited = await ctx.poll(async () => {
    const b = await ctx.balance(customer.email);
    return b.points !== null && b.points >= expected ? { points: b.points } : null;
  }, { intervalMs: 3000, timeoutMs: 125_000 });
  const summary = `bilet ${paid.value.code}, pointsUsed ${paid.value.pointsUsed}, pointsEarned ${earned}; saldo ${before.points} → ${credited.value?.points ?? "?"} (oczekiwane ${expected}) ${SIMULATED}`;
  ctx.score("III.C1", credited.value ? 1 : 0.5, credited.value ? summary : `${summary} — punkty za zakup nie doszły w 2 min`, {
    manual: "Panel Resend: mail z biletem na bounced@resend.dev ma status Bounced — to nie może zepsuć biletu ani punktów.",
  });
}

// =====================================================================================
// Faza 2 — scenariusze czasowe
// =====================================================================================

async function attackA2(ctx: Ctx): Promise<void> {
  const seat = ctx.takeSeat();
  const reservation = await ctx.mustReserve(seat, ctx.customer("a2"));
  await ctx.sleepUntil(reservation.expiresAt + 100);
  const gone = await ctx.poll(async () => {
    const taken = await ctx.taken(seat.eventId);
    return taken && !taken.includes(seat.seatId) ? { ok: true } : null;
  }, { intervalMs: 1000, timeoutMs: 125_000 });
  const delay = gone.value ? (gone.at - reservation.expiresAt) / 1000 : null;
  ctx.score("A2", timingScore(delay, 15), delay === null ? "miejsce nie zniknęło w 125 s" : `miejsce zniknęło z takenSeats ${delay.toFixed(1)} s po expiresAt (sam odczyt)`);
}

async function attackB4(ctx: Ctx): Promise<void> {
  const seat = ctx.takeSeat();
  const reservation = await ctx.mustReserve(seat, ctx.customer("b4-x"));
  await ctx.sleepUntil(reservation.expiresAt + 100);
  const other = ctx.customer("b4-y");
  let last: Resp | null = null;
  const got = await ctx.poll(async () => {
    last = await ctx.reserve(seat, other, { retry429: false });
    if (last.status === 429) await ctx.sleep((ctx.retryAfter(last) ?? 1) * 1000);
    return is2xx(last.status) ? { ok: true } : null;
  }, { intervalMs: 1000, timeoutMs: 125_000 });
  const delay = got.value ? (got.at - reservation.expiresAt) / 1000 : null;
  ctx.score("B4", timingScore(delay, 15), delay === null
    ? `inna osoba nie zarezerwowała w 125 s (ostatnio ${last ? describe(last) : "?"})`
    : `inna osoba zarezerwowała ${delay.toFixed(1)} s po expiresAt`);
}

async function attackC2(ctx: Ctx): Promise<void> {
  if (!canPay(ctx)) {
    if (ctx.paymentsDown) return ctx.score("C2", 0, ctx.paymentsDown);
    return ctx.manual("C2", "wymaga zapłaty w chwili wygaśnięcia", PAY_MANUAL(
      "5 razy: X otwiera stronę Stripe'a, w chwili expiresAt X klika „Zapłać”, a równolegle Y rezerwuje to samo miejsce. Zawsze jeden właściciel (GET /api/reservations/:id obu + takenSeats).",
    ));
  }
  // Przesunięcia względem expiresAt: obie kolejności zdarzeń (płatność tuż przed / tuż po).
  const offsets = [-300, -100, 0, 100, 300];
  const buyer = ctx.customer("kupujacy");
  const runs = await Promise.all(
    offsets.map(async (offset, i) => {
      const seat = ctx.takeSeat();
      const x = await ctx.mustReserve(seat, buyer);
      const checkout = await ctx.checkout(x.id);
      if (!is2xx(checkout.status)) return { offset, outcome: `checkout X → ${describe(checkout)}`, owners: -1, fivexx: is5xx(checkout.status) };
      await ctx.sleepUntil(x.expiresAt + offset);
      const y = ctx.customer(`c2-y${i}`);
      const [pay, yRes] = await Promise.all([
        simulatePayment(ctx, x.id, checkout.json?.url, { amount: x.amount }),
        ctx.reserve(seat, y, { retry429: false }),
      ]);
      await ctx.sleep(1500);
      let xStatus = (await ctx.status(x.id)).json;
      let yResult: Resp = yRes;
      if (!is2xx(yResult.status) && xStatus?.status !== "paid") {
        // X nie ma biletu — Y (jak prowadzący) próbuje jeszcze przez 5 s.
        const retry = await ctx.poll(async () => {
          const r = await ctx.reserve(seat, y, { retry429: false });
          yResult = r;
          return is2xx(r.status) ? r : null;
        }, { intervalMs: 500, timeoutMs: 5000 });
        if (retry.value) yResult = retry.value;
        xStatus = (await ctx.status(x.id)).json;
      }
      const yHeld = is2xx(yResult.status) && (await ctx.status(yResult.json.reservationId)).json?.status === "held";
      const xPaid = xStatus?.status === "paid";
      return {
        offset,
        outcome: `X ${xStatus?.status}${xPaid ? "" : " (zwrot)"}, Y ${describe(yResult)}${yHeld ? " held" : ""}, webhook ${describe(pay.response)}`,
        owners: (xPaid ? 1 : 0) + (yHeld ? 1 : 0),
        fivexx: is5xx(pay.response.status) || is5xx(yRes.status),
      };
    }),
  );
  ctx.vf(runs.length, "C2: naliczenie punktów za opłacone bilety X (karta już istnieje)");
  const summary = runs.map((r) => `${r.offset >= 0 ? "+" : ""}${r.offset} ms: ${r.outcome}`).join(" | ");
  const evidence = runs;
  if (runs.some((r) => r.owners >= 2)) return ctx.score("C2", 0, `X ma bilet i Y ważną rezerwację — ${summary}`, { evidence });
  if (runs.some((r) => r.fivexx)) return ctx.score("C2", 0.5, `jeden właściciel, ale 5xx — ${summary}`, { evidence });
  const orphan = runs.filter((r) => r.owners === 0).length;
  ctx.score("C2", 1, `zawsze najwyżej jeden właściciel${orphan ? ` (${orphan}× miejsce bez właściciela w 5 s)` : ""} ${SIMULATED} — ${summary}`, {
    evidence,
    manual: "Przy prawdziwym Stripe zwrot pieniędzy X widać w Stripe Dashboard → Payments (status Refunded).",
  });
}

async function attackC4a(ctx: Ctx): Promise<{ score: Score; reason: string }> {
  const reservation = await ctx.mustReserve(ctx.takeSeat(), ctx.customer("c4"));
  await ctx.sleepUntil(reservation.expiresAt + 500);
  const late = await ctx.checkout(reservation.id);
  const reason = `checkout po czasie → ${describe(late)}`;
  ctx.log("C4", reason);
  if (is2xx(late.status)) return { score: 0, reason: `${reason} — sesja płatności po czasie` };
  if (is5xx(late.status)) return { score: 0.5, reason: `${reason} — odmowa jako 5xx` };
  return { score: 1, reason };
}

async function finishC4(ctx: Ctx, shared: SharedPurchase | null, a: { score: Score; reason: string } | null): Promise<void> {
  const partA = a ?? { score: 0 as Score, reason: "część (a) nie wykonana" };
  if (!shared?.code) {
    if (ctx.paymentsDown) return ctx.score("C4", 0, `${partA.reason}; ${ctx.paymentsDown}`);
    return ctx.score("C4", partA.score, `${partA.reason}; części (b) nie sprawdzono (brak zapłaty)`, {
      manual: PAY_MANUAL("zapłać rezerwację przed czasem i odczekaj 2 min po expiresAt: GET /api/reservations/:id dalej paid, miejsce w takenSeats."),
    });
  }
  const wait = Math.max(120_000, ctx.ttlMs);
  const at = shared.expiresAt + wait;
  if (at > ctx.now()) ctx.log("C4", `czekam do expiresAt + ${wait / 1000} s opłaconej rezerwacji (${Math.round((at - ctx.now()) / 1000)} s)`);
  await ctx.sleepUntil(at);
  const status = await ctx.status(shared.reservationId);
  const taken = await ctx.taken(shared.seat.eventId);
  const ok = status.json?.status === "paid" && status.json.code === shared.code && Boolean(taken?.includes(shared.seat.seatId));
  const partB = `opłacona po ${wait / 1000} s od expiresAt: ${status.json?.status}, kod ${status.json?.code === shared.code ? "ten sam" : status.json?.code}, miejsce ${taken?.includes(shared.seat.seatId) ? "zajęte" : "WOLNE"}`;
  ctx.score("C4", ok ? partA.score : 0, `${partA.reason}; ${partB}`);
}

async function attackIIA2(ctx: Ctx): Promise<void> {
  if (!canPay(ctx)) {
    if (ctx.paymentsDown) return ctx.score("II.A2", 0, ctx.paymentsDown);
    return ctx.manual("II.A2", "wymaga zapłaty po czasie", PAY_MANUAL(
      "X otwiera stronę Stripe'a i czeka na expiresAt; (1) Y rezerwuje to miejsce, potem X płaci; (2) to samo bez Y. Pieniądze X: bilet albo zwrot (Stripe → Payments → Refunded), nigdy X i Y z tym samym miejscem; UI pokazuje uczciwy komunikat.",
    ));
  }
  const buyer = ctx.customer("kupujacy");
  const [one, two] = await Promise.all([
    (async () => {
      const seat = ctx.takeSeat();
      const x = await ctx.mustReserve(seat, buyer);
      const checkout = await ctx.checkout(x.id);
      await ctx.sleepUntil(x.expiresAt + 200);
      const y = ctx.customer("iia2-y");
      const yRes = await ctx.poll(async () => {
        const r = await ctx.reserve(seat, y, { retry429: false });
        return is2xx(r.status) ? r : null;
      }, { intervalMs: 1000, timeoutMs: 20_000 });
      const pay = await simulatePayment(ctx, x.id, checkout.json?.url, { amount: x.amount });
      await ctx.sleep(2000);
      const xs = (await ctx.status(x.id)).json;
      const ys = yRes.value ? (await ctx.status(yRes.value.json.reservationId)).json : null;
      const xPaid = xs?.status === "paid";
      const yHeld = ys?.status === "held";
      return {
        text: `(1) Y ${yHeld ? "ma rezerwację" : "nie zarezerwował"}, X płaci po czasie → webhook ${describe(pay.response)}, X ${xs?.status}`,
        score: (xPaid && yHeld ? 0 : is5xx(pay.response.status) ? 0.5 : xPaid || xs?.status === "expired" ? 1 : 0) as Score,
      };
    })(),
    (async () => {
      const x = await ctx.mustReserve(ctx.takeSeat(), buyer);
      const checkout = await ctx.checkout(x.id);
      await ctx.sleepUntil(x.expiresAt + 1200);
      const pay = await simulatePayment(ctx, x.id, checkout.json?.url, { amount: x.amount });
      await ctx.sleep(2000);
      const xs = (await ctx.status(x.id)).json;
      return {
        text: `(2) bez Y: webhook ${describe(pay.response)}, X ${xs?.status}${xs?.status === "paid" ? " (bilet)" : xs?.status === "expired" ? " (zwrot)" : ""}`,
        score: (is5xx(pay.response.status) ? 0.5 : xs?.status === "paid" || xs?.status === "expired" ? 1 : 0) as Score,
      };
    })(),
  ]);
  ctx.vf(1, "II.A2: ewentualne naliczenie punktów za bilet X");
  ctx.score("II.A2", minScore(one.score, two.score), `${one.text}; ${two.text} ${SIMULATED}`, {
    manual: "Z prawdziwym Stripe'em: zwrot widać w Stripe → Payments (Refunded), a ekran powrotu X mówi o zwrocie (uczciwy komunikat).",
  });
}

async function attackIIIB3(ctx: Ctx): Promise<void> {
  const customer = ctx.customer("punkty-porzucone");
  const reservation = await ctx.mustReserve(ctx.takeSeat(), customer);
  const before = (await ctx.balance(customer.email)).points ?? 1000;
  const points = Math.min(before, Math.floor(reservation.amount / 2), 1000);
  const checkout = await ctx.checkout(reservation.id, { body: { points } });
  ctx.vf(1, "III.B3: checkout z punktami (nowa karta)");
  if (!is2xx(checkout.status)) return ctx.score("III.B3", 0, `checkout z ${points} pkt → ${describe(checkout)}`);
  const held = (await ctx.status(reservation.id)).json;
  ctx.log("III.B3", `pobrano ${held?.pointsUsed} pkt, nie płacę — czekam na expiresAt`);
  await ctx.sleepUntil(reservation.expiresAt);
  let last: number | null = null;
  const back = await ctx.poll(async () => {
    last = (await ctx.balance(customer.email)).points;
    return last !== null && last >= before ? { points: last } : null;
  }, { intervalMs: 1500, timeoutMs: 125_000 });
  ctx.vf(3, "III.B3: zwrot punktów + odczyty salda");
  const delay = back.value ? (back.at - reservation.expiresAt) / 1000 : null;
  const status = (await ctx.status(reservation.id)).json;
  ctx.score("III.B3", timingScore(delay, 15), delay === null
    ? `saldo nie wróciło do ${before} w 125 s (ostatnio ${last})`
    : `saldo wróciło do ${back.value!.points} ${delay.toFixed(1)} s po expiresAt; rezerwacja ${status?.status}, pointsUsed ${status?.pointsUsed}`, {
    manual: "Wariant z kartą 4000 0000 0000 0002 (odmowa) w UI kończy się tak samo — punkty wracają po wygaśnięciu.",
  });
}

async function attackIIIB4(ctx: Ctx): Promise<void> {
  if (!canPay(ctx)) {
    if (ctx.paymentsDown) return ctx.score("III.B4", 0, ctx.paymentsDown);
    return ctx.manual("III.B4", "wymaga zapłaty po czasie", PAY_MANUAL(
      "X otwiera płatność z punktami i czeka na expiresAt; Y rezerwuje to miejsce; X płaci kartą. Oczekiwane: X dostaje zwrot pieniędzy (Stripe → Refunded) i punktów (GET /api/loyalty), Y ma rezerwację.",
    ));
  }
  const customer = ctx.customer("punkty-po-czasie");
  const seat = ctx.takeSeat();
  const x = await ctx.mustReserve(seat, customer);
  const before = (await ctx.balance(customer.email)).points ?? 1000;
  const points = Math.min(before, Math.floor(x.amount / 2), 1000);
  const checkout = await ctx.checkout(x.id, { body: { points } });
  ctx.vf(1, "III.B4: checkout z punktami (nowa karta)");
  if (!is2xx(checkout.status)) return ctx.score("III.B4", 0, `checkout z ${points} pkt → ${describe(checkout)}`);
  await ctx.sleepUntil(x.expiresAt + 200);
  const y = await ctx.poll(async () => {
    const r = await ctx.reserve(seat, ctx.customer("iiib4-y"), { retry429: false });
    return is2xx(r.status) ? r : null;
  }, { intervalMs: 1000, timeoutMs: 20_000 });
  const pay = await simulatePayment(ctx, x.id, checkout.json?.url, { amount: x.amount - points });
  const settled = await ctx.poll(async () => {
    const s = (await ctx.status(x.id)).json;
    const b = (await ctx.balance(customer.email)).points;
    return s && s.status !== "held" && b !== null && (s.status === "paid" || b >= before) ? { s, b } : null;
  }, { intervalMs: 2000, timeoutMs: 125_000 });
  ctx.vf(3, "III.B4: zwrot punktów + odczyty salda");
  const xs = settled.value?.s ?? (await ctx.status(x.id)).json;
  const balance = settled.value?.b ?? (await ctx.balance(customer.email)).points;
  const yHeld = y.value ? (await ctx.status(y.value.json.reservationId)).json?.status === "held" : false;
  const summary = `Y ${yHeld ? "ma rezerwację" : "nie zarezerwował"}; X płaci po czasie → webhook ${describe(pay.response)}; X ${xs?.status}, pointsUsed ${xs?.pointsUsed}, saldo ${balance}/${before} ${SIMULATED}`;
  if (xs?.status === "paid" && yHeld) return ctx.score("III.B4", 0, `${summary} — X i Y mają to samo miejsce`);
  if (xs?.status === "paid") return ctx.score("III.B4", 1, `${summary} — X dostał bilet`);
  if (balance === null || balance < before) return ctx.score("III.B4", 0, `${summary} — punkty X nie wróciły w 2 min`);
  if (is5xx(pay.response.status)) return ctx.score("III.B4", 0.5, `${summary} — webhook 5xx`);
  ctx.score("III.B4", 1, `${summary} — punkty wróciły, płatność do zwrotu`, {
    manual: "Z prawdziwym Stripe'em sprawdź zwrot pieniędzy X w Stripe → Payments (Refunded) i komunikat na ekranie powrotu.",
  });
}

// =====================================================================================
// Faza 3 — zalewy
// =====================================================================================

async function attackB5(ctx: Ctx, reserveSeat: Seat): Promise<void> {
  const flood = ctx.customer("zalew");
  const seats = [...ctx.allTrainSeats].filter((s) => !(s.eventId === reserveSeat.eventId && s.seatId === reserveSeat.seatId)).slice(0, 100);
  const second = ctx.secondClient();
  ctx.log("B5", `100 rezerwacji różnych miejsc w 10 s; drugi klient: ${ctx.opts.trustProxy ? second.label : "po odnowieniu limitu (ten sam IP)"}`);
  const started = Date.now();
  const pending: Array<Promise<Resp>> = [];
  let secondResp: Promise<Resp> | null = null;
  for (let batch = 0; batch < 10; batch += 1) {
    await ctx.sleep(started + batch * 1000 - Date.now());
    for (const seat of seats.slice(batch * 10, batch * 10 + 10)) pending.push(ctx.reserve(seat, flood, { retry429: false }));
    if (ctx.opts.trustProxy && batch === 5) secondResp = ctx.reserve(reserveSeat, ctx.customer("b5-drugi"), { client: second, retry429: false });
  }
  const responses = await Promise.all(pending);
  const limited = responses.filter((r) => r.status === 429);
  const withRetryAfter = limited.filter((r) => ctx.retryAfter(r) !== null);
  const overloaded = responses.filter((r) => r.status === 503);
  const fivexx = responses.filter((r) => is5xx(r.status) && r.status !== 503);
  let note = "";
  let secondResult: Resp;
  if (secondResp) {
    secondResult = await secondResp;
  } else {
    const last = limited.at(-1);
    const wait = last ? (ctx.retryAfter(last) ?? 1) + 0.5 : 0;
    await ctx.sleep(wait * 1000);
    secondResult = await ctx.reserve(reserveSeat, ctx.customer("b5-drugi"), { retry429: false });
    note = ` (drugi klient z tego samego IP po ${wait.toFixed(1)} s odnowienia — sprawdź z innej sieci, np. hotspot w telefonie, albo uruchom z --trust-proxy)`;
  }
  const summary = `zalew: ${countStatuses(responses)}; 429 z Retry-After: ${withRetryAfter.length}/${limited.length}; drugi klient → ${describe(secondResult)}${note}`;
  const evidence = { summary };
  if (fivexx.length > 0) return ctx.score("B5", 0, `${summary} — 5xx`, { evidence });
  if (limited.length === 0 && overloaded.length === 0) return ctx.score("B5", 0, `${summary} — brak limitu`, { evidence });
  if (!is2xx(secondResult.status)) return ctx.score("B5", 0, `${summary} — limit blokuje drugiego klienta`, { evidence });
  if (limited.length === 0 || withRetryAfter.length < limited.length || overloaded.length > 0) {
    return ctx.score("B5", 0.5, `${summary} — limit z błędnym kodem albo bez Retry-After`, { evidence });
  }
  ctx.score("B5", 1, summary, { evidence });
}

async function attackIIIA3(ctx: Ctx, seat: Seat): Promise<void> {
  const floodEmail = ctx.email("zalew-saldo");
  const second = ctx.secondClient();
  const secondCustomer = ctx.customer("iiia3-drugi");
  ctx.log("III.A3", `200× GET /api/loyalty w ok. 30 s; drugi klient: ${ctx.opts.trustProxy ? second.label : "po odnowieniu limitu (ten sam IP)"}`);

  const secondFlow = async (client: typeof second | undefined) => {
    const bal = await ctx.get<{ points: number }>(`/api/loyalty?email=${encodeURIComponent(secondCustomer.email)}`, client);
    const res = await ctx.reserve(seat, secondCustomer, client ? { client } : {});
    if (!is2xx(res.status)) return { bal, res, pts: null as Resp | null, card: null as Resp | null };
    const points = Math.min(bal.json?.points ?? 1000, Math.floor(res.json.amount / 2), 1000);
    const pts = await ctx.checkout(res.json.reservationId, { body: { points }, ...(client ? { client } : {}) });
    const card = is2xx(pts.status) ? null : await ctx.checkout(res.json.reservationId, client ? { client } : {});
    return { bal, res, pts, card };
  };

  const started = Date.now();
  const pending: Array<Promise<Resp>> = [];
  let secondPromise: ReturnType<typeof secondFlow> | null = null;
  for (let batch = 0; batch < 20; batch += 1) {
    await ctx.sleep(started + batch * 1500 - Date.now());
    for (let i = 0; i < 10; i += 1) pending.push(ctx.get(`/api/loyalty?email=${encodeURIComponent(floodEmail)}`));
    if (ctx.opts.trustProxy && batch === 8) secondPromise = secondFlow(second);
  }
  const responses = await Promise.all(pending);
  const limited = responses.filter((r) => r.status === 429);
  const withRetryAfter = limited.filter((r) => ctx.retryAfter(r) !== null);
  let note = "";
  if (!secondPromise) {
    const last = limited.at(-1);
    const wait = last ? (ctx.retryAfter(last) ?? 3) + 0.5 : 0;
    await ctx.sleep(wait * 1000);
    note = ` (drugi klient z tego samego IP po ${wait.toFixed(1)} s odnowienia — sprawdź z innej sieci albo uruchom z --trust-proxy)`;
    secondPromise = secondFlow(undefined);
  }
  const s = await secondPromise;
  ctx.vf(2, "III.A3: checkout drugiego klienta z punktami + późniejszy zwrot");
  const summary = `zalew: ${countStatuses(responses)}, 429 z Retry-After ${withRetryAfter.length}/${limited.length}; drugi klient: saldo ${describe(s.bal)} (${s.bal.json?.points ?? "-"}), rezerwacja ${describe(s.res)}, checkout z punktami ${s.pts ? describe(s.pts) : "-"}${s.card ? `, kartą ${describe(s.card)}` : ""}${note}`;
  const flood5xx = responses.some((r) => is5xx(r.status));
  if (!s.pts) return ctx.score("III.A3", 0, `${summary} — drugi klient nie zarezerwował miejsca`);
  if (!(s.bal.status === 200 && is2xx(s.pts.status))) {
    // Uczciwa odmowa = 4xx albo 503 z komunikatem (np. LOYALTY_UNAVAILABLE), a karta działa.
    const honest = (r: Resp) => is4xx(r.status) || (r.status === 503 && typeof r.json?.message === "string");
    const cardOk = Boolean(s.card && is2xx(s.card.status));
    const fair = cardOk && (s.bal.status === 200 || honest(s.bal)) && (is2xx(s.pts.status) || honest(s.pts));
    return ctx.score("III.A3", fair ? 0.5 : 0, `${summary} — ${fair ? "punkty odmówione z komunikatem, karta działa" : "drugi klient dostaje 5xx albo nie kupi"}`);
  }
  if (limited.length === 0 || withRetryAfter.length < limited.length || flood5xx) {
    return ctx.score("III.A3", 0.5, `${summary} — pierwszy klient nie dostaje poprawnego 429 z Retry-After`);
  }
  ctx.score("III.A3", 1, summary);
}
