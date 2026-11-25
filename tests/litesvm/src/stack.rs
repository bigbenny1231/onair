//! The real Onair program stack for cross-program LiteSVM tests (included with #[path] from the
//! calls / perps / markets helpers and tests/e2e.rs).
//!
//! Every account another program owns is created by that program's own instructions: onair_core
//! (config, mode vaults, pass mint, creators, bonds, exclusions), onair_proof (config, escrows,
//! verdicts through settle_feed with a real Ed25519 precompile signature, window commit / reveal,
//! the AI verdict path, finalize, resolvers, panels, disputes) and quorum_vaults (registry, vaults
//! with their signer sets, deposits that mint shares, allowances through propose / approve /
//! set_allowance). The only fixtures written directly are plain SPL token balances for test
//! wallets (`h::token_account`), standing in for points a wallet already holds.
#![allow(dead_code, unused_imports, clippy::too_many_arguments)]

#[path = "core_proof_helpers.rs"]
pub mod h;

use h::*;
use litesvm::LiteSVM;
use onair_proof::{accounts as pa, commit_kind, grade, instruction as pi, messages, panel_kind, params};
use quorum_vaults::{accounts as qa, action, instruction as qi, seeds as qs, Policy};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use std::collections::HashMap;

pub const VAULTS_ID: Pubkey = quorum_vaults::ID;
pub const PERPS_ID: Pubkey = onair_perps::ID;
pub const MARKETS_ID: Pubkey = onair_markets::ID;
pub const COINS_ID: Pubkey = onair_coins::ID;
pub const PM_AMM_ID: Pubkey = anchor_lang::pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
pub const DBC_ID: Pubkey = anchor_lang::pubkey!("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");
pub const MPL_ID: Pubkey = anchor_lang::pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

pub fn so_path(name: &str) -> String {
    format!("{}/../../target/deploy/{name}.so", env!("CARGO_MANIFEST_DIR"))
}

/// Loads a built program; panics with the build hint when the .so is missing.
pub fn load(svm: &mut LiteSVM, id: Pubkey, name: &str) {
    svm.add_program_from_file(id, so_path(name))
        .unwrap_or_else(|e| panic!("{name}.so missing ({e:?}); run scripts/chain/test-all.sh or the build scripts first"));
}

/// bpf_loader_upgradeable.
pub const LOADER_V3: Pubkey = anchor_lang::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

