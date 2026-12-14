# @bondprobe/langchain-tools

A pre-pay check for [LangChain.js](https://js.langchain.com) agents that call x402 paid APIs.

`check402Tool()` gives the agent one tool, `check402`: it sends a single request to the paid endpoint **without a payment header**, reads the HTTP 402 answer the way a buyer's agent will, and returns what it found: payment format, network and asset, price, `payTo` and resource URL. Nothing is signed or paid and no key is read.

Use it before any tool that pays, and do not pay when `fixes > 0` or when `fixes` is `null` (the check itself failed). `fixes: 0` means the 402 answer is well formed; it says nothing about the seller or the quality of what it sells, so keep your own allowlist and price limits.

## Install

```sh
npm install @bondprobe/langchain-tools @langchain/core zod
```

`@langchain/core` (1.x) and `zod` (3.25 or 4) are peer dependencies; add `langchain` too if you use `createAgent` as below.

```ts
import { createAgent } from 'langchain';
import { check402Tool } from '@bondprobe/langchain-tools';

const agent = createAgent({
  model: 'openai:gpt-5-mini',
  tools: [check402Tool()],
});

await agent.invoke({
  messages: [{ role: 'user', content: 'Before paying, check https://api.example.com/x402/report and tell me what it costs.' }],
});
```

It is a regular `StructuredTool`, so it also works with `model.bindTools([...])` and `ToolNode` from LangGraph.

Tested with `@langchain/core` 1.5.2: a tool call invoked the way the agent runtime does returns a `ToolMessage`, against a live x402 endpoint (no fixes) and a local endpoint with a broken 402 (one fix), with nothing signed or paid.

## Result

The model reads the result as JSON text. The same object is the `ToolMessage` `artifact` (`responseFormat: 'content_and_artifact'`), so your code can read it without parsing.

```json
{
  "url": "https://api.example.com/x402/report",
  "method": "GET",
  "fixes": 0,
  "findings": [{ "level": "ok", "code": "...", "message": "..." }],
  "usdcAmounts": ["2000"],
  "signedOrPaid": false
}
```

- `fixes`: number of findings a buyer will fail on; `null` when the request itself failed (`error` says why).
- `findings`: `fix` first, then `note`, then `ok`.
- `usdcAmounts`: USDC base units the 402 asks for, one per USDC payment option.

## Options

| Option | Default | |
|---|---|---|
| `allowHosts` | any public https host | Only check URLs on these host names |
| `timeoutMs` | 15000 | Per-request timeout |
| `allowLocal` | false | Also check `localhost` / `127.0.0.1` (for testing your own server) |
| `fetch` | global `fetch` | Custom fetch |

Refused before any request: non-https URLs, IP addresses, private names (`localhost`, `.internal`, `.local`, ...), non-default ports, URLs with a user name or password. Redirects are not followed.

`runCheck402({ url, method?, body? }, options)` runs the same check without LangChain. The check is shared with [`@bondprobe/ai-sdk-tools`](../ai-sdk-tools).

## What this does not do

It does not pay, sign, hold funds, or rate sellers. Findings are facts about one 402 answer at one moment.

Internal review only, not independently audited. Apache-2.0.
