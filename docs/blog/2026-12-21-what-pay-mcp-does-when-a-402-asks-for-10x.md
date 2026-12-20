# What pay-mcp does when a 402 asks for 10x the quoted price

*2026-12-21 · BondProbe toolkit*

x402 issue [#3866](https://github.com/x402-foundation/x402/issues/3866) reports a client that saw a price of 0.01 USDC, then got a 402 asking for 0.10 USDC and signed it, because 0.10 USDC was below the $1 cap used in the reported case. We wrote the same case as fixed tests for `@bondprobe/pay-mcp`, our MCP buyer wallet. In these tests, passing `quoteId` or going over the per-payment cap led to a refusal before signing. Without `quoteId` and within the cap, the wallet signed the higher amount. That last case is a real limit, and this note says how to keep it bounded.

## The case

1. `x402_quote` on a URL: the 402 asks for 0.01 USDC (10000 smallest units).
2. `x402_fetch` on the same URL: the new 402 asks for 0.10 USDC (100000).

Background: [x402 #3866](https://github.com/x402-foundation/x402/issues/3866), and the Cloud Security Alliance research note [x402 Payment SDK Flaws: The Missing Advisory Trail](https://labs.cloudsecurityalliance.org/research/csa-research-note-x402-agent-payment-sdk-flaws-20261026-csa/) (2026-10-26), which asks whether a spending cap helps against a server that overcharges within the cap.

## Results

Test file [`pay-mcp-quote-raise.test.ts`](https://github.com/bondprobe/bondprobe/blob/main/packages/pay-mcp/test/pay-mcp-quote-raise.test.ts), with Solana devnet and Base Sepolia requirements and a fake seller. No real funds move in these tests. The results below are from a run on 2026-12-03; the test file on main asserts the same results.

| Setup | Result | Reason code | Signed payment sent |
|---|---|---|---|
| quoteId passed, cap 1.00 USD | refused | `requirements_changed_since_quote: amount` | no |
| quoteId passed, cap 0.05 USD (default) | refused | `no_option_passes_policy`, `over_per_payment_limit: 0.1 USD > 0.05 USD` | no |
| no quoteId, cap 0.05 USD (default) | refused | same as above | no |
| no quoteId, cap 1.00 USD | signed for 0.10 USDC | — | yes, once |

The quote pin compares asset, amount, receiver and network. Any change refuses the payment; it does not ask.

## The limit

Without `quoteId`, pay-mcp does not compare the requested amount with the earlier quote, and it can sign a higher amount if every configured rule passes. Two ways to limit this risk:

- keep the per-payment cap close to what you expect to pay (`X402_MAX_USD`, default 0.05), not a round $1;
- have the agent call `x402_quote` before `x402_fetch` and pass the returned `quoteId` (the tool descriptions say so).

## Payment controls and pay-mcp defaults

| Control | pay-mcp |
|---|---|
| Spend cap per payment | `X402_MAX_USD`, default 0.05 USD; daily count and USD caps too |
| Per-recipient daily cap | `X402_MAX_USD_PER_RECIPIENT_PER_DAY`, off by default. No per-URL cap |
| Receiver allowlist | `X402_TRUSTED_PAY_TO`, empty by default (every payment is refused until it is set) |
| Networks | Solana by default. Without a Base key file (`X402_EVM_KEY_PATH`), every Base payment is refused |
| Signing policy | Set through the MCP server's environment by the user; no tool changes it |

pay-mcp has had internal review only.

## Links

- Tests: [packages/pay-mcp/test/pay-mcp-quote-raise.test.ts](https://github.com/bondprobe/bondprobe/blob/main/packages/pay-mcp/test/pay-mcp-quote-raise.test.ts) (version at commit [380b34e](https://github.com/bondprobe/bondprobe/blob/380b34e/packages/pay-mcp/test/pay-mcp-quote-raise.test.ts))
- Rules pay-mcp checks before signing: [packages/pay-mcp/README.md](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-mcp#rules-checked-before-signing)
