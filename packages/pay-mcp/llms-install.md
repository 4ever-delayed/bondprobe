# Installing @bondprobe/pay-mcp (for AI agents such as Cline)

pay-mcp is a local MCP server (stdio) that lets an agent pay x402 APIs in USDC on Solana (Base optional, off by default) and buy BondProbe Bond jobs, from a wallet on the user's own machine, within limits the user sets. With no configuration it refuses every payment, so it can be installed first and configured after.

## Requirements

- Node.js 20 or newer (`node --version`).
- No API key is needed. A wallet key file is only needed for paying.

## 1. Add the server (read-only until configured)

Add this to the MCP settings (for Cline: `cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "bondprobe-pay": {
      "command": "npx",
      "args": ["-y", "@bondprobe/pay-mcp"]
    }
  }
}
```

From 0.17.0 the first start downloads one package of about 4 MB (the optional Base add-on adds about 65 MB). If the client reports a timeout, run `npx -y @bondprobe/pay-mcp help` once in a terminal (it only downloads the package and prints help), then restart the server.

Check it works: call `wallet_status`. It shows the limits and allowlists, and no wallet until one is configured. `x402_quote` already works (it never pays).

## 2. Create a payment wallet (only if the user wants to pay)

Ask the user before doing this. Run:

```bash
npx -y @bondprobe/pay-mcp init
```

It creates `~/.agent402/pay-wallet.json` (never overwriting an existing file) and prints the address and how to fund it with a small amount of USDC. The key stays on the machine. Do not print or copy the key file contents. Payments need no SOL.

## 3. Set the limits the user chooses

Add an `env` block. Every value below must come from the user; do not invent recipients or raise limits on your own.

```json
"env": {
  "X402_KEYPAIR_PATH": "<path printed by init>",
  "X402_ALLOWED_DOMAINS": "<api host the user trusts>",
  "X402_TRUSTED_PAY_TO": "<recipient address the user trusts>",
  "X402_MAX_USD": "0.05",
  "X402_MAX_USD_PER_DAY": "1"
}
```

- Empty `X402_ALLOWED_DOMAINS` or `X402_TRUSTED_PAY_TO` means every payment is refused.
- For BondProbe Bond jobs also set `X402_BOND_SELLERS` (seller addresses) and `X402_BOND_MAX_USD`. Deals ask a human before signing by default. The Bond programs had internal review only, not independently audited.
- Optional: Base (EVM) per-request payments in USDC are off by default. Only if the user asks: `X402_ALLOWED_NETWORKS=solana,base`, `X402_EVM_KEY_PATH` (a key file the user made, one `0x` line), and the `0x` recipient in `X402_TRUSTED_PAY_TO`. Base also needs the add-on package: start with `npx -y -p @bondprobe/pay-mcp -p @bondprobe/pay-mcp-evm bondprobe-pay-mcp` (same version for both). Limits are shared across networks; BondProbe Bond stays on Solana.
- Optional, experimental: `X402_MCP_TASKS=on` adds the read-only `bond_v2_wait_result`, which waits for a Bond v2 delivery as an MCP task (default 30 minutes). Off by default. Clients without MCP Tasks get a normal call that answers within 50 seconds by default; call it again if the result is not final.

## 4. Verify

- `wallet_status` shows the address, balances and the limits.
- `x402_quote` on a paid URL shows the price and whether the rules pass, without paying.
- `bond_find_sellers` lists sellers from the open directory and says which settings would refuse each one.
- Sellers: to see your own price the way a buyer's agent reads it, call `x402_quote` with `POST https://<your-worker>/x402/job` and no body. It needs no wallet and never pays. The `discovery` field shows whether your 402 carries discovery metadata and what catalogs would reject (`notes`), and `inputMethod` says whether your input example is declared as GET (query parameters) or POST (body). See [Check your own 402 without a wallet](https://github.com/bondprobe/bondprobe/blob/main/packages/pay-server/README.md#check-your-own-402-without-a-wallet).

## Troubleshooting

- `refused` with reasons: a rule did not pass (domain, recipient, asset or limit). Nothing was signed.
- `no_wallet`: `X402_KEYPAIR_PATH` is not set or the file cannot be read.
- `evm_key_missing` or `wrong_network: eip155:…`: Base is not allowed or `X402_EVM_KEY_PATH` is not set; Solana payments are unaffected.
- `evm_addon_missing` at start: Base is turned on but `@bondprobe/pay-mcp-evm` is not installed; add it as above. Base options are refused until then; Solana payments are unaffected.
- Public Solana RPCs can rate-limit; the user can set `X402_RPC_URL`.

More: https://github.com/bondprobe/bondprobe/blob/main/docs/getting-started.md
