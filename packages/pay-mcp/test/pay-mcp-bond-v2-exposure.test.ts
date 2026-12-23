// bond_v2_exposure against a mock RPC: 10+ fixed chain states (open, past M, marked, arbiter window, settled, short vault,
// frozen, closed, address reuse, no clock, stale slot, wrong network, upgradeable program, finalized mismatch, extensions).
import { getAddressEncoder, type Address } from '@solana/kit';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import * as client from '@bondprobe/bond-client/v2';
import {
  bondV2Exposure, CLOCK_SYSVAR, GENESIS, LOADER_UPGRADEABLE, programDataAddress, TOKEN_PROGRAM, TOKEN_2022_PROGRAM,
  type ExposureDeps, type RawAccount,
} from '@bondprobe/pay-mcp/bond-v2-exposure';
import { dealPdaV2, vaultPdaV2 } from '@bondprobe/pay-mcp/bond-v2-tx';
import { ataOf } from '@bondprobe/pay-mcp/bond-tx';

const PROGRAM = client.BOND_V2_PROGRAM_ID.toBase58();
const NET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const T0 = 1_800_000_000n;
const H = 3_600n, DAY = 86_400n;
const k = () => Keypair.generate().publicKey.toBase58();
const ab = (a: string) => Uint8Array.from(getAddressEncoder().encode(a as Address));

interface DealOpts { state?: number; markedAt?: bigint; outcome?: number; owedSeller?: bigint; owedBuyer?: bigint; buyerClaimed?: boolean; arbiter?: string; seq?: bigint }
function dealBytes(p: { seller: string; buyer: string; mint: string; nonce: bigint; sellerPayout: string; buyerPayout: string }, o: DealOpts = {}) {
  const b = Buffer.alloc(450);
  Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(b);
  b[8] = 2;
  Buffer.from(ab(p.seller)).copy(b, 9); Buffer.from(ab(p.buyer)).copy(b, 41); Buffer.from(ab(p.mint)).copy(b, 73);
  if (o.arbiter) Buffer.from(ab(o.arbiter)).copy(b, 105);
  Buffer.from(ab(p.seller)).copy(b, 137); Buffer.from(ab(p.sellerPayout)).copy(b, 169); Buffer.from(ab(p.buyerPayout)).copy(b, 201);
  b.writeBigUInt64LE(o.seq ?? 7n, 233); b.writeBigUInt64LE(p.nonce, 241);
  b.writeBigUInt64LE(100n, 249); b.writeBigUInt64LE(10n, 257); b.writeBigUInt64LE(40n, 265);
  b.writeBigInt64LE(T0 + DAY, 273); b.writeBigInt64LE(H, 281); b.writeBigInt64LE(DAY, 289); b.writeBigInt64LE(o.arbiter ? DAY : 0n, 297);
  b.writeUInt16LE(2_500, 305); b.writeBigInt64LE(T0, 307); b.writeBigInt64LE(o.markedAt ?? 0n, 315);
  b[331] = o.state ?? 1; b[332] = o.outcome ?? 0;
  b.writeBigUInt64LE(o.owedSeller ?? 0n, 333); b.writeBigUInt64LE(o.owedBuyer ?? 0n, 341);
  b[349] = 0; b[350] = o.buyerClaimed ? 1 : 0;
  return new Uint8Array(b);
}
function tokenAcct(mint: string, owner: string, amount: bigint, state = 1, ext?: number[]) {
  const b = Buffer.alloc(ext ? 166 + ext.length * 4 : 165);
  Buffer.from(ab(mint)).copy(b, 0); Buffer.from(ab(owner)).copy(b, 32); b.writeBigUInt64LE(amount, 64); b[108] = state;
  if (ext) { b[165] = 2; ext.forEach((t, i) => { b.writeUInt16LE(t, 166 + i * 4); b.writeUInt16LE(0, 168 + i * 4); }); }
  return new Uint8Array(b);
}
function mintAcct(freeze: boolean) {
  const b = Buffer.alloc(82); b[44] = 6; b[45] = 1; b.writeUInt32LE(freeze ? 1 : 0, 46); return new Uint8Array(b);
}
const clock = (t: bigint) => { const b = Buffer.alloc(40); b.writeBigInt64LE(t, 32); return new Uint8Array(b); };
const programAcct = (pd: string): RawAccount => { const b = Buffer.alloc(36); b.writeUInt32LE(2, 0); Buffer.from(ab(pd)).copy(b, 4); return { owner: LOADER_UPGRADEABLE, executable: true, data: new Uint8Array(b) }; };
const programData = (authority: boolean): RawAccount => { const b = Buffer.alloc(45 + 32); b.writeUInt32LE(3, 0); b[12] = authority ? 1 : 0; return { owner: LOADER_UPGRADEABLE, executable: false, data: new Uint8Array(b) }; };

