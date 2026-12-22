// S8 runtime: env switch, RPC network check, blockhash source, journal opening (fail closed).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { jsonRpc, latestBlockhashFrom, openS8, paymentJournalFromEnv, rpcServesNetwork } from '../src/s8-runtime.js';
import { NETWORKS } from '../src/policy.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const BH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
function fakeRpc(results: Record<string, unknown>): typeof fetch {
  return (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const j = JSON.parse(String(init!.body));
    const r = results[j.method];
    return new Response(JSON.stringify(r === undefined ? { jsonrpc: '2.0', id: 1, error: { code: -1 } } : { jsonrpc: '2.0', id: 1, result: r }), { status: 200 });
  }) as typeof fetch;
}

describe('S8 runtime', () => {
  it('X402_PAYMENT_JOURNAL: off by default, on/off only', () => {
    expect(paymentJournalFromEnv({})).toBe(false);
    expect(paymentJournalFromEnv({ X402_PAYMENT_JOURNAL: 'off' })).toBe(false);
    expect(paymentJournalFromEnv({ X402_PAYMENT_JOURNAL: 'ON' })).toBe(true);
    expect(() => paymentJournalFromEnv({ X402_PAYMENT_JOURNAL: 'yes' })).toThrow();
  });
  it('the RPC must serve the approved network (genesis hash)', async () => {
    expect(await rpcServesNetwork(jsonRpc('http://rpc', fakeRpc({ getGenesisHash: DEVNET_GENESIS })), NETWORKS.devnet)).toBe(true);
    expect(await rpcServesNetwork(jsonRpc('http://rpc', fakeRpc({ getGenesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' })), NETWORKS.devnet)).toBe(false);
    expect(await rpcServesNetwork(jsonRpc('http://rpc', fakeRpc({})), NETWORKS.devnet)).toBe(false);
  });
  it('blockhash source: confirmed commitment, expiry height and slot; malformed answers throw', async () => {
    let params: unknown;
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => { params = JSON.parse(String(init!.body)).params; return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { context: { slot: 7 }, value: { blockhash: BH, lastValidBlockHeight: 9 } } })); }) as typeof fetch;
    expect(await latestBlockhashFrom(jsonRpc('http://rpc', f))()).toEqual({ blockhash: BH, lastValidBlockHeight: 9, slot: 7 });
    expect(params).toEqual([{ commitment: 'confirmed' }]);
    await expect(latestBlockhashFrom(jsonRpc('http://rpc', fakeRpc({ getLatestBlockhash: { value: {} } })))()).rejects.toThrow();
    // a blockhash that is not base58 of exactly 32 bytes is a malformed answer
    for (const [lvbh, slot] of [[-1, 7], [9, -1]]) {
      await expect(latestBlockhashFrom(jsonRpc('http://rpc', fakeRpc({ getLatestBlockhash: { context: { slot }, value: { blockhash: BH, lastValidBlockHeight: lvbh } } })))()).rejects.toThrow('rpc_shape');
    }
    for (const bad of ['B', 'z'.repeat(32), 'z'.repeat(44), '0'.repeat(44)]) {
      await expect(latestBlockhashFrom(jsonRpc('http://rpc', fakeRpc({ getLatestBlockhash: { context: { slot: 7 }, value: { blockhash: bad, lastValidBlockHeight: 9 } } })))()).rejects.toThrow('rpc_shape');
    }
  });
  it('opens the journal when the network matches; reports why payments stay off otherwise', async () => {
    const root = mkdtempSync(join(tmpdir(), 's8rt-')); dirs.push(root);
    const ok = await openS8({ tokenProgramOf: () => null, rpcUrl: 'http://rpc', network: NETWORKS.devnet, dir: join(root, 'j'), storeDir: join(root, 's'), f: fakeRpc({ getGenesisHash: DEVNET_GENESIS }) });
    expect('state' in ok).toBe(true);
    const wrongNet = await openS8({ tokenProgramOf: () => null, rpcUrl: 'http://rpc', network: NETWORKS.mainnet, dir: join(root, 'j2'), storeDir: join(root, 's2'), f: fakeRpc({ getGenesisHash: DEVNET_GENESIS }) });
    expect(wrongNet).toEqual({ off: 'rpc_network_mismatch_or_unreachable' });
    // second open of the same journal while the first holds it → lock_held
    const again = await openS8({ tokenProgramOf: () => null, rpcUrl: 'http://rpc', network: NETWORKS.devnet, dir: join(root, 'j'), storeDir: join(root, 's'), f: fakeRpc({ getGenesisHash: DEVNET_GENESIS }) });
    expect(again).toEqual({ off: 'lock_held' });
    // close() releases the lock: the next open succeeds (no lock_stale after a normal shutdown)
    if ('close' in ok) ok.close();
    const reopened = await openS8({ tokenProgramOf: () => null, rpcUrl: 'http://rpc', network: NETWORKS.devnet, dir: join(root, 'j'), storeDir: join(root, 's'), f: fakeRpc({ getGenesisHash: DEVNET_GENESIS }) });
    expect('state' in reopened).toBe(true);
    if ('close' in reopened) reopened.close();
    writeFileSync(join(root, 'unused'), '');
  });
});
