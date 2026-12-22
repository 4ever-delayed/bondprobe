// Payment journal that could not be opened (X402_PAYMENT_JOURNAL=on): Solana payments are refused with the journal's reason
// (not no_wallet), nothing is signed or sent, Base payments are unaffected, and wallet_status shows the journal state.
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
import { JOURNAL_REASONS, journalReason } from '../src/s8-runtime.js';
import { journalStatus } from '../src/tools.js';

const TRUSTED_SOL = Keypair.generate().publicKey.toBase58();
const EVM_PAY_TO = '0x2222222222222222222222222222222222222222';
const SOL_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const HOST = 'api.good.test';
const BASE_ENV: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: `${TRUSTED_SOL},${EVM_PAY_TO}` };
const ON = { X402_NETWORK: 'devnet', X402_ALLOWED_NETWORKS: 'solana,base', X402_EVM_KEY_PATH: '/not/read/here' };

const sol = (): PaymentRequirements => ({ scheme: 'exact', network: NETWORKS.devnet as never, asset: SOL_USDC, amount: '20000', payTo: TRUSTED_SOL, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE' } });
const base = (): PaymentRequirements => ({ scheme: 'exact', network: 'eip155:84532' as never, asset: SEPOLIA_USDC, amount: '20000', payTo: EVM_PAY_TO, maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } });

function setup(accepts: PaymentRequirements[], pj: { on: true; unavailable?: string } | undefined) {
  const policy = policyFromEnv(BASE_ENV);
  const dir = mkdtempSync(join(tmpdir(), 'paymcp-s8u-'));
  const history = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  const evm = evmConfigFromEnv(ON);
  const evmWallet = evmWalletFromKey(generatePrivateKey(), evm.evmNetwork!, policy);
  const pr = { x402Version: 2, resource: { url: `https://${HOST}/paid`, description: 'x' }, accepts };
  const sent: string[] = [];
  const f = (async (_u: unknown, init?: RequestInit) => {
    const sig = new Headers(init?.headers).get('payment-signature');
    if (sig) { sent.push(sig); return new Response('{"ok":true}', { status: 200 }); }
    return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  // The Solana wallet is withheld (null) exactly as the server does when the journal cannot be opened
  const agent = createAgent({ policy, wallet: null, history, fetch: f, confirm: async () => 'accept', evm, evmWallet, ...(pj ? { paymentJournal: pj } : {}) });
  return { agent, sent };
}

describe('S8 follow-up: payment journal unavailable', () => {
  it('Solana payment: refused with s8:journal_unavailable:<reason>, nothing signed or sent', async () => {
    for (const reason of JOURNAL_REASONS) {
      const { agent, sent } = setup([sol()], { on: true, unavailable: reason });
      const r = await agent.payAndFetch({ url: `https://${HOST}/paid` });
      expect(r.result).toBe('refused');
      expect(r.reasons).toEqual([`s8:journal_unavailable:${reason}`]);
      expect(r.s8?.blockedReason).toBe(`journal_unavailable:${reason}`);
      expect(sent).toEqual([]);
    }
  });

  it('a multi-network offer where Solana is chosen is refused too: no fallback to Base because of the journal', async () => {
    const { agent, sent } = setup([sol(), base()], { on: true, unavailable: 'lock_stale' });
    const r = await agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r.result).toBe('refused');
    expect(r.reasons).toEqual(['s8:journal_unavailable:lock_stale']);
    expect(sent).toEqual([]);
  });

  it('Base payments are unaffected while the Solana journal is unavailable', async () => {
    const { agent, sent } = setup([base()], { on: true, unavailable: 'lock_stale' });
    const r = await agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r.result).toBe('paid');
    expect(sent.length).toBe(1);
  });

  it('without the journal flag a missing Solana wallet is still no_wallet', async () => {
    for (const pj of [undefined, { on: true as const }]) {
      const { agent, sent } = setup([sol()], pj);
      const r = await agent.payAndFetch({ url: `https://${HOST}/paid` });
      expect(r.reasons).toEqual(['no_wallet: set X402_KEYPAIR_PATH']);
      expect(sent).toEqual([]);
    }
  });

  it('journal reasons come from a fixed list; anything else becomes journal_open_failed', () => {
    for (const k of JOURNAL_REASONS) expect(journalReason(k)).toBe(k);
    for (const x of ['EACCES', 'ENOSPC', 'Lock_Stale', 'lock_stale ', '/home/user/.agent402', '', undefined, 3, null]) expect(journalReason(x)).toBe('journal_open_failed');
  });

  it('wallet_status.paymentJournal: on, stopped, unavailable and not_started', () => {
    const s8 = (stopped: string | null) => ({ stopped: () => stopped }) as never;
    expect(journalStatus({ on: true }, s8(null), true)).toEqual({ state: 'on' });
    expect(journalStatus({ on: true }, s8('write_failed'), true)).toMatchObject({ state: 'stopped', reason: 'write_failed' });
    expect(journalStatus({ on: true, unavailable: 'lock_stale' }, undefined, false)).toMatchObject({ state: 'unavailable', reason: 'lock_stale', fix: expect.stringContaining('delete journal.lock') });
    expect(journalStatus({ on: true }, undefined, false)).toEqual({ state: 'not_started', reason: 'no_wallet', fix: 'set X402_KEYPAIR_PATH' });
    for (const k of JOURNAL_REASONS) expect(JSON.stringify(journalStatus({ on: true, unavailable: k }, undefined, false))).not.toMatch(/[\\/]home|[A-Z]:\\/);
  });
});
