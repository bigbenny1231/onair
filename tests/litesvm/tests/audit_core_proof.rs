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

/// RT-A-4: every resolver announces its exit and the delay passes (before the verdict under test exists).
fn announce_all(env: &mut CallsEnv, rs: &[Keypair]) {
    for r in rs {
        h::ok(send(&mut env.svm, &[request_unstake_ix(&r.pubkey())], r, &[]));
    }
    warp(&mut env.svm, onair_proof::params::EXIT_DELAY_SECS + 1);
}

fn unstake_ix(w: &Pubkey, to: &Pubkey) -> Instruction {
    with_floors(ix(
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
    ))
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
            floor_shard: p::floor_of(&call),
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
    announce_all(&mut env, &resolvers);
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

/// One wallet cannot hold two disputes open at once (a free-to-spam wallet used to lock many calls). The lock is
/// released when the dispute is ruled or lapses, after which the wallet can dispute again. (The docs never make a
/// pass a condition of disputing, so none is required: see the fix notes.)
#[test]
fn proofcore1_one_open_dispute_per_wallet() {
    let mut env = CallsEnv::new();
    let _rs: Vec<Keypair> = (0..6).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let (_c2, call2) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    let (d, dtok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    // Same wallet, second call: refused.
    let v2 = p::verdict_of(&kp(&_c2), &call2);
    let second = ix(
        PROOF_ID,
        pa::OpenDispute {
            disputer: d.pubkey(),
            proof_config: p::proof_config(),
            verdict: v2,
            excluded: p::excluded(&d.pubkey()),
            dispute: p::dispute(&v2),
            core_config: p::config(),
            creator: p::creator(&kp(&_c2)),
            proof_caller: p::proof_caller(),
            from: dtok,
            escrow: p::escrow(0),
            core_program: CORE_ID,
            token_program: TOKEN_ID,
            system_program: SYSTEM_ID,
            subject: call2,
            registry: p::registry(),
            snapshot: p::snapshot(&v2),
            disputer_lock: p::disputer_lock(&d.pubkey()),
            disputer_profile: None,
        },
        pi::OpenDispute { claimed_outcome: NO },
    );
    let busy = send(&mut env.svm, &[second.clone()], &d, &[]);
    h::expect_code(busy, onair_proof::ProofError::DisputerBusy.into());
    // Once the first dispute is ruled the lock is free again.
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    warp(&mut env.svm, 61 + onair_proof::params::NOTICE_SECS);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtok));
    assert!(!fetch::<onair_proof::DisputerLock>(&env.svm, &p::disputer_lock(&d.pubkey())).open);
    h::ok(send(&mut env.svm, &[second], &d, &[]));
}

/// PROOFCORE-1 (fixed, P1-10): a spam dispute used to cost every seated resolver stake and rep when the permissionless draw
/// was timed so nobody saw their seat inside the 60 s window. Now the panel closes `NOTICE_SECS + vote_window` after the
/// draw: nobody is penalised inside the notice, resolvers who vote then are never penalised, and only a miss after the whole
/// window still costs stake and rep.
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
    // 61 s after the draw nobody has voted, but the notice window is still running: the dispute cannot be ruled, so no
    // seat can be judged to have missed its vote.
    warp(&mut env.svm, 61);
    h::expect_code(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtok), onair_proof::ProofError::PanelStillOpen.into());
    let v = env.stack.verdict_on(&env.svm, &call);
    let panel_key = p::panel(&v, panel_kind::DISPUTE);
    let panel: onair_proof::Panel = fetch(&env.svm, &panel_key);
    // two seats vote inside the notice (with the verdict: YES)
    let voters: Vec<Pubkey> = panel.members.iter().take(2).cloned().collect();
    for w in &voters {
        let k = rs.iter().find(|k| k.pubkey() == *w).unwrap();
        h::ok(send(&mut env.svm, &[ix(PROOF_ID, pa::Vote { voter: *w, panel: panel_key }, pi::Vote { choice: YES })], k, &[]));
    }
    // the rest of the window passes with the other seats silent
    warp(&mut env.svm, 60 + onair_proof::params::NOTICE_SECS);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtok));
    let payer = funded(&mut env.svm);
    for w in &panel.members {
        h::ok(send(&mut env.svm, &[settle_seat_ix(&panel_key, w)], &payer, &[]));
    }
    let mut lost = 0;
    for (i, r) in rs.iter().enumerate() {
        let s = fetch::<onair_proof::Resolver>(&env.svm, &p::resolver(&r.pubkey())).stake;
        let rp = fetch::<onair_core::Profile>(&env.svm, &p::profile(&r.pubkey())).rep;
        let seated = panel.members.contains(&r.pubkey());
        let voted = voters.contains(&r.pubkey());
        if voted {
            assert!(s == stake0[i], "a resolver who voted inside the notice lost no stake");
            assert!(rp >= rep0[i], "and no reputation");
        } else if seated {
            assert!(s < stake0[i] && rp < rep0[i], "a seat that missed the whole window is still penalised");
            lost += 1;
        }
    }
    eprintln!("PROOFCORE-1: {lost} silent seats penalised after the full window; seats {}", panel.members.len());
    assert!(lost >= 1);
}

