// 402 Orbit — HTTP 402 pay-per-request API gateway settled in XLM on Stellar testnet.
// Zero-framework Node HTTP server. Agents pay per call; no accounts, no API keys.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(__dirname, ".env.local");
const HORIZON = "https://horizon-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const PORT = process.env.PORT || 8402;
const EXAMPLE_TX = "8fb2aee54431ee840f57e44fe59b3432390aae2a6b3ea0dffb1296271a79d3af";

// ---------- tiny .env.local persistence (secrets never leave this file) ----------
function loadEnv() {
  const env = {};
  if (fs.existsSync(ENV_PATH)) {
    for (const line of fs.readFileSync(ENV_PATH, "utf8").split("\n")) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
  }
  return env;
}
function saveEnv(env) {
  fs.writeFileSync(ENV_PATH, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
}

async function fundWithFriendbot(publicKey) {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) throw new Error(`Friendbot funding failed: HTTP ${res.status}`);
}

const env = loadEnv();
let serverKeypair;
if (env.SERVER_SECRET) {
  serverKeypair = Keypair.fromSecret(env.SERVER_SECRET);
} else {
  serverKeypair = Keypair.random();
  env.SERVER_SECRET = serverKeypair.secret();
  saveEnv(env);
  await fundWithFriendbot(serverKeypair.publicKey());
  console.log("Generated + funded new server testnet account.");
}
const DESTINATION = serverKeypair.publicKey();

// ---------- payment challenge state (in-memory) ----------
const issuedNonces = new Map(); // nonce -> { used, createdAt, endpoint, price }
const usedTxHashes = new Set();
const NONCE_TTL_MS = 10 * 60 * 1000;

// ---------- stats (in-memory) ----------
const stats = {
  startedAt: new Date().toISOString(),
  paidRequests: 0,
  totalEarnedXlm: 0,
  byEndpoint: {}, // path -> { requests, earnedXlm }
};

// ---------- paid resources ----------
const QUOTES = [
  "Ship it. Orbit is just falling with style.",
  "Small payments, big machines: agents that pay per call never sleep.",
  "The best API key is a settled transaction.",
  "Five seconds to finality beats five days of invoicing.",
  "Build for the agent economy: price every request, settle on-chain.",
  "A 402 is not an error. It is an invitation.",
  "Micropayments turn rate limits into revenue.",
];

const FORTUNES = [
  "A small payment today opens a large door tomorrow.",
  "Your next transaction settles faster than you expect.",
  "An agent you have not met will pay for what you build.",
  "Beware the free tier: it costs more than it saves.",
  "Luck favors the wallet that is funded and ready.",
  "A nonce used once is wisdom; replayed, it is folly.",
  "The ledger remembers what invoices forget.",
  "Five seconds of patience, a lifetime of finality.",
];

