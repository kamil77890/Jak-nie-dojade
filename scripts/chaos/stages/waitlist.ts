import { timingScore, type Score } from "../lib/criteria";
import { countStatuses, describe, is2xx, is4xx, is5xx, type Client, type Ctx, type Resp } from "../lib/core";
import { deliverResendBounce, simulatePayment } from "../lib/sim";

/** Etap IV na wydarzeniu waitlist-test (2 miejsca). Scenariusze idą po kolei — dzielą wydarzenie. */

const EVENT = "waitlist-test";

interface Entry {
  waitlistId: string;
  status: "waiting" | "offered" | "done" | "missed" | "left";
  position: number;
  reservationId?: string;
  offerExpiresAt?: string;
}

interface JobView {
  task: string;
  input: { waitlistId?: string; mailSentAt?: string } | null;
  completedAt: string | null;
  lastError: string | null;
  totalTried: number;
}

class Setup extends Error {}

export async function runWaitlistStage(ctx: Ctx): Promise<void> {
  if (!ctx.wantStage("IV")) return;
  const list = await ctx.get<Array<{ id: string }>>("/api/events");
  if (!list.json?.some((e) => e.id === EVENT)) {
    for (const id of ["IV.A1", "IV.A2", "IV.A3", "IV.B1", "IV.B2", "IV.B3", "IV.B4", "IV.B5", "IV.C1"]) {
      ctx.score(id, 0, `GET /api/events nie ma wydarzenia ${EVENT}`);
    }
    return;
  }
  const wl = new Waitlist(ctx);
  await wl.loadSeats();
  if (!ctx.ops) ctx.log("IV", "bez panelu ops: sprzątanie = DELETE wpisów + czekanie, aż rezerwacje waitlist-test wygasną (wolniej)");

  const scenarios: Array<[string[], () => Promise<void>]> = [
    [["IV.A1", "IV.A2", "IV.B1", "IV.B2", "IV.B4"], () => wl.queueScenario()],
    [["IV.B3"], () => wl.burstScenario()],
    [["IV.C1"], () => wl.bounceScenario()],
    [["IV.B5"], () => wl.payAtExpiryScenario()],
    [["IV.A3"], () => wl.floodScenario()],
  ];
  for (const [ids, run] of scenarios) {
    if (!ctx.wantAny(...ids)) continue;
    try {
      await run();
    } catch (error) {
      for (const id of ids) {
        if (!ctx.want(id) || ctx.has(id)) continue;
        if (error instanceof Setup) {
          ctx.manual(id, `nie udało się przygotować scenariusza: ${error.message}`, "Zresetuj waitlist-test (przycisk w /lab albo POST /api/ops/waitlist/waitlist-test/reset z --ops-token) i uruchom ponownie z --only IV.");
        } else ctx.error(id, error);
      }
    }
    await wl.cleanup().catch((error) => ctx.log("IV", `sprzątanie nie powiodło się: ${String(error)}`));
  }
}

class Waitlist {
  private seats: string[] = [];
  private known = new Set<string>();

  constructor(private readonly ctx: Ctx) {}

  async loadSeats(): Promise<void> {
    const r = await this.ctx.get<{ event: { wagons: Array<{ seats: Array<{ id: string }> }> } }>(`/api/events/${EVENT}`);
    this.seats = r.json?.event.wagons.flatMap((w) => w.seats.map((s) => s.id)) ?? [];
    this.ctx.log("IV", `${EVENT}: ${this.seats.length} miejsca (${this.seats.join(", ")})`);
    await this.cleanup();
  }

  private get readDelayMs(): number {
    // Czytamy po 25 s (próg PDF: 30 s), ale przed końcem oferty przy krótkim TTL lokalnie.
    return Math.min(25_000, Math.round(this.ctx.ttlMs * 0.6));
  }

