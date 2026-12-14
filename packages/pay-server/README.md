# @bondprobe/pay-server

Server helpers for [x402](https://github.com/coinbase/x402) payments that accept **USDC on Solana and Base** and, optionally on Solana, **PREQ** (a Token-2022 token) through standard x402 facilitators. Base is off unless you turn it on ([below](#accept-usdc-on-base-optional)).

Part of the [BondProbe toolkit](https://github.com/bondprobe/bondprobe) (Solana and Base).
Agent402 is now BondProbe: same maintainers, same Solana program addresses ([migration guide](https://github.com/bondprobe/bondprobe/blob/main/MIGRATING.md)).
BondProbe is an independent open-source project, not affiliated with `agent402.tools`, Havok Holdings LLC, `@agents402` or other similarly named projects.

> This package moves no funds itself and gives no opinion on any token. Rates and amounts are facts computed from public on-chain data, not investment advice.

## What it does
- Builds x402 v2 `exact` payment requirements per request with the official `@x402/core` `x402ResourceServer` (USDC, plus PREQ when it can be offered).
- Order of work: **verify → your handler → settle**. If your handler fails, times out (default 40 s), or returns a status ≥ 400, the payment is **not settled**.
- If a settlement fails or its result is unknown, it checks the chain for the buyer's transaction before answering. It treats the payment as not taken only after the transaction can no longer land (about 150 s).
- Keeps a ledger so a payment cannot be used twice (the default ledger is in memory and protects one process; use `storageLedger` with shared storage, ideally with its atomic `claim`, when you run more than one).
- Rechecks the settlement transaction on chain (amount received by your address).
- Sends your handler's response only once the payment counts as settled (the facilitator reported success, or the chain shows the buyer's transaction). The response carries `X-Payment-Confirmation: confirmed` when your RPC shows the transaction, or `pending` when the facilitator reported success but your RPC has not shown it yet (the response is still sent, because the buyer may have paid). Otherwise the buyer gets a 402 or a 503 `settlement_pending`, not your handler's response, and the work your handler did is not paid for.
- Uses the next facilitator in your list when one is unreachable or fails for reasons on its own side (for example its fee payer lacks SOL).

## What it does not do
- It **does not judge, score or rate tokens** and gives no investment advice.
- It **does not operate a facilitator.** Verification and settlement are done by the external facilitators you configure.
- It **does not hold funds.** Payments go from the buyer's wallet directly to your receiving address.
- It **does not exchange** currencies. The PREQ rate is used only to compute the PREQ amount; there is no PREQ ↔ USDC conversion.
- It **does not accept or send payments on anyone's behalf.** The x402 gate receives only your receiving address (public key). No API takes the private key of your receiving wallet: the optional Bond seller helper (below) asks for a signer function that you provide (a wallet, a KMS, or your own wrapper) and never reads or stores keys.

## PREQ option
PREQ is offered only when all of these hold for the request:
1. The selected facilitator is configured to accept PREQ.
2. Your receiving address has a PREQ (Token-2022) token account. `exact` payments do not create the receiving account; create it in advance. The same applies to USDC.
3. The day's PREQ rate is available. The rate is the median of the previous UTC day's hourly samples (Meteora DAMM v2 PREQ/SOL pool price × Pyth SOL/USD). It is switched off for the day when there are fewer than 12 samples, the pool's SOL-side depth fell below 100 USD, the max/min ratio exceeded 1.5, or any sample has a zero or non-finite price. These thresholds are configurable. Right after trading starts, a single-sided pool holds almost no SOL, so the depth rule keeps PREQ off until the pool has SOL-side depth. The same checks also run during the day: once the day's rate is fixed, if any hourly sample that day shows SOL-side depth below the minimum, or a price more than the range limit away from the fixed rate, PREQ is off for the rest of that UTC day (USDC is unaffected).

When PREQ is not offered, the 402 response lists it under `notOffered` with the reason.

**PREQ addresses.** `PREQ_MAINNET` (mint) and the pricing pool address are kept in one place, `src/preq.ts`. Both are filled in for mainnet; where one is missing (for example on devnet), enabling PREQ (`config.preq` with `PREQ_MAINNET`, or `rates.record()`) stops with an error that names the missing value.

**Units.** As in every x402 requirement, `amount` is in the token's smallest unit. USDC and PREQ both have 6 decimals: 1 USDC = 1,000,000 smallest units, 1 PREQ = 1,000,000 smallest units. For example, a PREQ `amount` of `140000000000` is 140,000 PREQ. The PREQ amount is `priceUsd ÷ (PREQ rate in USD)`, rounded up to the smallest unit: the same USD price as USDC. (`discountPercent` exists as an optional setting and defaults to 0.)

**A402 (v1).** A402 is deprecated and is not part of any default. `A402_MAINNET` and `config.a402` remain only for existing setups; passing `config.a402` prints the warning "A402 (v1) is deprecated and no longer supported; pay in USDC.". Nothing is paid in A402 unless you configure it explicitly.

## Facilitators (facts as checked on Solana mainnet, 2026-11-19)
| Facilitator | USDC `exact` | A402 (v1, deprecated; Token-2022) `exact` |
|---|---|---|
| PayAI `https://facilitator.payai.network` | verify and settle succeeded | verify and settle succeeded (fee paid by the facilitator's fee payer) |
| Dexter `https://x402.dexter.cash` | listed in `/supported`; at the time of the check, verify returned `transaction_simulation_failed` because its fee payer account held 0.000656 SOL | verify returned `policy:asset_not_allowed` (A402 is not in its asset allowlist) |

PREQ has not been checked on a hosted facilitator yet. On 2026-11-22 a PREQ payment was verified and settled end to end in a local mainnet-fork rehearsal (Surfpool, with the official x402 facilitator code `@x402/svm` exact scheme and the real PREQ mint). `KNOWN_FACILITATORS.payai` lists PREQ because PayAI's `/supported` shows no asset restriction for the Solana `exact` scheme and it accepted a Token-2022 token in the check above. These are observations from one day. Facilitator policies and balances change; `KNOWN_FACILITATORS` only provides defaults that you can override.

**Facilitator fees.** As of 2026-11-22, PayAI's documentation describes a free tier of up to 10,000 settlements per month without an API key, and paid credits with an API key beyond that. Check the facilitator's current terms before production use.

## Install
```bash
npm install @bondprobe/pay-server
```
Node 20+ or Cloudflare Workers (`nodejs_compat`). ESM only.

## Usage
```ts
import { createPaymentGate, rpcChain, KNOWN_FACILITATORS, SOLANA_MAINNET, USDC_MAINNET, PREQ_MAINNET,
  createRateBook, memoryRateStore } from '@bondprobe/pay-server';

const rates = createRateBook({ store: memoryRateStore(), fetcher: rpcChain(RPC_URL).accounts }); // PREQ pool from src/preq.ts
const gate = createPaymentGate({
  network: SOLANA_MAINNET,
  payTo: 'YOUR_RECEIVING_ADDRESS',
  priceUsd: 0.02, // example setting
  usdc: USDC_MAINNET,
  preq: { asset: PREQ_MAINNET, rate: () => rates.today() },
  facilitators: [KNOWN_FACILITATORS.payai, KNOWN_FACILITATORS.dexter],
  chain: rpcChain(RPC_URL),
});

export default {
  fetch: gate.withPayment(async (req) => new Response(JSON.stringify({ hello: 'paid world' }))),
};
// call rates.record() hourly (cron) to collect samples
```
Rate stores: `memoryRateStore()` (default, tests), `fileRateStore(path)` from `@bondprobe/pay-server/rates-file` (Node), or your own `RateStore` (for example a Cloudflare Durable Object; see the [Workers example](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-server/examples/cloudflare-worker)). A Node example is in [`examples/node-server`](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-server/examples/node-server).

## Check your own 402 without a wallet
Quick check from the command line (pay-server 0.9.0 or later). It sends one request to your paid URL without any payment header and prints one line per finding: `fix` (some or all buyers' agents may not pay as listed), `note`, or `ok`. Nothing is signed or paid and no key is read.

```sh
npx -y @bondprobe/pay-server check https://your-endpoint.example.com/paid
npx -y @bondprobe/pay-server check https://your-endpoint.example.com/paid --post '{"q":"example"}'
```

Add `--json` (pay-server 0.10.0 or later) to get the same findings as JSON, for a script or a CI step after each deploy; the exit code is the same.

For example, as a GitHub Actions step after your deploy step (the job fails when there is something to fix):

```yaml
- name: Check the 402 after deploy
  run: npx -y @bondprobe/pay-server@^0.10.0 check https://your-endpoint.example.com/paid --json
```

Add `--discovery` to also read `/openapi.json` and `/.well-known/x402` on the same origin, the two documents discovery tools such as [x402scan](https://github.com/Merit-Systems/x402scan/blob/main/docs/DISCOVERY.md) read before probing the 402: an `x-payment-info` (protocols, USD price) and a `402` response on each paid operation, `version: 1` and full https resource URLs. Two more GET requests, still no payment header; a missing document is a `note`, a malformed one is a `fix`. When the 402's `extensions.bazaar` `info.input` is a GET with query parameters, that GET is sent once too (no payment header); a `note` `bazaar_input_not_402` means the example input catalogs send does not reach your 402.

```sh
npx -y @bondprobe/pay-server check https://your-endpoint.example.com/paid --discovery
```

A route that answers with a $0 option and a `sign-in-with-x` challenge (a free route behind a wallet sign-in) is reported as a `note` (`amount_zero_siwx`), not a `fix` (pay-server 0.11.0 or later). Buyers that only pay, such as pay-mcp, stop there; list a paid route if you want them to reach it.

It checks the `PAYMENT-REQUIRED` header (x402 v2), each option (scheme, CAIP-2 network, USDC on Solana or Base, `amount` in the smallest unit, `payTo` format, Solana `extra.feePayer`, a Solana option whose `extra.transactionVersions` includes 1 (a `note`: settlements can be version-1 transactions, so code that reads them must ask for `maxSupportedTransactionVersion: 1`), Base `extra.name`/`extra.version`, a Base option that asks for Permit2 only), `resource.url` (full https URL on your host), the description length, the header size (a `note` above 8,000 bytes, since Python aiohttp refuses a header line over 8,190 bytes by default; a `fix` when the response headers pass the 16 KB that Node.js fetch accepts), and discovery metadata. Exit code 1 means something to fix.

To see the full buyer view, including the buyer's own rules:
Before you list your endpoint anywhere, look at it the way a buyer's agent will. [`@bondprobe/pay-mcp`](https://www.npmjs.com/package/@bondprobe/pay-mcp) runs without a wallet key: with no `X402_KEYPAIR_PATH` it can only quote, never sign or pay.

1. Add pay-mcp to an MCP client with only these settings (no key file):
   ```json
   {
     "command": "npx",
     "args": ["-y", "@bondprobe/pay-mcp"],
     "env": {
       "X402_ALLOWED_DOMAINS": "your-endpoint.example.com",
       "X402_TRUSTED_PAY_TO": "YOUR_RECEIVING_ADDRESS"
     }
   }
   ```
2. Ask the agent to call `x402_quote` with your paid URL.
3. Read the answer:

| Field | What to check |
|---|---|
| `options[].amount` + `amountDisplay` | The price you set. `amount` is in the smallest unit (1 USDC = 1,000,000). |
| `options[].mint` / `asset` | USDC mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` on mainnet (PREQ only if you offer it). |
| `options[].payTo` | Your receiving address, exactly. |
| `result: "not_required"` + `quoteId` | Your 402 parsed and an option passes the buyer rules above. |
| `result: "refused"` + `reasons` | Why a buyer's agent would stop before signing (see below). |
| `discovery` | Shape of your [discovery metadata](#discovery-metadata-optional): `bazaar`, `descriptionLength`, `inputExample`, `inputMethod` (GET = query parameters, POST = body), `schema`, `iconFormat`, and `notes` such as `description_too_long` or `icon_format_not_accepted`. Needs pay-mcp 0.14.4 or later (0.14.3 for the other fields). It never changes the buyer rules. |

Common `reasons` and what they mean for a seller:
- `domain_not_allowed`: the buyer did not list your host in `X402_ALLOWED_DOMAINS`. Every buyer must add it; say your exact host in your docs.
- `pay_to_not_trusted`: the `payTo` in your 402 is not in the buyer's `X402_TRUSTED_PAY_TO`. Publish your receiving address so buyers can add it.
- `invalid_payment_required_header`: the `PAYMENT-REQUIRED` header is missing or cannot be decoded.
- `wrong_network`, `unsupported_scheme`, `asset_not_allowed`: the option is not Solana mainnet `exact` in an asset the buyer allows (USDC by default).
- `over_per_payment_limit`: your price is above the buyer's per-payment limit (`X402_MAX_USD`, default 0.05 USD in pay-mcp).

Nothing is signed or paid in this check. In a script you can decode the same `PAYMENT-REQUIRED` header with `decodePaymentRequiredHeader` from `@x402/core/http`.

## Signed receipts (optional)
After a settled payment the gate can add an `X-Agent402-Receipt` header: a small JSON record, signed with Ed25519, that binds the request (method, path, body hash), the hash of the response body you delivered, and the payment (network, asset, amount, recipient, transaction). Buyers can keep it as evidence for disputes and settlement reports; `@bondprobe/pay-mcp` checks it automatically.

```ts
import { receiptSignerFromBytes } from '@bondprobe/pay-server';

const signer = await receiptSignerFromBytes(receiptKeyBytes); // 64-byte Solana CLI key file, or a 32-byte seed
const gate = createPaymentGate({ /* ... */ receipts: { signer } });
```
- Use a key made only for receipts (for example `solana-keygen new -o receipt-key.json`), never the key of your receiving wallet. The gate never needs the receiving wallet's key.
- Publish the receipt key's public key (`signer.publicKey`) so buyers can tell that receipts come from you.
- If signing fails, the paid resource is still delivered, without a receipt.
- Receipts are Ed25519. The receipt format has an optional `alg` field (absent means `ed25519`); receipts made today do not include it, and checkers (pay-mcp `verify_receipt`) refuse any other value with `unsupported_alg` rather than guess.
- Optional data origin: if your handler's response sets `X-Agent402-Source` to JSON `{"url":"https://…","fetchedAt":"<ISO time>","sha256":"<hex of the bytes you fetched>","immutable":true|false}`, a valid value is signed into the receipt as `source`, so a buyer can re-fetch a sample and compare. Mark `immutable: true` only for data that cannot change later (a past block, a fixed document). Without the header the receipt is unchanged.


## Bond info in the 402 (optional)
If you run BondProbe Bond v2 deals, the gate can say so in the 402 as `extensions.bond`: the program, your seller wallet, a bond token account buyers can read, the asset, `maxCover` (the most a buyer can recover per call, smallest units) and `autoPayout: ["deadline_missed"]`.

```ts
const gate = createPaymentGate({ /* ... */ bond: { seller, bondAccount, asset: 'USDC', mint: usdcMint, maxCover: '50000' } });
```

- Off when unset: the 402 stays byte for byte the same. A bad setting throws when the gate is created.
- It is a claim, not a promise: buyers should read `bondAccount` on chain (`@bondprobe/pay-mcp` does with `X402_BOND_PREFER=on`). Prices, accepted assets and payment checks do not change.
- Guide: [Bonded jobs on Solana](https://github.com/bondprobe/bondprobe/blob/main/docs/guides/bonded-jobs-8183-style.md). Internal review only, not independently audited.
## Seller registration and locks (optional)
Buyers using `@bondprobe/pay-mcp` can require sellers to have an on-chain lock. To be eligible, lock tokens (PREQ, USDC or wrapped SOL) with [Jupiter Lock](https://lock.jup.ag/) to your own address with **no cancel and no recipient-change permission**, then serve a signed registration at `https://<your host>/.well-known/agent402.json`:

```ts
import { receiptSignerFromBytes, signRegistration } from '@bondprobe/pay-server';

const lockKey = await receiptSignerFromBytes(lockRecipientKeyBytes); // offline; the key that receives the lock
const doc = await signRegistration({ host: 'api.example.com', payTo: ['YOUR_RECEIVING_ADDRESS'], locks: [{ protocol: 'jupiter-lock', account: 'LOCK_ESCROW_ADDRESS' }] }, [lockKey]);
// Serve JSON.stringify(doc) at /.well-known/agent402.json
```
Or from the command line (keys are read on your computer and never sent):
```bash
npx -y @bondprobe/pay-server register --host api.example.com --pay-to <receiving address> \
  --lock jupiter-lock:<lock escrow address> --key <lock recipient key file> --out agent402.json
```
- Sign offline and serve only the resulting document. The gate never needs the lock key or the receiving wallet's key.
- Use a lock received by a regular key. A lock received by a multisig vault cannot sign the registration yet.
- The format is the same for every asset. A lock is a commitment signal only; nothing can be confiscated.

## One paid route with input checks (optional)
`@bondprobe/pay-server/route` wraps the gate for the common case of selling one piece of work per request: check the input, ask for payment, do the work, settle.

```ts
import { paidRouteHandler, RequestRefused, storageLedger } from '@bondprobe/pay-server/route';

const handle = paidRouteHandler({
  path: '/x402/job',
  priceUsd: 0.05,                       // example setting; paid in USDC
  description: 'Counts the words in a text',
  check: (input) => (input.trim() ? null : 'send some text'),   // malformed → 400, no payment asked
  run: async (input) => {
    if (input.length > 10_000) throw new RequestRefused('text too long'); // 422, not settled
    return { words: input.trim().split(/\s+/).length };
  },
}, () => ({ payTo: 'YOUR_RECEIVING_ADDRESS', rpcUrl: RPC_URL, ledger: storageLedger(yourStorage) }));

// in fetch(): const r = await handle(req); if (r) return r;
```
- A request with no input gets the 402 (so clients and directories can read the price); a payment header with no input gets 400 and nothing is verified.
- If `run` throws, the payment is **not settled** (`RequestRefused` → 422, any other error → 502).
- `storageLedger()` keeps the payment ledger in your own key-value storage (for example a Durable Object), so a payment cannot be used twice across instances. This holds only if your storage provides the atomic `claim` (check-and-set in one step, as a Durable Object can); with plain get/put two simultaneous requests can both pass the check. Without it, the gate's in-memory ledger protects one process only.
- USDC only. Optional `fromQuery` accepts GET `?…` input; optional `openapi(origin)` returns a document you can serve at `/openapi.json`.
- Optional `plainPriceMessage: true` adds one plain sentence to the body of the unpaid 402, for clients that cannot pay and only show the error text (for example an MCP tool that relays it): `"Payment required: 0.05 USD per request, paid in USDC on Solana or Base. This endpoint uses x402 (HTTP 402); an x402-capable client or wallet can pay it. Nothing was charged."` Off when unset (the 402 is unchanged). The `PAYMENT-REQUIRED` header, the price and every payment check stay the same.
- The [Workers template](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-server/examples/bond-seller-worker) uses it to sell the same work as a Bond job and per request (`X402_PRICE_USD`).

## Accept USDC on Base (optional)
`paidRouteHandler` can also take USDC on Base (`eip155:8453`), beside Solana or on its own. Off unless you pass `base`; the Solana 402 and its checks do not change.

```ts
const handle = paidRouteHandler(route, () => ({
  payTo: 'YOUR_SOLANA_ADDRESS', rpcUrl: SOLANA_RPC_URL,        // omit both to sell on Base only
  base: {
    payTo: '0xYOUR_BASE_ADDRESS',                             // public address only; no key
    rpcUrl: BASE_RPC_URL,                                     // read-only on-chain recheck
    facilitators: [{ name: 'your-facilitator', url: FACILITATOR_URL }], // one you have checked supports eip155:8453
  },
  ledger: storageLedger(yourStorage),
}));
```
- With both, the 402 lists the Solana option first and the Base option second. A payment goes to the network it chose.
- Base payments use the official `@x402/evm` `exact` scheme with EIP-3009 (`transferWithAuthorization`): the buyer signs, the facilitator pays gas. Permit2 payloads are refused.
- Before verify, the gate checks that the authorization pays your address the exact price and has not expired. Same order as Solana: verify → your handler → settle only on success.
- After settlement it reads USDC `authorizationState(from, nonce)` through your RPC. If a settlement fails or its result is unknown, the chain decides: used → paid; still unused after the authorization expires → not paid.
- There is no default facilitator for Base mainnet. For tests, `network: 'eip155:84532'` (Base Sepolia) defaults to the public x402.org testnet facilitator.
  - Example: on 2026-11-26 the public `https://facilitator.payai.network/supported` listed `exact` on `eip155:8453` with an EIP-3009 rate (its fees and terms are its own). Check `/supported` yourself before you rely on one; a facilitator that lists only Permit2 for Base will not work with this gate.
- Lower level: `createEvmPaymentGate()` from `@bondprobe/pay-server/evm`. Signed receipts are Solana-only for now. Bond is Solana-only.

## Discovery metadata (optional)
`@bondprobe/pay-server/discovery` adds x402 Bazaar metadata to your 402: `extensions.bazaar` (an example input with its JSON Schema, and an example result) and `resource.iconUrl`. Pass it as `discovery` to `createPaymentGate` or to a `paidRouteHandler` route. Unset, the 402 is unchanged.

```ts
import { bazaarDeclaration } from '@bondprobe/pay-server/discovery';

const discovery = {
  bazaar: bazaarDeclaration({
    method: 'POST', bodyType: 'text', example: 'hello world', inputSchema: { type: 'string', minLength: 1 },
    outputExample: { words: 2 }, outputSchema: { type: 'object', properties: { words: { type: 'integer' } }, required: ['words'] },
  }),
  iconUrl: 'https://your.example/icon.png',   // PNG, JPG, WebP or GIF; SVG is not accepted
};
```
- The gate refuses to start when the description is missing or longer than 500 characters, when the icon is not an https PNG/JPG/WebP/GIF, or when the description or examples address the reading agent ("you must…", "always call…") instead of describing the route.
- It only describes the route. Price, receiving address, assets, limits and every payment check stay the same.
- Discovery catalogs such as the x402 Bazaar list a route only after real paid calls settled through a facilitator that supports the extension; nothing here registers you anywhere.

## BondProbe Bond, seller side (optional)
`@bondprobe/pay-server/bond` helps a seller run [BondProbe Bond](https://github.com/bondprobe/bondprobe/tree/main/programs) deals (beta; internal review only, not independently audited): the seller locks a bond, the buyer locks a deposit, and the outcome follows only signatures and the Solana clock. Use it for work that takes time; use the x402 gate for instant pay-per-request.

```ts
import { createBondSeller } from '@bondprobe/pay-server/bond';

const seller = createBondSeller({
  rpcUrl,
  signer,                       // { publicKey, signTransaction(tx) } — your wallet or KMS; the SDK never sees the key
  terms: { price: 20_000_000n, sellerBond: 2_000_000n, buyerDeposit: 5_000_000n, deliverSeconds: 3_600n, lateWindow: 0n, payWindow: 86_400n },
  store,                        // persist jobs (default: in memory)
});

seller.quote();                                   // terms to show the buyer
const p = await seller.prepareOpen(buyerAddress); // `open` with you as fee payer, signed by you → send p.transaction to the buyer
await seller.requireOpen(p.deal);                 // start work only after this passes (deposit locked, terms as prepared)
await seller.markDelivered(p.deal);               // when you hand over the work, before the deadline
await seller.settle(p.deal);                      // once the outcome is fixed (you pay the network fee)
await seller.unmarked();                          // open deals you have not marked yet, earliest deadline first
```

- Terms are checked against the program limits before anything is signed (bond at most 20% of the price, late window up to 7 days, pay window 1 to 30 days).
- If nothing is marked or confirmed by the deadline (delivery time + 1 day + late window), the bond and the deposit go to the buyer. Run `unmarked()` on a timer.
- The program does not judge quality. If the buyer never confirms, each side gets its own money back; quality disputes are resolved between the parties.
- `bondJobService({ seller, doJob })` serves the whole [Bond Job Protocol](https://github.com/bondprobe/bondprobe/blob/main/docs/bond/JOB-PROTOCOL.md) (`GET /quote`, `POST /open`, `POST /deliver`) as a Fetch-style `handle(req)` (Node, Cloudflare Workers): it checks the buyer's signature, starts work only once the deal is open on chain, marks delivery, and returns the same result on repeat calls. **Run its `processOpenJobs()` on a timer**: it does the work and marks delivery for every deal the buyer has opened, without waiting for the buyer to ask (otherwise a buyer who never fetches the result would get your bond at the deadline); it also settles and claims once the outcome is fixed, retries failed jobs without re-running finished ones, and drops prepared deals that were never opened. Long jobs answer `202 working` on `/deliver`.
- Protections in `bondJobService` (all configurable):
  - each run of `doJob` is aborted after `jobTimeoutSeconds` (default 120; `ctx.signal` fires). After `maxAttempts` failures (default 3), or 30 minutes before the mark deadline with no result, it delivers `{ "error": "job_failed" }` and marks, so a bad input ends neutral (each side gets its own money back) instead of costing your bond;
  - `validateInput(input)` refuses inputs before any deal is prepared;
  - a buyer sees the work before deciding to confirm, and a deal never confirmed ends neutral, so the buyer could keep the work without paying. `maxUnconfirmedPerBuyer` (default 2) refuses buyers with that history (403); a buyer can switch wallets, so price jobs with this in mind or allowlist buyers for valuable work;
  - `maxPendingPerBuyer` (default 3) and `maxPending` (default 50) cap deals in progress (each one locks your bond); over the cap `/open` answers 429;
  - `processOpenJobs()` reads all deals in one batch, works on the earliest deadlines first (`concurrency`, default 4), and one failing deal does not stop the others;
  - when several processes share one store (several Worker isolates, several servers), give the store `lock`/`unlock` so a job runs once (the in-memory store and the Workers example have it);
  - if the buyer's token account is frozen or closed, settling falls back to claiming only your share;
  - delivery requests are signed for your origin and expire within 10 minutes; set `publicOrigin` if you run behind a proxy that changes the scheme or host;
  - USDC prices above 100 USDC (this SDK's v1 limit; the program's own caps apply to the locked amount, bond plus deposit, and the operator may change them within fixed bounds), `deliverSeconds` under 60 and `prepareTtlSeconds` under 300 are refused at startup.
- Buyers can use `@bondprobe/pay-mcp` (`bond_job_start`, or `bond_open` for a transaction you deliver another way), which rebuilds your `open` transaction for its own wallet and signs only if it matches.
- Ready-to-deploy Cloudflare Workers seller (Durable Object job store, cron that delivers and marks): [`examples/bond-seller-worker`](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-server/examples/bond-seller-worker).
- Full example with a seller service and a buyer agent: [`packages/bond-client/examples/job`](https://github.com/bondprobe/bondprobe/tree/main/packages/bond-client/examples/job).

## BondProbe Bond v2, seller side (optional)
`@bondprobe/pay-server/bond-v2` is the same seller flow for [Bond v2](https://github.com/bondprobe/bondprobe/tree/main/programs-v2) (program `Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev`, beta, no upgrade authority) and the [Job Protocol v2](https://github.com/bondprobe/bondprobe/blob/main/docs/bond/JOB-PROTOCOL-v2.md):

```ts
import { BOND_V2_DEPLOYED } from '@bondprobe/bond-client/v2';
import { createBondSellerV2, bondJobServiceV2 } from '@bondprobe/pay-server/bond-v2';

const seller = createBondSellerV2({
  rpcUrl, programId: BOND_V2_DEPLOYED!, mint, tokenProgram,
  signer,                       // { publicKey, signTransaction(tx), signMessage(bytes) }: your wallet or KMS
  terms: { price: 20_000_000n, sellerBond: 2_000_000n, buyerDeposit: 5_000_000n, deliverSeconds: 3_600n, grace: 86_400n, reviewWindow: 86_400n },
  store,
});
const service = bondJobServiceV2({ seller, doJob: async (input) => '...' }); // handle(req), processOpenJobs() on a timer
```

- Each deal records a hash of the buyer's exact input. When you deliver, the hash of the exact result is stored on chain with the mark and signed with `signMessage` (the signed bytes start with `0xff`, so they can never be a transaction). The buyer accepts and pays the balance in one step.
- Deals are neutral by default: if the buyer does not accept a delivered job, each side gets its own money back. `sellerShareBps` and `arbiter` are optional dispute options; buyers' tools refuse them unless the buyer allows them.
- Payouts are claimed to the accounts recorded at opening. The same protections as `bondJobService` apply (timeouts, failure notices, caps per buyer, `processOpenJobs()` on a timer).
- The Workers example runs v2 with `PROTOCOL=2`.

## Data
- No telemetry and no analytics.
- It contacts only the facilitators you configure (`/supported`, `/verify`, `/settle`) and the RPC you pass to `rpcChain` (settlement checks, receiving token accounts, pool prices for the PREQ rate).
- Replay protection keeps payment identifiers in the ledger you configure (in memory by default). It stores no other buyer data.
- It writes nothing to the console except the A402 (v1) deprecation warning when you enable A402.

## Optional token assets

Off by default. Nothing here is needed to use pay-server; USDC needs no token.

- **PREQ**: an SPL Token-2022 token published by the BondProbe maintainers. Mint `aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX` (mint and freeze authority off); check it on chain: https://explorer.solana.com/address/aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX
- **A402 (v1) is deprecated.** It is not part of any default.

## License
Apache-2.0. See [LICENSE](https://github.com/bondprobe/bondprobe/blob/main/LICENSE) and [NOTICE](https://github.com/bondprobe/bondprobe/blob/main/NOTICE).

---
Factual information from public on-chain data. Not investment advice.
