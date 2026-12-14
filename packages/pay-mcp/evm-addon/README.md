# @bondprobe/pay-mcp-evm

Add-on for [`@bondprobe/pay-mcp`](https://github.com/bondprobe/bondprobe/tree/main/packages/pay-mcp#readme): it brings the Base (EVM) signing libraries (`viem`, `@x402/evm`) that pay-mcp loads only when Base per-request payments are turned on.

pay-mcp pays on Solana by default and does not install these libraries, so its first start stays short. Install this add-on only if you set `X402_ALLOWED_NETWORKS=solana,base` and `X402_EVM_KEY_PATH`. Use the same version as pay-mcp.

```bash
npx -y -p @bondprobe/pay-mcp -p @bondprobe/pay-mcp-evm bondprobe-pay-mcp
```

Without the add-on, pay-mcp starts normally, prints one line naming this package, and refuses every Base option; Solana payments are unaffected.

This package contains no payment logic of its own. The Base rules (USDC `exact` with EIP-3009 only, the fixed USDC domain, at most one hour of validity, a second check after signing, shared limits) are in pay-mcp and are the same with or without it.

Internal review only, not independently audited. License: Apache-2.0.
