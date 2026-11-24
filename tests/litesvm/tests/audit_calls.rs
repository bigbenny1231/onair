//! Audit (verify-calls): tests written to PASS once the bug is fixed; they FAIL on the audited code.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;

use calls_helpers::*;
use onair_calls::errors::CallsError as E;
use onair_math::calls as m;
use onair_proof::{outcome, panel_kind, status};
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

/// CALLS-2 / PROGRAMS-CROSS-4: the keeper may not seed Sentinel money into a creator (non-house) stream.
#[test]
fn calls2_keeper_cannot_seed_creator_stream() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let mut args = env.args(&stream);
    args.seed_each = 200 * UNIT;
    let (r, _call) = env.try_open(&keeper, &stream, args);
    assert_err(r, E::SeedNotAllowed);
}

/// CALLS-4 (math half): the dust-rider index overflows u64.
#[test]
fn calls4_index_after_survive_overflows_math() {
    let p = m::payout(1, 1, 19_000_000_000).unwrap();
    assert!(m::index_after_survive(1, p, m::INDEX_SCALE).is_some(), "index must be representable or clamped");
}

/// CALLS-4: settle_call must not brick a call (stuck forever, void_forward refuses with VerdictInFlight).
#[test]
fn calls4_dust_rider_does_not_brick_settle() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let ride = env.start_ride(&c, &stream, YES);
    let dust = env.user(1);
    let whale = env.user(20_000);
    ok(env.join(&dust, &ride, 1)); // 1 raw unit = 1 share
    let mut args = env.args(&stream);
    args.ride_rung = true;
    let call = env.open(&c, &stream, args);
    ok(env.place(&whale, &call, NO, 20_000 * UNIT));
    let cc = env.call(&call);
    env.set_time(cc.lock_at);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    let r = env.settle(&call);
    if r.is_err() {
        // and nobody can unstick it either
        env.set_time(cc.watch_ends_at + m::STALE_VOID_SECS + 10);
        let k = env.keeper.insecure_clone();
        let vf = env.void_forward(&k, &call);
        assert!(vf.is_ok(), "settle reverts ({:?}) and void_forward refuses ({:?})", r.err().map(|e| e.err), vf.err().map(|e| e.err));
    }
}

/// CALLS-3: a wrong PROVISIONAL verdict busts the ride; the overturn must not leave the riders with nothing.
#[test]
fn calls3_overturn_does_not_strand_riders() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    for _ in 0..5 {
        let r = env.stack.resolver(&mut env.svm);
        env.resolvers.push(r);
    }
    let ride = env.start_ride(&c, &stream, YES);
    let rider = env.user(1000);
    let nobody = env.user(1000);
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
    // creator posts a WRONG verdict (NO); the truth is YES
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, cc.drand_round);
    let _ = env.settle(&call); // a fix may defer settling while PROVISIONAL
    let cauth = kp(&c);
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &cauth, 0, outcome::YES, 100 * UNIT);
    solana_signer::Signer::pubkey(&_d);
    calls_helpers::stack::h::ok(r);
    calls_helpers::stack::h::ok(env.stack.draw_panel(&mut env.svm, &call, &cauth, panel_kind::DISPUTE));
    let rs: Vec<solana_keypair::Keypair> = env.resolvers.iter().map(|k| k.insecure_clone()).collect();
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| outcome::YES);
    calls_helpers::stack::h::ok(env.stack.rule_dispute(&mut env.svm, &call, &cauth, 0, &dtoken));
    if env.call(&call).phase == onair_calls::state::phase::LOCKED {
        ok(env.settle(&call)); // corrected outcome YES
    }
    // Truth is YES: the rider block survived and is owed at least its stake.
    let before = env.balance(&kp(&rider));
    let _ = env.cash_out(&rider, &ride);
    let got = env.balance(&kp(&rider)) - before;
    assert!(got >= 100 * UNIT, "rider recovered {got} of 100 points staked on the correct outcome");
}
