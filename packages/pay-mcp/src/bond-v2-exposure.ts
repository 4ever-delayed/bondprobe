// bond_v2_exposure: read-only, display-only loss exposure for one Bond v2 deal. Never signs, sends or moves funds,
// and its result is not used by any other tool (no automatic approval or rejection).
//
// Reads (spec S1-a §2-1): genesis hash (separate call); the Deal; then ONE getMultipleAccounts batch with the Deal,
// vault, both payout accounts, the buyer's token account, the mint, the Clock sysvar, the program and its ProgramData,
// all from the same response slot; the Deal is re-checked against the first read; the slot must be within 150 of the
// latest; the Deal is read again at finalized. Whatever cannot be confirmed is reported as not recognized or unavailable.
import { getAddressDecoder, getProgramDerivedAddress, getAddressEncoder, type Address } from '@solana/kit';
import { exposureV2, type Check, type ExposureResult, type MintCheck, type TokenAccountCheck } from '@bondprobe/bond-client/v2-exposure';
import { RULES_BINDING_V2 } from '@bondprobe/bond-client/v2-binding';
import type { RuleOutcome } from '@bondprobe/bond-client/v2-rules';
import { ataOf, TOKEN_PROGRAM } from './bond-tx.js';
import { TOKEN_2022_PROGRAM } from './bond-sign.js';
import { dealPdaV2, decodeDealV2, vaultPdaV2, type DealV2 } from './bond-v2-tx.js';

export const LOADER_UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const CLOCK_SYSVAR = 'SysvarC1ock11111111111111111111111111111111';
export { TOKEN_2022_PROGRAM } from './bond-sign.js';
export { TOKEN_PROGRAM } from './bond-tx.js';
export const GENESIS = {
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
} as Record<string, string>;
export const MAX_SLOT_LAG = 150;
/** The one deployment the verified-build record describes (mainnet). Any other program or network is not verified. */
export const VERIFIED_DEPLOYMENT = {
  network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  program: 'Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev',
  programData: '7VmjJPMQXLrGGQhiAewCHpHiJkdBvJLHKdgSt3LptvCM',
} as const;
/** Public verified-build record for the deployed bytes (shown, not re-downloaded: the upgrade authority is none). */
export const VERIFIED_BUILD = 'Verify build #5, code sha256 a87a1830…aa739';
export const OUTCOME_NAMES: RuleOutcome[] = ['Accepted', 'Unconfirmed', 'SellerDefault', 'Cancelled', 'Agreed', 'Arbitrated', 'Released'];

export interface RawAccount { owner: string; data: Uint8Array; executable: boolean }
export interface ExposureRpc {
  genesisHash(): Promise<string>;
  /** getMultipleAccounts at a commitment; returns the response context slot */
  accounts(addresses: string[], commitment: 'confirmed' | 'finalized'): Promise<{ slot: number; value: (RawAccount | null)[] }>;
  latestSlot(): Promise<number>;
  /** Bond v2 Deal accounts whose buyer is `buyer` (reference only; may be unsupported by the RPC) */
  dealsOfBuyer?(program: string, buyer: string): Promise<{ address: string; data: Uint8Array }[]>;
}
export interface ExposureDeps {
  rpc: ExposureRpc;
  v2Program: string;
  network: string;
  wallet: string | null;
  /** mint address of the operator-related asset, for the disclosure line */
  preqMint?: string;
}

const enc = getAddressEncoder();
const dec = getAddressDecoder();
const addr = (b: Uint8Array) => dec.decode(b) as string;
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export async function programDataAddress(program: string): Promise<string> {
  return (await getProgramDerivedAddress({ programAddress: LOADER_UPGRADEABLE as Address, seeds: [Uint8Array.from(enc.encode(program as Address))] }))[0] as string;
}

/** Upgradeable program account → ProgramData address, or null. */
export function programAccountTarget(a: RawAccount | null): string | null {
  if (!a || !a.executable || a.owner !== LOADER_UPGRADEABLE || a.data.length < 36) return null;
  const v = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  if (v.getUint32(0, true) !== 2) return null;
  return addr(a.data.subarray(4, 36));
}

/** ProgramData account with no upgrade authority. */
export function programDataFrozen(a: RawAccount | null): boolean {
  if (!a || a.owner !== LOADER_UPGRADEABLE || a.data.length < 45) return false;
  const v = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  return v.getUint32(0, true) === 3 && a.data[12] === 0;
}

