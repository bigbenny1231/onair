//! Round 2 of the zero-residual work on P1 (onair_calls + onair_proof + onair_core): one or more tests per judged
//! finding N1 .. N10 (findings/judge-zr-p1.json) and the P1-02 market-subject latency gap. Each fails on the code before the
//! fix and passes after it. Item ids are in the test names.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use anchor_lang::prelude::Pubkey;
use calls_helpers::stack::h;
use calls_helpers::*;
use onair_calls::errors::CallsError as E;
use onair_calls::state::phase;
use onair_proof::{outcome, panel_kind, status, ProofError};
use p1h::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn pe(e: ProofError) -> u32 {
    u32::from(e)
}

/// Opens a dispute on `call` claiming `claimed`, draws a panel of five fresh resolvers, has them all vote `claimed` and
/// rules: the verdict is OVERTURNED.
fn overturn(env: &mut Env, call: &Pubkey, auth: &Pubkey, claimed: u8) {
    // one panel of five resolvers for the whole test (a second dispute reuses them)
    while env.resolvers.len() < 5 {
        let r = env.stack.resolver(&mut env.svm);
        env.resolvers.push(r);
    }
    let rs: Vec<Keypair> = env.resolvers.iter().map(|k| k.insecure_clone()).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, call, auth, 0, claimed, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, call, auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, call, panel_kind::DISPUTE, &rs, |_| claimed);
    h::ok(env.stack.rule_dispute(&mut env.svm, call, auth, 0, &dtoken));
}

/// One call of a creator stream: `y` bets YES, `n` bets NO (100 points each), the verdict says YES, the call settles and a
/// panel overturns it to NO. `y` is the paid winner, `n` the wronged side with a claim on the dispute budget.
fn overturned_call(env: &mut Env, c: &Keypair, stream: &Pubkey, y: &Keypair, n: &Keypair) -> Pubkey {
    let args = env.args(stream);
    let call = env.open(c, stream, args);
    ok(env.place(y, &call, YES, 100 * UNIT));
    ok(env.place(n, &call, NO, 100 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.settle(&call));
    overturn(env, &call, &kp(c), outcome::NO);
    call
}

/// A house call of `yes` / `no` points that its operator never reveals: settled past the reveal deadline.
fn withheld_house_call(env: &mut Env, house: &Keypair, stream: &Pubkey, y: &Keypair, n: &Keypair, yes: u64, no: u64) -> Pubkey {
    let args = env.args(stream);
    let call = env.open(house, stream, args);
    ok(env.place(y, &call, YES, yes * UNIT));
    ok(env.place(n, &call, NO, no * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::VOIDED);
    assert_eq!(env.call(&call).void_reason, onair_calls::state::void_reason::NO_REVEAL);
    call
}

// ====================================================================== N1 claims vs the remainder sweep

/// After `sweep_dispute_remainder` recorded a call's unclaimed dispute budget as forfeited, a late claim is refused: it would
/// pay the same tokens the admin may now sweep, and the pool would owe other calls' budgets twice. The admin sweep of exactly the
/// forfeited amount leaves every other call's claimants whole.
#[test]
fn n1_claims_are_closed_once_the_remainder_is_swept_and_the_pool_stays_solvent() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y1, n1, y2, n2) = (env.user(1000), env.user(1000), env.user(1000), env.user(1000));
    let a = overturned_call(&mut env, &c, &stream, &y1, &n1);
    let b = overturned_call(&mut env, &c, &stream, &y2, &n2);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.sweep_dispute_remainder(&a));
    let forfeited = env.core_cfg().dispute_forfeited[0] - forfeit0;
    assert!(forfeited > 0, "A's budget was unclaimed and is forfeited");
    // the wronged side of A is late: the claim is refused (before the fix it paid out of the swept tokens)
    assert_err(env.claim_dispute_payout(&a, &kp(&n1)), E::RemainderSwept);
    // the admin takes exactly the forfeited tokens ...
    ok(env.admin_sweep_pool(0, forfeited));
    // ... and B's claimant, whose call was not swept, is still paid in full from what is left
    let before = env.balance(&kp(&n2));
    ok(env.claim_dispute_payout(&b, &kp(&n2)));
    let got = env.balance(&kp(&n2)) - before;
    let d: onair_proof::Dispute = env.get(&h::p::dispute(&env.vpda(&b)));
    assert!(got > 0 && got <= d.slashed - d.reward, "B's wronged side is paid out of B's budget: {got}");
    assert!(env.pool_balance(0) >= env.core_cfg().dispute_forfeited[0], "the pool still covers what is forfeited");
}