async function fetchMarket() {
  // Real XLM market data from Binance's public data API (no key required).
  const res = await fetch("https://data-api.binance.vision/api/v3/ticker/24hr?symbol=XLMUSDT", {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Binance data API returned HTTP ${res.status}`);
  const t = await res.json();
  return {
    symbol: "XLM/USDT",
    price_usdt: t.lastPrice,
    change_24h_percent: t.priceChangePercent,
    high_24h_usdt: t.highPrice,
    low_24h_usdt: t.lowPrice,
    volume_24h_xlm: t.volume,
    volume_24h_usdt: t.quoteVolume,
    source: "Binance public data API (data-api.binance.vision)",
    fetched_at: new Date().toISOString(),
  };
}

// Endpoint registry: declare a price + handler, get the 402 gate for free.
// `prepare` (optional) runs BEFORE the payment is consumed, so an upstream
// failure returns 502 without burning the payer's nonce/tx — they can retry.
const ENDPOINTS = {
  "/api/quote": {
    price: "0.1",
    description: "A motivational quote for builders of the agent economy.",
    handler: () => ({
      quote: QUOTES[Math.floor(Math.random() * QUOTES.length)],
      timestamp: new Date().toISOString(),
    }),
  },
  "/api/fortune": {
    price: "0.1",
    description: "A fortune plus a lucky number, sealed by settlement.",
    handler: () => ({
      fortune: FORTUNES[Math.floor(Math.random() * FORTUNES.length)],
      lucky_number: 1 + Math.floor(Math.random() * 99),
      timestamp: new Date().toISOString(),
    }),
  },
  "/api/market": {
    price: "0.25",
    description: "Live XLM/USDT market data (price, 24h change, high/low, volume).",
    prepare: fetchMarket,
    handler: (market) => ({ market }),
  },
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

function issueChallenge(res, endpointPath, reason) {
  const { price } = ENDPOINTS[endpointPath];
  const nonce = "402-" + crypto.randomBytes(8).toString("hex"); // <=28 bytes: valid text memo
  issuedNonces.set(nonce, { used: false, createdAt: Date.now(), endpoint: endpointPath, price });
  sendJson(res, 402, {
    error: "payment_required",
    ...(reason ? { reason } : {}),
    endpoint: endpointPath,
    price_xlm: price,
    destination: DESTINATION,
    memo: nonce,
    network: "testnet",
    instructions:
      `Pay ${price} XLM to destination with this memo, then retry with header X-Payment-Tx: <tx hash>`,
  });
}

async function verifyPayment(txHash, endpointPath) {
  const { price } = ENDPOINTS[endpointPath];
  if (usedTxHashes.has(txHash)) return { ok: false, reason: "tx_already_used" };

  const txRes = await fetch(`${HORIZON}/transactions/${txHash}`);
  if (!txRes.ok) return { ok: false, reason: "tx_not_found" };
  const tx = await txRes.json();
  if (!tx.successful) return { ok: false, reason: "tx_not_successful" };
  if (tx.memo_type !== "text" || !tx.memo) return { ok: false, reason: "missing_memo" };

  const nonceRecord = issuedNonces.get(tx.memo);
  if (!nonceRecord) return { ok: false, reason: "unknown_nonce" };
  if (nonceRecord.used) return { ok: false, reason: "nonce_already_used" };
  if (Date.now() - nonceRecord.createdAt > NONCE_TTL_MS) return { ok: false, reason: "nonce_expired" };
  if (nonceRecord.endpoint !== endpointPath) return { ok: false, reason: "nonce_endpoint_mismatch" };

  const opsRes = await fetch(`${HORIZON}/transactions/${txHash}/operations?limit=100`);
  if (!opsRes.ok) return { ok: false, reason: "operations_lookup_failed" };
  const ops = (await opsRes.json())._embedded.records;
  const payment = ops.find(
    (op) =>
      op.type === "payment" &&
      op.to === DESTINATION &&
      op.asset_type === "native" &&
      parseFloat(op.amount) >= parseFloat(price)
  );
  if (!payment) return { ok: false, reason: "no_qualifying_payment" };

  // Consume nonce + tx exactly once (replay protection).
  nonceRecord.used = true;
  usedTxHashes.add(txHash);
  return { ok: true, payer: payment.from, amount: payment.amount };
}

// The reusable 402 gate: challenge -> verify on Horizon -> serve + record stats.
async function servePaid(req, res, endpointPath) {
  const ep = ENDPOINTS[endpointPath];
  const txHash = req.headers["x-payment-tx"];
  if (!txHash) return issueChallenge(res, endpointPath);

  let prepared;
  if (ep.prepare) {
    try {
      prepared = await ep.prepare();
    } catch (err) {
      // Payment NOT consumed: the payer can retry with the same tx.
      return sendJson(res, 502, {
        error: "upstream_unavailable",
        message: `Could not fetch resource data (${err.message}). Your payment was not consumed; retry with the same X-Payment-Tx.`,
      });
    }
  }

  const result = await verifyPayment(String(txHash).trim(), endpointPath);
  if (!result.ok) return issueChallenge(res, endpointPath, result.reason);

  const amount = parseFloat(result.amount);
  stats.paidRequests += 1;
  stats.totalEarnedXlm += amount;
  const per = (stats.byEndpoint[endpointPath] ??= { requests: 0, earnedXlm: 0 });
  per.requests += 1;
  per.earnedXlm += amount;

  return sendJson(res, 200, {
    ...ep.handler(prepared),
    paid: true,
    endpoint: endpointPath,
    tx: String(txHash).trim(),
    payer: result.payer,
    amount_xlm: result.amount,
    explorer: `https://stellar.expert/explorer/testnet/tx/${String(txHash).trim()}`,
  });
}

