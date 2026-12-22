// S8 §7 real write failures in the payment path: the journal append for ② ③ ④ fails at the file system (EIO), and the
// checkpoint after a durable ④ record fails. Judged by the seller's ledger and the signatures made; a restart follows.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

const io: { failRecord: string | null; failCheckpoint: boolean; failFsyncAfter: string | null; lastType: string | null; lastFd: number | null; checkpointDir: string | null; checkpointDirFd: number | null; triggered: string[] } = { failRecord: null, failCheckpoint: false, failFsyncAfter: null, lastType: null, lastFd: null, checkpointDir: null, checkpointDirFd: null, triggered: [] };
const eio = () => { const e = new Error('EIO') as NodeJS.ErrnoException; e.code = 'EIO'; return e; };
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>();
  return {
    ...fs,
    // Fails the journal line of one record type (the first write of that line), as a disk error would
    writeSync: (fd: number, buf: Buffer | string, off?: number, len?: number) => {
      const text = Buffer.from(buf as Buffer).toString('utf8');
      const m = /"type":"([a-z_]+)"/.exec(text);
      if (m) { io.lastType = m[1]!; io.lastFd = fd; }
      if (io.failRecord && m?.[1] === io.failRecord) { io.triggered.push(`write:${io.failRecord}`); io.failRecord = null; throw eio(); }
      return (fs.writeSync as (...a: unknown[]) => number)(fd, buf, off, len);
    },
    // Fails the flush that follows a successful write of one record type ('checkpoint' = the folder flush after the
    // checkpoint was moved into place)
    // The failure is bound to the descriptor of that write (or of the checkpoint folder opened after the move)
    fsyncSync: (fd: number) => {
      const target = io.failFsyncAfter === 'checkpoint' ? io.checkpointDirFd : io.lastFd;
      if (io.failFsyncAfter && io.failFsyncAfter === io.lastType && fd === target) { io.triggered.push(`fsync:${io.failFsyncAfter}`); io.failFsyncAfter = null; throw eio(); }
      return fs.fsyncSync(fd);
    },
    openSync: (path: string, flags: string, mode?: number) => {
      const fd = fs.openSync(path, flags, mode);
      if (flags === 'r' && io.lastType === 'checkpoint' && path === io.checkpointDir) io.checkpointDirFd = fd;
      return fd;
    },
    // Fails moving the new checkpoint into place
    renameSync: (from: string, to: string) => {
      if (to.endsWith('store.json')) { io.lastType = 'checkpoint'; io.checkpointDir = to.slice(0, to.lastIndexOf('/')); io.checkpointDirFd = null; }
      if (io.failCheckpoint && to.endsWith('store.json')) { io.triggered.push('rename:checkpoint'); io.failCheckpoint = false; throw eio(); }
      return fs.renameSync(from, to);
    },
  };
});

const { encodePaymentRequiredHeader } = await import('@x402/core/http');
const { createAgent } = await import('@bondprobe/pay-mcp/agent');
const { jsonlHistory } = await import('@bondprobe/pay-mcp/history');
const { NETWORKS, policyFromEnv } = await import('@bondprobe/pay-mcp/policy');
const { openJournal } = await import('../src/s8-journal.js');
const { PaymentState } = await import('../src/s8-state.js');
const { SvmSignBoundaryError: E } = await import('../src/svm-sign-boundary.js');
type Journal = import('../src/s8-journal.js').Journal;
type S8Hooks = import('../src/svm-sign-boundary.js').S8Hooks;

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const BHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const U = { url: `https://${HOST}/paid` };

const open: Journal[] = [];
afterEach(() => { io.failRecord = null; io.failCheckpoint = false; io.failFsyncAfter = null; io.lastType = null; io.lastFd = null; io.checkpointDir = null; io.checkpointDirFd = null; io.triggered = []; while (open.length) { try { open.pop()!.close(); } catch { /* closed */ } } });

