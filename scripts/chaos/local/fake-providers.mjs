// Atrapy Stripe'a i Resenda do LOKALNEJ próby testu chaosu — bez zmian w kodzie API.
//
// Użycie (API startuje z tym modułem jako preload):
//   FAKE_RESEND_PORT=3956 node --import ./scripts/chaos/local/fake-providers.mjs apps/api/dist/server.js
//
// - Stripe: SDK `stripe` woła `https.request` na api.stripe.com; podmieniamy to wywołanie
//   na lokalny serwer HTTP w tym samym procesie (SDK celowo pozwala na takie łatki, por.
//   komentarz w stripe/esm/net/NodeHttpClient.js). Sesje Checkout, wygaszanie i zwroty
//   są w pamięci. Zapłatę symuluje skrypt chaosu podpisanym webhookiem.
// - Resend: przy ustawionym FAKE_RESEND_PORT startuje serwer, który przyjmuje POST /emails
//   (ustaw RESEND_API_URL=http://127.0.0.1:<port> i dowolny RESEND_API_KEY). Każdy mail
//   jest „wysłany”; odbicia przychodzą tylko jako webhook podpisany przez skrypt chaosu.
//
// Nigdy nie używaj tego na wdrożeniu — to wyłącznie narzędzie do próby lokalnej.
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const log = (...args) => {
  if (process.env.FAKE_PROVIDERS_QUIET !== "1") console.error("[fake-providers]", ...args);
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "request-id": `req_fake_${randomBytes(6).toString("hex")}` });
  res.end(JSON.stringify(body));
}

// ---------- Stripe ----------
const sessions = new Map();
const idempotent = new Map();
const refunds = [];

function stripeError(res, status, message) {
  send(res, status, { error: { type: "invalid_request_error", message } });
}

const stripeServer = http.createServer(async (req, res) => {
  const raw = await readBody(req);
  const params = new URLSearchParams(raw);
  const url = new URL(req.url ?? "/", "http://fake");
  const key = req.headers["idempotency-key"];
  const cacheKey = typeof key === "string" ? `${req.method} ${url.pathname} ${key}` : null;
  if (cacheKey && idempotent.has(cacheKey)) {
    const cached = idempotent.get(cacheKey);
    return send(res, cached.status, cached.body);
  }
  const reply = (status, body) => {
    if (cacheKey && status < 500) idempotent.set(cacheKey, { status, body });
    send(res, status, body);
  };

  const parts = url.pathname.split("/").filter(Boolean); // v1, checkout, sessions, :id, expire
  if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const id = `cs_test_fake${randomBytes(12).toString("hex")}`;
    const session = {
      id,
      object: "checkout.session",
      url: `https://checkout.stripe.com/c/pay/${id}#fake`,
      status: "open",
      payment_status: "unpaid",
      amount_total: Number(params.get("line_items[0][price_data][unit_amount]") ?? 0),
      currency: params.get("line_items[0][price_data][currency]") ?? "pln",
      client_reference_id: params.get("client_reference_id"),
      customer_email: params.get("customer_email"),
      expires_at: Number(params.get("expires_at") ?? Math.floor(Date.now() / 1000) + 1800),
      payment_intent: null,
      metadata: { reservationId: params.get("metadata[reservationId]") },
    };
    sessions.set(id, session);
    log(`checkout.sessions.create ${id} amount=${session.amount_total} ref=${session.client_reference_id}`);
    return reply(200, session);
  }
  if (parts[0] === "v1" && parts[1] === "checkout" && parts[2] === "sessions" && parts[3]) {
    const session = sessions.get(parts[3]);
    if (!session) return stripeError(res, 404, `No such checkout.session: ${parts[3]}`);
    if (req.method === "GET" && parts.length === 4) return reply(200, session);
    if (req.method === "POST" && parts[4] === "expire") {
      if (session.status !== "open") return stripeError(res, 400, `Session is ${session.status}`);
      session.status = "expired";
      log(`checkout.sessions.expire ${session.id}`);
      return reply(200, session);
    }
  }
  if (req.method === "POST" && url.pathname === "/v1/refunds") {
    const refund = { id: `re_fake_${randomBytes(6).toString("hex")}`, object: "refund", status: "succeeded", payment_intent: params.get("payment_intent") };
    refunds.push(refund);
    log(`refunds.create ${refund.payment_intent}`);
    return reply(200, refund);
  }
  stripeError(res, 404, `fake stripe: unsupported ${req.method} ${url.pathname}`);
});

await new Promise((resolve) => stripeServer.listen(0, "127.0.0.1", resolve));
stripeServer.unref();
const stripePort = stripeServer.address().port;

const originalRequest = https.request;
https.request = function patchedRequest(options, ...rest) {
  if (options && typeof options === "object" && !(options instanceof URL) && options.host === "api.stripe.com") {
    const { agent: _agent, ciphers: _ciphers, host: _host, port: _port, ...plain } = options;
    const request = http.request({ ...plain, host: "127.0.0.1", port: stripePort, protocol: "http:" }, ...rest);
    // SDK czeka na 'secureConnect' (TLS), zanim wyśle body — zwykłe gniazdo emituje tylko 'connect'.
    request.on("socket", (socket) => socket.once("connect", () => socket.emit("secureConnect")));
    return request;
  }
  return originalRequest.call(this, options, ...rest);
};
syncBuiltinESMExports();
log(`Stripe → http://127.0.0.1:${stripePort}`);

// ---------- Resend ----------
const resendPort = Number(process.env.FAKE_RESEND_PORT ?? 0);
if (resendPort > 0) {
  const sent = new Map();
  const resendServer = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    if (req.method === "POST" && req.url === "/emails") {
      const key = req.headers["idempotency-key"];
      if (typeof key === "string" && sent.has(key)) return send(res, 200, { id: sent.get(key) });
      const id = `fake-email-${randomBytes(6).toString("hex")}`;
      if (typeof key === "string") sent.set(key, id);
      let to = "?";
      try {
        to = JSON.parse(raw).to?.join(",") ?? "?";
      } catch {}
      log(`resend.emails.send ${id} → ${to}`);
      return send(res, 200, { id });
    }
    send(res, 404, { name: "not_found" });
  });
  await new Promise((resolve) => resendServer.listen(resendPort, "127.0.0.1", resolve));
  resendServer.unref();
  log(`Resend → http://127.0.0.1:${resendPort}`);
}
