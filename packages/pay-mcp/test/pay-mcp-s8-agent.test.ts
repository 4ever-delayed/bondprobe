// S8 payment journal in the Solana payment path: reserve → attribute/record (boundary hooks) → release before sending.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { createAgent } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';
import { openJournal } from '../src/s8-journal.js';
import { PaymentState } from '../src/s8-state.js';
import type { S8Hooks } from '../src/svm-sign-boundary.js';
import { createHash } from 'node:crypto';
import type { ChainReader, ChainTxView } from '../src/s8-chain.js';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { parseTx, strictBase64 } from '../src/svm-verify.js';
import { buildTx, wallet as fxWallet } from './helpers/s2-fixtures.js';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED };

const req = (): PaymentRequirements => ({
  scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60,
  extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 },
});
const r402 = (extensions?: Record<string, unknown>) => {
  const pr = { x402Version: 2, resource: { url: `https://${HOST}/paid` }, accepts: [req()], ...(extensions ? { extensions } : {}) };
  return new Response(JSON.stringify(pr), { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
};

const BHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

function setup(paid: () => Response, opts: { useHooks?: boolean; overLimitAfterSign?: boolean; msgHash?: string; walletAddr?: string; chain?: ChainReader } = {}) {
  const policy = policyFromEnv({ ...BASE, X402_MAX_PAYMENTS_PER_DAY: '5' } as PolicyEnv);
  const dir = mkdtempSync(join(tmpdir(), 'paymcp-s8-'));
  const realHistory = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  let over = false;
  const history = { ...realHistory, add: realHistory.add, list: realHistory.list, recipientToday: realHistory.recipientToday, today: (n?: Date) => over ? { count: 999, usd: 999, preq: 0n, a402: 0n } : realHistory.today(n) };
  const journal = openJournal({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') });
  const state = new PaymentState(journal);
  let n = 0;
  const signs: unknown[][] = [];
  const wallet = {
    address: opts.walletAddr ?? 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs.length; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); },
    async sign(...a: unknown[]) {
      signs.push(a);
      const h = a[3] as S8Hooks | undefined;
      if (h && opts.useHooks !== false) {
        const bh = await h.latestBlockhash();
        n++;
        h.beforeSign({ msgHash: opts.msgHash && n === 1 ? opts.msgHash : n.toString(16).padStart(64, '0'), ...bh });
        h.afterSign('f'.repeat(64));
        if (opts.overLimitAfterSign) over = true;
      }
      return `SIGNED-${signs.length}`;
    },
  };
  const paidHeaders: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const sig = r.headers.get('payment-signature');
    if (sig) { paidHeaders.push(sig); return paid(); }
    return new URL(r.url).pathname.startsWith('/paid') ? r402() : new Response('other', { status: 200 });
  }) as typeof fetch;
  const s8 = { state, keyed: (p: string, v: string) => journal.keyed(p, v), latestBlockhash: async () => ({ blockhash: BHASH, lastValidBlockHeight: 100, slot: 50 }), ...(opts.chain ? { chain: { reader: opts.chain, tokenProgramOf: () => TOKEN_PROGRAM, minAgeMs: 0 } } : {}) };
  const agent = createAgent({ policy, wallet: wallet as never, history: history as never, fetch: f, confirm: async () => 'accept', s8 });
  return { agent, signs, paidHeaders, state, journal };
}
const U = { url: `https://${HOST}/paid` };
const ok200 = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });

describe('S8 in the payment path', () => {
  it('a paid request leaves the intent pending and returns a request id; the same resource again is blocked before signing', async () => {
    const t = setup(ok200);
    const r1 = await t.agent.payAndFetch(U);
    expect(r1.result).toBe('paid');
    expect(r1.s8?.intentStatus).toBe('pending');
    expect(r1.s8?.requestId).toMatch(/^req_/);
    expect(t.paidHeaders).toHaveLength(1);
    const r2 = await t.agent.payAndFetch(U);
    expect(r2.result).toBe('refused');
    expect(r2.reasons![0]).toBe('s8:resource_unresolved');
    expect(t.signs).toHaveLength(1);
    expect(t.paidHeaders).toHaveLength(1);
    t.journal.close();
  });
  it('the same request id while unsettled → request_unresolved, nothing signed', async () => {
    const t = setup(ok200);
    await t.agent.payAndFetch({ ...U, requestId: 'order-1' });
    const r = await t.agent.payAndFetch({ ...U, requestId: 'order-1' });
    expect(r.reasons![0]).toBe('s8:request_unresolved');
    expect(t.signs).toHaveLength(1);
    t.journal.close();
  });
  it('a lost response after sending keeps the intent unsettled (no second payment on retry)', async () => {
    const t = setup(() => { throw new TypeError('fetch failed'); });
    const r1 = await t.agent.payAndFetch({ ...U, requestId: 'order-2' });
    expect(r1.result).toBe('unknown');
    expect(r1.s8?.intentStatus).toBe('pending');
    const r2 = await t.agent.payAndFetch({ ...U, requestId: 'order-2' });
    expect(r2.reasons![0]).toBe('s8:request_unresolved');
    expect(t.paidHeaders).toHaveLength(1);
    t.journal.close();
  });
  it('spend rules re-checked at release: a refusal there sends nothing and ends the attempt', async () => {
    const t = setup(ok200, { overLimitAfterSign: true });
    const r = await t.agent.payAndFetch(U);
    expect(r.result).toBe('refused');
    expect(r.reasons![0]).toBe('s8:policy');
    expect(r.signedButNotSent).toBe(true);
    expect(t.paidHeaders).toHaveLength(0);
    t.journal.close();
  });
  it('a header made without the journal steps never leaves (s8:attempt_not_recorded)', async () => {
    const t = setup(ok200, { useHooks: false });
    const r = await t.agent.payAndFetch(U);
    expect(r.reasons).toEqual(['s8:attempt_not_recorded']);
    expect(t.paidHeaders).toHaveLength(0);
    t.journal.close();
  });
  it('a malformed request id is refused before anything is signed', async () => {
    const t = setup(ok200);
    const r = await t.agent.payAndFetch({ ...U, requestId: 'bad id' });
    expect(r.reasons![0]).toBe('s8:request_id_invalid');
    expect(t.signs).toHaveLength(0);
    t.journal.close();
  });
});

describe('S8 on-chain check before the next payment', () => {
  async function chainCase(mode: 'match' | 'anomaly' | 'none') {
    const tx = await buildTx({ mint: USDC, dstOwner: TRUSTED, amount: 20000n });
    const p = parseTx(strictBase64(tx)!);
    if ('code' in p) throw new Error('fixture');
    const msgHash = createHash('sha256').update(p.tx.message).digest('hex');
    const view: ChainTxView = { txBase64: tx, err: null,
      pre: [{ accountIndex: 2, mint: USDC, amount: '50000' }, { accountIndex: 3, mint: USDC, amount: '0' }],
      post: [{ accountIndex: 2, mint: USDC, amount: mode === 'anomaly' ? '0' : '30000' }, { accountIndex: 3, mint: USDC, amount: mode === 'anomaly' ? '50000' : '20000' }] };
    const reader: ChainReader = { async signaturesFor() { return mode === 'none' ? [] : [{ signature: 'S1', slot: 60 }]; }, async transaction() { return view; } };
    return setup(ok200, { msgHash, walletAddr: fxWallet.pk, chain: reader });
  }
  it('found and matched on chain → the intent becomes paid; the same resource is then blocked as recently paid', async () => {
    const t = await chainCase('match');
    expect((await t.agent.payAndFetch(U)).result).toBe('paid');
    const r = await t.agent.payAndFetch(U);
    expect(r.reasons![0]).toBe('s8:resource_recently_paid');
    expect(t.paidHeaders).toHaveLength(1);
    t.journal.close();
  });
  it('a different movement on chain → anomaly, still blocked', async () => {
    const t = await chainCase('anomaly');
    await t.agent.payAndFetch(U);
    const r = await t.agent.payAndFetch(U);
    expect(r.reasons![0]).toBe('s8:resource_unresolved');
    expect(t.paidHeaders).toHaveLength(1);
    t.journal.close();
  });
  it('not found on chain → stays unsettled (no second payment)', async () => {
    const t = await chainCase('none');
    await t.agent.payAndFetch(U);
    const r = await t.agent.payAndFetch(U);
    expect(r.reasons![0]).toBe('s8:resource_unresolved');
    t.journal.close();
  });
});