function statsBody() {
  return {
    service: "402-orbit",
    network: "testnet",
    server_address: DESTINATION,
    started_at: stats.startedAt,
    paid_requests_served: stats.paidRequests,
    total_earned_xlm: stats.totalEarnedXlm.toFixed(7).replace(/\.?0+$/, ""),
    by_endpoint: Object.fromEntries(
      Object.entries(stats.byEndpoint).map(([p, s]) => [
        p,
        { requests: s.requests, earned_xlm: s.earnedXlm.toFixed(7).replace(/\.?0+$/, "") },
      ])
    ),
    endpoints: Object.entries(ENDPOINTS).map(([p, ep]) => ({
      path: p,
      method: "GET",
      price_xlm: ep.price,
      description: ep.description,
    })),
    free_endpoints: ["/", "/health", "/api/stats"],
  };
}

// ---------- landing page ----------
function landingPage() {
  const rows = Object.entries(ENDPOINTS)
    .map(
      ([p, ep]) => `<tr>
        <td><code>GET ${p}</code></td>
        <td>${ep.description}</td>
        <td class="price">${ep.price} XLM</td>
      </tr>`
    )
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>402 Orbit — pay-per-request APIs for AI agents</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background:
      radial-gradient(1px 1px at 12% 22%, #fff8, transparent 60%),
      radial-gradient(1px 1px at 78% 12%, #fffc, transparent 60%),
      radial-gradient(1.5px 1.5px at 34% 68%, #fff9, transparent 60%),
      radial-gradient(1px 1px at 88% 54%, #fff7, transparent 60%),
      radial-gradient(1px 1px at 55% 38%, #fff6, transparent 60%),
      radial-gradient(1.5px 1.5px at 6% 82%, #fff8, transparent 60%),
      radial-gradient(1px 1px at 66% 86%, #fff9, transparent 60%),
      radial-gradient(900px 500px at 50% -10%, #2b1a5e 0%, transparent 60%),
      radial-gradient(700px 420px at 90% 110%, #0b3b5e 0%, transparent 60%),
      #05060f;
    color:#e8eaf6; min-height:100vh; padding:48px 20px 64px;
  }
  .wrap { max-width:860px; margin:0 auto; }
  .orbit { position:relative; width:150px; height:150px; margin:0 auto 8px; }
  .planet {
    position:absolute; inset:45px; border-radius:50%;
    background:radial-gradient(circle at 32% 30%, #b7a6ff, #6c4dff 55%, #2b1a5e);
    box-shadow:0 0 42px #6c4dff88;
  }
  .ring {
    position:absolute; inset:8px; border:1.5px solid #8f7bff55; border-radius:50%;
    transform:rotateX(68deg) rotateZ(-14deg);
  }
  .sat {
    position:absolute; width:11px; height:11px; border-radius:50%;
    background:#ffd166; box-shadow:0 0 14px #ffd166;
    top:50%; left:50%; margin:-5.5px;
    animation:orbit 7s linear infinite;
  }
  @keyframes orbit {
    from { transform:rotate(0deg) translateX(70px) rotate(0deg); }
    to   { transform:rotate(360deg) translateX(70px) rotate(-360deg); }
  }
  h1 {
    text-align:center; font-size:clamp(44px, 8vw, 72px); letter-spacing:-1.5px; line-height:1.02;
    background:linear-gradient(92deg, #fff 10%, #b7a6ff 55%, #57c7ff 95%);
    -webkit-background-clip:text; background-clip:text; color:transparent;
  }
  .tagline { text-align:center; color:#aab0d6; font-size:clamp(16px,2.6vw,20px); margin:14px auto 0; max-width:640px; line-height:1.55; }
  .tagline strong { color:#e8eaf6; }
  .badge {
    display:block; width:fit-content; margin:22px auto 0; padding:6px 14px; border-radius:999px;
    border:1px solid #8f7bff66; color:#c9bcff; font-size:13px; letter-spacing:.4px;
    background:#6c4dff1a;
  }
  h2 { font-size:15px; text-transform:uppercase; letter-spacing:2.5px; color:#8f7bff; margin:52px 0 18px; }
  .steps { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:16px; }
  .card {
    background:linear-gradient(160deg, #ffffff10, #ffffff05);
    border:1px solid #ffffff1f; border-radius:16px; padding:22px;
    backdrop-filter:blur(6px);
  }
  .step-num {
    font-family:ui-monospace, Menlo, Consolas, monospace; font-size:13px; color:#ffd166;
    border:1px solid #ffd16655; border-radius:8px; padding:3px 9px; display:inline-block; margin-bottom:14px;
  }
  .card h3 { font-size:18px; margin-bottom:8px; }
  .card p { color:#aab0d6; line-height:1.6; font-size:15px; }
  code { font-family:ui-monospace, Menlo, Consolas, monospace; color:#9fe8ff; font-size:.92em; }
  table { width:100%; border-collapse:collapse; overflow:hidden; border-radius:16px;
    border:1px solid #ffffff1f; background:#ffffff08; }
  th, td { text-align:left; padding:15px 18px; font-size:15px; }
  th { color:#8f7bff; text-transform:uppercase; letter-spacing:1.6px; font-size:12px; background:#ffffff0a; }
  td { color:#c6cbe8; border-top:1px solid #ffffff14; }
  td.price { color:#ffd166; font-family:ui-monospace, Menlo, Consolas, monospace; white-space:nowrap; font-weight:600; }
  .addr {
    font-family:ui-monospace, Menlo, Consolas, monospace; font-size:13.5px; word-break:break-all;
    background:#00000055; border:1px solid #ffffff1f; border-radius:12px; padding:16px 18px; color:#9fe8ff;
  }
  .links { display:flex; flex-wrap:wrap; gap:12px; margin-top:16px; }
  a.btn {
    color:#e8eaf6; text-decoration:none; border:1px solid #8f7bff66; border-radius:999px;
    padding:9px 18px; font-size:14px; background:#6c4dff22; transition:background .15s;
  }
  a.btn:hover { background:#6c4dff44; }
  pre {
    background:#00000066; border:1px solid #ffffff1f; border-radius:16px; padding:20px;
    overflow-x:auto; font-family:ui-monospace, Menlo, Consolas, monospace; font-size:13.5px;
    line-height:1.7; color:#c6cbe8;
  }
  pre .c { color:#6f76a3; } pre .k { color:#ffd166; } pre .s { color:#9fe8ff; }
  footer { text-align:center; color:#6f76a3; margin-top:60px; font-size:14px; line-height:1.8; }
  footer a { color:#aab0d6; }
</style>
</head>
<body>
<div class="wrap">
  <div class="orbit"><div class="ring"></div><div class="planet"></div><div class="sat"></div></div>
  <h1>402 Orbit</h1>
  <p class="tagline">Pay-per-request APIs for AI agents, settled in <strong>XLM on Stellar</strong>.
  No accounts, no API keys, no subscriptions — an agent pays for each call on the spot,
  and the server verifies settlement on-chain before answering.</p>
  <span class="badge">Built for Stellar Hacks: Full Orbit · testnet</span>

  <h2>How it works</h2>
  <div class="steps">
    <div class="card">
      <span class="step-num">STEP 1 · 402</span>
      <h3>Request → challenge</h3>
      <p>The agent calls a paid endpoint. The server replies <code>402 Payment Required</code>
      with the price, pay-to address, and a unique memo nonce binding payment to this request.</p>
    </div>
    <div class="card">
      <span class="step-num">STEP 2 · PAY</span>
      <h3>Settle on Stellar</h3>
      <p>The agent pays the exact price in XLM with that memo. Stellar finalizes in ~5 seconds
      for a fraction of a cent — micropayments per API call finally make economic sense.</p>
    </div>
    <div class="card">
      <span class="step-num">STEP 3 · 200</span>
      <h3>Retry → resource</h3>
      <p>The agent retries with <code>X-Payment-Tx: &lt;hash&gt;</code>. The server verifies the
      transaction against Horizon, burns the nonce so proofs can't be replayed, and serves the data.</p>
    </div>
  </div>

  <h2>Endpoints &amp; pricing</h2>
  <table>
    <tr><th>Endpoint</th><th>What you get</th><th>Price</th></tr>
    ${rows}
    <tr><td><code>GET /api/stats</code></td><td>Live gateway stats: paid requests, XLM earned, prices.</td><td class="price">free</td></tr>
  </table>

  <h2>Try it</h2>
  <pre><span class="c"># 1. Ask for a quote without paying — get a 402 challenge</span>
curl localhost:8402/api/quote
<span class="c"># ← 402 { price_xlm: <span class="s">"0.1"</span>, destination: <span class="s">"G…"</span>, memo: <span class="s">"402-…"</span> }</span>

<span class="c"># 2. Pay 0.1 XLM on Stellar testnet with that memo, then retry</span>
curl -H <span class="s">"X-Payment-Tx: &lt;your tx hash&gt;"</span> localhost:8402/api/quote
<span class="c"># ← 200 { quote: <span class="s">"…"</span>, paid: <span class="k">true</span> }</span></pre>

  <h2>Live pay-to address (testnet)</h2>
  <div class="addr">${DESTINATION}</div>
  <div class="links">
    <a class="btn" href="https://stellar.expert/explorer/testnet/account/${DESTINATION}">Server account on stellar.expert</a>
    <a class="btn" href="https://stellar.expert/explorer/testnet/tx/${EXAMPLE_TX}">Verified example payment tx</a>
    <a class="btn" href="/api/stats">Live stats (JSON)</a>
  </div>

  <footer>
    402 Orbit · HTTP 402 agent payments on Stellar testnet<br>
    Built for <strong>Stellar Hacks: Full Orbit</strong> — the 2026 year-in-review hackathon.
  </footer>
</div>
</body>
</html>`;
}

const ROUTES = ["/", "/health", "/api/stats", ...Object.keys(ENDPOINTS)];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(landingPage());
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "402-orbit",
        network: "testnet",
        destination: DESTINATION,
        endpoints: Object.entries(ENDPOINTS).map(([p, ep]) => ({ path: p, price_xlm: ep.price })),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/stats") {
      return sendJson(res, 200, statsBody());
    }
    if (req.method === "GET" && ENDPOINTS[url.pathname]) {
      return await servePaid(req, res, url.pathname);
    }
    return sendJson(res, 404, { error: "not_found", routes: ROUTES });
  } catch (err) {
    return sendJson(res, 500, { error: "internal_error", message: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`402 Orbit listening on http://localhost:${PORT}`);
  console.log(`Pay-to (testnet): ${DESTINATION}`);
  for (const [p, ep] of Object.entries(ENDPOINTS)) {
    console.log(`  GET ${p} — ${ep.price} XLM`);
  }
});
