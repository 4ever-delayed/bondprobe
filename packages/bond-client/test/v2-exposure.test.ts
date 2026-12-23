import { describe, expect, it } from 'vitest';
import { EXECUTION_MARGIN, exposureV2, receivability, type ExposureSnapshot, type TokenAccountCheck } from '../src/v2-exposure.js';
import type { RuleTerms } from '../src/v2-rules.js';

const T0 = 1_800_000_000n;
const H = 3_600n;
const DAYS = 86_400n;
const terms = (o: Partial<RuleTerms> = {}): RuleTerms => ({
  price: 100n, sellerBond: 10n, buyerDeposit: 40n, deliverBy: T0 + DAYS, grace: H, reviewWindow: DAYS,
  sellerShareBps: 2_500, hasArbiter: false, arbiterWindow: 0n, ...o,
});
const ok: TokenAccountCheck = { valid: 'pass', owner: 'pass', notFrozen: 'pass', extensionsAllowTransfer: 'pass' };
const snap = (o: Partial<ExposureSnapshot> = {}): ExposureSnapshot => {
  const t = o.terms ?? terms();
  return {
    mode: 'live', terms: t, openedAt: T0, state: 'Open', markedAt: null, outcome: null, owedSeller: 0n, owedBuyer: 0n,
    sellerClaimed: false, buyerClaimed: false, vaultAmount: t.sellerBond + t.buyerDeposit, now: T0 + H,
    deploymentVerified: true, finalized: false, vault: ok, buyerPayout: ok, sellerPayout: ok,
    mint: { noFreezeAuthority: 'pass', extensionsAllowed: 'pass' }, buyerTokenBalance: 1_000n, buyerToken: ok, rulesBound: true, ...o,
  };
};
const path = (r: ReturnType<typeof exposureV2>, o: string) => r.paths.find((p) => p.outcome === o);
const inc = (r: ReturnType<typeof exposureV2>, i: string) => r.perIncident.find((p) => p.incident === i)!;
const M = T0 + DAYS + H;

describe('v2 exposure: paths', () => {
  it('open before M: seller paths, marked subtree, SellerDefault later; agreements kept apart', () => {
    const r = exposureV2(snap());
    expect(r.paths.map((p) => p.outcome).sort()).toEqual(['Accepted', 'Agreed', 'Cancelled', 'Released', 'SellerDefault', 'Unconfirmed'].sort());
    expect(path(r, 'SellerDefault')!.window).toBe('future');
    expect(path(r, 'Accepted')!.window).toBe('conditional');
    // Unconfirmed: seller gets b + floor(d*bps/1e4) = 10 + 10; buyer 30
    expect(path(r, 'Unconfirmed')!.decidedToBuyer).toBe('30');
  });

  it('open after M: SellerDefault and agreements; accept only after both sign an extension', () => {
    const r = exposureV2(snap({ now: M + 1n }));
    expect(r.paths.map((p) => p.outcome).sort()).toEqual(['Accepted', 'Agreed', 'Cancelled', 'SellerDefault']);
    expect(path(r, 'Accepted')!.controller).toBe('both');
    expect(path(r, 'Released')).toBeUndefined();
    expect(path(r, 'SellerDefault')!.window).toBe('now');
    expect(path(r, 'SellerDefault')!.V).toBe('0');
  });

  it('at exactly M an unmarked deal still has the seller paths', () => {
    expect(path(exposureV2(snap({ now: M })), 'Released')).toBeDefined();
  });

  it('arbiter: Arbitrated reachable until R, executable only in (A, R], worst point 0', () => {
    const t = terms({ hasArbiter: true, arbiterWindow: DAYS });
    const markedAt = T0 + 10n;
    const A = T0 + DAYS + DAYS; // max(marked, deliverBy) + review
    const R = A + DAYS;
    const at = (now: bigint) => exposureV2(snap({ terms: t, state: 'Marked', markedAt, now }));
    expect(path(at(A), 'Arbitrated')!.window).toBe('future');
    expect(path(at(A + 1n), 'Arbitrated')!.window).toBe('now');
    expect(path(at(R), 'Arbitrated')!.window).toBe('now');
    expect(path(at(R + 1n), 'Arbitrated')).toBeUndefined();
    expect(path(at(A), 'Arbitrated')!.decidedToBuyer).toBe('0');
    expect(path(at(A), 'Released')).toBeUndefined(); // no seller_release with an arbiter
    expect(path(at(A + 1n), 'Accepted')!.controller).toBe('both'); // only via an extension both sign
  });

  it('marked without arbiter: Released has no time limit', () => {
    const r = exposureV2(snap({ state: 'Marked', markedAt: T0 + 10n, now: T0 + 30n * DAYS }));
    expect(path(r, 'Released')!.window).toBe('now');
    expect(path(r, 'Unconfirmed')!.window).toBe('now');
  });
});

