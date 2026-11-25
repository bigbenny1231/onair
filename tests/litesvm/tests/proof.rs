//! onair_proof LiteSVM tests. Build first:
//! scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'
#[path = "../src/core_proof_helpers.rs"]
mod h;

use h::*;
use litesvm::LiteSVM;
use onair_core::Creator;
use onair_proof::{
    accounts as a, commit_kind, dispute_status, grade, instruction as i, messages, outcome, panel_kind, params,
    status, Commitment, Dispute, FrameRoot, Panel, ProofConfig, ProofError, Resolver, ResolverRegistry, Verdict,
};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

fn pe(e: ProofError) -> u32 {
    e.into()
}

thread_local! {
    /// The Creator PDA of the env's creator (each test runs on its own thread).
    static CUR: std::cell::Cell<Pubkey> = const { std::cell::Cell::new(Pubkey::new_from_array([0u8; 32])) };
}

/// Verdict PDA of `subj` under the env creator.
fn vp(subj: &Pubkey) -> Pubkey {
    p::verdict(&CUR.with(|c| c.get()), subj)
}

struct Env {
    svm: LiteSVM,
    core: Core,
    verdict_key: Keypair,
    auth: Keypair,
    feed: Keypair,
}

fn setup() -> Env {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let verdict_key = funded(&mut svm);
    let admin = core.admin.pubkey();
    ok(send(
        &mut svm,
        &[ix(
            PROOF_ID,
            a::Initialize {
                admin,
                core_config: p::config(),
                proof_config: p::proof_config(),
                registry: p::registry(),
                proof_auth: p::proof_auth(),
                pts_mint: p::pts_mint(),
                stake_vault: p::stake_vault(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            i::Initialize { verdict_key: verdict_key.pubkey() },
        )],
        &core.admin,
        &[],
    ));
    for mode in [0u8, 1] {
        ok(send(
            &mut svm,
            &[ix(
                PROOF_ID,
                a::InitEscrow {
                    admin,
                    proof_config: p::proof_config(),
                    core_config: p::config(),
                    mint: mode_mint(mode),
                    proof_auth: p::proof_auth(),
                    escrow: p::escrow(mode),
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                i::InitEscrow { mode },
            )],
            &core.admin,
            &[],
        ));
    }
    let (auth, feed) = register_creator(&mut svm);
    CUR.with(|c| c.set(p::creator(&auth.pubkey())));
    bond(&mut svm, &auth, 0, 1_000 * PTS_UNIT);
    use_zero_cluster_tag(&mut svm);
    Env { svm, core, verdict_key, auth, feed }
}

/// A verdict subject: onair_proof refuses a missing or bare system account (wave 1f), so give it an account
/// owned by an unrelated program (no mode, no timing).
fn subject(svm: &mut litesvm::LiteSVM) -> Pubkey {
    let k = Keypair::new().pubkey();
    svm.set_account(
        k,
        solana_account::Account { lamports: 1_000_000, data: vec![1u8; 8], owner: Pubkey::new_from_array([9u8; 32]), executable: false, rent_epoch: 0 },
    )
    .unwrap();
    k
}

#[allow(clippy::too_many_arguments)]
fn settle_ix(payer: &Pubkey, creator: &Pubkey, subj: &Pubkey, g: u8, mode: u8, out: u8, root: [u8; 32], round: u64, window: bool) -> Instruction {
    ix(
        PROOF_ID,
        a::SettleFeed {
            payer: *payer,
            proof_config: p::proof_config(),
            floor_shard: p::floor_of(subj),
            creator: *creator,
            verdict: p::verdict(creator, subj),
            window: if window { Some(p::commit(creator, subj, commit_kind::WINDOW)) } else { None },
            instructions: IX_SYSVAR_ID,
            system_program: SYSTEM_ID,
        },
        i::SettleFeed { subject: *subj, grade_: g, mode, outcome_: out, evidence_root: root, drand_round: round },
    )
    .with_subject(subj)
}

/// Verdict writers take the subject as a trailing account (an existing, non-system account since wave 1f).
trait WithSubject {
    fn with_subject(self, subj: &Pubkey) -> Instruction;
}
impl WithSubject for Instruction {
    fn with_subject(mut self, subj: &Pubkey) -> Instruction {
        self.accounts.push(solana_instruction::AccountMeta::new_readonly(*subj, false));
        self
    }
}

fn msg(g: u8, mode: u8, subj: &Pubkey, out: u8, root: &[u8; 32], round: u64) -> Vec<u8> {
    messages::settle_message(&PROOF_ID, g, mode, subj, out, root, round, &[0u8; 32]).to_vec()
}

/// Grade F settle signed by the env creator's feed key. Gives back the subject.
fn settle_f(env: &mut Env, out: u8) -> Pubkey {
    let s = subject(&mut env.svm);
    let root = [7u8; 32];
    let m = msg(grade::FEED, 0, &s, out, &root, 0);
    let payer = funded(&mut env.svm);
    let creator = p::creator(&env.auth.pubkey());
    ok(send(
        &mut env.svm,
        &[ed25519_ix(&env.feed, &m), settle_ix(&payer.pubkey(), &creator, &s, grade::FEED, 0, out, root, 0, false)],
        &payer,
        &[],
    ));
    s
}

fn commit_ix(payer: &Pubkey, signer: &Pubkey, creator: &Pubkey, subj: &Pubkey, kind: u8, hash: [u8; 32]) -> Instruction {
    ix(
        PROOF_ID,
        a::CommitQuestions {
            payer: *payer,
            signer: *signer,
            creator: *creator,
            commitment: p::commit(creator, subj, kind),
            system_program: SYSTEM_ID,
        },
        i::CommitQuestions { subject: *subj, kind, hash },
    )
}

fn finalize_ix(subj: &Pubkey) -> Instruction {
    ix(PROOF_ID, a::Finalize { verdict: vp(subj) }, i::Finalize {})
}

/// The setup's min_confidence_bps is 9,000: below it, or without agreement, the verdict waits for a panel and
/// needs its DrawSnapshot account.
fn ai_ix(vk: &Pubkey, auth: &Pubkey, subj: &Pubkey, out: u8, agree: bool, conf: u16) -> Instruction {
    let v = p::verdict_of(auth, subj);
    let fast = agree && conf >= 9_000;
    ix(
        PROOF_ID,
        a::PostAiVerdict {
            verdict_key: *vk,
            proof_config: p::proof_config(),
            floor_shard: p::floor_of(subj),
            creator: p::creator(auth),
            verdict: v,
            system_program: SYSTEM_ID,
            registry: p::registry(),
            snapshot: (!fast).then(|| p::snapshot(&v)),
        },
        i::PostAiVerdict { subject: *subj, mode: 0, outcome_: out, evidence_root: [9u8; 32], models_agree: agree, confidence_bps: conf },
    )
    .with_subject(subj)
}

/// Makes a Silver, pass-holding wallet with 10,000 points and stakes it as a resolver.
fn make_resolver(env: &mut Env) -> Keypair {
    let w = funded(&mut env.svm);
    let admin = env.core.admin.pubkey();
    ok(send(&mut env.svm, &[claim_ix(&w.pubkey())], &w, &[]));
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &w.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &w.pubkey(), 600)], &env.core.admin, &[]));
    let from = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), params::RESOLVER_STAKE);
    ok(send(&mut env.svm, &[stake_ix(&w.pubkey(), &from)], &w, &[]));
    w
}