// ---------------------------------------------------------------- PROOFCORE-8

const PCN: usize = 64;
#[test]
fn proofcore8_open_dispute_and_draw_panel_cu_at_full_registry() {
    let mut env = CallsEnv::new();
    let rs: Vec<Keypair> = (0..PCN).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let reg: onair_proof::ResolverRegistry = fetch(&env.svm, &p::registry());
    assert_eq!(reg.entries.len(), PCN);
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
                disputer_lock: p::disputer_lock(&d.pubkey()),
                disputer_profile: None,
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
    // P1-17 / PROOFCORE-8, deterministic. What varies between runs is the key material: Anchor derives each of these PDAs with
    // find_program_address, which costs 1,500 CU per bump tried (255 downwards until the address is off the curve), so random keys
    // moved the total by up to ~20k CU (141k..159k seen) and a flat 150k bound flaked. The bound is therefore on the CU with every
    // search at its first attempt, plus a worst case with every search 20 attempts deep (probability 2^-20 each), against the 400k
    // limit the client sets.
    const BUMP_ATTEMPT_CU: u64 = 1_500;
    let attempts = |seeds: &[&[u8]], program: &Pubkey| 255 - Pubkey::find_program_address(seeds, program).1 as u64 + 1;
    let searched = [
        attempts(&[b"excluded", d.pubkey().as_ref()], &CORE_ID),
        attempts(&[b"dispute", v.as_ref()], &PROOF_ID),
        attempts(&[b"snapshot", v.as_ref()], &PROOF_ID),
        attempts(&[b"disputer", d.pubkey().as_ref()], &PROOF_ID),
    ];
    let extra: u64 = searched.iter().map(|a| a - 1).sum();
    let base = cu_open - BUMP_ATTEMPT_CU * extra;
    eprintln!("PROOFCORE-8: open_dispute CU {cu_open}, bump attempts {searched:?}, normalized {base}");
    assert!(base < 142_000, "P1-17: open_dispute (single-pass snapshot fill) with every PDA search at one attempt stays under 142k CU, was {base}");
    let worst = base + BUMP_ATTEMPT_CU * 20 * searched.len() as u64;
    assert!(worst < 300_000, "P1-17: open_dispute with every PDA search 20 attempts deep ({worst} CU) keeps 25% under the client's 400k limit");
    assert!(cu_open <= worst);
    assert!(m.compute_units_consumed < 1_400_000);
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
        pa::UpdateParams { admin: admin.pubkey(), proof_config: p::proof_config(), core_config: p::config() },
        pi::UpdateParams { verdict_key: cfg.verdict_key, dispute_unit: cfg.dispute_unit, vote_window: cfg.vote_window, dispute_window: 3600, min_confidence_bps: cfg.min_confidence_bps },
    );
    let param_update_ok = send(&mut env.svm, &[upd], &admin, &[]).is_ok();
    assert!(!param_update_ok, "PROOFCORE-7: a 3600 s dispute window was accepted with a 900 s bond cooldown");
    let _rs: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    ok(env.settle(&call)); // settles on the PROVISIONAL verdict; its exposure stays until the verdict is final (RT-A-2)
    let v: onair_proof::Verdict = fetch(&env.svm, &p::verdict_of(&auth, &call));
    assert!(env.release_exposure(&call).is_err(), "exposure is held while the verdict is disputable");
    warp(&mut env.svm, 905); // cooldown (900) elapsed, dispute window (3600) still open
    let v_now = now(&env.svm);
    // The only configurations reachable now have cooldown >= dispute window, so the window is over by then.
    assert!(v_now >= v.dispute_ends_at, "the bond cooldown outlasts the dispute window");
    ok(env.release_exposure(&call)); // permissionless once the dispute window is over
    warp(&mut env.svm, 905); // the release restarts the bond cooldown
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
    h::ok(send(&mut env.svm, &[w], &creator, &[]));
}

