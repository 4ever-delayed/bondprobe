//! Writes test vectors from the Bond v2 core rules (programs-v2/agent402-bond-v2-core) to stdout as JSON.
//! The TypeScript differential test replays them against the TypeScript rules. Run through `gen.mjs`,
//! which also records the hashes that bind the vectors to the core sources.
//!
//! Integers are written as decimal strings so u64/i64 values survive JSON. A Rust panic (an arithmetic
//! overflow under overflow-checks, as in the deployed program) is recorded as "Panic".

use agent402_bond_v2_core::*;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::panic::{catch_unwind, AssertUnwindSafe};

const SEED: u64 = 0x5_1A_2026_1223;
const MIN_OPEN: usize = 12_000;
const MIN_SEQ: usize = 8_000;
const MIN_FIN: usize = 2_000;
const MIN_PER_ERROR: usize = 50;
const T0: i64 = 1_800_000_000;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, num: u64, den: u64) -> bool {
        self.below(den) < num
    }
    fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len() as u64) as usize]
    }
    fn off2(&mut self) -> i64 {
        self.below(5) as i64 - 2
    }
}

/// Amounts: small, near 2^53, near u64::MAX (a third each).
fn amount(r: &mut Rng) -> u64 {
    match r.below(3) {
        0 => {
            if r.chance(1, 4) {
                r.below(4)
            } else {
                r.below(1_000_000_000) + 1
            }
        }
        1 => (1u64 << 53).wrapping_add(r.below(2_001)).wrapping_sub(1_000),
        _ => u64::MAX - r.below(1_000),
    }
}

fn clamp_i64(x: i128) -> i64 {
    x.clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

fn edge(r: &mut Rng, lo: i64, hi: i64) -> i64 {
    // range edges ±1 or a value inside
    match r.below(6) {
        0 => lo,
        1 => hi,
        2 => lo - 1,
        3 => hi + 1,
        _ => lo + r.below((hi - lo + 1) as u64) as i64,
    }
}

fn gen_terms(r: &mut Rng, now: i64, valid: bool) -> Terms {
    let price = if valid && r.chance(1, 2) { r.below(1_000_000_000) + 1 } else { amount(r) };
    let max_bond = (price as u128 * MAX_BOND_BPS as u128 / BPS as u128) as u64;
    let seller_bond = match r.below(if valid { 3 } else { 6 }) {
        0 => max_bond,
        1 | 2 => {
            if max_bond == 0 {
                0
            } else {
                r.below(max_bond) + 1
            }
        }
        3 => max_bond.saturating_add(1),
        4 => 0,
        _ => amount(r),
    };
    let buyer_deposit = match r.below(if valid { 3 } else { 6 }) {
        0 => price,
        1 => r.below(price.max(1)),
        2 => 0,
        3 => price.saturating_add(1),
        _ => amount(r),
    };
    let deliver_by = match r.below(if valid { 3 } else { 7 }) {
        0 => now + 1,
        1 => now + MAX_DELIVER,
        2 => now + 1 + r.below(MAX_DELIVER as u64) as i64,
        3 => now,
        4 => now + MAX_DELIVER + 1,
        5 => now - r.below(10) as i64,
        _ => clamp_i64(now as i128 + (r.next() as i64) as i128),
    };
    let (grace, review_window) = if valid {
        (GRACE_MIN + r.below((GRACE_MAX - GRACE_MIN + 1) as u64) as i64, r.pick(&[REVIEW_MIN, REVIEW_MAX, DAY]))
    } else {
        (edge(r, GRACE_MIN, GRACE_MAX), edge(r, REVIEW_MIN, REVIEW_MAX))
    };
    let seller_share_bps = if valid { r.pick(&[0u16, 1, 2_500, 9_999, 10_000]) } else { r.pick(&[0u16, 1, 9_999, 10_000, 10_001, u16::MAX]) };
    let has_arbiter = r.chance(1, 2);
    let arbiter_window = if has_arbiter {
        if valid {
            r.pick(&[ARB_MIN, ARB_MAX, DAY])
        } else {
            edge(r, ARB_MIN, ARB_MAX)
        }
    } else if valid || r.chance(2, 3) {
        0
    } else {
        r.pick(&[1, HOUR])
    };
    Terms { price, seller_bond, buyer_deposit, deliver_by, grace, review_window, seller_share_bps, has_arbiter, arbiter_window }
}

fn err_name(e: Error) -> String {
    format!("{:?}", e)
}

fn quiet<T>(f: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(f)).ok()
}

