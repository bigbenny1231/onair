//! Audit (verify-calls): tests written to PASS once the bug is fixed; they FAIL on the audited code.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;

use calls_helpers::stack::h;
use calls_helpers::*;
use onair_calls::errors::CallsError as E;
use onair_math::calls as m;
use onair_proof::{outcome, panel_kind, status};
use solana_signer::Signer;
use anchor_lang::prelude::Pubkey;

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
    // a dust rider block can no longer be built: the minimum ride stake is 1 point
    assert_err(env.join(&dust, &ride, 1), E::RideStakeTooSmall);
    ok(env.join(&dust, &ride, UNIT));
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
    // Truth is YES: the ride stays busted on the provisional verdict (it never waits for FINAL), and the
    // rider recovers their block from the overturn payout: the creator's slash less the disputer's
    // reward, shared pro rata with the other wronged claimants (here the rider block is the whole YES side).
    let before = env.balance(&kp(&rider));
    ok(env.claim_ride_dispute(&call, &ride, &kp(&rider)));
    let got = env.balance(&kp(&rider)) - before;
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    let d: onair_proof::Dispute = env.get(&calls_helpers::stack::h::p::dispute(&env.vpda(&call)));
    let budget = d.slashed - d.reward;
    let cc = env.call(&call);
    let owed = m::payout(100 * UNIT, cc.yes_pool, cc.no_pool).unwrap();
    let cap = owed;
    let want = ((owed as u128) * (budget.min(cap) as u128) / (cap as u128)) as u64;
    assert_eq!(v.status, status::OVERTURNED);
    assert!(got > 0 && got == want, "rider recovered {got}, want {want} of {owed} owed (budget {budget})");
    assert_eq!(cc.dispute_paid, got);
    // once only
    assert_err(env.claim_ride_dispute(&call, &ride, &kp(&rider)), E::AlreadyClaimed);
    // the ride's accounts close: rider (claim done), then the ride; rent goes back to whoever paid it
    let rp = calls_helpers::rider_pda(&ride, &kp(&rider));
    let rent = env.svm.get_account(&rp).unwrap().lamports;
    let paid_by = env.get::<onair_calls::state::RidePosition>(&rp).rent_payer;
    assert_eq!(paid_by, kp(&rider));
    let b0 = env.svm.get_balance(&paid_by.to_bytes().into()).unwrap();
    ok(env.close_ride_position(&ride, &kp(&rider)));
    assert_eq!(env.svm.get_balance(&paid_by.to_bytes().into()).unwrap(), b0 + rent);
    ok(env.close_ride(&ride));
    assert!(env.svm.get_account(&ride).is_none() || env.svm.get_account(&ride).unwrap().lamports == 0);
}

/// CALLS-3: a rider's busted block is not claimable by someone who was not on the ride, and the claim
/// needs a real overturn of the busting call.
#[test]
fn calls3_rider_claim_needs_overturn() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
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
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    assert_eq!(env.ride(&ride).status, onair_calls::state::ride_status::BUSTED);
    assert_eq!(env.ride(&ride).bust_call, call);
    // busted riders can cash out (zero) without losing the record of their block
    ok(env.cash_out(&rider, &ride));
    let rp: onair_calls::state::RidePosition = env.get(&calls_helpers::rider_pda(&ride, &kp(&rider)));
    assert_eq!((rp.shares, rp.bust_shares), (0, 100 * UNIT));
    // not overturned: nothing to claim, and the position cannot close while the verdict is provisional
    assert!(env.claim_ride_dispute(&call, &ride, &kp(&rider)).is_err(), "no dispute, nothing to claim");
    assert_err(env.close_ride_position(&ride, &kp(&rider)), E::CloseNotReady);
}

