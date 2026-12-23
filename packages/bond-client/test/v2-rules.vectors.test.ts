// Differential test: the TypeScript Bond v2 rules (src/v2-rules.ts) against vectors written from the Rust core crate.
// Fails if the core sources, the generator or the vector file changed without regenerating (gen.mjs), or if any
// vector disagrees. Regenerate with: node packages/bond-client/test/vectors-v2/gen.mjs
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { RULES_BINDING_V2 } from '../src/v2-binding.js';
// @ts-expect-error plain .mjs script without types
import { computeBinding } from '../scripts/v2-binding.mjs';
import {
  RuleDeal, RulePanic, checkOpenV2Full, claimBuyerAmountV2, claimSellerAmountV2, finalizeV2,
  type RuleDecision, type RuleTerms,
} from '../src/v2-rules.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const meta = JSON.parse(readFileSync(here('./vectors-v2/vectors.meta.json'), 'utf8')) as {
  core: Record<string, string>; generator: Record<string, string>; vectors: Record<string, string>;
};
const gz = readFileSync(here('./vectors-v2/vectors.json.gz'));
const raw = gunzipSync(gz);

type J = Record<string, any>;
const V = JSON.parse(raw.toString('utf8')) as { errorCounts: Record<string, number>; unreachable: string[]; open: J[]; seq: J[]; fin: J[] };

const terms = (t: J): RuleTerms => ({
  price: BigInt(t.price), sellerBond: BigInt(t.bond), buyerDeposit: BigInt(t.deposit), deliverBy: BigInt(t.deliverBy),
  grace: BigInt(t.grace), reviewWindow: BigInt(t.review), sellerShareBps: t.bps, hasArbiter: t.arb, arbiterWindow: BigInt(t.arbWindow),
});
const str = (x: bigint | null) => (x === null ? null : x.toString());
const snap = (d: RuleDeal) => ({
  state: d.state, markedAt: str(d.markedAt), deliverBy: str(d.terms.deliverBy), review: str(d.terms.reviewWindow),
  m: str(d.m()), a: str(d.a()), r: str(d.r()), settleBy: str(d.settleBy()), locked: str(d.locked()),
});
const decJ = (x: RuleDecision) => ({ outcome: x.outcome, toSeller: x.toSeller.toString(), toBuyer: x.toBuyer.toString() });
const panics = (f: () => unknown) => {
  try { f(); return false; } catch (e) { if (e instanceof RulePanic) return true; throw e; }
};