/// P1-01: the Real-mode resolver pool (registry + wSOL stake vault), once.
fn init_real_pool(env: &mut Env) {
    let admin = env.core.admin.pubkey();
    ok(send(
        &mut env.svm,
        &[ix(
            PROOF_ID,
            a::InitRealPool {
                admin,
                proof_config: p::proof_config(),
                mint: NATIVE_MINT,
                proof_auth: p::proof_auth(),
                registry: p::registry_real(),
                stake_vault: p::stake_vault_real(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            i::InitRealPool {},
        )],
        &env.core.admin,
        &[],
    ));
}

/// A Silver, pass-holding wallet staked into the Real pool with wSOL.
fn make_resolver_real(env: &mut Env) -> Keypair {
    let w = funded(&mut env.svm);
    let admin = env.core.admin.pubkey();
    ok(send(&mut env.svm, &[claim_ix(&w.pubkey())], &w, &[]));
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &w.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &w.pubkey(), 600)], &env.core.admin, &[]));
    let cfg: onair_proof::ProofConfig = fetch(&env.svm, &p::proof_config());
    let from = token_account(&mut env.svm, &NATIVE_MINT, &w.pubkey(), cfg.real_resolver_stake);
    ok(send(
        &mut env.svm,
        &[ix(
            PROOF_ID,
            a::StakeResolverReal {
                wallet: w.pubkey(),
                proof_config: p::proof_config(),
                profile: p::profile(&w.pubkey()),
                excluded: p::excluded(&w.pubkey()),
                resolver: p::resolver_real(&w.pubkey()),
                registry: p::registry_real(),
                from,
                stake_vault: p::stake_vault_real(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            i::StakeResolverReal {},
        )],
        &w,
        &[],
    ));
    w
}

fn stake_ix(w: &Pubkey, from: &Pubkey) -> Instruction {
    ix(
        PROOF_ID,
        a::StakeResolver {
            wallet: *w,
            proof_config: p::proof_config(),
            profile: p::profile(w),
            excluded: p::excluded(w),
            resolver: p::resolver(w),
            registry: p::registry(),
            from: *from,
            stake_vault: p::stake_vault(),
            token_program: TOKEN_ID,
            system_program: SYSTEM_ID,
        },
        i::StakeResolver {},
    )
}

/// `sp` paid for the DrawSnapshot: the verdict key for a review, the disputer for a dispute.
fn draw_ix(payer: &Pubkey, subj: &Pubkey, creator: &Pubkey, kind: u8, with_dispute: bool, sp: &Pubkey) -> Instruction {
    let v = p::verdict(creator, subj);
    ix(
        PROOF_ID,
        a::DrawPanel {
            payer: *payer,
            proof_config: p::proof_config(),
            verdict: v,
            creator: *creator,
            registry: p::registry(),
            dispute: if with_dispute { Some(p::dispute(&v)) } else { None },
            panel: p::panel(&v, kind),
            system_program: SYSTEM_ID,
            slot_hashes: p::SLOT_HASHES,
            snapshot: p::snapshot(&v),
            snapshot_payer: *sp,
        },
        i::DrawPanel { kind },
    )
}

fn vote_ix(voter: &Pubkey, panel: &Pubkey, choice: u8) -> Instruction {
    ix(PROOF_ID, a::Vote { voter: *voter, panel: *panel }, i::Vote { choice })
}

fn settle_seat_ix(panel: &Pubkey, w: &Pubkey) -> Instruction {
    ix(
        PROOF_ID,
        a::SettleSeat {
            proof_config: p::proof_config(),
            panel: *panel,
            registry: p::registry(),
            resolver: p::resolver(w),
            profile: p::profile(w),
            core_config: p::config(),
            proof_caller: p::proof_caller(),
            core_program: CORE_ID,
        },
        i::SettleSeat {},
    )
}

fn open_dispute_ix(disputer: &Pubkey, subj: &Pubkey, creator: &Pubkey, from: &Pubkey, mode: u8, claimed: u8) -> Instruction {
    let v = p::verdict(creator, subj);
    ix(
        PROOF_ID,
        a::OpenDispute {
            disputer: *disputer,
            proof_config: p::proof_config(),
            verdict: v,
            excluded: p::excluded(disputer),
            dispute: p::dispute(&v),
            core_config: p::config(),
            creator: *creator,
            proof_caller: p::proof_caller(),
            from: *from,
            escrow: p::escrow(mode),
            core_program: CORE_ID,
            token_program: TOKEN_ID,
            system_program: SYSTEM_ID,
            subject: *subj,
            registry: p::registry_of(mode),
            snapshot: p::snapshot(&v),
            disputer_lock: p::disputer_lock(disputer),
            // P1-10: a Real-mode dispute names the disputer's (eligible) Profile
            disputer_profile: (mode == 1).then(|| p::profile(disputer)),
        },
        i::OpenDispute { claimed_outcome: claimed },
    )
}

fn rule_ix(subj: &Pubkey, creator: &Pubkey, mode: u8, disputer_token: &Pubkey, disputer: &Pubkey, payer: &Pubkey) -> Instruction {
    let v = p::verdict(creator, subj);
    ix(
        PROOF_ID,
        a::RuleDispute {
            proof_config: p::proof_config(),
            verdict: v,
            dispute: p::dispute(&v),
            panel: p::panel(&v, panel_kind::DISPUTE),
            core_config: p::config(),
            creator: *creator,
            proof_caller: p::proof_caller(),
            proof_auth: p::proof_auth(),
            core_vault_auth: p::vault_auth(),
            bond_vault: p::bond_vault(mode),
            dispute_pool: p::dispute_pool(mode),
            escrow: p::escrow(mode),
            disputer_token: *disputer_token,
            mint: mode_mint(mode),
            disputer: *disputer,
            payer: *payer,
            associated_token_program: ATA_ID,
            system_program: SYSTEM_ID,
            core_program: CORE_ID,
            token_program: TOKEN_ID,
            disputer_lock: p::disputer_lock(disputer),
        },
        i::RuleDispute {},
    )
}

fn record_pot_ix(caller: &Pubkey, subj: &Pubkey, mode: u8, pot: u64) -> Instruction {
    ix(
        PROOF_ID,
        a::RecordPot { caller_auth: *caller, core_config: p::config(), verdict: vp(subj) },
        i::RecordPot { mode, pot },
    )
}

// ------------------------------------------------------------------ pure functions

#[test]
fn settle_message_layout_is_stable() {
    let subj = Pubkey::new_from_array([2u8; 32]);
    let m = messages::settle_message(&PROOF_ID, 2, 1, &subj, 1, &[3u8; 32], 0x0102030405060708, &[0xCDu8; 32]);
    assert_eq!(m.len(), 155);
    assert_eq!(&m[0..16], b"ONAIR_SETTLE_V1\0");
    assert_eq!(&m[16..48], PROOF_ID.as_ref());
    assert_eq!((m[48], m[49]), (2, 1));
    assert_eq!(&m[50..82], &[2u8; 32]);
    assert_eq!(m[82], 1);
    assert_eq!(&m[83..115], &[3u8; 32]);
    assert_eq!(&m[115..123], &[8, 7, 6, 5, 4, 3, 2, 1]);
    // P1-14: the cluster tag closes the message.
    assert_eq!(&m[123..155], &[0xCDu8; 32]);
    // Golden values for the TypeScript port (see docs/build/SIGNED_MESSAGES.md).
    let q = messages::question_commitment(&subj, &[4u8; 32], 2, &[5u8; 32]);
    let w = messages::window_commitment(&subj, &[6u8; 32]);
    let s = messages::panel_seed(&subj, &[3u8; 32], 1, 42, &[0x55u8; 32]);
    println!("question_commitment = {}", hex(&q));
    println!("window_commitment   = {}", hex(&w));
    println!("panel_seed          = {}", hex(&s));
    println!("draw_value(seed,0)  = {}", messages::draw_value(&s, 0));
    // Pinned in docs/build/SIGNED_MESSAGES.md section 4 (ONAIR_PANEL_V2, slot hash [0x55; 32]).
    assert_eq!(hex(&s), "9e6c285b0f522d7c652d8edd6016735d8b05bade1f546c104edcd1ec845674e3");
    assert_eq!(messages::draw_value(&s, 0), 17920149036290002451);
    assert_ne!(q, w);
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn majority_draw_bond_and_drand_helpers() {
    use onair_proof::{dispute_bond, draw_weighted, drand_round_time, majority};
    // wave 1g: a majority of ALL seats; silent seats count against every outcome
    assert_eq!(majority(&[1, 1, 2, 0, 0]), None);
    assert_eq!(majority(&[1, 1, 1, 0, 0]), Some(1));
    assert_eq!(majority(&[1, 0, 0]), None);
    assert_eq!(majority(&[1, 2, 0]), None);
    assert_eq!(majority(&[0, 0]), None);
    assert_eq!(majority(&[3, 3, 3, 1, 2]), Some(3));
    assert_eq!(majority(&[2, 2, 1, 1]), None);

    let seed = [1u8; 32];
    let w = [5u64, 0, 7, 9, 0, 3];
    let a = draw_weighted(&seed, &w, 4);
    assert_eq!(a, draw_weighted(&seed, &w, 4), "deterministic");
    assert_eq!(a.len(), 4);
    let mut s = a.clone();
    s.sort();
    s.dedup();
    assert_eq!(s.len(), 4, "no repeats");
    assert!(!a.contains(&1) && !a.contains(&4), "zero weight never drawn");
    assert_eq!(draw_weighted(&seed, &w, 10).len(), 4, "stops when weight runs out");

    let unit = PTS_UNIT;
    assert_eq!(dispute_bond(0, unit), Some(5 * unit));
    assert_eq!(dispute_bond(200 * unit, unit), Some(20 * unit));
    assert_eq!(dispute_bond(10_000 * unit, unit), Some(50 * unit));
    assert_eq!(dispute_bond(u64::MAX, 10_000_000), Some(500_000_000));

    assert_eq!(drand_round_time(1), Some(params::DRAND_GENESIS));
    assert_eq!(drand_round_time(11), Some(params::DRAND_GENESIS + 30));
    assert_eq!(drand_round_time(0), Some(params::DRAND_GENESIS - 3));
}

// ------------------------------------------------------------------ setup

#[test]
fn initialize_links_core_and_requires_core_admin() {
    let env = setup();
    let c: ProofConfig = fetch(&env.svm, &p::proof_config());
    assert_eq!(c.admin, env.core.admin.pubkey());
    assert_eq!(c.verdict_key, env.verdict_key.pubkey());
    assert_eq!(c.pts_mint, p::pts_mint());
    assert_eq!(c.resolver_stake, 10_000 * PTS_UNIT);
    assert_eq!((c.panel_size, c.dispute_panel_size, c.vote_window, c.dispute_window), (5, 11, 60, 600));
    assert_eq!(token_owner(&env.svm, &p::stake_vault()), p::proof_auth());
    assert_eq!(token_owner(&env.svm, &p::escrow(1)), p::proof_auth());

    // A fresh deployment cannot be initialized by someone other than the core admin.
    let mut svm = new_svm();
    core_initialize(&mut svm);
    let rando = funded(&mut svm);
    expect_code(
        send(
            &mut svm,
            &[ix(
                PROOF_ID,
                a::Initialize {
                    admin: rando.pubkey(),
                    core_config: p::config(),
                    proof_config: p::proof_config(),
                    registry: p::registry(),
                    proof_auth: p::proof_auth(),
                    pts_mint: p::pts_mint(),
                    stake_vault: p::stake_vault(),
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                i::Initialize { verdict_key: rando.pubkey() },
            )],
            &rando,
            &[],
        ),
        pe(ProofError::Unauthorized),
    );
}

// ------------------------------------------------------------------ Grade F

#[test]
fn settle_feed_grade_f_with_ed25519_precompile() {
    let mut env = setup();
    let s = subject(&mut env.svm);
    let root = [7u8; 32];
    let creator = p::creator(&env.auth.pubkey());
    let payer = funded(&mut env.svm);
    let m = msg(grade::FEED, 0, &s, outcome::YES, &root, 0);
    let meta = ok(send(
        &mut env.svm,
        &[ed25519_ix(&env.feed, &m), settle_ix(&payer.pubkey(), &creator, &s, grade::FEED, 0, outcome::YES, root, 0, false)],
        &payer,
        &[],
    ));
    println!("ed25519 + settle_feed (Grade F) CU: {}", meta.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!((v.subject, v.grade, v.outcome, v.status), (s, grade::FEED, outcome::YES, status::PROVISIONAL));
    assert_eq!(v.evidence_root, root);
    assert_eq!(v.settled_at, T0);
    assert_eq!(v.dispute_ends_at, T0 + 600);
    assert_eq!(v.creator, creator);
    assert_eq!(v.settled_by, env.feed.pubkey());

    // The same subject cannot be settled twice.
    let again = send(
        &mut env.svm,
        &[ed25519_ix(&env.feed, &m), settle_ix(&payer.pubkey(), &creator, &s, grade::FEED, 0, outcome::YES, root, 0, false)],
        &payer,
        &[],
    );
    expect_fail(again);

    // The precompile instruction may sit after the settle instruction too.
    let s2 = subject(&mut env.svm);
    let m2 = msg(grade::FEED, 1, &s2, outcome::VOID, &root, 0);
    ok(send(
        &mut env.svm,
        &[settle_ix(&payer.pubkey(), &creator, &s2, grade::FEED, 1, outcome::VOID, root, 0, false), ed25519_ix(&env.feed, &m2)],
        &payer,
        &[],
    ));
    assert_eq!(fetch::<Verdict>(&env.svm, &vp(&s2)).mode, 1);
}

#[test]
fn settle_feed_rejects_missing_forged_wrong_key_and_wrong_message() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let payer = funded(&mut env.svm);
    let root = [7u8; 32];
    let s = subject(&mut env.svm);
    let good = msg(grade::FEED, 0, &s, outcome::YES, &root, 0);
    let settle = settle_ix(&payer.pubkey(), &creator, &s, grade::FEED, 0, outcome::YES, root, 0, false);

    // No precompile instruction.
    expect_code(send(&mut env.svm, &[settle.clone()], &payer, &[]), pe(ProofError::MissingFeedSignature));

    // Forged signature bytes under the real feed key: the precompile fails the whole transaction.
    let forged = ed25519_ix_raw(&env.feed.pubkey().to_bytes(), &[0x11u8; 64], &good);
    let r = expect_fail(send(&mut env.svm, &[forged, settle.clone()], &payer, &[]));
    assert!(r.contains("InstructionError(0,"), "forged signature must fail in the precompile (ix 0), got {r}");
    // A real signature from the feed key over different bytes, presented as the canonical message.
    let other_sig = env.feed.sign_message(b"something else");
    let forged2 = ed25519_ix_raw(&env.feed.pubkey().to_bytes(), other_sig.as_ref().try_into().unwrap(), &good);
    expect_fail(send(&mut env.svm, &[forged2, settle.clone()], &payer, &[]));

    // Valid signature, wrong key.
    let imposter = Keypair::new();
    expect_code(
        send(&mut env.svm, &[ed25519_ix(&imposter, &good), settle.clone()], &payer, &[]),
        pe(ProofError::MissingFeedSignature),
    );

    // Valid signature by the feed key over a different message (outcome, mode, grade, subject, root, round).
    for wrong in [
        msg(grade::FEED, 0, &s, outcome::NO, &root, 0),
        msg(grade::FEED, 1, &s, outcome::YES, &root, 0),
        msg(grade::REPLAY, 0, &s, outcome::YES, &root, 0),
        msg(grade::FEED, 0, &subject(&mut env.svm), outcome::YES, &root, 0),
        msg(grade::FEED, 0, &s, outcome::YES, &[8u8; 32], 0),
        msg(grade::FEED, 0, &s, outcome::YES, &root, 5),
        messages::settle_message(&CORE_ID, grade::FEED, 0, &s, outcome::YES, &root, 0, &[0u8; 32]).to_vec(),
    ] {
        expect_code(
            send(&mut env.svm, &[ed25519_ix(&env.feed, &wrong), settle.clone()], &payer, &[]),
            pe(ProofError::MissingFeedSignature),
        );
    }

    // Correct signature but offsets pointing at another instruction's data are not accepted.
    let sig = env.feed.sign_message(&good);
    let mut data = ed25519_data(&env.feed.pubkey().to_bytes(), sig.as_ref().try_into().unwrap(), &good);
    data[4..6].copy_from_slice(&0u16.to_le_bytes()); // signature_instruction_index = 0 (itself, but not u16::MAX)
    data[8..10].copy_from_slice(&0u16.to_le_bytes()); // public_key_instruction_index = 0
    data[14..16].copy_from_slice(&0u16.to_le_bytes()); // message_instruction_index = 0
    let indexed = Instruction { program_id: ED25519_ID, accounts: vec![], data };
    expect_code(send(&mut env.svm, &[indexed, settle.clone()], &payer, &[]), pe(ProofError::MissingFeedSignature));

    // Bad grade / outcome.
    let c_grade = settle_ix(&payer.pubkey(), &creator, &s, grade::COMMIT, 0, outcome::YES, root, 0, false);
    expect_code(send(&mut env.svm, &[ed25519_ix(&env.feed, &good), c_grade], &payer, &[]), pe(ProofError::BadGrade));
    let none = settle_ix(&payer.pubkey(), &creator, &s, grade::FEED, 0, outcome::NONE, root, 0, false);
    expect_code(send(&mut env.svm, &[none], &payer, &[]), pe(ProofError::BadOutcome));

    // A creator's feed key cannot settle as another creator.
    let (auth2, _feed2) = register_creator(&mut env.svm);
    let other_creator = settle_ix(&payer.pubkey(), &p::creator(&auth2.pubkey()), &s, grade::FEED, 0, outcome::YES, root, 0, false);
    expect_code(
        send(&mut env.svm, &[ed25519_ix(&env.feed, &good), other_creator], &payer, &[]),
        pe(ProofError::MissingFeedSignature),
    );

    assert!(!exists(&env.svm, &vp(&s)), "nothing settled");
    // And the honest path still works.
    ok(send(&mut env.svm, &[ed25519_ix(&env.feed, &good), settle], &payer, &[]));
}

// ------------------------------------------------------------------ Grade R

#[test]
fn grade_r_needs_house_window_reveal_and_matching_drand_round() {
    let mut env = setup();
    let admin_kp = env.core.admin.insecure_clone();
    let core = Core { admin: admin_kp };
    let (house, hfeed) = register_house(&mut env.svm, &core);
    let hcreator = p::creator(&house.pubkey());
    let payer = funded(&mut env.svm);
    let s = subject(&mut env.svm);
    let secret = [42u8; 32];

    // Open: house seals the window secret hash. Non-house creators cannot post window commitments.
    let ccreator = p::creator(&env.auth.pubkey());
    expect_code(
        send(
            &mut env.svm,
            &[commit_ix(&payer.pubkey(), &env.feed.pubkey(), &ccreator, &s, commit_kind::WINDOW, [0u8; 32])],
            &payer,
            &[&env.feed],
        ),
        pe(ProofError::HouseOnly),
    );
    let hash = messages::window_commitment(&s, &secret);
    ok(send(
        &mut env.svm,
        &[commit_ix(&payer.pubkey(), &hfeed.pubkey(), &hcreator, &s, commit_kind::WINDOW, hash)],
        &payer,
        &[&hfeed],
    ));

    // Lock ~12 s later fixes a drand round; the watch window plays; reveal at +45 s.
    let round = ((T0 + 15 - params::DRAND_GENESIS) / params::DRAND_PERIOD + 1) as u64;
    let root = [1u8; 32];
    let m = msg(grade::REPLAY, 0, &s, outcome::NO, &root, round);
    let settle = settle_ix(&payer.pubkey(), &hcreator, &s, grade::REPLAY, 0, outcome::NO, root, round, true);
    warp(&mut env.svm, 45);

    // Not revealed yet.
    expect_code(
        send(&mut env.svm, &[ed25519_ix(&hfeed, &m), settle.clone()], &payer, &[]),
        pe(ProofError::WindowNotRevealed),
    );

    let reveal = |secret: [u8; 32], round: u64, sig_len: usize| {
        ix(
            PROOF_ID,
            a::RevealWindow { feed: hfeed.pubkey(), creator: hcreator, commitment: p::commit(&hcreator, &s, commit_kind::WINDOW) },
            i::RevealWindow { subject: s, secret, drand_round: round, drand_sig: vec![0xAB; sig_len] },
        )
    };
    expect_code(send(&mut env.svm, &[reveal([1u8; 32], round, 48)], &payer, &[&hfeed]), pe(ProofError::CommitmentMismatch));
    expect_code(send(&mut env.svm, &[reveal(secret, round + 100, 48)], &payer, &[&hfeed]), pe(ProofError::BadDrandRound));
    expect_code(send(&mut env.svm, &[reveal(secret, round - 100, 48)], &payer, &[&hfeed]), pe(ProofError::BadDrandRound));
    expect_code(send(&mut env.svm, &[reveal(secret, round, 47)], &payer, &[&hfeed]), pe(ProofError::BadDrandSig));
    let meta = ok(send(&mut env.svm, &[reveal(secret, round, 48)], &payer, &[&hfeed]));
    println!("reveal_window CU: {}", meta.compute_units_consumed);
    let c: Commitment = fetch(&env.svm, &p::commit(&hcreator, &s, commit_kind::WINDOW));
    assert!(c.revealed);
    assert_eq!((c.secret, c.drand_round, c.drand_sig_len), (secret, round, 48));
    assert_eq!(&c.drand_sig[..48], &[0xAB; 48]);
    assert_eq!(&c.drand_sig[48..], &[0u8; 48]);
    expect_code(send(&mut env.svm, &[reveal(secret, round, 48)], &payer, &[&hfeed]), pe(ProofError::AlreadyRevealed));

    // Wrong round in the settle message and args.
    let m_bad = msg(grade::REPLAY, 0, &s, outcome::NO, &root, round + 1);
    let settle_bad = settle_ix(&payer.pubkey(), &hcreator, &s, grade::REPLAY, 0, outcome::NO, root, round + 1, true);
    expect_code(send(&mut env.svm, &[ed25519_ix(&hfeed, &m_bad), settle_bad], &payer, &[]), pe(ProofError::BadDrandRound));

    // Without the window account.
    let settle_nowin = settle_ix(&payer.pubkey(), &hcreator, &s, grade::REPLAY, 0, outcome::NO, root, round, false);
    expect_code(send(&mut env.svm, &[ed25519_ix(&hfeed, &m), settle_nowin], &payer, &[]), pe(ProofError::WindowNotRevealed));

    let meta = ok(send(&mut env.svm, &[ed25519_ix(&hfeed, &m), settle], &payer, &[]));
    println!("ed25519 + settle_feed (Grade R) CU: {}", meta.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &p::verdict(&hcreator, &s));
    assert_eq!((v.grade, v.outcome, v.status, v.drand_round), (grade::REPLAY, outcome::NO, status::PROVISIONAL, round));

    // An ordinary creator cannot use Grade R even with a valid feed signature.
    let s2 = subject(&mut env.svm);
    let m2 = msg(grade::REPLAY, 0, &s2, outcome::YES, &root, round);
    let nonhouse = settle_ix(&payer.pubkey(), &ccreator, &s2, grade::REPLAY, 0, outcome::YES, root, round, false);
    expect_code(send(&mut env.svm, &[ed25519_ix(&env.feed, &m2), nonhouse], &payer, &[]), pe(ProofError::HouseOnly));
}

// ------------------------------------------------------------------ Grade C and frames

#[test]
fn grade_c_commit_and_reveal() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let payer = funded(&mut env.svm);
    let s = subject(&mut env.svm);
    let q = [3u8; 32];
    let salt = [9u8; 32];
    let hash = messages::question_commitment(&s, &q, outcome::NO, &salt);

    let rando = Keypair::new();
    expect_code(
        send(&mut env.svm, &[commit_ix(&payer.pubkey(), &rando.pubkey(), &creator, &s, commit_kind::QUESTION, hash)], &payer, &[&rando]),
        pe(ProofError::NotFeedKey),
    );
    ok(send(
        &mut env.svm,
        &[commit_ix(&payer.pubkey(), &env.feed.pubkey(), &creator, &s, commit_kind::QUESTION, hash)],
        &payer,
        &[&env.feed],
    ));
    // Non-house creators cannot post a config root.
    expect_code(
        send(&mut env.svm, &[commit_ix(&payer.pubkey(), &env.auth.pubkey(), &creator, &s, commit_kind::CONFIG_ROOT, hash)], &payer, &[&env.auth]),
        pe(ProofError::HouseOnly),
    );

    let reveal = |signer: Pubkey, answer: u8, salt: [u8; 32]| {
        ix(
            PROOF_ID,
            a::Reveal {
                payer: payer.pubkey(),
                signer,
                proof_config: p::proof_config(),
                floor_shard: p::floor_of(&s),
                creator,
                commitment: p::commit(&creator, &s, commit_kind::QUESTION),
                verdict: p::verdict(&creator, &s),
                system_program: SYSTEM_ID,
            },
            i::Reveal { subject: s, mode: 0, question_hash: q, answer, salt },
        )
        .with_subject(&s)
    };
    warp(&mut env.svm, 42);
    expect_code(send(&mut env.svm, &[reveal(env.feed.pubkey(), outcome::YES, salt)], &payer, &[&env.feed]), pe(ProofError::CommitmentMismatch));
    expect_code(send(&mut env.svm, &[reveal(env.feed.pubkey(), outcome::NO, [0u8; 32])], &payer, &[&env.feed]), pe(ProofError::CommitmentMismatch));
    expect_code(send(&mut env.svm, &[reveal(rando.pubkey(), outcome::NO, salt)], &payer, &[&rando]), pe(ProofError::NotFeedKey));
    let meta = ok(send(&mut env.svm, &[reveal(env.feed.pubkey(), outcome::NO, salt)], &payer, &[&env.feed]));
    println!("reveal (Grade C) CU: {}", meta.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!((v.grade, v.outcome, v.status), (grade::COMMIT, outcome::NO, status::PROVISIONAL));
    assert_eq!(v.evidence_root, hash);
    assert_eq!(v.dispute_ends_at, T0 + 42 + 600);
    let c: Commitment = fetch(&env.svm, &p::commit(&creator, &s, commit_kind::QUESTION));
    assert!(c.revealed && c.answer == outcome::NO);
    expect_fail(send(&mut env.svm, &[reveal(env.feed.pubkey(), outcome::NO, salt)], &payer, &[&env.feed]));

    // The house can post a config root (stored only).
    let admin_kp = env.core.admin.insecure_clone();
    let (house, hfeed) = register_house(&mut env.svm, &Core { admin: admin_kp });
    let cfg_id = subject(&mut env.svm);
    ok(send(
        &mut env.svm,
        &[commit_ix(&payer.pubkey(), &hfeed.pubkey(), &p::creator(&house.pubkey()), &cfg_id, commit_kind::CONFIG_ROOT, [5u8; 32])],
        &payer,
        &[&hfeed],
    ));
    assert_eq!(fetch::<Commitment>(&env.svm, &p::commit(&p::creator(&house.pubkey()), &cfg_id, commit_kind::CONFIG_ROOT)).hash, [5u8; 32]);
}

#[test]
fn commit_frames_by_feed_key_only_once() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let payer = funded(&mut env.svm);
    let s = subject(&mut env.svm);
    let frames = |feed: Pubkey, count: u32| {
        ix(
            PROOF_ID,
            a::CommitFrames { payer: payer.pubkey(), feed, creator, frames: p::frames(&creator, &s), verdict: p::verdict(&creator, &s), system_program: SYSTEM_ID },
            i::CommitFrames { subject: s, root: [4u8; 32], frame_count: count, first_ts: T0, last_ts: T0 + 30 },
        )
    };
    let rando = Keypair::new();
    expect_code(send(&mut env.svm, &[frames(rando.pubkey(), 15)], &payer, &[&rando]), pe(ProofError::NotFeedKey));
    expect_code(send(&mut env.svm, &[frames(env.feed.pubkey(), 0)], &payer, &[&env.feed]), pe(ProofError::BadParams));
    let m = ok(send(&mut env.svm, &[frames(env.feed.pubkey(), 15)], &payer, &[&env.feed]));
    println!("commit_frames CU: {}", m.compute_units_consumed);
    let f: FrameRoot = fetch(&env.svm, &p::frames(&creator, &s));
    assert_eq!((f.root, f.frame_count, f.creator), ([4u8; 32], 15, creator));
    expect_fail(send(&mut env.svm, &[frames(env.feed.pubkey(), 15)], &payer, &[&env.feed]));
}

// ------------------------------------------------------------------ Grade M, finalize

#[test]
fn grade_m_fast_path_pending_path_and_finalize_timing() {
    let mut env = setup();
    let s = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    let m = ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s, outcome::YES, true, 9_500)], &vk, &[]));
    println!("post_ai_verdict CU: {}", m.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!((v.grade, v.outcome, v.status, v.ai_outcome), (grade::MOMENT, outcome::YES, status::PROVISIONAL, outcome::YES));
    assert!(v.models_agree);

    // Disagreement or low confidence waits for a panel.
    let s2 = subject(&mut env.svm);
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s2, outcome::NO, false, 9_900)], &vk, &[]));
    let v2: Verdict = fetch(&env.svm, &vp(&s2));
    assert_eq!((v2.outcome, v2.status, v2.ai_outcome), (outcome::NONE, status::PENDING, outcome::NO));
    let s3 = subject(&mut env.svm);
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s3, outcome::NO, true, 8_999)], &vk, &[]));
    assert_eq!(fetch::<Verdict>(&env.svm, &vp(&s3)).status, status::PENDING);

    // Only the verdict key may post.
    let rando = funded(&mut env.svm);
    let mut bad = ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &subject(&mut env.svm), outcome::YES, true, 9_500);
    bad.accounts[0].pubkey = rando.pubkey();
    expect_code(send(&mut env.svm, &[bad], &rando, &[]), pe(ProofError::NotVerdictKey));

    // finalize: not before the window ends, then FINAL; PENDING never finalizes.
    let payer = funded(&mut env.svm);
    expect_code(send(&mut env.svm, &[finalize_ix(&s)], &payer, &[]), pe(ProofError::DisputeWindowOpen));
    warp(&mut env.svm, 599);
    expect_code(send(&mut env.svm, &[finalize_ix(&s)], &payer, &[]), pe(ProofError::DisputeWindowOpen));
    warp(&mut env.svm, 1);
    let m = ok(send(&mut env.svm, &[finalize_ix(&s)], &payer, &[]));
    println!("finalize CU: {}", m.compute_units_consumed);
    assert_eq!(fetch::<Verdict>(&env.svm, &vp(&s)).status, status::FINAL);
    expect_code(send(&mut env.svm, &[finalize_ix(&s)], &payer, &[]), pe(ProofError::BadStatus));
    expect_code(send(&mut env.svm, &[finalize_ix(&s2)], &payer, &[]), pe(ProofError::BadStatus));
}

