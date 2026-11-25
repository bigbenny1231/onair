//! Final round 3, onair_calls (+ onair_proof dispute interplay): the judge's findings on the house no-reveal option and the
//! dispute budget, one or more tests per item. Ids: R3-1 (a dispute-made VOID is never a slash), R3-2 (the budget of a
//! verdict overturned before the call settled is sweepable), R3-3 (the penalty cannot return to colluders: withholding is
//! -EV), R3-7 (the stake caps keep an entry reserve for fresh wallets), R3-10 (reveal grace minimum 120 s).
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use calls_helpers::stack::h;
use calls_helpers::*;
use onair_calls::errors::CallsError as E;
use onair_calls::state::{phase, void_reason};
use onair_proof::{outcome, panel_kind, status};
use p1h::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

/// A locked house call past its watch window with `stakes` (side, points) placed by fresh wallets; `seed` > 0 draws the
/// Sentinel seed on both sides. Returns (house, stream, call, the bettors).
fn house_call(env: &mut Env, seed: u64, stakes: &[(u8, u64)]) -> (Keypair, solana_pubkey::Pubkey, solana_pubkey::Pubkey, Vec<Keypair>) {
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let mut args = env.args(&stream);
    let call = if seed > 0 {
        env.setup_sentinel();
        args.seed_each = seed * UNIT;
        let keeper = env.keeper.insecure_clone();
        env.open(&keeper, &stream, args)
    } else {
        env.open(&house, &stream, args)
    };
    let mut users = vec![];
    for (side, pts) in stakes {
        let u = env.user(*pts);
        ok(env.place(&u, &call, *side, *pts * UNIT));
        users.push(u);
    }
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    (house, stream, call, users)
}

fn bond(env: &Env, stream: &solana_pubkey::Pubkey) -> u64 {
    env.creator_acct(stream).bond[0]
}

// ====================================================================== R3-1 a dispute-made VOID is not a no-reveal

/// R4 (NF-A) supersedes the R3-1 lapse rule: a valid Grade R verdict whose dispute LAPSED (no panel was drawn for 6 h) is FINAL
/// with outcome VOID and original YES; the house call settles on the ORIGINAL outcome (deterministic, chain-checked), it is no
/// void at all and no slash for the honest operator either. See fin_r4_calls.rs for the crony attack.
#[test]
fn r3_1_lapsed_dispute_settles_the_house_call_on_the_original_outcome() {
    let mut env = Env::new();
    let (house, stream, call, users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.record_pot(&call));
    let auth = kp(&house);
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect(); // staked resolvers must exist to dispute
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let opened = env.get::<onair_proof::Dispute>(&h::p::dispute(&env.vpda(&call))).opened_at;
    env.set_time(opened + onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::FINAL, outcome::VOID, outcome::YES));
    let before = bond(&env, &stream);
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.outcome), (phase::SETTLED, outcome::YES), "settled on the original YES, not voided");
    assert_eq!(bond(&env, &stream), before, "the honest operator's bond is untouched");
    assert!(!c.void_penalty_set && c.void_penalty == 0, "no penalty was set");
    for u in &users {
        ok(env.claim(&call, &kp(u)));
    }
    env.check_conservation();
}

/// Same through a panel majority for VOID (OVERTURNED to VOID): the call voids with no slash from the void itself.
#[test]
fn r3_1_panel_void_ruling_voids_the_house_call_without_a_slash() {
    let mut env = Env::new();
    let (house, stream, call, users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.record_pot(&call));
    let auth = kp(&house);
    let rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::VOID, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| outcome::VOID);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::OVERTURNED, outcome::VOID, outcome::YES));
    // the ruling itself slashed the verdict's creator (the dispute system's own judgement); the VOID settle adds nothing
    let before = bond(&env, &stream);
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.void_reason), (phase::VOIDED, void_reason::VERDICT));
    assert_eq!(bond(&env, &stream), before, "settling the dispute-made VOID slashes nothing");
    assert!(!c.void_penalty_set);
    for u in &users {
        ok(env.claim(&call, &kp(u)));
    }
    env.check_conservation();
}

