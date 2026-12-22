// With the payment journal and X402_PAYMENT_ID=on, every signing attempt for the same purchase uses the same
// payment-identifier (a keyed hash of the intent), across an attempt that never left, a retry and a restart.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { createAgent, PAYMENT_ID_PATTERN } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';
import { openJournal, type Journal } from '../src/s8-journal.js';
import { PaymentState } from '../src/s8-state.js';
import { SvmSignBoundaryError, type S8Hooks } from '../src/svm-sign-boundary.js';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED };
const BHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const req = (): PaymentRequirements => ({ scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 } });

const open: Journal[] = [];
afterEach(() => { while (open.length) { try { open.pop()!.close(); } catch { /* closed */ } } });

/** One pay-mcp process on a journal folder. failFirst: the first signing attempt is refused before it leaves */
function proc(dir: string, o: { journal?: boolean; failFirst?: boolean; declare?: () => boolean } = {}) {
  const policy = policyFromEnv(BASE);
  const history = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  const j = o.journal === false ? null : openJournal({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') });
  if (j) open.push(j);
  const state = j ? new PaymentState(j) : null;
  const signedIds: string[] = [];
  let n = 0;
  const wallet = {
    address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return n; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('unused'); },
    async sign(_res: unknown, _r: unknown, ext: Record<string, { info?: { id?: string } }> | undefined, h?: S8Hooks) {
      n++;
      signedIds.push(ext?.['payment-identifier']?.info?.id ?? '');
      if (h) {
        const bh = await h.latestBlockhash();
        h.beforeSign({ msgHash: `${dir.length.toString(16)}${Date.now().toString(16)}${n}`.padEnd(64, '0').slice(0, 64), ...bh });
        if (o.failFirst && n === 1) throw new SvmSignBoundaryError('s8:refused', 'unsigned');
        h.afterSign('f'.repeat(64));
      }
      return `SIGNED-${n}`;
    },
  };
  const sent: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const sig = r.headers.get('payment-signature');
    if (sig) { sent.push(sig); return new Response('{"ok":true}', { status: 200 }); }
    const declare = o.declare ? o.declare() : true;
    const pr = { x402Version: 2, resource: { url: r.url }, accepts: [req()], ...(declare ? { extensions: { 'payment-identifier': { info: { required: false } } } } : {}) };
    return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  const s8 = state && j ? { state, keyed: (p: string, v: string) => j.keyed(p, v), latestBlockhash: async () => ({ blockhash: BHASH, lastValidBlockHeight: 100, slot: 50 }) } : undefined;
  const agent = createAgent({ policy, wallet: wallet as never, history, fetch: f, confirm: async () => 'accept', paymentId: true, ...(s8 ? { s8 } : {}) });
  return { agent, signedIds, sent, j, historyPath: join(dir, 'h.jsonl') };
}
const newDir = () => mkdtempSync(join(tmpdir(), 'paymcp-s8pid-'));
const U = (path = 'paid') => ({ url: `https://${HOST}/${path}` });

describe('S8 follow-up: stable payment-identifier with the journal', () => {
  it('an attempt that never left, then a retry: the same id; exactly one dispatch; header, result and history carry it', async () => {
    const p = proc(newDir(), { failFirst: true });
    const r1 = await p.agent.payAndFetch({ ...U(), requestId: 'buy-1' } as never);
    expect(r1.result).toBe('refused');
    const r2 = await p.agent.payAndFetch({ ...U(), requestId: 'buy-1' } as never);
    expect(r2.result).toBe('paid');
    expect(p.signedIds.length).toBe(2);
    expect(p.signedIds[0]).toBe(p.signedIds[1]);
    expect(p.signedIds[0]).toMatch(PAYMENT_ID_PATTERN);
    expect(p.signedIds[0]).toMatch(/^pay_[0-9a-f]{32}$/);
    expect(p.sent.length).toBe(1);
    expect(r2.payment?.paymentId).toBe(p.signedIds[1]);
    const hist = readFileSync(p.historyPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { result: string; paymentId?: string });
    expect(hist.filter((h) => h.result === 'paid').map((h) => h.paymentId)).toEqual([p.signedIds[1]]);
  });

  it('across a restart of pay-mcp the retry still uses the same id', async () => {
    const dir = newDir();
    const p1 = proc(dir, { failFirst: true });
    await p1.agent.payAndFetch({ ...U(), requestId: 'buy-2' } as never);
    p1.j!.close();
    const p2 = proc(dir);
    const r = await p2.agent.payAndFetch({ ...U(), requestId: 'buy-2' } as never);
    expect(r.result).toBe('paid');
    expect(p2.signedIds).toEqual([p1.signedIds[0]]);
    expect(p1.sent.length + p2.sent.length).toBe(1);
  });

  it('different purchases get unrelated ids; another journal key gives another id', async () => {
    const a = proc(newDir()), b = proc(newDir());
    await a.agent.payAndFetch({ ...U('x'), requestId: 'same' } as never);
    await a.agent.payAndFetch({ ...U('y'), requestId: 'other' } as never);
    await b.agent.payAndFetch({ ...U('x'), requestId: 'same' } as never);
    expect(new Set([a.signedIds[0], a.signedIds[1], b.signedIds[0]]).size).toBe(3);
  });

  it('no extension declared: no id; extension appearing for the same requestId: request_conflict, nothing more signed or sent', async () => {
    let declare = false;
    const p = proc(newDir(), { failFirst: true, declare: () => declare });
    await p.agent.payAndFetch({ ...U(), requestId: 'buy-3' } as never);
    expect(p.signedIds).toEqual(['']);
    declare = true;
    const r = await p.agent.payAndFetch({ ...U(), requestId: 'buy-3' } as never);
    expect(r.reasons).toEqual(['s8:request_conflict']);
    expect(p.signedIds.length).toBe(1);
    expect(p.sent.length).toBe(0);
  });

  it('a call refused when the purchase is reserved records no payment id (none was sent)', async () => {
    const p = proc(newDir());
    const r = await p.agent.payAndFetch({ ...U(), requestId: 'not valid!' } as never);
    expect(r.result).toBe('refused');
    expect(p.signedIds.length).toBe(0);
    expect((r as { payment?: { paymentId?: string } }).payment?.paymentId).toBeUndefined();
    const hist = readFileSync(p.historyPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { result: string; paymentId?: string });
    expect(hist.length).toBe(1);
    expect(hist[0]!.result).toBe('refused');
    expect(hist[0]!.paymentId).toBeUndefined();
  });

  it('without the journal the id stays random per call (unchanged)', async () => {
    const p = proc(newDir(), { journal: false });
    await p.agent.payAndFetch(U('m') as never);
    await p.agent.payAndFetch(U('n') as never);
    expect(p.signedIds[0]).toMatch(PAYMENT_ID_PATTERN);
    expect(p.signedIds[0]).not.toBe(p.signedIds[1]);
  });
});