/** Token-2022 extension types (TLV after byte 166 with the account type at byte 165). */
export function extensionTypes(data: Uint8Array, accountType: 1 | 2): number[] | null {
  if (data.length <= 165) return [];
  if (data[165] !== accountType) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: number[] = [];
  let i = 166;
  while (i + 4 <= data.length) {
    const t = v.getUint16(i, true);
    const len = v.getUint16(i + 2, true);
    if (t === 0) break; // uninitialized padding
    if (i + 4 + len > data.length) return null;
    out.push(t);
    i += 4 + len;
  }
  return out;
}

/** Account extensions that never block a transfer into or out of the account. */
const NEUTRAL_ACCOUNT_EXT = new Set([7 /* ImmutableOwner */]);

export interface TokenAccount { mint: string; owner: string; amount: bigint; state: number }
export function parseTokenAccount(a: RawAccount | null, tokenProgram: string): TokenAccount | null {
  if (!a || a.owner !== tokenProgram || a.data.length < 165) return null;
  const v = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  return { mint: addr(a.data.subarray(0, 32)), owner: addr(a.data.subarray(32, 64)), amount: v.getBigUint64(64, true), state: a.data[108] };
}

export function tokenAccountCheck(a: RawAccount | null, tokenProgram: string, mint: string, owner: string): TokenAccountCheck {
  const t = parseTokenAccount(a, tokenProgram);
  if (!t || t.state === 0 || t.mint !== mint) return { valid: a ? 'fail' : 'fail', owner: 'unknown', notFrozen: 'unknown', extensionsAllowTransfer: 'unknown' };
  const ext = extensionTypes(a!.data, 2);
  const extOk: Check = ext === null ? 'unknown' : ext.every((x) => NEUTRAL_ACCOUNT_EXT.has(x)) ? 'pass' : 'unknown';
  return { valid: 'pass', owner: t.owner === owner ? 'pass' : 'fail', notFrozen: t.state === 2 ? 'fail' : 'pass', extensionsAllowTransfer: extOk };
}

export function mintCheck(a: RawAccount | null, tokenProgram: string): MintCheck {
  if (!a || a.owner !== tokenProgram || a.data.length < 82 || a.data[45] !== 1) return { noFreezeAuthority: 'unknown', extensionsAllowed: 'unknown' };
  const v = new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength);
  const freeze = v.getUint32(46, true);
  const ext = extensionTypes(a.data, 1);
  return {
    noFreezeAuthority: freeze === 0 ? 'pass' : 'fail',
    // as the program's check_mint: only MetadataPointer (18) and TokenMetadata (19)
    extensionsAllowed: ext === null ? 'unknown' : ext.every((x) => x === 18 || x === 19) ? 'pass' : 'fail',
  };
}

export const SYSVAR_OWNER = 'Sysvar1111111111111111111111111111111111111';
export function clockTime(a: RawAccount | null): bigint | null {
  if (!a || a.owner !== SYSVAR_OWNER || a.data.length < 40) return null;
  return new DataView(a.data.buffer, a.data.byteOffset, a.data.byteLength).getBigInt64(32, true);
}

const refused = (reasons: string[]) => ({ result: 'refused' as const, reasons });
const unavailable = (reasons: string[]) => ({ result: 'unavailable' as const, reasons, recognized: 'none' as const });

export interface ExposureBinding {
  network: string; genesis: string; program: string; deal: string; mint: string; seq: string; wallet: string | null;
  slot: number; clock: string | null; rules: string; params: string;
}