/// The other path stays: a genuine no-reveal (no verdict by the deadline) still slashes 100% of the players' stake.
#[test]
fn r3_1_a_genuine_no_reveal_is_still_slashed() {
    let mut env = Env::new();
    let (_house, stream, call, _users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let before = bond(&env, &stream);
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.void_reason), (phase::VOIDED, void_reason::NO_REVEAL));
    assert_eq!(before - bond(&env, &stream), 80 * UNIT, "100% of the 40-point stake, plus the virtual seed bonus (R4 NF-D)");
    assert_eq!(c.void_penalty, 40 * UNIT);
}

// ====================================================================== R3-2 the budget of an early overturn is sweepable

/// A creator call whose verdict is overturned to NO before anyone settled it (the dispute blocks settle_call), then settled.
fn early_overturn(env: &mut Env) -> (solana_pubkey::Pubkey, Keypair, Keypair) {
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y, n) = (env.user(10_000), env.user(10_000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.record_pot(&call));
    let auth = kp(&c);
    let rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    ok(env.settle(&call));
    let cc = env.call(&call);
    assert_eq!((cc.phase, cc.outcome), (phase::SETTLED, NO), "settled on the corrected outcome");
    (call, y, n)
}

/// A dispute that overturns BEFORE the call settles: the call then settles on the corrected outcome, so no claim path
/// applies (claims need call.outcome == original). The whole budget (slash - reward) used to stay in the dispute pool forever;
/// now `sweep_dispute_remainder` forfeits it.
#[test]
fn r3_2_budget_of_a_verdict_overturned_before_the_call_settled_is_forfeited() {
    let mut env = Env::new();
    let (call, y, _n) = early_overturn(&mut env);
    let d: onair_proof::Dispute = env.get(&h::p::dispute(&env.vpda(&call)));
    let budget = d.slashed - d.reward;
    assert!(budget > 0, "the slash exceeded the reward ({} vs {})", d.slashed, d.reward);
    // nothing is claimable (the call never paid the original outcome) ...
    assert!(env.claim_dispute_payout(&call, &kp(&y)).is_err());
    // ... so the sweep must forfeit it all
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.sweep_dispute_remainder(&call));
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0 + budget, "the whole budget is forfeited (admin sweepable)");
    assert_err(env.sweep_dispute_remainder(&call), E::AlreadyClaimed);
    // the admin can now sweep it out of the pool
    ok(env.admin_sweep_pool(0, budget));
}

/// close_call waits for that sweep.
#[test]
fn r3_2_close_call_waits_for_the_sweep_of_an_early_overturn() {
    let mut env = Env::new();
    let (call, y, n) = early_overturn(&mut env);
    ok(env.claim(&call, &kp(&n)));
    ok(env.claim(&call, &kp(&y)));
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    ok(env.close_position(&call, &kp(&y)));
    ok(env.close_position(&call, &kp(&n)));
    assert!(env.close_call(&call).is_err(), "the unswept budget keeps the call open");
    ok(env.sweep_dispute_remainder(&call));
    ok(env.close_call(&call));
}

// ====================================================================== R3-3 withholding is -EV for a crony group