/// Deploys `target/deploy/<name>.so` the way `solana program deploy` does: a Program account linking
/// to the ProgramData PDA, whose upgrade authority is `authority` (None = immutable). Programs whose
/// init instruction is gated on the upgrade authority (onair_calls init_config) need this instead of `load`.
pub fn deploy_upgradeable(svm: &mut LiteSVM, id: Pubkey, name: &str, authority: Option<Pubkey>) {
    let elf = std::fs::read(so_path(name)).unwrap_or_else(|e| panic!("{name}.so missing ({e:?})"));
    let pd = Pubkey::find_program_address(&[id.as_ref()], &LOADER_V3).0;
    let mut prog = vec![];
    prog.extend_from_slice(&2u32.to_le_bytes());
    prog.extend_from_slice(pd.as_ref());
    let mut data = vec![];
    data.extend_from_slice(&3u32.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    match authority {
        Some(a) => {
            data.push(1);
            data.extend_from_slice(a.as_ref());
        }
        None => data.push(0),
    }
    // the ELF starts at byte 45 (ProgramData header is 45 bytes with the authority present)
    data.resize(45, 0);
    data.extend_from_slice(&elf);
    let rent = |len: usize| svm.minimum_balance_for_rent_exemption(len);
    let (pl, dl) = (rent(prog.len()), rent(data.len()));
    svm.set_account(id, solana_account::Account { lamports: pl, data: prog, owner: LOADER_V3, executable: true, rent_epoch: 0 }).unwrap();
    svm.set_account(pd, solana_account::Account { lamports: dl, data, owner: LOADER_V3, executable: false, rent_epoch: 0 }).unwrap();
}

/// The deployed stack: core + proof initialized, with the admin and the proof verdict key.
pub struct Stack {
    pub core: Core,
    pub verdict_key: Keypair,
    /// creator authority -> feed key
    pub feeds: HashMap<Pubkey, Keypair>,
    pub registry_ready: bool,
    /// The proof config's cluster tag (P1-14), the 32 bytes every settle message ends with. Zero until a test sets one
    /// through `update_extra_params`.
    pub cluster_tag: [u8; 32],
    /// Whether `open_dispute` issues a Real-mode disputer an eligibility pass (P1-10); a test turns it off to see the refusal.
    pub grant_pass: bool,
}

/// A fresh svm with core and proof loaded (h::new_svm) plus the named extra programs.
pub fn svm_with(extra: &[(&str, Pubkey)]) -> LiteSVM {
    let mut svm = new_svm();
    for (name, id) in extra {
        load(&mut svm, *id, name);
    }
    svm
}

/// onair_core initialize (real calls / proof program IDs, so Config.calls_caller and proof_caller are
/// the real CALLER_AUTH PDAs), both mode vault pairs, the pass mint, then onair_proof initialize and both
/// escrows.
pub fn init_core_proof(svm: &mut LiteSVM) -> Stack {
    let core = core_initialize(svm);
    let verdict_key = funded(svm);
    let admin = core.admin.pubkey();
    ok(send(
        svm,
        &[ix(
            PROOF_ID,
            pa::Initialize {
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
            pi::Initialize { verdict_key: verdict_key.pubkey() },
        )],
        &core.admin,
        &[],
    ));
    for mode in [0u8, 1] {
        ok(send(
            svm,
            &[ix(
                PROOF_ID,
                pa::InitEscrow {
                    admin,
                    proof_config: p::proof_config(),
                    core_config: p::config(),
                    mint: mode_mint(mode),
                    proof_auth: p::proof_auth(),
                    escrow: p::escrow(mode),
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                pi::InitEscrow { mode },
            )],
            &core.admin,
            &[],
        ));
    }
    let cfg: onair_core::Config = fetch(svm, &p::config());
    assert_eq!(cfg.calls_caller, p::calls_caller(), "core caches the real onair_calls CALLER_AUTH");
    assert_eq!(cfg.proof_caller, p::proof_caller(), "core caches the real onair_proof CALLER_AUTH");
    // N7: initialize derives a non-zero cluster tag; the settle messages the helpers sign carry the one on chain.
    let proof_cfg: onair_proof::ProofConfig = fetch(svm, &p::proof_config());
    assert_ne!(proof_cfg.cluster_tag, [0u8; 32], "onair_proof initialize derives a cluster tag");
    Stack { core, verdict_key, feeds: HashMap::new(), registry_ready: false, cluster_tag: proof_cfg.cluster_tag, grant_pass: true }
}

/// P1-01: creates the Real-mode resolver pool (registry + wSOL stake vault) once; the native mint must exist.
pub fn init_real_pool(svm: &mut LiteSVM, stack: &Stack) {
    let admin = stack.core.admin.pubkey();
    if exists(svm, &p::registry_real()) {
        return;
    }
    ok(send(
        svm,
        &[ix(
            PROOF_ID,
            pa::InitRealPool {
                admin,
                proof_config: p::proof_config(),
                mint: mode_mint(1),
                proof_auth: p::proof_auth(),
                registry: p::registry_real(),
                stake_vault: p::stake_vault_real(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            pi::InitRealPool {},
        )],
        &stack.core.admin,
        &[],
    ));
}

impl Stack {
    /// Registers a creator (core register_creator, or register_house_creator by the admin) and, for
    /// non-house creators, posts `bond` points of mode-0 bond. Gives the authority keypair.
    pub fn creator(&mut self, svm: &mut LiteSVM, house: bool, bond_pts: u64) -> Keypair {
        let (auth, feed) = if house { register_house(svm, &self.core) } else { register_creator(svm) };
        if bond_pts > 0 {
            bond(svm, &auth, 0, bond_pts);
        }
        self.feeds.insert(auth.pubkey(), feed);
        auth
    }

    pub fn feed(&self, auth: &Pubkey) -> Keypair {
        self.feeds.get(auth).expect("unknown creator").insecure_clone()
    }

    /// core set_excluded (admin), skipped when the wallet is already on the list.
    pub fn exclude(&self, svm: &mut LiteSVM, wallet: &Pubkey, reason: u8) {
        if exists(svm, &p::excluded(wallet)) {
            return;
        }
        let admin = self.core.admin.pubkey();
        ok(send(svm, &[set_excluded_ix(&admin, wallet, reason)], &self.core.admin, &[]));
    }

    // -------------------------------------------------------------- proof verdicts

    /// Grade F (or Grade R with `window`) settle_feed signed by the creator's feed key through the
    /// Ed25519 precompile instruction in the same transaction.
    pub fn settle_feed(&self, svm: &mut LiteSVM, creator_auth: &Pubkey, subject: &Pubkey, g: u8, mode: u8, out: u8, round: u64) -> TxResult {
        let payer = funded(svm);
        let mut ixs = self.settle_feed_ixs(&payer.pubkey(), creator_auth, subject, g, mode, out, round);
        // settle_feed_ixs appends the subject; a Call also needs its Stream.
        ixs[1].accounts.extend(subject_metas(svm, subject).into_iter().skip(1));
        send(svm, &ixs, &payer, &[])
    }

    /// The two instructions of a settle_feed (Ed25519 precompile + settle_feed), for composing with others.
    /// The subject is appended as the first trailing account; for a Call, append its Stream after it.
    #[allow(clippy::too_many_arguments)]
    pub fn settle_feed_ixs(&self, payer: &Pubkey, creator_auth: &Pubkey, subject: &Pubkey, g: u8, mode: u8, out: u8, round: u64) -> Vec<Instruction> {
        let feed = self.feed(creator_auth);
        let root = evidence_root(subject, out);
        let msg = messages::settle_message(&PROOF_ID, g, mode, subject, out, &root, round, &self.cluster_tag).to_vec();
        let settle = ix(
            PROOF_ID,
            pa::SettleFeed {
                payer: *payer,
                proof_config: p::proof_config(),
                creator: p::creator(creator_auth),
                floor_shard: p::floor_of(subject),
                verdict: p::verdict_of(creator_auth, subject),
                window: (g == grade::REPLAY).then(|| p::commit(&p::creator(creator_auth), subject, commit_kind::WINDOW)),
                instructions: IX_SYSVAR_ID,
                system_program: SYSTEM_ID,
            },
            pi::SettleFeed { subject: *subject, grade_: g, mode, outcome_: out, evidence_root: root, drand_round: round },
        );
        let mut settle = settle;
        settle.accounts.push(AccountMeta::new_readonly(*subject, false));
        vec![ed25519_ix(&feed, &msg), settle]
    }

    /// House window commitment for a subject (commit_questions kind WINDOW, signed by the house feed key).
    pub fn commit_window(&self, svm: &mut LiteSVM, house_auth: &Pubkey, subject: &Pubkey, hash: [u8; 32]) -> TxResult {
        let feed = self.feed(house_auth);
        let payer = funded(svm);
        let i = ix(
            PROOF_ID,
            pa::CommitQuestions {
                payer: payer.pubkey(),
                signer: feed.pubkey(),
                creator: p::creator(house_auth),
                commitment: p::commit(&p::creator(house_auth), subject, commit_kind::WINDOW),
                system_program: SYSTEM_ID,
            },
            pi::CommitQuestions { subject: *subject, kind: commit_kind::WINDOW, hash },
        );
        send(svm, &[i], &payer, &[&feed])
    }

    /// reveal_window by the house feed key with a 48-byte (quicknet-sized) drand signature.
    pub fn reveal_window(&self, svm: &mut LiteSVM, house_auth: &Pubkey, subject: &Pubkey, secret: [u8; 32], round: u64) -> TxResult {
        let feed = self.feed(house_auth);
        let i = ix(
            PROOF_ID,
            pa::RevealWindow {
                feed: feed.pubkey(),
                creator: p::creator(house_auth),
                commitment: p::commit(&p::creator(house_auth), subject, commit_kind::WINDOW),
            },
            pi::RevealWindow { subject: *subject, secret, drand_round: round, drand_sig: vec![0xAB; 48] },
        );
        let payer = funded(svm);
        send(svm, &[i], &payer, &[&feed])
    }

    /// Grade M path: post_ai_verdict by the proof verdict key.
    pub fn ai_verdict(&self, svm: &mut LiteSVM, creator_auth: &Pubkey, subject: &Pubkey, mode: u8, out: u8, agree: bool, conf: u16) -> TxResult {
        let cfg: onair_proof::ProofConfig = fetch(svm, &p::proof_config());
        // P1-15: the fast path also needs the subject's pot within ai_fast_max_pot[mode] (a delegated call's pot is unreadable).
        let pot_ok = match svm.get_account(subject) {
            Some(a) if (a.owner == CALLS_ID || a.owner == onair_proof::DELEGATION_PROGRAM_ID) && a.data.len() >= 185 && a.data[..8] == onair_proof::account_discriminator(b"Call") => {
                let rd = |o: usize| u64::from_le_bytes(a.data[o..o + 8].try_into().unwrap());
                a.owner == CALLS_ID && rd(169) + rd(177) <= cfg.ai_fast_max_pot[mode as usize]
            }
            _ => true,
        };
        let fast = agree && conf >= cfg.min_confidence_bps && pot_ok;
        let v = p::verdict_of(creator_auth, subject);
        let i = ix(
            PROOF_ID,
            pa::PostAiVerdict {
                verdict_key: self.verdict_key.pubkey(),
                proof_config: p::proof_config(),
                floor_shard: p::floor_of(subject),
                creator: p::creator(creator_auth),
                verdict: v,
                system_program: SYSTEM_ID,
                registry: p::registry_of(mode),
                snapshot: (!fast).then(|| p::snapshot(&v)),
            },
            pi::PostAiVerdict { subject: *subject, mode, outcome_: out, evidence_root: evidence_root(subject, out), models_agree: agree, confidence_bps: conf },
        );
        let mut i = i;
        i.accounts.extend(subject_metas(svm, subject));
        send(svm, &[i], &self.verdict_key, &[])
    }

    /// The verdict on `subject` written by one of this stack's creators (tests write one per subject).
    pub fn verdict_on(&self, svm: &LiteSVM, subject: &Pubkey) -> Pubkey {
        let mut auths: Vec<&Pubkey> = self.feeds.keys().collect();
        auths.sort();
        auths
            .into_iter()
            .map(|a| p::verdict_of(a, subject))
            .find(|v| exists(svm, v))
            .unwrap_or_else(|| panic!("no verdict on {subject}"))
    }

    pub fn finalize(&self, svm: &mut LiteSVM, subject: &Pubkey) -> TxResult {
        let v = self.verdict_on(svm, subject);
        let payer = funded(svm);
        send(svm, &[ix(PROOF_ID, pa::Finalize { verdict: v }, pi::Finalize {})], &payer, &[])
    }

    /// Brings the verdict on `subject` to `status` through real onair_proof instructions:
    /// PENDING = post_ai_verdict with the models disagreeing; PROVISIONAL = settle_feed Grade F by the
    /// creator's feed key, or, when a PENDING verdict exists, a review panel of staked resolvers (made on
    /// demand into `resolvers`) all voting `out`, then tally_panel; FINAL = PROVISIONAL, the clock moves
    /// to the end of the dispute window and finalize runs. Gives the verdict address.
    pub fn make_verdict(&self, svm: &mut LiteSVM, resolvers: &mut Vec<Keypair>, creator_auth: &Pubkey, subject: &Pubkey, mode: u8, out: u8, status: u8) -> Pubkey {
        use onair_proof::{outcome as o, status as st, Verdict};
        let v = p::verdict_of(creator_auth, subject);
        match status {
            st::PENDING => {
                let o2 = if out == o::NONE { o::YES } else { out };
                ok(self.ai_verdict(svm, creator_auth, subject, mode, o2, false, 5_000));
            }
            st::PROVISIONAL | st::FINAL => {
                if exists(svm, &v) {
                    let cur: Verdict = fetch(svm, &v);
                    if cur.status == st::PENDING {
                        while resolvers.len() < 3 {
                            let r = self.resolver_for(svm, mode);
                            resolvers.push(r);
                        }
                        ok(self.draw_panel(svm, subject, creator_auth, panel_kind::REVIEW));
                        self.vote_all(svm, subject, panel_kind::REVIEW, resolvers, |_| out);
                        ok(self.tally_review(svm, subject));
                    }
                } else {
                    ok(self.settle_feed(svm, creator_auth, subject, grade::FEED, mode, out, 0));
                }
                if status == st::FINAL {
                    let cur: Verdict = fetch(svm, &v);
                    if cur.status != st::FINAL {
                        if now(svm) < cur.dispute_ends_at {
                            set_time(svm, cur.dispute_ends_at);
                        }
                        ok(self.finalize(svm, subject));
                    }
                }
            }
            _ => panic!("make_verdict: unsupported status {status}"),
        }
        assert_eq!(fetch::<Verdict>(svm, &v).status, status);
        v
    }

    // -------------------------------------------------------------- resolvers and disputes

    /// A resolver of the mode's pool: Play stakes PTS, Real stakes wSOL (the Real pool is created on first use).
    pub fn resolver_for(&self, svm: &mut LiteSVM, mode: u8) -> Keypair {
        if mode == 1 { self.resolver_real(svm) } else { self.resolver(svm) }
    }

    /// P1-01: a Silver, pass-holding wallet staked into the Real pool with `real_resolver_stake` wSOL.
    pub fn resolver_real(&self, svm: &mut LiteSVM) -> Keypair {
        if !exists(svm, &mode_mint(1)) {
            panic!("the native mint must exist before Real resolvers stake");
        }
        init_real_pool(svm, self);
        let w = funded(svm);
        let admin = self.core.admin.pubkey();
        ok(send(svm, &[claim_ix(&w.pubkey())], &w, &[]));
        ok(send(svm, &[issue_pass_ix(&admin, &w.pubkey())], &self.core.admin, &[]));
        ok(send(svm, &[rep_ix(&admin, &w.pubkey(), 600)], &self.core.admin, &[]));
        let cfg: onair_proof::ProofConfig = fetch(svm, &p::proof_config());
        let from = token_account(svm, &mode_mint(1), &w.pubkey(), cfg.real_resolver_stake);
        let i = ix(
            PROOF_ID,
            pa::StakeResolverReal {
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
            pi::StakeResolverReal {},
        );
        ok(send(svm, &[i], &w, &[]));
        w
    }

    /// A Silver, pass-holding wallet with the resolver stake, staked through stake_resolver.
    pub fn resolver(&self, svm: &mut LiteSVM) -> Keypair {
        let w = funded(svm);
        let admin = self.core.admin.pubkey();
        ok(send(svm, &[claim_ix(&w.pubkey())], &w, &[]));
        ok(send(svm, &[issue_pass_ix(&admin, &w.pubkey())], &self.core.admin, &[]));
        ok(send(svm, &[rep_ix(&admin, &w.pubkey(), 600)], &self.core.admin, &[]));
        let from = token_account(svm, &p::pts_mint(), &w.pubkey(), params::RESOLVER_STAKE);
        let i = ix(
            PROOF_ID,
            pa::StakeResolver {
                wallet: w.pubkey(),
                proof_config: p::proof_config(),
                profile: p::profile(&w.pubkey()),
                excluded: p::excluded(&w.pubkey()),
                resolver: p::resolver(&w.pubkey()),
                registry: p::registry(),
                from,
                stake_vault: p::stake_vault(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            pi::StakeResolver {},
        );
        ok(send(svm, &[i], &w, &[]));
        w
    }

    /// open_dispute from a fresh wallet holding `fund` of the mode token. Gives (disputer, its token account).
    pub fn open_dispute(&self, svm: &mut LiteSVM, subject: &Pubkey, creator_auth: &Pubkey, mode: u8, claimed: u8, fund: u64) -> (Keypair, Pubkey, TxResult) {
        let d = funded(svm);
        let from = ata_account(svm, &mode_mint(mode), &d.pubkey(), fund);
        let v = p::verdict_of(creator_auth, subject);
        // P1-10: a Real dispute needs an eligible Profile (a daily claim creates it, the admin issues the pass).
        let disputer_profile = if mode == 1 {
            let admin = self.core.admin.pubkey();
            ok(send(svm, &[claim_ix(&d.pubkey())], &d, &[]));
            if self.grant_pass {
                ok(send(svm, &[issue_pass_ix(&admin, &d.pubkey())], &self.core.admin, &[]));
            }
            Some(p::profile(&d.pubkey()))
        } else {
            None
        };
        let i = ix(
            PROOF_ID,
            pa::OpenDispute {
                disputer: d.pubkey(),
                proof_config: p::proof_config(),
                verdict: v,
                excluded: p::excluded(&d.pubkey()),
                dispute: p::dispute(&v),
                core_config: p::config(),
                creator: p::creator(creator_auth),
                proof_caller: p::proof_caller(),
                from,
                escrow: p::escrow(mode),
                core_program: CORE_ID,
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
                subject: *subject,
                registry: p::registry_of(mode),
                snapshot: p::snapshot(&v),
                disputer_lock: p::disputer_lock(&d.pubkey()),
                disputer_profile,
            },
            pi::OpenDispute { claimed_outcome: claimed },
        );
        let r = send(svm, &[i], &d, &[]);
        (d, from, r)
    }

    pub fn draw_panel(&self, svm: &mut LiteSVM, subject: &Pubkey, creator_auth: &Pubkey, kind: u8) -> TxResult {
        let v = p::verdict_of(creator_auth, subject);
        let vmode = fetch::<onair_proof::Verdict>(svm, &v).mode;
        // Resolvers that joined after the slot was committed are not in its snapshot; re-commit to pick them up.
        let snap: onair_proof::DrawSnapshot = fetch(svm, &p::snapshot(&v));
        let reg: onair_proof::ResolverRegistry = fetch(svm, &p::registry_of(vmode));
        if snap.entries.len() != reg.entries.len() {
            refresh_snapshot(svm, &v);
        }
        ready_panel_slot(svm, &v);
        let payer = funded(svm);
        let i = ix(
            PROOF_ID,
            pa::DrawPanel {
                payer: payer.pubkey(),
                proof_config: p::proof_config(),
                verdict: v,
                creator: p::creator(creator_auth),
                registry: p::registry_of(vmode),
                dispute: (kind == panel_kind::DISPUTE).then(|| p::dispute(&v)),
                panel: p::panel(&v, kind),
                system_program: SYSTEM_ID,
                slot_hashes: p::SLOT_HASHES,
                snapshot: p::snapshot(&v),
                snapshot_payer: snapshot_payer(svm, &v),
            },
            pi::DrawPanel { kind },
        );
        send(svm, &[i], &payer, &[])
    }

    /// Every drawn panel member votes `choice_of(member index)`.
    pub fn vote_all(&self, svm: &mut LiteSVM, subject: &Pubkey, kind: u8, resolvers: &[Keypair], choice_of: impl Fn(usize) -> u8) -> Vec<Pubkey> {
        let panel_key = p::panel(&self.verdict_on(svm, subject), kind);
        let panel: onair_proof::Panel = fetch(svm, &panel_key);
        for (n, w) in panel.members.iter().enumerate() {
            let k = resolvers.iter().find(|k| k.pubkey() == *w).expect("panel member is one of ours");
            ok(send(svm, &[ix(PROOF_ID, pa::Vote { voter: *w, panel: panel_key }, pi::Vote { choice: choice_of(n) })], k, &[]));
        }
        panel.members
    }

    pub fn rule_dispute(&self, svm: &mut LiteSVM, subject: &Pubkey, creator_auth: &Pubkey, mode: u8, disputer_token: &Pubkey) -> TxResult {
        let v = p::verdict_of(creator_auth, subject);
        let payer = funded(svm);
        let disputer = fetch::<onair_proof::Dispute>(svm, &p::dispute(&v)).disputer;
        let i = ix(
            PROOF_ID,
            pa::RuleDispute {
                proof_config: p::proof_config(),
                verdict: v,
                dispute: p::dispute(&v),
                panel: p::panel(&v, panel_kind::DISPUTE),
                core_config: p::config(),
                creator: p::creator(creator_auth),
                proof_caller: p::proof_caller(),
                proof_auth: p::proof_auth(),
                core_vault_auth: p::vault_auth(),
                bond_vault: p::bond_vault(mode),
                dispute_pool: p::dispute_pool(mode),
                escrow: p::escrow(mode),
                disputer_token: *disputer_token,
                mint: mode_mint(mode),
                disputer,
                payer: payer.pubkey(),
                associated_token_program: ATA_ID,
                system_program: SYSTEM_ID,
                core_program: CORE_ID,
                token_program: TOKEN_ID,
                disputer_lock: p::disputer_lock(&disputer),
            },
            pi::RuleDispute {},
        );
        send(svm, &[i], &payer, &[])
    }

    /// lapse_dispute (permissionless): no dispute panel drawn LAPSE_SECS after the dispute opened.
    pub fn lapse_dispute(&self, svm: &mut LiteSVM, subject: &Pubkey, creator_auth: &Pubkey, mode: u8, disputer_token: &Pubkey) -> TxResult {
        let v = p::verdict_of(creator_auth, subject);
        let payer = funded(svm);
        let disputer = fetch::<onair_proof::Dispute>(svm, &p::dispute(&v)).disputer;
        let i = ix(
            PROOF_ID,
            pa::LapseDispute {
                proof_config: p::proof_config(),
                verdict: v,
                dispute: p::dispute(&v),
                panel: p::panel(&v, panel_kind::DISPUTE),
                snapshot: p::snapshot(&v),
                snapshot_payer: snapshot_payer(svm, &v),
                core_config: p::config(),
                creator: p::creator(creator_auth),
                proof_caller: p::proof_caller(),
                proof_auth: p::proof_auth(),
                escrow: p::escrow(mode),
                disputer_token: *disputer_token,
                mint: mode_mint(mode),
                disputer,
                payer: payer.pubkey(),
                associated_token_program: ATA_ID,
                system_program: SYSTEM_ID,
                core_program: CORE_ID,
                token_program: TOKEN_ID,
                registry: p::registry_of(mode),
                disputer_lock: p::disputer_lock(&disputer),
            },
            pi::LapseDispute {},
        );
        send(svm, &[i], &payer, &[])
    }

    /// lapse_review (permissionless): a Grade M verdict still PENDING LAPSE_SECS after it was posted.
    pub fn lapse_review(&self, svm: &mut LiteSVM, subject: &Pubkey, creator_auth: &Pubkey) -> TxResult {
        let v = p::verdict_of(creator_auth, subject);
        let payer = funded(svm);
        let i = ix(
            PROOF_ID,
            pa::LapseReview {
                verdict: v,
                panel: p::panel(&v, panel_kind::REVIEW),
                snapshot: p::snapshot(&v),
                snapshot_payer: snapshot_payer(svm, &v),
                registry: p::registry_of(fetch::<onair_proof::Verdict>(svm, &v).mode),
            },
            pi::LapseReview {},
        );
        send(svm, &[i], &payer, &[])
    }

    /// Close a Grade M review panel (tally_panel): the verdict becomes PROVISIONAL on the majority.
    pub fn tally_review(&self, svm: &mut LiteSVM, subject: &Pubkey) -> TxResult {
        let v = self.verdict_on(svm, subject);
        let payer = funded(svm);
        let i = ix(
            PROOF_ID,
            pa::TallyPanel {
                proof_config: p::proof_config(),
                floor_shard: p::floor_of(&fetch::<onair_proof::Verdict>(svm, &v).subject),
                panel: p::panel(&v, panel_kind::REVIEW),
                verdict: v,
            },
            pi::TallyPanel {},
        );
        send(svm, &[i], &payer, &[])
    }

    // -------------------------------------------------------------- quorum vaults

    pub fn init_vault_registry(&mut self, svm: &mut LiteSVM) {
        if self.registry_ready {
            return;
        }
        let admin = self.core.admin.pubkey();
        onair_litesvm_tests::coins_helpers::set_program_upgrade_authority(svm, &VAULTS_ID, &admin);
        let pd = onair_litesvm_tests::coins_helpers::program_data_pda(&VAULTS_ID);
        ok(send(
            svm,
            &[ix(VAULTS_ID, qa::InitRegistry { registry: vault_registry(), admin, system_program: SYSTEM_ID, program: VAULTS_ID, program_data: pd }, qi::InitRegistry {})],
            &self.core.admin,
            &[],
        ));
        self.registry_ready = true;
    }

    /// quorum_vaults initialize_vault with a fresh signer set of the kind's size, then one depositor
    /// puts `funds` in through deposit (shares minted at NAV).
    pub fn vault(&mut self, svm: &mut LiteSVM, k: u8, mode: u8, mint: Pubkey, funds: u64) -> VaultH {
        self.init_vault_registry(svm);
        let (_, n) = quorum_vaults::kind::quorum(k).unwrap();
        let signers: Vec<Keypair> = (0..n).map(|_| funded(svm)).collect();
        let vault = vault_key(k, mode);
        let v = VaultH {
            kind: k,
            mode,
            mint,
            vault,
            treasury: pda(&[qs::TREASURY, vault.as_ref()], &VAULTS_ID),
            share_mint: pda(&[qs::SHARES, vault.as_ref()], &VAULTS_ID),
            escrow: pda(&[qs::ESCROW, vault.as_ref()], &VAULTS_ID),
            signers,
        };
        ok(send(
            svm,
            &[ix(
                VAULTS_ID,
                qa::InitializeVault {
                    registry: vault_registry(),
                    admin: self.core.admin.pubkey(),
                    vault,
                    mint,
                    treasury: v.treasury,
                    share_mint: v.share_mint,
                    escrow: v.escrow,
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                qi::InitializeVault {
                    vault_kind: k,
                    mode,
                    signers: v.signers.iter().map(|s| s.pubkey()).collect(),
                    policy: Policy { withdraw_delay: 3_600, deposit_cap: 0, max_mark_step_bps: 200, proposal_ttl: 3_600 },
                },
            )],
            &self.core.admin,
            &[],
        ));
        if funds > 0 {
            v.deposit(svm, funds);
        }
        v
    }
}

/// Deterministic evidence root per subject and outcome.
pub fn evidence_root(subject: &Pubkey, out: u8) -> [u8; 32] {
    let mut r = subject.to_bytes();
    r[0] ^= out;
    r[31] ^= 0x5A;
    r
}

pub fn vault_registry() -> Pubkey {
    pda(&[qs::REGISTRY], &VAULTS_ID)
}
pub fn vault_key(k: u8, mode: u8) -> Pubkey {
    pda(&[qs::VAULT, &[k], &[mode]], &VAULTS_ID)
}
pub fn allowance_key(vault: &Pubkey, grantee: &Pubkey) -> Pubkey {
    pda(&[qs::ALLOWANCE, vault.as_ref(), grantee.as_ref()], &VAULTS_ID)
}

/// A quorum vault created through quorum_vaults, with its signer keypairs.
pub struct VaultH {
    pub kind: u8,
    pub mode: u8,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub treasury: Pubkey,
    pub share_mint: Pubkey,
    pub escrow: Pubkey,
    pub signers: Vec<Keypair>,
}

impl VaultH {
    pub fn state(&self, svm: &LiteSVM) -> quorum_vaults::Vault {
        fetch(svm, &self.vault)
    }

    pub fn allowance(&self, grantee: &Pubkey) -> Pubkey {
        allowance_key(&self.vault, grantee)
    }

    /// A depositor holding `amount` deposits it; gives the depositor and its share account.
    pub fn deposit(&self, svm: &mut LiteSVM, amount: u64) -> (Keypair, Pubkey) {
        let u = funded(svm);
        let source = token_account(svm, &self.mint, &u.pubkey(), amount);
        let shares = token_account(svm, &self.share_mint, &u.pubkey(), 0);
        let i = ix(
            VAULTS_ID,
            qa::Deposit {
                vault: self.vault,
                owner: u.pubkey(),
                mint: self.mint,
                source,
                treasury: self.treasury,
                share_mint: self.share_mint,
                share_account: shares,
                token_program: TOKEN_ID,
            },
            qi::Deposit { amount },
        );
        ok(send(svm, &[i], &u, &[]));
        (u, shares)
    }

    fn proposal(&self, id: u64) -> Pubkey {
        pda(&[qs::PROPOSAL, self.vault.as_ref(), &id.to_le_bytes()], &VAULTS_ID)
    }

    /// Standing allowance for `grantee` through the quorum: signer 0 proposes SET_ALLOWANCE with a
    /// rationale hash, signers 1..threshold approve, signer 0 executes set_allowance.
    pub fn allow(&self, svm: &mut LiteSVM, grantee: &Pubkey, max_per_draw: u64, max_outstanding: u64) -> Pubkey {
        let id = self.state(svm).next_proposal;
        let prop = self.proposal(id);
        let s0 = &self.signers[0];
        let mut rationale = [0u8; 32];
        rationale[..20].copy_from_slice(b"allowance for grante");
        ok(send(
            svm,
            &[ix(
                VAULTS_ID,
                qa::Propose { vault: self.vault, proposer: s0.pubkey(), proposal: prop, system_program: SYSTEM_ID },
                qi::Propose {
                    action_kind: action::SET_ALLOWANCE,
                    amount: max_per_draw,
                    target: *grantee,
                    param: max_outstanding,
                    adjust: 0,
                    rationale_hash: rationale,
                },
            )],
            s0,
            &[],
        ));
        let t = self.state(svm).threshold as usize;
        for s in &self.signers[1..t] {
            ok(send(svm, &[ix(VAULTS_ID, qa::Approve { vault: self.vault, signer: s.pubkey(), proposal: prop }, qi::Approve {})], s, &[]));
        }
        let allowance = self.allowance(grantee);
        ok(send(
            svm,
            &[ix(
                VAULTS_ID,
                qa::SetAllowance {
                    vault: self.vault,
                    signer: s0.pubkey(),
                    proposal: prop,
                    grantee_program: *grantee,
                    allowance,
                    system_program: SYSTEM_ID,
                },
                qi::SetAllowance {},
            )],
            s0,
            &[],
        ));
        allowance
    }

    /// The vault accounting invariant: free + reserved == treasury balance and outstanding == the sum
    /// of the given allowances' outstanding.
    pub fn check(&self, svm: &LiteSVM, allowances: &[Pubkey]) {
        let v = self.state(svm);
        assert_eq!(v.free + v.reserved, token_balance(svm, &self.treasury), "vault free + reserved must equal its treasury");
        let sum: u64 = allowances.iter().map(|a| fetch::<quorum_vaults::Allowance>(svm, a).outstanding).sum();
        assert_eq!(v.outstanding, sum, "vault outstanding must equal its allowances' outstanding");
    }
}
