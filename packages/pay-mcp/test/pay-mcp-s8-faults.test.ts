// S8 §7 fault injection: stops and write failures at every journal step, lost/late answers, concurrent calls, and
// conflicting retries. Judged by two ledgers: payments the seller received (paidHeaders) and signatures made (signs).
// A "stop" closes the journal without running any cleanup (as a killed process would), then a new process reopens it.
// A "write failure" closes the journal just before a step's write, so that write fails. The fake wallet maps a failing
// hook the way the signing boundary does (covered by pay-mcp-s8-boundary.test.ts): ② → unsigned refusal, ③ → signed, not returned.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { afterEach, describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { createAgent } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';
import { openJournal, type Journal } from '../src/s8-journal.js';
import { PaymentState } from '../src/s8-state.js';
import { SvmSignBoundaryError, type S8Hooks } from '../src/svm-sign-boundary.js';
import type { ChainReader, ChainTxView } from '../src/s8-chain.js';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { parseTx, strictBase64 } from '../src/svm-verify.js';
import { buildTx, wallet as fxWallet } from './helpers/s2-fixtures.js';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const OTHER = Keypair.generate().publicKey.toBase58();
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: `${TRUSTED},${OTHER}` };
const BHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const U = { url: `https://${HOST}/paid` };
const ok200 = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });

type Stop = 'none' | 'after_reserve' | 'after_signing_record' | 'after_signed_record' | 'after_release_before_send' | 'after_release';
type WriteFail = 'none' | 'at_signing_record' | 'at_signed_record' | 'at_release';

const open: Journal[] = [];
afterEach(() => { while (open.length) { try { open.pop()!.close(); } catch { /* already closed */ } } });

/** One pay-mcp process over a journal folder; several processes can share the folder one after another */
/** Shared test clock (advanced explicitly so the on-chain check's minimum age is passed deterministically) */
let clock = Date.parse('2026-12-22T10:00:00Z');
const now = () => new Date(clock);
const tick = (ms: number) => { clock += ms; };