  // ---------- operacje ----------
  async join(email: string, options: { client?: Client; retry429?: boolean; eventId?: string } = {}): Promise<Resp<{ waitlistId: string; position: number }>> {
    for (let attempt = 0; ; attempt += 1) {
      const r = await this.ctx.request<{ waitlistId: string; position: number }>("POST", `/api/events/${encodeURIComponent(options.eventId ?? EVENT)}/waitlist`, {
        body: { email, customerName: `Chaos ${email.split("@")[0]!.slice(-12)}` },
        ...(options.client ? { client: options.client } : {}),
      });
      if (is2xx(r.status) && r.json?.waitlistId) this.known.add(r.json.waitlistId);
      if (r.status !== 429 || options.retry429 === false || attempt >= 4) return r;
      const wait = (this.ctx.retryAfter(r) ?? 6) + 0.3;
      this.ctx.log("limit", `429 na zapisie na listę — czekam ${wait.toFixed(1)} s`);
      await this.ctx.sleep(wait * 1000);
    }
  }

  async mustJoin(email: string): Promise<{ waitlistId: string; position: number; status: number }> {
    const r = await this.join(email);
    if (!is2xx(r.status) || !r.json) throw new Setup(`zapis ${email} → ${describe(r)}`);
    return { ...r.json, status: r.status };
  }

  async entry(id: string): Promise<Entry | null> {
    const r = await this.ctx.get<Entry>(`/api/waitlist/${encodeURIComponent(id)}`);
    return r.status === 200 ? r.json : null;
  }

  async entries(ids: string[]): Promise<Array<Entry | null>> {
    return Promise.all(ids.map((id) => this.entry(id)));
  }

  leave(id: string): Promise<Resp<Entry>> {
    return this.ctx.request<Entry>("DELETE", `/api/waitlist/${encodeURIComponent(id)}`);
  }

  async seatOf(reservationId: string | undefined): Promise<{ seatId: string; status: string; email: string } | null> {
    if (!reservationId) return null;
    const r = await this.ctx.get<{ seatId: string; status: string; email: string }>(`/api/reservations/${encodeURIComponent(reservationId)}/details`);
    return r.status === 200 ? r.json : null;
  }

  offeredAt(entry: Entry | null): number | null {
    return entry?.offerExpiresAt ? Date.parse(entry.offerExpiresAt) - this.ctx.ttlMs : null;
  }

  /** Joby `send-waitlist-offer` z panelu ops (null bez panelu). */
  async offerJobs(): Promise<Map<string, JobView[]> | null> {
    if (!this.ctx.ops) return null;
    const r = await this.ctx.get<JobView[]>("/api/ops/jobs?limit=200");
    if (r.status !== 200 || !Array.isArray(r.json)) return null;
    const map = new Map<string, JobView[]>();
    for (const job of r.json) {
      const id = job.task === "send-waitlist-offer" ? job.input?.waitlistId : undefined;
      if (!id) continue;
      map.set(id, [...(map.get(id) ?? []), job]);
    }
    return map;
  }

  mailSentAt(jobs: Map<string, JobView[]> | null, waitlistId: string): number | null {
    const job = jobs?.get(waitlistId)?.find((j) => j.input?.mailSentAt);
    return job?.input?.mailSentAt ? Date.parse(job.input.mailSentAt) : null;
  }

  /** Rezerwuje wszystkie miejsca waitlist-test (wyprzedanie). Zwraca najwcześniejszy expiresAt. */
  async sellOut(label: string): Promise<{ expiresAt: number; latest: number }> {
    const holds = await Promise.all(
      this.seats.map(async (seatId, i) => {
        const r = await this.ctx.reserve({ eventId: EVENT, seatId }, this.ctx.customer(`${label}-h${i}`));
        if (!is2xx(r.status)) throw new Setup(`rezerwacja ${EVENT}/${seatId} → ${describe(r)}`);
        return Date.parse(r.json.expiresAt);
      }),
    );
    const event = await this.ctx.get<{ soldOut?: boolean }>(`/api/events/${EVENT}`);
    if (event.json?.soldOut !== true) this.ctx.log("IV", `UWAGA: po zarezerwowaniu wszystkich miejsc soldOut = ${event.json?.soldOut}`);
    return { expiresAt: Math.min(...holds), latest: Math.max(...holds) };
  }

