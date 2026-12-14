// 185: fixes from the second external review (Codex Security scans A and B): atomic ledger claim, Base payment checked
// by the actual transfer, deal admission one at a time, schema checks on own properties and safe integers, quote pinning.
import { describe, expect, it } from 'vitest';
import { storageLedger, type LedgerStorage } from '@bondprobe/pay-server/route';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { ledgerClaim, type LedgerEntry } from '@bondprobe/pay-server';
import { rpcEvmChain } from '@bondprobe/pay-server/evm';
import { admissionGate, memoryBondStore } from '@bondprobe/pay-server/bond';
import { schemaProblems, matchesJobSchema } from '@bondprobe/bond-client/job-8183-core';
import { checkJobQuoteV2, JOB_PROTOCOL_V2, JOB_MAX_RESULT_V2, checkDeliveryV2 } from '@bondprobe/bond-client/job-v2';

const ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', FROM = '0x' + '1'.repeat(40), TO = '0x' + '2'.repeat(40), OTHER = '0x' + '3'.repeat(40);
const NONCE = '0x' + 'ab'.repeat(32);
const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

function evmRpc(transferTo: string, value: bigint, used = true) {
  return (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const b = JSON.parse(String(init!.body)) as { method: string };
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    if (b.method === 'eth_call') return ok('0x' + (used ? '1' : '0').padStart(64, '0'));
    if (b.method === 'eth_blockNumber') return ok('0x100000');
    if (b.method === 'eth_getLogs') return ok([{ transactionHash: '0xaa' }]);
    if (b.method === 'eth_getTransactionReceipt') return ok({ status: '0x1', logs: [{ address: ASSET, topics: [TRANSFER, pad(FROM), pad(transferTo)], data: '0x' + value.toString(16).padStart(64, '0') }] });
    throw new Error(b.method);
  }) as typeof fetch;
}

describe('185 Base: a used nonce is a payment only when it moved the price to us', () => {
  it('transfer to us of the exact amount → true; nonce spent on a transfer elsewhere → false; unused → false', async () => {
    expect(await rpcEvmChain('http://rpc', evmRpc(TO, 10_000n)).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(true);
    expect(await rpcEvmChain('http://rpc', evmRpc(OTHER, 10_000n)).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(false);
    expect(await rpcEvmChain('http://rpc', evmRpc(TO, 1n)).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(false);
    expect(await rpcEvmChain('http://rpc', evmRpc(TO, 10_000n, false)).authorizationPaid!(ASSET, FROM, NONCE, TO, '10000')).toBe(false);
  });
});

describe('185 ledger: the storage claim step is used when the storage offers it', () => {
  it('two claims of one payment at once: only one proceeds', async () => {
    const m = new Map<string, LedgerEntry>();
    let chain = Promise.resolve();
    const s: LedgerStorage = {
      get: async (k) => m.get(k), put: async (k, e) => { m.set(k, e); }, delete: async (k) => { m.delete(k); },
      claim: (k, now) => { const p = chain.then(() => { const r = ledgerClaim(m.get(k), now); m.set(k, r.next); return r.result; }); chain = p.then(() => undefined); return p; },
    };
    const l = storageLedger(s);
    const [a, b] = await Promise.all([l.claim('p', 1), l.claim('p', 1)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });
});

describe('185 Bond admission runs one request at a time', () => {
  it('concurrent admissions see each other', async () => {
    const admit = admissionGate(memoryBondStore());
    let count = 0, max = 0;
    const one = () => admit(async () => { count++; max = Math.max(max, count); await new Promise((r) => setTimeout(r, 10)); count--; });
    await Promise.all([one(), one(), one()]);
    expect(max).toBe(1);
  });
});

describe('185 schema checks (job-8183)', () => {
  it('inherited names do not satisfy required; unsafe integers never match; deep nesting is cut', () => {
    expect(schemaProblems({}, { type: 'object', required: ['toString'] })).toEqual(['$.toString is missing']);
    expect(matchesJobSchema('{"id":9007199254740993}', { type: 'object', properties: { id: { enum: [9007199254740992] } } }).join()).toMatch(/outside the safe range/);
    const deep = '['.repeat(50) + ']'.repeat(50);
    let schema: Record<string, unknown> = {}; for (let i = 0; i < 50; i++) schema = { type: 'array', items: schema };
    expect(matchesJobSchema(deep, schema as never).join()).toMatch(/nested too deeply/);
    expect(matchesJobSchema('x'.repeat(1_000_001), {})[0]).toMatch(/longer than/);
  });
});

describe('185 Bond v2 quote pinning and result size', () => {
  const addr = '11111111111111111111111111111111';
  const q = { protocol: JOB_PROTOCOL_V2, program: 'Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev', seller: addr, sellerPayout: addr, mint: addr, tokenProgram: addr,
    price: '1', sellerBond: '1', buyerDeposit: '0', deliverSeconds: '60', grace: '3600', reviewWindow: '3600', sellerShareBps: 0, arbiter: null, arbiterWindow: '0' };
  it('expect pins the program, mint and token program', () => {
    expect(checkJobQuoteV2(q, { program: q.program })).toEqual([]);
    expect(checkJobQuoteV2({ ...q, program: addr }, { program: q.program }).join()).toMatch(/not the expected program/);
    expect(checkJobQuoteV2(q, { mint: 'So11111111111111111111111111111111111111112' }).join()).toMatch(/not the expected mint/);
  });
  it('a result over the limit is refused before hashing', async () => {
    const r = await checkDeliveryV2({ delivery: { deal: 'd', status: 'ok', result: 'x'.repeat(JOB_MAX_RESULT_V2 + 1), outputHash: '0'.repeat(64), sellerSignature: '', markTx: null }, deal: 'd', seller: addr, jobHash: new Uint8Array(32), onChainOutputHash: new Uint8Array(32) });
    expect(r.join()).toMatch(/longer than/);
  });
});

describe('185 pay-mcp: a malformed confirmation threshold stops the server', () => {
  it('X402_CONFIRM_ABOVE_USD must be a number', () => {
    expect(() => policyFromEnv({ X402_CONFIRM_ABOVE_USD: 'abc' })).toThrow(/X402_CONFIRM_ABOVE_USD/);
    expect(() => policyFromEnv({ X402_CONFIRM_ABOVE_USD: '-1' })).toThrow(/X402_CONFIRM_ABOVE_USD/);
    expect(policyFromEnv({ X402_CONFIRM_ABOVE_USD: '0.5' }).confirmAboveUsd).toBe(0.5);
    expect(policyFromEnv({}).confirmAboveUsd).toBeNull();
  });
});
