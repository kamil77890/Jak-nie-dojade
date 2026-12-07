import { randomBytes, randomUUID } from "node:crypto";
import { CRITERIA, type Result, type Score, type Stage } from "./criteria";

export interface Options {
  base: string;
  only: string[] | null;
  stripeWebhookSecret: string | null;
  resendWebhookSecret: string | null;
  opsToken: string | null;
  trustProxy: boolean;
  secondIpHeader: string;
  skipLoyalty: boolean;
  out: string | null;
}

/** Odpowiedź HTTP z pomiarem — `status: 0` oznacza błąd sieci/timeout. */
export interface Resp<T = any> {
  status: number;
  json: T | null;
  text: string;
  headers: Headers;
  ms: number;
  /** Czas wysłania wg zegara serwera (ms). */
  sentAt: number;
  error?: string;
}

/** Klient z „innej sieci”: przy --trust-proxy wysyła podrobiony X-Forwarded-For. */
export interface Client {
  label: string;
  headers: Record<string, string>;
}

export interface Seat {
  eventId: string;
  seatId: string;
}

export interface Customer {
  customerName: string;
  email: string;
}

export const is2xx = (status: number) => status >= 200 && status < 300;
export const is4xx = (status: number) => status >= 400 && status < 500;
export const is5xx = (status: number) => status >= 500 || status === 0;

export function describe(r: Resp): string {
  const code = r.json && typeof r.json === "object" && "error" in r.json ? ` ${String(r.json.error)}` : "";
  return r.status === 0 ? `ERR(${r.error ?? "sieć"})` : `${r.status}${code}`;
}