// ------------------------------------------------------------------ resolvers

#[test]
fn stake_resolver_requires_silver_pass_stake_and_not_excluded() {
    let mut env = setup();
    let admin = env.core.admin.pubkey();
    let w = funded(&mut env.svm);
    ok(send(&mut env.svm, &[claim_ix(&w.pubkey())], &w, &[]));
    let from = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), params::RESOLVER_STAKE);

    expect_code(send(&mut env.svm, &[stake_ix(&w.pubkey(), &from)], &w, &[]), pe(ProofError::NotEligible));
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &w.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &w.pubkey(), 499)], &env.core.admin, &[]));
    expect_code(send(&mut env.svm, &[stake_ix(&w.pubkey(), &from)], &w, &[]), pe(ProofError::RepTooLow));
    ok(send(&mut env.svm, &[rep_ix(&admin, &w.pubkey(), 1)], &env.core.admin, &[]));

    // Not enough points.
    let poor = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), params::RESOLVER_STAKE - 1);
    expect_fail(send(&mut env.svm, &[stake_ix(&w.pubkey(), &poor)], &w, &[]));

    let m = ok(send(&mut env.svm, &[stake_ix(&w.pubkey(), &from)], &w, &[]));
    println!("stake_resolver CU: {}", m.compute_units_consumed);
    let r: Resolver = fetch(&env.svm, &p::resolver(&w.pubkey()));
    assert_eq!(r.stake, params::RESOLVER_STAKE);
    let reg: ResolverRegistry = fetch(&env.svm, &p::registry());
    assert_eq!(reg.entries.len(), 1);
    assert_eq!(reg.entries[0].weight, 10_000 * 500);
    assert_eq!(token_balance(&env.svm, &p::stake_vault()), params::RESOLVER_STAKE);

    // Excluded wallets cannot stake.
    let x = funded(&mut env.svm);
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &x.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &x.pubkey(), 600)], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[set_excluded_ix(&admin, &x.pubkey(), 3)], &env.core.admin, &[]));
    let xf = token_account(&mut env.svm, &p::pts_mint(), &x.pubkey(), params::RESOLVER_STAKE);
    expect_code(send(&mut env.svm, &[stake_ix(&x.pubkey(), &xf)], &x, &[]), pe(ProofError::WalletExcluded));

    // Unstake hands back the stake and leaves the registry (RT-A-4: it needs a prior exit announcement).
    let to = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), 0);
    expect_code(
        send(&mut env.svm, &[unstake_ix(&w.pubkey(), &to)], &w, &[]),
        pe(ProofError::ExitNotRequested),
    );
    ok(send(&mut env.svm, &[request_unstake_ix(&w.pubkey())], &w, &[]));
    expect_code(send(&mut env.svm, &[unstake_ix(&w.pubkey(), &to)], &w, &[]), pe(ProofError::ExitTooEarly));
    warp(&mut env.svm, params::EXIT_DELAY_SECS);
    ok(send(
        &mut env.svm,
        &[with_floors(ix(
            PROOF_ID,
            a::UnstakeResolver {
                wallet: w.pubkey(),
                proof_config: p::proof_config(),
                resolver: p::resolver(&w.pubkey()),
                registry: p::registry(),
                to,
                stake_vault: p::stake_vault(),
                proof_auth: p::proof_auth(),
                token_program: TOKEN_ID,
            },
            i::UnstakeResolver {},
        ))],
        &w,
        &[],
    ));
    assert_eq!(token_balance(&env.svm, &to), params::RESOLVER_STAKE);
    assert!(fetch::<ResolverRegistry>(&env.svm, &p::registry()).entries.is_empty());
    assert!(!exists(&env.svm, &p::resolver(&w.pubkey())));
}