// ---------------------------------------------------------------- fix tests (fix-core-proof)

fn commit_ix(payer: &Pubkey, feed: &Pubkey, creator_pda: &Pubkey, call: &Pubkey, hash: [u8; 32]) -> Instruction {
    ix(
        PROOF_ID,
        pa::CommitQuestions {
            payer: *payer,
            signer: *feed,
            creator: *creator_pda,
            commitment: p::commit(creator_pda, call, commit_kind::QUESTION),
            system_program: SYSTEM_ID,
        },
        pi::CommitQuestions { subject: call.clone(), kind: commit_kind::QUESTION, hash },
    )
}

fn reveal_ix(svm: &litesvm::LiteSVM, payer: &Pubkey, feed: &Pubkey, creator_pda: &Pubkey, call: &Pubkey, q: [u8; 32], salt: [u8; 32]) -> Instruction {
    let mut r = ix(
        PROOF_ID,
        pa::Reveal {
            payer: *payer,
            signer: *feed,
            proof_config: p::proof_config(),
            floor_shard: p::floor_of(call),
            creator: *creator_pda,
            commitment: p::commit(creator_pda, call, commit_kind::QUESTION),
            verdict: p::verdict(creator_pda, call),
            system_program: SYSTEM_ID,
        },
        pi::Reveal { subject: *call, mode: 0, question_hash: q, answer: outcome::YES, salt },
    );
    r.accounts.extend(subject_metas(svm, call));
    r
}

