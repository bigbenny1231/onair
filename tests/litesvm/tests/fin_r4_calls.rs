//! Fourth final round, onair_calls: NF-A (a LAPSED dispute never voids a house call without a slash: it settles on the original
//! chain-checked outcome) and NF-D (the seed bonus also applies on house calls without a Sentinel seed).
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use calls_helpers::stack::h;
use calls_helpers::*;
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
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    (house, stream, call, users)
}

fn bond(env: &Env, stream: &solana_pubkey::Pubkey) -> u64 {
    env.creator_acct(stream).bond[0]
}




/// NF-A: the crony attack. The operator's crony group bets NO; the drand outcome is YES, so the operator writes the valid
/// reveal and a crony disputes it with its own bond and lets the dispute lapse (nobody draws a panel). Before: FINAL VOID ->
/// everyone refunded, no slash, no void-rate record = a free option. Now: the call settles YES and the NO side loses.
#[test]
fn nf_a_crony_dispute_lapse_cannot_void_a_losing_house_call() {
    let mut env = Env::new();
    let (house, stream, call, users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round);
    ok(env.record_pot(&call));
    let auth = kp(&house);
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    // while the dispute is open the call cannot settle
    assert!(env.settle(&call).is_err());
    let opened = env.get::<onair_proof::Dispute>(&h::p::dispute(&env.vpda(&call))).opened_at;
    env.set_time(opened + onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let bits0 = env.stream(&stream).void_bits;
    let w0: Vec<u64> = users.iter().map(|u| env.balance(&kp(u))).collect();
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.outcome), (phase::SETTLED, outcome::YES), "the lapse settles on the original outcome");
    assert_eq!(env.stream(&stream).void_bits, bits0 << 1, "a clean resolution (it was never a void)");
    for u in &users {
        ok(env.claim(&call, &kp(u)));
    }
    let w1: Vec<u64> = users.iter().map(|u| env.balance(&kp(u))).collect();
    assert!(w1[0] > w0[0], "the YES side is paid");
    assert_eq!(w1[1], w0[1], "the NO side (the crony group) lost its stake: no refund");
    env.check_conservation();
}

/// NF-A: a lapse over a verdict that fails the house checks (wrong drand round) is still a withheld reveal: slashed.
#[test]
fn nf_a_lapse_over_a_bad_house_verdict_is_still_a_no_reveal_slash() {
    let mut env = Env::new();
    let (house, stream, call, _users) = house_call(&mut env, 0, &[(YES, 30), (NO, 10)]);
    let cc = env.call(&call);
    env.set_verdict(&call, outcome::YES, status::PROVISIONAL, cc.drand_round + 1);
    ok(env.record_pot(&call));
    let auth = kp(&house);
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let opened = env.get::<onair_proof::Dispute>(&h::p::dispute(&env.vpda(&call))).opened_at;
    env.set_time((opened + onair_proof::params::LAPSE_SECS).max(cc.reveal_deadline + 1));
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let before = bond(&env, &stream);
    let bits0 = env.stream(&stream).void_bits;
    ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!((c.phase, c.void_reason), (phase::VOIDED, void_reason::NO_REVEAL));
    assert_eq!(before - bond(&env, &stream), 80 * UNIT, "100% of the stake plus the virtual seed bonus");
    assert_eq!(env.stream(&stream).void_bits, (bits0 << 1) | 1, "booked in the void-rate record");
}

/// NF-D: without a Sentinel seed the no-reveal slash still takes the bonus on top (min(players' stake) as a virtual seed); the
/// players are paid their share first (void_penalty = their stake) and the bonus stays in the onair_core dispute pool.
#[test]
fn nf_d_unseeded_house_call_still_pays_a_bonus_into_the_dispute_pool() {
    let mut env = Env::new();
    let (_h, stream, call, users) = house_call(&mut env, 0, &[(YES, 100), (YES, 100)]);
    let cc = env.call(&call);
    env.set_time(cc.reveal_deadline + 1);
    let pool = h::p::dispute_pool(0);
    let pool0 = env.token_amount(&pool);
    let b0 = bond(&env, &stream);
    let meta = ok(env.settle(&call));
    let ev = &events::<onair_calls::events::HouseVoidPenalized>(&meta.logs)[0];
    assert_eq!((ev.slashed, ev.seed_bonus), (200 * UNIT, 200 * UNIT));
    assert_eq!(b0 - bond(&env, &stream), 400 * UNIT);
    assert_eq!(env.token_amount(&pool) - pool0, 400 * UNIT, "everything slashed sits in the dispute pool; only the players' part is claimable");
    assert_eq!(env.call(&call).void_penalty, 200 * UNIT);
    // the group holding the whole pool gets back its stake and the penalty = 2 x stake, and the operator is out 400: net -200
    let w0: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
    for u in &users {
        ok(env.claim(&call, &kp(u)));
        ok(env.claim_void_penalty(&call, &kp(u)));
    }
    let w1: i128 = users.iter().map(|u| env.balance(&kp(u)) as i128).sum();
    assert_eq!(w1 - w0, (200 * UNIT + 200 * UNIT) as i128);
    env.check_conservation();
}