function proc(dir: string, ledger: { paid: string[] }) {
  const policy = policyFromEnv({ X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED, X402_MAX_PAYMENTS_PER_DAY: '20' } as never);
  io.lastType = null;
  const history = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  const journal = openJournal({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') });
  open.push(journal);
  const state = new PaymentState(journal);
  const signs: string[] = [];
  const procId = randomUUID();
  // Same mapping of a failing hook as the signing boundary (pay-mcp-s8-boundary.test.ts): ② → unsigned, ③ → signed, not returned
  const wallet = {
    address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs.length; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); },
    async sign(...a: unknown[]) {
      const h = a[3] as S8Hooks;
      const bh = await h.latestBlockhash();
      try { h.beforeSign({ msgHash: createHash('sha256').update(`${dir}:${procId}:${signs.length}`).digest('hex'), ...bh }); } catch { throw new E('s8:refused', 'unsigned'); }
      signs.push('sig');
      try { h.afterSign('f'.repeat(64)); } catch { throw new E('signed_tx_mismatch: s8:refused', 'signed'); }
      return `SIGNED-${signs.length}`;
    },
  };
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    if (r.headers.get('payment-signature')) { ledger.paid.push('x'); return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    const pr = { x402Version: 2, resource: { url: r.url }, accepts: [{ scheme: 'exact', network: NETWORKS.devnet, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 } }] };
    return new Response(JSON.stringify(pr), { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  const s8 = { state, keyed: (p: string, v: string) => journal.keyed(p, v), latestBlockhash: async () => ({ blockhash: BHASH, lastValidBlockHeight: 100, slot: 50 }) };
  const agent = createAgent({ policy, wallet: wallet as never, history: history as never, fetch: f, confirm: async () => 'accept', s8 });
  const pay = async (spec: Record<string, unknown>) => (await agent.payAndFetch({ ...U, ...spec } as never)) as { result: string; reasons?: string[]; signedButNotSent?: boolean };
  return { pay, signs, journal, state };
}
const newDir = () => mkdtempSync(join(tmpdir(), 'paymcp-s8io-'));

describe('S8 §7 file-system write and flush failures in the payment path', () => {
  // [fault, step, signatures in the failing process, signatures of the retry after a restart]
  const cases = [
    { kind: 'write', record: 'attempt', step: '② signing record (write)', signs: 0, retrySigns: 1 },
    { kind: 'write', record: 'signed', step: '③ signature record (write)', signs: 1, retrySigns: 0 },
    { kind: 'write', record: 'released', step: '④ release record (write)', signs: 1, retrySigns: 0 },
    { kind: 'fsync', record: 'attempt', step: '② signing record (flush after a successful write)', signs: 0, retrySigns: 0 },
    { kind: 'fsync', record: 'signed', step: '③ signature record (flush after a successful write)', signs: 1, retrySigns: 0 },
    { kind: 'fsync', record: 'released', step: '④ release record (flush after a successful write)', signs: 1, retrySigns: 0 },
  ] as const;
  for (const c of cases) {
    it(`EIO on the ${c.step}: nothing is sent; this journal stops; after a restart that request is not paid twice`, async () => {
      const dir = newDir(), ledger = { paid: [] as string[] };
      const p1 = proc(dir, ledger);
      if (c.kind === 'write') io.failRecord = c.record; else io.failFsyncAfter = c.record;
      const r = await p1.pay({ requestId: 'io1' });
      expect(io.triggered).toEqual([`${c.kind}:${c.record}`]);
      expect(r.result).toBe('refused');
      expect(p1.signs).toHaveLength(c.signs);
      expect(ledger.paid).toHaveLength(0);
      // the stopped journal refuses every later payment in this process, without signing
      expect((await p1.pay({ requestId: 'io2', url: `https://${HOST}/paid-2` })).reasons![0]).toBe('s8:journal_stopped:write_failed');
      expect(p1.signs).toHaveLength(c.signs);
      p1.journal.close();
      const p2 = proc(dir, ledger);
      const again = await p2.pay({ requestId: 'io1' });
      // A failed write of ② left no attempt: the retry signs once. A ② line that reached the file before its flush failed
      // replays as an attempt in signing (nothing was signed, but it cannot be proven): blocked, like ③ and ④
      if (c.retrySigns === 1) expect(again.result).toBe('paid');
      else expect(again.reasons![0]).toBe('s8:request_unresolved');
      expect(p2.signs).toHaveLength(c.retrySigns);
      expect(ledger.paid).toHaveLength(c.retrySigns);
    });
  }
  for (const kind of ['rename', 'fsync'] as const) {
    it(`the ④ record is durable but the checkpoint ${kind === 'rename' ? 'move' : 'folder flush after the move'} fails: nothing is sent, this journal stops, after a restart the attempt is released (blocked)`, async () => {
      const dir = newDir(), ledger = { paid: [] as string[] };
      const p1 = proc(dir, ledger);
      if (kind === 'rename') io.failCheckpoint = true; else io.failFsyncAfter = 'checkpoint';
      const r = await p1.pay({ requestId: 'cp1' });
      expect(io.triggered).toEqual([kind === 'rename' ? 'rename:checkpoint' : 'fsync:checkpoint']);
      expect(r.result).toBe('refused');
      expect(r.signedButNotSent).toBe(true);
      expect(ledger.paid).toHaveLength(0);
      expect((await p1.pay({ requestId: 'cp2', url: `https://${HOST}/paid-2` })).reasons![0]).toBe('s8:journal_stopped:write_failed');
      expect(p1.signs).toHaveLength(1);
      p1.journal.close();
      // the journal is now ahead of (or equal to) its checkpoint: reopening accepts it, and the attempt stays released
      const p2 = proc(dir, ledger);
      expect(p2.state.intentForRequest('cp1')!.attempts.map((a) => a.status)).toEqual(['released']);
      expect((await p2.pay({ requestId: 'cp1' })).reasons![0]).toBe('s8:request_unresolved');
      expect(p2.signs).toHaveLength(0);
      expect(ledger.paid).toHaveLength(0);
    });
  }
});