/// An operator whose cronies hold the whole players' pool (f = 1) and who withholds when losing used to net exactly zero
/// (the penalty returned pro rata to the same wallets) while winning the Sentinel seed the other half of the time. Now the seed
/// bonus min(2 x seed_each, the players' stake) is slashed on top and paid to the Sentinel vault: the group+operator loses it,
/// and winning the seed pays less than that.
#[test]
fn r3_3_withholding_when_losing_is_negative_ev_for_a_group_holding_the_whole_pool() {
    let seed = 200u64;
    let stake = 100u64;
    // --- losing branch: the operator withholds (no verdict at the deadline) ---
    let (lose_net, sentinel_gain) = {
        let mut env = Env::new();
        let (_h, stream, call, users) = house_call(&mut env, seed, &[(YES, stake), (YES, stake)]);
        let cc = env.call(&call);
        env.set_time(cc.reveal_deadline + 1);
        let bond0 = bond(&env, &stream) as i128;
        let treasury = env.sentinel_treasury();
        let t0 = env.token_amount(&treasury);
        let w0: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
        ok(env.settle(&call));
        assert_eq!(env.call(&call).void_reason, void_reason::NO_REVEAL);
        for u in &users {
            ok(env.claim(&call, &kp(u)));
            ok(env.claim_void_penalty(&call, &kp(u)));
        }
        let w1: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
        let bond1 = bond(&env, &stream) as i128;
        env.check_conservation();
        // the stakes (w0 was measured with them already in the call) come back by the refund; the rest is the penalty share
        let group_net = (w1 - w0) - (2 * stake * UNIT) as i128;
        let operator_net = bond1 - bond0;
        (group_net + operator_net, (env.token_amount(&treasury) - t0) as i128)
    };
    // the penalty returned to the group equals the players' stake; the operator lost that plus min(2 x seed, players' stake)
    let bonus = (2 * seed).min(2 * stake) * UNIT;
    assert_eq!(lose_net, -(bonus as i128), "group + operator lose exactly the seed bonus when withholding");
    // the Sentinel gets its two seeds back and the bonus on top (nothing is stranded: conservation was checked above)
    assert_eq!(sentinel_gain, (2 * seed * UNIT + bonus) as i128, "the Sentinel vault was credited the bonus: {sentinel_gain}");
    // --- winning branch: the outcome favours the group, the operator reveals, the group beats the seed ---
    let win_net = {
        let mut env = Env::new();
        let (_h, _stream, call, users) = house_call(&mut env, seed, &[(YES, stake), (YES, stake)]);
        let cc = env.call(&call);
        env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
        let w0: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
        ok(env.settle(&call));
        for u in &users {
            ok(env.claim(&call, &kp(u)));
        }
        let w1: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
        (w1 - w0) - (2 * stake * UNIT) as i128
    };
    assert!(win_net > 0, "winning the seed pays something: {win_net}");
    let cost = -lose_net;
    // EV at the best case for the group (the outcome is 50/50 and the operator picks after seeing it): 1/2 win - 1/2 loss
    assert!(win_net < cost, "the most winning can pay ({win_net}) is below what withholding costs ({cost}): the option is -EV");
}