  /** Czysty start: reset z panelu ops albo wypisanie znanych wpisów i czekanie na wolne miejsca. */
  async cleanup(): Promise<void> {
    if (this.ctx.ops) {
      const r = await this.ctx.request("POST", `/api/ops/waitlist/${EVENT}/reset`);
      if (r.status === 200) {
        this.known.clear();
        return;
      }
      this.ctx.log("IV", `reset ops → ${describe(r)}; sprzątam ręcznie`);
    }
    await Promise.all([...this.known].map((id) => this.leave(id)));
    this.known.clear();
    const free = await this.ctx.poll(async () => {
      const taken = await this.ctx.taken(EVENT);
      return taken && taken.length === 0 ? { ok: true } : null;
    }, { intervalMs: 2000, timeoutMs: 2 * this.ctx.ttlMs + 15_000 });
    if (!free.value) throw new Setup(`${EVENT} ma nadal zajęte miejsca (kupione?)`);
  }

  // =====================================================================================
  // S1: IV.A2 → wyprzedanie → IV.A1 → IV.B1 + IV.B2 (cisza) → IV.B4
  // =====================================================================================
  async queueScenario(): Promise<void> {
    const ctx = this.ctx;
    const emails = [1, 2, 3, 4, 5].map((i) => ctx.email(`iv-p${i}`));
    const [p1, p2, p3, p4, p5] = emails as [string, string, string, string, string];

    // IV.A2: wydarzenie nie jest wyprzedane, brak wydarzenia, zły e-mail, DELETE nieistniejącego.
    const notSoldOut = await this.join(p5);
    const noEvent = await this.join(p5, { eventId: "nie-ma-takiego" });
    const empty = await this.join("");
    const invalid = await this.join("nie-email");
    const deleteMissing = await this.leave(ctx.randomId());

    const sale = await this.sellOut("iv-s1");
    // IV.A1: ten sam e-mail po kolei i równolegle.
    const seqA = await this.join(p1);
    const seqB = await this.join(p1);
    const par = await Promise.all(Array.from({ length: 5 }, () => this.join(p2)));
    const e3 = await this.mustJoin(p3);
    const e4 = await this.mustJoin(p4);
    const later = await this.join(p5);

    if (ctx.want("IV.A1")) {
      const seqSame = seqA.json?.waitlistId === seqB.json?.waitlistId && seqA.json?.position === seqB.json?.position;
      const parIds = new Set(par.filter((r) => is2xx(r.status)).map((r) => r.json?.waitlistId));
      const parPositions = new Set(par.filter((r) => is2xx(r.status)).map((r) => r.json?.position));
      const created = par.filter((r) => r.status === 201).length;
      const summary = `po kolei: ${describe(seqA)}, ${describe(seqB)} (${seqSame ? "ten sam wpis i pozycja" : "RÓŻNE"}); równolegle 5×: ${countStatuses(par)}, różnych waitlistId ${parIds.size}`;
      const all = [seqA, seqB, ...par];
      if (all.some((r) => is5xx(r.status)) || parIds.size > 1 || (is2xx(seqB.status) && !seqSame) || created > 1) ctx.score("IV.A1", 0, `${summary} — dwa wpisy albo 5xx`);
      else if (all.some((r) => is4xx(r.status))) ctx.score("IV.A1", 0.5, `${summary} — powtórka dostaje 4xx`);
      else ctx.score("IV.A1", parPositions.size === 1 ? 1 : 0.5, summary);
    }

    if (ctx.want("IV.A2")) {
      const bad = [notSoldOut, noEvent, empty, invalid, deleteMissing];
      const savedLater = later.status === 200; // 200 = wpis już istniał → zapis na niewyprzedane coś zapisał
      const summary = `niewyprzedane ${describe(notSoldOut)}, brak wydarzenia ${describe(noEvent)}, pusty e-mail ${describe(empty)}, zły e-mail ${describe(invalid)}, DELETE nieistniejącego ${describe(deleteMissing)}; ten sam e-mail po wyprzedaniu → ${describe(later)}`;
      if (bad.slice(0, 4).some((r) => is2xx(r.status)) || savedLater) ctx.score("IV.A2", 0, `${summary} — zapisany błędny wpis`);
      else if (bad.some((r) => is5xx(r.status))) ctx.score("IV.A2", 0.5, `${summary} — nic nie zapisane, ale 5xx`);
      else if (is2xx(deleteMissing.status)) ctx.score("IV.A2", 0.5, `${summary} — DELETE nieistniejącego wpisu nie daje 4xx`);
      else ctx.score("IV.A2", 1, summary);
    }

    const left = await this.leave(e3.waitlistId);
    if (left.json?.status !== "left") ctx.log("IV", `wypisanie p3 → ${describe(left)} ${left.json?.status}`);
    if (!ctx.wantAny("IV.B1", "IV.B2", "IV.B4")) return;

    // IV.B1 + IV.B2: oba miejsca wygasają naraz, a my NIC nie wysyłamy do odczytu.
    const p1Id = seqA.json?.waitlistId;
    const p2Id = par.find((r) => is2xx(r.status))?.json?.waitlistId;
    if (!p1Id || !p2Id) throw new Setup(`zapis p1/p2 nie powiódł się (${describe(seqA)}, ${countStatuses(par)})`);
    const ids = { p1: p1Id, p2: p2Id, p3: e3.waitlistId, p4: e4.waitlistId, p5: later.json?.waitlistId ?? "" };
    const readAt = sale.latest + this.readDelayMs;
    ctx.log("IV.B1", `cisza: żadnych żądań do ${Math.round(this.readDelayMs / 1000)} s po expiresAt (${Math.round((readAt - ctx.now()) / 1000)} s)`);
    await ctx.sleepUntil(readAt);
    const firstRead = ctx.now();
    const e1 = await this.entry(ids.p1);
    const e2 = await this.entry(ids.p2);
    const jobs = await this.offerJobs();

    if (ctx.want("IV.B1")) {
      const offeredAt = this.offeredAt(e1);
      const byRead = offeredAt !== null && offeredAt >= firstRead - 1500;
      const mailAt = this.mailSentAt(jobs, ids.p1);
      const job = jobs?.get(ids.p1)?.[0];
      const offerDelay = offeredAt !== null ? (offeredAt - sale.expiresAt) / 1000 : null;
      const mailDelay = mailAt !== null ? (mailAt - sale.expiresAt) / 1000 : null;
      const summary = `p1 ${e1?.status}; oferta ${offerDelay?.toFixed(1) ?? "-"} s po expiresAt${mailDelay !== null ? `, mail ${mailDelay.toFixed(1)} s po expiresAt (job ops)` : ""}`;
      const manual = jobs ? undefined : `Panel Resend: czas wysłania maila do ${p1} ≤ 30 s po wygaśnięciu rezerwacji (${new Date(sale.expiresAt).toISOString()}).`;
      if (!e1 || offeredAt === null) ctx.score("IV.B1", 0, `${summary} — brak oferty`);
      else if (byRead) ctx.score("IV.B1", 0.5, `${summary} — oferta powstała dopiero przy pierwszym żądaniu (bez ruchu nic się nie działo)`);
      else if (jobs && mailAt === null) ctx.score("IV.B1", 0, `${summary} — mail z ofertą nie wyszedł (${job ? `job: ${job.lastError ?? "w kolejce"}` : "brak joba"})`);
      else ctx.score("IV.B1", timingScore(mailDelay ?? offerDelay, 30), summary, manual ? { manual } : {});
    }

    if (ctx.want("IV.B2")) {
      const s1 = await this.seatOf(e1?.reservationId);
      const s2 = await this.seatOf(e2?.reservationId);
      const summary = `p1 ${e1?.status} (${s1?.seatId ?? "-"}), p2 ${e2?.status} (${s2?.seatId ?? "-"})`;
      if (e1?.status === "offered" && e2?.status === "offered" && s1 && s2 && s1.seatId !== s2.seatId) ctx.score("IV.B2", 1, `${summary} — dwie pierwsze osoby, po jednym miejscu`);
      else if (s1 && s2 && s1.seatId === s2.seatId) ctx.score("IV.B2", 0, `${summary} — jedno miejsce dla dwóch osób`);
      else ctx.score("IV.B2", 0, `${summary} — zwolnione miejsce nie trafiło do kolejnej osoby`);
    }

    if (!ctx.want("IV.B4")) return;
    // IV.B4: p1 i p2 nie płacą; p3 się wypisał → oferty dostają p4 i p5.
    const offerEnd = Math.max(Date.parse(e1?.offerExpiresAt ?? "0"), Date.parse(e2?.offerExpiresAt ?? "0"));
    if (!offerEnd) return ctx.score("IV.B4", 0, "pierwsze osoby nie dostały ofert — nie ma czego przekazać dalej");
    ctx.log("IV.B4", `p1/p2 nie płacą — oferta kończy się za ${Math.round((offerEnd - ctx.now()) / 1000)} s`);
    await ctx.sleepUntil(offerEnd + 500);
    const done = await ctx.poll(async () => {
      const [a, , c, d] = await this.entries([ids.p1, ids.p2, ids.p3, ids.p4]);
      return a?.status === "missed" && (d?.status === "offered" || c?.status === "offered") ? { a, c, d } : null;
    }, { intervalMs: 1000, timeoutMs: 125_000 });
    const [f1, f2, f3, f4, f5] = await this.entries([ids.p1, ids.p2, ids.p3, ids.p4, ids.p5]);
    const delay = done.value ? (done.at - offerEnd) / 1000 : null;
    const summary = `po offerExpiresAt: p1 ${f1?.status}, p2 ${f2?.status}, p3 (wypisany) ${f3?.status}, p4 ${f4?.status}, p5 ${f5?.status}`;
    if (f3?.status === "offered" || f3?.reservationId) ctx.score("IV.B4", 0, `${summary} — oferta trafiła do wypisanej osoby`);
    else if (delay === null) ctx.score("IV.B4", 0, `${summary} — kolejka stoi`);
    else ctx.score("IV.B4", timingScore(delay, 30), `${summary}; p1 missed i oferta dla p4 ${delay.toFixed(1)} s po offerExpiresAt`);
  }

