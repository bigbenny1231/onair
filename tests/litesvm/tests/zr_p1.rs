//! Zero-residual round, package P1 (onair_calls + onair_proof + onair_core): one or more tests per ledger item
//! P1-01 .. P1-17, each failing on the code before the fix (they call new instructions, or assert the new behaviour of
//! an existing one) and passing after it. Item ids are in the test names.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use anchor_lang::prelude::Pubkey;
use anchor_lang::AccountDeserialize;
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
/// rules: the verdict is OVERTURNED. Returns the disputer's token account and the resolvers.
fn overturn(env: &mut Env, call: &Pubkey, auth: &Pubkey, claimed: u8) -> (Pubkey, Vec<Keypair>) {
    let rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, call, auth, 0, claimed, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, call, auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, call, panel_kind::DISPUTE, &rs, |_| claimed);
    h::ok(env.stack.rule_dispute(&mut env.svm, call, auth, 0, &dtoken));
    (dtoken, rs)
}

/// A Play creator call with `yes`/`no` points on each side, locked and past its watch window.
fn locked_call(env: &mut Env, yes: u64, no: u64) -> (Keypair, Pubkey, Pubkey, Keypair, Keypair) {
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y, n) = (env.user(10_000), env.user(10_000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, yes));
    ok(env.place(&n, &call, NO, no));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    (c, stream, call, y, n)
}

// ====================================================================== P1-01 Real resolvers stake wSOL

/// Real-mode disputes are heard by the wSOL-staked pool only: the snapshot and the panel hold Real resolvers and none of the
/// Play (PTS) ones, the overturn slashes the creator's Real bond in wSOL and the wrong voters lose wSOL stake, not points.
#[test]
fn p1_01_real_dispute_is_heard_by_wsol_resolvers_and_slashes_in_wsol() {
    let mut env = Env::new();
    env.real_init();
    let play: Vec<Keypair> = (0..6).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let real = env.real_resolvers(10);
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 20 * SOL);
    let stream = env.real_stream(&c, 1);
    let (y, n) = (env.real_user(2 * SOL), env.real_user(2 * SOL));
    let (r, call) = env.open_real(&c, &stream);
    ok(r);
    ok(env.place_real(&y, &call, YES, SOL));
    ok(env.place_real(&n, &call, NO, SOL));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    let auth = kp(&c);
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 1, outcome::NO, 5 * SOL);
    h::ok(r);
    let v = env.vpda(&call);
    let snap: onair_proof::DrawSnapshot = env.get(&h::p::snapshot(&v));
    assert_eq!(snap.entries.len(), 10, "the snapshot is the Real registry (10), not the 16 resolvers of both pools");
    for e in &snap.entries {
        assert!(real.iter().any(|k| kp(k) == e.wallet), "{} is a Real resolver", e.wallet);
        assert!(!play.iter().any(|k| kp(k) == e.wallet), "no Play resolver is drawable for a Real dispute");
    }
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    let panel: onair_proof::Panel = env.get(&h::p::panel(&v, panel_kind::DISPUTE));
    assert_eq!(panel.mode, 1);
    assert_eq!(panel.members.len(), 10);
    assert!(panel.members.iter().all(|w| real.iter().any(|k| kp(k) == *w)));
    // seven vote with the dispute (NO), three with the creator (YES, the losing side)
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &real, |i| if i < 7 { outcome::NO } else { outcome::YES });
    env.warp(200);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 1, &dtoken));
    let ver: onair_proof::Verdict = env.get(&v);
    assert_eq!((ver.status, ver.outcome), (status::OVERTURNED, outcome::NO));
    let cr = env.creator_acct(&stream);
    assert!(cr.slashed[1] > 0 && cr.slashed[0] == 0, "the Real bond was slashed, the Play bond untouched: {:?}", cr.slashed);
    assert!(env.pool_balance(1) > 0 && env.pool_balance(0) == 0, "the slash sits in the wSOL dispute pool");
    // settle every seat: the three wrong voters lose 5% of their 0.5 SOL stake, in wSOL
    let payer = h::funded(&mut env.svm);
    for w in &panel.members {
        h::ok(h::send(&mut env.svm, &[settle_seat_ix(&v, panel_kind::DISPUTE, w, 1)], &payer, &[]));
    }
    let cfg = env.proof_cfg();
    assert_eq!(cfg.penalty_pool_real, 3 * 25_000_000, "wrong voters' penalties are wSOL");
    assert_eq!(cfg.penalty_pool, 0, "no PTS penalty for a Real panel");
    let reg: onair_proof::ResolverRegistry = env.get(&h::p::registry_real());
    assert_eq!(reg.mode, 1);
    assert_eq!(reg.total_stake, 10 * 500_000_000 - 3 * 25_000_000);
    let play_reg: onair_proof::ResolverRegistry = env.get(&h::p::registry());
    assert_eq!(play_reg.entries.len(), 6);
    assert_eq!(play_reg.total_stake, 6 * onair_proof::params::RESOLVER_STAKE);
    for k in &play {
        let r: onair_proof::Resolver = env.get(&h::p::resolver(&kp(k)));
        assert_eq!(r.stake, onair_proof::params::RESOLVER_STAKE, "Play resolvers were not touched");
    }
    // a Real resolver's stake sits in the wSOL vault
    assert_eq!(h::token_balance(&env.svm, &h::p::stake_vault_real()), 10 * 500_000_000);
}

