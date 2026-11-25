//! Final round 3, onair_proof: R3-8 (a live cluster tag is never replaced by update_extra_params) and R3-9 (the market
//! verdict bound is configurable and bounded by the resolver exit delay).
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use anchor_lang::prelude::Pubkey;
use calls_helpers::stack::h;
use calls_helpers::*;
use onair_proof::{outcome, ProofError};
use p1h::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn pe(e: ProofError) -> u32 {
    u32::from(e)
}

// ====================================================================== R3-8 a live cluster tag is never replaced

#[test]
fn r3_8_update_extra_params_keeps_the_live_cluster_tag() {
    let mut env = Env::new();
    let admin = env.stack.core.admin.insecure_clone();
    let cfg = env.proof_cfg();
    let live = cfg.cluster_tag;
    assert_ne!(live, [0u8; 32]);
    let upd = |env: &Env, stake: u64, tag: [u8; 32]| update_extra_params_ix(env, stake, cfg.notice_secs, cfg.ai_fast_max_pot, tag);
    // a stale / placeholder non-zero tag used to re-key the cluster silently; now refused, nothing else changes either
    let i = upd(&env, cfg.real_resolver_stake + 1, [0xCD; 32]);
    h::expect_code(env.send(&[i], &admin, &[]), pe(ProofError::ClusterTagLive));
    assert_eq!(env.proof_cfg().cluster_tag, live);
    assert_eq!(env.proof_cfg().real_resolver_stake, cfg.real_resolver_stake, "the refused call changed nothing");
    // all-zero means "keep the current tag": the admin can change the other parameters without knowing it
    let i = upd(&env, cfg.real_resolver_stake + 1, [0u8; 32]);
    ok(env.send(&[i], &admin, &[]));
    assert_eq!(env.proof_cfg().cluster_tag, live, "zero kept the tag");
    assert_eq!(env.proof_cfg().real_resolver_stake, cfg.real_resolver_stake + 1);
    // passing the live tag itself is fine too
    let i = upd(&env, cfg.real_resolver_stake, live);
    ok(env.send(&[i], &admin, &[]));
    assert_eq!(env.proof_cfg().cluster_tag, live);
    // and the settler keeps signing: an in-flight message over the live tag still verifies
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let (y, n) = (env.user(100), env.user(100));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, 1, 10 * UNIT));
    ok(env.place(&n, &call, 2, 10 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, outcome::YES, 0));
}

/// A config that predates N7 (no tag set) can still be given one, but never be left without one.
#[test]
fn r3_8_a_config_without_a_tag_can_set_one_but_not_stay_zero() {
    let mut env = Env::new();
    let admin = env.stack.core.admin.insecure_clone();
    h::use_zero_cluster_tag(&mut env.svm);
    let cfg = env.proof_cfg();
    let upd = |env: &Env, tag: [u8; 32]| update_extra_params_ix(env, cfg.real_resolver_stake, cfg.notice_secs, cfg.ai_fast_max_pot, tag);
    h::expect_code(env.send(&[upd(&env, [0u8; 32])], &admin, &[]), pe(ProofError::BadParams));
    ok(env.send(&[upd(&env, [0xAB; 32])], &admin, &[]));
    assert_eq!(env.proof_cfg().cluster_tag, [0xAB; 32]);
    h::expect_code(env.send(&[upd(&env, [0xAC; 32])], &admin, &[]), pe(ProofError::ClusterTagLive));
}

// ====================================================================== R3-9 the market verdict bound

fn set_market_secs_ix(env: &Env, admin: &Keypair, secs: i64) -> solana_instruction::Instruction {
    let _ = env;
    h::ix(
        onair_proof::ID,
        onair_proof::accounts::UpdateParams { admin: admin.pubkey(), proof_config: h::p::proof_config(), core_config: h::p::config() },
        onair_proof::instruction::SetMarketVerdictSecs { secs },
    )
}

/// Lets the core bond cooldown cover a long dispute window, so only the exit-delay invariant can refuse update_params.
fn raise_cooldown(env: &mut Env) {
    let admin = env.admin.insecure_clone();
    let upd_core = h::ix(
        h::CORE_ID,
        onair_core::accounts::AdminConfig { admin: kp(&admin), config: h::p::config(), proof_config: h::p::proof_config() },
        onair_core::instruction::UpdateConfig { exposure_cap_bps: 8000, bond_cooldown: 30_000, paused: false },
    );
    ok(env.send(&[upd_core], &admin, &[]));
}

fn market_subjects(env: &mut Env, n: usize, end_ts: i64) -> Vec<Pubkey> {
    let mut data = vec![0u8; 400];
    data[..8].copy_from_slice(&onair_proof::market_link_discriminator());
    data[onair_proof::params::MARKET_LINK_MODE_OFFSET] = 0;
    data[onair_proof::params::MARKET_LINK_END_TS_OFFSET..onair_proof::params::MARKET_LINK_END_TS_OFFSET + 8].copy_from_slice(&end_ts.to_le_bytes());
    data[onair_proof::params::MARKET_LINK_LP_OFFSET..onair_proof::params::MARKET_LINK_LP_OFFSET + 8].copy_from_slice(&(100 * UNIT).to_le_bytes());
    (0..n)
        .map(|_| {
            let k = Pubkey::new_unique();
            env.put_raw(&k, &onair_core::MARKETS_PROGRAM_ID, data.clone());
            k
        })
        .collect()
}