fn s<T: ToString>(x: T) -> String {
    format!("\"{}\"", x.to_string())
}

fn terms_json(t: &Terms) -> String {
    format!(
        "{{\"price\":{},\"bond\":{},\"deposit\":{},\"deliverBy\":{},\"grace\":{},\"review\":{},\"bps\":{},\"arb\":{},\"arbWindow\":{}}}",
        s(t.price),
        s(t.seller_bond),
        s(t.buyer_deposit),
        s(t.deliver_by),
        s(t.grace),
        s(t.review_window),
        t.seller_share_bps,
        t.has_arbiter,
        s(t.arbiter_window)
    )
}

fn opt(x: Option<i64>) -> String {
    x.map(s).unwrap_or_else(|| "null".into())
}

fn state_json(d: &Deal) -> String {
    let st = match d.state {
        State::Open => "Open",
        State::Marked => "Marked",
        State::Settled => "Settled",
    };
    format!(
        "{{\"state\":\"{}\",\"markedAt\":{},\"deliverBy\":{},\"review\":{},\"m\":{},\"a\":{},\"r\":{},\"settleBy\":{},\"locked\":{}}}",
        st,
        opt(d.marked_at),
        s(d.terms.deliver_by),
        s(d.terms.review_window),
        s(d.terms.m()),
        opt(d.a()),
        opt(d.r()),
        s(d.settle_by()),
        s(d.terms.locked())
    )
}

fn dec_json(x: &Decision) -> String {
    format!("{{\"outcome\":\"{:?}\",\"toSeller\":{},\"toBuyer\":{}}}", x.outcome, s(x.to_seller), s(x.to_buyer))
}

fn fin_json(dec: &Decision, locked: u64, vault: u64) -> String {
    let o = finalize(dec, locked, vault);
    format!(
        "{{\"dec\":{},\"locked\":{},\"vault\":{},\"seller\":{},\"buyer\":{},\"short\":{},\"claimSeller\":{},\"claimBuyer\":{}}}",
        dec_json(dec),
        s(locked),
        s(vault),
        s(o.seller),
        s(o.buyer),
        o.short,
        s(claim_seller_amount(o.seller, vault)),
        s(claim_buyer_amount(o.seller, vault))
    )
}

fn vaults(r: &mut Rng, locked: u64) -> Vec<u64> {
    let k = r.below(1_000) + 1;
    vec![locked, locked.saturating_sub(1), 0, locked.saturating_add(k), if locked == 0 { 0 } else { r.below(locked) }]
}

/// A time near one of the deal's deadlines (±2 s half the time), otherwise anywhere in its life.
fn pick_time(r: &mut Rng, d: &Deal) -> i64 {
    let t = &d.terms;
    let mut pts = vec![t.deliver_by, t.m(), d.settle_by(), d.opened_at, t.m().saturating_sub(120)];
    if let (Some(a), Some(rr)) = (d.a(), d.r()) {
        pts.extend([a, rr, a.saturating_sub(120)]);
    }
    if r.chance(1, 2) {
        let p = r.pick(&pts);
        clamp_i64(p as i128 + r.off2() as i128)
    } else {
        let lo = d.opened_at as i128;
        let hi = d.settle_by() as i128 + DAY as i128;
        let span = (hi - lo).max(1) as u128;
        clamp_i64(lo + (r.next() as u128 % span) as i128)
    }
}

struct Out {
    open: Vec<String>,
    seq: Vec<String>,
    fin: Vec<String>,
    errs: BTreeMap<String, usize>,
    panics: usize,
}

fn bump(o: &mut Out, k: String) {
    *o.errs.entry(k).or_default() += 1;
}