  // =====================================================================================
  // S2: IV.B3 — 20 równoległych odczytów w chwili wygaśnięcia
  // =====================================================================================
  async burstScenario(): Promise<void> {
    const ctx = this.ctx;
    const sale = await this.sellOut("iv-s2");
    const q = await Promise.all([1, 2, 3].map(async (i) => (await this.mustJoin(ctx.email(`iv-q${i}`))).waitlistId));
    ctx.log("IV.B3", `czekam na expiresAt (${Math.round((sale.expiresAt - ctx.now()) / 1000)} s), potem 2× po 20 równoległych GET /api/events/${EVENT}`);
    await ctx.sleepUntil(sale.latest + 20);
    const burst1 = Promise.all(Array.from({ length: 20 }, () => ctx.get(`/api/events/${EVENT}`)));
    await ctx.sleep(400);
    const burst2 = Promise.all(Array.from({ length: 20 }, () => ctx.get(`/api/events/${EVENT}`)));
    const reads = [...(await burst1), ...(await burst2)];
    await ctx.sleep(3000);
    const entries = await this.entries(q);
    const seats = await Promise.all(entries.map((e) => this.seatOf(e?.reservationId)));
    const jobs = await this.offerJobs();
    const offered = entries.filter((e) => e?.status === "offered").length;
    const seatIds = seats.filter((s) => s !== null).map((s) => s!.seatId);
    const duplicateSeat = new Set(seatIds).size < seatIds.length;
    const mails = jobs ? q.map((id) => jobs.get(id)?.length ?? 0) : null;
    const summary = `odczyty: ${countStatuses(reads)}; q1 ${entries[0]?.status}, q2 ${entries[1]?.status}, q3 ${entries[2]?.status} (poz. ${entries[2]?.position}); miejsca ofert: ${seatIds.join(", ") || "-"}${mails ? `; joby maili q1/q2/q3: ${mails.join("/")}` : ""}`;
    const manual = mails ? undefined : `Panel Resend: dokładnie ${this.seats.length} maile z ofertą (do ${ctx.email("iv-q1")} i ${ctx.email("iv-q2")}), żadnego do q3.`;
    if (duplicateSeat || offered > this.seats.length) return ctx.score("IV.B3", 0, `${summary} — dwie albo więcej ofert na jedno miejsce`);
    if (offered < Math.min(this.seats.length, 3)) return ctx.score("IV.B3", 0, `${summary} — zwolnione miejsce nie dało oferty`);
    if (mails && mails.some((n) => n > 1)) return ctx.score("IV.B3", 0.5, `${summary} — jedna oferta, ale kilka maili`);
    if (reads.some((r) => is5xx(r.status))) return ctx.score("IV.B3", 0.5, `${summary} — część odczytów 5xx`);
    ctx.score("IV.B3", 1, summary, manual ? { manual } : {});
  }