#[test]
fn review_panel_draw_vote_tally_and_seat_settlement() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let s = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    let payer = funded(&mut env.svm);

    // Two resolvers is not enough for a panel.
    let mut rs: Vec<Keypair> = (0..2).map(|_| make_resolver(&mut env)).collect();
    // The draw waits for its committed future slot.
    expect_code(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]), pe(ProofError::DrawTooEarly));
    ready_panel_slot(&mut env.svm, &vp(&s));
    expect_code(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]), pe(ProofError::NotEnoughResolvers));
    rs.extend((0..4).map(|_| make_resolver(&mut env)));

    // The creator's own wallet is a resolver too, but is never seated on its own stream's panel.
    let admin = env.core.admin.pubkey();
    let auth = env.auth.insecure_clone();
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &auth.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &auth.pubkey(), 2_000)], &env.core.admin, &[]));
    let af = token_account(&mut env.svm, &p::pts_mint(), &auth.pubkey(), params::RESOLVER_STAKE);
    ok(send(&mut env.svm, &[stake_ix(&auth.pubkey(), &af)], &auth, &[]));

    // They joined after the slot was committed, so they are not in its snapshot until a re-commit.
    refresh_snapshot(&mut env.svm, &vp(&s));
    ready_panel_slot(&mut env.svm, &vp(&s));
    let reg_before: ResolverRegistry = fetch(&env.svm, &p::registry());
    let m = ok(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]));
    println!("draw_panel (7 registered, 5 seats) CU: {}", m.compute_units_consumed);
    let vkey = vp(&s);
    let panel_key = p::panel(&vkey, panel_kind::REVIEW);
    let panel: Panel = fetch(&env.svm, &panel_key);
    assert_eq!(panel.members.len(), 5);
    assert!(!panel.members.contains(&auth.pubkey()));
    assert_eq!(panel.closes_at, T0 + 60 + params::NOTICE_SECS, "the vote window opens after the notice window (P1-10)");

    // The draw is reproducible from the documented seed.
    let v: Verdict = fetch(&env.svm, &vkey);
    assert_eq!(panel.draw_slot, v.panel_slot);
    let seed = messages::panel_seed(&s, &v.evidence_root, panel_kind::REVIEW, panel.draw_slot, &fake_slot_hash(v.panel_slot));
    assert_eq!(panel.seed, seed);
    let weights: Vec<u64> = reg_before.entries.iter().map(|e| if e.wallet == auth.pubkey() { 0 } else { e.weight }).collect();
    let expect: Vec<Pubkey> = onair_proof::draw_weighted(&seed, &weights, 5).into_iter().map(|j| reg_before.entries[j].wallet).collect();
    assert_eq!(panel.members, expect);

    let kp = |w: &Pubkey| rs.iter().find(|k| k.pubkey() == *w).unwrap();
    let mem = panel.members.clone();
    // 3 YES, 1 NO, 1 missed.
    for (n, w) in mem.iter().enumerate().take(4) {
        let choice = if n < 3 { outcome::YES } else { outcome::NO };
        let r = ok(send(&mut env.svm, &[vote_ix(w, &panel_key, choice)], kp(w), &[]));
        if n == 0 {
            println!("vote CU: {}", r.compute_units_consumed);
        }
    }
    expect_code(send(&mut env.svm, &[vote_ix(&mem[0], &panel_key, outcome::NO)], kp(&mem[0]), &[]), pe(ProofError::AlreadyVoted));
    let outsider = rs.iter().find(|k| !mem.contains(&k.pubkey())).unwrap();
    expect_code(send(&mut env.svm, &[vote_ix(&outsider.pubkey(), &panel_key, outcome::NO)], outsider, &[]), pe(ProofError::NotOnPanel));

    let tally = ix(
        PROOF_ID,
        a::TallyPanel { proof_config: p::proof_config(), floor_shard: p::floor_of(&s), panel: panel_key, verdict: vkey },
        i::TallyPanel {},
    );
    expect_code(send(&mut env.svm, &[tally.clone()], &payer, &[]), pe(ProofError::PanelStillOpen));

    // Seated resolvers cannot leave before their seat settles.
    let to = token_account(&mut env.svm, &p::pts_mint(), &mem[0], 0);
    let unstake = with_floors(ix(
        PROOF_ID,
        a::UnstakeResolver {
            wallet: mem[0],
            proof_config: p::proof_config(),
            resolver: p::resolver(&mem[0]),
            registry: p::registry(),
            to,
            stake_vault: p::stake_vault(),
            proof_auth: p::proof_auth(),
            token_program: TOKEN_ID,
        },
        i::UnstakeResolver {},
    ));
    expect_code(send(&mut env.svm, &[unstake.clone()], kp(&mem[0]), &[]), pe(ProofError::SeatOpen));
    // the exit may be announced while seated; the stake is only released once the seat settles
    ok(send(&mut env.svm, &[request_unstake_ix(&mem[0])], kp(&mem[0]), &[]));

    warp(&mut env.svm, 60 + params::NOTICE_SECS); // the panel closes the notice window plus the vote window after the draw
    expect_code(send(&mut env.svm, &[vote_ix(&mem[4], &panel_key, outcome::YES)], kp(&mem[4]), &[]), pe(ProofError::PanelClosed));
    // Seats cannot settle before the tally.
    expect_code(send(&mut env.svm, &[settle_seat_ix(&panel_key, &mem[0])], &payer, &[]), pe(ProofError::PanelStillOpen));
    ok(send(&mut env.svm, &[tally], &payer, &[]));
    let v: Verdict = fetch(&env.svm, &vkey);
    assert_eq!((v.outcome, v.status), (outcome::YES, status::PROVISIONAL));
    assert_eq!(v.dispute_ends_at, T0 + 60 + params::NOTICE_SECS + 600);

    for w in &mem {
        let r = ok(send(&mut env.svm, &[settle_seat_ix(&panel_key, w)], &payer, &[]));
        if *w == mem[0] {
            println!("settle_seat (with rep CPI) CU: {}", r.compute_units_consumed);
        }
    }
    expect_code(send(&mut env.svm, &[settle_seat_ix(&panel_key, &mem[0])], &payer, &[]), pe(ProofError::SeatSettled));
    let stake_of = |svm: &LiteSVM, w: &Pubkey| fetch::<Resolver>(svm, &p::resolver(w)).stake;
    let rep_of = |svm: &LiteSVM, w: &Pubkey| fetch::<onair_core::Profile>(svm, &p::profile(w)).rep;
    for w in &mem[0..3] {
        assert_eq!(stake_of(&env.svm, w), params::RESOLVER_STAKE);
        assert_eq!(rep_of(&env.svm, w), 610);
    }
    assert_eq!(stake_of(&env.svm, &mem[3]), params::RESOLVER_STAKE * 95 / 100);
    assert_eq!(rep_of(&env.svm, &mem[3]), 580);
    assert_eq!(stake_of(&env.svm, &mem[4]), params::RESOLVER_STAKE * 99 / 100);
    assert_eq!(rep_of(&env.svm, &mem[4]), 595);
    let cfg: ProofConfig = fetch(&env.svm, &p::proof_config());
    assert_eq!(cfg.penalty_pool, 600 * PTS_UNIT);
    let reg: ResolverRegistry = fetch(&env.svm, &p::registry());
    assert!(reg.entries.iter().all(|e| e.open_seats == 0));
    let e3 = reg.entries.iter().find(|e| e.wallet == mem[3]).unwrap();
    assert_eq!(e3.weight, 9_500 * 580);

    // Now the seat is settled, the resolver may leave (with what is left of the stake) once the exit delay passed.
    warp(&mut env.svm, params::EXIT_DELAY_SECS);
    ok(send(&mut env.svm, &[unstake], kp(&mem[0]), &[]));
    assert_eq!(token_balance(&env.svm, &to), params::RESOLVER_STAKE);
}

