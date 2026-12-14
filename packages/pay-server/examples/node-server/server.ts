// @bondprobe/pay-server example: one Node HTTP server with one paid route, paid in USDC. A402 (v1) is deprecated and not used here.
// Run: PAY_TO=<receiving public address> RPC_URL=<mainnet RPC> npx tsx examples/node-server/server.ts
// The server only gets the receiving wallet's public address (no private key). The receiving wallet must already have a USDC token account.
// PREQ is off unless you set X402_PREQ=on (then the wallet also needs a PREQ token account, and PREQ is offered at the same USD price).
import { createServer } from 'node:http';
import {
  createPaymentGate, createRateBook, KNOWN_FACILITATORS, PREQ_MAINNET, rpcChain, SOLANA_MAINNET, USDC_MAINNET,
} from '@bondprobe/pay-server';
import { fileRateStore } from '@bondprobe/pay-server/rates-file';
import { nodeHandler } from './node-adapter.js';

const PORT = Number(process.env.PORT ?? 8080);
const payTo = process.env.PAY_TO;
const rpcUrl = process.env.RPC_URL;
if (!payTo || !rpcUrl) { console.error('Set PAY_TO and RPC_URL'); process.exit(1); }

const chain = rpcChain(rpcUrl);
const preqOn = process.env.X402_PREQ === 'on';
const rates = preqOn ? createRateBook({ store: fileRateStore('./data/preq-rates.json'), fetcher: chain.accounts }) : null;
// Only with X402_PREQ=on: hourly rate sample (failed samples are not stored; if a day has too few samples, PREQ payments are off the next day)
if (rates) setInterval(() => { rates.record().catch((e) => console.warn('rate sample skipped:', (e as Error).message)); }, 3_600_000);

const gate = createPaymentGate({
  network: SOLANA_MAINNET,
  payTo,
  priceUsd: 0.02, // example setting
  usdc: USDC_MAINNET,
  // Off by default. With X402_PREQ=on: stops here with an error if the PREQ mint is empty
  ...(rates ? { preq: { asset: PREQ_MAINNET, rate: () => rates.today() } } : {}),
  facilitators: [KNOWN_FACILITATORS.payai, KNOWN_FACILITATORS.dexter],
  chain,
  resource: { description: 'Example paid resource', serviceName: 'example' },
});

// Check receiving token accounts at start (assets without one do not appear in the 402)
for (const a of await gate.checkReceivingAccounts().catch(() => [])) {
  console.log(`${a.asset} receiving token account ${a.tokenAccount}: ${a.exists ? 'exists' : 'MISSING — this asset will not be offered'}`);
}

const paid = gate.withPayment(async (_req, payment) => Response.json({ message: 'paid content', paidWith: payment.asset }));

createServer(nodeHandler(async (req) => {
  const { pathname } = new URL(req.url);
  if (pathname === '/paid') return paid(req);
  return Response.json({ paid: '/paid' });
}, `http://localhost:${PORT}`)).listen(PORT, () => console.log(`listening on :${PORT}`));