/// An overturned call's remainder is only swept with its Dispute account: omitting it used to mark the call swept with the
/// overturn budget never forfeited (stranded in the pool for ever).
#[test]
fn n1_sweep_needs_the_dispute_of_an_overturned_verdict() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let call = overturned_call(&mut env, &c, &stream, &y, &n);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    assert_err(env.sweep_dispute_remainder_omit_dispute(&call), E::DisputeRequired);
    assert!(!env.call(&call).remainder_swept, "a refused sweep changes nothing");
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.sweep_dispute_remainder(&call));
    let d: onair_proof::Dispute = env.get(&h::p::dispute(&env.vpda(&call)));
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0 + (d.slashed - d.reward));
}

/// The Sentinel seed's compensation and the positions' claims are closed once swept, too.
#[test]
fn n1_seed_claim_is_closed_after_the_sweep() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let (y, n) = (env.user(2000), env.user(2000));
    let mut args = env.args(&stream);
    args.seed_each = 200 * UNIT;
    let (r, call) = env.try_open(&keeper, &stream, args);
    ok(r);
    ok(env.place(&y, &call, YES, 800 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    overturn(&mut env, &call, &kp(&house), outcome::NO);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    ok(env.sweep_dispute_remainder(&call));
    assert_err(env.claim_seed_dispute(&call), E::RemainderSwept);
    assert_err(env.claim_dispute_payout(&call, &kp(&n)), E::RemainderSwept);
}

/// A rider's overturn claim and the house void penalty claims are closed once the remainder was swept.
#[test]
fn n1_ride_and_void_penalty_claims_are_closed_after_the_sweep() {
    // riders
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let ride = env.start_ride(&c, &stream, YES);
    let (rider, nobody) = (env.user(1000), env.user(1000));
    ok(env.join(&rider, &ride, 100 * UNIT));
    let mut args = env.args(&stream);
    args.ride_rung = true;
    let call = env.open(&c, &stream, args);
    ok(env.place(&nobody, &call, NO, 100 * UNIT));
    let cc = env.call(&call);
    env.set_time(cc.lock_at);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, cc.drand_round);
    let _ = env.settle(&call);
    overturn(&mut env, &call, &kp(&c), outcome::YES);
    if env.call(&call).phase == phase::LOCKED {
        ok(env.settle(&call));
    }
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + onair_calls::state::RIDE_CLAIM_ESCAPE_SECS);
    ok(env.sweep_dispute_remainder(&call));
    assert_err(env.claim_ride_dispute(&call, &ride, &kp(&rider)), E::RemainderSwept);

    // house void penalty
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let call = withheld_house_call(&mut env, &house, &stream, &y, &n, 30, 10);
    assert_eq!(env.call(&call).void_penalty, 40 * UNIT);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.sweep_dispute_remainder(&call));
    // ZR5 (NF-D): the unseeded call's retained seed bonus (the players' stake again, 40) is forfeited with it, so the admin can sweep it
    assert_eq!(env.call(&call).retained_forfeit, 40 * UNIT);
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0 + 40 * UNIT + 40 * UNIT, "the unclaimed penalty and the retained bonus are forfeited");
    assert_err(env.claim_void_penalty(&call, &kp(&y)), E::RemainderSwept);
}

// ====================================================================== N2 the house no-reveal option is priced