interface World {
  accounts: Map<string, RawAccount>; finalized?: Map<string, RawAccount>; slot?: number; latest?: number; genesis?: string;
  mutateAfterFirst?: (m: Map<string, RawAccount>) => void; others?: { address: string; data: Uint8Array }[];
}
function rpcOf(w: World): ExposureDeps['rpc'] {
  let calls = 0;
  return {
    async genesisHash() { return w.genesis ?? GENESIS[NET]; },
    async latestSlot() { return w.latest ?? 1_000; },
    async accounts(addrs, commitment) {
      const src = commitment === 'finalized' && w.finalized ? w.finalized : w.accounts;
      if (commitment === 'confirmed' && addrs.length > 1 && calls++ === 0 && w.mutateAfterFirst) w.mutateAfterFirst(w.accounts);
      return { slot: w.slot ?? 1_000, value: addrs.map((a) => src.get(a) ?? null) };
    },
    ...(w.others ? { async dealsOfBuyer() { return w.others!; } } : {}),
  };
}

async function setup(o: DealOpts = {}, extra: { now?: bigint | null; vault?: bigint; vaultState?: number; payoutState?: number; payoutMissing?: boolean; freeze?: boolean; authority?: boolean; payoutExt?: number[]; token2022?: boolean } = {}) {
  const seller = k(), buyer = k(), mint = k(), nonce = 42n;
  const tp = extra.token2022 ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
  const sellerPayout = await ataOf(seller, mint, tp), buyerPayout = await ataOf(buyer, mint, tp);
  const deal = await dealPdaV2(PROGRAM, seller, buyer, nonce);
  const vault = await vaultPdaV2(PROGRAM, deal);
  const pd = await programDataAddress(PROGRAM);
  const m = new Map<string, RawAccount>();
  const acc = (owner: string, data: Uint8Array, executable = false): RawAccount => ({ owner, data, executable });
  const p = { seller, buyer, mint, nonce, sellerPayout, buyerPayout };
  m.set(deal, acc(PROGRAM, dealBytes(p, o)));
  m.set(vault, acc(tp, tokenAcct(mint, deal, extra.vault ?? 50n, extra.vaultState ?? 1)));
  if (!extra.payoutMissing) m.set(buyerPayout, acc(tp, tokenAcct(mint, buyer, 0n, extra.payoutState ?? 1, extra.payoutExt)));
  m.set(sellerPayout, acc(tp, tokenAcct(mint, seller, 0n)));
  m.set(mint, acc(tp, mintAcct(extra.freeze ?? false)));
  if (extra.now !== null) m.set(CLOCK_SYSVAR, acc('Sysvar1111111111111111111111111111111111111', clock(extra.now ?? T0 + H)));
  m.set(PROGRAM, programAcct(pd));
  m.set(pd, programData(extra.authority ?? false));
  return { deal, p, m, pd, vault };
}
const deps = (w: World, wallet: string | null = null): ExposureDeps => ({ rpc: rpcOf(w), v2Program: PROGRAM, network: NET, wallet });
type R = Awaited<ReturnType<typeof bondV2Exposure>> & Record<string, any>;
const run = async (w: World, deal: string, wallet: string | null = null) => (await bondV2Exposure(deps(w, wallet), deal)) as R;
const path = (r: R, o: string) => r.paths.find((x: { outcome: string }) => x.outcome === o);

