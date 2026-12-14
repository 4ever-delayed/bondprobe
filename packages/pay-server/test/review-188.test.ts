// 188: corrections to the 185/186 security fixes found by a review of those fixes (no new rule is loosened).
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rpcEvmChain } from '@bondprobe/pay-server/evm';
import { ledgerClaim, memoryX402Ledger } from '@bondprobe/pay-server';
import { admissionGate, memoryBondStore } from '@bondprobe/pay-server/bond';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';

const ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', FROM = '0x' + '1'.repeat(40), TO = '0x' + '2'.repeat(40);
const NONCE = '0x' + 'ab'.repeat(32);
const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function rpc(o: { logs: 'fail' | 'none' | 'removed' | 'ok'; used?: boolean }) {
  const ranges: string[] = [];
  const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const b = JSON.parse(String(init!.body)) as { method: string; params: { fromBlock?: string; toBlock?: string }[] };
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    if (b.method === 'eth_call') return ok('0x' + ((o.used ?? true) ? '1' : '0').padStart(64, '0'));
    if (b.method === 'eth_blockNumber') return ok('0x100000');
    if (b.method === 'eth_getLogs') {
      ranges.push(`${b.params[0].fromBlock}-${b.params[0].toBlock}`);
      if (o.logs === 'fail') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'block range too large' } }));
      if (o.logs === 'none') return ok([]);
      return ok([{ transactionHash: '0xaa', removed: o.logs === 'removed' }]);
    }
    if (b.method === 'eth_getTransactionReceipt') return ok({ status: '0x1', logs: [{ address: ASSET, topics: [TRANSFER, pad(FROM), pad(TO)], data: '0x' + (10_000).toString(16).padStart(64, '0') }] });
    throw new Error(b.method);
  }) as typeof fetch;
  return { f, ranges };
}

describe('188 Base payment check', () => {
  it('searches back in windows of at most 500 blocks', async () => {
    const r = rpc({ logs: 'none' });
    expect(await rpcEvmChain('http://rpc', r.f).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBeNull();
    expect(r.ranges.length).toBeGreaterThan(1);
    for (const x of r.ranges) { const [a, b] = x.split('-').map((h) => BigInt(h)); expect(b - a + 1n).toBeLessThanOrEqual(500n); }
  });
  it('an RPC that cannot search logs falls back to "nonce used"; removed logs are ignored', async () => {
    expect(await rpcEvmChain('http://rpc', rpc({ logs: 'fail' }).f).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(true);
    expect(await rpcEvmChain('http://rpc', rpc({ logs: 'removed' }).f).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBeNull();
    expect(await rpcEvmChain('http://rpc', rpc({ logs: 'ok' }).f).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(true);
  });
});

describe('188 a settlement seen on chain stays with the payment', () => {
  it('markSettleUnknown keeps the transaction and the next claim returns it', async () => {
    const l = memoryX402Ledger();
    await l.claim('k', 1);
    await l.markSettleUnknown('k', 1, 'TXSIG');
    expect(await l.claim('k', 999_999)).toEqual({ ok: true, state: 'settle_unknown', since: 1, tx: 'TXSIG' });
    expect(ledgerClaim({ state: 'settle_unknown', at: 5 }, 6).result).toEqual({ ok: true, state: 'settle_unknown', since: 5 });
  });
});

describe('188 Bond admission is bounded', () => {
  it('a stuck admission times out and a long queue is refused', async () => {
    const admit = admissionGate(memoryBondStore(), { timeoutMs: 50, maxQueue: 2 });
    await expect(admit(() => new Promise(() => undefined))).rejects.toThrow(/busy/);
    const slow = () => admit(() => new Promise((r) => setTimeout(r, 30)));
    const all = await Promise.allSettled([slow(), slow(), slow()]);
    expect(all.filter((x) => x.status === 'rejected')).toHaveLength(1);
  });
});

describe('188 history', () => {
  it('fee-only records (amount 0) do not use up the daily payment count; an existing file becomes owner-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'h188-'));
    const path = join(dir, 'h.jsonl');
    writeFileSync(path, '', { mode: 0o644 });
    const h = jsonlHistory(path, () => ({ USDC: 'U', PREQ: '', A402: '' }) as never);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const at = new Date().toISOString();
    h.add({ at, url: 'bond:v2-settle:x', host: 'agent402-bond', network: 'n', mint: 'U', signed: true, result: 'paid', amount: '0' } as never);
    h.add({ at, url: 'https://a/x', host: 'a', network: 'n', mint: 'U', signed: true, result: 'paid', amount: '10000', payTo: 'P' } as never);
    expect(h.today().count).toBe(1);
  });
});