export async function bondV2Exposure(d: ExposureDeps, deal: string) {
  // network
  let genesis: string;
  try { genesis = await d.rpc.genesisHash(); } catch { return unavailable(['genesis hash could not be read']); }
  const want = GENESIS[d.network];
  if (!want || genesis !== want) return unavailable([`RPC network does not match ${d.network}`]);

  // first read: find the related accounts
  let first: Awaited<ReturnType<ExposureRpc['accounts']>>;
  try { first = await d.rpc.accounts([deal], 'confirmed'); } catch { return unavailable(['the deal could not be read']); }
  const fa = first.value[0];
  if (!fa || fa.owner !== d.v2Program) return refused(['not a BondProbe Bond v2 deal (or already closed: closed deals are not rebuilt in this version)']);
  const f = decodeDealV2(fa.data);
  if (!f) return refused(['not a BondProbe Bond v2 deal account']);
  if (await dealPdaV2(d.v2Program, f.seller, f.buyer, f.nonce) !== deal) return refused(['the deal address does not match its seller, buyer and nonce']);
  const tokenProgram = await tokenProgramOf(d, f);
  if (!tokenProgram) return unavailable(['token program of the mint could not be determined']);
  const vault = await vaultPdaV2(d.v2Program, deal);
  const buyerToken = await ataOf(f.buyer, f.mint, tokenProgram);
  const pdata = await programDataAddress(d.v2Program);
  const keys = [deal, vault, f.buyerPayout, f.sellerPayout, buyerToken, f.mint, CLOCK_SYSVAR, d.v2Program, pdata];

  // one batch, one slot
  let batch: Awaited<ReturnType<ExposureRpc['accounts']>>;
  let latest: number;
  try {
    batch = await d.rpc.accounts(keys, 'confirmed');
    latest = await d.rpc.latestSlot();
  } catch { return unavailable(['account batch could not be read']); }
  if (batch.value.length !== keys.length) return unavailable(['incomplete RPC response']);
  if (!Number.isSafeInteger(batch.slot) || !Number.isSafeInteger(latest) || batch.slot < 0 || latest < batch.slot || latest - batch.slot > MAX_SLOT_LAG) {
    return unavailable([`state slot not within ${MAX_SLOT_LAG} slots of the latest`]);
  }
  const [dA, vA, bpA, spA, btA, mA, cA, pA, pdA] = batch.value;
  if (!dA || dA.owner !== d.v2Program) return unavailable(['the deal changed or closed between reads']);
  const s = decodeDealV2(dA.data);
  if (!s) return unavailable(['the deal could not be decoded']);
  for (const k of ['seller', 'buyer', 'nonce', 'mint', 'seq', 'buyerPayout', 'sellerPayout'] as const) {
    if (String(s[k]) !== String(f[k])) return unavailable(['the deal changed between reads (identity or payout accounts)']);
  }
  // An unsettled deal cannot have claims
  if (s.state !== 'Settled' && (s.buyerClaimed || s.sellerClaimed)) return unavailable(['inconsistent deal state']);

  // the vault must be readable: a missing or unparsable vault is not a zero balance
  const vt = parseTokenAccount(vA, tokenProgram);
  if (!vt) return unavailable(['the vault account could not be read']);
  // deployment: the recorded mainnet program, pointing at its recorded ProgramData, which has no upgrade authority
  const deploymentVerified = d.network === VERIFIED_DEPLOYMENT.network && d.v2Program === VERIFIED_DEPLOYMENT.program
    && pdata === VERIFIED_DEPLOYMENT.programData && programAccountTarget(pA) === pdata && programDataFrozen(pdA);

  // finalized re-read of the same deal
  let finalized = false;
  try {
    const fin = await d.rpc.accounts([deal], 'finalized');
    finalized = !!fin.value[0] && fin.value[0].owner === d.v2Program && eq(fin.value[0].data, dA.data);
  } catch { finalized = false; }

  const now = clockTime(cA);
  const bt = parseTokenAccount(btA, tokenProgram);
  const snapshot = {
    mode: 'live' as const,
    terms: {
      price: s.price, sellerBond: s.sellerBond, buyerDeposit: s.buyerDeposit, deliverBy: s.deliverBy, grace: s.grace,
      reviewWindow: s.reviewWindow, sellerShareBps: s.sellerShareBps, hasArbiter: s.arbiter !== null, arbiterWindow: s.arbiterWindow,
    },
    openedAt: s.openedAt, state: s.state, markedAt: s.markedAt,
    outcome: s.state === 'Settled' ? OUTCOME_NAMES[s.outcome] ?? null : null,
    owedSeller: s.owedSeller, owedBuyer: s.owedBuyer, sellerClaimed: s.sellerClaimed, buyerClaimed: s.buyerClaimed,
    vaultAmount: vt.amount,
    now, deploymentVerified, finalized,
    vault: tokenAccountCheck(vA, tokenProgram, s.mint, deal),
    buyerPayout: tokenAccountCheck(bpA, tokenProgram, s.mint, s.buyer),
    sellerPayout: tokenAccountCheck(spA, tokenProgram, s.mint, s.seller),
    mint: mintCheck(mA, tokenProgram),
    buyerTokenBalance: bt && bt.mint === s.mint && bt.owner === s.buyer ? bt.amount : null,
    buyerToken: tokenAccountCheck(btA, tokenProgram, s.mint, s.buyer),
    rulesBound: typeof RULES_BINDING_V2 === 'string' && /^[0-9a-f]{64}$/.test(RULES_BINDING_V2),
  };
  const r: ExposureResult = exposureV2(snapshot);
  const binding: ExposureBinding = {
    network: d.network, genesis, program: d.v2Program, deal, mint: s.mint, seq: s.seq.toString(), wallet: d.wallet,
    slot: batch.slot, clock: now === null ? null : now.toString(), rules: RULES_BINDING_V2, params: 's1a-1',
  };
  const concurrent = await concurrentOf(d, deal, s);
  const role = d.wallet === s.buyer ? 'buyer' : d.wallet === s.seller ? 'seller' : 'observer';
  return {
    result: 'ok' as const, deal, role, binding, ...r,
    deployment: { verified: deploymentVerified, record: VERIFIED_BUILD },
    concurrent,
    ...(d.preqMint && s.mint === d.preqMint ? { assetDisclosure: 'PREQ is published by the BondProbe maintainers; the calculation is the same as for any other asset.' } : {}),
    next: 'Display only. Nothing was signed. Re-run after expiresAt or when the deal changes; results are never reused.',
  };
}

