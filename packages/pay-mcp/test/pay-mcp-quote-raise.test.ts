// Quote 0.01 USDC, then the paid request answers 402 asking for 0.10 USDC (the x402 #3866 pattern: a client signs whatever
// the second 402 asks while it stays under its cap). Fixed here as tests of today's pay-mcp behavior, Solana and Base:
//  - with quoteId from x402_quote: refused before signing (requirements_changed_since_quote: amount), inside or outside the cap
//  - outside the per-payment cap: refused before signing (over_per_payment_limit), with or without a quote
//  - without quoteId and inside the cap: paid at the new amount (pinning needs quoteId; x402_fetch documents this)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { generatePrivateKey } from 'viem/accounts';
import { createAgent } from '@bondprobe/pay-mcp/agent';
import { evmConfigFromEnv } from '@bondprobe/pay-mcp/evm-config';
import { evmWalletFromKey } from '@bondprobe/pay-mcp/evm-wallet';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';

const HOST = 'api.good.test';
const URL_ = `https://${HOST}/paid`;
const SOL_PAY_TO = Keypair.generate().publicKey.toBase58();
const EVM_PAY_TO = '0x2222222222222222222222222222222222222222';
const SOL_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const QUOTED = '10000'; // 0.01 USDC
const ASKED = '100000'; // 0.10 USDC, ten times the quote

const sol = (amount: string): PaymentRequirements => ({ scheme: 'exact', network: NETWORKS.devnet as never, asset: SOL_USDC, amount, payTo: SOL_PAY_TO, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE' } });
const base = (amount: string): PaymentRequirements => ({ scheme: 'exact', network: 'eip155:84532' as never, asset: SEPOLIA_USDC, amount, payTo: EVM_PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } });

/** chain: which option the seller offers. capUsd: per-payment cap. The first 402 asks QUOTED, every later 402 asks ASKED. */
function setup(chain: 'solana' | 'base', capUsd: string) {
  const env: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: `${SOL_PAY_TO},${EVM_PAY_TO}`, X402_MAX_USD: capUsd, X402_MAX_USD_PER_DAY: '5' };
  const policy = policyFromEnv(env);
  const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-raise-')), 'h.jsonl'), () => policy.mints);
  const evm = chain === 'base' ? evmConfigFromEnv({ X402_NETWORK: 'devnet', X402_ALLOWED_NETWORKS: 'base', X402_EVM_KEY_PATH: '/not/read/here' }) : undefined;
  const evmWallet = evm?.evmNetwork ? evmWalletFromKey(generatePrivateKey(), evm.evmNetwork, policy) : null;
  let solSigned = 0;
  const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return solSigned; }, async sign() { solSigned++; return 'SOLANA-SIG'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('unused'); } };
  let n402 = 0;
  const sent: string[] = [];
  const f = (async (_u: unknown, init?: RequestInit) => {
    const sig = new Headers(init?.headers).get('payment-signature');
    if (sig) { sent.push(sig); return new Response('{"ok":true}', { status: 200 }); }
    const amount = n402++ === 0 ? QUOTED : ASKED;
    const pr = { x402Version: 2, resource: { url: URL_ }, accepts: [chain === 'solana' ? sol(amount) : base(amount)] };
    return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  const agent = createAgent({ policy, wallet, history, fetch: f, confirm: async () => 'accept', evm, evmWallet });
  return { agent, history, sent, signed: () => solSigned + sent.length }; // refusals: nothing signed on Solana, nothing sent on either chain
}

describe('402 asks 10x the quoted amount (x402 #3866 pattern)', () => {
  for (const chain of ['solana', 'base'] as const) {
    it(`${chain}: quoted 0.01, asked 0.10, cap 1.00 USD, quoteId passed → refused before signing (amount changed)`, async () => {
      const t = setup(chain, '1');
      const q = await t.agent.quote({ url: URL_ });
      expect(q.payment?.amount).toBe(QUOTED);
      const r = await t.agent.payAndFetch({ url: URL_, quoteId: q.quoteId });
      expect(r.result).toBe('refused');
      expect(r.reasons).toEqual(['requirements_changed_since_quote: amount']);
      expect(r.payment?.amount).toBe(ASKED);
      expect(t.sent).toHaveLength(0);
      expect(t.signed()).toBe(0);
      expect(t.history.list()[0]).toMatchObject({ result: 'refused', signed: false, amount: ASKED });
    });

    it(`${chain}: quoted 0.01, asked 0.10, cap 0.05 USD → refused before signing (over the per-payment cap), quoteId or not`, async () => {
      for (const withQuote of [true, false]) {
        const t = setup(chain, '0.05');
        const q = await t.agent.quote({ url: URL_ });
        const r = await t.agent.payAndFetch({ url: URL_, ...(withQuote ? { quoteId: q.quoteId } : {}) });
        expect(r.result).toBe('refused');
        expect(r.reasons!.join(' ')).toMatch(/no_option_passes_policy.*over_per_payment_limit: 0\.1 USD > 0\.05 USD/);
        expect(t.signed()).toBe(0);
      }
    });

    it(`${chain}: no quoteId, asked 0.10 inside a 1.00 USD cap → paid at 0.10 (the amount is pinned only with quoteId)`, async () => {
      const t = setup(chain, '1');
      await t.agent.quote({ url: URL_ });
      const r = await t.agent.payAndFetch({ url: URL_ });
      expect(r.result).toBe('paid');
      expect(r.payment?.amount).toBe(ASKED);
      expect(t.sent).toHaveLength(1); // one signed payment sent, once
    });
  }
});