/// The no-reveal void slashes the bond inside the void itself (nothing to crank, nothing to race): the whole players' stake
/// leaves the bond in the same transaction, the exposure is released after it, and the players take the penalty on top of
/// their refund.
#[test]
fn n2_withholding_slashes_the_bond_atomically_and_in_full() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let bond0 = env.creator_acct(&stream).bond[0];
    let call = withheld_house_call(&mut env, &house, &stream, &y, &n, 30, 10);
    let c = env.call(&call);
    assert!(c.void_penalty_set, "the penalty was set by the void itself");
    assert_eq!(c.void_penalty, 40 * UNIT, "100% of the players' stake");
    assert_eq!(bond0 - env.creator_acct(&stream).bond[0], 80 * UNIT, "the players' 100% plus the same again (R4 NF-D virtual seed bonus, kept in the dispute pool)");
    assert_eq!(env.creator_acct(&stream).exposure[0], 0, "exposure released after the slash");
    // the old crank has nothing left to do
    assert_err(env.penalize_house_void(&call), E::NoPenalty);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    ok(env.claim_void_penalty(&call, &kp(&y)));
    ok(env.claim_void_penalty(&call, &kp(&n)));
    assert_eq!(env.balance(&kp(&y)), 1000 * UNIT + 30 * UNIT, "refund plus 30/40 of the 40-point penalty");
    assert_eq!(env.balance(&kp(&n)), 1000 * UNIT + 10 * UNIT);
    env.check_conservation();
}

/// Withholding after seeing a losing outcome never pays: the operator's crony bets `s` on one side against an honest `o`; if it
/// loses and the reveal is withheld the crony gets its stake back plus its share of the penalty (= `s`), but the bond pays
/// `s + o`, so the pair is down `o`; revealing a win pays at most `o`. The fee on the win keeps even the 50/50 mix below zero.
#[test]
fn n2_withholding_never_pays_a_crony() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (crony, honest) = (env.user(1000), env.user(1000));
    let bond0 = env.creator_acct(&stream).bond[0];
    let call = withheld_house_call(&mut env, &house, &stream, &crony, &honest, 30, 10);
    ok(env.claim(&call, &kp(&crony)));
    ok(env.claim_void_penalty(&call, &kp(&crony)));
    let crony_gain = env.balance(&kp(&crony)) as i128 - 1000 * UNIT as i128;
    let bond_loss = (bond0 - env.creator_acct(&stream).bond[0]) as i128;
    let joint = crony_gain - bond_loss;
    assert_eq!(joint, -(50 * UNIT as i128), "withholding costs the pair the honest stake plus the bonus (R4 NF-D: the players' stake again)");
    // revealing a win pays the crony 98% of the honest stake at most
    let win = onair_math::calls::payout(30 * UNIT, 30 * UNIT, 10 * UNIT).unwrap() as i128 - 30 * UNIT as i128;
    assert!(win <= 10 * UNIT as i128);
    assert!(win + joint < 0, "betting, withholding on a loss and revealing on a win loses money on average");
}

/// A house Grade R verdict of outcome VOID is no longer a free exit: onair_proof refuses to write one, and one that is on
/// chain anyway (written before this fix) settles nothing, so the call voids as a no-reveal and the bond is slashed.
#[test]
fn n2_a_void_verdict_is_not_a_free_refund() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    // proof side: a Grade R VOID is refused
    h::ok(env.stack.reveal_window(&mut env.svm, &kp(&house), &call, window_secret(&call), cc.drand_round));
    let r = env.stack.settle_feed(&mut env.svm, &kp(&house), &call, onair_proof::grade::REPLAY, 0, outcome::VOID, cc.drand_round);
    h::expect_code(r, pe(ProofError::BadOutcome));
    // calls side: a FINAL Grade R VOID verdict (as an older program could have written it) does not settle the call
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    let vp = env.vpda(&call);
    let mut v: onair_proof::Verdict = env.get(&vp);
    v.outcome = outcome::VOID;
    v.status = status::FINAL;
    // R3-1: a VOID the dispute system made of the operator's YES / NO verdict (original_outcome kept) is no withheld reveal;
    // one with no original outcome is not a dispute's work and still settles nothing
    v.original_outcome = outcome::NONE;
    env.put_proof(&vp, &v);
    assert_err(env.settle(&call), E::HouseNeedsReplay);
    env.set_time(cc.reveal_deadline + 1);
    let bond0 = env.creator_acct(&stream).bond[0];
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.void_reason), (phase::VOIDED, onair_calls::state::void_reason::NO_REVEAL));
    assert_eq!(c.void_penalty, 40 * UNIT);
    assert_eq!(bond0 - env.creator_acct(&stream).bond[0], 80 * UNIT, "the players' 100% plus the same again (R4 NF-D virtual seed bonus, kept in the dispute pool)");
    // the FINAL verdict makes the claims "over" at once, but the penalty is not swept (forfeited) before the players had the
    // claim grace: a cranker cannot sweep it away in the same block
    assert_err(env.sweep_dispute_remainder(&call), E::CloseNotReady);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim_void_penalty(&call, &kp(&y)));
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    ok(env.sweep_dispute_remainder(&call));
}