/// PROOFCORE-2 control: an answer committed BEFORE the call locked still becomes a Grade C verdict, and the
/// Commitment keeps its committed_at (readable by panels and the UI).
#[test]
fn proofcore2_commit_before_lock_still_reveals() {
    let mut env = CallsEnv::new();
    let (creator, _stream, call) = new_call(&mut env);
    let auth = kp(&creator);
    let feed = env.stack.feed(&auth);
    let creator_pda = p::creator(&auth);
    let payer = funded(&mut env.svm);
    let (q, salt) = ([7u8; 32], [9u8; 32]);
    let hash = messages::question_commitment(&call, &q, outcome::YES, &salt);
    let t_commit = h::now(&env.svm);
    h::ok(send(&mut env.svm, &[commit_ix(&payer.pubkey(), &feed.pubkey(), &creator_pda, &call, hash)], &payer, &[&feed]));
    let (a, b) = (env.user(1_000), env.user(1_000));
    ok(env.place(&a, &call, YES, 100 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    env.set_time(c.watch_ends_at.max(c.lock_at) + 30);
    let rv = reveal_ix(&env.svm, &payer.pubkey(), &feed.pubkey(), &creator_pda, &call, q, salt);
    h::ok(send(&mut env.svm, &[rv], &payer, &[&feed]));
    let v: onair_proof::Verdict = fetch(&env.svm, &p::verdict(&creator_pda, &call));
    assert_eq!(v.grade, grade::COMMIT);
    let cm: onair_proof::Commitment = fetch(&env.svm, &p::commit(&creator_pda, &call, commit_kind::QUESTION));
    assert_eq!(cm.committed_at, t_commit);
    assert!(cm.committed_at < c.lock_at);
}

/// PROOFCORE-2: committing at exactly lock_at is too late (strict), with the dedicated error.
#[test]
fn proofcore2_commit_at_lock_time_is_refused_with_commit_too_late() {
    let mut env = CallsEnv::new();
    let (creator, _stream, call) = new_call(&mut env);
    let (a, b) = (env.user(1_000), env.user(1_000));
    ok(env.place(&a, &call, YES, 100 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    env.warp(12);
    ok(env.lock(&call));
    let c = env.call(&call);
    let auth = kp(&creator);
    let feed = env.stack.feed(&auth);
    let creator_pda = p::creator(&auth);
    let payer = funded(&mut env.svm);
    env.set_time(c.lock_at); // commit exactly at the lock instant
    let (q, salt) = ([1u8; 32], [2u8; 32]);
    let hash = messages::question_commitment(&call, &q, outcome::YES, &salt);
    h::ok(send(&mut env.svm, &[commit_ix(&payer.pubkey(), &feed.pubkey(), &creator_pda, &call, hash)], &payer, &[&feed]));
    env.set_time(c.watch_ends_at.max(c.lock_at) + 30);
    let rv = reveal_ix(&env.svm, &payer.pubkey(), &feed.pubkey(), &creator_pda, &call, q, salt);
    h::expect_code(send(&mut env.svm, &[rv], &payer, &[&feed]), onair_proof::ProofError::CommitTooLate.into());
}

/// PROOFCORE-3: with fewer than REAL_MIN_RESOLVERS other drawable resolvers nobody unstakes while a verdict is
/// disputable; once its window has passed (and nothing else is) they can, and extra resolvers beyond the
/// floor can always leave.
#[test]
fn proofcore3_unstake_floor_holds_only_while_a_verdict_is_disputable() {
    let mut env = CallsEnv::new();
    let resolvers: Vec<Keypair> = (0..7).map(|_| env.stack.resolver(&mut env.svm)).collect();
    announce_all(&mut env, &resolvers);
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    // 7 staked: one may leave (6 others remain), the next may not (5 would remain).
    let to0 = token_account(&mut env.svm, &p::pts_mint(), &resolvers[0].pubkey(), 0);
    h::ok(send(&mut env.svm, &[unstake_ix(&resolvers[0].pubkey(), &to0)], &resolvers[0], &[]));
    let to1 = token_account(&mut env.svm, &p::pts_mint(), &resolvers[1].pubkey(), 0);
    h::expect_code(
        send(&mut env.svm, &[unstake_ix(&resolvers[1].pubkey(), &to1)], &resolvers[1], &[]),
        onair_proof::ProofError::ResolversNeeded.into(),
    );
    // The verdict is still disputable by the six that remain.
    let (_d, _tok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    assert!(r.is_ok(), "dispute refused: {:?}", r.err().map(|e| e.err));
    // Later: window over (the dispute is open, so wait for the seats instead of the window) -> free exit once
    // nothing is disputable and no seat is open. Use a fresh env for the idle case.
    let mut env2 = CallsEnv::new();
    let rs2: Vec<Keypair> = (0..6).map(|_| env2.stack.resolver(&mut env2.svm)).collect();
    announce_all(&mut env2, &rs2);
    let (_c2, _call2) = call_with_f_verdict(&mut env2, YES);
    warp(&mut env2.svm, 601);
    for r in &rs2 {
        let to = token_account(&mut env2.svm, &p::pts_mint(), &r.pubkey(), 0);
        h::ok(send(&mut env2.svm, &[unstake_ix(&r.pubkey(), &to)], r, &[]));
    }
}

/// PROOFCORE-7: both setters refuse a bond cooldown shorter than the dispute window.
#[test]
fn proofcore7_cooldown_must_cover_the_dispute_window_on_both_setters() {
    let mut env = CallsEnv::new();
    let admin = env.admin.insecure_clone();
    let cfg: onair_proof::ProofConfig = fetch(&env.svm, &p::proof_config());
    let raw = env.svm.get_account(&p::proof_config()).unwrap();
    assert_eq!(
        i64::from_le_bytes(raw.data[onair_core::PROOF_CONFIG_DISPUTE_WINDOW_OFFSET..][..8].try_into().unwrap()),
        cfg.dispute_window,
        "core's raw offset of ProofConfig.dispute_window"
    );
    let set_window = |w: i64| {
        ix(
            PROOF_ID,
            pa::UpdateParams { admin: admin.pubkey(), proof_config: p::proof_config(), core_config: p::config() },
            pi::UpdateParams { verdict_key: cfg.verdict_key, dispute_unit: cfg.dispute_unit, vote_window: cfg.vote_window, dispute_window: w, min_confidence_bps: cfg.min_confidence_bps },
        )
    };
    let set_cooldown = |c: i64| {
        ix(
            CORE_ID,
            onair_core::accounts::AdminConfig { admin: admin.pubkey(), config: p::config(), proof_config: p::proof_config() },
            onair_core::instruction::UpdateConfig { exposure_cap_bps: 8000, bond_cooldown: c, paused: false },
        )
    };
    let cd: u32 = onair_proof::ProofError::CooldownBelowDisputeWindow.into();
    let cc: u32 = onair_core::CoreError::CooldownBelowDisputeWindow.into();
    h::expect_code(send(&mut env.svm, &[set_window(901)], &admin, &[]), cd); // cooldown is 900
    h::expect_code(send(&mut env.svm, &[set_cooldown(599)], &admin, &[]), cc); // window is 600
    h::ok(send(&mut env.svm, &[set_cooldown(7200)], &admin, &[]));
    h::ok(send(&mut env.svm, &[set_window(3600)], &admin, &[]));
    h::expect_code(send(&mut env.svm, &[set_cooldown(3599)], &admin, &[]), cc);
    h::ok(send(&mut env.svm, &[set_cooldown(3600)], &admin, &[]));
}

fn sweep_core_ix(admin: &Pubkey, mode: u8, to: &Pubkey, amount: u64) -> Instruction {
    ix(
        CORE_ID,
        onair_core::accounts::SweepDisputePool {
            admin: *admin,
            config: p::config(),
            vault_auth: p::vault_auth(),
            dispute_pool: p::dispute_pool(mode),
            to: *to,
            token_program: TOKEN_ID,
        },
        onair_core::instruction::SweepDisputePool { mode, amount },
    )
}

/// PROOFCORE-5 / CROSS-7 (core): the slash an overturned dispute still owes (the wronged side's budget) sits in the
/// pool and cannot be swept; a later upheld dispute's forfeited bond is the only thing the admin may sweep.
#[test]
fn proofcore5_dispute_pool_sweep_never_takes_what_a_dispute_owes() {
    let mut env = CallsEnv::new();
    let admin = env.admin.insecure_clone();
    let rs: Vec<Keypair> = (0..6).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let treasury = token_account(&mut env.svm, &p::pts_mint(), &Pubkey::new_unique(), 0);
    // 1) overturned: slash lands in the pool; the reward leaves; the rest stays reserved.
    let (c1, call1) = call_with_f_verdict(&mut env, YES);
    let a1 = kp(&c1);
    let (_d1, t1, r) = env.stack.open_dispute(&mut env.svm, &call1, &a1, 0, NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call1, &a1, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call1, panel_kind::DISPUTE, &rs, |_| NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call1, &a1, 0, &t1));
    let d: onair_proof::Dispute = fetch(&env.svm, &p::dispute(&p::verdict_of(&a1, &call1)));
    assert_eq!(d.status, onair_proof::dispute_status::OVERTURNED);
    assert!(d.slashed > d.reward, "something is left for the wronged side");
    let cfg: onair_core::Config = fetch(&env.svm, &p::config());
    assert_eq!(cfg.dispute_forfeited[0], 0, "an overturn forfeits no bond; the slash remainder stays owed");
    assert_eq!(token_balance(&env.svm, &p::dispute_pool(0)), d.slashed - d.reward);
    h::expect_code(send(&mut env.svm, &[sweep_core_ix(&admin.pubkey(), 0, &treasury, 1)], &admin, &[]), onair_core::CoreError::SweepExceedsFree.into());
    // 2) upheld: the forfeited bond is free to sweep, only it.
    for r in &rs {
        let _ = r;
    }
    let (c2, call2) = call_with_f_verdict(&mut env, YES);
    let a2 = kp(&c2);
    let (_d2, t2, r) = env.stack.open_dispute(&mut env.svm, &call2, &a2, 0, NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call2, &a2, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call2, panel_kind::DISPUTE, &rs, |_| YES);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call2, &a2, 0, &t2));
    let d2: onair_proof::Dispute = fetch(&env.svm, &p::dispute(&p::verdict_of(&a2, &call2)));
    assert_eq!(d2.status, onair_proof::dispute_status::UPHELD);
    let free = fetch::<onair_core::Config>(&env.svm, &p::config()).dispute_forfeited[0];
    assert_eq!(free, d2.bond);
    h::expect_code(send(&mut env.svm, &[sweep_core_ix(&admin.pubkey(), 0, &treasury, free + 1)], &admin, &[]), onair_core::CoreError::SweepExceedsFree.into());
    let intruder = funded(&mut env.svm);
    h::expect_code(send(&mut env.svm, &[sweep_core_ix(&intruder.pubkey(), 0, &treasury, 1)], &intruder, &[]), onair_core::CoreError::Unauthorized.into());
    h::ok(send(&mut env.svm, &[sweep_core_ix(&admin.pubkey(), 0, &treasury, free)], &admin, &[]));
    assert_eq!(token_balance(&env.svm, &treasury), free);
    assert_eq!(token_balance(&env.svm, &p::dispute_pool(0)), d.slashed - d.reward, "the reserved remainder is untouched");
}

/// PROOFCORE-5 (proof): the penalty pool can be swept by the admin up to its counter, never into staked funds.
#[test]
fn proofcore5_penalty_pool_sweep_is_bounded_by_the_counter() {
    let mut env = CallsEnv::new();
    let admin = env.admin.insecure_clone();
    let _rs: Vec<Keypair> = (0..6).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (creator, call) = call_with_f_verdict(&mut env, YES);
    let auth = kp(&creator);
    let (_d, dtok, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    warp(&mut env.svm, 61 + onair_proof::params::NOTICE_SECS);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtok));
    let v = env.stack.verdict_on(&env.svm, &call);
    let panel_key = p::panel(&v, panel_kind::DISPUTE);
    let panel: onair_proof::Panel = fetch(&env.svm, &panel_key);
    let payer = funded(&mut env.svm);
    for w in &panel.members {
        h::ok(send(&mut env.svm, &[settle_seat_ix(&panel_key, w)], &payer, &[]));
    }
    let cfg: onair_proof::ProofConfig = fetch(&env.svm, &p::proof_config());
    assert!(cfg.penalty_pool > 0);
    let treasury = token_account(&mut env.svm, &p::pts_mint(), &Pubkey::new_unique(), 0);
    let sweep = |who: &Pubkey, amount: u64| {
        ix(
            PROOF_ID,
            pa::SweepPenaltyPool { admin: *who, proof_config: p::proof_config(), stake_vault: p::stake_vault(), proof_auth: p::proof_auth(), to: treasury, token_program: TOKEN_ID },
            pi::SweepPenaltyPool { amount },
        )
    };
    let vault_before = token_balance(&env.svm, &p::stake_vault());
    h::expect_code(send(&mut env.svm, &[sweep(&admin.pubkey(), cfg.penalty_pool + 1)], &admin, &[]), onair_proof::ProofError::BadParams.into());
    let intruder = funded(&mut env.svm);
    h::expect_code(send(&mut env.svm, &[sweep(&intruder.pubkey(), 1)], &intruder, &[]), onair_proof::ProofError::Unauthorized.into());
    h::ok(send(&mut env.svm, &[sweep(&admin.pubkey(), cfg.penalty_pool)], &admin, &[]));
    assert_eq!(token_balance(&env.svm, &treasury), cfg.penalty_pool);
    assert_eq!(token_balance(&env.svm, &p::stake_vault()), vault_before - cfg.penalty_pool);
    let after: onair_proof::ProofConfig = fetch(&env.svm, &p::proof_config());
    assert_eq!(after.penalty_pool, 0);
    // What is left in the vault is exactly the resolvers' remaining stakes.
    let staked: u64 = _rs.iter().map(|r| fetch::<onair_proof::Resolver>(&env.svm, &p::resolver(&r.pubkey())).stake).sum();
    assert_eq!(token_balance(&env.svm, &p::stake_vault()), staked);
}

// ---------------------------------------------------------------- PROGRAMS-CROSS-1 / -3 (core initialize)

fn init_ix(admin: &Pubkey, calls: Pubkey, proof: Pubkey) -> Instruction {
    ix(CORE_ID, h::core_init_accounts(*admin), onair_core::instruction::Initialize { calls_program: calls, proof_program: proof, exposure_cap_bps: 8000 })
}

#[test]
fn core_initialize_rejects_non_upgrade_authority() {
    let mut svm = h::new_svm();
    let upgrade_auth = funded(&mut svm);
    h::make_core_admin(&mut svm, &upgrade_auth.pubkey());
    let attacker = funded(&mut svm);
    h::expect_code(send(&mut svm, &[init_ix(&attacker.pubkey(), CALLS_ID, PROOF_ID)], &attacker, &[]), onair_core::CoreError::Unauthorized.into());
    assert!(!exists(&svm, &p::config()), "the attacker did not get to create the Config");
    // An upgrade-authority-less (frozen) deployment cannot be initialized by anyone.
    let mut frozen = h::new_svm();
    let w = funded(&mut frozen);
    h::expect_code(send(&mut frozen, &[init_ix(&w.pubkey(), CALLS_ID, PROOF_ID)], &w, &[]), onair_core::CoreError::Unauthorized.into());
    // The real upgrade authority can.
    h::ok(send(&mut svm, &[init_ix(&upgrade_auth.pubkey(), CALLS_ID, PROOF_ID)], &upgrade_auth, &[]));
    let cfg: onair_core::Config = fetch(&svm, &p::config());
    assert_eq!(cfg.admin, upgrade_auth.pubkey());
}

#[test]
fn core_initialize_rejects_wrong_caller_programs() {
    let mut svm = h::new_svm();
    let admin = funded(&mut svm);
    h::make_core_admin(&mut svm, &admin.pubkey());
    let wrong: u32 = onair_core::CoreError::WrongProgramId.into();
    h::expect_code(send(&mut svm, &[init_ix(&admin.pubkey(), Pubkey::new_unique(), PROOF_ID)], &admin, &[]), wrong);
    h::expect_code(send(&mut svm, &[init_ix(&admin.pubkey(), CALLS_ID, Pubkey::new_unique())], &admin, &[]), wrong);
    // swapped ids are wrong too
    h::expect_code(send(&mut svm, &[init_ix(&admin.pubkey(), PROOF_ID, CALLS_ID)], &admin, &[]), wrong);
    assert!(!exists(&svm, &p::config()));
}

/// The program ids core pins (and onair_proof re-exports) are the real ones in Anchor.toml / declare_id!.
#[test]
fn core_pins_the_real_caller_program_ids() {
    assert_eq!(onair_core::CALLS_PROGRAM_ID, onair_calls::ID);
    assert_eq!(onair_core::PROOF_PROGRAM_ID, onair_proof::ID);
    assert_eq!(onair_proof::CALLS_PROGRAM_ID, onair_calls::ID);
    assert_eq!(onair_proof::MARKETS_PROGRAM_ID, onair_markets::ID);
    assert_eq!(onair_core::MARKETS_PROGRAM_ID, onair_markets::ID);
}
