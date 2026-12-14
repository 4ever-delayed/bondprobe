# Agent402 is now BondProbe

We renamed Agent402 to BondProbe to avoid confusion with unrelated projects that use similar names. Nothing else changed: the same maintainers publish it, and the Solana program addresses are the same.

- **No wallet migration, token swap or transfer of funds.** You do not need a new wallet. Nobody from this project will ask for your recovery phrase or private key.
- **Existing installs keep working.** The old `@agent402-dev/*` packages stay on npm (marked deprecated, never unpublished). They do not switch to the new names by themselves.
- **Open Bond deals are not affected.** Bond v1 and v2 are the same on-chain programs, which cannot be upgraded. Deals opened under the old name settle, claim and cancel as before.

## What to change

| Where | Old | New |
|---|---|---|
| npm packages | `@agent402-dev/<name>` | `@bondprobe/<name>` (same package names, same versions) |
| Command-line tools | `agent402-pay-mcp`, `agent402-check-mcp`, `agent402-bond-seller-mcp`, `agent402-pay-server` | `bondprobe-pay-mcp`, `bondprobe-check-mcp`, `bondprobe-bond-seller-mcp`, `bondprobe-pay-server` (`check402` is unchanged) |
| MCP Registry | `io.github.agent402-dev/a402-pay-mcp`, `…/a402-check-mcp`, `…/bond-seller-mcp` | `io.github.bondprobe/pay-mcp`, `…/check-mcp`, `…/bond-seller-mcp` |
| Plugin marketplace (Claude Code, Codex) | `agent402-dev/agent402-toolkit`, plugins `agent402-pay@agent402`, `agent402-sell@agent402`, `agent402-check@agent402` | `bondprobe/bondprobe`, plugins `bondprobe-pay@bondprobe`, `bondprobe-sell@bondprobe`, `bondprobe-check@bondprobe` |
| Repository | `github.com/agent402-dev/agent402-toolkit` | `github.com/bondprobe/bondprobe` (the old address redirects) |

**npm and MCP clients.** Replace `@agent402-dev/` with `@bondprobe/` in your dependencies, imports and `npx` commands, then update your lockfile. In MCP client settings (Claude Desktop, Cursor and others), change the package name in `args`.

**Plugins.** Turn off the old plugin before you turn on the new one, so the same payment tools are not loaded twice. Then check your spending limits and allow lists, and run one call that does not pay. The MCP server inside each plugin is now named `bondprobe-pay`, `bondprobe-sell` or `bondprobe-check`, so tool permission rules that name the old server need the new name.

**Git.** `git remote set-url origin https://github.com/bondprobe/bondprobe.git`

## What stays the same on purpose

These names stay as they are so that existing setups, signatures and receipts keep working:

- Settings: environment variables `A402_*` and `X402_*`, files under `~/.agent402/`, and `/.well-known/agent402.json`. Keeping one set of names means your spending limits and allow lists are read from one place only.
- Wire formats: the Bond job signing prefix `agent402-bond-job/1` and `agent402-bond-job/2`, and the receipt header `X-Agent402-Receipt`.
- Program source: the crates are still named `agent402-bond`, `agent402-bond-v2` and so on, so the verified build of the on-chain programs is unchanged. The x402 `extensions.bond` shared test vectors also keep the reason text "bond program is not the Agent402 Bond v2 program".
- Hosted services keep their current addresses for now. Any move will be announced here first, with the old address kept working.

## PREQ

Official examples now accept USDC only. PREQ is accepted only if you turn it on yourself (`X402_PREQ=on` in the examples, or the existing pay-mcp and bond-seller-mcp settings). Holding PREQ gives no rights to revenue, fees or anything else from this project.