/// With no seed (no Sentinel) there is no counterparty to drain and the penalty stays as it was (players only).
#[test]
fn r3_3_no_seed_takes_the_virtual_seed_bonus() {
    let mut env = Env::new();
    let (_h, stream, call, _users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let b0 = bond(&env, &stream);
    let meta = ok(env.settle(&call));
    assert_eq!(b0 - bond(&env, &stream), 80 * UNIT, "players' 100% plus the same again for the pool");
    let ev = &events::<onair_calls::events::HouseVoidPenalized>(&meta.logs)[0];
    // R4 (NF-D): the seed bonus is taken on an unseeded call too (a virtual seed of the players' stake): see fin_r4_calls.rs
    assert_eq!((ev.slashed, ev.seed_bonus), (40 * UNIT, 40 * UNIT));
}

/// A stale void (void_forward after the stale wait) takes the same seed bonus (min(2 x seed, players' stake)); a call nobody
/// bet on owes none (no players, no colluding group, nobody to protect).
#[test]
fn r3_3_no_players_no_bonus() {
    let mut env = Env::new();
    let (_h, stream, call, _users) = house_call(&mut env, 200, &[]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let b0 = bond(&env, &stream);
    ok(env.settle(&call));
    assert_eq!(b0, bond(&env, &stream), "nothing slashed: no player, no bonus");
    env.check_conservation();
}

/// A stale void (void_forward after the stale wait) takes the same seed bonus.
#[test]
fn r3_3_stale_void_pays_the_seed_bonus_too() {
    let mut env = Env::new();
    let (_h, stream, call, _users) = house_call(&mut env, 200, &[(YES, 100)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline.max(cc.watch_ends_at) + onair_math::calls::STALE_VOID_SECS + 1);
    let b0 = bond(&env, &stream);
    let stranger = env.user(0);
    let meta = ok(env.void_forward(&stranger, &call));
    let ev = &events::<onair_calls::events::HouseVoidPenalized>(&meta.logs)[0];
    assert_eq!((ev.slashed, ev.seed_bonus), (100 * UNIT, 100 * UNIT));
    assert_eq!(b0 - bond(&env, &stream), 200 * UNIT);
    env.check_conservation();
}

// ====================================================================== R3-7 stake caps keep an entry reserve

/// Four big wallets (hedged two and two) fill the open 80% of a house call's player cap; a fifth big wallet is refused, but a fresh
/// small wallet can still enter the reserve, and the reserve itself needs ten more wallets (each within 2% of the cap) to close.
#[test]
fn r3_7_a_hedged_group_cannot_close_a_house_call_to_a_fresh_wallet() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    // bond 1,000,000 pts, exposure cap 80% -> 800,000; call cap 25% = 200,000; wallet cap 5% = 40,000; entry 2% of the call cap = 4,000
    let big = |env: &mut Env, side: u8| {
        let u = env.user(40_000);
        ok(env.place(&u, &call, side, 40_000 * UNIT));
        u
    };
    let _ = (big(&mut env, YES), big(&mut env, YES), big(&mut env, NO), big(&mut env, NO));
    assert_eq!(onair_calls::logic::players_total(&env.call(&call)).unwrap(), 160_000 * UNIT, "80% of the call cap");
    // a fifth big wallet cannot enter the reserve ...
    let fifth = env.user(40_000);
    assert_err(env.place(&fifth, &call, YES, 40_000 * UNIT), E::HouseCallCap);
    assert_err(env.place(&fifth, &call, YES, 5_000 * UNIT), E::HouseCallCap);
    // ... a fresh wallet within 2% of the cap can
    let honest = env.user(4_000);
    ok(env.place(&honest, &call, YES, 3_000 * UNIT));
    // and so can nine more small ones; then 1,000 are left
    for _ in 0..9 {
        let u = env.user(4_000);
        ok(env.place(&u, &call, NO, 4_000 * UNIT));
    }
    let more = env.user(4_000);
    ok(env.place(&more, &call, YES, 1_000 * UNIT));
    // the call is full for everybody now (200,000)
    let last = env.user(10);
    assert_err(env.place(&last, &call, YES, UNIT), E::HouseCallCap);
}

/// The arithmetic of the entry reserve, pure.
#[test]
fn r3_7_reserve_arithmetic() {
    use onair_calls::logic::within_cap_with_reserve as ok_;
    let cap = 1_000_000u64;
    assert!(ok_(800_000, cap, 300_000), "inside the open part anything goes");
    assert!(!ok_(800_001, cap, 20_001), "a big wallet cannot take the reserve");
    assert!(ok_(800_001, cap, 20_000), "a wallet within 2% can");
    assert!(ok_(1_000_000, cap, 20_000));
    assert!(!ok_(1_000_001, cap, 1), "the cap is never exceeded");
}

// ====================================================================== R3-10 reveal grace minimum

#[test]
fn r3_10_reveal_grace_minimum_is_120_seconds() {
    let mut env = Env::new();
    assert_eq!(onair_calls::state::REVEAL_GRACE_MIN_SECS, 120);
    assert_err(env.set_house_params(0, 0, 0, 0, 30), E::BadParams);
    assert_err(env.set_house_params(0, 0, 0, 0, 119), E::BadParams);
    ok(env.set_house_params(0, 0, 0, 0, 120));
    ok(env.set_house_params(0, 0, 0, 0, 600));
    assert_err(env.set_house_params(0, 0, 0, 0, 601), E::BadParams);
    ok(env.set_house_params(0, 0, 0, 0, 0));
}