/// With no Real resolver left in the pool a Real dispute cannot be heard, whatever the Play pool holds
/// (NotEnoughResolvers): PTS-only resolvers never rule on a SOL pot.
#[test]
fn p1_01_real_dispute_with_only_play_resolvers_is_refused() {
    let mut env = Env::new();
    env.real_init();
    let _play: Vec<Keypair> = (0..8).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let _real = env.real_resolvers(10);
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 20 * SOL);
    let stream = env.real_stream(&c, 1);
    let (y, n) = (env.real_user(2 * SOL), env.real_user(2 * SOL));
    let (r, call) = env.open_real(&c, &stream);
    ok(r);
    ok(env.place_real(&y, &call, YES, SOL));
    ok(env.place_real(&n, &call, NO, SOL));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    // the Real pool empties (emulated: every Real resolver gone), the Play pool still has 8
    let mut reg: onair_proof::ResolverRegistry = env.get(&h::p::registry_real());
    reg.entries.clear();
    reg.total_stake = 0;
    env.put_proof(&h::p::registry_real(), &reg);
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &kp(&c), 1, outcome::NO, 5 * SOL);
    h::expect_code(r, pe(ProofError::NotEnoughResolvers));
}

/// A Real call opens only while the Real pool stakes at least the per-call pot cap, and no Real call's pool goes past the cap.
#[test]
fn p1_01_real_open_needs_stake_capacity_and_pools_stay_under_the_cap() {
    let mut env = Env::new();
    env.real_init();
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 100 * SOL);
    let stream = env.real_stream(&c, 1);
    let _rs = env.real_resolvers(9); // 4.5 SOL staked, the default cap is 5 SOL
    let (r, _) = env.open_real(&c, &stream);
    assert_err(r, E::RealStakeTooLow);
    // the admin lowers the cap to 4 SOL: the pool covers it
    ok(env.set_extra_config(4 * SOL, Pubkey::default()));
    let (r, call) = env.open_real(&c, &stream);
    ok(r);
    // N4: one wallet holds at most 25% of the cap on a call; R3-7: the top 20% of the cap is an entry reserve that only wallets
    // within 2% of the cap (0.08 SOL) may enter, so three big wallets fill the open 3.2 SOL and the rest takes small ones
    let ws: Vec<Keypair> = (0..5).map(|_| env.real_user(2 * SOL)).collect();
    for w in &ws[..3] {
        ok(env.place_real(w, &call, YES, SOL));
    }
    assert_err(env.place_real(&ws[3], &call, NO, SOL), E::PotCapExceeded); // a big wallet cannot take the reserve
    let small = 4 * SOL * 2 / 100;
    let mut total = 3 * SOL;
    while total + small <= 4 * SOL {
        let w = env.real_user(SOL);
        ok(env.place_real(&w, &call, NO, small));
        total += small;
    }
    let w = env.real_user(SOL);
    ok(env.place_real(&w, &call, NO, 4 * SOL - total)); // exactly the cap
    assert_err(env.place_real(&ws[4], &call, YES, 1), E::PotCapExceeded);
    // raising the cap above the staked capacity closes new opens again
    ok(env.set_extra_config(5 * SOL, Pubkey::default()));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.settle(&call));
    let (r, _) = env.open_real(&c, &stream);
    assert_err(r, E::RealStakeTooLow);
}

// ====================================================================== P1-02 verdict latency bound

/// A creator call takes no non-VOID verdict later than watch end + reveal grace + stale-void wait: past it the call can only
/// void, so open-to-final stays under the resolver exit delay. update_params keeps that invariant.
#[test]
fn p1_02_late_verdict_is_refused_and_the_call_voids() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 100 * UNIT, 100 * UNIT);
    let cc = env.call(&call);
    let latest = cc.watch_ends_at + onair_proof::params::VERDICT_LATEST_SECS;
    let auth = kp(&c);
    // inside the bound a verdict still lands (checked below on a sibling call); one second past it YES is refused
    env.set_time(latest + 1);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::expect_code(r, pe(ProofError::VerdictTooLate));
    // and so is NO, but a VOID verdict is still a valid way to end it
    let r = env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, outcome::NO, 0);
    h::expect_code(r, pe(ProofError::VerdictTooLate));
    // nobody can leave the call hanging: void_forward ends it (stale, no verdict)
    let stranger = env.user(0);
    ok(env.void_forward(&stranger, &call));
    assert_eq!(env.call(&call).phase, phase::VOIDED);
}

#[test]
fn p1_02_verdict_on_the_last_second_still_lands() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 100 * UNIT, 100 * UNIT);
    let cc = env.call(&call);
    let latest = cc.watch_ends_at + onair_proof::params::VERDICT_LATEST_SECS;
    env.set_time(latest);
    let r = env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::ok(r);
}

/// update_params refuses a dispute window that would let open-to-final reach the resolver exit delay.
#[test]
fn p1_02_update_params_keeps_the_exit_delay_above_the_dispute_window() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    // first let the bond cooldown cover a long window, so only the new invariant can refuse
    let upd_core = h::ix(
        h::CORE_ID,
        onair_core::accounts::AdminConfig { admin: kp(&admin), config: h::p::config(), proof_config: h::p::proof_config() },
        onair_core::instruction::UpdateConfig { exposure_cap_bps: 8000, bond_cooldown: 30_000, paused: false },
    );
    ok(env.send(&[upd_core], &admin, &[]));
    let cfg = env.proof_cfg();
    let upd = |window: i64| {
        h::ix(
            h::PROOF_ID,
            onair_proof::accounts::UpdateParams { admin: kp(&admin), proof_config: h::p::proof_config(), core_config: h::p::config() },
            onair_proof::instruction::UpdateParams {
                verdict_key: cfg.verdict_key,
                dispute_unit: cfg.dispute_unit,
                vote_window: cfg.vote_window,
                dispute_window: window,
                min_confidence_bps: cfg.min_confidence_bps,
            },
        )
    };
    let too_long = onair_proof::params::EXIT_DELAY_SECS; // 6 h: 6 h > 960 s + 6 h fails
    h::expect_code(env.send(&[upd(too_long)], &admin, &[]), pe(ProofError::DisputeWindowTooLong));
    ok(env.send(&[upd(1_800)], &admin, &[]));
    // P1-02 (markets): the market verdict bound (2 h) is the larger one, so the window must stay below the exit delay less it
    let edge = onair_proof::params::EXIT_DELAY_SECS - onair_proof::params::MARKET_VERDICT_LATEST_SECS;
    h::expect_code(env.send(&[upd(edge)], &admin, &[]), pe(ProofError::DisputeWindowTooLong));
    ok(env.send(&[upd(edge - 1)], &admin, &[]));
}