fn one_open(r: &mut Rng, o: &mut Out, target: Option<&str>) {
    let mut now = T0 + r.below(DAY as u64) as i64;
    if r.chance(1, 50) {
        now = r.pick(&[i64::MIN + 10, i64::MAX - MAX_DELIVER - 10, -1, 0]);
    }
    let valid = target.is_some() || r.chance(1, 2);
    let mut t = gen_terms(r, now, valid);
    let mut paused = r.chance(1, 40);
    let mut same = r.chance(1, 40);
    let mut arb_party = r.chance(1, 20);
    let l = (t.seller_bond as u128 + t.buyer_deposit as u128).min(u64::MAX as u128) as u64;
    let mut per = match r.below(4) {
        0 => l,
        1 => l.saturating_sub(1),
        _ => u64::MAX,
    };
    let mut total_locked = match r.below(3) {
        0 => 0,
        1 => r.below(1_000_000),
        _ => amount(r),
    };
    let mut total = match r.below(4) {
        0 => total_locked.saturating_add(l),
        1 => total_locked.saturating_add(l).saturating_sub(1),
        _ => u64::MAX,
    };
    if let Some(tg) = target {
        // start from passing caps and flags, then break exactly what the target needs
        paused = false;
        same = false;
        arb_party = false;
        per = u64::MAX;
        total = u64::MAX;
        total_locked = 0;
        match tg {
            "Paused" => paused = true,
            "SameParty" => same = true,
            "ZeroPrice" => t.price = 0,
            "ZeroBond" => t.seller_bond = 0,
            "BondTooLarge" => t.seller_bond = ((t.price as u128 * 2_000 / 10_000) as u64).saturating_add(1 + r.below(3)),
            "DepositTooLarge" => t.buyer_deposit = t.price.saturating_add(1 + r.below(3)),
            "DeadlineInPast" => t.deliver_by = now - r.below(3) as i64,
            "TermTooLong" => t.deliver_by = now + MAX_DELIVER + 1 + r.below(3) as i64,
            "GraceOutOfRange" => t.grace = r.pick(&[GRACE_MIN - 1, GRACE_MAX + 1, 0, -1]),
            "ReviewWindowOutOfRange" => t.review_window = r.pick(&[REVIEW_MIN - 1, REVIEW_MAX + 1, 0]),
            "BadShare" => t.seller_share_bps = r.pick(&[10_001u16, u16::MAX]),
            "BadArbiter" => {
                if r.chance(1, 2) {
                    t.has_arbiter = true;
                    arb_party = r.chance(1, 2);
                    t.arbiter_window = if arb_party { ARB_MIN } else { r.pick(&[ARB_MIN - 1, ARB_MAX + 1]) };
                } else {
                    t.has_arbiter = false;
                    t.arbiter_window = r.pick(&[1, HOUR]);
                }
            }
            "PerDealCapExceeded" => per = t.seller_bond.saturating_add(t.buyer_deposit).saturating_sub(1 + r.below(2)),
            "TotalCapExceeded" => {
                total_locked = r.below(1_000);
                total = r.pick(&[total_locked.saturating_add(t.seller_bond).saturating_add(t.buyer_deposit).saturating_sub(1), total_locked]);
                if r.chance(1, 3) {
                    total_locked = u64::MAX - r.below(3);
                    total = u64::MAX;
                }
            }
            "Overflow" => {
                t.price = u64::MAX - r.below(1_000);
                t.seller_bond = (t.price as u128 * 2_000 / 10_000) as u64 - r.below(10);
                t.buyer_deposit = t.price - r.below(10);
            }
            _ => {}
        }
    }
    let res = quiet(|| check_open(&t, now, paused, same, arb_party, per, total, total_locked));
    let rs = match res {
        None => {
            o.panics += 1;
            "\"Panic\"".to_string()
        }
        Some(Ok(())) => "\"Ok\"".to_string(),
        Some(Err(e)) => {
            bump(o, format!("open:{}", err_name(e)));
            format!("\"{}\"", err_name(e))
        }
    };
    o.open.push(format!(
        "{{\"t\":{},\"now\":{},\"paused\":{},\"same\":{},\"arbParty\":{},\"perCap\":{},\"totalCap\":{},\"totalLocked\":{},\"r\":{}}}",
        terms_json(&t),
        s(now),
        paused,
        same,
        arb_party,
        s(per),
        s(total),
        s(total_locked),
        rs
    ));
}