describe('v2 exposure: amounts and attribution', () => {
  it('d = 10, b = 90 returned in full: D = 10, R = 90, bond effectiveness unavailable; X includes b conservatively', () => {
    const t = terms({ price: 1_000n, sellerBond: 90n, buyerDeposit: 10n });
    const r = exposureV2(snap({ terms: t, now: M + 1n }));
    const p = path(r, 'SellerDefault')!;
    expect(p.recovery.D).toEqual({ allocated: '10', recognized: '10' });
    expect(p.recovery.R).toEqual({ allocated: '90', recognized: '90' });
    expect(p.recovery.B.recognized).toBe('0');
    expect(p.X).toEqual({ conservative: '100', ifSellerFundedBond: '10' });
    expect(p.V).toBe('0');
    expect(r.bondEffectiveness).toHaveProperty('unavailable');
  });

  it('cancelled: buyer gets d back, b counted as exposure', () => {
    const p = path(exposureV2(snap()), 'Cancelled')!;
    expect(p.recovery.D.recognized).toBe('40');
    expect(p.V).toBe('10');
  });

  it('accepted pays the balance on top', () => {
    const p = path(exposureV2(snap()), 'Accepted')!;
    expect(p.X.conservative).toBe(String(40 + 10 + 60));
    expect(p.V).toBe('110');
  });

  it('allocation splits exactly: D + R + B = allocated, also with a short vault', () => {
    for (const vault of [50n, 49n, 0n, 7n, 1_000n]) {
      const r = exposureV2(snap({ vaultAmount: vault, now: M + 1n }));
      for (const p of r.paths) {
        const sum = BigInt(p.recovery.D.allocated) + BigInt(p.recovery.R.allocated) + BigInt(p.recovery.B.allocated);
        expect(sum).toBe(BigInt(p.allocatedToBuyer));
      }
    }
    // short vault: SellerDefault gives the buyer everything in it
    expect(path(exposureV2(snap({ vaultAmount: 20n, now: M + 1n })), 'SellerDefault')!.allocatedToBuyer).toBe('20');
  });

  it('decimal strings keep values past 2^53', () => {
    const big = (1n << 53n) + 7n;
    const t = terms({ price: big * 10n, sellerBond: big, buyerDeposit: big });
    const p = path(exposureV2(snap({ terms: t, now: M + 1n })), 'SellerDefault')!;
    expect(p.allocatedToBuyer).toBe((2n * big).toString());
  });
});

describe('v2 exposure: recognition gates', () => {
  it('frozen vault or payout: nothing recognized, V = X', () => {
    for (const o of [{ vault: { ...ok, notFrozen: 'fail' as const } }, { buyerPayout: { ...ok, notFrozen: 'fail' as const } }]) {
      const r = exposureV2(snap({ ...o, now: M + 1n }));
      expect(r.receivable.status).toBe('fail');
      const p = path(r, 'SellerDefault')!;
      expect(p.recovery.D.recognized).toBe('0');
      expect(p.V).toBe(p.X.conservative);
      expect(p.recovery.D.allocated).toBe('40'); // allocation kept apart from recognition
    }
  });

  it('a freeze authority is never a pass (any asset)', () => {
    const r = exposureV2(snap({ mint: { noFreezeAuthority: 'fail', extensionsAllowed: 'pass' }, now: M + 1n }));
    expect(r.receivable.status).not.toBe('pass');
    expect(path(r, 'SellerDefault')!.recovery.D.recognized).toBe('0');
  });

  it('unverified deployment or rule binding: no figures at all', () => {
    for (const o of [{ deploymentVerified: false }, { rulesBound: false }]) {
      const r = exposureV2(snap({ ...o, now: M + 1n }));
      expect(r.paths).toEqual([]);
      expect(r.perIncident).toEqual([]);
    }
    expect(exposureV2(snap({ rulesBound: false, state: 'Settled', outcome: 'SellerDefault', owedBuyer: 50n })).settled).toBeNull();
  });

  it('making any receipt condition worse never raises a recognized amount', () => {
    const base = exposureV2(snap({ now: M + 1n }));
    const keys: (keyof TokenAccountCheck)[] = ['valid', 'owner', 'notFrozen', 'extensionsAllowTransfer'];
    for (const acct of ['vault', 'buyerPayout'] as const) {
      for (const k of keys) {
        for (const v of ['fail', 'unknown'] as const) {
          const r = exposureV2(snap({ now: M + 1n, [acct]: { ...ok, [k]: v } }));
          r.paths.forEach((p, i) => {
            const before = base.paths[i].recovery.D.recognized as string;
            expect(BigInt(p.recovery.D.recognized as string) <= BigInt(before)).toBe(true);
          });
        }
      }
    }
  });

  it('clock unavailable: no time-dependent result', () => {
    const r = exposureV2(snap({ now: null }));
    expect(r.paths).toEqual([]);
    expect(r.expiresAt).toBeNull();
  });
});