// ====================================================================== P1-06 disputer ATA rent grief

/// A disputer who closed their token account gets no new one from a third-party cranker (who would pay the rent): the bond
/// parks in the escrow and the disputer pulls it into their own account with claim_dispute_refund.
#[test]
fn p1_06_cranker_does_not_pay_the_disputers_ata_rent() {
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
    let (d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    // the disputer closes their token account
    env.svm.set_account(dtoken, solana_account::Account::default()).unwrap();
    env.warp(onair_proof::params::LAPSE_SECS);
    // a third-party cranker runs lapse_dispute: it creates nothing and pays no rent
    let payer = h::funded(&mut env.svm);
    let before = env.svm.get_balance(&payer.pubkey()).unwrap();
    let verdict = env.vpda(&call);
    let i = lapse_ix(&env, &call, &auth, &dtoken, &payer.pubkey());
    h::ok(h::send(&mut env.svm, &[i], &payer, &[]));
    let spent = before - env.svm.get_balance(&payer.pubkey()).unwrap();
    assert!(spent < 100_000, "the cranker paid {spent} lamports: only the tx fee, never the 2,039,280 of ATA rent");
    assert!(!env.exists(&dtoken), "no associated account was created for the disputer");
    let disp: onair_proof::Dispute = env.get(&h::p::dispute(&verdict));
    assert_eq!((disp.status, disp.refund_owed), (onair_proof::dispute_status::LAPSED, 20 * UNIT), "the bond is parked for the disputer");
    // the disputer pulls it into an account of their own
    let to = h::token_account(&mut env.svm, &h::mode_mint(0), &d.pubkey(), 0);
    let claim = h::ix(
        h::PROOF_ID,
        onair_proof::accounts::ClaimDisputeRefund {
            disputer: d.pubkey(),
            proof_config: h::p::proof_config(),
            dispute: h::p::dispute(&verdict),
            escrow: h::p::escrow(0),
            proof_auth: h::p::proof_auth(),
            to,
            token_program: h::TOKEN_ID,
        },
        onair_proof::instruction::ClaimDisputeRefund {},
    );
    h::ok(h::send(&mut env.svm, &[claim], &d, &[]));
    assert_eq!(h::token_balance(&env.svm, &to), 20 * UNIT);
}

/// When the disputer cranks the lapse themselves their own associated account is created (they pay their own rent).
#[test]
fn p1_06_the_disputer_cranking_their_own_ruling_gets_the_account_back() {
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
    let (d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    env.svm.set_account(dtoken, solana_account::Account::default()).unwrap();
    env.warp(onair_proof::params::LAPSE_SECS);
    let i = lapse_ix(&env, &call, &auth, &dtoken, &d.pubkey());
    h::ok(h::send(&mut env.svm, &[i], &d, &[]));
    assert_eq!(h::token_balance(&env.svm, &dtoken), 20 * UNIT, "the disputer's own crank recreated their account");
}

fn lapse_ix(env: &Env, call: &Pubkey, creator_auth: &Pubkey, dtoken: &Pubkey, payer: &Pubkey) -> solana_instruction::Instruction {
    let v = h::p::verdict_of(creator_auth, call);
    let disputer = env.get::<onair_proof::Dispute>(&h::p::dispute(&v)).disputer;
    h::ix(
        h::PROOF_ID,
        onair_proof::accounts::LapseDispute {
            proof_config: h::p::proof_config(),
            verdict: v,
            dispute: h::p::dispute(&v),
            panel: h::p::panel(&v, panel_kind::DISPUTE),
            snapshot: h::p::snapshot(&v),
            snapshot_payer: h::snapshot_payer(&env.svm, &v),
            core_config: h::p::config(),
            creator: h::p::creator(creator_auth),
            proof_caller: h::p::proof_caller(),
            proof_auth: h::p::proof_auth(),
            escrow: h::p::escrow(0),
            disputer_token: *dtoken,
            mint: h::mode_mint(0),
            disputer,
            payer: *payer,
            associated_token_program: h::ATA_ID,
            system_program: h::SYSTEM_ID,
            core_program: h::CORE_ID,
            token_program: h::TOKEN_ID,
            registry: h::p::registry(),
            disputer_lock: h::p::disputer_lock(&disputer),
        },
        onair_proof::instruction::LapseDispute {},
    )
}

// ====================================================================== P1-07 cancel exit

/// request, cancel, request again; a verdict on a zero-pot call does not move the dispute floor.
#[test]
fn p1_07_cancel_unstake_and_request_again() {
    let mut env = Env::new();
    let r = env.stack.resolver(&mut env.svm);
    let w = r.pubkey();
    // cancel before any request: nothing to cancel
    h::expect_code(h::send(&mut env.svm, &[cancel_unstake(&w, 0)], &r, &[]), pe(ProofError::ExitNotRequested));
    ok(env.send(&[request_unstake(&w, 0)], &r, &[]));
    assert!(env.get::<onair_proof::Resolver>(&h::p::resolver(&w)).exit_requested_at != 0);
    h::expect_code(h::send(&mut env.svm, &[request_unstake(&w, 0)], &r, &[]), pe(ProofError::ExitAlreadyRequested));
    ok(env.send(&[cancel_unstake(&w, 0)], &r, &[]));
    assert_eq!(env.get::<onair_proof::Resolver>(&h::p::resolver(&w)).exit_requested_at, 0, "the exit was taken back");
    // still staked and drawable; and unstaking now needs a fresh announcement
    let reg: onair_proof::ResolverRegistry = env.get(&h::p::registry());
    assert!(reg.entries.iter().any(|e| e.wallet == w && e.weight > 0));
    let to = h::token_account(&mut env.svm, &h::p::pts_mint(), &w, 0);
    env.warp(onair_proof::params::EXIT_DELAY_SECS + 1);
    h::expect_code(h::send(&mut env.svm, &[unstake_ix(&w, &to, 0)], &r, &[]), pe(ProofError::ExitNotRequested));
    ok(env.send(&[request_unstake(&w, 0)], &r, &[]));
    env.warp(onair_proof::params::EXIT_DELAY_SECS + 1);
    h::ok(h::send(&mut env.svm, &[unstake_ix(&w, &to, 0)], &r, &[]));
    assert_eq!(h::token_balance(&env.svm, &to), onair_proof::params::RESOLVER_STAKE);
}

/// A verdict on a call nobody staked on cannot be worth disputing, so it does not extend the floor that holds resolvers.
#[test]
fn p1_07_zero_pot_verdict_does_not_move_the_floor() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    let shard: onair_proof::DisputeFloorShard = env.get(&h::p::floor_of(&call));
    assert_eq!(shard.until, 0, "zero pot: the floor did not move");
    // a call with stakes does move its shard
    let (_c2, _s2, call2, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    env.set_verdict(&call2, outcome::YES, status::PROVISIONAL, 0);
    let v2: onair_proof::Verdict = env.get(&env.vpda(&call2));
    let shard2: onair_proof::DisputeFloorShard = env.get(&h::p::floor_of(&call2));
    assert_eq!(shard2.until, v2.dispute_ends_at);
}

// ====================================================================== P1-08 session rent

/// A position opened through a session key returns its rent to the owner (who funded the key), not to the key.
#[test]
fn p1_08_session_bet_rent_goes_back_to_the_owner() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let owner = env.user(1000);
    let sess = Keypair::new();
    let t = env.now();
    ok(env.create_session(&owner, &kp(&sess), t + 3600, 500 * UNIT, 100_000_000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    let ix = env.ix_place(&kp(&sess), &kp(&owner), &call, YES, 10 * UNIT, true, None);
    ok(env.send(&[ix], &sess, &[]));
    let pos: onair_calls::state::Position = env.get(&position_pda(&call, &kp(&owner)));
    assert_eq!(pos.rent_payer, kp(&owner), "the owner funded the session key, so the rent is the owner's");
    // finish the call and close the position: the rent lands at the owner
    let other = env.user(1000);
    ok(env.place(&other, &call, NO, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::FINAL, 0);
    ok(env.settle(&call));
    ok(env.claim(&call, &kp(&owner)));
    let rent = env.svm.get_account(&position_pda(&call, &kp(&owner))).unwrap().lamports;
    let before = env.svm.get_balance(&kp(&owner)).unwrap();
    ok(env.close_position(&call, &kp(&owner)));
    assert_eq!(env.svm.get_balance(&kp(&owner)).unwrap(), before + rent);
}

// ====================================================================== P1-16 label hash

#[test]
fn p1_16_create_stream_stores_the_slug_hash() {
    let mut env = Env::new();
    let c = env.creator(false);
    let auth = kp(&c);
    let stream = stream_pda(&auth, 9);
    let ix = calls_ix(
        onair_calls::accounts::CreateStream {
            authority: auth,
            config: config_pda(),
            creator: creator_pda(&auth),
            treasury: treasury_pda(0),
            stream,
            system_program: anchor_lang::system_program::ID,
        },
        onair_calls::instruction::CreateStream { id: 9, mode: 0, coin_mint: None, label: "pixelmarrow-lichess".into() },
    );
    ok(env.send(&[ix], &c, &[]));
    use sha2::{Digest, Sha256};
    let want: [u8; 32] = Sha256::digest(b"pixelmarrow-lichess").into();
    assert_eq!(env.stream(&stream).label_hash, want);
    // an unlabeled stream stores no hash
    let s0 = env.create_stream(&c, 10, None);
    assert_eq!(env.stream(&s0).label_hash, [0u8; 32]);
    // and a slug past 64 bytes is refused
    let ix = calls_ix(
        onair_calls::accounts::CreateStream {
            authority: auth,
            config: config_pda(),
            creator: creator_pda(&auth),
            treasury: treasury_pda(0),
            stream: stream_pda(&auth, 11),
            system_program: anchor_lang::system_program::ID,
        },
        onair_calls::instruction::CreateStream { id: 11, mode: 0, coin_mint: None, label: "x".repeat(65) },
    );
    assert_err(env.send(&[ix], &c, &[]), E::LabelTooLong);
}


// ====================================================================== P1-02 (continued)

/// A VOID verdict is still accepted after the latest-verdict bound: the call can always be ended by a verdict.
#[test]
fn p1_02_void_verdict_is_accepted_after_the_bound() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 100 * UNIT, 100 * UNIT);
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at + onair_proof::params::VERDICT_LATEST_SECS + 500);
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::VOID, 0));
}

