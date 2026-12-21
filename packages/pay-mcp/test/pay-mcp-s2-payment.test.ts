// S2 public check verifyExactSvmPayment: envelope (§2-5), schedule A inputs, mint state and transaction together.
import { describe, expect, it } from 'vitest';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { checkUnsignedMessage, verifyExactSvmPayment, SVM_NETWORKS, type AssetRow, type TrustedContext } from '../src/svm-payment.js';
import { buildTx, feePayer, mintK, payTo, testKey, tokenMintBytes, wallet } from './helpers/s2-fixtures.js';

const NET = SVM_NETWORKS[1];
const requirement = () => ({ scheme: 'exact', network: NET, asset: mintK.pk, amount: '10000', payTo: payTo.pk, maxTimeoutSeconds: 60, extra: { feePayer: feePayer.pk } });
const table: AssetRow[] = [{ network: NET, mint: mintK.pk, tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] }];
const ctx = (o: Partial<TrustedContext> = {}): TrustedContext => ({
  wallet: wallet.pk, allowedVersions: ['legacy', 'v0'], computeUnitLimit: 20000, computeUnitPrice: 1,
  mintState: { network: NET, mint: mintK.pk, exists: true, owner: TOKEN_PROGRAM, executable: false, data: tokenMintBytes(6) }, ...o,
});
const resource = { url: 'https://seller.example/api', description: 'test' };
async function payload(o: Record<string, unknown> = {}) {
  return { x402Version: 2, payload: { transaction: await buildTx() }, accepted: requirement(), resource, ...o };
}
const approved = (o: Record<string, unknown> = {}) => ({ requirement: requirement(), resource, ...o });

