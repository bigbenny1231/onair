//! onair_calls integration tests (LiteSVM). Build first:
//!   scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof quorum_vaults onair_calls'
//!   cargo test -p onair-litesvm-tests --test calls
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;

use anchor_lang::prelude::Pubkey;
use calls_helpers::stack::h;
use calls_helpers::*;
use onair_calls::errors::CallsError as E;
use onair_calls::events;
use onair_calls::state::{phase, ride_status};
use onair_math::calls as m;
use onair_proof::{outcome, status};
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

/// An account of an unrelated program: onair_proof reads no mode or timing from it (simulates a subject it
/// could not read when the verdict was written, to reach the consumers' backstops).
fn foreign_account() -> solana_account::Account {
    solana_account::Account { lamports: 1_000_000, data: vec![1u8; 8], owner: Pubkey::new_from_array([9u8; 32]), executable: false, rent_epoch: 0 }
}

fn creator_setup(env: &mut Env) -> (solana_keypair::Keypair, Pubkey) {
    let c = env.creator(false);
    let s = env.create_stream(&c, 1, None);
    (c, s)
}

fn house_setup(env: &mut Env) -> (solana_keypair::Keypair, Pubkey) {
    let c = env.creator(true);
    let s = env.create_stream(&c, 1, None);
    (c, s)
}

#[test]
fn phases_and_timing() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let u = env.user(1000);
    let args = env.args(&stream);
    let t0 = env.now();
    let call = env.open(&creator, &stream, args);
    let c = env.call(&call);
    assert_eq!(c.phase, phase::OPEN);
    assert_eq!(c.opened_at, t0);
    assert_eq!(c.lock_at, t0 + 12);
    assert_eq!(c.watch_starts_at, t0 + 12);
    assert_eq!(c.watch_ends_at, t0 + 42);
    assert_eq!(env.stream(&stream).next_call, 1);

    ok(env.place(&u, &call, YES, 10 * UNIT));
    // lock is too early before lock_at
    assert_err(env.lock(&call), E::TooEarly);
    env.warp(11);
    ok(env.place(&u, &call, NO, 5 * UNIT)); // 11 s in, still open
    env.warp(1);
    // at lock_at: no more calls, even before lock_call runs
    assert_err(env.place(&u, &call, YES, UNIT), E::CallLocked);
    ok(env.lock(&call));
    assert_eq!(env.call(&call).phase, phase::LOCKED);
    assert_err(env.place(&u, &call, YES, UNIT), E::CallLocked);
    assert_err(env.lock(&call), E::WrongPhase);
    // wave 1g: no verdict lands on a creator call while its watch window is still running (not just after lock)
    let auth = env.creator_authority(&env.stream(&stream));
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::SubjectNotReady));
    env.warp(29);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::SubjectNotReady));
    assert_err(env.settle(&call), E::VerdictNotReady);
    env.warp(1); // watch_ends_at
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::SETTLED);
    assert_err(env.settle(&call), E::WrongPhase);
    ok(env.claim(&call, &kp(&u)));
    // only one side had money on it at lose: 5 on NO pays the YES side
    assert_eq!(env.balance(&kp(&u)), 1000 * UNIT - 15 * UNIT + m::payout(10 * UNIT, 10 * UNIT, 5 * UNIT).unwrap());
    env.check_conservation();
}

#[test]
fn house_lock_records_drand_round() {
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    // house calls need the sealed secret
    let mut bare = env.args(&stream);
    bare.secret_hash = [0u8; 32];
    let (r, _) = env.try_open(&house, &stream, bare);
    assert_err(r, E::MissingSecret);
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    let lock_at = env.call(&call).lock_at;
    env.warp(15); // lock_call runs late; the round still keys off lock_at
    ok(env.lock(&call));
    let c = env.call(&call);
    let round = m::drand_watch_round(lock_at).unwrap();
    assert_eq!(c.drand_round, round);
    assert_eq!(c.watch_starts_at, m::drand_round_time(round).unwrap());
    assert!(c.watch_starts_at >= lock_at + 2 && c.watch_starts_at < lock_at + 5);
    assert_eq!(c.watch_ends_at, c.watch_starts_at + 30);
    assert_eq!(c.reveal_deadline, c.watch_ends_at + onair_calls::state::REVEAL_GRACE_DEFAULT_SECS);
    assert_eq!(c.secret_hash, window_hash(&call));
    // the window was sealed on onair_proof when the call opened
    let w: onair_proof::Commitment = env.get(&env.wpda(&call));
    assert_eq!((w.hash, w.revealed), (c.secret_hash, false));
    assert!(w.committed_at <= c.lock_at);
    // a Grade F verdict from the house feed is refused (house calls need Grade R on the lock round)
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, round + 1);
    env.set_time(c.watch_ends_at);
    assert_err(env.settle(&call), E::HouseNeedsReplay);

    // the next call settles on a Grade R verdict: window revealed for its own lock round
    let args = env.args(&stream);
    let call2 = env.open(&house, &stream, args);
    let c2 = env.call(&call2);
    env.set_time(c2.lock_at);
    ok(env.lock(&call2));
    let c2 = env.call(&call2);
    env.set_time(c2.watch_ends_at);
    env.set_verdict(&call2, outcome::NO, status::PROVISIONAL, c2.drand_round);
    let v: onair_proof::Verdict = env.get(&env.vpda(&call2));
    assert_eq!((v.grade, v.drand_round), (onair_proof::grade::REPLAY, c2.drand_round));
    ok(env.settle(&call2));
}

