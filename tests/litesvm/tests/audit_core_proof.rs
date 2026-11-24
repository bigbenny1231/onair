//! Audit verification tests for onair_core / onair_proof (PROOFCORE-*). Written to PASS once the bug is fixed.
//! Tests named `*_observed_*` assert the harmful behaviour that exists today (they pass now, document the issue).
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;

use calls_helpers::{self as ch, kp, ok, Env as CallsEnv, UNIT};
use ch::stack::h::{self, p, *};
use onair_proof::{accounts as pa, commit_kind, grade, instruction as pi, messages, outcome, panel_kind};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

fn new_call(env: &mut CallsEnv) -> (Keypair, Pubkey, Pubkey) {
    let creator = env.creator(false);
    let stream = env.create_stream(&creator, 1, None);
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    (creator, stream, call)
}

/// A call with bets on both sides, locked, past its watch window, with a Grade F PROVISIONAL verdict `out`.
fn call_with_f_verdict(env: &mut CallsEnv, out: u8) -> (Keypair, Pubkey) {
    let (creator, _stream, call) = new_call(env);
    let (a, b) = (env.user(5_000), env.user(5_000));
    ok(env.place(&a, &call, YES, 600 * UNIT));
    ok(env.place(&b, &call, NO, 300 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    let t = c.watch_ends_at.max(c.lock_at) + 1;
    env.set_time(t);
    let auth = kp(&creator);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, grade::FEED, 0, out, 0));
    (creator, call)
}

fn unstake_ix(w: &Pubkey, to: &Pubkey) -> Instruction {
    ix(
        PROOF_ID,
        pa::UnstakeResolver {
            wallet: *w,
            proof_config: p::proof_config(),
            resolver: p::resolver(w),
            registry: p::registry(),
            to: *to,
            stake_vault: p::stake_vault(),
            proof_auth: p::proof_auth(),
            token_program: TOKEN_ID,
        },
        pi::UnstakeResolver {},
    )
}

fn settle_seat_ix(panel: &Pubkey, w: &Pubkey) -> Instruction {
    ix(
        PROOF_ID,
        pa::SettleSeat {
            proof_config: p::proof_config(),
            panel: *panel,
            registry: p::registry(),
            resolver: p::resolver(w),
            profile: p::profile(w),
            core_config: p::config(),
            proof_caller: p::proof_caller(),
            core_program: CORE_ID,
        },
        pi::SettleSeat {},
    )
}

fn with_cu(limit: u32, i: Instruction) -> Vec<Instruction> {
    let mut d = vec![2u8];
    d.extend_from_slice(&limit.to_le_bytes());
    vec![Instruction { program_id: "ComputeBudget111111111111111111111111111111".parse().unwrap(), accounts: vec![], data: d }, i]
}

// ---------------------------------------------------------------- PROOFCORE-2

