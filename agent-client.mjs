// Demo AI-agent client for 402 Orbit.
// Flow per purchase: call paid API -> receive HTTP 402 challenge -> pay XLM on
// Stellar testnet with the challenge memo -> retry with X-Payment-Tx -> resource.
// This demo buys two resources: /api/quote (0.1 XLM) and /api/market (0.25 XLM).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Keypair,
  Horizon,
  TransactionBuilder,
  Networks,
  Operation,
  Asset,
  Memo,
  BASE_FEE,
} from "@stellar/stellar-sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.join(__dirname, ".env.local");
const API = process.env.API_URL || "http://localhost:8402";
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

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

const env = loadEnv();
let agent;
if (env.CLIENT_SECRET) {
  agent = Keypair.fromSecret(env.CLIENT_SECRET);
} else {
  agent = Keypair.random();
  env.CLIENT_SECRET = agent.secret();
  saveEnv(env);
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(agent.publicKey())}`);
  if (!res.ok) throw new Error(`Friendbot funding failed: HTTP ${res.status}`);
  console.log("Generated + funded new agent testnet account.");
}
console.log(`Agent account: ${agent.publicKey()}`);

// Buy one paid resource: 402 challenge -> pay on testnet -> retry -> 200.
async function buy(endpointPath) {
  console.log(`\n=== Buying ${endpointPath} ===`);
  console.log(`GET ${API}${endpointPath}  (no payment proof)`);
  const first = await fetch(`${API}${endpointPath}`);
  const challenge = await first.json();
  console.log(`<- HTTP ${first.status}`, JSON.stringify(challenge, null, 2));
  if (first.status !== 402) throw new Error(`Expected HTTP 402 payment challenge for ${endpointPath}`);

  console.log(`\nPaying ${challenge.price_xlm} XLM to ${challenge.destination} (memo: ${challenge.memo}) ...`);
  const account = await horizon.loadAccount(agent.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: challenge.destination,
        asset: Asset.native(),
        amount: challenge.price_xlm,
      })
    )
    .addMemo(Memo.text(challenge.memo))
    .setTimeout(60)
    .build();
  tx.sign(agent);
  const submitted = await horizon.submitTransaction(tx);
  console.log(`Payment settled. Tx: ${submitted.hash}`);
  console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${submitted.hash}`);

  console.log(`\nGET ${API}${endpointPath}  (X-Payment-Tx: ${submitted.hash})`);
  const second = await fetch(`${API}${endpointPath}`, {
    headers: { "X-Payment-Tx": submitted.hash },
  });
  const body = await second.json();
  console.log(`<- HTTP ${second.status}`, JSON.stringify(body, null, 2));
  if (second.status !== 200) throw new Error(`Paid request to ${endpointPath} was not accepted`);
  return { tx: submitted.hash, body };
}

const quote = await buy("/api/quote");
const market = await buy("/api/market");

console.log("\n=== Gateway stats after two purchases ===");
const statsRes = await fetch(`${API}/api/stats`);
console.log(JSON.stringify(await statsRes.json(), null, 2));

console.log("\n402 -> pay -> 200 flow complete, twice. The agent bought a quote for 0.1 XLM");
console.log("and live XLM market data for 0.25 XLM — no account or API key needed.");
console.log(`Quote tx:  https://stellar.expert/explorer/testnet/tx/${quote.tx}`);
console.log(`Market tx: https://stellar.expert/explorer/testnet/tx/${market.tx}`);