/** Other unsettled deals of the same buyer in the same mint (reference: not added up, completeness not guaranteed). */
async function concurrentOf(d: ExposureDeps, deal: string, s: DealV2) {
  const note = 'Reference only, read separately from the account batch above (its own slot): other clients or unindexed deals may be missing; amounts are not combined into a sale estimate.';
  if (!d.rpc.dealsOfBuyer) return { unavailable: 'not supported by this RPC', note };
  try {
    const all = await d.rpc.dealsOfBuyer(d.v2Program, s.buyer);
    let n = 0, locked = 0n, deposits = 0n;
    for (const a of all) {
      if (a.address === deal) continue;
      const x = decodeDealV2(a.data);
      if (!x || x.state === 'Settled' || x.mint !== s.mint || x.buyer !== s.buyer) continue;
      n++; locked += x.sellerBond + x.buyerDeposit; deposits += x.buyerDeposit;
    }
    return { otherUnsettledDeals: n, theirLocked: locked.toString(), theirBuyerDeposits: deposits.toString(), includesThisDeal: false, note };
  } catch { return { unavailable: 'could not be read', note }; }
}

async function tokenProgramOf(d: ExposureDeps, f: DealV2): Promise<string | null> {
  try {
    const m = (await d.rpc.accounts([f.mint], 'confirmed')).value[0];
    return m && (m.owner === TOKEN_PROGRAM || m.owner === TOKEN_2022_PROGRAM) ? m.owner : null;
  } catch { return null; }
}

/** JSON-RPC implementation (no keys in the URL are logged or returned). */
export function exposureRpc(url: string, f: typeof fetch = fetch): ExposureRpc {
  const call = async (method: string, params: unknown[]) => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    const j = (await r.json()) as { result?: unknown; error?: { message: string } };
    if (j.error || j.result === undefined) throw new Error(`rpc ${method} failed`);
    return j.result;
  };
  return {
    async dealsOfBuyer(program, buyer) {
      const res = (await call('getProgramAccounts', [program, { encoding: 'base64', commitment: 'confirmed', filters: [{ dataSize: 450 }, { memcmp: { offset: 41, bytes: buyer } }] }])) as
        { pubkey: string; account: { data: [string, string] } }[];
      return res.map((x) => ({ address: x.pubkey, data: new Uint8Array(Buffer.from(x.account.data[0], 'base64')) }));
    },
    async genesisHash() { return (await call('getGenesisHash', [])) as string; },
    async latestSlot() { return (await call('getSlot', [{ commitment: 'confirmed' }])) as number; },
    async accounts(addresses, commitment) {
      const res = (await call('getMultipleAccounts', [addresses, { encoding: 'base64', commitment }])) as {
        context: { slot: number }; value: ({ owner: string; data: [string, string]; executable: boolean } | null)[];
      };
      return {
        slot: res.context.slot,
        value: res.value.map((a) => (a ? { owner: a.owner, executable: a.executable, data: new Uint8Array(Buffer.from(a.data[0], 'base64')) } : null)),
      };
    },
  };
}