/// A stale void (nobody settled, no verdict) of a house call slashes too, in the void_forward itself.
#[test]
fn n2_stale_house_void_slashes_in_the_same_transaction() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + onair_math::calls::STALE_VOID_SECS + 1);
    let bond0 = env.creator_acct(&stream).bond[0];
    let stranger = env.user(0);
    ok(env.void_forward(&stranger, &call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.void_reason), (phase::VOIDED, onair_calls::state::void_reason::STALE));
    assert_eq!(c.void_penalty, 40 * UNIT);
    assert_eq!(bond0 - env.creator_acct(&stream).bond[0], 80 * UNIT, "the players' 100% plus the same again (R4 NF-D virtual seed bonus, kept in the dispute pool)");
    assert_eq!(env.creator_acct(&stream).exposure[0], 0);
}

/// The void cannot be done without the slash: a cranker (or the operator) that leaves the pool accounts out gets an error, the
/// call stays open for the next honest crank.
#[test]
fn n2_the_void_cannot_skip_the_slash_by_leaving_accounts_out() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let mut ix = env.ix_settle(&call);
    let bv = h::p::bond_vault(0);
    for m in ix.accounts.iter_mut() {
        if m.pubkey == bv {
            m.pubkey = onair_calls::ID; // an optional account left out
            m.is_writable = false;
        }
    }
    let k = env.keeper.insecure_clone();
    assert_err(env.send(&[ix], &k, &[]), E::MissingCoreAccounts);
    assert_eq!(env.call(&call).phase, phase::LOCKED);
    ok(env.settle(&call));
    assert_eq!(env.call(&call).void_penalty, 40 * UNIT);
}

// ====================================================================== N3 house stakes cannot brick the next seed

/// A small house bond (1,000 points: exposure cap 800, one wallet 5% = 40, one call's players 25% = 200, the top 10% = 80 kept
/// back) cannot be saturated by bettors: a wallet is capped per call, the players of a call are capped, and the reserve stays
/// free so the next open_call (whose Sentinel seed is exposure too) always fits.
#[test]
fn n3_house_stakes_are_capped_and_the_next_seed_still_opens() {
    let mut env = Env::new();
    let house = env.stack.creator(&mut env.svm, true, 1_000 * UNIT);
    let stream = env.create_stream(&house, 1, None);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let users: Vec<Keypair> = (0..6).map(|_| env.user(1000)).collect();
    // one wallet: 40 across both sides, not one point more
    let args = env.args(&stream);
    let call1 = env.open(&house, &stream, args);
    ok(env.place(&users[0], &call1, YES, 25 * UNIT));
    ok(env.place(&users[0], &call1, NO, 15 * UNIT));
    assert_err(env.place(&users[0], &call1, YES, 1), E::WalletCap);
    // R3-7: four big wallets fill the open 80% (160) of the call's 200; a fifth big one is refused, but ten fresh wallets within
    // 2% of the cap (4 each) still enter the entry reserve and fill the call; a further wallet is refused by the per-call cap
    let smalls: Vec<Keypair> = (0..10).map(|_| env.user(1000)).collect();
    for u in &users[1..4] {
        ok(env.place(u, &call1, YES, 40 * UNIT));
    }
    assert_err(env.place(&users[4], &call1, NO, 40 * UNIT), E::HouseCallCap);
    for u in &smalls {
        ok(env.place(u, &call1, NO, 4 * UNIT));
    }
    assert_err(env.place(&users[5], &call1, NO, UNIT), E::HouseCallCap);
    assert_eq!(env.creator_acct(&stream).exposure[0], 200 * UNIT);
    // the same wallets fill two more calls (the wallet cap is per call): 600 of the 720 players may use
    for _ in 0..2 {
        let args = env.args(&stream);
        let call = env.open(&house, &stream, args);
        for u in &users[0..4] {
            ok(env.place(u, &call, YES, 40 * UNIT));
        }
        for u in &smalls {
            ok(env.place(u, &call, NO, 4 * UNIT));
        }
    }
    let args = env.args(&stream);
    let call4 = env.open(&house, &stream, args);
    for u in &users[0..3] {
        ok(env.place(u, &call4, YES, 40 * UNIT)); // 720: the cap less the reserve
    }
    assert_eq!(env.creator_acct(&stream).exposure[0], 720 * UNIT);
    assert_err(env.place(&users[3], &call4, YES, 1), E::HouseHeadroom);
    // the next call still opens with its Sentinel seed (2 x 30), which lives in the reserve
    let mut args = env.args(&stream);
    args.seed_each = 30 * UNIT;
    let (r, _call5) = env.try_open(&keeper, &stream, args);
    ok(r);
    assert_eq!(env.creator_acct(&stream).exposure[0], 780 * UNIT);
}