/// CALLS-1: close instructions return rent to whoever paid it, only once nothing more can be claimed.
#[test]
fn calls1_close_lifecycle_returns_rent() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (a, b) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&a, &call, YES, 100 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    let cc = env.call(&call);
    assert_eq!(cc.open_positions, 2);
    assert_eq!(cc.rent_payer, kp(&c));
    assert_err(env.close_call(&call), E::CloseNotReady); // still open
    env.set_time(cc.lock_at);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    assert_err(env.close_position(&call, &kp(&a)), E::CloseNotReady); // not claimed yet
    ok(env.claim(&call, &kp(&a)));
    ok(env.claim(&call, &kp(&b)));
    // the verdict is only PROVISIONAL: a dispute could still overturn it, so nothing closes
    assert_err(env.close_position(&call, &kp(&a)), E::CloseNotReady);
    // dispute window passes, verdict finalizes
    let vk = env.vpda(&call);
    let v: onair_proof::Verdict = env.get(&vk);
    env.set_time(v.dispute_ends_at);
    calls_helpers::stack::h::ok(env.stack.finalize(&mut env.svm, &call));
    assert_err(env.close_call(&call), E::CloseNotReady); // positions still open
    for u in [&a, &b] {
        let pk = calls_helpers::position_pda(&call, &kp(u));
        let rent = env.svm.get_account(&pk).unwrap().lamports;
        let payer = env.get::<onair_calls::state::Position>(&pk).rent_payer;
        assert_eq!(payer, kp(u));
        let b0 = env.svm.get_balance(&payer.to_bytes().into()).unwrap();
        ok(env.close_position(&call, &kp(u)));
        assert_eq!(env.svm.get_balance(&payer.to_bytes().into()).unwrap(), b0 + rent);
    }
    assert_eq!(env.call(&call).open_positions, 0);
    let cs0 = env.stream(&stream);
    let c0 = env.call(&call);
    let dust = c0.yes_pool + c0.no_pool - c0.paid_out - c0.fee_total;
    let rent = env.svm.get_account(&call).unwrap().lamports;
    let b0 = env.svm.get_balance(&c0.rent_payer.to_bytes().into()).unwrap();
    ok(env.release_exposure(&call)); // deferred creator exposure (RT-A-2) goes first
    ok(env.close_call(&call));
    assert_eq!(env.svm.get_balance(&c0.rent_payer.to_bytes().into()).unwrap(), b0 + rent);
    assert!(env.svm.get_account(&call).map(|a| a.lamports == 0).unwrap_or(true));
    assert_eq!(env.stream(&stream).protocol_fees, cs0.protocol_fees + dust);
}

/// RT-A-2 follow-up: a SETTLED call that still holds deferred creator exposure cannot be closed (that would destroy
/// the only record and strand the exposure in onair_core); once release_call_exposure runs, it closes.
#[test]
fn rt_a2_close_call_refused_while_exposure_held() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (a, b) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&a, &call, YES, 100 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    let cc = env.call(&call);
    env.set_time(cc.lock_at);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    assert!(env.call(&call).exposure > 0, "PROVISIONAL YES keeps the creator exposure on the call");
    ok(env.claim(&call, &kp(&a)));
    ok(env.claim(&call, &kp(&b)));
    let vk = env.vpda(&call);
    let v: onair_proof::Verdict = env.get(&vk);
    env.set_time(v.dispute_ends_at);
    calls_helpers::stack::h::ok(env.stack.finalize(&mut env.svm, &call));
    for u in [&a, &b] {
        ok(env.close_position(&call, &kp(u)));
    }
    assert_eq!(env.call(&call).open_positions, 0);
    // FINAL, claims over, positions closed: only the held exposure stops the close
    assert_err(env.close_call(&call), E::CloseNotReady);
    assert!(env.svm.get_account(&call).is_some_and(|x| x.lamports > 0), "call still exists");
    ok(env.release_exposure(&call));
    assert_eq!(env.call(&call).exposure, 0);
    ok(env.close_call(&call));
}