// ====================================================================== P1-03 house bond, exposure, seed compensation

/// A house stream opens no call without a posted bond: its calls are backed by it like a creator's.
#[test]
fn p1_03_house_call_needs_a_bond() {
    let mut env = Env::new();
    let house = env.stack.creator(&mut env.svm, true, 0);
    let stream = env.create_stream(&house, 1, None);
    let args = env.args(&stream);
    let (r, _) = env.try_open(&house, &stream, args);
    assert_err(r, E::HouseBondRequired);
}

/// Every stake on a house call counts as exposure on the house bond, and a void releases it again.
#[test]
fn p1_03_house_exposure_counts_every_stake() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 20 * UNIT));
    assert_eq!(env.creator_acct(&stream).exposure[0], 50 * UNIT, "the house bond backs the whole pool");
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::VOIDED);
    assert_eq!(env.creator_acct(&stream).exposure[0], 0);
}

/// An overturned house verdict also repays the Sentinel seed what the corrected outcome would have paid it, from the same
/// dispute budget as the players (claim_seed_dispute books it as a vault gain).
#[test]
fn p1_03_overturn_compensates_the_sentinel_seed() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let (y, n) = (env.user(2000), env.user(2000));
    let seed = 200 * UNIT;
    let mut args = env.args(&stream);
    args.seed_each = seed;
    let (r, call) = env.try_open(&keeper, &stream, args);
    ok(r);
    ok(env.place(&y, &call, YES, 800 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.settle(&call));
    // nothing to claim before the dispute
    assert!(env.claim_seed_dispute(&call).is_err(), "no dispute, no seed claim");
    let (_dt, _rs) = overturn(&mut env, &call, &kp(&house), outcome::NO);
    let cc = env.call(&call);
    let owed = onair_calls::logic::seed_owed(&cc, outcome::NO).unwrap();
    assert!(owed > 0, "the seed was on the losing side of the corrected outcome");
    let treasury = env.sentinel_treasury();
    let before = env.token_amount(&treasury);
    let meta = ok(env.claim_seed_dispute(&call));
    let ev = &events::<onair_calls::events::SeedDisputePaid>(&meta.logs)[0];
    assert_eq!((ev.entitled, ev.outcome, ev.original_outcome), (owed, outcome::NO, outcome::YES));
    assert!(ev.amount > 0 && ev.amount <= owed);
    assert_eq!(env.token_amount(&treasury), before + ev.amount, "booked to the Sentinel vault treasury");
    assert!(env.call(&call).seed_dispute_claimed);
    assert_err(env.claim_seed_dispute(&call), E::AlreadyClaimed);
}