describe('Bond v2 rules: TypeScript = Rust core (vectors)', () => {
  it('vectors are bound to the current core sources, generator and file', () => {
    for (const [p, h] of Object.entries(meta.core)) expect(sha(readFileSync(here(`../../../${p}`))), p).toBe(h);
    for (const [p, h] of Object.entries(meta.generator)) expect(sha(readFileSync(here(`./vectors-v2/${p}`))), p).toBe(h);
    expect(sha(gz)).toBe(meta.vectors['vectors.json.gz']);
    expect(sha(raw)).toBe(meta.vectors['vectors.json']);
  });

  it('the binding constant matches the vectors and the TypeScript sources that use them', () => {
    expect(RULES_BINDING_V2).toBe(computeBinding());
  });

  it('has the required size and every reachable error at least 50 times', () => {
    const steps = V.seq.reduce((n, s) => n + s.steps.length, 0);
    const fins = V.fin.length + V.seq.reduce((n, s) => n + s.fin.length, 0);
    expect(V.open.length + steps + fins).toBeGreaterThanOrEqual(20_000);
    expect(V.unreachable).toEqual([]);
    for (const [k, n] of Object.entries(V.errorCounts)) expect(n, k).toBeGreaterThanOrEqual(50);
    // 15 check_open errors + 21 (function, error) pairs from the transition functions' sources
    expect(Object.keys(V.errorCounts).length).toBe(15 + 21);
  });

  it('check_open', () => {
    let bad = 0;
    for (const v of V.open) {
      const t = terms(v.t);
      const input = {
        now: BigInt(v.now), paused: v.paused, sameParty: v.same, arbiterIsParty: v.arbParty,
        perDealCap: BigInt(v.perCap), totalCap: BigInt(v.totalCap), totalLocked: BigInt(v.totalLocked),
      };
      let got: string;
      try { got = checkOpenV2Full(t, input) ?? 'Ok'; } catch (e) { if (e instanceof RulePanic) got = 'Panic'; else throw e; }
      if (got !== v.r) { bad++; if (bad < 5) expect({ v, got }).toEqual({ v, got: v.r }); }
    }
    expect(bad).toBe(0);
  });

  it('transition sequences (result, error name and state after every step)', () => {
    let bad = 0;
    const fail = (ctx: unknown, got: unknown, want: unknown) => { bad++; if (bad < 5) expect({ ctx, got }).toEqual({ ctx, got: want }); };
    for (const v of V.seq) {
      const d = new RuleDeal(terms(v.t), BigInt(v.openedAt));
      if (JSON.stringify(snap(d)) !== JSON.stringify(v.open)) fail(v, snap(d), v.open);
      let decision: RuleDecision | null = null;
      for (const s of v.steps) {
        const now = s.now === undefined ? 0n : BigInt(s.now);
        const n = d.clone();
        let res: ReturnType<RuleDeal['mark']> | ReturnType<RuleDeal['accept']>;
        const call = () => {
          switch (s.op) {
            case 'mark': return n.mark(now);
            case 'accept': return n.accept(now);
            case 'settle': return n.settle(now);
            case 'cancel': return n.cancel();
            case 'agreed': return n.settleAgreed(BigInt(s.toSeller));
            case 'release': return n.sellerRelease(now);
            case 'decide': return n.decide(now, s.isArbiter, BigInt(s.toSeller));
            case 'extend': return n.extend(BigInt(s.deliverBy), BigInt(s.review));
            default: throw new Error(`unknown op ${s.op}`);
          }
        };
        try { res = call(); } catch (e) {
          if (!(e instanceof RulePanic)) throw e;
          if (s.r !== 'Panic') fail(s, 'Panic', s.r);
          break;
        }
        if (s.r === 'Panic') { fail(s, res, 'Panic'); break; }
        let got: unknown;
        if (res.ok) {
          Object.assign(d, n);
          if (res.value) decision = res.value;
          got = res.value ? decJ(res.value) : 'Ok';
        } else got = res.error;
        if (JSON.stringify(got) !== JSON.stringify(s.r)) fail(s, got, s.r);
        if (JSON.stringify(snap(d)) !== JSON.stringify(s.st)) fail(s, snap(d), s.st);
      }
      for (const f of v.fin) {
        if (!decision) { fail(v, 'no decision', f); continue; }
        checkFin(f, decision, fail);
      }
    }
    expect(bad).toBe(0);
  });

  it('finalize and claim amounts', () => {
    let bad = 0;
    const fail = (ctx: unknown, got: unknown, want: unknown) => { bad++; if (bad < 5) expect({ ctx, got }).toEqual({ ctx, got: want }); };
    for (const f of V.fin) {
      checkFin(f, { outcome: 'Agreed', toSeller: BigInt(f.dec.toSeller), toBuyer: BigInt(f.dec.toBuyer) }, fail);
    }
    expect(bad).toBe(0);
  });

  it('a panic in TypeScript only where Rust panics (sanity)', () => {
    expect(panics(() => checkOpenV2Full(
      { price: 10n, sellerBond: 1n, buyerDeposit: 1n, deliverBy: (1n << 63n) - 1n, grace: 3_600n, reviewWindow: 3_600n, sellerShareBps: 0, hasArbiter: false, arbiterWindow: 0n },
      { now: -(1n << 62n), paused: false, sameParty: false, arbiterIsParty: false, perDealCap: 100n, totalCap: 100n, totalLocked: 0n },
    ))).toBe(true);
  });
});

function checkFin(f: J, dec: RuleDecision, fail: (c: unknown, g: unknown, w: unknown) => void) {
  if (JSON.stringify(decJ(dec)) !== JSON.stringify(f.dec) && dec.outcome !== 'Agreed') fail(f, decJ(dec), f.dec);
  const locked = BigInt(f.locked);
  const vault = BigInt(f.vault);
  const o = finalizeV2(dec, locked, vault);
  const got = {
    seller: o.seller.toString(), buyer: o.buyer.toString(), short: o.short,
    claimSeller: claimSellerAmountV2(o.seller, vault).toString(), claimBuyer: claimBuyerAmountV2(o.seller, vault).toString(),
  };
  const want = { seller: f.seller, buyer: f.buyer, short: f.short, claimSeller: f.claimSeller, claimBuyer: f.claimBuyer };
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(f, got, want);
}
