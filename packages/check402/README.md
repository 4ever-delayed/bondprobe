# @bondprobe/check402

Reads your paid URL's `402 Payment Required` answer the way an [x402](https://github.com/coinbase/x402) buyer's agent will, and lists what to fix.
One request, no payment header. Nothing is signed or paid, and no key is read.

```sh
npx -y @bondprobe/check402 https://api.example.com/x402/report
npx -y @bondprobe/check402 https://api.example.com/x402/search --post '{"q":"test"}' --json
npx -y @bondprobe/check402 https://api.example.com/x402/report --discovery
```

It is the `check` command of [`@bondprobe/pay-server`](https://www.npmjs.com/package/@bondprobe/pay-server) (same rules, same output, same exit codes),
shipped as a single file with no dependencies, so `npx` starts in seconds instead of installing pay-server's Solana and Base libraries.
`check402 check <url>` also works, so commands copied from pay-server's docs keep working.

Part of the [BondProbe toolkit](https://github.com/bondprobe/bondprobe).
Agent402 is now BondProbe: same maintainers, same Solana program addresses ([migration guide](https://github.com/bondprobe/bondprobe/blob/main/MIGRATING.md)).
BondProbe is an independent open-source project, not affiliated with `agent402.tools`, Havok Holdings LLC, `@agents402` or other similarly named projects.

> Findings describe the 402 answer only. Not investment advice.

## Options
| Option | Meaning |
|---|---|
| `--post '<json>'` | Send a POST with this JSON body (the input buyers will send) instead of a GET. |
| `--json` | Print the findings as JSON (for scripts and CI). |
| `--discovery` | Also read `/openapi.json` and `/.well-known/x402` on the same origin and compare the listed price with the USDC amount the 402 asks for. |

Findings come in three levels: **fix** (a buyer's agent will likely fail to pay or will pay the wrong thing), **note** (works, but worth knowing), **ok**.
Exit code 0 = nothing to fix, 1 = something to fix or the request failed, 2 = usage error.

Since 0.1.1 a note `input_required_missing` appears when the request lacks a query input that the 402's own input schema marks as required, yet the seller still answered 402. In our own paid test calls, sellers that did this took a signed payment and then rejected the call for the missing input (none settled it), so add the input before paying.

## What it does not do
- It **does not judge, score or rate** sellers or tokens. It reports what the 402 answer contains.
- It **does not operate a facilitator.**
- It **does not hold funds** and **does not exchange** currencies.
- It **does not accept or send payments on anyone's behalf.** It never sends a payment header.

Nothing is signed or paid. It checks the 402 answer only; it does not vouch for the seller or the delivery.

## License
Apache-2.0. The bundled file includes `@x402/core` (Apache-2.0) and `zod` (MIT); their licence texts are in `THIRD_PARTY_NOTICES`.