#[test]
fn payouts_and_fee_split_exact() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let (a1, a2, b1, b2) = (env.user(10_000), env.user(10_000), env.user(10_000), env.user(10_000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    let stakes = [(&a1, YES, 600 * UNIT + 7), (&a2, YES, 150 * UNIT), (&b1, NO, 400 * UNIT + 3), (&b2, NO, 333 * UNIT)];
    for (u, side, amt) in stakes {
        ok(env.place(u, &call, side, amt));
    }
    // second placement adds to the same position
    ok(env.place(&a2, &call, YES, 50 * UNIT));
    let yes = 600 * UNIT + 7 + 200 * UNIT;
    let no = 400 * UNIT + 3 + 333 * UNIT;
    let c = env.call(&call);
    assert_eq!((c.yes_pool, c.no_pool), (yes, no));
    assert_eq!(c.exposure, yes + no);

    env.warp(12);
    ok(env.lock(&call));
    env.warp(30);
    env.set_verdict(&call, outcome::NO, status::FINAL, 0);
    let meta = ok(env.settle(&call));
    let fees = m::fee_split(yes).unwrap();
    let ev = &events::<events::CallSettled>(&meta.logs)[0];
    assert_eq!((ev.winning_pool, ev.losing_pool), (no, yes));
    assert_eq!(ev.fee_total, yes * 2 / 100);
    assert_eq!((ev.creator_fee, ev.protocol_fee, ev.holder_fee, ev.resolver_fee), (fees.creator, fees.protocol, fees.holder, fees.resolver));
    assert_eq!(fees.creator, yes * 80 / 10_000);
    assert_eq!(fees.holder, yes * 30 / 10_000);
    assert_eq!(fees.resolver, yes * 20 / 10_000);
    let s = env.stream(&stream);
    assert_eq!((s.creator_fees, s.protocol_fees, s.holder_fees, s.resolver_fees), (fees.creator, fees.protocol, fees.holder, fees.resolver));
    // exposure released in core through the CPI (core program invoked)
    assert!(meta.logs.iter().any(|l| l.contains(&format!("Program {} invoke", onair_core::ID))));
    assert_eq!(events::<events::CallExposureChanged>(&meta.logs)[0].amount, yes + no);

    let dist = yes - fees.total;
    for (u, side, amt) in [(&b1, NO, 400 * UNIT + 3), (&b2, NO, 333 * UNIT)] {
        let before = env.balance(&kp(u));
        let m = ok(env.claim(&call, &kp(u)));
        let want = amt + (amt as u128 * dist as u128 / no as u128) as u64;
        assert_eq!(env.balance(&kp(u)) - before, want);
        assert!(want > amt);
        assert_eq!(events::<events::Claimed>(&m.logs)[0].amount, want);
        let _ = side;
    }
    // losers claim zero; double claims refused
    let before = env.balance(&kp(&a1));
    ok(env.claim(&call, &kp(&a1)));
    assert_eq!(env.balance(&kp(&a1)), before);
    assert_err(env.claim(&call, &kp(&b1)), E::AlreadyClaimed);
    ok(env.claim(&call, &kp(&a2)));
    let c = env.call(&call);
    assert!(c.paid_out + c.fee_total <= yes + no);
    assert!(yes + no - c.paid_out - c.fee_total <= 2, "dust bounded by winners");
    env.check_conservation();

    // creator takes 0.8% into their wallet, the rest sweeps out to the recipients exactly
    ok(env.claim_creator_fees(&creator, &stream));
    env.wallets.push(wallet_pda(&kp(&creator), 0));
    assert_eq!(env.balance(&kp(&creator)), fees.creator);
    assert_err(env.claim_creator_fees(&creator, &stream), E::NothingToClaim);
    let escrow_before = env.token_amount(&escrow_pda(0));
    ok(env.sweep(&stream));
    let t = env.recipient_tokens();
    assert_eq!(env.token_amount(&t[0]), fees.protocol);
    assert_eq!(env.token_amount(&t[1]), fees.holder);
    assert_eq!(env.token_amount(&t[2]), fees.resolver);
    assert_eq!(escrow_before - env.token_amount(&escrow_pda(0)), fees.protocol + fees.holder + fees.resolver);
    env.check_conservation();

    // withdraw moves wallet balance back out to the token account
    let bal = env.balance(&kp(&b1));
    let ta = token_addr(&kp(&b1), &env.pts_mint);
    let tok = env.token_amount(&ta);
    ok(env.withdraw(&b1, bal));
    assert_eq!(env.balance(&kp(&b1)), 0);
    assert_eq!(env.token_amount(&ta), tok + bal);
    assert_err(env.withdraw(&b1, 1), E::InsufficientBalance);
    env.check_conservation();
}

#[test]
fn place_guards() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let u = env.user(100);
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    assert_err(env.place(&u, &call, 3, UNIT), E::BadSide);
    assert_err(env.place(&u, &call, YES, 0), E::ZeroAmount);
    assert_err(env.place(&u, &call, YES, 101 * UNIT), E::InsufficientBalance);
    // only the creator, operator or keeper may open calls
    let args = env.args(&stream);
    let (r, _) = env.try_open(&u, &stream, args);
    assert_err(r, E::Unauthorized);
    let args = env.args(&stream);
    ok(env.try_open(&env.keeper.insecure_clone(), &stream, args).0);
    // only the keeper may seed
    let mut seeded = env.args(&stream);
    seeded.seed_each = UNIT;
    env.setup_sentinel();
    let (r, _) = env.try_open(&creator, &stream, seeded);
    assert_err(r, E::SeedNotAllowed);
}

#[test]
fn excluded_and_own_stream_rejected() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let bad = env.user(100);
    env.exclude(&kp(&bad), 3);
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    assert_err(env.place(&bad, &call, YES, UNIT), E::Excluded);
    let ride = env.start_ride(&creator, &stream, NO);
    assert_err(env.join(&bad, &ride, UNIT), E::Excluded);
    // the creator cannot call on their own stream
    let mint = env.pts_mint;
    let ca = kp(&creator);
    env.put_token(&token_addr(&ca, &mint), &mint, &ca, 1000 * UNIT);
    ok(env.deposit(&creator, 100));
    assert_err(env.place(&creator, &call, YES, UNIT), E::OwnStream);
    assert_err(env.join(&creator, &ride, UNIT), E::OwnStream);
}

#[test]
fn holder_only_gate() {
    let mut env = Env::new();
    let c = env.creator(false);
    let coin = env.coin_mint;
    let stream = env.create_stream(&c, 7, Some(coin));
    let plain = env.create_stream(&c, 8, None);
    let mut args = env.args(&plain);
    args.holder_threshold = 1000;
    let (r, _) = env.try_open(&c, &plain, args.clone());
    assert_err(r, E::NoCoin);
    let call = env.open(&c, &stream, args);
    let u = env.user(100);
    let ou = kp(&u);
    // no token account
    assert_err(env.place(&u, &call, YES, UNIT), E::HolderGate);
    let ta = token_addr(&ou, &coin);
    env.put_token(&ta, &coin, &ou, 999);
    let ix = env.ix_place(&ou, &ou, &call, YES, UNIT, false, Some(ta));
    assert_err(env.send(&[ix], &u, &[]), E::HolderGate);
    // somebody else's coin balance does not count
    let other = env.user(0);
    let tb = token_addr(&kp(&other), &coin);
    env.put_token(&tb, &coin, &kp(&other), 1_000_000);
    let ix = env.ix_place(&ou, &ou, &call, YES, UNIT, false, Some(tb));
    assert_err(env.send(&[ix], &u, &[]), E::HolderGate);
    // wrong mint
    let mint = env.pts_mint;
    let tp = token_addr(&ou, &mint);
    let ix = env.ix_place(&ou, &ou, &call, YES, UNIT, false, Some(tp));
    assert_err(env.send(&[ix], &u, &[]), E::HolderGate);
    env.put_token(&ta, &coin, &ou, 1000);
    let ix = env.ix_place(&ou, &ou, &call, YES, UNIT, false, Some(ta));
    ok(env.send(&[ix], &u, &[]));
}

#[test]
fn void_paths() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let (y, n) = (env.user(1000), env.user(1000));
    let stranger = env.user(0);

    // 1) proof says VOID: everyone refunded, no fee
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 50 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    assert_err(env.settle(&call), E::VerdictNotReady);
    env.set_time(env.call(&call).watch_ends_at); // wave 1g: creator-call verdicts wait for the watch end
    env.set_verdict(&call, outcome::NONE, status::PENDING, 0);
    assert_err(env.settle(&call), E::VerdictNotReady);
    env.set_verdict(&call, outcome::VOID, status::PROVISIONAL, 0);
    let meta = ok(env.settle(&call));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::VERDICT);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    assert_eq!(env.balance(&kp(&y)), 1000 * UNIT);
    assert_eq!(env.balance(&kp(&n)), 1000 * UNIT);
    assert_eq!(env.stream(&stream).protocol_fees, 0);

    // 2) no verdict ever lands: stale void after the deadline only
    let args = env.args(&stream);
    let call2 = env.open(&creator, &stream, args);
    ok(env.place(&y, &call2, YES, 10 * UNIT));
    ok(env.place(&n, &call2, NO, 10 * UNIT));
    env.warp(42);
    ok(env.lock(&call2));
    assert_err(env.settle(&call2), E::VerdictNotReady);
    // a stranger cannot void before the stale deadline; neither the creator nor the keeper can void after lock
    let keeper = env.keeper.insecure_clone();
    assert_err(env.void_forward(&stranger, &call2), E::Unauthorized);
    assert_err(env.void_forward(&creator, &call2), E::Unauthorized);
    assert_err(env.void_forward(&keeper, &call2), E::Unauthorized);
    env.warp(m::STALE_VOID_SECS + 1);
    ok(env.void_forward(&stranger, &call2));
    assert_eq!(env.call(&call2).phase, phase::VOIDED);

    // 3) creator voids while open
    let args = env.args(&stream);
    let call3 = env.open(&creator, &stream, args);
    ok(env.place(&y, &call3, YES, 10 * UNIT));
    ok(env.void_forward(&creator, &call3));
    assert_err(env.place(&y, &call3, YES, UNIT), E::CallLocked);

    // 4) one-sided call: nobody to pay from the winning side -> void refund
    let args = env.args(&stream);
    let call4 = env.open(&creator, &stream, args);
    ok(env.place(&y, &call4, YES, 10 * UNIT));
    env.warp(42);
    ok(env.lock(&call4));
    env.set_verdict(&call4, outcome::NO, status::PROVISIONAL, 0);
    let meta = ok(env.settle(&call4));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::NO_WINNERS);
    for c in [call2, call3, call4] {
        ok(env.claim(&c, &kp(&y)));
    }
    ok(env.claim(&call2, &kp(&n)));
    assert_eq!(env.balance(&kp(&y)), 1000 * UNIT);
    env.check_conservation();
}

