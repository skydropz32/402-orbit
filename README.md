# 402 Orbit

**Pay-per-request APIs for AI agents, settled in XLM on Stellar.**

402 Orbit is an HTTP 402 payment gateway: any API endpoint can charge per call, and any AI agent can pay for it on the spot — no accounts, no API keys, no subscriptions, no invoicing. The server answers an unpaid request with `HTTP 402 Payment Required` plus a payment challenge (price, destination, unique memo). The agent pays on Stellar, retries with the transaction hash, and the server verifies settlement on-chain before serving the resource.

Built for **Stellar Hacks: Full Orbit** (the 2026 year-in-review hackathon), riffing on the agent-payments track of Stellar's 2026 mixtape (x402 / MPP going live). Everything here runs on **Stellar testnet**.

Open `GET /` in a browser for the landing page: what it is, the 402 → pay → 200 flow, live pricing, and the server's pay-to address.

## Why Stellar for agent payments?

- **~5 second finality** — an agent can pay and retry within a single task loop.
- **Near-zero fees** — a 0.1 XLM micropayment per API call is economically sane.
- **Memo-based challenges** — each 402 carries a unique nonce as the transaction memo, binding payment to request without extra infrastructure.
- **Public verification** — the server trusts Horizon, not the client: it checks the tx exists, succeeded, paid the right destination at least the asking price, and carries an unused nonce issued for that endpoint.

## Endpoints

| Endpoint | What you get | Price |
|---|---|---|
| `GET /api/quote` | A motivational quote for builders of the agent economy | 0.1 XLM |
| `GET /api/fortune` | A fortune plus a lucky number, sealed by settlement | 0.1 XLM |
| `GET /api/market` | Live XLM/USDT market data (price, 24h change, high/low, volume) from Binance's public data API | 0.25 XLM |
| `GET /api/stats` | Live gateway stats: paid requests served, XLM earned, endpoint pricing | free |
| `GET /` | Landing page | free |
| `GET /health` | Health check + endpoint list | free |

Each paid endpoint declares its price in a registry; the shared 402 gate handles challenges, Horizon verification, replay protection, and stats. If an upstream data fetch fails (e.g. `/api/market`), the server returns `502` **without consuming the payment** — the payer can retry with the same transaction.

## Architecture

```
AI agent ──GET /api/market─────────────▶ 402 Orbit server
         ◀──402 {price, destination, memo}──┘
AI agent ──pay 0.25 XLM + memo─────────▶ Stellar testnet (Horizon)
AI agent ──GET /api/market─────────────▶ 402 Orbit server
            X-Payment-Tx: <hash>          │ verify tx + memo + amount + endpoint
                                          │ replay protection (nonce/tx single-use)
         ◀──200 {market, paid: true}─────┘
```

- `server.mjs` — zero-framework Node HTTP server (plain `node:http`). Landing page, endpoint registry with per-route pricing, reusable 402 gate, in-memory stats. Issues a fresh nonce per 402, verifies payments against Horizon testnet, and burns each nonce/tx after one use so proofs can't be replayed.
- `agent-client.mjs` — demo AI-agent client. Funds its own testnet account via Friendbot, then buys two resources back to back (`/api/quote` for 0.1 XLM, `/api/market` for 0.25 XLM): reads each 402 challenge, pays with the Stellar SDK, retries with `X-Payment-Tx`, prints what it bought, and finishes with the gateway's `/api/stats`.
- Accounts are generated on first run and persisted in `.env.local` (gitignored, mode 600). Only public addresses are ever printed.

## Run it

```bash
npm install
npm start        # terminal 1: server on http://localhost:8402 (landing page at /)
npm run demo     # terminal 2: agent buys a quote + market data, prints stats
```

Requirements: Node 18+ (developed on Node 24). Only dependency: `@stellar/stellar-sdk`.

Try it manually:

```bash
curl http://localhost:8402/                     # landing page
curl http://localhost:8402/api/stats            # free stats
curl http://localhost:8402/api/market           # -> 402 + payment challenge (0.25 XLM)
curl -H "X-Payment-Tx: <your tx hash>" http://localhost:8402/api/market
```

## Verified on testnet

- Server (pay-to) account: [`GDYGPMHQVTX52PRKKIEBOELCYKPNGRVOCYQIWXLP3NPGFXPXJ67GKVI6`](https://stellar.expert/explorer/testnet/account/GDYGPMHQVTX52PRKKIEBOELCYKPNGRVOCYQIWXLP3NPGFXPXJ67GKVI6)
- Demo agent account: [`GDWV63CK4JRTN3IATMW3UQRJX7S5U2U67LPPSWFOOQRSANE54WG5B7EC`](https://stellar.expert/explorer/testnet/account/GDWV63CK4JRTN3IATMW3UQRJX7S5U2U67LPPSWFOOQRSANE54WG5B7EC)

v1 run, 15 Dec 2026 (402 → pay → 200, replay of the same tx rejected with `tx_already_used`):

- Example payment tx (0.1 XLM, memo `402-31ddc821afc886dd`): [`8fb2aee5…9d3af`](https://stellar.expert/explorer/testnet/tx/8fb2aee54431ee840f57e44fe59b3432390aae2a6b3ea0dffb1296271a79d3af)

v2 run, 15 Dec 2026 (two purchases in one demo, then `/api/stats` showed 2 paid requests, 0.35 XLM earned; replaying the market tx was rejected with `tx_already_used`):

- Quote payment tx (0.1 XLM): [`677cf673…21dd0`](https://stellar.expert/explorer/testnet/tx/677cf6737a132f20a425509fc1aabe212946ffc904b7854aece33a26d0421dd0)
- Market payment tx (0.25 XLM): [`d1a07761…f4bdb`](https://stellar.expert/explorer/testnet/tx/d1a07761418e0f6e5a632dbb95268876c81f0d4246feb0f52eb11d8b6f6f4bdb)

## Roadmap

- **x402 / MPP compatibility** — speak the standard agent-payment headers so off-the-shelf agent frameworks can pay without custom code.
- **Soroban escrow / streaming** — pre-funded agent wallets with per-call drawdown instead of one tx per request.
- **USDC settlement + dynamic pricing** — stablecoin option (Circle USDC on Stellar) and load-based price adjustment per route.
- **Persistent nonce + stats store** — move replay protection and earnings tracking from memory to a database for multi-instance gateways.
- **Seller SDK** — wrap any existing Express/Fastify route with the 402 gate in one line.
- **Mainnet mode** — same flow, real XLM, with rate limiting and abuse controls.

## License

MIT
