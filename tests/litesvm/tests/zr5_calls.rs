//! ZR5 (judge R5) onair_calls: the seed bonus an UNSEEDED house no-reveal void keeps in the onair_core dispute pool (NF-D) is recorded
//! as forfeited by `sweep_dispute_remainder`, so the admin can sweep it with `sweep_dispute_pool`: never stranded.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use calls_helpers::stack::h;
use calls_helpers::*;
use p1h::*;
use solana_keypair::Keypair;
use solana_signer::Signer;

const YES: u8 = 1;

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





#[test]
fn nf_d_retained_bonus_of_an_unseeded_house_void_is_sweepable_not_stranded() {
    let mut env = Env::new();
    let (_h, stream, call, users) = house_call(&mut env, 0, &[(YES, 100), (YES, 100)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let pool = h::p::dispute_pool(0);
    let pool0 = env.token_amount(&pool);
    let forfeit0 = env.core_cfg().dispute_forfeited[0];
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!(c.void_penalty, 200 * UNIT, "the players' part");
    assert_eq!(c.retained_forfeit, 200 * UNIT, "the retained bonus is remembered on the call");
    assert_eq!(env.token_amount(&pool) - pool0, 400 * UNIT);
    // before the sweep nothing is forfeited: the retained bonus is not yet counted, and the call cannot close
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0);
    assert!(env.admin_sweep_pool(0, 1).is_err(), "nothing is sweepable before the remainder sweep recorded it");
    for u in &users {
        ok(env.claim(&call, &kp(u)));
        ok(env.claim_void_penalty(&call, &kp(u)));
    }
    assert_eq!(env.call(&call).void_penalty_paid, 200 * UNIT);
    // claims are over after the grace: the sweep forfeits exactly the retained bonus
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    ok(env.sweep_dispute_remainder(&call));
    assert!(env.call(&call).remainder_swept);
    assert_eq!(env.core_cfg().dispute_forfeited[0] - forfeit0, 200 * UNIT, "the retained bonus is forfeited by the sweep");
    // the admin sweeps it out of the pool (and not a unit more than what is nobody's)
    assert!(env.admin_sweep_pool(0, 200 * UNIT + 1).is_err());
    ok(env.admin_sweep_pool(0, 200 * UNIT));
    assert_eq!(env.token_amount(&pool), pool0, "the pool is back to what it held before the void: nothing stranded");
    assert_eq!(env.core_cfg().dispute_forfeited[0], forfeit0);
    let _ = stream;
    env.check_conservation();
}

/// The call waits for that sweep before it closes, even when every player already claimed the penalty.
#[test]
fn nf_d_close_call_waits_for_the_retained_bonus_sweep() {
    let mut env = Env::new();
    let (_h, _stream, call, users) = house_call(&mut env, 0, &[(YES, 100), (YES, 100)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    ok(env.settle(&call));
    for u in &users {
        ok(env.claim(&call, &kp(u)));
        ok(env.claim_void_penalty(&call, &kp(u)));
    }
    env.warp(onair_calls::state::CLOSE_GRACE_SECS + 1);
    for u in &users {
        ok(env.close_position(&call, &kp(u)));
    }
    assert_err(env.close_call(&call), onair_calls::errors::CallsError::RemainderPending);
    ok(env.sweep_dispute_remainder(&call));
    ok(env.close_call(&call));
}