/// The limits are the admin's to tune, and a creator stream is not limited at all.
#[test]
fn n3_limits_are_tunable_and_creator_streams_are_unlimited() {
    let mut env = Env::new();
    let house = env.stack.creator(&mut env.svm, true, 1_000 * UNIT);
    let stream = env.create_stream(&house, 1, None);
    let u = env.user(1000);
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&u, &call, YES, 40 * UNIT));
    assert_err(env.place(&u, &call, YES, 1), E::WalletCap);
    ok(env.set_house_params(0, 1_000, 0, 0, 0)); // wallet 10% = 80
    ok(env.place(&u, &call, YES, 40 * UNIT));
    assert_err(env.place(&u, &call, YES, 1), E::WalletCap);
    // out of range values are refused
    assert_err(env.set_house_params(10_001, 0, 0, 0, 0), E::BadParams);
    assert_err(env.set_house_params(0, 0, 10_000, 0, 0), E::BadParams);
    // a creator stream with a big bet is untouched
    let c = env.creator(false);
    let s2 = env.create_stream(&c, 1, None);
    let big = env.user(100_000);
    let args = env.args(&s2);
    let call2 = env.open(&c, &s2, args);
    ok(env.place(&big, &call2, YES, 50_000 * UNIT));
}

/// A rider's holding on a house ride (its current value) is bound by the same wallet cap, and the ride's whole block by the
/// per-call cap, between rungs too.
#[test]
fn n3_house_ride_holdings_are_capped() {
    let mut env = Env::new();
    let house = env.stack.creator(&mut env.svm, true, 1_000 * UNIT);
    let stream = env.create_stream(&house, 1, None);
    let ride = env.start_ride(&house, &stream, YES);
    let r = env.user(1000);
    ok(env.join(&r, &ride, 40 * UNIT));
    assert_err(env.join(&r, &ride, UNIT), E::WalletCap);
    // four more wallets fill the block's per-call cap (5 x 40 = 200); a sixth rider would pass it
    let others: Vec<Keypair> = (0..5).map(|_| env.user(1000)).collect();
    for o in &others[..4] {
        ok(env.join(o, &ride, 40 * UNIT));
    }
    assert_err(env.join(&others[4], &ride, 40 * UNIT), E::HouseCallCap);
}

// ====================================================================== N4 / N5 Real mode

/// One wallet cannot fill the Real per-call pot cap: it may hold 25% of it on one call (both sides together); other wallets
/// still get in.
#[test]
fn n4_one_wallet_cannot_fill_the_real_pot_cap() {
    let mut env = Env::new();
    env.real_init();
    let _rs = env.real_resolvers(10); // 5 SOL staked: the default pot cap
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 100 * SOL);
    let stream = env.real_stream(&c, 1);
    let (r, call) = env.open_real(&c, &stream);
    ok(r);
    let (whale, fan) = (env.real_user(5 * SOL), env.real_user(5 * SOL));
    ok(env.place_real(&whale, &call, YES, SOL));
    ok(env.place_real(&whale, &call, NO, SOL / 4));
    assert_err(env.place_real(&whale, &call, YES, 1), E::WalletCap);
    assert_err(env.place_real(&whale, &call, NO, 1), E::WalletCap);
    ok(env.place_real(&fan, &call, NO, SOL));
    // the admin can widen the share
    ok(env.set_house_params(0, 0, 0, 5_000, 0));
    ok(env.place_real(&whale, &call, YES, SOL / 4));
}