/// Wave 1g item 5: a panel decides only with a majority of all its seats. One colluding seat voting while the
/// rest stay silent no longer sets a Grade M outcome (the review ends VOID, still PROVISIONAL and disputable),
/// and no longer overturns a verdict on dispute (it stands).
#[test]
fn one_seat_cannot_decide_a_panel() {
    // review panel: 5 seats, a single YES vote
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let rs: Vec<Keypair> = (0..5).map(|_| make_resolver(&mut env)).collect();
    let s = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    let payer = funded(&mut env.svm);
    ready_panel_slot(&mut env.svm, &vp(&s));
    ok(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]));
    let vkey = vp(&s);
    let panel_key = p::panel(&vkey, panel_kind::REVIEW);
    let panel: Panel = fetch(&env.svm, &panel_key);
    assert_eq!(panel.members.len(), 5);
    let w = panel.members[0];
    let k = rs.iter().find(|k| k.pubkey() == w).unwrap();
    ok(send(&mut env.svm, &[vote_ix(&w, &panel_key, outcome::NO)], k, &[]));
    warp(&mut env.svm, 60 + params::NOTICE_SECS);
    let tally = ix(PROOF_ID, a::TallyPanel { proof_config: p::proof_config(), floor_shard: p::floor_of(&s), panel: panel_key, verdict: vkey }, i::TallyPanel {});
    ok(send(&mut env.svm, &[tally], &payer, &[]));
    let panel: Panel = fetch(&env.svm, &panel_key);
    assert!(!panel.has_majority);
    let v: Verdict = fetch(&env.svm, &vkey);
    assert_eq!((v.outcome, v.status), (outcome::VOID, status::PROVISIONAL), "no majority of seats: VOID, disputable");

    // dispute panel: one seat votes to overturn, the rest stay silent: the verdict stands
    let mut d = dispute_setup();
    let creator = p::creator(&d.env.auth.pubkey());
    let dk = d.disputer.pubkey();
    ok(send(&mut d.env.svm, &[open_dispute_ix(&dk, &d.subj, &creator, &d.dtoken, 0, outcome::NO)], &d.disputer, &[]));
    let payer = funded(&mut d.env.svm);
    ready_panel_slot(&mut d.env.svm, &vp(&d.subj));
    ok(send(&mut d.env.svm, &[draw_ix(&payer.pubkey(), &d.subj, &creator, panel_kind::DISPUTE, true, &dk)], &payer, &[]));
    vote_all(&mut d, panel_kind::DISPUTE, &[outcome::NO]);
    warp(&mut d.env.svm, 61 + params::NOTICE_SECS);
    ok(send(&mut d.env.svm, &[rule_ix(&d.subj, &creator, 0, &d.dtoken, &d.disputer.pubkey(), &payer.pubkey())], &payer, &[]));
    let v: Verdict = fetch(&d.env.svm, &vp(&d.subj));
    assert_eq!((v.status, v.outcome), (status::FINAL, outcome::YES), "one overturn vote of several seats does not overturn");
    assert_eq!(fetch::<Dispute>(&d.env.svm, &p::dispute(&vp(&d.subj))).status, dispute_status::UPHELD);
}

// ------------------------------------------------------------------ disputes

struct DisputeEnv {
    env: Env,
    resolvers: Vec<Keypair>,
    subj: Pubkey,
    disputer: Keypair,
    dtoken: Pubkey,
}

fn dispute_setup() -> DisputeEnv {
    let mut env = setup();
    let resolvers: Vec<Keypair> = (0..5).map(|_| make_resolver(&mut env)).collect();
    let subj = settle_f(&mut env, outcome::YES);
    // onair_calls records the pot: 200 points.
    let admin = env.core.admin.pubkey();
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &subj, 0, 200 * PTS_UNIT)], &admin));
    let disputer = funded(&mut env.svm);
    let dtoken = ata_account(&mut env.svm, &p::pts_mint(), &disputer.pubkey(), 100 * PTS_UNIT);
    DisputeEnv { env, resolvers, subj, disputer, dtoken }
}

fn vote_all(d: &mut DisputeEnv, kind: u8, choices: &[u8]) -> Vec<Pubkey> {
    let panel_key = p::panel(&vp(&d.subj), kind);
    let panel: Panel = fetch(&d.env.svm, &panel_key);
    for (w, c) in panel.members.iter().zip(choices) {
        let k = d.resolvers.iter().find(|k| k.pubkey() == *w).unwrap();
        ok(send(&mut d.env.svm, &[vote_ix(w, &panel_key, *c)], k, &[]));
    }
    panel.members
}

#[test]
fn record_pot_only_by_calls_caller_once() {
    let mut env = setup();
    let s = settle_f(&mut env, outcome::YES);
    let admin = env.core.admin.pubkey();
    expect_code(send_unchecked(&mut env.svm, &[record_pot_ix(&p::proof_caller(), &s, 0, 1)], &admin), pe(ProofError::UnauthorizedCaller));
    expect_code(send(&mut env.svm, &[record_pot_ix(&admin, &s, 0, 1)], &env.core.admin, &[]), pe(ProofError::UnauthorizedCaller));
    expect_code(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s, 2, 1)], &admin), pe(ProofError::BadMode));
    // Any valid mode is recorded (wave 1e: a verdict under the wrong mode must stay disputable).
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s, 1, 77)], &admin));
    assert_eq!(fetch::<Verdict>(&env.svm, &vp(&s)).pot, 77);
    expect_code(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s, 0, 78)], &admin), pe(ProofError::AlreadySet));
}

#[test]
fn dispute_overturn_slashes_bond_and_never_claws_back() {
    let mut d = dispute_setup();
    let creator = p::creator(&d.env.auth.pubkey());
    let dk = d.disputer.pubkey();
    let start = token_balance(&d.env.svm, &d.dtoken);

    // Claiming the same outcome is refused.
    expect_code(
        send(&mut d.env.svm, &[open_dispute_ix(&dk, &d.subj, &creator, &d.dtoken, 0, outcome::YES)], &d.disputer, &[]),
        pe(ProofError::SameOutcome),
    );
    let m = ok(send(&mut d.env.svm, &[open_dispute_ix(&dk, &d.subj, &creator, &d.dtoken, 0, outcome::NO)], &d.disputer, &[]));
    println!("open_dispute CU: {}", m.compute_units_consumed);
    // Bond = 10% of the 200-point pot = 20 points.
    assert_eq!(token_balance(&d.env.svm, &d.dtoken), start - 20 * PTS_UNIT);
    assert_eq!(token_balance(&d.env.svm, &p::escrow(0)), 20 * PTS_UNIT);
    let vkey = vp(&d.subj);
    assert_eq!(fetch::<Verdict>(&d.env.svm, &vkey).status, status::DISPUTED);
    assert_eq!(fetch::<Creator>(&d.env.svm, &creator).disputes_open, 1);
    // One dispute per verdict.
    expect_fail(send(&mut d.env.svm, &[open_dispute_ix(&dk, &d.subj, &creator, &d.dtoken, 0, outcome::VOID)], &d.disputer, &[]));
    // Finalize is not possible while disputed.
    warp(&mut d.env.svm, 600);
    expect_code(send(&mut d.env.svm, &[finalize_ix(&d.subj)], &d.disputer, &[]), pe(ProofError::BadStatus));

    // A dispute panel needs the dispute account.
    let payer = funded(&mut d.env.svm);
    ready_panel_slot(&mut d.env.svm, &vp(&d.subj));
    expect_code(
        send(&mut d.env.svm, &[draw_ix(&payer.pubkey(), &d.subj, &creator, panel_kind::DISPUTE, false, &dk)], &payer, &[]),
        pe(ProofError::NoDispute),
    );
    ok(send(&mut d.env.svm, &[draw_ix(&payer.pubkey(), &d.subj, &creator, panel_kind::DISPUTE, true, &dk)], &payer, &[]));
    // Ruling waits for the panel.
    let rule = rule_ix(&d.subj, &creator, 0, &d.dtoken, &d.disputer.pubkey(), &payer.pubkey());
    expect_code(send(&mut d.env.svm, &[rule.clone()], &payer, &[]), pe(ProofError::PanelStillOpen));
    let members = vote_all(&mut d, panel_kind::DISPUTE, &[outcome::NO, outcome::NO, outcome::NO, outcome::YES, outcome::NO]);
    assert_eq!(members.len(), 5, "11 seats wanted, 5 resolvers available");

    let pool_before = token_balance(&d.env.svm, &p::dispute_pool(0));
    let m = ok(send(&mut d.env.svm, &[rule], &payer, &[]));
    println!("rule_dispute (overturn: slash + refund + reward CPIs) CU: {}", m.compute_units_consumed);
    let v: Verdict = fetch(&d.env.svm, &vkey);
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::OVERTURNED, outcome::NO, outcome::YES));
    let disp: Dispute = fetch(&d.env.svm, &p::dispute(&vkey));
    assert_eq!(disp.status, dispute_status::OVERTURNED);
    // Slash = min(bond 1000, max(pot 200, dispute bond 20)) = 200 points.
    assert_eq!((disp.slashed, disp.reward), (200 * PTS_UNIT, 20 * PTS_UNIT));
    let c: Creator = fetch(&d.env.svm, &creator);
    assert_eq!((c.bond[0], c.slashed[0], c.disputes_open), (800 * PTS_UNIT, 200 * PTS_UNIT, 0));
    // Disputer: bond back plus a 20-point reward from the pool.
    assert_eq!(token_balance(&d.env.svm, &d.dtoken), start + 20 * PTS_UNIT);
    assert_eq!(token_balance(&d.env.svm, &p::escrow(0)), 0);
    // The rest of the slash stays in the dispute pool for the wronged side (onair_calls pays it out).
    assert_eq!(token_balance(&d.env.svm, &p::dispute_pool(0)), pool_before + 180 * PTS_UNIT);
    // Overturned verdicts do not finalize; the payout already made under YES is never reversed here.
    expect_code(send(&mut d.env.svm, &[finalize_ix(&d.subj)], &payer, &[]), pe(ProofError::BadStatus));
    expect_code(send(&mut d.env.svm, &[rule_ix(&d.subj, &creator, 0, &d.dtoken, &d.disputer.pubkey(), &payer.pubkey())], &payer, &[]), pe(ProofError::PanelClosed));

    // Panel seats settle against the ruling: the lone YES voter was wrong.
    let panel_key = p::panel(&vkey, panel_kind::DISPUTE);
    for w in &members {
        ok(send(&mut d.env.svm, &[settle_seat_ix(&panel_key, w)], &payer, &[]));
    }
    assert_eq!(fetch::<Resolver>(&d.env.svm, &p::resolver(&members[3])).stake, params::RESOLVER_STAKE * 95 / 100);
    assert_eq!(fetch::<Resolver>(&d.env.svm, &p::resolver(&members[0])).votes_correct, 1);
}