#[test]
fn house_no_reveal_voids() {
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    env.exclude(&kp(&house), 0);
    let y = env.user(100);
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.reveal_deadline);
    assert_err(env.settle(&call), E::VerdictNotReady);
    env.warp(1);
    let meta = ok(env.settle(&call));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::NO_REVEAL);
    ok(env.claim(&call, &kp(&y)));
    assert_eq!(env.balance(&kp(&y)), 100 * UNIT);
    // P1-03: house calls count exposure on the house bond like creator calls, and the void released it again
    assert!(meta.logs.iter().any(|l| l.contains(&format!("Program {} invoke", onair_core::ID))));
    assert_eq!(env.get::<onair_core::Creator>(&env.stream(&stream).creator).exposure[0], 0);
    env.check_conservation();
}

#[test]
fn sentinel_seed_draw_and_repay() {
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let (y, n) = (env.user(1000), env.user(1000));
    let seed = 200 * UNIT;
    let mut args = env.args(&stream);
    args.seed_each = seed;
    // the house creator itself may not seed; the keeper may
    let (r, _) = env.try_open(&house, &stream, args.clone());
    assert_err(r, E::SeedNotAllowed);
    let (r, call) = env.try_open(&keeper, &stream, args.clone());
    let meta = ok(r);
    assert!(meta.logs.iter().any(|l| l.contains(&format!("Program {} invoke", quorum_vaults::ID))));
    let ev = &events::<events::SeedDrawn>(&meta.logs)[0];
    assert_eq!((ev.seed_each, ev.total), (seed, 2 * seed));
    let c = env.call(&call);
    assert_eq!((c.yes_pool, c.no_pool, c.seed_each), (seed, seed, seed));

    ok(env.place(&y, &call, YES, 800 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, c.drand_round);
    let meta = ok(env.settle(&call));
    let (w, l) = (300 * UNIT + seed, 800 * UNIT + seed);
    let back = m::payout(seed, w, l).unwrap();
    let rep = &events::<events::SeedRepaid>(&meta.logs)[0];
    assert_eq!(rep.returned, back);
    assert_eq!(rep.loss, (2 * seed).saturating_sub(back));
    assert!(meta.logs.iter().any(|l| l.contains(&format!("Program {} invoke", quorum_vaults::ID))));
    ok(env.claim(&call, &kp(&n)));
    ok(env.claim(&call, &kp(&y)));
    env.check_conservation();

    // a seeded call that voids repays both seeds whole
    let (r, call2) = env.try_open(&keeper, &stream, args.clone());
    ok(r);
    ok(env.place(&y, &call2, YES, UNIT));
    let meta = ok(env.void_forward(&keeper, &call2));
    let rep = &events::<events::SeedRepaid>(&meta.logs)[0];
    assert_eq!((rep.returned, rep.loss), (2 * seed, 0));

    // seeds alone (no callers) void instead of paying a fee to the vault
    let (r, call3) = env.try_open(&keeper, &stream, args);
    ok(r);
    env.warp(12);
    ok(env.lock(&call3));
    let c = env.call(&call3);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call3, outcome::YES, status::FINAL, c.drand_round);
    let meta = ok(env.settle(&call3));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::NO_CALLERS);
    assert_eq!(events::<events::SeedRepaid>(&meta.logs)[0].returned, 2 * seed);
    ok(env.claim(&call2, &kp(&y)));
    env.check_conservation();
}

/// Open a rung, add callers, lock, settle with `out`, return the call.
fn rung(env: &mut Env, runner: &solana_keypair::Keypair, stream: &Pubkey, callers: &[(&solana_keypair::Keypair, u8, u64)], out: u8) -> Pubkey {
    let mut args = env.args(stream);
    args.ride_rung = true;
    let call = env.open(runner, stream, args);
    for (u, side, amt) in callers {
        ok(env.place(u, &call, *side, *amt));
    }
    finish(env, &call, out);
    call
}

fn finish(env: &mut Env, call: &Pubkey, out: u8) {
    let c = env.call(call);
    env.set_time(c.lock_at);
    ok(env.lock(call));
    let c = env.call(call);
    env.set_time(c.watch_ends_at);
    env.set_verdict(call, out, status::PROVISIONAL, c.drand_round);
    ok(env.settle(call));
}

