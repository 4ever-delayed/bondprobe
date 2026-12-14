// @bondprobe/pay-server rpcChain.loadTx: asks for version-1 transactions (some facilitators settle with them) and drops to 0 on older nodes.
import { describe, expect, it } from 'vitest';
import { rpcChain } from '@bondprobe/pay-server';
import { presentSignatures } from '@bondprobe/pay-server/x402';
import { Keypair } from '@solana/web3.js';

const V1_REFUSED = 'Transaction version (1) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": 1';
const tx = (version: number | 'legacy') => ({
  version, slot: 1, blockTime: 1,
  transaction: { signatures: ['S1'], message: { accountKeys: ['FEE', 'BUYER_ATA', 'SELLER_ATA'], header: {}, instructions: [], recentBlockhash: 'x', transactionConfig: {} } },
  meta: { err: null, preTokenBalances: [{ accountIndex: 2, mint: 'M', owner: 'SELLER', uiTokenAmount: { amount: '0' } }], postTokenBalances: [{ accountIndex: 2, mint: 'M', owner: 'SELLER', uiTokenAmount: { amount: '50000' } }] },
});
function node(answer: (v: number) => { result?: unknown; error?: { code: number; message: string } }) {
  const asked: number[] = [];
  const f = (async (_u: string, init: { body: string }) => {
    const b = JSON.parse(init.body) as { params: [string, { maxSupportedTransactionVersion: number }] };
    const v = b.params[1].maxSupportedTransactionVersion;
    asked.push(v);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer(v) }));
  }) as unknown as typeof fetch;
  return { f, asked };
}

describe('rpcChain.loadTx transaction versions', () => {
  it('reads a version-1 settlement (asks for maxSupportedTransactionVersion 1)', async () => {
    const n = node((v) => (v >= 1 ? { result: tx(1) } : { error: { code: -32015, message: V1_REFUSED } }));
    const t = await rpcChain('https://rpc.invalid', { fetchImpl: n.f }).loadTx('S1');
    expect(n.asked).toEqual([1]);
    expect(t?.err).toBe(false);
    expect(t?.postTokenBalances[0]).toMatchObject({ owner: 'SELLER', amount: '50000' });
  });
  it('drops to 0 once when the node refuses the parameter value, and stays there', async () => {
    const n = node((v) => (v === 1 ? { error: { code: -32602, message: 'Invalid params: invalid value for maxSupportedTransactionVersion' } } : { result: tx(0) }));
    const c = rpcChain('https://rpc.invalid', { fetchImpl: n.f });
    expect((await c.loadTx('S1'))?.signatures).toEqual(['S1']);
    expect((await c.loadTx('S1'))?.signatures).toEqual(['S1']);
    expect(n.asked).toEqual([1, 0, 0]);
  });
  it('does not retry other errors', async () => {
    const n = node(() => ({ error: { code: -32015, message: V1_REFUSED.replace('(1)', '(2)') } }));
    await expect(rpcChain('https://rpc.invalid', { fetchImpl: n.f }).loadTx('S1')).rejects.toThrow(/getTransaction: -32015/);
    expect(n.asked).toEqual([1]);
  });
});

describe('presentSignatures on version-1 transactions', () => {
  // SIMD-0385 layout (checked against two mainnet x402 settlements, 12-2026): 0x81, header (3), config mask (4), blockhash (32),
  // two counts, addresses, config values, instructions, then the signatures at the tail with no length prefix.
  const v1 = (sigs: Uint8Array[]) => {
    const body = new Uint8Array(42 + 4 * 32 + 20);
    body[0] = 0x81; body[1] = sigs.length; body[2] = 1; body[3] = 3; body[40] = 1; body[41] = 4;
    const out = new Uint8Array(body.length + sigs.length * 64);
    out.set(body); sigs.forEach((s, k) => out.set(s, body.length + k * 64));
    return Buffer.from(out).toString('base64');
  };
  it('reads the filled signatures from the tail and skips empty slots', () => {
    const a = Keypair.generate().secretKey.slice(0, 64);
    const legacy = Buffer.concat([Buffer.from([1]), Buffer.from(a), Buffer.alloc(40)]).toString('base64');
    const expected = presentSignatures(legacy);
    expect(expected).toHaveLength(1);
    expect(presentSignatures(v1([new Uint8Array(64), a]))).toEqual(expected);
  });
  it('returns nothing for a truncated version-1 transaction', () => {
    expect(presentSignatures(Buffer.from([0x81, 2, 1, 3]).toString('base64'))).toEqual([]);
  });
});