/// The AI fast-path ceiling of Real mode sits below the pot cap, so a Real call near the cap goes to a review panel.
#[test]
fn n5_real_calls_above_the_fast_ceiling_wait_for_a_review_panel() {
    let mut env = Env::new();
    env.real_init();
    let _rs = env.real_resolvers(10);
    let ceiling = env.proof_cfg().ai_fast_max_pot[1];
    assert!(ceiling < onair_calls::state::REAL_POT_CAP_DEFAULT, "the ceiling is below the default cap");
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 100 * SOL);
    let stream = env.real_stream(&c, 1);
    let mut got = vec![];
    // a pot at the ceiling (inside the 25% wallet share per wallet), then one a bit over it
    for extra in [0u64, SOL / 2] {
        let (r, call) = env.open_real(&c, &stream);
        ok(r);
        let (a, b, d) = (env.real_user(2 * SOL), env.real_user(2 * SOL), env.real_user(2 * SOL));
        ok(env.place_real(&a, &call, YES, SOL));
        ok(env.place_real(&b, &call, NO, SOL / 2));
        ok(env.place_real(&d, &call, NO, SOL / 2));
        if extra > 0 {
            ok(env.place_real(&a, &call, YES, SOL / 4));
            let e = env.real_user(2 * SOL);
            ok(env.place_real(&e, &call, NO, extra - SOL / 4));
        }
        env.warp(20);
        ok(env.lock(&call));
        let cc = env.call(&call);
        env.set_time(cc.watch_ends_at);
        h::ok(env.stack.ai_verdict(&mut env.svm, &kp(&c), &call, 1, outcome::YES, true, 9_500));
        let v: onair_proof::Verdict = env.get(&env.vpda(&call));
        got.push((env.call(&call).total().unwrap(), v.status));
    }
    assert_eq!(got[0].0, ceiling);
    assert_eq!(got[0].1, status::PROVISIONAL, "a pot of {} is at the ceiling: the fast path", got[0].0);
    assert!(got[1].0 > ceiling);
    assert_eq!(got[1].1, status::PENDING, "a pot of {} is over the ceiling: a panel reviews it", got[1].0);
}

// ====================================================================== N6 the feed key does not bet

/// The key that signs a creator stream's Grade F verdicts cannot place a call or ride on that stream.
#[test]
fn n6_the_feed_key_cannot_bet_or_ride_on_its_own_stream() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let feed = env.stack.feed(&kp(&c));
    env.user_for(&feed, 1000);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    assert_err(env.place(&feed, &call, YES, UNIT), E::FeedKeyBarred);
    let ride = env.start_ride(&c, &stream, YES);
    assert_err(env.join(&feed, &ride, 10 * UNIT), E::FeedKeyBarred);
    let fan = env.user(100);
    ok(env.place(&fan, &call, YES, UNIT));
    ok(env.join(&fan, &ride, 10 * UNIT));
}

// ====================================================================== N7 the cluster tag is never off

/// initialize derives a non-zero cluster tag (the settle message is always bound to a cluster) and the admin cannot zero or replace it.
#[test]
fn n7_the_cluster_tag_is_set_at_init_and_never_zero() {
    let mut env = Env::new();
    assert_ne!(env.proof_cfg().cluster_tag, [0u8; 32], "derived by initialize");
    assert_eq!(env.proof_cfg().cluster_tag, env.stack.cluster_tag);
    let admin = env.stack.core.admin.insecure_clone();
    let cfg = env.proof_cfg();
    // R3-8: an all-zero argument keeps the live tag (it never zeroes it); a different non-zero tag is refused
    let i = update_extra_params_ix(&env, cfg.real_resolver_stake, cfg.notice_secs, cfg.ai_fast_max_pot, [0u8; 32]);
    ok(env.send(&[i], &admin, &[]));
    assert_eq!(env.proof_cfg().cluster_tag, env.stack.cluster_tag, "zero kept the live tag");
    // a feed signature over the zero tag does not verify, the one over the derived tag does
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y, n) = (env.user(100), env.user(100));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, 10 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    let real_tag = env.stack.cluster_tag;
    env.stack.cluster_tag = [0u8; 32];
    assert!(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0).is_err());
    env.stack.cluster_tag = real_tag;
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0));
}

// ====================================================================== N8 reveal grace