// ====================================================================== P1-04 house void penalty, void rate, staff barred

/// A house call that voided because the house never revealed slashes the players' whole stake off the house bond (N2: in the
/// void itself, nothing to crank), and the players take it pro rata on top of their refund.
#[test]
fn p1_04_withheld_reveal_pays_the_players_a_penalty() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&house, &stream, args);
    ok(env.place(&y, &call, YES, 30 * UNIT));
    ok(env.place(&n, &call, NO, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    // too early: the call is not even settled
    assert!(env.penalize_house_void(&call).is_err(), "not voided yet");
    env.set_time(cc.reveal_deadline + 1);
    let bond0 = env.creator_acct(&stream).bond[0];
    ok(env.settle(&call));
    assert_eq!(bond0 - env.creator_acct(&stream).bond[0], 80 * UNIT, "100% of the 40-point stake plus the unseeded bonus (R4 NF-D), slashed by the void itself");
    assert_err(env.penalize_house_void(&call), E::NoPenalty);
    ok(env.claim(&call, &kp(&y)));
    ok(env.claim(&call, &kp(&n)));
    ok(env.claim_void_penalty(&call, &kp(&y)));
    ok(env.claim_void_penalty(&call, &kp(&n)));
    assert_eq!(env.balance(&kp(&y)), 1000 * UNIT + 30 * UNIT, "refund plus 30/40 of the penalty");
    assert_eq!(env.balance(&kp(&n)), 1000 * UNIT + 10 * UNIT, "refund plus 10/40 of the penalty");
    assert_err(env.claim_void_penalty(&call, &kp(&y)), E::AlreadyClaimed);
    env.check_conservation();
}

/// A creator call that voids does not trigger the house penalty.
#[test]
fn p1_04_no_penalty_for_a_creator_void() {
    let mut env = Env::new();
    let (_c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    env.set_time(env.call(&call).watch_ends_at + onair_math::calls::STALE_VOID_SECS + 10);
    let stranger = env.user(0);
    ok(env.void_forward(&stranger, &call));
    assert!(env.penalize_house_void(&call).is_err());
}

/// Three no-reveal voids in the last twenty calls close the house stream to new calls until the cooloff has passed.
#[test]
fn p1_04_house_void_rate_cap() {
    let mut env = Env::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    for _ in 0..3 {
        let args = env.args(&stream);
        let call = env.open(&house, &stream, args);
        env.warp(12);
        ok(env.lock(&call));
        let cc = env.call(&call);
        env.set_time(cc.reveal_deadline + 1);
        ok(env.settle(&call));
    }
    let args = env.args(&stream);
    let (r, _) = env.try_open(&house, &stream, args.clone());
    assert_err(r, E::HouseVoidRate);
    env.warp(onair_calls::state::HOUSE_VOID_COOLOFF_SECS);
    let (r, _) = env.try_open(&house, &stream, args);
    ok(r);
}

/// The creator, the operator and the keeper never bet on the streams they run.
#[test]
fn p1_04_staff_cannot_bet() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let op = Keypair::new();
    ok(env.set_operator(&c, &stream, kp(&op)));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    let keeper = env.keeper.insecure_clone();
    env.user_for(&c, 1000);
    env.user_for(&op, 1000);
    env.user_for(&keeper, 1000);
    assert_err(env.place(&c, &call, YES, UNIT), E::OwnStream);
    for who in [&op, &keeper] {
        assert_err(env.place(who, &call, YES, UNIT), E::Excluded);
    }
    let fan = env.user(100);
    ok(env.place(&fan, &call, YES, UNIT));
}

// ====================================================================== P1-05 riders hold close_call

fn busted_ride_overturn(env: &mut Env) -> (Keypair, Pubkey, Pubkey, Pubkey, Keypair) {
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
    let _ = env.settle(&call);
    let _ = overturn(env, &call, &kp(&c), outcome::YES);
    if env.call(&call).phase == phase::LOCKED {
        ok(env.settle(&call));
    }
    (c, stream, call, ride, rider)
}

/// While a rider of the busted ride still has an overturn claim, the call neither sweeps its remainder nor closes; once
/// the rider claimed and closed, it does. (Before the fix close_call ignored them and the claim was stranded.)
#[test]
fn p1_05_close_call_waits_for_the_riders_claims() {
    let mut env = Env::new();
    let (_c, _s, call, ride, rider) = busted_ride_overturn(&mut env);
    assert_eq!(env.call(&call).ride_claims_open, 1);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    assert_err(env.sweep_dispute_remainder(&call), E::RideClaimsOpen);
    assert_err(env.close_call(&call), E::CloseNotReady);
    ok(env.claim_ride_dispute(&call, &ride, &kp(&rider)));
    ok(env.close_ride_position(&ride, &kp(&rider)));
    assert_eq!(env.call(&call).ride_claims_open, 0);
    ok(env.sweep_dispute_remainder(&call));
}

/// A rider who never shows up cannot hold the call for ever: after the escape period it sweeps and closes anyway.
#[test]
fn p1_05_riders_escape_after_ninety_days() {
    let mut env = Env::new();
    let (_c, _s, call, _ride, _rider) = busted_ride_overturn(&mut env);
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    assert_err(env.sweep_dispute_remainder(&call), E::RideClaimsOpen);
    env.warp(onair_calls::state::RIDE_CLAIM_ESCAPE_SECS);
    ok(env.sweep_dispute_remainder(&call));
    assert!(env.call(&call).remainder_swept);
}

// ====================================================================== P1-09 floor shards

/// The verdict writers no longer take the ProofConfig for writing, so two verdicts in one slot do not collide on it; the
/// dispute floor lives in 16 shards and an exit needs all of them.
#[test]
fn p1_09_verdict_writers_do_not_write_lock_the_config() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    let payer = h::funded(&mut env.svm);
    let ixs = env.stack.settle_feed_ixs(&payer.pubkey(), &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    let settle = ixs.iter().find(|i| i.program_id == h::PROOF_ID).unwrap();
    let cfg = settle.accounts.iter().find(|m| m.pubkey == h::p::proof_config()).expect("proof_config is passed");
    assert!(!cfg.is_writable, "ProofConfig is read-only in the verdict writers");
    let shard = settle.accounts.iter().find(|m| m.pubkey == h::p::floor_of(&call)).expect("the subject's shard is passed");
    assert!(shard.is_writable);
    assert_eq!(env.proof_cfg().disputable_until, 0, "the old global floor is not used");
}

#[test]
fn p1_09_unstake_needs_all_sixteen_shards() {
    let mut env = Env::new();
    let r = env.stack.resolver(&mut env.svm);
    let w = r.pubkey();
    ok(env.send(&[request_unstake(&w, 0)], &r, &[]));
    env.warp(onair_proof::params::EXIT_DELAY_SECS + 1);
    let to = h::token_account(&mut env.svm, &h::p::pts_mint(), &w, 0);
    let mut short = unstake_ix(&w, &to, 0);
    short.accounts.pop();
    h::expect_code(h::send(&mut env.svm, &[short], &r, &[]), pe(ProofError::BadFloorShards));
    let mut dup = unstake_ix(&w, &to, 0);
    let first = dup.accounts[dup.accounts.len() - 16].clone();
    let n = dup.accounts.len();
    dup.accounts[n - 1] = first;
    h::expect_code(h::send(&mut env.svm, &[dup], &r, &[]), pe(ProofError::BadFloorShards));
    h::ok(h::send(&mut env.svm, &[unstake_ix(&w, &to, 0)], &r, &[]));
}

// ====================================================================== P1-10 eligible Real disputers, notice window

/// A Real-mode dispute needs the disputer to hold an eligible Profile (a pass), so a throwaway wallet cannot grief the
/// Real pool for the price of the bond alone.
#[test]
fn p1_10_real_dispute_needs_an_eligible_profile() {
    let mut env = Env::new();
    env.real_init();
    let _real = env.real_resolvers(10);
    let c = env.creator(false);
    h::bond(&mut env.svm, &c, 1, 20 * SOL);
    let stream = env.real_stream(&c, 1);
    let (y, n) = (env.real_user(2 * SOL), env.real_user(2 * SOL));
    let (r, call) = env.open_real(&c, &stream);
    ok(r);
    ok(env.place_real(&y, &call, YES, SOL));
    ok(env.place_real(&n, &call, NO, SOL));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    env.stack.grant_pass = false;
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &kp(&c), 1, outcome::NO, 5 * SOL);
    h::expect_code(r, pe(ProofError::NotEligible));
    env.stack.grant_pass = true;
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &kp(&c), 1, outcome::NO, 5 * SOL);
    h::ok(r);
}