#[test]
fn ride_multi_rung_survive_cash_out_bust() {
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    // bust question "Blue concedes in the next 30 s?": YES busts, so riders survive on NO
    let ride = env.start_ride(&house, &stream, NO);
    let (r1, r2, r3) = (env.user(5000), env.user(5000), env.user(5000));
    let (ycall, ncall) = (env.user(10_000), env.user(10_000));
    ok(env.join(&r1, &ride, 1000 * UNIT));
    ok(env.join(&r2, &ride, 1000 * UNIT));
    let rd = env.ride(&ride);
    assert_eq!((rd.total_shares, rd.balance, rd.index, rd.riders), (2000 * UNIT, 2000 * UNIT, m::INDEX_SCALE, 2));

    // Rung 1: riders 2000 + No callers 1000 = 3000 survive; bust side 1000. Survives.
    let c1 = rung(&mut env, &house, &stream, &[(&ycall, YES, 1000 * UNIT), (&ncall, NO, 1000 * UNIT)], outcome::NO);
    let i1 = env.ride(&ride).index;
    let p1 = m::payout(2000 * UNIT, 3000 * UNIT, 1000 * UNIT).unwrap();
    assert_eq!(i1, m::index_after_survive(2000 * UNIT, p1, m::INDEX_SCALE).unwrap());
    assert_eq!(i1, m::apply_step(m::INDEX_SCALE, 3000 * UNIT, 1000 * UNIT).unwrap()); // 1.3267
    assert_eq!(env.ride(&ride).rungs, 1);
    assert_eq!(env.call(&c1).rider_pool, 2000 * UNIT);
    // No callers on the rung claim like any winner
    ok(env.claim(&c1, &kp(&ncall)));
    ok(env.claim(&c1, &kp(&ycall)));

    // Rung 2 opens; r1 cashes out during the open phase, r3 joins during it
    let mut args = env.args(&stream);
    args.ride_rung = true;
    let c2 = env.open(&house, &stream, args);
    let v_r1 = m::ride_value(1000 * UNIT, i1).unwrap();
    let before = env.balance(&kp(&r1));
    let meta = ok(env.cash_out(&r1, &ride));
    assert_eq!(env.balance(&kp(&r1)) - before, v_r1);
    assert_eq!(events::<events::RideCashedOut>(&meta.logs)[0].payout, v_r1);
    assert_err(env.cash_out(&r1, &ride), E::NothingToCashOut);
    ok(env.join(&r3, &ride, 500 * UNIT));
    let shares_r3 = m::ride_shares(500 * UNIT, i1).unwrap();
    ok(env.place(&ycall, &c2, YES, 1500 * UNIT));
    ok(env.place(&ncall, &c2, NO, 1200 * UNIT));
    let cc = env.call(&c2);
    assert_eq!(cc.no_pool, cc.rider_pool + 1200 * UNIT);
    // once locked, riders are in: no join, no cash out
    env.set_time(cc.lock_at);
    assert_err(env.cash_out(&r2, &ride), E::RideLocked);
    assert_err(env.join(&r2, &ride, UNIT), E::RideLocked);
    finish(&mut env, &c2, outcome::NO);
    let i2 = env.ride(&ride).index;
    assert!(i2 > i1);
    assert_eq!(env.ride(&ride).rungs, 2);

    // between rungs: r2 cashes out at shares x index
    let v_r2 = m::ride_value(1000 * UNIT, i2).unwrap();
    let before = env.balance(&kp(&r2));
    ok(env.cash_out(&r2, &ride));
    assert_eq!(env.balance(&kp(&r2)) - before, v_r2);
    assert!(v_r2 as u128 <= 1000 * UNIT as u128 * i2 as u128 / m::INDEX_SCALE as u128);
    assert!(v_r2 > 1900 * UNIT, "two rungs above 1.9x");

    // Rung 3 busts: r3 goes to zero, YES callers split the riders' block
    let c3 = rung(&mut env, &house, &stream, &[(&ycall, YES, 300 * UNIT), (&ncall, NO, 100 * UNIT)], outcome::YES);
    let rd = env.ride(&ride);
    assert_eq!((rd.status, rd.index), (ride_status::BUSTED, 0));
    assert_eq!(env.stream(&stream).active_ride, Pubkey::default());
    let block = env.call(&c3).rider_pool;
    assert_eq!(block, m::ride_value(shares_r3, i2).unwrap());
    let before = env.balance(&kp(&r3));
    ok(env.cash_out(&r3, &ride));
    assert_eq!(env.balance(&kp(&r3)), before);
    let before = env.balance(&kp(&ycall));
    ok(env.claim(&c3, &kp(&ycall)));
    let c = env.call(&c3);
    assert_eq!(env.balance(&kp(&ycall)) - before, m::payout(300 * UNIT, c.yes_pool, c.no_pool).unwrap());
    ok(env.claim(&c3, &kp(&ncall)));
    for c in [c2] {
        ok(env.claim(&c, &kp(&ycall)));
        ok(env.claim(&c, &kp(&ncall)));
    }
    // a new ride can start after a bust
    let ride2 = env.start_ride(&house, &stream, NO);
    assert_eq!(env.ride(&ride2).id, 1);
    env.check_conservation();
}

#[test]
fn ride_end_void_rung_and_dust() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let ride = env.start_ride(&creator, &stream, YES);
    // one active ride per stream
    let s = env.stream(&stream);
    let ix = calls_ix(
        onair_calls::accounts::StartRide {
            signer: kp(&creator),
            config: config_pda(),
            stream,
            ride: ride_pda(&stream, s.next_ride),
            system_program: anchor_lang::system_program::ID,
        },
        onair_calls::instruction::StartRide { question_hash: [0; 32], survive_side: YES },
    );
    assert_err(env.send(&[ix], &creator, &[]), E::RideAlreadyActive);
    let (r1, r2, y, n) = (env.user(1000), env.user(1000), env.user(1000), env.user(1000));
    ok(env.join(&r1, &ride, 333 * UNIT + 1));
    ok(env.join(&r2, &ride, 77 * UNIT + 5));
    // creator stream rung: riders' block counts toward creator exposure
    let mut args = env.args(&stream);
    args.ride_rung = true;
    let c1 = env.open(&creator, &stream, args.clone());
    assert_eq!(env.call(&c1).exposure, 410 * UNIT + 6);
    ok(env.place(&y, &c1, YES, 10 * UNIT));
    ok(env.place(&n, &c1, NO, 91 * UNIT + 13));
    // a VOID verdict returns the block at the same index
    let c = env.call(&c1);
    env.set_time(c.lock_at);
    ok(env.lock(&c1));
    env.set_time(c.watch_ends_at);
    env.set_verdict(&c1, outcome::VOID, status::PROVISIONAL, 0);
    ok(env.settle(&c1));
    let rd = env.ride(&ride);
    assert_eq!((rd.index, rd.balance, rd.rung_call), (m::INDEX_SCALE, 410 * UNIT + 6, Pubkey::default()));
    // end_ride refused while a rung is open
    let c2 = env.open(&creator, &stream, args);
    assert_err(env.end_ride(&creator, &ride), E::RideLocked);
    ok(env.place(&n, &c2, NO, 91 * UNIT + 13));
    finish(&mut env, &c2, outcome::YES);
    let idx = env.ride(&ride).index;
    assert!(idx > m::INDEX_SCALE);
    ok(env.end_ride(&creator, &ride));
    assert_eq!(env.ride(&ride).status, ride_status::ENDED);
    assert_err(env.join(&r1, &ride, UNIT), E::RideNotActive);
    let fees_before = env.stream(&stream).protocol_fees;
    ok(env.cash_out(&r1, &ride));
    ok(env.cash_out(&r2, &ride));
    let rd = env.ride(&ride);
    assert_eq!((rd.total_shares, rd.balance), (0, 0));
    assert!(env.stream(&stream).protocol_fees >= fees_before);
    for c in [c1, c2] {
        ok(env.claim(&c, &kp(&n)));
    }
    ok(env.claim(&c1, &kp(&y)));
    env.check_conservation();
}

#[test]
fn session_keys_expiry_and_cap() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let owner = env.user(1000);
    let o = kp(&owner);
    let sk = solana_keypair::Keypair::new();
    let s = kp(&sk);
    let now = env.now();
    assert_err(env.create_session(&owner, &s, now + 8 * 24 * 3600, 500 * UNIT, 0), E::BadExpiry);
    assert_err(env.create_session(&owner, &s, now, 500 * UNIT, 0), E::BadExpiry);
    ok(env.create_session(&owner, &s, now + 600, 500 * UNIT, 1_000_000_000));
    assert_eq!(env.svm.get_balance(&sk.pubkey()).unwrap(), 1_000_000_000);

    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    // the session key signs and pays; the owner's wallet is debited
    let ix = env.ix_place(&s, &o, &call, YES, 300 * UNIT, true, None);
    let meta = ok(env.send(&[ix], &sk, &[]));
    assert!(events::<events::CallPlaced>(&meta.logs)[0].session);
    assert_eq!(env.balance(&o), 700 * UNIT);
    let p: onair_calls::state::Position = env.get(&position_pda(&call, &o));
    assert_eq!((p.owner, p.yes_amount), (o, 300 * UNIT));
    // over the cap
    let ix = env.ix_place(&s, &o, &call, YES, 201 * UNIT, true, None);
    assert_err(env.send(&[ix], &sk, &[]), E::SessionCapExceeded);
    let ix = env.ix_place(&s, &o, &call, NO, 200 * UNIT, true, None);
    ok(env.send(&[ix], &sk, &[]));
    // a signer with no session for this owner
    let other = solana_keypair::Keypair::new();
    env.svm.airdrop(&other.pubkey(), 1_000_000_000).unwrap();
    let ix = env.ix_place(&kp(&other), &o, &call, YES, UNIT, false, None);
    assert_err(env.send(&[ix], &other, &[]), E::SessionInvalid);
    // a session of the owner cannot sign for another owner's wallet
    let victim = env.user(100);
    let ix = env.ix_place(&s, &kp(&victim), &call, YES, UNIT, false, None);
    assert_err(env.send(&[ix], &sk, &[]), E::SessionInvalid);

    // expiry: a fresh session with room left still stops at expires_at
    let sk2 = solana_keypair::Keypair::new();
    let s2 = kp(&sk2);
    let now = env.now();
    ok(env.create_session(&owner, &s2, now + 5, 1000 * UNIT, 1_000_000_000));
    let ix = env.ix_place(&s2, &o, &call, YES, UNIT, true, None);
    ok(env.send(&[ix], &sk2, &[]));
    env.warp(5);
    let ix = env.ix_place(&s2, &o, &call, YES, UNIT, true, None);
    assert_err(env.send(&[ix], &sk2, &[]), E::SessionExpired);
    // revoke closes it; the session can no longer sign
    ok(env.revoke_session(&owner, &s));
    assert!(!env.exists(&session_pda(&o, &s)));
    let ix = env.ix_place(&s, &o, &call, YES, UNIT, true, None);
    assert!(env.send(&[ix], &sk, &[]).is_err());

    // session-signed join_ride counts toward the cap too
    let sk3 = solana_keypair::Keypair::new();
    let s3 = kp(&sk3);
    let now = env.now();
    ok(env.create_session(&owner, &s3, now + 600, 10 * UNIT, 1_000_000_000));
    let ride = env.start_ride(&creator, &stream, NO);
    let ix = env.ix_join(&s3, &o, &ride, 10 * UNIT, true);
    ok(env.send(&[ix], &sk3, &[]));
    let ix = env.ix_join(&s3, &o, &ride, UNIT, true);
    assert_err(env.send(&[ix], &sk3, &[]), E::SessionCapExceeded);
}

