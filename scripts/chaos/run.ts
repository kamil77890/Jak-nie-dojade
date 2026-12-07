/**
 * Próba „testu chaosu” prowadzącego (kryteria etapów I–IV, PDF) przeciw działającemu API.
 *
 *   node_modules/.bin/tsx scripts/chaos/run.ts --base https://host [--only IV] \
 *     [--stripe-webhook-secret whsec_…] [--resend-webhook-secret whsec_…] [--ops-token …] \
 *     [--trust-proxy] [--second-ip-header X-Forwarded-For] [--skip-loyalty] [--out raport.json]
 *
 * To raport — kod wyjścia zawsze 0. Opis: scripts/chaos/README.md.
 */
import { writeFileSync } from "node:fs";
import { CRITERIA, type Result } from "./lib/criteria";
import { Ctx, type Options } from "./lib/core";
import { runTrainStages } from "./stages/train";
import { runWaitlistStage } from "./stages/waitlist";

const HELP = `Użycie: node_modules/.bin/tsx scripts/chaos/run.ts --base <url> [opcje]

  --base <url>                    adres wdrożenia (API), np. https://kasa.example.com
  --only <lista>                  etapy i/lub kryteria, np. "IV" albo "I,II.B1,III.A2"
  --stripe-webhook-secret <whsec> symulacja panelu Stripe'a (podpisane checkout.session.completed)
  --resend-webhook-secret <whsec> symulacja webhooka Resenda (email.bounced)
  --ops-token <token>             Bearer do /api/ops/* (reset waitlist-test, joby maili, budżet)
  --trust-proxy                   drugi klient „z innej sieci” przez podrobiony nagłówek IP
                                  (działa tylko, gdy serwer ufa temu nagłówkowi)
  --second-ip-header <nazwa>      nagłówek drugiego klienta (domyślnie X-Forwarded-For)
  --skip-loyalty                  pomiń kryteria etapu III (oszczędza limit Voucherify)
  --out <plik.json>               zapisz raport JSON
`;

function parseArgs(argv: string[]): Options | null {
  const options: Options = {
    base: "",
    only: null,
    stripeWebhookSecret: null,
    resendWebhookSecret: null,
    opsToken: null,
    trustProxy: false,
    secondIpHeader: "X-Forwarded-For",
    skipLoyalty: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error(`${flag} wymaga wartości`);
      return v;
    };
    switch (flag) {
      case "--base": options.base = value().replace(/\/+$/, ""); break;
      case "--only": options.only = value().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--stripe-webhook-secret": options.stripeWebhookSecret = value(); break;
      case "--resend-webhook-secret": options.resendWebhookSecret = value(); break;
      case "--ops-token": options.opsToken = value(); break;
      case "--trust-proxy": options.trustProxy = true; break;
      case "--second-ip-header": options.secondIpHeader = value(); break;
      case "--skip-loyalty": options.skipLoyalty = true; break;
      case "--out": options.out = value(); break;
      case "--help": case "-h": return null;
      default: throw new Error(`nieznana opcja ${arg}`);
    }
  }
  if (!options.base) throw new Error("brak --base");
  if (options.only) {
    const known = new Set<string>(["I", "II", "III", "IV", ...CRITERIA.map((c) => c.id)]);
    const unknown = options.only.filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`--only: nieznane ${unknown.join(", ")}`);
  }
  return options;
}

const fmt = (n: number) => String(n).replace(".", ",");