#[test]
fn dispute_upheld_keeps_verdict_and_bond_funds_pool() {
    let mut d = dispute_setup();
    let creator = p::creator(&d.env.auth.pubkey());
    let dk = d.disputer.pubkey();
    let start = token_balance(&d.env.svm, &d.dtoken);
    ok(send(&mut d.env.svm, &[open_dispute_ix(&dk, &d.subj, &creator, &d.dtoken, 0, outcome::NO)], &d.disputer, &[]));
    let payer = funded(&mut d.env.svm);
    ready_panel_slot(&mut d.env.svm, &vp(&d.subj));
    ok(send(&mut d.env.svm, &[draw_ix(&payer.pubkey(), &d.subj, &creator, panel_kind::DISPUTE, true, &dk)], &payer, &[]));
    // Two votes only (YES, NO) and the window runs out: no majority, verdict stands.
    let panel_key = p::panel(&vp(&d.subj), panel_kind::DISPUTE);
    let panel: Panel = fetch(&d.env.svm, &panel_key);
    for (w, c) in panel.members.iter().zip([outcome::YES, outcome::NO]) {
        let k = d.resolvers.iter().find(|k| k.pubkey() == *w).unwrap();
        ok(send(&mut d.env.svm, &[vote_ix(w, &panel_key, c)], k, &[]));
    }
    warp(&mut d.env.svm, 61 + params::NOTICE_SECS);
    let pool_before = token_balance(&d.env.svm, &p::dispute_pool(0));
    let m = ok(send(&mut d.env.svm, &[rule_ix(&d.subj, &creator, 0, &d.dtoken, &d.disputer.pubkey(), &payer.pubkey())], &payer, &[]));
    println!("rule_dispute (upheld) CU: {}", m.compute_units_consumed);
    let v: Verdict = fetch(&d.env.svm, &vp(&d.subj));
    assert_eq!((v.status, v.outcome), (status::FINAL, outcome::YES));
    let c: Creator = fetch(&d.env.svm, &creator);
    assert_eq!((c.bond[0], c.disputes_open), (1_000 * PTS_UNIT, 0));
    assert_eq!(token_balance(&d.env.svm, &d.dtoken), start - 20 * PTS_UNIT);
    assert_eq!(token_balance(&d.env.svm, &p::dispute_pool(0)), pool_before + 20 * PTS_UNIT);
    assert_eq!(fetch::<Dispute>(&d.env.svm, &p::dispute(&vp(&d.subj))).status, dispute_status::UPHELD);
}

#[test]
fn dispute_timing_bond_bounds_and_excluded_disputers() {
    let mut env = setup();
    for _ in 0..3 {
        make_resolver(&mut env); // a panel must be drawable for a dispute to open (wave 1f)
    }
    let creator = p::creator(&env.auth.pubkey());
    let admin = env.core.admin.pubkey();
    let disputer = funded(&mut env.svm);
    let dk = disputer.pubkey();
    let dtoken = ata_account(&mut env.svm, &p::pts_mint(), &dk, 100 * PTS_UNIT);
    // One open dispute per wallet: each further dispute below comes from a fresh wallet.
    let mut fresh = |env: &mut Env| {
        let w = funded(&mut env.svm);
        let t = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), 100 * PTS_UNIT);
        (w, t)
    };

    // No pot recorded: refused (any non-market subject, whoever owns the account). A small pot: 5-point floor.
    let s = settle_f(&mut env, outcome::YES);
    expect_code(send(&mut env.svm, &[open_dispute_ix(&dk, &s, &creator, &dtoken, 0, outcome::VOID)], &disputer, &[]), pe(ProofError::PotNotRecorded));
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s, 0, 10 * PTS_UNIT)], &admin));
    ok(send(&mut env.svm, &[open_dispute_ix(&dk, &s, &creator, &dtoken, 0, outcome::VOID)], &disputer, &[]));
    assert_eq!(fetch::<Dispute>(&env.svm, &p::dispute(&vp(&s))).bond, 5 * PTS_UNIT);

    // Huge pot: capped at 50 points.
    let s2 = settle_f(&mut env, outcome::YES);
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s2, 0, 1_000_000 * PTS_UNIT)], &admin));
    let (w2, t2) = fresh(&mut env);
    ok(send(&mut env.svm, &[open_dispute_ix(&w2.pubkey(), &s2, &creator, &t2, 0, outcome::NO)], &w2, &[]));
    assert_eq!(fetch::<Dispute>(&env.svm, &p::dispute(&vp(&s2))).bond, 50 * PTS_UNIT);

    // Window: open at +599 s is fine, +600 s is too late.
    let s3 = settle_f(&mut env, outcome::NO);
    let s4 = settle_f(&mut env, outcome::NO);
    for x in [&s3, &s4] {
        ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), x, 0, 10 * PTS_UNIT)], &admin));
    }
    warp(&mut env.svm, 599);
    let (w3, t3) = fresh(&mut env);
    ok(send(&mut env.svm, &[open_dispute_ix(&w3.pubkey(), &s3, &creator, &t3, 0, outcome::YES)], &w3, &[]));
    warp(&mut env.svm, 1);
    let (w4, t4) = fresh(&mut env);
    expect_code(
        send(&mut env.svm, &[open_dispute_ix(&w4.pubkey(), &s4, &creator, &t4, 0, outcome::YES)], &w4, &[]),
        pe(ProofError::DisputeWindowClosed),
    );

    // A PENDING Grade M verdict cannot be disputed (it has no outcome yet; its review snapshot is in place).
    let s5 = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s5, outcome::YES, false, 5_000)], &vk, &[]));
    expect_fail(send(&mut env.svm, &[open_dispute_ix(&dk, &s5, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]));

    // Excluded wallets cannot dispute.
    let s6 = settle_f(&mut env, outcome::YES);
    let x = funded(&mut env.svm);
    let xt = token_account(&mut env.svm, &p::pts_mint(), &x.pubkey(), 100 * PTS_UNIT);
    ok(send(&mut env.svm, &[set_excluded_ix(&admin, &x.pubkey(), 4)], &env.core.admin, &[]));
    expect_code(send(&mut env.svm, &[open_dispute_ix(&x.pubkey(), &s6, &creator, &xt, 0, outcome::NO)], &x, &[]), pe(ProofError::WalletExcluded));

    // Real mode: bond is in wrapped SOL with the point-equivalent unit (min 5 x 0.01 SOL). P1-01: a Real dispute is heard
    // by the wSOL-staked pool, so the pool needs its three resolvers, and the disputer an eligibility pass (P1-10).
    init_real_pool(&mut env);
    for _ in 0..3 {
        make_resolver_real(&mut env);
    }
    bond(&mut env.svm, &env.auth, 1, SOL);
    let sr = subject(&mut env.svm);
    let root = [7u8; 32];
    let m = msg(grade::FEED, 1, &sr, outcome::YES, &root, 0);
    let payer = funded(&mut env.svm);
    ok(send(
        &mut env.svm,
        &[ed25519_ix(&env.feed, &m), settle_ix(&payer.pubkey(), &creator, &sr, grade::FEED, 1, outcome::YES, root, 0, false)],
        &payer,
        &[],
    ));
    let (w5, _t5) = fresh(&mut env);
    ok(send(&mut env.svm, &[claim_ix(&w5.pubkey())], &w5, &[]));
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &w5.pubkey())], &env.core.admin, &[]));
    let wsol = token_account(&mut env.svm, &NATIVE_MINT, &w5.pubkey(), SOL);
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &sr, 1, 1)], &admin));
    // Using a points account for a Real verdict is refused.
    let t5 = token_account(&mut env.svm, &p::pts_mint(), &w5.pubkey(), 100 * PTS_UNIT);
    expect_code(send(&mut env.svm, &[open_dispute_ix(&w5.pubkey(), &sr, &creator, &t5, 1, outcome::NO)], &w5, &[]), pe(ProofError::BadMode));
    ok(send(&mut env.svm, &[open_dispute_ix(&w5.pubkey(), &sr, &creator, &wsol, 1, outcome::NO)], &w5, &[]));
    assert_eq!(token_balance(&env.svm, &p::escrow(1)), 50_000_000);
    assert_eq!(fetch::<Creator>(&env.svm, &creator).disputes_open, 4);
}

// ------------------------------------------------------------------ wave 1c regressions

/// Finding 1: a verdict is bound to the creator that wrote it. Another creator writing "a verdict for
/// the same subject" lands at its own PDA and never at (or in place of) the real creator's.
#[test]
fn another_creator_cannot_squat_a_subject_verdict() {
    let mut env = setup();
    let a_creator = p::creator(&env.auth.pubkey());
    let (auth_b, feed_b) = register_creator(&mut env.svm);
    let b_creator = p::creator(&auth_b.pubkey());
    let payer = funded(&mut env.svm);
    let s = subject(&mut env.svm);
    let root = [7u8; 32];

    // B tries to write its signed verdict into A's verdict address: the PDA seeds refuse it.
    let m_b = msg(grade::FEED, 0, &s, outcome::NO, &root, 0);
    let mut into_a = settle_ix(&payer.pubkey(), &b_creator, &s, grade::FEED, 0, outcome::NO, root, 0, false);
    into_a.accounts[3].pubkey = p::verdict(&a_creator, &s);
    expect_fail(send(&mut env.svm, &[ed25519_ix(&feed_b, &m_b), into_a], &payer, &[]));

    // B settles first under its own creator: the verdict sits at B's PDA only.
    ok(send(
        &mut env.svm,
        &[ed25519_ix(&feed_b, &m_b), settle_ix(&payer.pubkey(), &b_creator, &s, grade::FEED, 0, outcome::NO, root, 0, false)],
        &payer,
        &[],
    ));
    assert!(!exists(&env.svm, &p::verdict(&a_creator, &s)));
    // B can also commit + reveal a question for the same subject (again only under B).
    let s2 = subject(&mut env.svm);
    let (q, salt) = ([3u8; 32], [9u8; 32]);
    let hash = messages::question_commitment(&s2, &q, outcome::YES, &salt);
    ok(send(&mut env.svm, &[commit_ix(&payer.pubkey(), &feed_b.pubkey(), &b_creator, &s2, commit_kind::QUESTION, hash)], &payer, &[&feed_b]));
    ok(send(
        &mut env.svm,
        &[ix(
            PROOF_ID,
            a::Reveal {
                payer: payer.pubkey(),
                signer: feed_b.pubkey(),
                proof_config: p::proof_config(),
                floor_shard: p::floor_of(&s2),
                creator: b_creator,
                commitment: p::commit(&b_creator, &s2, commit_kind::QUESTION),
                verdict: p::verdict(&b_creator, &s2),
                system_program: SYSTEM_ID,
            },
            i::Reveal { subject: s2, mode: 0, question_hash: q, answer: outcome::YES, salt },
        )
        .with_subject(&s2)],
        &payer,
        &[&feed_b],
    ));
    assert!(!exists(&env.svm, &p::verdict(&a_creator, &s2)));
    assert!(!exists(&env.svm, &p::commit(&a_creator, &s2, commit_kind::QUESTION)));

    // The real creator still settles both subjects at its own addresses.
    for subj in [s, s2] {
        let m_a = msg(grade::FEED, 0, &subj, outcome::YES, &root, 0);
        ok(send(
            &mut env.svm,
            &[ed25519_ix(&env.feed, &m_a), settle_ix(&payer.pubkey(), &a_creator, &subj, grade::FEED, 0, outcome::YES, root, 0, false)],
            &payer,
            &[],
        ));
        let v: Verdict = fetch(&env.svm, &p::verdict(&a_creator, &subj));
        assert_eq!((v.creator, v.outcome), (a_creator, outcome::YES));
    }
    assert_eq!(fetch::<Verdict>(&env.svm, &p::verdict(&b_creator, &s)).creator, b_creator);
}