/// The panel closes the notice window plus the vote window after the draw, so a resolver who was not watching is not
/// penalised for a miss sooner than the notice allows.
#[test]
fn p1_10_panel_has_a_notice_window() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &kp(&c), 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let t = env.now();
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &kp(&c), panel_kind::DISPUTE));
    let panel: onair_proof::Panel = env.get(&h::p::panel(&env.vpda(&call), panel_kind::DISPUTE));
    assert_eq!(panel.closes_at, t + onair_proof::params::VOTE_WINDOW + onair_proof::params::NOTICE_SECS);
    assert!(onair_proof::params::NOTICE_SECS >= 120);
}

// ====================================================================== P1-11 close accounts, sweep remainder

/// Settled verdict, panel and dispute accounts close and return their rent to whoever paid it; the dispute budget nobody
/// claims is swept to the core forfeit counter.
#[test]
fn p1_11_verdict_panel_dispute_close_and_remainder_sweeps() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 100 * UNIT, 100 * UNIT);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    ok(env.settle(&call));
    let auth = kp(&c);
    let (_dt, rs) = overturn(&mut env, &call, &auth, outcome::NO);
    let v = env.vpda(&call);
    let panel_key = h::p::panel(&v, panel_kind::DISPUTE);
    let dispute_key = h::p::dispute(&v);
    let payer = h::funded(&mut env.svm);
    for r in &rs {
        h::ok(h::send(&mut env.svm, &[settle_seat_ix(&v, panel_kind::DISPUTE, &kp(r), 0)], &payer, &[]));
    }
    let close_panel = |env: &Env| {
        h::ix(
            h::PROOF_ID,
            onair_proof::accounts::ClosePanel { panel: panel_key, rent_receiver: env.get::<onair_proof::Panel>(&panel_key).rent_payer, verdict: v },
            onair_proof::instruction::ClosePanel {},
        )
    };
    let i = close_panel(&env);
    h::expect_code(h::send(&mut env.svm, &[i], &payer, &[]), pe(ProofError::NotClosable));
    env.warp(onair_proof::params::CLAIM_GRACE_SECS + onair_proof::params::NOTICE_SECS + 120);
    let rent_to = env.get::<onair_proof::Panel>(&panel_key).rent_payer;
    let before = env.svm.get_balance(&rent_to).unwrap();
    let rent = env.svm.get_account(&panel_key).unwrap().lamports;
    let i = close_panel(&env);
    h::ok(h::send(&mut env.svm, &[i], &payer, &[]));
    assert_eq!(env.svm.get_balance(&rent_to).unwrap(), before + rent, "the rent goes back to the drawer");
    assert!(!env.exists(&panel_key));

    // the dispute stays for the wronged side's claims; the verdict waits for it
    let close_verdict = |env: &Env| {
        let vv: onair_proof::Verdict = env.get(&v);
        h::ix(
            h::PROOF_ID,
            onair_proof::accounts::CloseVerdict { verdict: v, rent_receiver: vv.rent_payer, subject: call, dispute: dispute_key },
            onair_proof::instruction::CloseVerdict {},
        )
    };
    let close_dispute = |env: &Env| {
        let d: onair_proof::Dispute = env.get(&dispute_key);
        h::ix(
            h::PROOF_ID,
            onair_proof::accounts::CloseDispute { dispute: dispute_key, disputer: d.disputer },
            onair_proof::instruction::CloseDispute {},
        )
    };
    let i = close_verdict(&env);
    h::expect_code(h::send(&mut env.svm, &[i], &payer, &[]), pe(ProofError::NotClosable));
    let i = close_dispute(&env);
    h::expect_code(h::send(&mut env.svm, &[i], &payer, &[]), pe(ProofError::NotClosable));
    // nobody claimed the dispute budget: the call's remainder goes to the core forfeit counter, once
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.sweep_dispute_remainder(&call));
    let d: onair_proof::Dispute = env.get(&dispute_key);
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0 + (d.slashed - d.reward), "the unclaimed budget is forfeited to the pool remainder");
    assert_err(env.sweep_dispute_remainder(&call), E::AlreadyClaimed);
    // the dispute closes 120 days after the ruling, the verdict after that
    env.warp(onair_proof::params::DISPUTE_CLOSE_GRACE_SECS);
    let disputer = d.disputer;
    let b = env.svm.get_balance(&disputer).unwrap();
    let drent = env.svm.get_account(&dispute_key).unwrap().lamports;
    let i = close_dispute(&env);
    h::ok(h::send(&mut env.svm, &[i], &payer, &[]));
    assert_eq!(env.svm.get_balance(&disputer).unwrap(), b + drent, "dispute rent back to the disputer");
    let vv: onair_proof::Verdict = env.get(&v);
    let b = env.svm.get_balance(&vv.rent_payer).unwrap();
    let vrent = env.svm.get_account(&v).unwrap().lamports;
    let i = close_verdict(&env);
    h::ok(h::send(&mut env.svm, &[i], &payer, &[]));
    assert_eq!(env.svm.get_balance(&vv.rent_payer).unwrap(), b + vrent, "verdict rent back to the settler");
    assert!(!env.exists(&v));
}

