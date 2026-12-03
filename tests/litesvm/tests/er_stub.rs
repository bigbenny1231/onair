//! P1-13: the `er` build of onair_calls under a stub delegation program (tests/litesvm/stub_dlp, loaded at the MagicBlock
//! delegation and magic program ids). What it proves without a validator: delegation pins the validator the upgrade authority
//! set (and is refused with none), a delegated Call records when it went, `undelegate_stale_call` is refused until the call
//! has sat on the ER for ER_MAX_SECS and then asks the magic program to commit and undelegate it, and an owner's session key
//! may delegate the owner's Position. What it cannot prove (real commit, real undelegation callback, validator liveness) is
//! covered by scripts/chain/er-smoke.sh against a live validator. Run with:
//!   cargo test -p onair-litesvm-tests --features er --test er_stub
//! after scripts/chain/build-er.sh (onair_calls built with --features er into target/deploy-er) and the stub_dlp build.
#![cfg(feature = "er")]
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/p1_helpers.rs"]
mod p1h;

use anchor_lang::prelude::Pubkey;
use anchor_lang::AccountDeserialize;
use calls_helpers::stack::{self, h};
use calls_helpers::*;
use onair_calls::errors::CallsError as E;

const DLP: Pubkey = anchor_lang::pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const MAGIC: Pubkey = anchor_lang::pubkey!("Magic11111111111111111111111111111111111111");
const MAGIC_CONTEXT: Pubkey = anchor_lang::pubkey!("MagicContext1111111111111111111111111111111");

/// The ER build of onair_calls plus the stub delegation/magic program, over a normally initialised environment.
fn er_env() -> Env {
    let mut env = Env::new();
    let admin = kp(&env.admin);
    // replace the compiled program (LiteSVM caches it by id), then restore the upgradeable layout the admin checks need
    stack::load(&mut env.svm, onair_calls::ID, "../deploy-er/onair_calls");
    stack::deploy_upgradeable(&mut env.svm, onair_calls::ID, "../deploy-er/onair_calls", Some(admin));
    stack::load(&mut env.svm, DLP, "stub_dlp");
    stack::load(&mut env.svm, MAGIC, "stub_dlp");
    env
}

fn pin_validator(env: &mut Env, v: Pubkey) {
    ok(env.set_extra_config(5_000_000_000, v));
}

fn delegate_ix(signer: &Pubkey, stream: &Pubkey, pda: &Pubkey, kind: u8, session: Option<Pubkey>) -> solana_instruction::Instruction {
    let buffer = Pubkey::find_program_address(&[b"buffer", pda.as_ref()], &onair_calls::ID).0;
    let record = Pubkey::find_program_address(&[b"delegation", pda.as_ref()], &DLP).0;
    let meta = Pubkey::find_program_address(&[b"delegation-metadata", pda.as_ref()], &DLP).0;
    calls_ix(
        onair_calls::accounts::DelegateState {
            signer: *signer,
            config: config_pda(),
            stream: *stream,
            pda: *pda,
            session,
            buffer_pda: buffer,
            delegation_record_pda: record,
            delegation_metadata_pda: meta,
            owner_program: onair_calls::ID,
            delegation_program: DLP,
            system_program: anchor_lang::system_program::ID,
        },
        onair_calls::instruction::DelegateState { account_kind: kind },
    )
}

fn validator_in(logs: &[String]) -> String {
    logs.iter().find_map(|l| l.split("dlp-delegate validator=").nth(1)).map(|r| r.split_whitespace().next().unwrap().to_string()).expect("the stub saw a delegate")
}

#[test]
fn p1_13_delegation_pins_the_validator_and_stamps_the_call() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    // nothing pinned: no delegation
    let r = env.send(&[delegate_ix(&kp(&c), &stream, &call, 1, None)], &c, &[]);
    assert_err(r, E::BadValidator);
    // the upgrade authority pins a validator; the SDK hands exactly that one to the delegation program
    let v = Pubkey::new_unique();
    pin_validator(&mut env, v);
    let t = env.now();
    let meta = ok(env.send(&[delegate_ix(&kp(&c), &stream, &call, 1, None)], &c, &[]));
    assert_eq!(validator_in(&meta.logs), v.to_string(), "the pinned validator, not the SDK default");
    assert_eq!(env.svm.get_account(&call).unwrap().owner, DLP, "the call now belongs to the delegation program");
    // the copy the delegation program received carries the delegation time (written before the CPI)
    let hex = meta.logs.iter().find_map(|l| l.split("dlp-buffer ").nth(1)).expect("the stub logged the buffer").trim().to_string();
    let bytes: Vec<u8> = (0..hex.len() / 2).map(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap()).collect();
    let got = onair_calls::state::Call::try_deserialize(&mut bytes.as_slice()).unwrap();
    assert_eq!(got.delegated_at, t);
    assert_eq!(got.stream, stream);
}

#[test]
fn p1_13_only_the_runner_delegates_a_call() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    pin_validator(&mut env, Pubkey::new_unique());
    let other = env.user(0);
    assert!(env.send(&[delegate_ix(&kp(&other), &stream, &call, 1, None)], &other, &[]).is_err());
}