#[test]
fn compute_units_hot_paths() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let (house, hstream) = house_setup(&mut env);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let (y, n) = (env.user(1000), env.user(1000));
    let mut report = vec![];
    let (ix, call) = env.ix_open(&kp(&creator), &stream, env.args(&stream));
    report.push(("open_call (creator)", ok(env.send(&[ix], &creator, &[])).compute_units_consumed));
    env.calls.push(call);
    let ix = env.ix_place(&kp(&y), &kp(&y), &call, YES, 10 * UNIT, false, None);
    report.push(("place_call first (init position + exposure CPI)", ok(env.send(&[ix], &y, &[])).compute_units_consumed));
    let ix = env.ix_place(&kp(&y), &kp(&y), &call, YES, 10 * UNIT, false, None);
    let m = ok(env.send(&[ix], &y, &[]));
    if std::env::var("CU_LOGS").is_ok() {
        eprintln!("{:#?}", m.logs);
    }
    report.push(("place_call again", m.compute_units_consumed));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(12);
    report.push(("lock_call", ok(env.lock(&call)).compute_units_consumed));
    env.warp(30);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    report.push(("settle_call (creator, exposure release)", ok(env.settle(&call)).compute_units_consumed));
    report.push(("claim", ok(env.claim(&call, &kp(&y))).compute_units_consumed));

    let ride = env.start_ride(&house, &hstream, NO);
    let ix = env.ix_join(&kp(&y), &kp(&y), &ride, 10 * UNIT, false);
    report.push(("join_ride", ok(env.send(&[ix], &y, &[])).compute_units_consumed));
    let mut args = env.args(&hstream);
    args.seed_each = 10 * UNIT;
    args.ride_rung = true;
    let (ix, hcall) = env.ix_open(&kp(&keeper), &hstream, args);
    report.push(("open_call (house, seed draw CPI, rung)", ok(env.send(&[ix], &keeper, &[])).compute_units_consumed));
    env.calls.push(hcall);
    env.seal_window(&hcall);
    ok(env.place(&n, &hcall, YES, 10 * UNIT));
    let c = env.call(&hcall);
    env.set_time(c.lock_at);
    ok(env.lock(&hcall));
    let c = env.call(&hcall);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&hcall, outcome::NO, status::PROVISIONAL, c.drand_round);
    let ix = env.ix_settle(&hcall);
    report.push(("settle_call (house, seed repay CPI, ride step)", ok(env.send(&[ix], &keeper, &[])).compute_units_consumed));
    report.push(("cash_out", ok(env.cash_out(&y, &ride)).compute_units_consumed));
    for (name, cu) in &report {
        eprintln!("CU {name}: {cu}");
        // Paths with real quorum_vaults draw / repay and onair_proof record_pot CPIs run near 75-110k.
        // Random test keys change PDA bump searches, so leave headroom (place_call seen at 58-64k).
        let budget = if name.contains("CPI") || name.starts_with("settle") { 140_000 } else { 75_000 };
        assert!(*cu < budget, "{name} uses {cu} CU");
    }
}

/// xorshift64*, deterministic
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545F4914F6CDD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[test]
fn randomized_flows_keep_invariants() {
    let mut env = Env::new();
    let (creator, cstream) = creator_setup(&mut env);
    let (house, hstream) = house_setup(&mut env);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let users: Vec<_> = (0..12).map(|_| env.user(50_000)).collect();
    let mut rng = Rng(0x9E3779B97F4A7C15);
    let mut placements = 0u32;
    let mut rides_seen = 0u32;
    let mut hride = env.start_ride(&house, &hstream, NO);
    let mut joined: Vec<usize> = vec![];

    for round in 0..40 {
        let house_round = round % 2 == 1;
        let (runner, stream) = if house_round { (&keeper, hstream) } else { (&creator, cstream) };
        let mut args = env.args(&stream);
        if house_round {
            args.seed_each = (1 + rng.below(50)) * UNIT;
            args.ride_rung = env.stream(&hstream).active_ride != Pubkey::default();
            // riders join between rungs
            for _ in 0..rng.below(3) {
                let i = rng.below(users.len() as u64) as usize;
                let amt = (1 + rng.below(200)) * UNIT + rng.below(1000);
                ok(env.join(&users[i], &hride, amt));
                joined.push(i);
            }
        }
        let runner = runner.insecure_clone();
        let call = env.open(&runner, &stream, args);
        let n = 5 + rng.below(10);
        for _ in 0..n {
            let i = rng.below(users.len() as u64) as usize;
            let side = 1 + rng.below(2) as u8;
            let amt = (1 + rng.below(500)) * UNIT + rng.below(UNIT);
            ok(env.place(&users[i], &call, side, amt));
            placements += 1;
        }
        // a rider sometimes cashes out during the open rung
        if house_round && !joined.is_empty() && rng.below(3) == 0 {
            let i = joined[rng.below(joined.len() as u64) as usize];
            let rp = rider_pda(&hride, &kp(&users[i]));
            if env.exists(&rp) && env.get::<onair_calls::state::RidePosition>(&rp).shares > 0 {
                let r = env.ride(&hride);
                let rpos: onair_calls::state::RidePosition = env.get(&rp);
                let want = m::ride_value(rpos.shares, r.index).unwrap();
                let before = env.balance(&kp(&users[i]));
                ok(env.cash_out(&users[i], &hride));
                assert_eq!(env.balance(&kp(&users[i])) - before, want);
            }
        }
        env.check_conservation();
        let pick = rng.below(10);
        // N2: a house verdict is never VOID (a house void is a no-reveal void that slashes the bond; see tests/p1r2.rs).
        let out = if pick < 4 { outcome::YES } else if pick < 8 || house_round { outcome::NO } else { outcome::VOID };
        finish(&mut env, &call, out);
        let c = env.call(&call);
        // claim everyone; winners never below stake, payouts never above pool
        for u in &users {
            let pos = position_pda(&call, &kp(u));
            if !env.exists(&pos) {
                continue;
            }
            let p: onair_calls::state::Position = env.get(&pos);
            let before = env.balance(&kp(u));
            ok(env.claim(&call, &kp(u)));
            let got = env.balance(&kp(u)) - before;
            if c.phase == phase::SETTLED {
                let stake = if c.outcome == YES { p.yes_amount } else { p.no_amount };
                assert!(got >= stake);
            } else {
                assert_eq!(got, p.yes_amount + p.no_amount);
            }
        }
        let c = env.call(&call);
        assert!(c.paid_out + c.fee_total <= c.yes_pool + c.no_pool);
        // rider value at the index never exceeds what the ride holds
        let r = env.ride(&hride);
        assert!(m::ride_value(r.total_shares, r.index).unwrap() <= r.balance || r.status == ride_status::BUSTED);
        if r.status == ride_status::BUSTED {
            for i in joined.drain(..) {
                let _ = env.cash_out(&users[i], &hride);
            }
            hride = env.start_ride(&house, &hstream, NO);
            rides_seen += 1;
        }
        env.check_conservation();
        if round % 10 == 9 {
            let _ = env.sweep(&cstream);
            let _ = env.sweep(&hstream);
            env.check_conservation();
        }
    }
    eprintln!("randomized: {placements} placements, {rides_seen} busted rides");
    assert!(placements >= 300, "{placements}");
}