/// The default bound is 3 hours (it was 2); a configured one replaces it, within what the exit delay allows.
#[test]
fn r3_9_the_market_verdict_bound_is_configurable_within_the_exit_delay() {
    let mut env = Env::new();
    let admin = env.stack.core.admin.insecure_clone();
    let c = env.creator(false);
    let auth = kp(&c);
    assert_eq!(onair_proof::params::MARKET_VERDICT_LATEST_SECS, 3 * 3600);
    let end_ts = env.now() + 10_000;
    let s = market_subjects(&mut env, 6, end_ts);
    // default: a verdict 2 h 59 m after the end lands (an outage that used to void the market now only delays it) ...
    env.set_time(end_ts + 3 * 3600 - 60);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &s[0], onair_proof::grade::FEED, 0, outcome::YES, 0));
    // ... one after 3 h does not
    env.set_time(end_ts + 3 * 3600 + 1);
    h::expect_code(
        env.stack.settle_feed(&mut env.svm, &auth, &s[1], onair_proof::grade::FEED, 0, outcome::YES, 0),
        pe(ProofError::VerdictTooLate),
    );
    // only the admin sets it; at least an hour; and never beyond exit delay - dispute window - 15 min
    let stranger = env.user(0);
    h::expect_code(env.send(&[set_market_secs_ix(&env, &stranger, 4 * 3600)], &stranger, &[]), pe(ProofError::Unauthorized));
    h::expect_code(env.send(&[set_market_secs_ix(&env, &admin, 1_800)], &admin, &[]), pe(ProofError::BadParams));
    let max = onair_proof::params::EXIT_DELAY_SECS
        - env.proof_cfg().dispute_window
        - onair_proof::params::MARKET_VERDICT_MARGIN_SECS
        - 1;
    h::expect_code(env.send(&[set_market_secs_ix(&env, &admin, max + 1)], &admin, &[]), pe(ProofError::DisputeWindowTooLong));
    ok(env.send(&[set_market_secs_ix(&env, &admin, 4 * 3600)], &admin, &[]));
    assert_eq!(env.proof_cfg().market_secs(), 4 * 3600);
    // the 4 h bound: a verdict at 3 h 30 lands, at 4 h + 1 s does not, a VOID always does
    env.set_time(end_ts + 3 * 3600 + 1800);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &s[1], onair_proof::grade::FEED, 0, outcome::YES, 0));
    env.set_time(end_ts + 4 * 3600 + 1);
    h::expect_code(
        env.stack.settle_feed(&mut env.svm, &auth, &s[2], onair_proof::grade::FEED, 0, outcome::NO, 0),
        pe(ProofError::VerdictTooLate),
    );
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &s[3], onair_proof::grade::FEED, 0, outcome::VOID, 0));
    // update_params honours the configured bound: the dispute window must still fit under the exit delay
    raise_cooldown(&mut env);
    let cfg = env.proof_cfg();
    let upd = |window: i64| {
        h::ix(
            onair_proof::ID,
            onair_proof::accounts::UpdateParams { admin: admin.pubkey(), proof_config: h::p::proof_config(), core_config: h::p::config() },
            onair_proof::instruction::UpdateParams {
                verdict_key: cfg.verdict_key,
                dispute_unit: cfg.dispute_unit,
                vote_window: cfg.vote_window,
                dispute_window: window,
                min_confidence_bps: cfg.min_confidence_bps,
            },
        )
    };
    let edge = onair_proof::params::EXIT_DELAY_SECS - 4 * 3600;
    h::expect_code(env.send(&[upd(edge)], &admin, &[]), pe(ProofError::DisputeWindowTooLong));
    // 0 puts the default back
    ok(env.send(&[set_market_secs_ix(&env, &admin, 0)], &admin, &[]));
    assert_eq!(env.proof_cfg().market_secs(), onair_proof::params::MARKET_VERDICT_LATEST_SECS);
}

/// The configured bound can never be set so wide that a dispute window no longer fits under the exit delay.
#[test]
fn r3_9_the_bound_cannot_outlive_the_dispute_window() {
    let mut env = Env::new();
    let admin = env.stack.core.admin.insecure_clone();
    raise_cooldown(&mut env);
    let cfg = env.proof_cfg();
    // raise the dispute window first (the bond cooldown covers it), then a long bound no longer fits
    let upd = |window: i64| {
        h::ix(
            onair_proof::ID,
            onair_proof::accounts::UpdateParams { admin: admin.pubkey(), proof_config: h::p::proof_config(), core_config: h::p::config() },
            onair_proof::instruction::UpdateParams {
                verdict_key: cfg.verdict_key,
                dispute_unit: cfg.dispute_unit,
                vote_window: cfg.vote_window,
                dispute_window: window,
                min_confidence_bps: cfg.min_confidence_bps,
            },
        )
    };
    ok(env.send(&[upd(3_600)], &admin, &[]));
    // 3 h default + 1 h window + margin fits; a 5 h bound does not any more
    h::expect_code(env.send(&[set_market_secs_ix(&env, &admin, 5 * 3600)], &admin, &[]), pe(ProofError::DisputeWindowTooLong));
    ok(env.send(&[set_market_secs_ix(&env, &admin, 4 * 3600)], &admin, &[]));
}