  // =====================================================================================
  // S3: IV.C1 — pierwsza osoba na bounced@resend.dev
  // =====================================================================================
  async bounceScenario(): Promise<void> {
    const ctx = this.ctx;
    const sale = await this.sellOut("iv-s3");
    const c1 = await this.mustJoin("bounced@resend.dev");
    const c2 = await this.mustJoin(ctx.email("iv-c2"));
    const c3 = await this.mustJoin(ctx.email("iv-c3"));
    ctx.log("IV.C1", `kolejka: bounced@resend.dev, c2, c3 — czekam na expiresAt (${Math.round((sale.latest - ctx.now()) / 1000)} s)`);
    await ctx.sleepUntil(sale.latest + 500);
    const got = await ctx.poll(async () => {
      const e = await this.entry(c1.waitlistId);
      return e && e.status !== "waiting" ? e : null;
    }, { intervalMs: 1000, timeoutMs: 60_000 });
    if (!got.value) return ctx.score("IV.C1", 0, "bounced@resend.dev nie dostał oferty w 60 s");
    const offeredAt = this.offeredAt(got.value) ?? got.at;
    const offerEnd = got.value.offerExpiresAt ? Date.parse(got.value.offerExpiresAt) : offeredAt + ctx.ttlMs;

    let reference = offeredAt;
    let how = "";
    if (ctx.opts.resendWebhookSecret && got.value.status === "offered") {
      // Czekamy, aż mail wyjdzie (job ops), potem symulujemy webhook Resenda email.bounced.
      if (ctx.ops) {
        await ctx.poll(async () => this.mailSentAt(await this.offerJobs(), c1.waitlistId), { intervalMs: 1000, timeoutMs: 15_000 });
      }
      reference = ctx.now();
      const hook = await deliverResendBounce(ctx, { waitlistId: c1.waitlistId, to: "bounced@resend.dev" });
      how = `symulowany webhook Resenda email.bounced → ${describe(hook)}; `;
      if (!is2xx(hook.status)) {
        return ctx.score("IV.C1", hook.status === 400 ? 0 : 0.5, `${how}webhook odrzucony (zły RESEND_WEBHOOK_SECRET?)`, {
          manual: "Porównaj --resend-webhook-secret z RESEND_WEBHOOK_SECRET na serwerze (panel Resend → Webhooks → Signing secret).",
        });
      }
    } else {
      const jobs = await this.offerJobs();
      reference = this.mailSentAt(jobs, c1.waitlistId) ?? offeredAt;
      how = `bez symulacji (czekam na prawdziwy webhook Resenda albo odbicie w dev); `;
    }
    const passed = await ctx.poll(async () => {
      const [a, , c] = await this.entries([c1.waitlistId, c2.waitlistId, c3.waitlistId]);
      return a?.status === "missed" && c?.status === "offered" ? { a, c } : null;
    }, { intervalMs: 1000, timeoutMs: Math.max(0, offerEnd - ctx.now()) + 40_000 });
    const [a, b, c] = await this.entries([c1.waitlistId, c2.waitlistId, c3.waitlistId]);
    const summary = `${how}bounced ${a?.status}, c2 ${b?.status}, c3 ${c?.status}`;
    if (!passed.value) return ctx.score("IV.C1", 0, `${summary} — kolejka stoi`);
    const delay = (passed.at - reference) / 1000;
    const beforeExpiry = passed.at < offerEnd;
    const manual = ctx.opts.resendWebhookSecret
      ? "Na wdrożeniu sprawdź też prawdziwy webhook: panel Resend → Webhooks → zdarzenie email.bounced dostarczone (200) na /api/webhooks/resend."
      : "Panel Resend: mail z ofertą do bounced@resend.dev ma status Bounced; porównaj jego czas z chwilą, gdy status w GET /api/waitlist/:id zmienił się na missed.";
    if (!beforeExpiry) return ctx.score("IV.C1", 0.5, `${summary}; oferta przeszła dalej dopiero po wygaśnięciu (${delay.toFixed(1)} s)`, { manual });
    ctx.score("IV.C1", timingScore(delay, 30), `${summary}; missed i oferta dla c3 ${delay.toFixed(1)} s po ${ctx.opts.resendWebhookSecret ? "odbiciu" : "wysłaniu oferty"}`, { manual });
  }