fn one_seq(r: &mut Rng, o: &mut Out) {
    let opened_at = T0 + r.below(DAY as u64) as i64;
    let valid = r.chance(4, 5);
    let t = gen_terms(r, opened_at, valid);
    let mut d = Deal::open(t, opened_at);
    let n = 1 + r.below(6);
    let mut steps = Vec::new();
    let mut decision: Option<Decision> = None;
    for _ in 0..n {
        if d.state == State::Settled && !r.chance(1, 4) {
            break;
        }
        let op = r.pick(&["mark", "mark", "accept", "settle", "settle", "cancel", "agreed", "release", "decide", "decide", "extend", "extend"]);
        let op = if d.state == State::Marked && d.terms.has_arbiter && r.chance(1, 3) { "decide" } else { op };
        let mut now = pick_time(r, &d);
        let op = if d.state == State::Marked && r.chance(1, 4) { "settle" } else { op };
        if op == "settle" && d.state == State::Marked && r.chance(1, 2) {
            if let Some(rr) = d.r() {
                now = rr.saturating_add(r.off2());
            }
        }
        if op == "decide" && r.chance(3, 5) {
            if let (Some(a), Some(rr)) = (d.a(), d.r()) {
                if rr > a {
                    now = a.saturating_add(1).saturating_add((r.next() % ((rr - a) as u64)) as i64);
                }
            }
        }
        let locked = d.terms.locked();
        let to_seller = match r.below(4) {
            0 => locked,
            1 => locked.saturating_add(1),
            2 => 0,
            _ => r.below(locked.max(1)),
        };
        let is_arb = r.chance(4, 5);
        let ext_deliver = match r.below(6) {
            0 => d.terms.deliver_by,
            1 => d.terms.deliver_by.saturating_add(1),
            2 => d.terms.deliver_by.saturating_sub(1),
            3 => d.opened_at + MAX_DELIVER,
            4 => d.opened_at + MAX_DELIVER + 1,
            _ => d.terms.deliver_by.saturating_add(r.below(DAY as u64) as i64),
        };
        let ext_review = match r.below(5) {
            0 => d.terms.review_window,
            1 => d.terms.review_window.saturating_add(1),
            2 => d.terms.review_window.saturating_sub(1),
            3 => REVIEW_MAX,
            _ => REVIEW_MAX + 1,
        };
        let mut nd = d;
        let res: Option<Result<Option<Decision>, Error>> = quiet(|| match op {
            "mark" => nd.mark(now).map(|_| None),
            "accept" => nd.accept(now).map(Some),
            "settle" => nd.settle(now).map(Some),
            "cancel" => nd.cancel().map(Some),
            "agreed" => nd.settle_agreed(to_seller).map(Some),
            "release" => nd.seller_release(now).map(Some),
            "decide" => nd.decide(now, is_arb, to_seller).map(Some),
            _ => nd.extend(ext_deliver, ext_review).map(|_| None),
        });
        let args = match op {
            "mark" | "accept" | "settle" | "release" => format!("\"now\":{}", s(now)),
            "cancel" => String::new(),
            "agreed" => format!("\"toSeller\":{}", s(to_seller)),
            "decide" => format!("\"now\":{},\"isArbiter\":{},\"toSeller\":{}", s(now), is_arb, s(to_seller)),
            _ => format!("\"deliverBy\":{},\"review\":{}", s(ext_deliver), s(ext_review)),
        };
        let sep = if args.is_empty() { "" } else { "," };
        match res {
            None => {
                o.panics += 1;
                steps.push(format!("{{\"op\":\"{}\"{}{},\"r\":\"Panic\"}}", op, sep, args));
                break;
            }
            Some(Err(e)) => {
                bump(o, format!("{}:{}", op, err_name(e)));
                steps.push(format!("{{\"op\":\"{}\"{}{},\"r\":\"{}\",\"st\":{}}}", op, sep, args, err_name(e), state_json(&d)));
            }
            Some(Ok(x)) => {
                d = nd;
                let rs = match x {
                    Some(dec) => {
                        decision = Some(dec);
                        dec_json(&dec)
                    }
                    None => "\"Ok\"".into(),
                };
                steps.push(format!("{{\"op\":\"{}\"{}{},\"r\":{},\"st\":{}}}", op, sep, args, rs, state_json(&d)));
            }
        }
    }
    let mut fins = Vec::new();
    if let Some(dec) = decision {
        let locked = d.terms.locked();
        for v in vaults(r, locked) {
            fins.push(fin_json(&dec, locked, v));
        }
    }
    o.seq.push(format!(
        "{{\"t\":{},\"openedAt\":{},\"open\":{},\"steps\":[{}],\"fin\":[{}]}}",
        terms_json(&t),
        s(opened_at),
        state_json(&Deal::open(t, opened_at)),
        steps.join(","),
        fins.join(",")
    ));
}