// ====================================================================== P1-12 frame root replacement

fn commit_frames_ix(env: &Env, auth: &Pubkey, payer: &Pubkey, subject: &Pubkey, root: [u8; 32]) -> solana_instruction::Instruction {
    let creator = h::p::creator(auth);
    h::ix(
        h::PROOF_ID,
        onair_proof::accounts::CommitFrames {
            payer: *payer,
            feed: env.stack.feed(auth).pubkey(),
            creator,
            frames: h::p::frames(&creator, subject),
            verdict: h::p::verdict(&creator, subject),
            system_program: h::SYSTEM_ID,
        },
        onair_proof::instruction::CommitFrames { subject: *subject, root, frame_count: 3, first_ts: 1, last_ts: 3 },
    )
}

/// A frame root can be replaced (the clip may still be uploading) until the window ends plus a grace, or until a verdict
/// exists; after that it is frozen.
#[test]
fn p1_12_frame_root_is_replaceable_until_the_window_closes() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    let auth = kp(&c);
    let feed = env.stack.feed(&auth);
    let payer = h::funded(&mut env.svm);
    let send = |env: &mut Env, root: [u8; 32]| {
        let i = commit_frames_ix(env, &auth, &payer.pubkey(), &call, root);
        let mut i = i;
        i.accounts.push(solana_instruction::AccountMeta::new_readonly(call, false)); // the subject, to read its window
        i.accounts.push(solana_instruction::AccountMeta::new_readonly(env.call(&call).stream, false)); // and its stream
        h::send(&mut env.svm, &[i], &payer, &[&feed])
    };
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at - 5);
    h::ok(send(&mut env, [1u8; 32]));
    h::ok(send(&mut env, [2u8; 32]));
    let fr: onair_proof::FrameRoot = env.get(&h::p::frames(&h::p::creator(&auth), &call));
    assert_eq!((fr.root, fr.revision), ([2u8; 32], 2), "the second commit replaced the first");
    // still replaceable just after the window, inside the grace
    env.set_time(cc.watch_ends_at + onair_proof::params::FRAME_REPLACE_GRACE_SECS - 1);
    h::ok(send(&mut env, [3u8; 32]));
    // past it: frozen
    env.set_time(cc.watch_ends_at + onair_proof::params::FRAME_REPLACE_GRACE_SECS + 5);
    h::expect_code(send(&mut env, [4u8; 32]), pe(ProofError::FramesFrozen));
}

