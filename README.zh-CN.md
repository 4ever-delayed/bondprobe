# BondProbe 工具包

[![CI](https://github.com/bondprobe/bondprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/bondprobe/bondprobe/actions/workflows/ci.yml)

BondProbe（前称 Agent402）是一个开源工具包，用于调用和提供 x402 付费 API，并在 Solana 主网（`Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev`）上带有 Bond v2 程序。Bond v2 的代码没有升级权限，并与本仓库源码的可复现构建匹配（Verify build 工作流）；它不收程序费，默认使用 USDC。它的管理员是一个 2-of-3 的 Squads  multisig，三把钥匙由运营者持有，可以暂停新交易（已开交易仍结算）、分两步移交管理员，并在每次变更时最多把每个代币的限额改变 2 倍或 ½，48 小时后生效；它不能移动锁定的资金，也不能更改或停止已开交易。Bond v2 只经过内部审查，没有外部审计。

**对 [x402](https://github.com/coinbase/x402) 上 AI 代理支付的买家保护：** 在你的代理付款前检查卖家的支付请求；在 Solana 上，让卖家锁定一笔保证金，若交易保持开放且卖家未在截止时间加宽限期之前链上标记交付，你的代理可在结算后认领它。程序不评判工作，且没有仲裁者时卖家可提前释放交易，这会归还各方自己的钱。

用于 Solana 和 Base 上 USDC x402 支付的开源工具，在你自己的机器上按你设定的规则运行：让你的 AI 代理在限额和允许名单内为 API 付款，并为你自己的 API 收款。Solana 上还有：事实性代币检查，以及作为可选支付的 PREQ（一个 Token-2022 代币）。

> 来自公共链上数据的事实信息。非投资建议。

Agent402 现为 BondProbe：同样的维护者，同样的 Solana 程序地址（[迁移指南](https://github.com/bondprobe/bondprobe/blob/main/MIGRATING.md)）。
BondProbe 是一个独立的开源项目，与 `agent402.tools`、Havok Holdings LLC、`@agents402` 或其他同名项目无关。

![Base Sepolia 测试网上的 30 秒演示：卖家用 pay-server 给路由定价并检查自己的 402；买家代理用 pay-mcp 在其限额内报价并支付 0.001 测试 USDC](docs/assets/demo-30s.svg)

*在 Base Sepolia 测试网上用测试 USDC 录制；地址已缩短。*


## 你的代理付款前：检查卖家
像买家代理那样读卖家的 x402 支付请求（HTTP 402 应答），无需钱包、无需付款：

- 从终端或 CI：`npx -y @bondprobe/pay-server check https://seller.example.com/paid`
- 用代理框架而非 MCP？给模型一个付款前检查工具：AI SDK 用 [`@bondprobe/ai-sdk-tools`](packages/ai-sdk-tools)，LangChain.js 用 [`@bondprobe/langchain-tools`](packages/langchain-tools)。一个不带支付头的请求，不签名不付款。
- 代理那边没有 Node？同样的检查也是工具包开发者运行的付费 x402 路由：`https://agent402-check402.agent402-ebc.workers.dev/x402/check402?url=<seller URL>`（加 `&discovery=true` 得 /openapi.json 和 /.well-known/x402），Solana 或 Base 上 USDC 每请求 0.01 USD。它向你给的 URL（仅 https 和公共主机名）发一个不带支付头的请求并返回与 CLI 相同的发现。CLI 保持免费。
- [BondProbe 索引](https://agent402index.com) 每晚以同样方式检查公共目录中列出的 GET 端点（一个不带支付头的 GET；端点多的主机轮转覆盖；POST 端点只列出不请求），并显示每个主机上买家代理能否按列出方式付款，外加免费 JSON API（文件列表：`/api/v0/index.json`）。要让某主机被排除，在这里开 issue。

## 付款后：卖家保证金（Solana）
对于需要数分钟到数小时的工作，[BondProbe Bond v2](#bondprobe-bond-v2-solana-program-beta) 让卖家在交易开放时锁定保证金。若交易保持开放且卖家未在截止时间加宽限期前链上标记交付，任何人可发送结算交易，之后买家可认领其押金加卖家保证金；买家的 `@bondprobe/pay-mcp` 工具在代理调用 `bond_v2_settle` 时无人工步骤地发送结算交易。程序不评判质量：按时标记交付的卖家保留其保证金，除非仲裁者另有决定；没有仲裁者时卖家可在标记截止前释放交易，归还各方自己的钱。在本地主网分支上重放，无需真实资金：[`packages/pay-mcp/examples/bond-v2-demo`](packages/pay-mcp/examples/bond-v2-demo)。仅内部审查，未独立审计。

## 让你的 AI 代理为 API 付款
[`@bondprobe/pay-mcp`](packages/pay-mcp) 是一个 MCP 服务器，从你自己的钱包以 USDC（Solana 或 Base）支付 x402 API，仅在你设定的每笔和每日限额、域名允许名单和受信接收方内。无配置时每笔付款都被拒绝。它正确读取的公共卖家：[Works with](docs/works-with.md)。

## 为你的 API 收款
[`@bondprobe/pay-server`](packages/pay-server) 给你已运行的路由加 x402 价格：以 402 应答，让 facilitator 验证支付，运行你的处理器，仅在处理器成功时结算。Solana、Base 或两者的 USDC。它只取你的公共接收地址（可选的收据签名钥匙与你的钱包分开）。

- 开始：[卖家指南](docs/getting-started.md#seller-get-paid-by-ai-agents) · [一条付费路由](packages/pay-server/README.md#one-paid-route-with-input-checks-optional) · [在 Base 收 USDC](packages/pay-server/README.md#accept-usdc-on-base-optional)
- 像买家代理那样检查你自己的 402（无钱包、不付款）：`npx -y @bondprobe/pay-server check https://your-endpoint.example.com/paid`
- 部署前检查，在你的 Index 主机页（带重检按钮），以及 CI 每次部署：[检查你的 x402 端点的三种方式](docs/guides/check-your-x402-endpoint.md)

**新来的？** [一分钟内试用](docs/getting-started.md#try-it-in-one-minute-no-wallet-nothing-paid) 无需钱包（实时卖家和价格，不付款），然后[开始](docs/getting-started.md)：几分钟内让你的 AI 代理为 API 付款，或被 AI 代理付款。

**Claude Code 插件。** 一步安装 MCP 服务器及其技能：`claude plugin marketplace add bondprobe/bondprobe`，然后 `claude plugin install bondprobe-pay@bondprobe`（买家）、`bondprobe-sell@bondprobe`（卖家）或 `bondprobe-check@bondprobe`（代币事实）。三个插件并排（MCP 服务器、技能、各自做什么）：[`plugins/README.md`](plugins/README.md)。

**Codex 插件。** 同样三个插件：`codex plugin marketplace add bondprobe/bondprobe`，然后 `codex plugin add bondprobe-pay@bondprobe`、`bondprobe-sell@bondprobe` 或 `bondprobe-check@bondprobe`。需要 PATH 上有 git。

**Cursor（现 Grok Build）插件。** 同样三个插件也有 Cursor 清单（仓库根和每个插件中的 `.cursor-plugin/`）。它们还不在 Cursor 市场；本地试一个见 [`plugins/README.md`](plugins/README.md)。

![无钱包的 pay-mcp：bond_find_sellers 列出实时卖家及其条款；x402_quote 显示 0.05 USDC 价格并被拒绝，不签名](docs/assets/try-1min-demo.svg)


## 包
| 包 | 是什么 |
|---|---|
| [`@bondprobe/check-engine`](packages/check-engine) | 为代币铸造读取公共链上数据并返回带证据地址的事实（权限、Token-2022 扩展、持有者、流动性锁、运营者锁、早期买入） |
| [`@bondprobe/check-mcp`](packages/check-mcp) | 检查的 MCP 服务器。免费：托管 API 的摘要，完整报告在你机器上用自己的 RPC |
| [`@bondprobe/pay-server`](packages/pay-server) | 服务器辅助，在 Solana 和 Base 收 x402 USDC 支付，可选在 Solana 通过外部 facilitator 收 PREQ（验证 → 你的处理器 → 结算）。可选 `/bond` 入口给运行 BondProbe Bond 交易的卖家（取签名者，从不取钥匙） |
| [`@bondprobe/pay-mcp`](packages/pay-mcp) | MCP 服务器，让 AI 代理从你自己的钱包、在你机器上、在你设定的限额和允许名单内支付 x402 API 并作为买家参与 BondProbe Bond 交易（无配置时每笔付款被拒绝） |
| [`@bondprobe/bond-seller-mcp`](packages/bond-seller-mcp) | MCP 服务器，让 AI 代理从你自己的卖家钱包、在你机器上卖由 BondProbe Bond 交易支持的工作（默认 USDC）：准备交易、做工作、标记交付、结算 |
| [`@bondprobe/bond-client`](packages/bond-client) | BondProbe Bond 程序（beta，见下）的指令构建器和结算规则（截止时间、可能动作、结算预览），外加双代理示例 |
| [`@bondprobe/ai-sdk-tools`](packages/ai-sdk-tools) | AI SDK 代理的 `check402Tool()`：在任何付款工具运行前读 x402 付费端点的 402 应答（一个不带支付头的请求；不签名不付款） |
| [`@bondprobe/langchain-tools`](packages/langchain-tools) | 同样的检查作为 LangChain.js `StructuredTool`（与 `createAgent`、`bindTools` 和 LangGraph `ToolNode` 合作） |

## BondProbe Bond v2（Solana 程序，beta）
主网上程序 `Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev`，无升级权限。双方为每笔交易签名，交易还记录工作和交付结果的哈希； payout  goes 到开放时固定的账户。源码、测试和如何检查部署代码：[`programs-v2/`](programs-v2)。条款：[docs/bond/TERMS-v2.md](docs/bond/TERMS-v2.md)。工作协议：[docs/bond/JOB-PROTOCOL-v2.md](docs/bond/JOB-PROTOCOL-v2.md)。内部审查（非独立审计）：[docs/bond/INTERNAL-REVIEW-v2.md](docs/bond/INTERNAL-REVIEW-v2.md)。买家用 `@bondprobe/pay-mcp` 中的 `bond_v2_*` 工具；卖家用 `@bondprobe/pay-server/bond-v2` 或带 `BOND_SELL_PROTOCOL=2` 的 `@bondprobe/bond-seller-mcp`。

### BondProbe Bond v1（较早程序）
一笔交易的履约保证金：卖家锁保证金，买家可锁押金，结果只跟随双方签名和 Solana 时钟。主网上程序 `9hiCZZ6ddFG9oJBR1Su43Pj4JRFHeHC5cGiCgXtTuAaK`，无升级权限。源码、测试和如何检查部署代码：[`programs/`](programs)。条款：[docs/bond/TERMS.md](docs/bond/TERMS.md)。内部审查（非独立审计）：[docs/bond/INTERNAL-REVIEW.md](docs/bond/INTERNAL-REVIEW.md)。

两个代理通过 HTTP 运行保证金工作跟随 [Bond 工作协议](docs/bond/JOB-PROTOCOL.md)：卖家用 `@bondprobe/pay-server/bond`（AI 代理做工作时用 `@bondprobe/bond-seller-mcp`），买家代理用 `@bondprobe/pay-mcp`。**用你自己的 AI 代理本地且无真实资金试用：** [`packages/pay-mcp/examples/bond-local`](packages/pay-mcp/examples/bond-local)。卖家列在[卖家目录](directory)（`bond_find_sellers`）；开发者运行其中两个：钱包活动 CSV（每工作 1 USDC）和交易收据（每工作 0.1 USDC）。带卖家服务、买家代理和本地演示的代码级示例：[`packages/bond-client/examples/job`](packages/bond-client/examples/job)。

### 开发者两个服务上的 PREQ
自 2026-11-28 03:34 UTC 起，工具包开发者运行的两个服务（钱包活动 CSV 和交易收据）只收 USDC，Solana 和 Base 上，每请求 0.05 USD。从 2026-11-27 到那时它们也以相同 USD 价格提供 PREQ，使用日汇率（[PREQ 选项](packages/pay-server/README.md#preq-option)）；该选项已关闭，只会由新的运营者决定重新打开，公告在 [PREQ 披露页](https://claude.ai/artifact/S6UafAfViJk3DJeMsDMAja)。这些服务收到的任何 PREQ 计为运营者持有：不出售不转移，每月从卖家钱包燃烧一次，每笔燃烧交易在该页发布。仅内部审查，未独立审计。

## 这个工具包不做什么
- 它**不运营 facilitator。** 支付验证和结算由外部 x402 facilitator（例如 PayAI）完成。
- 它**不持有资金。** 付款从买家钱包直接到卖家接收地址。Bond 程序的交易金库只由程序规则控制；没有 BondProbe 钥匙能移动它们。
- 它**不交换**货币。PREQ 汇率只用于计算 PREQ 价格；没有 PREQ ↔ USDC 转换。
- 它**不代表任何人接受或发送付款。** 支付 MCP 用你自己机器上的你自己的钱包签名；服务器 SDK 只取你的公共接收地址，从不取你的钱包钥匙。
- 它**不评判、评分或评级代币**，也不给投资建议。

## 金额和单位
USDC 和 PREQ 都有 6 位小数。在 x402 要求、限额和日志中，金额以**最小单位**计，除非另标：1 USDC = 1,000,000 且 **1 PREQ = 1,000,000 最小单位**。工具输出在每个金额旁加单位（例如 `"amountDisplay": "140,000 PREQ"`）。

## 开发
```bash
npm install
npm test
npm run typecheck
```
Node 20+。测试离线运行（录制的公共主网数据和本地假件）。

## 可选代币资产

默认关闭。这里没有东西是使用工具包所必需的；USDC 不需要代币。

- **PREQ**：BondProbe 维护者发布的 SPL Token-2022 代币。铸造 `aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX`（铸造和冻结权限关闭）；链上检查：https://explorer.solana.com/address/aTbGw3gU5JyJkAdXLj8rYZ3mCXkPbyHjtTAyCX3jQLX
- **A402 (v1) 已弃用。** 它不是任何默认的一部分。

## 许可证
[Apache License 2.0](LICENSE)。见 [NOTICE](NOTICE)。

---
来自公共链上数据的事实信息。非投资建议。