describe('S2 verifyExactSvmPayment', () => {
  it('accepts the approved envelope; key order inside objects does not matter', async () => {
    expect(await verifyExactSvmPayment(await payload(), approved(), table, ctx())).toEqual({ ok: true, reasons: [] });
    const r = requirement(); const reordered = { extra: r.extra, payTo: r.payTo, maxTimeoutSeconds: 60, amount: r.amount, asset: r.asset, network: NET, scheme: 'exact' };
    expect((await verifyExactSvmPayment(await payload({ accepted: reordered }), approved(), table, ctx())).ok).toBe(true);
  });
  it('refuses envelope changes: extra key, payload key, accepted change, resource added/removed, unapproved extensions', async () => {
    expect((await verifyExactSvmPayment(await payload({ other: 1 }), approved(), table, ctx())).reasons).toEqual(['envelope_keys']);
    expect((await verifyExactSvmPayment(await payload({ payload: { transaction: await buildTx(), x: 1 } }), approved(), table, ctx())).reasons).toEqual(['payload_keys']);
    expect((await verifyExactSvmPayment(await payload({ accepted: { ...requirement(), maxTimeoutSeconds: 61 } }), approved(), table, ctx())).reasons).toEqual(['accepted_mismatch']);
    const { resource: _r, ...noRes } = await payload();
    expect((await verifyExactSvmPayment(noRes, approved(), table, ctx())).reasons).toEqual(['resource_mismatch']);
    expect((await verifyExactSvmPayment(await payload({ extensions: { bazaar: {} } }), approved(), table, ctx())).reasons).toEqual(['extensions_mismatch']);
    expect((await verifyExactSvmPayment(await payload({ x402Version: 1 }), approved(), table, ctx())).reasons).toEqual(['envelope_version']);
  });
  it('checks each input on its own, even when both sides carry the same bad value', async () => {
    const bad = { ...requirement(), maxTimeoutSeconds: 0 };
    expect((await verifyExactSvmPayment(await payload({ accepted: bad }), approved({ requirement: bad }), table, ctx())).reasons).toEqual(['requirement_invalid']);
    const split = { ...requirement(), extra: { feePayer: feePayer.pk, splits: null } };
    expect((await verifyExactSvmPayment(await payload({ accepted: split }), approved({ requirement: split }), table, ctx())).reasons).toEqual(['requirement_invalid']);
    const self = { ...requirement(), payTo: wallet.pk };
    expect((await verifyExactSvmPayment(await payload({ accepted: self }), approved({ requirement: self }), table, ctx())).reasons).toEqual(['self_payment']);
    const fp = { ...requirement(), extra: { feePayer: wallet.pk } };
    expect((await verifyExactSvmPayment(await payload({ accepted: fp }), approved({ requirement: fp }), table, ctx())).reasons).toEqual(['fee_payer_is_wallet']);
    const unreg = { ...requirement(), asset: testKey(30).pk };
    expect((await verifyExactSvmPayment(await payload({ accepted: unreg }), approved({ requirement: unreg }), table, ctx())).reasons).toEqual(['asset_unregistered']);
  });
  it('refuses trusted settings that try to relax fixed rules, and duplicate asset table rows', async () => {
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ computeUnitLimit: 20001 }))).reasons).toEqual(['trusted_context']);
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ computeUnitPrice: 2 }))).reasons).toEqual(['trusted_context']);
    expect((await verifyExactSvmPayment(await payload(), approved(), [...table, { ...table[0] }], ctx())).reasons).toEqual(['asset_table']);
  });
  it('refuses a mint state read for another network or mint, and a mint that does not match the table', async () => {
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ mintState: { ...ctx().mintState, network: SVM_NETWORKS[0] } }))).reasons).toEqual(['mint_query_mismatch']);
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ mintState: { ...ctx().mintState, data: tokenMintBytes(9) } }))).reasons).toEqual(['mint_decimals']);
  });
  it('R4b A1: reads each input once; a getter cannot show one requirement to the checks and another to the transaction check', async () => {
    let reads = 0;
    const r1 = requirement(), r2 = { ...requirement(), amount: '20000' };
    const tricky = { get requirement() { reads++; return reads === 1 ? r1 : r2; }, resource };
    expect(await verifyExactSvmPayment(await payload(), tricky, table, ctx())).toEqual({ ok: false, reasons: ['approved_shape'] });
    const pl = await payload();
    const trickyPayload = new Proxy(pl, {});
    expect(await verifyExactSvmPayment(trickyPayload, approved(), table, ctx())).toEqual({ ok: false, reasons: ['envelope_keys'] });
  });
  it('R4b B3/B5/B6: malformed trusted settings and tables are refused without throwing; inherited keys do not count', async () => {
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ computeUnitPrice: 'x' as unknown as number }))).reasons).toEqual(['trusted_context']);
    const holes: AssetRow[] = []; holes.length = 1;
    expect((await verifyExactSvmPayment(await payload(), approved(), holes, ctx())).reasons).toEqual(['asset_table']);
    expect((await verifyExactSvmPayment(await payload(), approved(), [null as unknown as AssetRow], ctx())).reasons).toEqual(['asset_table']);
    expect((await verifyExactSvmPayment(await payload({ payload: { x: 1 } }), approved(), table, ctx())).reasons).toEqual(['payload_keys']);
  });
  it('R4b v2: the unsigned message is copied once as genuine bytes; proxies, swapped prototypes and shared memory are refused', async () => {
    const msg = Uint8Array.from(Buffer.from(await buildTx(), 'base64').subarray(1 + 128));
    expect(await checkUnsignedMessage(msg, approved(), table, wallet.pk)).toEqual([]);
    const u16 = new Uint16Array(msg.length); Object.setPrototypeOf(u16, Uint8Array.prototype);
    const shared = new Uint8Array(new SharedArrayBuffer(msg.length)); shared.set(msg);
    for (const bad of [new Proxy(msg, {}), u16, shared]) expect(await checkUnsignedMessage(bad as Uint8Array, approved(), table, wallet.pk)).toEqual(['approved_shape']);
  });
  it('R4b v2: an extra array property cannot make up for a hole', async () => {
    const a = Object.assign(new Array(1), { extra: true }) as unknown as Array<'legacy' | 'v0'>;
    expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ allowedVersions: a }))).reasons).toEqual(['trusted_context']);
  });
  it('the mint state is read once and type-checked; its bytes must be genuine', async () => {
    const good = ctx().mintState;
    const u16 = new Uint16Array(41); Object.setPrototypeOf(u16, Uint8Array.prototype);
    for (const ms of [{ ...good, exists: 'yes' }, { ...good, data: u16 }, { ...good, data: new Proxy(good.data, {}) }])
      expect((await verifyExactSvmPayment(await payload(), approved(), table, ctx({ mintState: ms as typeof good }))).reasons).toEqual(['trusted_context']);
  });
  it('passes transaction mismatches through as their own codes', async () => {
    expect((await verifyExactSvmPayment(await payload({ payload: { transaction: await buildTx({ amount: 10001n }) } }), approved(), table, ctx())).reasons).toEqual(['transfer_amount']);
  });
});