function printSummary(ctx: Ctx, results: Result[]): { sum: number; score: number; manual: number } {
  const sum = results.reduce((acc, r) => acc + (r.kind === "scored" ? r.score ?? 0 : 0), 0);
  const manualItems = results.filter((r) => r.kind === "manual");
  const score = Math.round(3 * (sum / 35) * 2) / 2;
  const best = Math.round(3 * ((sum + manualItems.length) / 35) * 2) / 2;

  console.log("\n" + "=".repeat(100));
  console.log("PODSUMOWANIE");
  console.log("=".repeat(100));
  for (const r of results) {
    const verdict = r.kind === "scored" ? fmt(r.score ?? 0).padStart(3) : r.kind.toUpperCase();
    const reason = r.reason.length > 150 ? `${r.reason.slice(0, 147)}…` : r.reason;
    console.log(`${r.id.padEnd(7)} ${verdict.padEnd(7)} ${r.title}`);
    console.log(`${"".padEnd(15)}${reason}`);
  }
  console.log("-".repeat(100));
  console.log(`Suma: ${fmt(sum)} / 35  →  test chaosu: 3 × (${fmt(sum)} ÷ 35) = ${fmt(score)} pkt (zaliczenie od 2)`);
  if (manualItems.length) {
    console.log(`MANUAL do zrobienia ręcznie: ${manualItems.length} (gdyby wszystkie dały 1: ${fmt(best)} pkt)`);
  }
  const counted = results.filter((r) => r.kind === "scored").length;
  if (counted + manualItems.length < 35) {
    console.log(`Nieocenione w tym przebiegu: ${35 - counted - manualItems.length} (--only, --skip-loyalty albo błąd skryptu)`);
  }

  const follow = results.filter((r) => r.manual);
  if (follow.length) {
    console.log("\nKroki ręczne (MANUAL) i potwierdzenia:");
    for (const r of follow) console.log(`  ${r.kind === "manual" ? "[MANUAL]" : "[sprawdź]"} ${r.id}: ${r.manual}`);
  }
  const estimate = ctx.voucherify.reduce((acc, item) => acc + item.calls, 0);
  console.log(`\nVoucherify: szacunek ok. ${estimate} wywołań w tym przebiegu (limit Sandboxa 100/h dzielony z prawdziwym testem).`);
  console.log(`Żądania HTTP wysłane przez skrypt: ${ctx.requests}. Czas: ${Math.round((Date.now() - ctx.startedAt) / 1000)} s.`);
  return { sum, score, manual: manualItems.length };
}

async function main(): Promise<void> {
  let options: Options | null;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Błąd: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return;
  }
  if (!options) {
    console.log(HELP);
    return;
  }
  const ctx = new Ctx(options);
  console.log(`Próba testu chaosu → ${options.base}`);
  console.log(
    `Stripe: ${options.stripeWebhookSecret ? "symulacja panelu (podpisane webhooki)" : "bez symulacji — płatności MANUAL"}; ` +
      `Resend: ${options.resendWebhookSecret ? "symulacja email.bounced" : "bez symulacji"}; ` +
      `drugi klient: ${options.trustProxy ? `${options.secondIpHeader}` : "ten sam IP (po odnowieniu limitu)"}` +
      `${options.skipLoyalty ? "; etap III pominięty" : ""}`,
  );

  let fatal: string | null = null;
  const heartbeat = setInterval(() => ctx.log("…", `trwa (żądań: ${ctx.requests}, ocenionych: ${ctx.results.size})`), 30_000);
  try {
    await ctx.init();
    await runTrainStages(ctx);
    await runWaitlistStage(ctx);
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error);
    console.error(`\nPrzerwano: ${fatal}`);
  } finally {
    clearInterval(heartbeat);
  }

  let actualVoucherify: number | null = null;
  if (ctx.ops && ctx.opsBudgetBefore !== null) {
    const ops = await ctx.get<{ loyalty?: { budget?: { used: number } } }>("/api/ops/status");
    const used = ops.json?.loyalty?.budget?.used;
    if (typeof used === "number") actualVoucherify = used - ctx.opsBudgetBefore;
  }

  const order = new Map(CRITERIA.map((c, i) => [c.id, i]));
  const results = [...ctx.results.values()].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  const summary = printSummary(ctx, results);
  if (actualVoucherify !== null) console.log(`Voucherify wg panelu ops (budżet okna godzinowego): +${actualVoucherify} wywołań.`);
  if (ctx.paymentsDown) console.log(`Uwaga: ${ctx.paymentsDown}.`);

  if (options.out) {
    const report = {
      base: options.base,
      tag: ctx.tag,
      startedAt: new Date(ctx.startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      ttlSeconds: ctx.ttlSeconds,
      options: {
        only: options.only,
        stripeSimulation: Boolean(options.stripeWebhookSecret),
        resendSimulation: Boolean(options.resendWebhookSecret),
        ops: ctx.ops,
        trustProxy: options.trustProxy,
        skipLoyalty: options.skipLoyalty,
      },
      fatal,
      sum: summary.sum,
      score: summary.score,
      manualCount: summary.manual,
      voucherify: { estimate: ctx.voucherify.reduce((a, b) => a + b.calls, 0), items: ctx.voucherify, actualFromOps: actualVoucherify },
      results,
    };
    writeFileSync(options.out, JSON.stringify(report, null, 2));
    console.log(`Raport JSON: ${options.out}`);
  }
}

await main();
process.exit(0);
