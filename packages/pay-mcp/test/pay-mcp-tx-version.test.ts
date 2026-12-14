// @bondprobe/pay-mcp rpcReadTx (verify_receipt on chain): asks for version-1 transactions and drops to 0 on older nodes.
import { describe, expect, it } from 'vitest';
import { rpcReadTx } from '@bondprobe/pay-mcp/verify-receipt';

function node(answer: (v: number) => { result?: unknown; error?: { message: string } }) {
  const asked: number[] = [];
  const f = (async (_u: string, init: { body: string }) => {
    const v = (JSON.parse(init.body) as { params: [string, { maxSupportedTransactionVersion: number }] }).params[1].maxSupportedTransactionVersion;
    asked.push(v);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer(v) }));
  }) as unknown as typeof fetch;
  return { f, asked };
}
const t = { version: 1, meta: { err: null, preTokenBalances: [], postTokenBalances: [] }, transaction: { signatures: ['S1'], message: { accountKeys: [] } } };

describe('rpcReadTx transaction versions', () => {
  it('asks for version 1 and returns a version-1 transaction', async () => {
    const n = node((v) => (v >= 1 ? { result: t } : { error: { message: 'Transaction version (1) is not supported by the requesting client.' } }));
    expect(await rpcReadTx('https://rpc.invalid', n.f)('S1')).toMatchObject({ version: 1 });
    expect(n.asked).toEqual([1]);
  });
  it('drops to 0 when the node refuses the parameter value', async () => {
    const n = node((v) => (v === 1 ? { error: { message: 'Invalid params: maxSupportedTransactionVersion' } } : { result: { ...t, version: 0 } }));
    const read = rpcReadTx('https://rpc.invalid', n.f);
    await read('S1'); await read('S1');
    expect(n.asked).toEqual([1, 0, 0]);
  });
  it('a transaction newer than 1 is still an error, with the RPC address hidden', async () => {
    const n = node(() => ({ error: { message: 'Transaction version (2) is not supported, see https://rpc.example/key' } }));
    await expect(rpcReadTx('https://rpc.invalid', n.f)('S1')).rejects.toThrow(/version \(2\).*\[address\]/);
    expect(n.asked).toEqual([1]);
  });
});