describe('v2 exposure: incidents and responses', () => {
  it('forced worst ignores buyer choices and agreements; voluntary max includes the accept balance', () => {
    const r = exposureV2(snap());
    const sm = inc(r, 'seller_marks_worthless');
    expect(sm.pathsConsidered).not.toContain('Accepted');
    expect(sm.pathsConsidered).not.toContain('Agreed');
    expect(sm.voluntaryMax).toBe('110');
  });

  it('the minimum over response policies (incl. none) never exceeds the forced worst', () => {
    for (const now of [T0 + H, M - EXECUTION_MARGIN, M - EXECUTION_MARGIN + 1n, M + 1n]) {
      for (const hasArbiter of [false, true]) {
        const r = exposureV2(snap({ now, terms: terms({ hasArbiter, arbiterWindow: hasArbiter ? DAYS : 0n }) }));
        for (const i of r.perIncident) {
          if (typeof i.forcedWorst === 'string') expect(BigInt(i.worstAfterResponse as string) <= BigInt(i.forcedWorst)).toBe(true);
        }
      }
    }
  });

  it('accept is a response only with 120 s left (exactly 120 s is enough) and is always conditional', () => {
    const at = (now: bigint) => inc(exposureV2(snap({ now })), 'seller_no_delivery').policies.find((p) => p.policy === 'accept')!;
    expect(at(M - 120n).ifSucceeds).toBe('110');
    expect(at(M - 120n).conditional).toBe(true);
    expect(at(M - 119n).ifSucceeds).toHaveProperty('unavailable');
    // counting its own failure, a response never lowers the worst case below the forced worst
    const i = inc(exposureV2(snap({ now: M - 120n })), 'seller_no_delivery');
    expect(i.worstAfterResponse).toBe(i.forcedWorst);
  });

  it('accept needs the balance in the buyer account (unless the balance is 0)', () => {
    const p = (o: Partial<ExposureSnapshot>) => inc(exposureV2(snap(o)), 'seller_no_delivery').policies.find((x) => x.policy === 'accept')!;
    expect(p({ buyerTokenBalance: 59n }).ifSucceeds).toHaveProperty('unavailable');
    expect(p({ buyerToken: { ...ok, notFrozen: 'fail' } }).ifSucceeds).toHaveProperty('unavailable');
    expect(p({ buyerTokenBalance: 0n, terms: terms({ buyerDeposit: 100n, sellerBond: 10n }), vaultAmount: 110n }).ifSucceeds).toBe('110');
    expect(p({ buyerTokenBalance: 0n, buyerToken: { ...ok, notFrozen: 'fail' }, terms: terms({ buyerDeposit: 100n, sellerBond: 10n }), vaultAmount: 110n }).ifSucceeds).toBe('110');
    expect(p({ buyerTokenBalance: 0n, buyerToken: { ...ok, valid: 'fail' }, terms: terms({ buyerDeposit: 100n, sellerBond: 10n }), vaultAmount: 110n }).ifSucceeds).toHaveProperty('unavailable');
  });

  it('payout incident: forced worst is the full exposure; setPayout is a conditional response', () => {
    const i = inc(exposureV2(snap({ now: M + 1n })), 'payout_frozen_or_closed');
    expect(i.forcedWorst).toBe('50');
    const sp = i.policies.find((p) => p.policy === 'setPayout')!;
    expect(sp.conditional).toBe(true);
    expect(sp.ifSucceeds).toBe('0'); // past M only SellerDefault remains: everything comes back with a working payout
    expect(sp.worst).toBe('50'); // counting its failure (no signature, no new account)
    const frozenVault = inc(exposureV2(snap({ now: M + 1n, vault: { ...ok, notFrozen: 'fail' } })), 'payout_frozen_or_closed');
    expect(frozenVault.policies.find((p) => p.policy === 'setPayout')!.ifSucceeds).toHaveProperty('unavailable');
  });

  it('no delivery still lets the seller mark; arbiter silence and bias are separate incidents', () => {
    const t = terms({ hasArbiter: true, arbiterWindow: DAYS });
    const r = exposureV2(snap({ terms: t }));
    expect(inc(r, 'seller_no_delivery').pathsConsidered).toEqual(expect.arrayContaining(['SellerDefault', 'Unconfirmed', 'Arbitrated']));
    expect(inc(r, 'arbiter_unresponsive').pathsConsidered).toEqual(['Unconfirmed']);
    expect(inc(r, 'arbiter_biased').pathsConsidered).toEqual(['Arbitrated']);
    expect(inc(r, 'arbiter_biased').forcedWorst).toBe('50');
  });

  it('a buyer who cannot sign has no voluntary payment: voluntary max equals the forced worst', () => {
    const i = inc(exposureV2(snap()), 'buyer_cannot_sign');
    expect(i.voluntaryMax).toBe(i.forcedWorst);
    expect(i.policies.map((p) => p.policy)).toEqual(['none']);
  });

  it('reference mode: incident figures are unavailable, including the payout incident', () => {
    const r = exposureV2({ mode: 'reference', terms: terms(), now: T0 });
    for (const i of r.perIncident) expect(i.forcedWorst).toHaveProperty('unavailable');
  });

  it('accept after the deadline only if an extension within the limits can reopen it', () => {
    // deliver_by at most opened_at + 30 days: M can reach opened_at + 30 d + grace
    const far = T0 + 30n * DAYS + H;
    expect(path(exposureV2(snap({ now: far })), 'Accepted')).toBeDefined();
    expect(path(exposureV2(snap({ now: far + 1n })), 'Accepted')).toBeUndefined();
    // marked: A can reach max(marked_at, opened_at + 30 d) + 7 d
    const markedAt = T0 + 10n;
    const farA = T0 + 30n * DAYS + 7n * DAYS;
    expect(path(exposureV2(snap({ state: 'Marked', markedAt, now: farA })), 'Accepted')).toBeDefined();
    expect(path(exposureV2(snap({ state: 'Marked', markedAt, now: farA + 1n })), 'Accepted')).toBeUndefined();
    // already at the limits: nothing longer to sign
    const maxed = terms({ deliverBy: T0 + 30n * DAYS, reviewWindow: 7n * DAYS });
    expect(path(exposureV2(snap({ terms: maxed, state: 'Marked', markedAt, now: T0 + 37n * DAYS + 1n })), 'Accepted')).toBeUndefined();
  });

  it('open deal with deliver_by already at its limit: a longer review window does not move M, so no accept after M', () => {
    const t = terms({ deliverBy: T0 + 30n * DAYS, reviewWindow: DAYS });
    const m = T0 + 30n * DAYS + H;
    expect(path(exposureV2(snap({ terms: t, now: m })), 'Accepted')!.controller).toBe('buyer');
    expect(path(exposureV2(snap({ terms: t, now: m + 1n })), 'Accepted')).toBeUndefined();
  });

  it('an incident not reachable now has no figures, voluntary maximum included', () => {
    const t = terms({ hasArbiter: true, arbiterWindow: DAYS });
    const R = T0 + 3n * DAYS; // A = deliverBy + review = T0 + 2 d, R = A + 1 d
    const i = inc(exposureV2(snap({ terms: t, state: 'Marked', markedAt: T0 + 10n, now: R + 1n })), 'arbiter_biased');
    expect(i.forcedWorst).toHaveProperty('unavailable');
    expect(i.voluntaryMax).toHaveProperty('unavailable');
    expect(i.policies.filter((p) => p.ifSucceeds !== undefined && typeof p.ifSucceeds === 'string')).toEqual([]);
    expect(i.policies.map((p) => p.policy)).toEqual(['none']);
  });

  it('an unresponsive seller: open deals end by the deadline only; no agreement in the voluntary maximum', () => {
    const open = inc(exposureV2(snap()), 'seller_unresponsive');
    expect(open.pathsConsidered).toEqual(['SellerDefault']);
    expect(open.voluntaryMax).toBe('110'); // the buyer can still accept alone
    const r = exposureV2(snap({ state: 'Marked', markedAt: T0 + 10n, now: T0 + 3n * DAYS }));
    const m = inc(r, 'seller_unresponsive');
    expect(m.pathsConsidered).toEqual(['Unconfirmed']);
  });

  it('worst after a response always equals the forced worst', () => {
    for (const now of [T0 + H, M - 120n, M + 1n]) {
      for (const i of exposureV2(snap({ now })).perIncident) expect(i.worstAfterResponse).toEqual(i.forcedWorst);
    }
  });

  it('outage is reported as outside the evaluated range', () => {
    expect(inc(exposureV2(snap()), 'network_or_program_outage').outOfScope).toBe(true);
  });
});