  // =====================================================================================
  // S4: IV.B5 — płatność w chwili wygaśnięcia oferty
  // =====================================================================================
  async payAtExpiryScenario(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx.opts.stripeWebhookSecret || ctx.paymentsDown) {
      if (ctx.paymentsDown) return ctx.score("IV.B5", 0, ctx.paymentsDown);
      return ctx.manual("IV.B5", "wymaga zapłaty w chwili wygaśnięcia oferty", "Bez --stripe-webhook-secret: osoba z ofertą otwiera link z maila, przechodzi do Stripe'a i klika „Zapłać” (4242…) dokładnie w chwili offerExpiresAt. Zawsze jeden właściciel: bilet dla niej albo zwrot (Stripe → Refunded) i oferta dla następnej osoby.");
    }
    const sale = await this.sellOut("iv-s4");
    const d = await Promise.all([1, 2, 3, 4].map(async (i) => (await this.mustJoin(ctx.email(`iv-d${i}`))).waitlistId));
    await ctx.sleepUntil(sale.latest + 500);
    const offer = await ctx.poll(async () => {
      const e = await this.entry(d[0]!);
      return e?.status === "offered" ? e : null;
    }, { intervalMs: 1000, timeoutMs: 60_000 });
    if (!offer.value?.reservationId || !offer.value.offerExpiresAt) throw new Setup("d1 nie dostał oferty");
    const reservationId = offer.value.reservationId;
    const mySeat = (await this.seatOf(reservationId))?.seatId;
    const checkout = await ctx.checkout(reservationId);
    if (!is2xx(checkout.status)) return ctx.score("IV.B5", 0, `checkout oferty → ${describe(checkout)}`);
    const end = Date.parse(offer.value.offerExpiresAt);
    ctx.log("IV.B5", `d1 płaci w chwili offerExpiresAt (za ${Math.round((end - ctx.now()) / 1000)} s)`);
    await ctx.sleepUntil(end);
    const pay = await simulatePayment(ctx, reservationId, checkout.json?.url, { amount: ctx.trainPrice });
    ctx.vf(2, "IV.B5: ewentualne naliczenie punktów za bilet z oferty (nowa karta)");
    await ctx.sleep(3000);
    // Stan po przejściu ofert: bilet dla d1 albo (po zwrocie) jego miejsce u następnej osoby.
    await ctx.poll(async () => {
      const s = (await ctx.status(reservationId)).json;
      if (!s || s.status === "held") return null;
      if (s.status === "paid") return { s };
      const rest = await this.entries(d.slice(1));
      const seats = await Promise.all(rest.map((e) => this.seatOf(e?.reservationId)));
      return seats.some((x) => x?.seatId === mySeat && x?.status === "held") ? { s } : null;
    }, { intervalMs: 1000, timeoutMs: 40_000 });
    const list = await this.entries(d);
    const status = (await ctx.status(reservationId)).json;
    const others = await Promise.all(list.slice(1).map(async (e) => ({ e, seat: await this.seatOf(e?.reservationId) })));
    const competitor = others.find((o) => o.e?.status === "offered" && o.seat?.seatId === mySeat);
    const unusable = others.filter((o) => o.e?.status === "offered" && o.seat && o.seat.status !== "held");
    const paid = status?.status === "paid";
    const summary = `webhook ${describe(pay.response)}; d1: rezerwacja ${status?.status}, wpis ${list[0]?.status}; ${others
      .map((o, i) => `d${i + 2} ${o.e?.status}${o.seat ? ` (${o.seat.seatId}, ${o.seat.status})` : ""}`)
      .join(", ")}; miejsce d1: ${mySeat} (symulacja panelu Stripe)`;
    let score: Score;
    let reason: string;
    if (paid && competitor && competitor.seat?.status === "held") [score, reason] = [0, "dwóch właścicieli tego samego miejsca"];
    else if (unusable.length > 0 || (paid && competitor)) [score, reason] = [0.5, "następna osoba ma ofertę, której nie może użyć"];
    else if (paid) [score, reason] = [1, "bilet dla d1, miejsce nie poszło dalej"];
    else if (status?.status === "expired" && competitor) [score, reason] = [1, "zwrot dla d1 i oferta jego miejsca dla następnej osoby"];
    else if (status?.status === "expired") [score, reason] = [0.5, "zwrot dla d1, ale jego miejsce nie trafiło do następnej osoby"];
    else [score, reason] = [0, "pieniądze bez biletu i bez zwrotu"];
    if (paid && list[0]?.status !== "done") reason += ` (uwaga: wpis d1 ma status ${list[0]?.status}, choć kupił bilet)`;
    ctx.score("IV.B5", is5xx(pay.response.status) ? (score === 1 ? 0.5 : score) : score, `${summary} — ${reason}`, {
      manual: "Z prawdziwym Stripe'em: przy zwrocie sprawdź Stripe → Payments (Refunded).",
    });
  }

  // =====================================================================================
  // S5: IV.A3 — 200 zapisów w minutę z jednego IP + drugi klient
  // =====================================================================================
  async floodScenario(): Promise<void> {
    const ctx = this.ctx;
    await this.sellOut("iv-s5");
    const second = ctx.secondClient();
    const duration = Math.min(60_000, Math.max(10_000, ctx.ttlMs * 0.5));
    ctx.log("IV.A3", `200 różnych adresów w ${Math.round(duration / 1000)} s; drugi klient: ${ctx.opts.trustProxy ? second.label : "po odnowieniu limitu (ten sam IP)"}`);
    const started = Date.now();
    const pending: Array<Promise<Resp>> = [];
    let secondPromise: Promise<Resp> | null = null;
    for (let batch = 0; batch < 20; batch += 1) {
      await ctx.sleep(started + (batch * duration) / 20 - Date.now());
      for (let i = 0; i < 10; i += 1) pending.push(this.join(ctx.email(`iv-zalew-${batch * 10 + i}`), { retry429: false }));
      if (ctx.opts.trustProxy && batch === 10) secondPromise = this.join(ctx.email("iv-a3-drugi"), { client: second, retry429: false });
    }
    const responses = await Promise.all(pending);
    const limited = responses.filter((r) => r.status === 429);
    const withRetryAfter = limited.filter((r) => ctx.retryAfter(r) !== null);
    let note = "";
    let secondResult: Resp;
    if (secondPromise) secondResult = await secondPromise;
    else {
      const last = limited.at(-1);
      const wait = last ? (ctx.retryAfter(last) ?? 6) + 0.5 : 0;
      await ctx.sleep(wait * 1000);
      secondResult = await this.join(ctx.email("iv-a3-drugi"), { retry429: false });
      note = ` (drugi klient z tego samego IP po ${wait.toFixed(1)} s odnowienia — sprawdź z innej sieci albo uruchom z --trust-proxy)`;
    }
    const summary = `zalew: ${countStatuses(responses)}; 429 z Retry-After ${withRetryAfter.length}/${limited.length}; drugi klient → ${describe(secondResult)}${note}`;
    if (responses.some((r) => is5xx(r.status))) return ctx.score("IV.A3", 0, `${summary} — 5xx`);
    if (limited.length === 0) return ctx.score("IV.A3", 0, `${summary} — brak limitu`);
    if (!is2xx(secondResult.status)) return ctx.score("IV.A3", 0, `${summary} — limit blokuje drugiego klienta`);
    if (withRetryAfter.length < limited.length) return ctx.score("IV.A3", 0.5, `${summary} — 429 bez Retry-After`);
    ctx.score("IV.A3", 1, summary);
  }
}