/// A house call's reveal deadline is the watch end plus the configured grace: 120 s by default (was 60), configurable between
/// 120 and 600 s (R3-10: the minimum was 30), and a call keeps the grace it was opened with through lock_call.
#[test]
fn n8_the_reveal_grace_is_120_seconds_and_configurable() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    env.warp(20);
    ok(env.lock(&call));
    let c = env.call(&call);
    assert_eq!(c.reveal_deadline - c.watch_ends_at, 120);
    assert_err(env.set_house_params(0, 0, 0, 0, 119), E::BadParams);
    assert_err(env.set_house_params(0, 0, 0, 0, 601), E::BadParams);
    ok(env.set_house_params(0, 0, 0, 0, 300));
    let args = env.args(&stream);
    let call2 = env.open(&house, &stream, args);
    env.warp(20);
    ok(env.lock(&call2));
    let c2 = env.call(&call2);
    assert_eq!(c2.reveal_deadline - c2.watch_ends_at, 300);
    // the first call kept its own deadline
    assert_eq!(env.call(&call).reveal_deadline - env.call(&call).watch_ends_at, 120);
    // the proof program bounds verdict latency with the largest grace, and the exit delay stays above it
    assert_eq!(onair_proof::params::REVEAL_GRACE_MAX_SECS, onair_calls::state::REVEAL_GRACE_MAX_SECS);
    assert!(onair_proof::params::EXIT_DELAY_SECS > onair_proof::params::VERDICT_LATEST_SECS + env.proof_cfg().dispute_window);
    assert!(onair_proof::params::VERDICT_LATEST_SECS >= onair_calls::state::REVEAL_GRACE_MAX_SECS + onair_math::calls::STALE_VOID_SECS);
}

// ====================================================================== N9 unstake_resolver size

fn tx_size(ixs: &[solana_instruction::Instruction], payer: &Pubkey) -> usize {
    let msg = solana_message::Message::new(ixs, Some(payer));
    1 + 64 * msg.header.num_required_signatures as usize + msg.serialize().len()
}

fn compute_budget_ixs() -> Vec<solana_instruction::Instruction> {
    let cb = anchor_lang::pubkey!("ComputeBudget111111111111111111111111111111");
    let mut limit = vec![2u8];
    limit.extend_from_slice(&200_000u32.to_le_bytes());
    let mut price = vec![3u8];
    price.extend_from_slice(&1_000u64.to_le_bytes());
    vec![
        solana_instruction::Instruction { program_id: cb, accounts: vec![], data: limit },
        solana_instruction::Instruction { program_id: cb, accounts: vec![], data: price },
    ]
}

/// With at least REAL_MIN_RESOLVERS other resolvers the exit does not need the 16 floor-shard accounts at all (the usual case:
/// the transaction is the 8 base accounts); only a thin registry passes them, and even then, with compute-budget instructions,
/// the transaction fits a legacy transaction (and an address lookup table of the 16 fixed PDAs shrinks it further).
#[test]
fn n9_unstake_needs_no_shards_when_the_registry_is_deep_and_fits_a_transaction_when_thin() {
    let mut env = Env::new();
    let rs: Vec<Keypair> = (0..8).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let r = &rs[0];
    let w = kp(r);
    ok(env.send(&[request_unstake(&w, 0)], r, &[]));
    env.warp(onair_proof::params::EXIT_DELAY_SECS + 1);
    let to = h::token_account(&mut env.svm, &h::p::pts_mint(), &w, 0);
    // thin: leave 5 others, the shards are required again
    let mut reg: onair_proof::ResolverRegistry = env.get(&h::p::registry());
    let deep = reg.entries.clone();
    let me = deep.iter().position(|e| e.wallet == w).unwrap();
    reg.entries = deep.iter().enumerate().filter(|(i, _)| *i == me || *i < 5).map(|(_, e)| e.clone()).collect();
    assert_eq!(reg.entries.len(), if me < 5 { 5 } else { 6 });
    reg.entries.truncate(6);
    env.put_proof(&h::p::registry(), &reg);
    let mut bare = unstake_ix(&w, &to, 0);
    bare.accounts.truncate(bare.accounts.len() - 16);
    h::expect_code(h::send(&mut env.svm, &[bare.clone()], r, &[]), pe(ProofError::BadFloorShards));
    // size of the thin transaction (16 shards + two compute-budget instructions) and of the usual one
    let mut thin = compute_budget_ixs();
    thin.push(unstake_ix(&w, &to, 0));
    let thin_size = tx_size(&thin, &w);
    let mut usual = compute_budget_ixs();
    usual.push(bare.clone());
    let usual_size = tx_size(&usual, &w);
    assert!(thin_size <= 1232, "the thin-registry exit fits a legacy transaction: {thin_size} bytes");
    assert!(usual_size <= 600, "the usual exit is small: {usual_size} bytes");
    assert!(usual_size + 400 < thin_size);
    // deep again: no shard accounts needed
    reg.entries = deep;
    env.put_proof(&h::p::registry(), &reg);
    h::ok(h::send(&mut env.svm, &[bare], r, &[]));
}