// ------------------------------------------------------------------ wave 1c regressions

/// Finding 1 (reviewer test a): another creator's verdict for this call, by settle_feed or by
/// commit_questions + reveal, cannot settle it; nor can a Grade F house verdict on drand round 0.
#[test]
fn settle_rejects_other_creators_verdict_and_house_grade_f() {
    use onair_proof::{commit_kind, grade, messages};
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let intruder = env.creator(false);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    ok(env.place(&y, &call, YES, 10 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    env.warp(30);

    // The intruder writes a VOID verdict for this call through settle_feed: it lands at the intruder's PDA.
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&intruder), &call, grade::FEED, 0, outcome::VOID, 0));
    let bogus = verdict_pda(&creator_pda(&kp(&intruder)), &call);
    assert_eq!(env.get::<onair_proof::Verdict>(&bogus).subject, call);
    assert!(!env.exists(&env.vpda(&call)), "the stream creator's verdict address is untouched");
    let mut ix = env.ix_settle(&call);
    ix.accounts[2].pubkey = bogus;
    assert!(env.send(&[ix.clone()], &kp_clone(&env.keeper), &[]).is_err(), "a verdict at another creator's PDA is refused");
    assert_err(env.settle(&call), E::VerdictNotReady);

    // Same through commit_questions + reveal (Grade C) on a second call.
    let args = env.args(&stream);
    let call2 = env.open(&creator, &stream, args);
    ok(env.place(&y, &call2, YES, 10 * UNIT));
    ok(env.place(&n, &call2, NO, 10 * UNIT));
    let feed = env.stack.feed(&kp(&intruder));
    let icreator = creator_pda(&kp(&intruder));
    let (q, salt) = ([3u8; 32], [9u8; 32]);
    let hash = messages::question_commitment(&call2, &q, outcome::NO, &salt);
    let payer = h::funded(&mut env.svm);
    let commit = h::ix(
        onair_proof::ID,
        onair_proof::accounts::CommitQuestions {
            payer: kp(&payer),
            signer: kp(&feed),
            creator: icreator,
            commitment: h::p::commit(&icreator, &call2, commit_kind::QUESTION),
            system_program: anchor_lang::system_program::ID,
        },
        onair_proof::instruction::CommitQuestions { subject: call2, kind: commit_kind::QUESTION, hash },
    );
    h::ok(h::send(&mut env.svm, &[commit], &payer, &[&feed]));
    env.warp(42);
    ok(env.lock(&call2));
    let reveal = h::ix(
        onair_proof::ID,
        onair_proof::accounts::Reveal {
            payer: kp(&payer),
            signer: kp(&feed),
            proof_config: h::p::proof_config(),
            floor_shard: h::p::floor_of(&call2),
            creator: icreator,
            commitment: h::p::commit(&icreator, &call2, commit_kind::QUESTION),
            verdict: verdict_pda(&icreator, &call2),
            system_program: anchor_lang::system_program::ID,
        },
        onair_proof::instruction::Reveal { subject: call2, mode: 0, question_hash: q, answer: outcome::NO, salt },
    );
    let mut reveal = reveal;
    reveal.accounts.extend(h::subject_metas(&env.svm, &call2));
    h::ok(h::send(&mut env.svm, &[reveal], &payer, &[&feed]));
    let mut ix2 = env.ix_settle(&call2);
    ix2.accounts[2].pubkey = verdict_pda(&icreator, &call2);
    assert!(env.send(&[ix2], &kp_clone(&env.keeper), &[]).is_err());
    assert_err(env.settle(&call2), E::VerdictNotReady);

    // The real creator's verdicts settle both.
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.settle(&call));
    env.set_verdict(&call2, outcome::NO, status::PROVISIONAL, 0);
    ok(env.settle(&call2));

    // House: a Grade F verdict with drand round 0 from the house feed never settles a house call, and
    // once the reveal deadline has passed and the verdict can no longer change, the call voids.
    let (house, hstream) = house_setup(&mut env);
    let args = env.args(&hstream);
    let hcall = env.open(&house, &hstream, args);
    ok(env.place(&y, &hcall, YES, 10 * UNIT));
    ok(env.place(&n, &hcall, NO, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&hcall));
    let c = env.call(&hcall);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&hcall, outcome::YES, status::PROVISIONAL, 0);
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&hcall)).grade, grade::FEED);
    assert_err(env.settle(&hcall), E::HouseNeedsReplay);
    env.set_time(c.reveal_deadline + 1);
    // Still disputable (PROVISIONAL): it could still be overturned, so no void yet.
    assert_err(env.settle(&hcall), E::HouseNeedsReplay);
    let v: onair_proof::Verdict = env.get(&env.vpda(&hcall));
    env.set_time(v.dispute_ends_at);
    h::ok(env.stack.finalize(&mut env.svm, &hcall));
    let meta = ok(env.settle(&hcall));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::NO_REVEAL);
    for c in [call, call2, hcall] {
        ok(env.claim(&c, &kp(&y)));
        ok(env.claim(&c, &kp(&n)));
    }
    env.check_conservation();
}

fn kp_clone(k: &solana_keypair::Keypair) -> solana_keypair::Keypair {
    k.insecure_clone()
}

/// Finding 2 (reviewer test b): a dispute opened on a house call before settle keeps the call from
/// voiding through the reveal deadline and the stale window; it settles once the dispute is ruled.
/// The bond is sized on the call's pot (read from its pools, wave 1g).
#[test]
fn house_call_disputed_before_settle_never_voids() {
    use onair_proof::panel_kind;
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    for _ in 0..5 {
        let r = env.stack.resolver(&mut env.svm);
        env.resolvers.push(r);
    }
    let (y, n) = (env.user(1000), env.user(1000));
    let stranger = env.user(0);
    let keeper = env.keeper.insecure_clone();
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, c.drand_round);
    let hauth = kp(&house);

    // Wave 1g: no record_pot needed: onair_proof sizes the bond from the call's own pools (so a call delegated
    // to the ER, where record_call_pot cannot run, stays disputable), never the 5-point floor.
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &hauth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let disp: onair_proof::Dispute = env.get(&h::p::dispute(&env.vpda(&call)));
    assert_eq!(disp.bond, 20 * UNIT, "10% of the 200-point pot");

    // Past the reveal deadline and the stale window: neither settle nor anyone's void ends the call.
    env.set_time(c.reveal_deadline + m::STALE_VOID_SECS + 10);
    assert_err(env.settle(&call), E::VerdictNotReady);
    assert_err(env.void_forward(&stranger, &call), E::VerdictInFlight);
    assert_err(env.void_forward(&keeper, &call), E::VerdictInFlight);
    assert_err(env.void_forward(&house, &call), E::VerdictInFlight);
    assert_eq!(env.call(&call).phase, phase::LOCKED);

    // The dispute panel overturns to NO; the call then settles on the corrected outcome.
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &hauth, panel_kind::DISPUTE));
    let rs: Vec<solana_keypair::Keypair> = env.resolvers.iter().map(|k| k.insecure_clone()).collect();
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| outcome::NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &hauth, 0, &dtoken));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.outcome), (status::OVERTURNED, outcome::NO));
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::SETTLED);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    env.check_conservation();
}

