# BondProbe plugins

Three plugins in the `bondprobe` marketplace. Each one runs one MCP server from this repository and adds one skill.

| Plugin | MCP server | Skill | Description |
|---|---|---|---|
| [`bondprobe-pay`](bondprobe-pay/README.md) | `bondprobe-pay` ([`@bondprobe/pay-mcp`](../packages/pay-mcp/README.md)) | `buy-bonded-job` | Let your agent pay x402 APIs in USDC on Solana (Base optional, off by default) and buy BondProbe Bond jobs from your own wallet, within allowlists and limits you set. With no configuration every payment is refused. Includes the buy-bonded-job skill. |
| [`bondprobe-sell`](bondprobe-sell/README.md) | `bond-seller` ([`@bondprobe/bond-seller-mcp`](../packages/bond-seller-mcp/README.md)) | `sell-bonded-job` | Let your agent sell one kind of job as a BondProbe Bond seller on Solana (seller bond, buyer deposit, result hash on chain) from your own seller wallet. Includes the sell-bonded-job skill. |
| [`bondprobe-check`](bondprobe-check/README.md) | `a402-check` ([`@bondprobe/check-mcp`](../packages/check-mcp/README.md)) | `token-facts` | Free facts with evidence addresses about a Solana token mint: authorities, Token-2022 extensions, holders, liquidity locks. No ratings, not investment advice. Includes the token-facts skill. |

## Install

- Claude Code: `claude plugin marketplace add bondprobe/bondprobe`, then `claude plugin install bondprobe-pay@bondprobe` (or `bondprobe-sell@bondprobe`, `bondprobe-check@bondprobe`).
- Codex: `codex plugin marketplace add bondprobe/bondprobe`, then `codex plugin add bondprobe-pay@bondprobe` (or `bondprobe-sell@bondprobe`, `bondprobe-check@bondprobe`). Needs git on PATH.
- Cursor (now Grok Build): the repository root has `.cursor-plugin/marketplace.json` and each plugin has `.cursor-plugin/plugin.json` and `mcp.json`. To try one locally, copy its folder to `~/.cursor/plugins/local/<name>` (for example `~/.cursor/plugins/local/bondprobe-pay`) and run Reload Window. Teams can add the repository from the Cursor dashboard with Import from Repo.

Other MCP clients can run the same servers directly; see each package README or the [getting started guide](../docs/getting-started.md).

Requirements: each plugin starts its server with `npx -y <package>` (the `.mcp.json` in its folder), so Node.js 20 or newer and npm must be on PATH. License: Apache-2.0 ([LICENSE](../LICENSE), [NOTICE](../NOTICE)).

The BondProbe Bond programs have had internal review only and are not independently audited. Not affiliated with agent402.tools.