describe('v2 exposure: expiry', () => {
  it('expires at min(now + 60, next change point): M − 119, M + 1, A − 119, A + 1, R + 1', () => {
    expect(exposureV2(snap({ now: M - 150n })).expiresAt).toBe(String(M - 119n));
    expect(exposureV2(snap({ now: M - 30n })).expiresAt).toBe(String(M + 1n));
    expect(exposureV2(snap({ now: M - 100n })).expiresAt).toBe(String(M - 40n));
    expect(exposureV2(snap({ now: T0 + H })).expiresAt).toBe(String(T0 + H + 60n));
    const t = terms({ hasArbiter: true, arbiterWindow: DAYS });
    const A = T0 + 2n * DAYS;
    const m = (now: bigint) => exposureV2(snap({ terms: t, state: 'Marked', markedAt: T0 + 10n, now })).expiresAt;
    expect(m(A - 130n)).toBe(String(A - 119n));
    expect(m(A - 70n)).toBe(String(A - 10n));
    expect(m(A - 20n)).toBe(String(A + 1n));
    expect(m(A + DAYS - 10n)).toBe(String(A + DAYS + 1n));
  });
});

describe('v2 exposure: settled deals', () => {
  it('unclaimed buyer allocation is recognized up to what is claimable; extra deposits are reference only', () => {
    const r = exposureV2(snap({ state: 'Settled', outcome: 'SellerDefault', owedSeller: 0n, owedBuyer: 50n, vaultAmount: 57n }));
    expect(r.settled!.recognizedFutureRecovery).toBe('50');
    expect(r.settled!.claimableNow).toBe('57');
    expect(r.settled!.extraDepositReference).toBe('7');
    expect(r.settled!.pastReceipt).toHaveProperty('unavailable');
  });

  it('after the buyer claimed: past receipt unavailable, sweepable tokens not recognized', () => {
    const r = exposureV2(snap({ state: 'Settled', outcome: 'Cancelled', owedSeller: 10n, owedBuyer: 0n, buyerClaimed: true, vaultAmount: 15n }));
    expect(r.settled!.recognizedFutureRecovery).toBe('0');
    expect(r.settled!.extraDepositReference).toBe('5');
  });

  it('claim flags that contradict the owed amount: recognized unavailable', () => {
    const r = exposureV2(snap({ state: 'Settled', outcome: 'SellerDefault', owedBuyer: 50n, buyerClaimed: true, vaultAmount: 50n }));
    expect(r.settled!.recognizedFutureRecovery).toHaveProperty('unavailable');
    const r2 = exposureV2(snap({ state: 'Settled', outcome: 'Accepted', owedSeller: 50n, owedBuyer: 0n, buyerClaimed: false, vaultAmount: 50n }));
    expect(r2.settled!.recognizedFutureRecovery).toHaveProperty('unavailable');
  });

  it('settled deal without a clock: no figures', () => {
    const r = exposureV2(snap({ state: 'Settled', outcome: 'SellerDefault', owedBuyer: 50n, now: null }));
    expect(r.settled).toBeNull();
  });

  it('finalized re-read marks the settlement final, never the receipt', () => {
    const r = exposureV2(snap({ state: 'Settled', outcome: 'Accepted', finalized: true }));
    expect(r.status).toBe('settlementFinal');
    expect(r.settled!.pastReceipt).toHaveProperty('unavailable');
  });
});

describe('v2 exposure: reference mode (before signing)', () => {
  it('computes paths from terms only and recognizes nothing', () => {
    const r = exposureV2({ mode: 'reference', terms: terms(), now: T0 });
    expect(r.receivable.status).toBe('unknown');
    for (const p of r.paths) {
      expect(p.recovery.D.recognized).toHaveProperty('unavailable');
      expect(p.V).toHaveProperty('unavailable');
    }
  });
});

describe('v2 exposure: receivability reasons', () => {
  it('lists every failed or unconfirmed condition', () => {
    const r = receivability(snap({ vault: { ...ok, owner: 'unknown' }, buyerPayout: { ...ok, valid: 'fail' } }));
    expect(r.status).toBe('fail');
    expect(r.reasons.length).toBe(2);
  });
});