/// Finding 2: settle_feed and settle_call go through in one transaction (the verdict PDA is known
/// before it exists, and settle records the pot in the same breath).
#[test]
fn settle_feed_and_settle_call_in_one_transaction() {
    use onair_proof::grade;
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 20 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    h::ok(env.stack.reveal_window(&mut env.svm, &kp(&house), &call, window_secret(&call), c.drand_round));
    let keeper = env.keeper.insecure_clone();
    let mut ixs = env.stack.settle_feed_ixs(&kp(&keeper), &kp(&house), &call, grade::REPLAY, 0, outcome::NO, c.drand_round);
    // The Call's Stream follows the subject as a trailing account (onair_proof checks the mode).
    ixs[1].accounts.push(solana_instruction::AccountMeta::new_readonly(c.stream, false));
    // window must be passed now that the commitment exists (ix_settle checks existence)
    ixs.push(env.ix_settle(&call));
    ok(env.send(&ixs, &keeper, &[]));
    assert_eq!(env.call(&call).phase, phase::SETTLED);
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.outcome, v.pot), (outcome::NO, 50 * UNIT));
    ok(env.claim(&call, &kp(&n)));
    env.check_conservation();
}

// ------------------------------------------------------------------ wave 1d regressions

/// N1: a losing caller cannot force a refund on a house call by leaving the optional window account out.
/// A house settle without it is refused (WindowRequired), even past the reveal deadline with a FINAL Grade R
/// verdict that would otherwise have read as "no window sealed"; with it the call settles on the verdict.
#[test]
fn house_settle_without_window_account_is_refused_not_voided() {
    let mut env = Env::new();
    let (house, stream) = house_setup(&mut env);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::FINAL, c.drand_round);
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).grade, onair_proof::grade::REPLAY);
    env.set_time(c.reveal_deadline + 1);

    let keeper = env.keeper.insecure_clone();
    let mut no_window = env.ix_settle(&call);
    let w = no_window.accounts.iter().position(|m| m.pubkey == env.wpda(&call)).unwrap();
    no_window.accounts[w] = solana_instruction::AccountMeta::new_readonly(onair_calls::ID, false);
    assert_err(env.send(&[no_window], &keeper, &[]), E::WindowRequired);
    assert_eq!(env.call(&call).phase, phase::LOCKED);
    // Another account in the window slot is refused by its seeds.
    let mut wrong = env.ix_settle(&call);
    wrong.accounts[w].pubkey = env.vpda(&call);
    assert!(env.send(&[wrong], &keeper, &[]).is_err());

    let meta = ok(env.settle(&call));
    assert!(events::<events::CallVoided>(&meta.logs).is_empty());
    assert_eq!(env.call(&call).phase, phase::SETTLED);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    env.check_conservation();
}

/// Wave 1e, item 1: onair_proof refuses a verdict under the call's wrong mode at write time (it reads the
/// Call and its Stream from the trailing accounts). Leaving them out or passing the wrong Stream is refused.
/// Backstop, for a verdict whose subject could not be read when it was written: it stays disputable (the pot
/// records whatever the mode), the call waits while it can change, and voids (BAD_VERDICT) once it is FINAL.
#[test]
fn wrong_mode_verdict_is_refused_at_write_and_voids_only_once_final() {
    use solana_instruction::AccountMeta;
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    assert_eq!(env.stream(&stream).mode, 0);
    // The raw layout onair_proof reads.
    assert_eq!(onair_proof::CALLS_PROGRAM_ID, onair_calls::ID);
    assert_eq!(&onair_proof::account_discriminator(b"Call")[..], <onair_calls::state::Call as anchor_lang::Discriminator>::DISCRIMINATOR);
    assert_eq!(&onair_proof::account_discriminator(b"Stream")[..], <onair_calls::state::Stream as anchor_lang::Discriminator>::DISCRIMINATOR);
    let raw = env.svm.get_account(&stream).unwrap().data;
    assert_eq!(raw[onair_proof::params::STREAM_MODE_OFFSET], 0);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    let raw = env.svm.get_account(&call).unwrap().data;
    let so = onair_proof::params::CALL_STREAM_OFFSET;
    assert_eq!(&raw[so..so + 32], stream.as_ref());
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    let auth = kp(&creator);
    let keeper = env.keeper.insecure_clone();
    let pe = |e: onair_proof::ProofError| Some(u32::from(e));

    // Wrong mode with the Call and Stream passed: refused.
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 1, outcome::YES, 0);
    assert_eq!(err_code(&r), pe(onair_proof::ProofError::BadMode));
    // The Stream left out, or another one passed: refused.
    let ixs = env.stack.settle_feed_ixs(&kp(&keeper), &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    assert_eq!(err_code(&env.send(&ixs, &keeper, &[])), pe(onair_proof::ProofError::WrongSubject));
    let mut wrong = ixs.clone();
    wrong[1].accounts.push(AccountMeta::new_readonly(config_pda(), false));
    assert_eq!(err_code(&env.send(&wrong, &keeper, &[])), pe(onair_proof::ProofError::WrongSubject));
    // No trailing subject at all: refused.
    let mut bare = ixs.clone();
    bare[1].accounts.pop();
    assert_eq!(err_code(&env.send(&bare, &keeper, &[])), pe(onair_proof::ProofError::WrongSubject));

    // Backstop: the Call is unreadable while the verdict is written (simulated by an account of another
    // program), so a mode-1 verdict lands.
    let saved = env.svm.get_account(&call).unwrap();
    env.svm.set_account(call, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 1, outcome::YES, 0));
    env.svm.set_account(call, saved).unwrap();
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).mode, 1);
    // Still PROVISIONAL: the call waits, and the verdict can be disputed (its pot records).
    assert_err(env.settle(&call), E::VerdictNotReady);
    ok(env.record_pot(&call));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    env.set_time(v.dispute_ends_at);
    h::ok(env.stack.finalize(&mut env.svm, &call));
    let meta = ok(env.settle(&call));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::BAD_VERDICT);
    assert_eq!(env.call(&call).phase, phase::VOIDED);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    env.check_conservation();
}