/// PROGRAMS-CROSS-1: init_config only for the program's upgrade authority.
#[test]
fn calls_init_config_rejects_non_upgrade_authority() {
    let mut env = Env::new();
    // Env::new already ran init_config as the upgrade authority; a fresh svm shows the rejection.
    let mut svm = calls_helpers::stack::svm_with(&[("onair_calls", onair_calls::ID)]);
    let attacker = calls_helpers::stack::h::funded(&mut svm);
    let k = kp(&attacker);
    let mk = |auth: Option<Pubkey>, svm: &mut litesvm::LiteSVM| {
        calls_helpers::stack::deploy_upgradeable(svm, onair_calls::ID, "onair_calls", auth);
        calls_ix(
            onair_calls::accounts::InitConfig {
                admin: k,
                program: onair_calls::ID,
                program_data: calls_helpers::program_data_pda(),
                config: calls_helpers::config_pda(),
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::InitConfig { keeper: k, fee_recipients: [k, k, k] },
        )
    };
    let other = Pubkey::new_unique();
    let ix = mk(Some(other), &mut svm);
    let r = calls_helpers::stack::h::send(&mut svm, &[ix], &attacker, &[]);
    assert!(r.is_err(), "init_config accepted a signer that is not the upgrade authority");
    let ix = mk(None, &mut svm); // immutable program: nobody may init
    assert!(calls_helpers::stack::h::send(&mut svm, &[ix], &attacker, &[]).is_err());
    let ix = mk(Some(k), &mut svm);
    calls_helpers::stack::h::ok(calls_helpers::stack::h::send(&mut svm, &[ix], &attacker, &[]));
    let _ = &mut env;
}

/// CALLS-4 (math): a clamped index never values the block above what it was paid.
#[test]
fn calls4_clamped_index_never_overvalues() {
    let p = m::payout(1, 1, 19_000_000_000).unwrap();
    let i = m::index_after_survive(1, p, m::INDEX_SCALE).unwrap();
    assert_eq!(i, u64::MAX);
    assert!(m::ride_value(1, i).unwrap() <= p);
}

/// r2 CALLS-1: a busted rider can still close their RidePosition and the RideRound after the busting Call was closed.
#[test]
fn r2_busted_rider_closes_after_the_bust_call_is_closed() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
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
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    assert_eq!(env.ride(&ride).status, onair_calls::state::ride_status::BUSTED);
    ok(env.claim(&call, &kp(&nobody)));
    // the verdict becomes FINAL, the only position closes, then the call itself
    let vk = env.vpda(&call);
    let v: onair_proof::Verdict = env.get(&vk);
    env.set_time(v.dispute_ends_at);
    calls_helpers::stack::h::ok(env.stack.finalize(&mut env.svm, &call));
    ok(env.close_position(&call, &kp(&nobody)));
    ok(env.release_exposure(&call));
    ok(env.close_call(&call));
    assert!(env.svm.get_account(&call).map(|a| a.lamports == 0).unwrap_or(true));
    // the rider (never cashed out) and the ride still close
    ok(env.close_ride_position(&ride, &kp(&rider)));
    ok(env.close_ride(&ride));
    assert!(env.svm.get_account(&ride).map(|a| a.lamports == 0).unwrap_or(true));
}

/// r2 proof: a disputer who closed their token account cannot freeze their own dispute (or the creator's hold);
/// the cranker's rule_dispute / lapse_dispute recreates the associated account and pays the bond into it.
#[test]
fn r2_lapse_dispute_completes_and_parks_the_refund_when_the_disputer_has_no_token_account() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let _rs: Vec<_> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (y, n) = (env.user(1000), env.user(1000));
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
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    // the disputer drains and closes their token account
    env.svm.set_account(dtoken, solana_account::Account::default()).unwrap();
    env.warp(onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    // P1-06: the lapse completes without a cranker-funded ATA; the refund is parked on the dispute for the disputer to pull
    assert!(!env.exists(&dtoken), "no account was recreated for the disputer");
    let v = h::p::verdict_of(&auth, &call);
    let disp: onair_proof::Dispute = env.get(&h::p::dispute(&v));
    assert_eq!(disp.refund_owed, 20 * UNIT, "the bond is parked for the disputer");
}