describe('bond_v2_exposure (mock RPC)', () => {
  it('derives the published ProgramData address for the deployed program', async () => {
    expect((await programDataAddress(PROGRAM)).startsWith('7VmjJPMQ')).toBe(true);
  });

  it('1 open deal: paths, binding, provisional, role, reference concurrency', async () => {
    const { deal, m, p } = await setup();
    const r = await run({ accounts: m, others: [] }, deal, p.buyer);
    expect(r.result).toBe('ok');
    expect(r.role).toBe('buyer');
    expect(r.status).toBe('provisional');
    expect(r.deployment.verified).toBe(true);
    expect(r.binding).toMatchObject({ network: NET, program: PROGRAM, deal, mint: p.mint, seq: '7', slot: 1_000, clock: String(T0 + H) });
    expect(r.binding.rules).toMatch(/^[0-9a-f]{64}$/);
    expect(path(r, 'SellerDefault').recovery.D.recognized).toBe('40');
    expect(r.concurrent).toMatchObject({ otherUnsettledDeals: 0, includesThisDeal: false });
  });

  it('2 open deal past M: SellerDefault now', async () => {
    const { deal, m } = await setup({}, { now: T0 + DAY + H + 1n });
    const r = await run({ accounts: m }, deal);
    expect(path(r, 'SellerDefault').window).toBe('now');
    expect(r.concurrent).toHaveProperty('unavailable');
  });

  it('3 marked deal with arbiter inside (A, R]: Arbitrated executable now, worst point 0', async () => {
    const { deal, m } = await setup({ state: 2, markedAt: T0 + 10n, arbiter: k() }, { now: T0 + 2n * DAY + 5n });
    const r = await run({ accounts: m }, deal);
    expect(path(r, 'Arbitrated')).toMatchObject({ window: 'now', decidedToBuyer: '0' });
  });

  it('4 settled deal, buyer unclaimed: recognized future recovery', async () => {
    const { deal, m } = await setup({ state: 3, outcome: 2, owedSeller: 0n, owedBuyer: 50n }, { vault: 50n });
    const r = await run({ accounts: m, finalized: new Map(m) }, deal);
    expect(r.status).toBe('settlementFinal');
    expect(r.settled).toMatchObject({ recognizedFutureRecovery: '50', claimableNow: '50' });
    expect(r.settled.pastReceipt).toHaveProperty('unavailable');
  });

  it('5 short vault: pro-rata allocation', async () => {
    const { deal, m } = await setup({}, { vault: 25n, now: T0 + DAY + H + 1n });
    expect(path(await run({ accounts: m }, deal), 'SellerDefault').allocatedToBuyer).toBe('25');
  });

  it('6 frozen vault or payout, closed payout, freeze authority, unknown extension: nothing recognized', async () => {
    for (const x of [{ vaultState: 2 }, { payoutState: 2 }, { payoutMissing: true }, { freeze: true }, { payoutExt: [8], token2022: true }]) {
      const { deal, m } = await setup({}, { ...x, now: T0 + DAY + H + 1n });
      const r = await run({ accounts: m }, deal);
      expect(r.receivable.status, JSON.stringify(x)).not.toBe('pass');
      expect(path(r, 'SellerDefault').recovery.D.recognized).toBe('0');
    }
  });

  it('6b ImmutableOwner on a Token-2022 payout still passes', async () => {
    const { deal, m } = await setup({}, { payoutExt: [7], token2022: true });
    expect((await run({ accounts: m }, deal)).receivable.status).toBe('pass');
  });

  it('7 deal changes between the first read and the batch (reuse with another seq): no result', async () => {
    const { deal, m, p } = await setup();
    const r = await run({ accounts: m, mutateAfterFirst: (mm) => mm.set(deal, { owner: PROGRAM, executable: false, data: dealBytes(p, { seq: 8n }) }) }, deal);
    expect(r.result).toBe('unavailable');
  });

  it('8 no clock: no time-dependent result', async () => {
    const { deal, m } = await setup({}, { now: null });
    const r = await run({ accounts: m }, deal);
    expect(r.paths).toEqual([]);
    expect(r.expiresAt).toBeNull();
  });

  it('9 stale slot, wrong network, missing response entries: unavailable', async () => {
    const { deal, m } = await setup();
    expect((await run({ accounts: m, slot: 100, latest: 251 }, deal)).result).toBe('unavailable');
    expect((await run({ accounts: m, slot: 100, latest: 250 }, deal)).result).toBe('ok');
    expect((await run({ accounts: m, genesis: 'x' }, deal)).result).toBe('unavailable');
    expect((await run({ accounts: m, slot: 100, latest: 99 }, deal)).result).toBe('unavailable');
  });

  it('9b missing vault is not a zero balance: unavailable', async () => {
    const { deal, m, vault } = await setup();
    m.delete(vault);
    expect((await run({ accounts: m }, deal)).result).toBe('unavailable');
  });

  it('9c another program id or network is never reported as the verified deployment', async () => {
    const { deal, m } = await setup();
    const r = (await bondV2Exposure({ ...deps({ accounts: m }), network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' }, deal)) as R;
    // devnet genesis differs from the mock's mainnet genesis: refused before any figure
    expect(r.result).toBe('unavailable');
  });

  it('10 upgradeable program (authority set) or wrong ProgramData: not verified, nothing recognized', async () => {
    const { deal, m } = await setup({}, { authority: true, now: T0 + DAY + H + 1n });
    const r = await run({ accounts: m }, deal);
    expect(r.deployment.verified).toBe(false);
    expect(r.paths).toEqual([]);
    const s2 = await setup({}, { now: T0 + DAY + H + 1n });
    s2.m.set(PROGRAM, programAcct(k()));
    expect((await run({ accounts: s2.m }, s2.deal)).deployment.verified).toBe(false);
  });

  it('11 finalized re-read differs: provisional', async () => {
    const { deal, m, p } = await setup({ state: 3, outcome: 2, owedBuyer: 50n });
    const fin = new Map(m);
    fin.set(deal, { owner: PROGRAM, executable: false, data: dealBytes(p, { state: 2, markedAt: T0 + 10n }) });
    expect((await run({ accounts: m, finalized: fin }, deal)).status).toBe('provisional');
  });

  it('12 not a Bond v2 deal, or an address that does not match seller/buyer/nonce: refused', async () => {
    const { m, p } = await setup();
    expect((await run({ accounts: m }, k())).result).toBe('refused');
    const other = k();
    m.set(other, { owner: PROGRAM, executable: false, data: dealBytes(p) });
    expect((await run({ accounts: m }, other)).result).toBe('refused');
  });

  it('13 an unsettled deal that says the buyer claimed: no result', async () => {
    const { deal, m } = await setup({ buyerClaimed: true });
    expect((await run({ accounts: m }, deal)).result).toBe('unavailable');
  });

  it('14 concurrent: counts other unsettled deals of the same buyer and mint only', async () => {
    const { deal, m, p } = await setup();
    const others = [
      { address: k(), data: dealBytes(p) },
      { address: k(), data: dealBytes(p, { state: 3 }) },
      { address: k(), data: dealBytes({ ...p, mint: k() }) },
      { address: deal, data: dealBytes(p) },
    ];
    expect((await run({ accounts: m, others }, deal)).concurrent).toMatchObject({ otherUnsettledDeals: 1, theirLocked: '50', theirBuyerDeposits: '40' });
  });

  it('15 PREQ deal: one disclosure line, same numbers', async () => {
    const { deal, m, p } = await setup({}, { now: T0 + DAY + H + 1n });
    const a = (await bondV2Exposure({ ...deps({ accounts: m }), preqMint: p.mint }, deal)) as R;
    const b = (await bondV2Exposure({ ...deps({ accounts: m }), preqMint: k() }, deal)) as R;
    expect(a.assetDisclosure).toBeTruthy();
    expect(b.assetDisclosure).toBeUndefined();
    expect(a.paths).toEqual(b.paths);
  });

  it('never reads more than the stated accounts and never signs (read-only interface)', async () => {
    const { deal, m } = await setup();
    const seen: string[][] = [];
    const base = rpcOf({ accounts: m });
    const r = await bondV2Exposure({ rpc: { ...base, accounts: async (a, c) => { seen.push(a); return base.accounts(a, c); } }, v2Program: PROGRAM, network: NET, wallet: null }, deal);
    expect((r as R).result).toBe('ok');
    expect(seen.map((x) => x.length)).toEqual([1, 1, 9, 1]);
  });
});