export function countStatuses(list: Resp[]): string {
  const counts = new Map<string, number>();
  for (const r of list) counts.set(describe(r), (counts.get(describe(r)) ?? 0) + 1);
  return [...counts.entries()].map(([k, v]) => `${v}×${k}`).join(", ");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

export class Ctx {
  readonly tag = `${new Date().toISOString().slice(5, 16).replace(/[-T:]/g, "")}${randomBytes(2).toString("hex")}`;
  readonly startedAt = Date.now();
  ttlMs = 120_000;
  /** serwer − klient (ms), z GET /api/health. */
  offsetMs = 0;
  requests = 0;
  results = new Map<string, Result>();
  /** Szacunek wywołań Voucherify (CONTRACT.md §11.6.1). */
  voucherify: Array<{ calls: number; why: string }> = [];
  /** Panel ops: null = nie sprawdzono, false = niedostępny. */
  ops: boolean | null = null;
  opsBudgetBefore: number | null = null;
  /** Checkout zwrócił 503 PAYMENTS_UNAVAILABLE — Stripe na serwerze nie działa. */
  paymentsDown: string | null = null;
  private seats: Seat[] = [];
  allTrainSeats: Seat[] = [];
  trainPrice = 8900;

  constructor(readonly opts: Options) {}

  // ---------- zegar i log ----------
  now(): number {
    return Date.now() + this.offsetMs;
  }

  log(scope: string, message: string): void {
    const elapsed = Math.round((Date.now() - this.startedAt) / 1000);
    const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
    const ss = String(elapsed % 60).padStart(2, "0");
    console.log(`[${mm}:${ss}] ${scope.padEnd(8)} ${message}`);
  }

  sleep(ms: number): Promise<void> {
    return sleep(ms);
  }

  /** Czeka do chwili `serverMs` wg zegara serwera. */
  sleepUntil(serverMs: number): Promise<void> {
    return sleep(serverMs - this.now());
  }

  get ttlSeconds(): number {
    return Math.round(this.ttlMs / 1000);
  }

  // ---------- wybór kryteriów i wyniki ----------
  want(id: string): boolean {
    const only = this.opts.only;
    if (!only) return true;
    const criterion = CRITERIA.find((c) => c.id === id);
    return only.includes(id) || (criterion !== undefined && only.includes(criterion.stage));
  }

  wantAny(...ids: string[]): boolean {
    return ids.some((id) => this.want(id));
  }

  wantStage(stage: Stage): boolean {
    return CRITERIA.some((c) => c.stage === stage && this.want(c.id));
  }

  loyaltySkipped(id: string): boolean {
    return this.opts.skipLoyalty && id.startsWith("III.");
  }

  private put(id: string, partial: Omit<Result, "id" | "stage" | "title">): void {
    if (!this.want(id)) return;
    const criterion = CRITERIA.find((c) => c.id === id);
    if (!criterion) throw new Error(`Nieznane kryterium ${id}`);
    const result: Result = { id, stage: criterion.stage, title: criterion.title, ...partial };
    this.results.set(id, result);
    const verdict =
      result.kind === "scored" ? String(result.score).replace(".", ",") : result.kind.toUpperCase();
    this.log(id, `→ ${verdict}: ${result.reason}`);
  }

  score(id: string, score: Score, reason: string, extra: { manual?: string; evidence?: unknown } = {}): void {
    this.put(id, { kind: "scored", score, reason, ...extra });
  }

  manual(id: string, reason: string, instructions: string, evidence?: unknown): void {
    this.put(id, { kind: "manual", score: null, reason, manual: instructions, evidence });
  }

  skip(id: string, reason: string): void {
    this.put(id, { kind: "skipped", score: null, reason });
  }

  error(id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.put(id, { kind: "error", score: null, reason: `błąd skryptu: ${message}` });
  }

  has(id: string): boolean {
    return this.results.has(id);
  }

  vf(calls: number, why: string): void {
    if (calls > 0) this.voucherify.push({ calls, why });
  }

  // ---------- klienci i dane ----------
  email(label: string): string {
    return `delivered+chaos-${this.tag}-${label}@resend.dev`;
  }

  customer(label: string): Customer {
    return { customerName: `Chaos ${label}`, email: this.email(label) };
  }

  /** Drugi klient „z innej sieci” (tylko z --trust-proxy) albo ten sam klient. */
  secondClient(): Client {
    if (!this.opts.trustProxy) return { label: "ten sam IP", headers: {} };
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    return { label: `${this.opts.secondIpHeader}: ${ip}`, headers: { [this.opts.secondIpHeader]: ip } };
  }

  // ---------- HTTP ----------
  async request<T = any>(
    method: string,
    path: string,
    init: { body?: unknown; raw?: string; headers?: Record<string, string>; client?: Client; timeoutMs?: number } = {},
  ): Promise<Resp<T>> {
    const headers: Record<string, string> = { ...(init.client?.headers ?? {}), ...(init.headers ?? {}) };
    if (this.opts.opsToken && path.startsWith("/api/ops/")) headers.authorization = `Bearer ${this.opts.opsToken}`;
    let body: string | undefined;
    if (init.raw !== undefined) body = init.raw;
    else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["content-type"] ??= "application/json";
    }
    const sentAt = this.now();
    const started = performance.now();
    this.requests += 1;
    try {
      const response = await fetch(this.opts.base + path, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
      });
      const text = await response.text();
      let json: T | null = null;
      try {
        json = text ? (JSON.parse(text) as T) : null;
      } catch {
        json = null;
      }
      return { status: response.status, json, text, headers: response.headers, ms: performance.now() - started, sentAt };
    } catch (error) {
      return {
        status: 0,
        json: null,
        text: "",
        headers: new Headers(),
        ms: performance.now() - started,
        sentAt,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  get = <T = any>(path: string, client?: Client) => this.request<T>("GET", path, client ? { client } : {});

  /** Sekundy z nagłówka Retry-After (albo z koperty), null gdy brak. */
  retryAfter(r: Resp): number | null {
    const header = r.headers.get("retry-after");
    if (header && Number.isFinite(Number(header))) return Number(header);
    if (header) {
      const date = Date.parse(header);
      if (Number.isFinite(date)) return Math.max(0, (date - Date.now()) / 1000);
    }
    return null;
  }

  // ---------- start ----------
  async init(): Promise<void> {
    const before = Date.now();
    const health = await this.get<{ now: string; reservationTtlSeconds: number }>("/api/health");
    const after = Date.now();
    if (health.status !== 200 || !health.json) {
      throw new Error(`GET /api/health → ${describe(health)} — czy --base jest poprawny?`);
    }
    this.ttlMs = health.json.reservationTtlSeconds * 1000;
    this.offsetMs = Date.parse(health.json.now) - (before + after) / 2;
    this.log("start", `TTL rezerwacji ${health.json.reservationTtlSeconds} s, różnica zegarów ${Math.round(this.offsetMs)} ms, znacznik przebiegu ${this.tag}`);
    if (health.json.reservationTtlSeconds !== 120) {
      this.log("start", "UWAGA: tryb testowy prowadzącego ma TTL 120 s — ten serwer ma inny.");
    }

    const ops = await this.get<{ loyalty?: { provider: string; budget?: { used: number; limit: number } } }>("/api/ops/status");
    this.ops = ops.status === 200;
    if (this.ops) {
      const budget = ops.json?.loyalty?.budget;
      if (ops.json?.loyalty?.provider === "voucherify" && budget) this.opsBudgetBefore = budget.used;
      this.log("start", `panel ops dostępny${budget ? `; Voucherify: ${budget.used}/${budget.limit} wywołań w ostatniej godzinie (dostawca ${ops.json?.loyalty?.provider})` : ""}`);
    } else {
      this.log("start", `panel ops niedostępny (${describe(ops)}) — bez resetu waitlist-test i bez odczytu jobów maili`);
    }
  }

  /** Wolne miejsca w kursach pociągów (bez waitlist-test). */
  async loadSeats(): Promise<void> {
    const list = await this.get<Array<{ id: string; seatCount: number; price?: number }>>("/api/events");
    if (list.status !== 200 || !Array.isArray(list.json)) throw new Error(`GET /api/events → ${describe(list)}`);
    for (const item of list.json.filter((e) => e.id !== "waitlist-test")) {
      const detail = await this.get<{ event: { wagons: Array<{ seats: Array<{ id: string }> }>; price?: number }; takenSeats: string[] }>(
        `/api/events/${encodeURIComponent(item.id)}`,
      );
      if (detail.status !== 200 || !detail.json) continue;
      if (typeof item.price === "number") this.trainPrice = item.price;
      const taken = new Set(detail.json.takenSeats);
      for (const wagon of detail.json.event.wagons) {
        for (const seat of wagon.seats) {
          const s = { eventId: item.id, seatId: seat.id };
          this.allTrainSeats.push(s);
          if (!taken.has(seat.id)) this.seats.push(s);
        }
      }
    }
    this.log("start", `kursy pociągów: ${this.allTrainSeats.length} miejsc, wolnych ${this.seats.length}, cena ${this.trainPrice} gr`);
  }

  takeSeat(): Seat {
    const seat = this.seats.shift();
    if (!seat) throw new Error("zabrakło wolnych miejsc w kursach pociągów (kupione miejsca z poprzednich prób zostają na zawsze)");
    return seat;
  }

  freeSeatCount(): number {
    return this.seats.length;
  }

  // ---------- operacje domenowe ----------
  /** Rezerwacja; przy 429 czeka Retry-After i ponawia (poza pomiarami limitu). */
  async reserve(seat: Seat, customer: Customer, options: { client?: Client; retry429?: boolean } = {}): Promise<Resp> {
    for (let attempt = 0; ; attempt += 1) {
      const r = await this.request("POST", "/api/reservations", {
        body: { eventId: seat.eventId, seatId: seat.seatId, ...customer },
        ...(options.client ? { client: options.client } : {}),
      });
      if (r.status !== 429 || options.retry429 === false || attempt >= 4) return r;
      const wait = (this.retryAfter(r) ?? 2) + 0.3;
      this.log("limit", `429 na rezerwacji — czekam ${wait.toFixed(1)} s (Retry-After)`);
      await sleep(wait * 1000);
    }
  }

  /** Rezerwacja, która musi się udać (przygotowanie scenariusza). */
  async mustReserve(seat: Seat, customer: Customer): Promise<{ id: string; expiresAt: number; amount: number }> {
    const r = await this.reserve(seat, customer);
    if (r.status !== 201 && r.status !== 200) {
      throw new Error(`rezerwacja ${seat.eventId}/${seat.seatId} → ${describe(r)}`);
    }
    return { id: r.json.reservationId, expiresAt: Date.parse(r.json.expiresAt), amount: r.json.amount };
  }

  async checkout(reservationId: string, init: { body?: unknown; key?: string; client?: Client } = {}): Promise<Resp<{ url?: string }>> {
    for (let attempt = 0; ; attempt += 1) {
      const r = await this.request<{ url?: string }>("POST", `/api/reservations/${encodeURIComponent(reservationId)}/checkout`, {
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.key ? { headers: { "idempotency-key": init.key } } : {}),
        ...(init.client ? { client: init.client } : {}),
      });
      if (r.status === 503 && r.json && (r.json as { error?: string }).error === "PAYMENTS_UNAVAILABLE") {
        this.paymentsDown ??= "checkout → 503 PAYMENTS_UNAVAILABLE (Stripe na serwerze nie działa albo brak kluczy)";
      }
      if (r.status !== 429 || attempt >= 3) return r;
      await sleep(((this.retryAfter(r) ?? 2) + 0.3) * 1000);
    }
  }

  status(reservationId: string) {
    return this.get<{ status: string; amount: number; expiresAt: string; pointsUsed?: number; pointsEarned?: number; code?: string }>(
      `/api/reservations/${encodeURIComponent(reservationId)}`,
    );
  }

  async taken(eventId: string): Promise<string[] | null> {
    const r = await this.get<{ takenSeats: string[] }>(`/api/events/${encodeURIComponent(eventId)}`);
    return r.status === 200 && r.json ? r.json.takenSeats : null;
  }

  /** Saldo punktów; przy 429 czeka Retry-After. */
  async balance(email: string, client?: Client): Promise<{ points: number | null; r: Resp }> {
    for (let attempt = 0; ; attempt += 1) {
      const r = await this.get<{ points: number }>(`/api/loyalty?email=${encodeURIComponent(email)}`, client);
      if (r.status === 429 && attempt < 3) {
        await sleep(((this.retryAfter(r) ?? 3) + 0.3) * 1000);
        continue;
      }
      return { points: r.status === 200 && r.json ? r.json.points : null, r };
    }
  }

  /** Odpytywanie aż `check` zwróci wartość albo minie `timeoutMs`. */
  async poll<T>(check: () => Promise<T | null | undefined | false>, { intervalMs = 1000, timeoutMs = 125_000 } = {}): Promise<{ value: T | null; at: number }> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return { value, at: this.now() };
      if (this.now() >= deadline) return { value: null, at: this.now() };
      await sleep(intervalMs);
    }
  }

  randomId(): string {
    return randomUUID();
  }
}