// ====================================================================== N10 bootstrap order

/// The devnet bootstrap path: the house bond posted and the Real pool created and staked before any house or Real call opens
/// (the order the bootstrap script runs them in); the calls then open normally.
#[test]
fn n10_bond_and_real_pool_bootstrap_order_opens_house_and_real_calls() {
    let mut env = Env::new();
    // no bond: refused; bond posted: opens
    let house = env.stack.creator(&mut env.svm, true, 0);
    let stream = env.create_stream(&house, 1, None);
    let args = env.args(&stream);
    let (r, _) = env.try_open(&house, &stream, args.clone());
    assert_err(r, E::HouseBondRequired);
    h::bond(&mut env.svm, &house, 0, 1_000 * UNIT);
    let (r, _) = env.try_open(&house, &stream, args);
    ok(r);
    // Real: the pool must stake the pot cap (10 x 0.5 SOL) before a Real call opens
    env.real_init();
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 100 * SOL);
    let real_stream = env.real_stream(&c, 1);
    let (r, _) = env.open_real(&c, &real_stream);
    assert_err(r, E::TooFewResolvers);
    let _rs = env.real_resolvers(10);
    let (r, _) = env.open_real(&c, &real_stream);
    ok(r);
}

// ====================================================================== P1-02 market subjects

/// A market subject has a verdict latency bound too (end_ts + MARKET_VERDICT_LATEST_SECS): a non-VOID verdict after it is
/// refused, a VOID one is not, and one inside the bound lands. update_params keeps the exit delay above the larger bound.
#[test]
fn p1_02_market_subjects_have_a_latest_verdict_time() {
    let mut env = Env::new();
    let c = env.creator(false);
    let auth = kp(&c);
    // a MarketLink fixture: owned by onair_markets with its discriminator, mode 0, end_ts, zero liquidity
    let end_ts = env.now() + 10_000;
    let mut data = vec![0u8; 400];
    data[..8].copy_from_slice(&onair_proof::market_link_discriminator());
    data[onair_proof::params::MARKET_LINK_MODE_OFFSET] = 0;
    data[onair_proof::params::MARKET_LINK_END_TS_OFFSET..onair_proof::params::MARKET_LINK_END_TS_OFFSET + 8].copy_from_slice(&end_ts.to_le_bytes());
    data[onair_proof::params::MARKET_LINK_LP_OFFSET..onair_proof::params::MARKET_LINK_LP_OFFSET + 8].copy_from_slice(&(100 * UNIT).to_le_bytes());
    let mut subjects = vec![];
    for _ in 0..3u8 {
        let k = Pubkey::new_unique();
        env.put_raw(&k, &onair_core::MARKETS_PROGRAM_ID, data.clone());
        subjects.push(k);
    }
    let latest = end_ts + onair_proof::params::MARKET_VERDICT_LATEST_SECS;
    env.set_time(latest + 1);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &subjects[0], onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::expect_code(r, pe(ProofError::VerdictTooLate));
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &subjects[1], onair_proof::grade::FEED, 0, outcome::VOID, 0));
    env.set_time(latest);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &subjects[2], onair_proof::grade::FEED, 0, outcome::NO, 0));
    // the exit delay stays above the larger of the two bounds plus the dispute window
    assert!(
        onair_proof::params::EXIT_DELAY_SECS
            > onair_proof::params::VERDICT_LATEST_SECS.max(onair_proof::params::MARKET_VERDICT_LATEST_SECS) + env.proof_cfg().dispute_window
    );
}
