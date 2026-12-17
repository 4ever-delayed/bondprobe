# BondProbe toolkit

[![CI](https://github.com/bondprobe/bondprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/bondprobe/bondprobe/actions/workflows/ci.yml)

BondProbe (formerly Agent402) is an open-source toolkit for calling and serving x402 paid APIs, with the Bond v2 program on Solana mainnet (`Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev`). Bond v2's code has no upgrade authority and matches a reproducible build of the source in this repository (Verify build workflow); it charges no program fee and uses USDC by default. Its admin, a 2-of-3 Squads multisig whose three keys the operator holds, can pause new deals (open deals still settle), hand over admin in two steps, and change each token's limits by at most 2x or ½ per change, effective 48 hours later; it cannot move locked funds or change or stop open deals. Bond v2 has had internal review only and no external audit.

**Buyer protection for AI agent payments over [x402](https://github.com/coinbase/x402):** check a seller's payment request before your agent pays, and on Solana, let the seller lock a bond that your agent can claim after settlement if the deal remains open and the seller does not mark delivery on chain by the deadline plus a grace period. The program does not judge the work, and without an arbiter the seller may release the deal before then, which returns each side's own money.

Open-source tools for x402 payments in USDC on Solana and Base, run on your own machine under rules you set: let your AI agent pay for APIs within limits and allowlists, and take payments for your API. Also on Solana: factual token checks, and PREQ (a Token-2022 token) as an optional payment.

> Factual information from public on-chain data. Not investment advice.

Agent402 is now BondProbe: same maintainers, same Solana program addresses ([migration guide](https://github.com/bondprobe/bondprobe/blob/main/MIGRATING.md)).
BondProbe is an independent open-source project, not affiliated with `agent402.tools`, Havok Holdings LLC, `@agents402` or other similarly named projects.

![30-second demo on Base Sepolia testnet: a seller prices a route with pay-server and checks its own 402; a buyer agent with pay-mcp quotes it within its limits and pays 0.001 test USDC](docs/assets/demo-30s.svg)

*Recorded on Base Sepolia testnet with test USDC; addresses shortened.*


## Before your agent pays: check the seller
Read a seller's x402 payment request (the HTTP 402 answer) the way a buyer's agent does, without a wallet and without paying:

- From a terminal or CI: `npx -y @bondprobe/pay-server check https://seller.example.com/paid`
- Using an agent framework instead of MCP? Give the model a check-before-paying tool: [`@bondprobe/ai-sdk-tools`](packages/ai-sdk-tools) for the AI SDK and [`@bondprobe/langchain-tools`](packages/langchain-tools) for LangChain.js. One request without a payment header, nothing signed or paid.
- No Node on the agent's side? The same check is also a paid x402 route run by the toolkit developer: `https://agent402-check402.agent402-ebc.workers.dev/x402/check402?url=<seller URL>` (add `&discovery=true` for /openapi.json and /.well-known/x402), 0.01 USD per request in USDC on Solana or Base. It sends one request without a payment header to the URL you give (https and public host names only) and returns the same findings as the CLI. The CLI stays free.
- The [BondProbe Index](https://agent402index.com) checks GET endpoints listed in public catalogs the same way every night (one GET without a payment header; hosts with many endpoints are covered in rotation; POST endpoints are listed, not requested) and shows per host whether buyers' agents can pay as listed, plus a free JSON API (file list: `/api/v0/index.json`). To have a host left out, open an issue here.

## After it pays: seller bonds (Solana)
For a job that takes minutes to hours, [BondProbe Bond v2](#bondprobe-bond-v2-solana-program-beta) lets the seller lock a bond when the deal opens. If the deal remains open and the seller does not mark delivery on chain by the deadline plus a grace period, anyone can send the settle transaction, after which the buyer can claim its deposit plus the seller's bond; the buyer's `@bondprobe/pay-mcp` tools send the settle transaction without a human step when the agent calls `bond_v2_settle`. The program does not judge quality: a seller that marks delivery in time keeps its bond unless an arbiter decides otherwise, and without an arbiter the seller may release the deal before the mark deadline, which returns each side's own money. Replay it on a local mainnet fork, without real funds: [`packages/pay-mcp/examples/bond-v2-demo`](packages/pay-mcp/examples/bond-v2-demo). Internal review only, not independently audited.

## Let your AI agent pay for APIs
[`@bondprobe/pay-mcp`](packages/pay-mcp) is an MCP server that pays x402 APIs from your own wallet, in USDC on Solana or Base, only within the per-payment and daily limits, domain allowlist and trusted recipients you set. With no configuration, every payment is refused. Public sellers it reads correctly: [Works with](docs/works-with.md).

## Get paid for your API
[`@bondprobe/pay-server`](packages/pay-server) puts an x402 price on a route you already run: it answers with a 402, has a facilitator verify the payment, runs your handler, and settles only if your handler succeeds. USDC on Solana, Base, or both. It takes only your public receiving address (an optional receipt-signing key is separate from your wallet).

- Start: [Seller guide](docs/getting-started.md#seller-get-paid-by-ai-agents) · [one paid route](packages/pay-server/README.md#one-paid-route-with-input-checks-optional) · [accept USDC on Base](packages/pay-server/README.md#accept-usdc-on-base-optional)
- Check your own 402 the way a buyer's agent reads it (no wallet, nothing paid): `npx -y @bondprobe/pay-server check https://your-endpoint.example.com/paid`
- Check before you deploy, on your Index host page (with a recheck button), and on every deploy in CI: [three ways to check your x402 endpoint](docs/guides/check-your-x402-endpoint.md)

**New here?** [Try it in one minute](docs/getting-started.md#try-it-in-one-minute-no-wallet-nothing-paid) with no wallet (live sellers and prices, nothing paid), then [Getting started](docs/getting-started.md): let your AI agent pay for an API, or get paid by AI agents, in a few minutes.

**Claude Code plugins.** Install the MCP server and its skill in one step: `claude plugin marketplace add bondprobe/bondprobe`, then `claude plugin install bondprobe-pay@bondprobe` (buyer), `bondprobe-sell@bondprobe` (seller) or `bondprobe-check@bondprobe` (token facts). The three plugins side by side (MCP server, skill, what each does): [`plugins/README.md`](plugins/README.md).

**Codex plugins.** The same three plugins: `codex plugin marketplace add bondprobe/bondprobe`, then `codex plugin add bondprobe-pay@bondprobe`, `bondprobe-sell@bondprobe` or `bondprobe-check@bondprobe`. Needs git on PATH.

**Cursor (now Grok Build) plugins.** The same three plugins also have Cursor manifests (`.cursor-plugin/` at the repository root and in each plugin). They are not in the Cursor Marketplace yet; to try one locally, see [`plugins/README.md`](plugins/README.md).

![pay-mcp with no wallet: bond_find_sellers lists live sellers and their terms; x402_quote shows a 0.05 USDC price and is refused, nothing signed](docs/assets/try-1min-demo.svg)


## Packages
| Package | What it is |
|---|---|
| [`@bondprobe/check-engine`](packages/check-engine) | Reads public on-chain data for a token mint and returns facts with evidence addresses (authorities, Token-2022 extensions, holders, liquidity locks, operator locks, early buys) |
| [`@bondprobe/check-mcp`](packages/check-mcp) | MCP server for the checks. Free: summary from the hosted API, full report on your machine with your own RPC |
| [`@bondprobe/pay-server`](packages/pay-server) | Server helpers to accept x402 payments in USDC on Solana and Base and, optionally on Solana, PREQ through external facilitators (verify → your handler → settle). Optional `/bond` entry for sellers running BondProbe Bond deals (takes a signer, never a key) |
| [`@bondprobe/pay-mcp`](packages/pay-mcp) | MCP server that lets an AI agent pay x402 APIs and take part in BondProbe Bond deals as a buyer, from your own wallet, on your machine, within limits and allowlists you set (with no configuration, every payment is refused) |
| [`@bondprobe/bond-seller-mcp`](packages/bond-seller-mcp) | MCP server that lets an AI agent sell jobs backed by BondProbe Bond deals (USDC by default), from your own seller wallet, on your machine: prepare deals, do the work, mark delivery, settle |
| [`@bondprobe/bond-client`](packages/bond-client) | Instruction builders and the settlement rules (deadlines, possible actions, settlement preview) for the BondProbe Bond program (beta, below), plus a two-agent example |
| [`@bondprobe/ai-sdk-tools`](packages/ai-sdk-tools) | `check402Tool()` for AI SDK agents: reads an x402 paid endpoint's 402 answer before any paying tool runs (one request without a payment header; nothing signed or paid) |
| [`@bondprobe/langchain-tools`](packages/langchain-tools) | The same check as a LangChain.js `StructuredTool` (works with `createAgent`, `bindTools` and LangGraph `ToolNode`) |

## BondProbe Bond v2 (Solana program, beta)
Program `Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev` on mainnet, with no upgrade authority. Both parties sign each deal, which also records a hash of the job and of the delivered result; payouts go to accounts fixed at opening. Source, tests and how to check the deployed code: [`programs-v2/`](programs-v2). Terms: [docs/bond/TERMS-v2.md](docs/bond/TERMS-v2.md). Job protocol: [docs/bond/JOB-PROTOCOL-v2.md](docs/bond/JOB-PROTOCOL-v2.md). Internal review (not an independent audit): [docs/bond/INTERNAL-REVIEW-v2.md](docs/bond/INTERNAL-REVIEW-v2.md). Buyers use the `bond_v2_*` tools in `@bondprobe/pay-mcp`; sellers use `@bondprobe/pay-server/bond-v2` or `@bondprobe/bond-seller-mcp` with `BOND_SELL_PROTOCOL=2`.

### BondProbe Bond v1 (earlier program)
A performance bond for one deal: the seller locks a bond, the buyer may lock a deposit, and the outcome follows only the parties' signatures and the Solana clock. Program `9hiCZZ6ddFG9oJBR1Su43Pj4JRFHeHC5cGiCgXtTuAaK` on mainnet, with no upgrade authority. Source, tests and how to check the deployed code: [`programs/`](programs). Terms: [docs/bond/TERMS.md](docs/bond/TERMS.md). Internal review (not an independent audit): [docs/bond/INTERNAL-REVIEW.md](docs/bond/INTERNAL-REVIEW.md).

Two agents running a bonded job over HTTP follow the [Bond Job Protocol](docs/bond/JOB-PROTOCOL.md): sellers use `@bondprobe/pay-server/bond` (or `@bondprobe/bond-seller-mcp` when an AI agent does the work), buying agents use `@bondprobe/pay-mcp`. **Try it with your own AI agent, locally and without real funds:** [`packages/pay-mcp/examples/bond-local`](packages/pay-mcp/examples/bond-local). Sellers are listed in the [seller directory](directory) (`bond_find_sellers`); the developer runs two of them: [wallet activity CSV](docs/services/wallet-csv.md) (1 USDC per job) and transaction receipts (0.1 USDC per job). Code-level example with a seller service, a buyer agent and a local demo: [`packages/bond-client/examples/job`](packages/bond-client/examples/job).

### PREQ on the developer's two services
Since 2026-11-28 03:34 UTC the two services the toolkit developer runs (wallet activity CSV and transaction receipts) take USDC only, on Solana and Base, at 0.05 USD per request. From 2026-11-27 until then they also offered PREQ at the same USD price, using the daily rate ([PREQ option](packages/pay-server/README.md#preq-option)); that option is off and would only be turned on again by a new operator decision, announced on the [PREQ disclosure page](https://claude.ai/artifact/S6UafAfViJk3DJeMsDMAja). Any PREQ these services receive counts as operator holdings: it is not sold or transferred, it is burned once a month from the seller wallet, and each burn transaction is published on that page. Internal review only, not independently audited.

## What this toolkit does not do
- It **does not operate a facilitator.** Payment verification and settlement are done by external x402 facilitators (for example PayAI).
- It **does not hold funds.** Payments go from the buyer's wallet directly to the seller's receiving address. The Bond program's deal vaults are controlled only by the program's rules; no BondProbe key can move them.
- It **does not exchange** currencies. The PREQ rate is used only to compute a PREQ price; there is no PREQ ↔ USDC conversion.
- It **does not accept or send payments on anyone's behalf.** The payment MCP signs with your own wallet on your machine; the server SDK takes only your public receiving address, never your wallet key.
- It **does not judge, score or rate tokens** and gives no investment advice.

## Amounts and units
USDC and PREQ both have 6 decimals. In x402 requirements, limits and logs, amounts are in the **smallest unit** unless marked otherwise: 1 USDC = 1,000,000 and **1 PREQ = 1,000,000 smallest units**. Tool outputs add the unit next to each amount (for example `"amountDisplay": "140,000 PREQ"`).

## Development
```bash
npm install
npm test
npm run typecheck
```
Node 20+. Tests run offline (recorded public mainnet data and local fakes).

## Optional token assets

Off by default. Nothing here is needed to use the toolkit; USDC needs no token.

- **PREQ**: an SPL Token-2022 token published by the BondProbe maintainers. Mint `aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX` (mint and freeze authority off); check it on chain: https://explorer.solana.com/address/aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX
- **A402 (v1) is deprecated.** It is not part of any default.

## License
[Apache License 2.0](LICENSE). See [NOTICE](NOTICE).

---
Factual information from public on-chain data. Not investment advice.