/// A Grade C answer committed AFTER the call locked and its watch window ended must be refused.
#[test]
fn proofcore2_commit_after_lock_cannot_become_grade_c() {
    let mut env = CallsEnv::new();
    let (creator, _stream, call) = new_call(&mut env);
    let (a, b) = (env.user(1_000), env.user(1_000));
    ok(env.place(&a, &call, YES, 100 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    // The outcome is now public knowledge: move past the watch window, THEN commit and reveal.
    env.set_time(c.watch_ends_at.max(c.lock_at) + 30);
    let auth = kp(&creator);
    let feed = env.stack.feed(&auth);
    let creator_pda = p::creator(&auth);
    let payer = funded(&mut env.svm);
    let (q, salt) = ([7u8; 32], [9u8; 32]);
    let hash = messages::question_commitment(&call, &q, outcome::YES, &salt);
    let commit = ix(
        PROOF_ID,
        pa::CommitQuestions {
            payer: payer.pubkey(),
            signer: feed.pubkey(),
            creator: creator_pda,
            commitment: p::commit(&creator_pda, &call, commit_kind::QUESTION),
            system_program: SYSTEM_ID,
        },
        pi::CommitQuestions { subject: call, kind: commit_kind::QUESTION, hash },
    );
    let committed = send(&mut env.svm, &[commit], &payer, &[&feed]).is_ok();
    let mut reveal = ix(
        PROOF_ID,
        pa::Reveal {
            payer: payer.pubkey(),
            signer: feed.pubkey(),
            proof_config: p::proof_config(),
            creator: creator_pda,
            commitment: p::commit(&creator_pda, &call, commit_kind::QUESTION),
            verdict: p::verdict(&creator_pda, &call),
            system_program: SYSTEM_ID,
        },
        pi::Reveal { subject: call, mode: 0, question_hash: q, answer: outcome::YES, salt },
    );
    reveal.accounts.extend(subject_metas(&env.svm, &call));
    let revealed = committed && send(&mut env.svm, &[reveal], &payer, &[&feed]).is_ok();
    assert!(!revealed, "PROOFCORE-2: a Grade C verdict was written from a commitment made after the call locked");
}

// ---------------------------------------------------------------- PROOFCORE-3

/// After the registry shrinks below MIN_PANEL (resolvers unstake while nothing is open) a PROVISIONAL verdict can
/// no longer be disputed. Correct behaviour: it must stay disputable (or unstake must be refused).
#[test]
fn proofcore3_verdict_stays_disputable_after_resolvers_unstake() {
    let mut env = CallsEnv::new();
    let resolvers: Vec<Keypair> = (0..6).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    let mut unstaked = 0;
    for r in &resolvers {
        let to = token_account(&mut env.svm, &p::pts_mint(), &r.pubkey(), 0);
        if send(&mut env.svm, &[unstake_ix(&r.pubkey(), &to)], r, &[]).is_ok() {
            unstaked += 1;
        }
    }
    eprintln!("PROOFCORE-3: {unstaked}/6 resolvers unstaked while a PROVISIONAL verdict was inside its dispute window");
    let (_d, _tok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    assert!(r.is_ok(), "PROOFCORE-3: dispute refused after resolvers left: {:?}", r.err().map(|e| e.err));
}

// ---------------------------------------------------------------- PROOFCORE-1

/// A fresh wallet with no eligibility pass can open a dispute. Fix: require a pass (or similar cost).
#[test]
fn proofcore1_dispute_requires_an_eligibility_pass() {
    let mut env = CallsEnv::new();
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    let (_d, _tok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    assert!(r.is_err(), "PROOFCORE-1: a wallet with no pass opened a dispute for the minimum bond");
}

/// Observed harm: one 5-PTS spam dispute on a correct verdict locks the call, and unvoted seats cost every
/// seated resolver stake and rep.
#[test]
fn proofcore1_observed_spam_dispute_locks_call_and_penalises_resolvers() {
    let mut env = CallsEnv::new();
    let rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    let stake0: Vec<u64> = rs.iter().map(|r| fetch::<onair_proof::Resolver>(&env.svm, &p::resolver(&r.pubkey())).stake).collect();
    let rep0: Vec<u32> = rs.iter().map(|r| fetch::<onair_core::Profile>(&env.svm, &p::profile(&r.pubkey())).rep).collect();
    let (_d, dtok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    let bond_paid = 100 * UNIT - token_balance(&env.svm, &dtok);
    eprintln!("PROOFCORE-1: disputer bond = {} PTS", bond_paid / UNIT);
    assert!(env.settle(&call).is_err(), "call cannot settle while DISPUTED");
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    warp(&mut env.svm, 61); // nobody voted inside the 60 s window
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtok));
    let v = env.stack.verdict_on(&env.svm, &call);
    let panel_key = p::panel(&v, panel_kind::DISPUTE);
    let panel: onair_proof::Panel = fetch(&env.svm, &panel_key);
    let payer = funded(&mut env.svm);
    for w in &panel.members {
        h::ok(send(&mut env.svm, &[settle_seat_ix(&panel_key, w)], &payer, &[]));
    }
    let mut lost = 0;
    for (i, r) in rs.iter().enumerate() {
        let s = fetch::<onair_proof::Resolver>(&env.svm, &p::resolver(&r.pubkey())).stake;
        let rp = fetch::<onair_core::Profile>(&env.svm, &p::profile(&r.pubkey())).rep;
        if s < stake0[i] && rp < rep0[i] {
            lost += 1;
        }
    }
    eprintln!("PROOFCORE-1: {lost}/5 resolvers lost stake and rep; seats {}", panel.members.len());
    assert!(lost >= 3, "resolvers were penalised by a free-to-spam dispute");
}

// ---------------------------------------------------------------- PROOFCORE-8

#[test]
fn proofcore8_open_dispute_and_draw_panel_cu_at_full_registry() {
    let mut env = CallsEnv::new();
    let rs: Vec<Keypair> = (0..64).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let reg: onair_proof::ResolverRegistry = fetch(&env.svm, &p::registry());
    assert_eq!(reg.entries.len(), 64);
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    // open_dispute with the default 200k budget first, then with 1.4M.
    let d = funded(&mut env.svm);
    let from = token_account(&mut env.svm, &p::pts_mint(), &d.pubkey(), 100 * UNIT);
    let v = p::verdict_of(&auth, &call);
    let mk = || {
        ix(
            PROOF_ID,
            pa::OpenDispute {
                disputer: d.pubkey(),
                proof_config: p::proof_config(),
                verdict: v,
                excluded: p::excluded(&d.pubkey()),
                dispute: p::dispute(&v),
                core_config: p::config(),
                creator: p::creator(&auth),
                proof_caller: p::proof_caller(),
                from,
                escrow: p::escrow(0),
                core_program: CORE_ID,
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
                subject: call,
                registry: p::registry(),
                snapshot: p::snapshot(&v),
            },
            pi::OpenDispute { claimed_outcome: NO },
        )
    };
    let default_budget = send(&mut env.svm, &[mk()], &d, &[]);
    eprintln!("PROOFCORE-8: open_dispute @64 resolvers, default budget: {:?}", default_budget.as_ref().map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} (cu {})", e.err, e.meta.compute_units_consumed)));
    let cu_open = match default_budget {
        Ok(m) => m.compute_units_consumed,
        Err(_) => {
            let m = ok_meta(send(&mut env.svm, &with_cu(1_400_000, mk()), &d, &[]));
            m.compute_units_consumed
        }
    };
    eprintln!("PROOFCORE-8: open_dispute CU = {cu_open}");
    // draw_panel
    ready_panel_slot(&mut env.svm, &v);
    let payer = funded(&mut env.svm);
    let dp = ix(
        PROOF_ID,
        pa::DrawPanel {
            payer: payer.pubkey(),
            proof_config: p::proof_config(),
            verdict: v,
            creator: p::creator(&auth),
            registry: p::registry(),
            dispute: Some(p::dispute(&v)),
            panel: p::panel(&v, panel_kind::DISPUTE),
            system_program: SYSTEM_ID,
            slot_hashes: p::SLOT_HASHES,
            snapshot: p::snapshot(&v),
            snapshot_payer: snapshot_payer(&env.svm, &v),
        },
        pi::DrawPanel { kind: panel_kind::DISPUTE },
    );
    let m = ok_meta(send(&mut env.svm, &with_cu(1_400_000, dp), &payer, &[]));
    eprintln!("PROOFCORE-8: draw_panel CU = {}", m.compute_units_consumed);
    assert!(cu_open < 1_400_000 && m.compute_units_consumed < 1_400_000);
    let _ = rs;
}

fn ok_meta(r: h::TxResult) -> litesvm::types::TransactionMetadata {
    match r {
        Ok(m) => m,
        Err(e) => panic!("tx failed: {:?} cu={} logs={:?}", e.err, e.meta.compute_units_consumed, e.meta.logs.iter().rev().take(6).collect::<Vec<_>>()),
    }
}

// ---------------------------------------------------------------- PROOFCORE-7

/// With dispute_window (3600) > bond_cooldown (900) the creator can pull the whole bond while the verdict is still
/// disputable. Correct behaviour: the withdrawal (or the param change) is refused.
#[test]
fn proofcore7_bond_cannot_leave_while_verdict_is_still_disputable() {
    let mut env = CallsEnv::new();
    let admin = env.admin.insecure_clone();
    let cfg: onair_proof::ProofConfig = fetch(&env.svm, &p::proof_config());
    let upd = ix(
        PROOF_ID,
        pa::UpdateParams { admin: admin.pubkey(), proof_config: p::proof_config() },
        pi::UpdateParams { verdict_key: cfg.verdict_key, dispute_unit: cfg.dispute_unit, vote_window: cfg.vote_window, dispute_window: 3600, min_confidence_bps: cfg.min_confidence_bps },
    );
    let param_update_ok = send(&mut env.svm, &[upd], &admin, &[]).is_ok();
    eprintln!("PROOFCORE-7: dispute_window=3600 accepted with cooldown 900: {param_update_ok}");
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    ok(env.settle(&call)); // settles on the PROVISIONAL verdict, releases exposure
    let v: onair_proof::Verdict = fetch(&env.svm, &p::verdict_of(&auth, &call));
    warp(&mut env.svm, 905); // cooldown (900) elapsed, dispute window (3600) still open
    let v_now = now(&env.svm);
    assert!(v_now < v.dispute_ends_at && v.status == onair_proof::status::PROVISIONAL, "verdict still disputable");
    let cr: onair_core::Creator = fetch(&env.svm, &p::creator(&auth));
    let to = token_account(&mut env.svm, &mode_mint(0), &auth, 0);
    let w = ix(
        CORE_ID,
        onair_core::accounts::WithdrawBond {
            authority: auth,
            config: p::config(),
            creator: p::creator(&auth),
            to,
            bond_vault: p::bond_vault(0),
            vault_auth: p::vault_auth(),
            token_program: TOKEN_ID,
        },
        onair_core::instruction::WithdrawBond { mode: 0, amount: cr.bond[0] },
    );
    let r = send(&mut env.svm, &[w], &creator, &[]);
    assert!(r.is_err() || !param_update_ok, "PROOFCORE-7: creator withdrew the entire bond with a disputable verdict outstanding");
}