function proc(dir: string, o: { stop?: Stop; writeFail?: WriteFail; amount?: string; paid?: () => Response | Promise<Response>; chain?: ChainReader; msgHash?: string; walletAddr?: string; ledger?: { paid: string[] }; maxPerDay?: string; env?: Partial<PolicyEnv>; onReceive?: () => void; payToFor?: (url: string) => string; chainOpts?: { maxPerCall?: number; perAttemptMs?: number; maxMs?: number; minAgeMs?: number } } = {}) {
  const amount = o.amount ?? '20000';
  const policy = policyFromEnv({ ...BASE, X402_MAX_PAYMENTS_PER_DAY: o.maxPerDay ?? '20', ...(o.env ?? {}) } as PolicyEnv);
  // After a stop nothing more is written anywhere (the process is gone): history writes are dropped too
  let stopped = false;
  const realHistory = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  const history = { ...realHistory, add: (e: Parameters<typeof realHistory.add>[0]) => { if (!stopped) realHistory.add(e); } };
  const journal = openJournal({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') }, now);
  open.push(journal);
  const state = new PaymentState(journal, { now });
  const stopNow = () => { stopped = true; journal.close(); throw new Error('process stopped'); };
  const signs: string[] = [];
  // each process builds different messages (as fresh blockhashes would)
  const procId = randomUUID();
  let n = 0;
  const wallet = {
    address: o.walletAddr ?? 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs.length; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); },
    async sign(...a: unknown[]) {
      const h = a[3] as S8Hooks;
      if (o.stop === 'after_reserve') stopNow();
      const bh = await h.latestBlockhash();
      n++;
      if (o.writeFail === 'at_signing_record') journal.close();
      try { h.beforeSign({ msgHash: o.msgHash && n === 1 ? o.msgHash : createHash('sha256').update(`${dir}:${procId}:${n}`).digest('hex'), ...bh }); } catch (e) {
        if ((e as Error).message === 'process stopped') throw e;
        throw new SvmSignBoundaryError('s8:refused', 'unsigned');
      }
      if (o.stop === 'after_signing_record') stopNow();
      signs.push('sig');
      if (o.writeFail === 'at_signed_record') journal.close();
      try { h.afterSign('f'.repeat(64)); } catch { throw new SvmSignBoundaryError('signed_tx_mismatch: s8:refused', 'signed'); }
      if (o.stop === 'after_signed_record') stopNow();
      if (o.writeFail === 'at_release') journal.close();
      return `SIGNED-${signs.length}`;
    },
  };
  const ledger = o.ledger ?? { paid: [] as string[] };
  const req = (url: string): PaymentRequirements => ({ scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount, payTo: o.payToFor?.(url) ?? TRUSTED, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 } });
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const sig = r.headers.get('payment-signature');
    if (sig) {
      if (o.stop === 'after_release_before_send') stopNow();
      ledger.paid.push(sig);
      o.onReceive?.();
      if (o.stop === 'after_release') stopNow();
      return (o.paid ?? ok200)();
    }
    const pr = { x402Version: 2, resource: { url: r.url }, accepts: [req(r.url)] };
    return new Response(JSON.stringify(pr), { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  const s8 = { state, keyed: (p: string, v: string) => journal.keyed(p, v), latestBlockhash: async () => ({ blockhash: BHASH, lastValidBlockHeight: 100, slot: 50 }), ...(o.chain ? { chain: { reader: o.chain, tokenProgramOf: () => TOKEN_PROGRAM, ...(o.chainOpts ?? {}) } } : {}) };
  const agent = createAgent({ policy, wallet: wallet as never, history: history as never, fetch: f, confirm: async () => 'accept', s8, now });
  return { agent, signs, ledger, state, journal, history: realHistory };
}
const newDir = () => mkdtempSync(join(tmpdir(), 'paymcp-s8f-'));
const attempt = async (p: ReturnType<typeof proc>, spec: Record<string, unknown>) => { try { return await p.agent.payAndFetch({ ...U, ...spec } as never); } catch (e) { return { thrown: (e as Error).message }; } };

describe('S8 §7 stops at each journal step, then a restart', () => {
  it('stop after ① (reserved, nothing signed): the retry with the same id signs once; another id for the same request is blocked', async () => {
    const dir = newDir(), ledger = { paid: [] as string[] };
    const p1 = proc(dir, { stop: 'after_reserve', ledger });
    expect(await attempt(p1, { requestId: 'o1' })).toEqual({ thrown: 'process stopped' });
    const p2 = proc(dir, { ledger });
    expect((await attempt(p2, { requestId: 'o2' }) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
    expect((await attempt(p2, { requestId: 'o1' }) as { result: string }).result).toBe('paid');
    expect(p1.signs.length + p2.signs.length).toBe(1);
    expect(ledger.paid).toHaveLength(1);
  });
  const expected = { after_signing_record: [0, 0], after_signed_record: [1, 0], after_release_before_send: [1, 0], after_release: [1, 1] } as const;
  for (const stop of ['after_signing_record', 'after_signed_record', 'after_release_before_send', 'after_release'] as const) {
    it(`stop ${stop.replace(/_/g, ' ')}: after a restart nothing is signed again for the same id or request, and its amount still counts`, async () => {
      const dir = newDir(), ledger = { paid: [] as string[] };
      const p1 = proc(dir, { stop, ledger });
      const r1 = await attempt(p1, { requestId: 'o1' }) as { thrown?: string; result?: string };
      // a stop inside the send is seen by the (now dead) process as a send error; it never reports paid
      if (stop === 'after_signing_record' || stop === 'after_signed_record') expect(r1).toEqual({ thrown: 'process stopped' });
      else expect(r1.result).not.toBe('paid');
      expect([p1.signs.length, ledger.paid.length]).toEqual(expected[stop]);
      const p2 = proc(dir, { ledger });
      expect((await attempt(p2, { requestId: 'o1' }) as { reasons: string[] }).reasons[0]).toBe('s8:request_unresolved');
      expect((await attempt(p2, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
      expect(p2.signs).toHaveLength(0);
      expect(ledger.paid).toHaveLength(expected[stop][1]);
      expect(p2.state.counted(new Date().toISOString().slice(0, 10)).byAsset.get(USDC)).toBe(20000n);
    });
  }
});

describe('S8 §7 journal write failures at ② ③ ④', () => {
  it('write fails at ② (signing record): nothing is signed, nothing sent', async () => {
    const p = proc(newDir(), { writeFail: 'at_signing_record' });
    const r = await attempt(p, {}) as { result: string; reasons: string[] };
    expect(r.result).toBe('refused');
    expect(r.reasons[0]).toMatch(/^s8:/);
    expect(p.signs).toHaveLength(0);
    expect(p.ledger.paid).toHaveLength(0);
  });
  it('write fails at ③ (signature record): the signed header is not returned, nothing sent', async () => {
    const p = proc(newDir(), { writeFail: 'at_signed_record' });
    const r = await attempt(p, {}) as { result: string };
    expect(r.result).toBe('refused');
    expect(p.ledger.paid).toHaveLength(0);
  });
  it('write fails at ④ (release record): signed but not sent', async () => {
    const p = proc(newDir(), { writeFail: 'at_release' });
    const r = await attempt(p, {}) as { result: string; signedButNotSent?: boolean; reasons: string[] };
    expect(r.result).toBe('refused');
    expect(r.signedButNotSent).toBe(true);
    expect(r.reasons[0]).toMatch(/^s8:(journal_stopped:|release_failed)/);
    expect(p.ledger.paid).toHaveLength(0);
  });
  it('after any write failure the next start still refuses a second payment for that request until it is settled or safely ended', async () => {
    for (const writeFail of ['at_signed_record', 'at_release'] as const) {
      const dir = newDir();
      const p1 = proc(dir, { writeFail });
      await attempt(p1, { requestId: 'w1' });
      const p2 = proc(dir);
      const r = await attempt(p2, { requestId: 'w1' }) as { result: string; reasons: string[] };
      expect(r.result).toBe('refused');
      expect(p2.ledger.paid).toHaveLength(0);
    }
  });
});

describe('S8 §7 answers lost, late or contradicting the chain', () => {
  async function chainOf(mode: 'match' | 'none' | 'failed' | 'late') {
    const tx = await buildTx({ mint: USDC, dstOwner: TRUSTED, amount: 20000n });
    const parsed = parseTx(strictBase64(tx)!);
    if ('code' in parsed) throw new Error('fixture');
    const msgHash = createHash('sha256').update(parsed.tx.message).digest('hex');
    const view: ChainTxView = { txBase64: tx, err: mode === 'failed' ? { InstructionError: [2, { Custom: 1 }] } : null,
      pre: [{ accountIndex: 2, mint: USDC, amount: '50000' }, { accountIndex: 3, mint: USDC, amount: '0' }],
      post: mode === 'failed' ? [{ accountIndex: 2, mint: USDC, amount: '50000' }, { accountIndex: 3, mint: USDC, amount: '0' }] : [{ accountIndex: 2, mint: USDC, amount: '30000' }, { accountIndex: 3, mint: USDC, amount: '20000' }] };
    let calls = 0;
    const reader: ChainReader = {
      async signaturesFor() { calls++; return mode === 'none' || (mode === 'late' && calls === 1) ? [] : [{ signature: 'S1', slot: 60 }]; },
      async transaction() { return view; },
    };
    return { msgHash, reader };
  }
  it('seller reports success but the chain shows nothing → stays unsettled, no second payment', async () => {
    const c = await chainOf('none');
    const p = proc(newDir(), { chain: c.reader, msgHash: c.msgHash, walletAddr: fxWallet.pk });
    expect((await attempt(p, {}) as { result: string }).result).toBe('paid');
    tick(21_000);
    expect((await attempt(p, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
    expect(p.ledger.paid).toHaveLength(1);
  });
  it('seller reports failure but the chain shows the payment → paid; buying the same request again is refused as recently paid', async () => {
    const c = await chainOf('match');
    const p = proc(newDir(), { chain: c.reader, msgHash: c.msgHash, walletAddr: fxWallet.pk, paid: () => new Response('nope', { status: 500 }) });
    const first = await attempt(p, {}) as { result: string; httpStatus?: number; s8?: { intentStatus?: string } };
    expect(first.result).not.toBe('paid');
    expect(first.httpStatus).toBe(500);
    expect(first.s8?.intentStatus).toBe('pending');
    tick(21_000);
    expect((await attempt(p, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_recently_paid');
    expect(p.state.limitIntentsFor(fxWallet.pk, new Date().toISOString().slice(0, 10)).map((x) => x.status)).toEqual(['paid']);
    expect(p.ledger.paid).toHaveLength(1);
  });
  it('the RPC shows the payment only later → unsettled first, paid on a later check; never paid twice', async () => {
    const c = await chainOf('late');
    const p = proc(newDir(), { chain: c.reader, msgHash: c.msgHash, walletAddr: fxWallet.pk });
    await attempt(p, {});
    tick(21_000);
    expect((await attempt(p, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
    expect((await attempt(p, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_recently_paid');
    expect(p.ledger.paid).toHaveLength(1);
  });
  it('finalized but failed on chain → recorded as chain_failed (also after replay), still blocked (no automatic re-signing)', async () => {
    const c = await chainOf('failed');
    const dir = newDir();
    const p = proc(dir, { chain: c.reader, msgHash: c.msgHash, walletAddr: fxWallet.pk });
    await attempt(p, { requestId: 'f1' });
    tick(21_000);
    expect((await attempt(p, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
    const statuses = (s: PaymentState) => s.intentForRequest('f1')!.attempts.map((a) => a.status);
    expect(statuses(p.state)).toEqual(['chain_failed']);
    p.journal.close();
    const p2 = proc(dir, { walletAddr: fxWallet.pk });
    expect(statuses(p2.state)).toEqual(['chain_failed']);
    expect((await attempt(p2, { requestId: 'f1' }) as { reasons: string[] }).reasons[0]).toBe('s8:request_unresolved');
    expect(p.signs.length + p2.signs.length).toBe(1);
  });
  it('paid but the seller did not deliver → no second payment', async () => {
    const c = await chainOf('match');
    const p = proc(newDir(), { chain: c.reader, msgHash: c.msgHash, walletAddr: fxWallet.pk, paid: () => new Response('', { status: 503 }) });
    await attempt(p, { requestId: 'd1' });
    expect(p.state.intentForRequest('d1')!.service).toBe('undelivered');
    tick(21_000);
    const r = await attempt(p, { requestId: 'd1' }) as { reasons: string[]; s8?: { intentStatus?: string } };
    expect(r.reasons[0]).toBe('s8:request_closed');
    expect(r.s8?.intentStatus).toBe('paid');
    // paid and undelivered are recorded separately
    expect(p.state.intentForRequest('d1')!.status).toBe('paid');
    expect(p.state.intentForRequest('d1')!.service).toBe('undelivered');
    expect(p.ledger.paid).toHaveLength(1);
  });
  it('the answer is slow: a second call for the same request waits, signs nothing while the first is out, and is then refused (still unsettled)', async () => {
    let release!: () => void, received!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const atSeller = new Promise<void>((r) => { received = r; });
    const p = proc(newDir(), { paid: async () => { await gate; return ok200(); }, onReceive: () => received() });
    const first = attempt(p, { requestId: 's1' });
    let secondDone = false;
    const second = attempt(p, { requestId: 's1' }).then((x) => { secondDone = true; return x; });
    await atSeller;
    await new Promise((r) => setImmediate(r));
    // the first payment is at the seller and unanswered: one signature, one payment received, the second call still waits
    expect(p.signs).toHaveLength(1);
    expect(p.ledger.paid).toHaveLength(1);
    expect(secondDone).toBe(false);
    release();
    const [a, b] = await Promise.all([first, second]) as { result: string; reasons?: string[] }[];
    expect(a!.result).toBe('paid');
    expect(b!.reasons![0]).toBe('s8:request_unresolved');
    expect(p.ledger.paid).toHaveLength(1);
  });
});

describe('S8 §7 lost response and spend limits across a restart', () => {
  it('the seller receives the payment but the answer is lost (journal still open): retries before and after a restart pay nothing more', async () => {
    const dir = newDir(), ledger = { paid: [] as string[] };
    const p1 = proc(dir, { ledger, paid: () => { throw new TypeError('fetch failed'); } });
    const r1 = await attempt(p1, { requestId: 'l1' }) as { result: string; s8?: { intentStatus?: string } };
    expect(r1.result).toBe('unknown');
    expect(r1.s8?.intentStatus).toBe('pending');
    expect((await attempt(p1, { requestId: 'l1' }) as { reasons: string[] }).reasons[0]).toBe('s8:request_unresolved');
    expect((await attempt(p1, {}) as { reasons: string[] }).reasons[0]).toBe('s8:resource_unresolved');
    p1.journal.close();
    const p2 = proc(dir, { ledger });
    expect((await attempt(p2, { requestId: 'l1' }) as { reasons: string[] }).reasons[0]).toBe('s8:request_unresolved');
    expect(p1.signs.length + p2.signs.length).toBe(1);
    expect(ledger.paid).toHaveLength(1);
  });
  // Each limit on its own: the payment that left before a stop (not in history) must use it up for a different request,
  // before and after the chain check confirms it. Amount 20000 = 0.02 USDC; a second one would reach 0.04.
  const limits = [
    { name: 'daily payment count', env: { X402_MAX_PAYMENTS_PER_DAY: '1' } },
    { name: 'daily USD total', env: { X402_MAX_USD_PER_DAY: '0.03' } },
    { name: 'per-recipient daily USD total', env: { X402_MAX_USD_PER_RECIPIENT_PER_DAY: '0.03' } },
  ];
  for (const lim of limits) {
    it(`${lim.name}: a payment that left just before a stop (not in history) still uses it up for a different request, before and after it is confirmed`, async () => {
      const tx = await buildTx({ mint: USDC, dstOwner: TRUSTED, amount: 20000n });
      const parsed = parseTx(strictBase64(tx)!);
      if ('code' in parsed) throw new Error('fixture');
      const view: ChainTxView = { txBase64: tx, err: null, pre: [{ accountIndex: 2, mint: USDC, amount: '50000' }, { accountIndex: 3, mint: USDC, amount: '0' }], post: [{ accountIndex: 2, mint: USDC, amount: '30000' }, { accountIndex: 3, mint: USDC, amount: '20000' }] };
      const msgHash = createHash('sha256').update(parsed.tx.message).digest('hex');
      const reader: ChainReader = { async signaturesFor() { return [{ signature: 'S1', slot: 60 }]; }, async transaction() { return view; } };
      const dir = newDir(), ledger = { paid: [] as string[] };
      const env = lim.env as Partial<PolicyEnv>;
      // the limit allows the first payment on its own
      const p1 = proc(dir, { ledger, env, stop: 'after_release', msgHash, walletAddr: fxWallet.pk });
      await attempt(p1, { requestId: 'cap1' });
      expect(ledger.paid).toHaveLength(1);
      // before confirmation: no chain reader, the payment is unsettled
      const p2 = proc(dir, { ledger, env, walletAddr: fxWallet.pk });
      // the stopped payment is not in history: only the journal can make the limit hold
      expect(p2.history.list()).toEqual([]);
      expect(p2.history.today(now()).count).toBe(0);
      const before = await attempt(p2, { url: `https://${HOST}/paid-other` }) as { result: string; reasons: string[] };
      expect(before.result).toBe('refused');
      expect(before.reasons[0]).toBe('s8:policy');
      p2.journal.close();
      // after confirmation: the chain check marks it paid; it still counts for today
      const p3 = proc(dir, { ledger, env, walletAddr: fxWallet.pk, chain: reader });
      tick(21_000);
      const after = await attempt(p3, { url: `https://${HOST}/paid-other` }) as { result: string; reasons: string[] };
      expect(p3.state.intentForRequest('cap1')!.status).toBe('paid');
      expect(after.result).toBe('refused');
      expect(after.reasons[0]).toBe('s8:policy');
      expect(p2.signs.length + p3.signs.length).toBe(0);
      expect(ledger.paid).toHaveLength(1);
    });
  }
  it('control: the per-recipient limit does not block a different recipient after the stopped payment', async () => {
    const dir = newDir(), ledger = { paid: [] as string[] };
    const env = { X402_MAX_USD_PER_RECIPIENT_PER_DAY: '0.03' } as Partial<PolicyEnv>;
    const payToFor = (url: string) => (url.endsWith('/paid-elsewhere') ? OTHER : TRUSTED);
    const p1 = proc(dir, { ledger, env, stop: 'after_release', payToFor });
    await attempt(p1, { requestId: 'r1' });
    const p2 = proc(dir, { ledger, env, payToFor });
    expect((await attempt(p2, { url: `https://${HOST}/paid-other` }) as { reasons: string[] }).reasons[0]).toBe('s8:policy');
    const other = await attempt(p2, { url: `https://${HOST}/paid-elsewhere` }) as { result: string; reasons?: string[] };
    expect(other.reasons ?? []).toEqual([]);
    expect(other.result).toBe('paid');
    expect(ledger.paid).toHaveLength(2);
  });
  it('control: without the earlier payment the same limits allow the request', async () => {
    for (const lim of limits) {
      const p = proc(newDir(), { env: lim.env as Partial<PolicyEnv> });
      expect((await attempt(p, { url: `https://${HOST}/paid-other` }) as { result: string }).result).toBe('paid');
    }
  });
});

describe('S8 §7 conflicting and concurrent calls', () => {
  it('many concurrent calls for the same request in one process → exactly one payment', async () => {
    const p = proc(newDir());
    const rs = await Promise.all(Array.from({ length: 6 }, () => attempt(p, {}))) as { result: string; reasons?: string[] }[];
    expect(rs.filter((r) => r.result === 'paid')).toHaveLength(1);
    expect(rs.filter((r) => r.reasons?.[0] === 's8:resource_unresolved')).toHaveLength(5);
    expect(p.ledger.paid).toHaveLength(1);
    expect(p.signs).toHaveLength(1);
  });
  it('many concurrent calls with the same request id → exactly one payment; the others are refused for that id', async () => {
    const p = proc(newDir());
    const rs = await Promise.all(Array.from({ length: 6 }, () => attempt(p, { requestId: 'same' }))) as { result: string; reasons?: string[] }[];
    expect(rs.filter((r) => r.result === 'paid')).toHaveLength(1);
    expect(rs.filter((r) => r.reasons?.[0] === 's8:request_unresolved')).toHaveLength(5);
    expect(p.ledger.paid).toHaveLength(1);
    expect(p.signs).toHaveLength(1);
  });
  it('the same request id with a different amount → request_conflict, nothing signed', async () => {
    const dir = newDir();
    const p1 = proc(dir);
    await attempt(p1, { requestId: 'c1' });
    p1.journal.close();
    const p2 = proc(dir, { amount: '30000' });
    expect((await attempt(p2, { requestId: 'c1' }) as { reasons: string[] }).reasons[0]).toBe('s8:request_conflict');
    expect(p2.signs).toHaveLength(0);
  });
  it('a second process on the same journal while the first holds it cannot open it (lock_held)', async () => {
    const dir = newDir();
    proc(dir);
    let code = '';
    try { proc(dir); } catch (e) { code = (e as { code?: string }).code ?? ''; }
    expect(code).toBe('lock_held');
  });

  it('a slow RPC cannot keep later unsettled payments unchecked: successive payments start the check at a different one', async () => {
    const ids = ['J', 'K', 'L'].map((c) => 'LnrbZDPq59Ywk2Ddy9zVxg7KVaDBPRpikn7V7A3ZWgEb2JK6JYLkQKJCbqyeji46k7svBPp5UsFu4v4mh1DGzT' + c);
    let k = 0;
    const asked: string[] = [];
    // Every lookup hangs until its own per-attempt limit aborts it
    const hang = (signal?: AbortSignal) => new Promise<never>((_r, rej) => { if (signal?.aborted) rej(new Error('aborted')); signal?.addEventListener('abort', () => rej(new Error('aborted'))); });
    const reader: ChainReader = { async signaturesFor(_a, _l, signal) { return hang(signal); }, async transaction(sig, signal) { asked.push(sig); return hang(signal); } };
    const p = proc(newDir(), { chain: reader, walletAddr: fxWallet.pk, chainOpts: { maxPerCall: 1, perAttemptMs: 30 }, paid: () => new Response('{}', { status: 200, headers: { 'payment-response': encodePaymentResponseHeader({ success: true, transaction: ids[k++]!, network: NETWORKS.devnet as never, payer: 'P' }) } }) });
    for (const path of ['a', 'b', 'c']) expect((await attempt(p, { url: `https://${HOST}/${path}` }) as { result: string }).result).toBe('paid');
    tick(21_000);
    for (let i = 0; i < 3; i++) await attempt(p, { url: `https://${HOST}/next${i}` });
    expect(new Set(asked)).toEqual(new Set(ids));
    expect(p.signs.length).toBe(3);
  });
});
