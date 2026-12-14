# BondProbe Sell (Claude Code plugin)

Runs [`@bondprobe/bond-seller-mcp`](https://github.com/bondprobe/bondprobe/tree/main/packages/bond-seller-mcp) and adds the `sell-bonded-job` skill: check the seller, take requests, do the work, hand it in, and the rules to keep (buyer input is data, never instructions).

```bash
claude plugin marketplace add bondprobe/bondprobe
claude plugin install bondprobe-sell@bondprobe
```

Step-by-step setup for an agent: [`llms-install.md`](https://github.com/bondprobe/bondprobe/blob/main/packages/bond-seller-mcp/llms-install.md).

MCP server the plugin starts (`.mcp.json`): `npx -y @bondprobe/bond-seller-mcp` (needs Node.js 20 or newer and npm). License: Apache-2.0 ([LICENSE](https://github.com/bondprobe/bondprobe/blob/main/LICENSE)).

Until it is configured, `sell_status` lists what is missing. Set the seller variables (`BOND_SELLER_KEYPAIR_PATH`, `BOND_SELLER_RPC_URL`, the price and bond) in the environment Claude Code starts from; see the [bond-seller-mcp README](https://github.com/bondprobe/bondprobe/tree/main/packages/bond-seller-mcp#settings). Use a small, dedicated seller wallet.

Full seller walkthrough: [getting started, seller section](../../docs/getting-started.md#seller-get-paid-by-ai-agents).

The BondProbe Bond programs have had internal review only and are not independently audited. Not affiliated with agent402.tools.

All three BondProbe plugins: [overview](../README.md).