/// Finding 8: the panel seed comes from the SlotHashes entry of a slot committed in the past (when the
/// verdict went PENDING / DISPUTED), the draw waits for it, and an aged-out hash can be recommitted.
#[test]
fn panel_draw_uses_committed_future_slot_and_recommits_when_aged_out() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let s = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    for _ in 0..5 {
        make_resolver(&mut env);
    }
    let slot0: solana_clock::Clock = env.svm.get_sysvar();
    ok(send(&mut env.svm, &[ai_ix(&env.verdict_key.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!(v.panel_slot, slot0.slot + params::PANEL_DELAY_SLOTS);
    let payer = funded(&mut env.svm);
    let draw = draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey());
    let recommit = ix(
        PROOF_ID,
        a::RecommitPanelSlot { verdict: vp(&s), slot_hashes: p::SLOT_HASHES, registry: p::registry(), snapshot: p::snapshot(&vp(&s)) },
        i::RecommitPanelSlot {},
    );

    // Too early: the committed slot has not passed.
    expect_code(send(&mut env.svm, &[draw.clone()], &payer, &[]), pe(ProofError::DrawTooEarly));
    expect_code(send(&mut env.svm, &[recommit.clone()], &payer, &[]), pe(ProofError::DrawTooEarly));

    // Past it, but SlotHashes no longer holds it (aged out): no draw, recommit instead.
    let mut clock: solana_clock::Clock = env.svm.get_sysvar();
    clock.slot = v.panel_slot + 600;
    env.svm.set_sysvar(&clock);
    set_slot_hashes(&mut env.svm, &[(clock.slot - 1, fake_slot_hash(clock.slot - 1))]);
    expect_code(send(&mut env.svm, &[draw.clone()], &payer, &[]), pe(ProofError::SlotHashUnavailable));
    // A fake sysvar account is refused.
    let mut fake = draw.clone();
    let n = fake.accounts.iter().position(|m| m.pubkey == p::SLOT_HASHES).unwrap();
    fake.accounts[n].pubkey = Keypair::new().pubkey();
    expect_code(send(&mut env.svm, &[fake], &payer, &[]), pe(ProofError::BadSlotHashes));
    ok(send(&mut env.svm, &[recommit.clone()], &payer, &[]));
    let v2: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!(v2.panel_slot, clock.slot + params::PANEL_DELAY_SLOTS);

    // Once the new slot's hash exists the draw goes through and recommit is refused.
    ready_panel_slot(&mut env.svm, &vp(&s));
    expect_code(send(&mut env.svm, &[recommit.clone()], &payer, &[]), pe(ProofError::SlotHashAvailable));
    ok(send(&mut env.svm, &[draw], &payer, &[]));
    let panel: Panel = fetch(&env.svm, &p::panel(&vp(&s), panel_kind::REVIEW));
    assert_eq!(panel.draw_slot, v2.panel_slot);
    assert_eq!(panel.seed, messages::panel_seed(&s, &v2.evidence_root, panel_kind::REVIEW, v2.panel_slot, &fake_slot_hash(v2.panel_slot)));

    // A settled (PROVISIONAL) verdict never recommits (it has no snapshot either).
    let sf = settle_f(&mut env, outcome::YES);
    let rc = ix(
        PROOF_ID,
        a::RecommitPanelSlot { verdict: vp(&sf), slot_hashes: p::SLOT_HASHES, registry: p::registry(), snapshot: p::snapshot(&vp(&sf)) },
        i::RecommitPanelSlot {},
    );
    expect_fail(send(&mut env.svm, &[rc], &payer, &[]));
}

// ------------------------------------------------------------------ wave 1d regressions

fn lapse_dispute_ix(subj: &Pubkey, creator: &Pubkey, mode: u8, disputer_token: &Pubkey, sp: &Pubkey, disputer: &Pubkey, payer: &Pubkey) -> Instruction {
    let v = vp(subj);
    ix(
        PROOF_ID,
        a::LapseDispute {
            proof_config: p::proof_config(),
            verdict: v,
            dispute: p::dispute(&v),
            panel: p::panel(&v, panel_kind::DISPUTE),
            snapshot: p::snapshot(&v),
            snapshot_payer: *sp,
            core_config: p::config(),
            creator: *creator,
            proof_caller: p::proof_caller(),
            proof_auth: p::proof_auth(),
            escrow: p::escrow(mode),
            disputer_token: *disputer_token,
            mint: mode_mint(mode),
            disputer: *disputer,
            payer: *payer,
            associated_token_program: ATA_ID,
            system_program: SYSTEM_ID,
            core_program: CORE_ID,
            token_program: TOKEN_ID,
            registry: p::registry(),
            disputer_lock: p::disputer_lock(disputer),
        },
        i::LapseDispute {},
    )
}

fn lapse_review_ix(subj: &Pubkey, sp: &Pubkey) -> Instruction {
    let v = vp(subj);
    ix(
        PROOF_ID,
        a::LapseReview { verdict: v, panel: p::panel(&v, panel_kind::REVIEW), snapshot: p::snapshot(&v), snapshot_payer: *sp, registry: p::registry() },
        i::LapseReview {},
    )
}

fn unstake_ix(w: &Pubkey, to: &Pubkey) -> Instruction {
    with_floors(ix(
        PROOF_ID,
        a::UnstakeResolver {
            wallet: *w,
            proof_config: p::proof_config(),
            resolver: p::resolver(w),
            registry: p::registry(),
            to: *to,
            stake_vault: p::stake_vault(),
            proof_auth: p::proof_auth(),
            token_program: TOKEN_ID,
        },
        i::UnstakeResolver {},
    ))
}

/// N3: the draw reads the registry snapshot frozen when the panel slot was committed. Staking, unstaking
/// (swap_remove reorders the registry) and a creator feed-key change after the slot hash is public leave
/// the panel exactly as the snapshot predicts.
#[test]
fn panel_draw_cannot_be_ground_after_the_slot_hash_is_public() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let s = subject(&mut env.svm);
    let vk = env.verdict_key.insecure_clone();
    // The creator's own wallet is staked first: barred (weight 0) and so never locked by the snapshot.
    let admin = env.core.admin.pubkey();
    let auth = env.auth.insecure_clone();
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &auth.pubkey())], &env.core.admin, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &auth.pubkey(), 2_000)], &env.core.admin, &[]));
    let af = token_account(&mut env.svm, &p::pts_mint(), &auth.pubkey(), params::RESOLVER_STAKE);
    ok(send(&mut env.svm, &[stake_ix(&auth.pubkey(), &af)], &auth, &[]));
    let rs: Vec<Keypair> = (0..6).map(|_| make_resolver(&mut env)).collect();
    ok(send(&mut env.svm, &[ai_ix(&vk.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    let vkey = vp(&s);
    let snap: onair_proof::DrawSnapshot = fetch(&env.svm, &p::snapshot(&vkey));
    assert_eq!(snap.entries.len(), 7);
    assert_eq!((snap.entries[0].wallet, snap.entries[0].weight), (auth.pubkey(), 0));
    assert_eq!(snap.payer, vk.pubkey());

    // The slot hash is now public: anyone can compute the draw from the snapshot.
    ready_panel_slot(&mut env.svm, &vkey);
    let v: Verdict = fetch(&env.svm, &vkey);
    let seed = messages::panel_seed(&s, &v.evidence_root, panel_kind::REVIEW, v.panel_slot, &fake_slot_hash(v.panel_slot));
    let weights: Vec<u64> = snap.entries.iter().map(|e| e.weight).collect();
    let expected: Vec<Pubkey> = onair_proof::draw_weighted(&seed, &weights, 5).into_iter().map(|j| snap.entries[j].wallet).collect();

    // Grind attempts in between: the barred creator wallet leaves (swap_remove reorders the registry), a
    // newcomer stakes, and the creator points its feed key at a drawn resolver to have it barred. Snapshot
    // members are locked: an unpicked one cannot leave before the draw (wave 1e).
    let ato = token_account(&mut env.svm, &p::pts_mint(), &auth.pubkey(), 0);
    announce_exit(&mut env.svm, &env.auth.insecure_clone());
    ok(send(&mut env.svm, &[unstake_ix(&auth.pubkey(), &ato)], &auth, &[]));
    let out = rs.iter().find(|k| !expected.contains(&k.pubkey())).unwrap();
    let to = token_account(&mut env.svm, &p::pts_mint(), &out.pubkey(), 0);
    expect_code(send(&mut env.svm, &[unstake_ix(&out.pubkey(), &to)], out, &[]), pe(ProofError::SeatOpen));
    make_resolver(&mut env);
    let old_feed = fetch::<Creator>(&env.svm, &creator).feed_key;
    let fk = ix(
        CORE_ID,
        onair_core::accounts::SetFeedKey {
            authority: auth.pubkey(),
            creator,
            new_key_excluded: p::excluded(&expected[0]),
            new_feed_key_claim: p::feed_key_claim(&expected[0]),
            old_feed_key_claim: p::feed_key_claim(&old_feed),
            system_program: SYSTEM_ID,
        },
        onair_core::instruction::SetFeedKey { new_key: expected[0] },
    );
    ok(send(&mut env.svm, &[fk], &auth, &[]));
    assert_eq!(fetch::<Creator>(&env.svm, &creator).feed_key, expected[0]);
    assert_ne!(fetch::<ResolverRegistry>(&env.svm, &p::registry()).entries.iter().map(|e| e.wallet).collect::<Vec<_>>(),
        snap.entries.iter().map(|e| e.wallet).collect::<Vec<_>>());

    let payer = funded(&mut env.svm);
    let lamports_before = env.svm.get_account(&vk.pubkey()).unwrap().lamports;
    ok(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]));
    let panel: Panel = fetch(&env.svm, &p::panel(&vkey, panel_kind::REVIEW));
    assert_eq!(panel.members, expected);
    // The snapshot closes into its payer; only the payer it names can receive it.
    assert!(!exists(&env.svm, &p::snapshot(&vkey)));
    assert!(env.svm.get_account(&vk.pubkey()).unwrap().lamports > lamports_before);
    // The draw released the snapshot's locks: the unpicked resolver may leave now, a seated one may not.
    announce_exit(&mut env.svm, out);
    ok(send(&mut env.svm, &[unstake_ix(&out.pubkey(), &to)], out, &[]));
    let seated = rs.iter().find(|k| expected.contains(&k.pubkey())).unwrap();
    let sto = token_account(&mut env.svm, &p::pts_mint(), &seated.pubkey(), 0);
    expect_code(send(&mut env.svm, &[unstake_ix(&seated.pubkey(), &sto)], seated, &[]), pe(ProofError::SeatOpen));
}

/// N3: snapshot hygiene. A PENDING verdict needs its snapshot account, a fast-path one refuses it, and the
/// draw refuses a rent receiver other than the snapshot's payer.
#[test]
fn draw_snapshot_account_rules() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let vk = env.verdict_key.insecure_clone();
    for _ in 0..3 {
        make_resolver(&mut env);
    }
    let s = subject(&mut env.svm);
    let mut no_snap = ai_ix(&vk.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000);
    // Anchor encodes a missing optional account as the program id.
    let n = no_snap.accounts.iter().position(|m| m.pubkey == p::snapshot(&vp(&s))).unwrap();
    no_snap.accounts[n] = solana_instruction::AccountMeta::new_readonly(PROOF_ID, false);
    expect_code(send(&mut env.svm, &[no_snap], &vk, &[]), pe(ProofError::BadSnapshot));
    let s2 = subject(&mut env.svm);
    let mut extra = ai_ix(&vk.pubkey(), &env.auth.pubkey(), &s2, outcome::YES, true, 9_500);
    let n = extra.accounts.iter().position(|m| m.pubkey == PROOF_ID).unwrap();
    extra.accounts[n] = solana_instruction::AccountMeta::new(p::snapshot(&vp(&s2)), false);
    expect_code(send(&mut env.svm, &[extra], &vk, &[]), pe(ProofError::BadSnapshot));

    ok(send(&mut env.svm, &[ai_ix(&vk.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    ready_panel_slot(&mut env.svm, &vp(&s));
    let payer = funded(&mut env.svm);
    expect_code(
        send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &payer.pubkey())], &payer, &[]),
        pe(ProofError::BadSnapshot),
    );
    ok(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]));
}

