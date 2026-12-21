// S2 public test vectors (reference/s2-exact-svm/vectors.json), read through the strict JSON parser like any outside input.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseStrictJson } from '../src/strict-json.js';
import { verifyExactSvmPayment, type AssetRow } from '../src/svm-payment.js';

const file = new URL('../../../reference/s2-exact-svm/vectors.json', import.meta.url);
const v = parseStrictJson(readFileSync(file), { maxBytes: 1 << 20, maxDepth: 32, maxItems: 1 << 16, maxNumberToken: 64 }) as {
  network: string; wallet: string; assetTable: AssetRow[]; defaultRequirement: Record<string, unknown>; resource: Record<string, unknown>;
  mint: { owner: string; dataBase64: string };
  vectors: Array<{ name: string; transaction: string; requirement?: Record<string, unknown>; mintDataBase64?: string; mintOwner?: string; mintExists?: boolean; mintExecutable?: boolean; asset?: number; expect: string[] }>;
};

describe('S2 public vectors', () => {
  it('has both passing and failing cases', () => {
    expect(v.vectors.filter((x) => x.expect.length === 0).length).toBeGreaterThanOrEqual(5);
    expect(v.vectors.filter((x) => x.expect.length > 0).length).toBeGreaterThanOrEqual(20);
  });
  for (const c of v.vectors) {
    it(c.name, async () => {
      const requirement = c.requirement ?? v.defaultRequirement;
      const r = await verifyExactSvmPayment(
        { x402Version: 2, payload: { transaction: c.transaction }, accepted: requirement, resource: v.resource },
        { requirement, resource: v.resource }, v.assetTable,
        { wallet: v.wallet, allowedVersions: ['legacy', 'v0'], computeUnitLimit: 20000, computeUnitPrice: 1,
          mintState: { network: v.network, mint: v.assetTable[c.asset ?? 0].mint, exists: c.mintExists ?? true, owner: c.mintOwner ?? v.mint.owner, executable: c.mintExecutable ?? false, data: c.mintExists === false ? new Uint8Array() : new Uint8Array(Buffer.from(c.mintDataBase64 ?? v.mint.dataBase64, 'base64')) } },
      );
      expect(r.reasons).toEqual(c.expect);
      expect(r.ok).toBe(c.expect.length === 0);
    });
  }
});