#[test]
fn p1_13_stale_call_undelegates_only_after_the_er_deadline() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    // as it would be inside the ER: a Call stamped with the time it was delegated
    let mut cs: onair_calls::state::Call = env.get(&call);
    cs.delegated_at = env.now();
    env.put(&call, &onair_calls::ID, &cs);
    env.svm.set_account(MAGIC_CONTEXT, solana_account::Account { lamports: 1_000_000, data: vec![0; 8], owner: MAGIC, executable: false, rent_epoch: 0 }).unwrap();
    let anyone = h::funded(&mut env.svm);
    let ix = |call: &Pubkey| {
        calls_ix(
            onair_calls::accounts::UndelegateStaleCall { signer: kp(&anyone), call: *call, magic_context: MAGIC_CONTEXT, magic_program: MAGIC },
            onair_calls::instruction::UndelegateStaleCall {},
        )
    };
    assert_err(env.send(&[ix(&call)], &anyone, &[]), E::NotStale);
    env.warp(onair_calls::state::ER_MAX_SECS);
    assert_err(env.send(&[ix(&call)], &anyone, &[]), E::NotStale);
    env.warp(2);
    let meta = ok(env.send(&[ix(&call)], &anyone, &[]));
    assert!(meta.logs.iter().any(|l| l.contains("magic-ix")), "the magic program was asked to commit and undelegate");
    // a call that was never delegated has nothing to pull back
    let args = env.args(&stream);
    let fresh = env.open(&c, &stream, args);
    assert_err(env.send(&[ix(&fresh)], &anyone, &[]), E::NotStale);
}

/// An owner's live session key may delegate the owner's Position (the optional `session` account); without it, or with the
/// key of somebody else's session, the delegation is refused.
#[test]
fn p1_13_session_key_delegates_the_owners_position() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    pin_validator(&mut env, Pubkey::new_unique());
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    let owner = env.user(1000);
    ok(env.place(&owner, &call, p1h::YES, 10 * UNIT));
    let sess = solana_keypair::Keypair::new();
    let t = env.now();
    ok(env.create_session(&owner, &kp(&sess), t + 3600, 500 * UNIT, 100_000_000));
    let pos = position_pda(&call, &kp(&owner));
    assert_err(env.send(&[delegate_ix(&kp(&sess), &stream, &pos, 4, None)], &sess, &[]), E::Unauthorized);
    let s = session_pda(&kp(&owner), &kp(&sess));
    ok(env.send(&[delegate_ix(&kp(&sess), &stream, &pos, 4, Some(s))], &sess, &[]));
    assert_eq!(env.svm.get_account(&pos).unwrap().owner, DLP);
}

/// RT-A-6: inside the ER only the stream's runner commits (or undelegates) the stream; a stranger naming it as a remaining
/// account is refused, and the runner's own commit reaches the magic program.
#[test]
fn p1_13_only_the_runner_commits_the_stream() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    env.svm.set_account(MAGIC_CONTEXT, solana_account::Account { lamports: 1_000_000, data: vec![0; 8], owner: MAGIC, executable: false, rent_epoch: 0 }).unwrap();
    let commit = |who: &solana_keypair::Keypair| {
        let mut i = calls_ix(
            onair_calls::accounts::CommitState { signer: kp(who), config: config_pda(), stream, magic_program: MAGIC, magic_context: MAGIC_CONTEXT },
            onair_calls::instruction::CommitState {},
        );
        i.accounts.push(solana_instruction::AccountMeta::new(stream, false));
        i
    };
    let stranger = h::funded(&mut env.svm);
    assert_err(env.send(&[commit(&stranger)], &stranger, &[]), E::Unauthorized);
    let meta = ok(env.send(&[commit(&c)], &c, &[]));
    assert!(meta.logs.iter().any(|l| l.contains("magic-ix")));
}

/// RT-A-5: a call delegated to the ER keeps its delegation-time pools (0) on the base layer, and its verdict must still be
/// disputable: open_dispute accepts it at the minimum bond.
#[test]
fn p1_13_a_delegated_call_stays_disputable_at_the_minimum_bond() {
    let mut env = er_env();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    // as the base layer sees it after delegation: the Call account belongs to the delegation program, pools as delegated (0)
    let mut cs: onair_calls::state::Call = env.get(&call);
    cs.yes_pool = 0;
    cs.no_pool = 0;
    env.put(&call, &DLP, &cs);
    for _ in 0..5 {
        let r = env.stack.resolver(&mut env.svm);
        env.resolvers.push(r);
    }
    h::ok(env.stack.settle_feed(&mut env.svm, &kp(&c), &call, onair_proof::grade::FEED, 0, 1, 0));
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &kp(&c), 0, 2, 100 * UNIT);
    h::ok(r);
    let paid = 100 * UNIT - h::token_balance(&env.svm, &dtoken);
    assert_eq!(paid, 5 * UNIT, "the minimum dispute bond");
}