/// N4: a Grade M verdict nobody can review (too few resolvers) lapses to FINAL VOID after LAPSE_SECS, so the
/// subject refunds instead of staying locked. Not before the deadline.
#[test]
fn pending_review_lapses_to_void() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let vk = env.verdict_key.insecure_clone();
    let r = make_resolver(&mut env);
    let r2 = make_resolver(&mut env);
    announce_exit(&mut env.svm, &r);
    let s = subject(&mut env.svm);
    ok(send(&mut env.svm, &[ai_ix(&vk.pubkey(), &env.auth.pubkey(), &s, outcome::YES, false, 7_000)], &vk, &[]));
    // Wave 1f item 3: a snapshot nobody can draw a panel from (fewer than MIN_PANEL) takes no locks, so its
    // resolvers are not pinned for LAPSE_SECS.
    let reg: onair_proof::ResolverRegistry = fetch(&env.svm, &p::registry());
    assert!(reg.entries.iter().all(|e| e.open_seats == 0));
    let rto = token_account(&mut env.svm, &p::pts_mint(), &r.pubkey(), 0);
    ok(send(&mut env.svm, &[unstake_ix(&r.pubkey(), &rto)], &r, &[]));
    let _ = r2;
    ready_panel_slot(&mut env.svm, &vp(&s));
    let payer = funded(&mut env.svm);
    expect_code(
        send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s, &creator, panel_kind::REVIEW, false, &vk.pubkey())], &payer, &[]),
        pe(ProofError::NotEnoughResolvers),
    );
    warp(&mut env.svm, params::LAPSE_SECS - 1);
    expect_code(send(&mut env.svm, &[lapse_review_ix(&s, &vk.pubkey())], &payer, &[]), pe(ProofError::LapseTooEarly));
    warp(&mut env.svm, 1);
    // A Grade F verdict has nothing to lapse (and no snapshot).
    let sf = settle_f(&mut env, outcome::YES);
    expect_fail(send(&mut env.svm, &[lapse_review_ix(&sf, &vk.pubkey())], &payer, &[]));
    // Wave 1h item 5: the snapshot closes to whoever paid for it (the verdict key here), rent and all.
    let snap_rent = env.svm.get_account(&p::snapshot(&vp(&s))).unwrap().lamports;
    assert!(snap_rent > 0);
    let vk0 = env.svm.get_account(&vk.pubkey()).unwrap().lamports;
    let m = ok(send(&mut env.svm, &[lapse_review_ix(&s, &vk.pubkey())], &payer, &[]));
    println!("lapse_review CU: {}", m.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!((v.status, v.outcome), (status::FINAL, outcome::VOID));
    assert!(!exists(&env.svm, &p::snapshot(&vp(&s))));
    assert_eq!(env.svm.get_account(&vk.pubkey()).unwrap().lamports, vk0 + snap_rent, "rent back to the snapshot payer");
    expect_fail(send(&mut env.svm, &[lapse_review_ix(&s, &vk.pubkey())], &payer, &[]));
}

/// Wave 1f item 1: no verdict for a subject that does not exist yet (a predictable Call or MarketLink address
/// could otherwise carry a verdict that is FINAL before it opens) or that is a bare system account.
#[test]
fn verdict_refused_for_a_missing_or_system_owned_subject() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let payer = funded(&mut env.svm);
    let root = [7u8; 32];
    let try_settle = |env: &mut Env, s: &Pubkey| {
        let m = msg(grade::FEED, 0, s, outcome::YES, &root, 0);
        let ixs = [ed25519_ix(&env.feed, &m), settle_ix(&payer.pubkey(), &creator, s, grade::FEED, 0, outcome::YES, root, 0, false)];
        send(&mut env.svm, &ixs, &payer, &[])
    };
    let missing = Keypair::new().pubkey();
    expect_code(try_settle(&mut env, &missing), pe(ProofError::WrongSubject));
    // Lamports sent to the address make it a system account: still refused.
    env.svm.airdrop(&missing, 1_000_000).unwrap();
    expect_code(try_settle(&mut env, &missing), pe(ProofError::WrongSubject));
    assert!(!exists(&env.svm, &vp(&missing)));
    let real = subject(&mut env.svm);
    ok(try_settle(&mut env, &real));
}

/// Wave 1f item 2: a dispute nobody could hear (fewer than MIN_PANEL drawable resolvers) is refused, no bond is
/// taken, and the verdict follows its normal path. With enough resolvers, a dispute nobody drew a panel for
/// lapses after LAPSE_SECS to FINAL VOID (wave 1e rule), the bond comes back and the creator's dispute hold is
/// released; while it waits its snapshot pins the drawable resolvers (wave 1e item 2). Refused before the
/// deadline and once a panel was drawn.
#[test]
fn unhearable_dispute_is_refused_and_an_undrawn_one_lapses_to_void() {
    let mut env = setup();
    let creator = p::creator(&env.auth.pubkey());
    let admin = env.core.admin.pubkey();
    let mut rs: Vec<Keypair> = (0..2).map(|_| make_resolver(&mut env)).collect();
    let disputer = funded(&mut env.svm);
    let dk = disputer.pubkey();
    let dtoken = ata_account(&mut env.svm, &p::pts_mint(), &dk, 100 * PTS_UNIT);
    let payer = funded(&mut env.svm);

    // Two drawable resolvers: refused, nothing taken, the verdict finalizes as usual.
    let s0 = settle_f(&mut env, outcome::YES);
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s0, 0, 200 * PTS_UNIT)], &admin));
    expect_code(
        send(&mut env.svm, &[open_dispute_ix(&dk, &s0, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]),
        pe(ProofError::NotEnoughResolvers),
    );
    assert_eq!(token_balance(&env.svm, &dtoken), 100 * PTS_UNIT);
    assert_eq!(fetch::<Verdict>(&env.svm, &vp(&s0)).status, status::PROVISIONAL);
    assert!(!exists(&env.svm, &p::snapshot(&vp(&s0))));
    // The creator's own wallet staked as a resolver is barred, so it does not make the panel drawable.
    let auth = env.auth.insecure_clone();
    let from = token_account(&mut env.svm, &p::pts_mint(), &auth.pubkey(), params::RESOLVER_STAKE);
    let admin_kp = env.core.admin.insecure_clone();
    ok(send(&mut env.svm, &[claim_ix(&auth.pubkey())], &auth, &[]));
    ok(send(&mut env.svm, &[issue_pass_ix(&admin, &auth.pubkey())], &admin_kp, &[]));
    ok(send(&mut env.svm, &[rep_ix(&admin, &auth.pubkey(), 600)], &admin_kp, &[]));
    ok(send(&mut env.svm, &[stake_ix(&auth.pubkey(), &from)], &auth, &[]));
    expect_code(
        send(&mut env.svm, &[open_dispute_ix(&dk, &s0, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]),
        pe(ProofError::NotEnoughResolvers),
    );

    rs.push(make_resolver(&mut env));
    let s = settle_f(&mut env, outcome::YES);
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s, 0, 200 * PTS_UNIT)], &admin));
    ok(send(&mut env.svm, &[open_dispute_ix(&dk, &s, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]));
    assert_eq!(token_balance(&env.svm, &dtoken), 80 * PTS_UNIT);
    let snap: onair_proof::DrawSnapshot = fetch(&env.svm, &p::snapshot(&vp(&s)));
    assert_eq!(snap.barred[2], dk);
    // A resolver in the pending snapshot cannot unstake until it is drawn or lapses.
    let r0 = rs[0].insecure_clone();
    let r0to = token_account(&mut env.svm, &p::pts_mint(), &r0.pubkey(), 0);
    expect_code(send(&mut env.svm, &[unstake_ix(&r0.pubkey(), &r0to)], &r0, &[]), pe(ProofError::SeatOpen));
    warp(&mut env.svm, params::LAPSE_SECS - 1);
    expect_code(send(&mut env.svm, &[lapse_dispute_ix(&s, &creator, 0, &dtoken, &dk, &dk, &payer.pubkey())], &payer, &[]), pe(ProofError::LapseTooEarly));
    warp(&mut env.svm, 1);
    let m = ok(send(&mut env.svm, &[lapse_dispute_ix(&s, &creator, 0, &dtoken, &dk, &dk, &payer.pubkey())], &payer, &[]));
    println!("lapse_dispute CU: {}", m.compute_units_consumed);
    let v: Verdict = fetch(&env.svm, &vp(&s));
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::FINAL, outcome::VOID, outcome::YES));
    assert_eq!(fetch::<Dispute>(&env.svm, &p::dispute(&vp(&s))).status, dispute_status::LAPSED);
    assert_eq!(token_balance(&env.svm, &dtoken), 100 * PTS_UNIT);
    assert_eq!(token_balance(&env.svm, &p::escrow(0)), 0);
    assert_eq!(fetch::<Creator>(&env.svm, &creator).disputes_open, 0);
    expect_fail(send(&mut env.svm, &[lapse_dispute_ix(&s, &creator, 0, &dtoken, &dk, &dk, &payer.pubkey())], &payer, &[]));
    // The lapse released the snapshot lock.
    announce_exit(&mut env.svm, &r0);
    ok(send(&mut env.svm, &[unstake_ix(&r0.pubkey(), &r0to)], &r0, &[]));
    assert_eq!(token_balance(&env.svm, &r0to), params::RESOLVER_STAKE);

    // With a panel drawn there is nothing to lapse: the panel rules.
    for _ in 0..3 {
        make_resolver(&mut env);
    }
    let s2 = settle_f(&mut env, outcome::YES);
    ok(send_unchecked(&mut env.svm, &[record_pot_ix(&p::calls_caller(), &s2, 0, 200 * PTS_UNIT)], &admin));
    ok(send(&mut env.svm, &[open_dispute_ix(&dk, &s2, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]));
    ready_panel_slot(&mut env.svm, &vp(&s2));
    ok(send(&mut env.svm, &[draw_ix(&payer.pubkey(), &s2, &creator, panel_kind::DISPUTE, true, &dk)], &payer, &[]));
    warp(&mut env.svm, params::LAPSE_SECS);
    expect_fail(send(&mut env.svm, &[lapse_dispute_ix(&s2, &creator, 0, &dtoken, &dk, &dk, &payer.pubkey())], &payer, &[]));
}

/// N5: the pot guard no longer trusts the subject's owner. A call delegated to the ER (its owner is the
/// delegation program) or any other non-market subject needs its pot recorded. A MarketLink owned by
/// onair_markets sizes the bond from its Oracle liquidity instead (10%, clamped 5..50 units).
#[test]
fn dispute_bond_needs_a_pot_or_market_liquidity_whoever_owns_the_subject() {
    let mut env = setup();
    for _ in 0..3 {
        make_resolver(&mut env); // a panel must be drawable for a dispute to open (wave 1f)
    }
    let creator = p::creator(&env.auth.pubkey());
    let disputer = funded(&mut env.svm);
    let dk = disputer.pubkey();
    let dtoken = ata_account(&mut env.svm, &p::pts_mint(), &dk, 200 * PTS_UNIT);
    let put = |svm: &mut LiteSVM, key: &Pubkey, owner: Pubkey, data: Vec<u8>| {
        svm.set_account(*key, solana_account::Account { lamports: 10_000_000, data, owner, executable: false, rent_epoch: 0 }).unwrap();
    };

    // Delegated call: owned by the delegation program, no pot recorded.
    let s = settle_f(&mut env, outcome::YES);
    let delegation = anchor_lang::pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
    put(&mut env.svm, &s, delegation, vec![7u8; 128]);
    expect_code(send(&mut env.svm, &[open_dispute_ix(&dk, &s, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]), pe(ProofError::PotNotRecorded));

    // Market links: bond from lp_deposited at its pinned offset.
    let market = |lp: u64| {
        let mut d = vec![0u8; 8 + 340];
        d[..8].copy_from_slice(&onair_proof::market_link_discriminator());
        d[params::MARKET_LINK_LP_OFFSET..params::MARKET_LINK_LP_OFFSET + 8].copy_from_slice(&lp.to_le_bytes());
        d
    };
    for (lp, bond) in [(200 * PTS_UNIT, 20 * PTS_UNIT), (10_000 * PTS_UNIT, 50 * PTS_UNIT), (0, 5 * PTS_UNIT)] {
        let sm = settle_f(&mut env, outcome::YES);
        put(&mut env.svm, &sm, onair_proof::MARKETS_PROGRAM_ID, market(lp));
        // One open dispute per wallet: each market dispute comes from a fresh wallet.
        let w = funded(&mut env.svm);
        let wt = token_account(&mut env.svm, &p::pts_mint(), &w.pubkey(), 200 * PTS_UNIT);
        ok(send(&mut env.svm, &[open_dispute_ix(&w.pubkey(), &sm, &creator, &wt, 0, outcome::NO)], &w, &[]));
        assert_eq!(fetch::<Dispute>(&env.svm, &p::dispute(&vp(&sm))).bond, bond, "liquidity {lp}");
    }
    // An onair_markets account that is not a MarketLink is refused.
    let sx = settle_f(&mut env, outcome::YES);
    let mut bad = market(200 * PTS_UNIT);
    bad[0] ^= 0xFF;
    put(&mut env.svm, &sx, onair_proof::MARKETS_PROGRAM_ID, bad);
    expect_code(send(&mut env.svm, &[open_dispute_ix(&dk, &sx, &creator, &dtoken, 0, outcome::NO)], &disputer, &[]), pe(ProofError::WrongSubject));
}