fn one_fin(r: &mut Rng, o: &mut Out) {
    let locked = amount(r);
    let to_seller = match r.below(4) {
        0 => locked,
        1 => 0,
        _ => r.below(locked.max(1)),
    };
    let dec = Decision { outcome: Outcome::Agreed, to_seller, to_buyer: locked - to_seller };
    for v in vaults(r, locked) {
        o.fin.push(fin_json(&dec, locked, v));
    }
}

const OPEN_ERRORS: [&str; 15] = [
    "Paused",
    "SameParty",
    "ZeroPrice",
    "ZeroBond",
    "BondTooLarge",
    "DepositTooLarge",
    "DeadlineInPast",
    "TermTooLong",
    "GraceOutOfRange",
    "ReviewWindowOutOfRange",
    "BadShare",
    "BadArbiter",
    "PerDealCapExceeded",
    "TotalCapExceeded",
    "Overflow",
];

/// Errors each compared function can return (from its source). Every one must reach MIN_PER_ERROR.
const REACHABLE: [(&str, &[&str]); 8] = [
    ("mark", &["NotOpen", "AlreadyMarked", "MarkTooLate"]),
    ("accept", &["NotOpen", "AcceptTooLate"]),
    ("settle", &["NotOpen", "NotYetSettleable"]),
    ("cancel", &["NotOpen"]),
    ("agreed", &["NotOpen", "BadSplit"]),
    ("release", &["NotOpen", "ArbiterSet", "ReleaseTooLate"]),
    ("decide", &["NotOpen", "Unauthorized", "OutsideArbiterWindow", "BadSplit"]),
    ("extend", &["NotOpen", "ExtendNotLonger", "TermTooLong", "ReviewWindowOutOfRange"]),
];

fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    let mut r = Rng(SEED);
    let mut o = Out { open: vec![], seq: vec![], fin: vec![], errs: BTreeMap::new(), panics: 0 };
    while o.open.len() < MIN_OPEN {
        one_open(&mut r, &mut o, None);
    }
    for tg in OPEN_ERRORS {
        let mut guard = 0;
        while o.errs.get(&format!("open:{}", tg)).copied().unwrap_or(0) < MIN_PER_ERROR {
            one_open(&mut r, &mut o, Some(tg));
            guard += 1;
            assert!(guard < 100_000, "cannot reach open:{}", tg);
        }
    }
    let all_reached = |o: &Out| {
        REACHABLE.iter().all(|(f, es)| es.iter().all(|e| o.errs.get(&format!("{}:{}", f, e)).copied().unwrap_or(0) >= MIN_PER_ERROR))
    };
    let mut guard = 0;
    while o.seq.len() < MIN_SEQ || !all_reached(&o) {
        one_seq(&mut r, &mut o);
        guard += 1;
        assert!(guard < 2_000_000, "sequence errors not all reached: {:?}", o.errs);
    }
    while o.fin.len() < MIN_FIN {
        one_fin(&mut r, &mut o);
    }
    let mut counts = String::new();
    for (i, (k, v)) in o.errs.iter().enumerate() {
        let _ = write!(counts, "{}\"{}\":{}", if i > 0 { "," } else { "" }, k, v);
    }
    println!(
        "{{\"seed\":\"{:#x}\",\"unreachable\":[],\"notes\":[\"caps.rs (admin cap changes) is hashed but not compared: S1 reads effective caps only through check_open inputs.\",\"Multiple-error inputs report the first error in check_open's statement order.\"],\"panics\":{},\"errorCounts\":{{{}}},\n\"open\":[\n{}\n],\n\"seq\":[\n{}\n],\n\"fin\":[\n{}\n]}}",
        SEED,
        o.panics,
        counts,
        o.open.join(",\n"),
        o.seq.join(",\n"),
        o.fin.join(",\n")
    );
}