#[test]
fn p1_12_frame_root_freezes_once_a_verdict_exists() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    let auth = kp(&c);
    let feed = env.stack.feed(&auth);
    let payer = h::funded(&mut env.svm);
    let i = commit_frames_ix(&env, &auth, &payer.pubkey(), &call, [1u8; 32]);
    h::ok(h::send(&mut env.svm, &[i], &payer, &[&feed]));
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, 0);
    let i = commit_frames_ix(&env, &auth, &payer.pubkey(), &call, [9u8; 32]);
    h::expect_code(h::send(&mut env.svm, &[i], &payer, &[&feed]), pe(ProofError::FramesFrozen));
}

// ====================================================================== P1-14 cluster tag

/// The settle message ends with the cluster tag the config holds, so a signature made for one cluster fails on another.
#[test]
fn p1_14_settle_message_binds_the_cluster() {
    let mut env = Env::new();
    let (c, _stream, call, _y, _n) = locked_call(&mut env, 10 * UNIT, 10 * UNIT);
    let admin = env.stack.core.admin.insecure_clone();
    // R3-8: a live tag is never replaced by update_extra_params; this fixture starts from a config without one
    h::use_zero_cluster_tag(&mut env.svm);
    let tag = [0xAB; 32];
    let i = update_extra_params_ix(&env, env.proof_cfg().real_resolver_stake, env.proof_cfg().notice_secs, env.proof_cfg().ai_fast_max_pot, tag);
    ok(env.send(&[i], &admin, &[]));
    assert_eq!(env.proof_cfg().cluster_tag, tag);
    // the worker still signs for the zero tag: refused
    let r = env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0);
    assert!(r.is_err(), "a message signed for another cluster does not verify");
    env.stack.cluster_tag = tag;
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0));
    assert_eq!(onair_proof::messages::SETTLE_MSG_LEN, 155);
}

// ====================================================================== P1-15 AI fast path

/// The AI fast path (PROVISIONAL at once) only runs while the pot is within ai_fast_max_pot; a bigger pot goes to a panel.
#[test]
fn p1_15_big_pot_does_not_take_the_ai_fast_path() {
    let mut env = Env::new();
    let (c, _s, small, _y, _n) = locked_call(&mut env, 100 * UNIT, 100 * UNIT);
    h::ok(env.stack.ai_verdict(&mut env.svm, &kp(&c), &small, 0, outcome::YES, true, 9_500));
    let v: onair_proof::Verdict = env.get(&env.vpda(&small));
    assert_eq!(v.status, status::PROVISIONAL, "a 200-point pot is inside the fast cap");
    let (c2, _s2, big, _y2, _n2) = locked_call(&mut env, 900 * UNIT, 900 * UNIT);
    h::ok(env.stack.ai_verdict(&mut env.svm, &kp(&c2), &big, 0, outcome::YES, true, 9_500));
    let v: onair_proof::Verdict = env.get(&env.vpda(&big));
    assert_eq!(v.status, status::PENDING, "an 1,800-point pot is above the cap: it waits for a review panel");
    assert_eq!(env.proof_cfg().ai_fast_max_pot[0], onair_proof::params::DEFAULT_AI_FAST_MAX_POT[0]);
}
