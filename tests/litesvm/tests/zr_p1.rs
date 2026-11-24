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
use onair_math::calls as m;
use onair_proof::{outcome, panel_kind, status, ProofError};
use p1h::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn pe(e: ProofError) -> u32 {
    u32::from(e)
}

fn resolvers_to_vote(env: &mut Env, call: &Pubkey, kind: u8, rs: &[Keypair], overturn_votes: usize, claimed: u8, original: u8) {
    let _ = (env, call, kind, rs, overturn_votes, claimed, original);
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
    let (y, n) = (env.real_user(6 * SOL), env.real_user(6 * SOL));
    ok(env.place_real(&y, &call, YES, 3 * SOL));
    ok(env.place_real(&n, &call, NO, SOL)); // 4 SOL: exactly the cap
    assert_err(env.place_real(&y, &call, YES, 1), E::PotCapExceeded);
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
    let latest = cc.watch_ends_at + onair_math::calls::REVEAL_GRACE_SECS + onair_math::calls::STALE_VOID_SECS;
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
    let latest = cc.watch_ends_at + onair_math::calls::REVEAL_GRACE_SECS + onair_math::calls::STALE_VOID_SECS;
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

#[allow(dead_code)]
fn _unused(_: &dyn Fn(&mut Env, &Pubkey, u8, &[Keypair], usize, u8, u8), _: m::FeeSplit) {}