/// N4 / wave 1e item 3: a dispute with no panel to hear it (fewer than 3 resolvers) no longer freezes the
/// call. After LAPSE_SECS anyone lapses it to VOID (the creator's verdict is not confirmed by an unheard
/// dispute), the call voids and every caller is refunded, and the disputer gets the bond back. A Grade M
/// verdict nobody could review lapses to VOID too.
#[test]
fn unheard_dispute_and_unreviewed_verdict_lapse_so_the_call_voids() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    // A dispute opens only while a panel could be drawn (wave 1f); nobody draws one here.
    let _rs: Vec<_> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&creator);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.record_pot(&call));
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    assert_eq!(h::token_balance(&env.svm, &dtoken), 80 * UNIT);
    assert_err(env.settle(&call), E::VerdictNotReady);
    let r = env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken);
    assert_eq!(err_code(&r), Some(u32::from(onair_proof::ProofError::LapseTooEarly)));
    env.warp(onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    assert_eq!(h::token_balance(&env.svm, &dtoken), 100 * UNIT);
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::FINAL, outcome::VOID, outcome::YES));
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::VOIDED);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));

    // Grade M nobody drew a review panel for.
    let args = env.args(&stream);
    let call2 = env.open(&creator, &stream, args);
    ok(env.place(&y, &call2, YES, 10 * UNIT));
    ok(env.place(&n, &call2, NO, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call2));
    let c2 = env.call(&call2);
    env.set_time(c2.watch_ends_at);
    env.set_verdict(&call2, outcome::YES, status::PENDING, 0);
    assert_err(env.settle(&call2), E::VerdictNotReady);
    env.warp(onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_review(&mut env.svm, &call2, &auth));
    let meta = ok(env.settle(&call2));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::VERDICT);
    ok(env.claim(&call2, &kp(&y)));
    ok(env.claim(&call2, &kp(&n)));
    env.check_conservation();
}

// ------------------------------------------------------------------ wave 1f regressions

/// Wave 1f item 1: no verdict can be written for a call that does not exist yet (its PDA is predictable) or
/// before it locks. Backstop for an early verdict that still lands: the call waits while it can change and
/// voids (BAD_VERDICT) once it is FINAL, never settling on it.
#[test]
fn verdict_before_the_call_exists_or_locks_is_refused_and_an_early_one_voids() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    let auth = kp(&creator);
    let pe = |e: onair_proof::ProofError| Some(u32::from(e));
    assert_eq!(onair_proof::params::CALL_LOCK_AT_OFFSET, 89);

    // The next call's address, before open_call: refused, nothing written.
    let future = call_pda(&stream, env.stream(&stream).next_call);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &future, onair_proof::grade::FEED, 0, outcome::YES, 0);
    assert_eq!(err_code(&r), pe(onair_proof::ProofError::WrongSubject));
    assert!(!env.exists(&verdict_pda(&creator_pda(&auth), &future)));

    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    assert_eq!(call, future);
    let raw = env.svm.get_account(&call).unwrap().data;
    let lo = onair_proof::params::CALL_LOCK_AT_OFFSET;
    assert_eq!(i64::from_le_bytes(raw[lo..lo + 8].try_into().unwrap()), env.call(&call).lock_at);
    ok(env.place(&y, &call, YES, 100 * UNIT));
    ok(env.place(&n, &call, NO, 100 * UNIT));
    // Open, not locked: refused.
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    assert_eq!(err_code(&r), pe(onair_proof::ProofError::SubjectNotReady));

    // Backstop: an early verdict lands while the Call is unreadable (simulated).
    let saved = env.svm.get_account(&call).unwrap();
    env.svm.set_account(call, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0));
    env.svm.set_account(call, saved).unwrap();
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert!(v.settled_at < env.call(&call).lock_at);
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at);
    assert_err(env.settle(&call), E::VerdictNotReady);
    env.set_time(v.dispute_ends_at.max(c.watch_ends_at));
    h::ok(env.stack.finalize(&mut env.svm, &call));
    let meta = ok(env.settle(&call));
    assert_eq!(events::<events::CallVoided>(&meta.logs)[0].reason, onair_calls::state::void_reason::BAD_VERDICT);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    env.check_conservation();
}

/// Wave 1f item 2: a Real-mode call opens only with the onair_proof ResolverRegistry passed (first trailing
/// account) holding at least REAL_MIN_RESOLVERS staked resolvers. Play mode is not gated.
#[test]
fn real_call_opens_only_with_enough_staked_resolvers() {
    use solana_instruction::AccountMeta;
    let mut env = Env::new();
    let native = onair_core::constants::NATIVE_MINT;
    if !env.exists(&native) {
        env.put_mint(&native, 9);
    }
    let admin = env.admin.insecure_clone();
    let ix = env.ix_init_treasury(1, native);
    ok(env.send(&[ix], &admin, &[]));
    let c = env.creator(false);
    let auth = kp(&c);
    let stream = stream_pda(&auth, 77);
    let ix = calls_ix(
        onair_calls::accounts::CreateStream {
            authority: auth,
            config: config_pda(),
            creator: creator_pda(&auth),
            treasury: treasury_pda(1),
            stream,
            system_program: anchor_lang::system_program::ID,
        },
        onair_calls::instruction::CreateStream { id: 77, mode: 1, coin_mint: None, label: String::new() },
    );
    ok(env.send(&[ix], &c, &[]));
    assert_eq!(env.stream(&stream).mode, 1);
    let open = |env: &mut Env, reg: Option<Pubkey>| {
        let args = env.args(&stream);
        let (mut ix, _) = env.ix_open(&auth, &stream, args);
        if let Some(r) = reg {
            ix.accounts.push(AccountMeta::new_readonly(r, false));
        }
        env.send(&[ix], &c, &[])
    };
    assert_err(open(&mut env, None), E::TooFewResolvers);
    // P1-01: the Play (PTS) registry never opens a Real call, even full of resolvers.
    assert_err(open(&mut env, Some(h::p::registry())), E::TooFewResolvers);
    // Not the registry (another onair_proof account): refused.
    assert_err(open(&mut env, Some(h::p::proof_config())), E::TooFewResolvers);
    let need = onair_proof::params::REAL_MIN_RESOLVERS;
    assert_eq!(need, 6);
    for _ in 0..need - 1 {
        env.stack.resolver_real(&mut env.svm);
    }
    assert_err(open(&mut env, Some(h::p::registry_real())), E::TooFewResolvers);
    // Six Real resolvers are enough in number, but their 3 SOL does not cover the 5 SOL per-call pot cap.
    env.stack.resolver_real(&mut env.svm);
    assert_err(open(&mut env, Some(h::p::registry_real())), E::RealStakeTooLow);
    for _ in need..10 {
        env.stack.resolver_real(&mut env.svm);
    }
    ok(open(&mut env, Some(h::p::registry_real())));
    // Play is not gated (no resolvers needed, no registry passed): covered by every other test here.
}

/// Wave 1g item 4: a call still delegated to the ER (owned by the delegation program, data kept) cannot have its
/// pot recorded (record_call_pot runs on the base layer against an onair_calls-owned call), so a PROVISIONAL
/// verdict on it used to go FINAL unchallenged (PotNotRecorded). onair_proof now reads the pot straight from the
/// Call's pools, so the dispute opens with the bond sized on the real pot.
#[test]
fn delegated_call_stays_disputable() {
    let mut env = Env::new();
    let (creator, stream) = creator_setup(&mut env);
    for _ in 0..5 {
        let r = env.stack.resolver(&mut env.svm);
        env.resolvers.push(r);
    }
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    ok(env.place(&y, &call, YES, 150 * UNIT));
    ok(env.place(&n, &call, NO, 150 * UNIT));
    let c = env.call(&call);
    env.set_time(c.lock_at);
    ok(env.lock(&call));
    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    let pot = env.call(&call).total().unwrap();
    // simulate the delegation: the call account is owned by the delegation program, data unchanged
    let mut acc = env.svm.get_account(&call).unwrap();
    acc.owner = onair_proof::DELEGATION_PROGRAM_ID;
    env.svm.set_account(call, acc).unwrap();
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).pot, 0, "nothing recorded");
    let auth = env.creator_authority(&env.stream(&stream));
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let disp: onair_proof::Dispute = env.get(&h::p::dispute(&env.vpda(&call)));
    assert_eq!(disp.bond, onair_proof::dispute_bond(pot, UNIT).unwrap(), "bond sized on the call's pools");
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.pot), (onair_proof::status::DISPUTED, pot));
}
