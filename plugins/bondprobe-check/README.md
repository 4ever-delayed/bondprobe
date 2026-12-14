# BondProbe Check (Claude Code plugin)

Runs [`@bondprobe/check-mcp`](https://github.com/bondprobe/bondprobe/tree/main/packages/check-mcp) and adds the `token-facts` skill: use the two tools in order and report facts with their evidence addresses, without judging the token.

```bash
claude plugin marketplace add bondprobe/bondprobe
claude plugin install bondprobe-check@bondprobe
```

Step-by-step setup for an agent: [`llms-install.md`](https://github.com/bondprobe/bondprobe/blob/main/packages/check-mcp/llms-install.md).

MCP server the plugin starts (`.mcp.json`): `npx -y @bondprobe/check-mcp` (needs Node.js 20 or newer and npm). License: Apache-2.0 ([LICENSE](https://github.com/bondprobe/bondprobe/blob/main/LICENSE)).

`token_check_summary` works right away (hosted API, no key, 20 calls per IP per day). For the full report set `A402_CHECK_RPC_URL` to your own Solana mainnet RPC in the environment Claude Code starts from.

> Factual information from public on-chain data. Not investment advice.

Not affiliated with agent402.tools.

All three BondProbe plugins: [overview](../README.md).
