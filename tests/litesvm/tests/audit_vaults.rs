//! quorum_vaults LiteSVM tests: vault setup per kind, shares at NAV, the withdrawal queue, M-of-N
//! proposals with rationale hashes, pause / unpause, NAV marks, admin policy, standing allowances and
//! the frozen draw / repay CPI (through a test-only grantee program), with the accounting invariant
//! checked after every step.
//!
//! Build first: scripts/chain/docker.sh './scripts/chain/build.sh quorum_vaults'
//!              scripts/chain/docker.sh './scripts/chain/build-test-programs.sh mock_grantee'
use anchor_lang::prelude::Pubkey as APubkey;
use onair_litesvm_tests::coins_helpers::*;
use quorum_vaults::{accounts as qa, action, instruction as qi, kind, seeds, Allowance, Policy, Proposal, Vault, VaultError, WithdrawRequest};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const QV: Pubkey = quorum_vaults::ID;
const SYS: Pubkey = anchor_lang::system_program::ID;
const PTS: u64 = 1_000_000; // one point in base units

fn policy() -> Policy {
    Policy { withdraw_delay: 3_600, deposit_cap: 0, max_mark_step_bps: 200, proposal_ttl: 3_600 }
}
fn h(tag: &str) -> [u8; 32] {
    sha256(tag.as_bytes())
}
fn e(v: VaultError) -> u32 {
    v.into()
}

struct V {
    env: Env,
    admin: Keypair,
    signers: Vec<Keypair>,
    mint: Pubkey,
    vault: Pubkey,
    treasury: Pubkey,
    share_mint: Pubkey,
    escrow: Pubkey,
    registry: Pubkey,
    kind: u8,
}

fn registry() -> Pubkey {
    pda(&[seeds::REGISTRY], &QV)
}
fn vault_pda(k: u8, mode: u8) -> Pubkey {
    pda(&[seeds::VAULT, &[k], &[mode]], &QV)
}

fn init_registry_ix(admin: &Keypair) -> Instruction {
    ix(
        QV,
        qa::InitRegistry { registry: registry(), admin: admin.pubkey(), system_program: SYS, program: QV, program_data: program_data_pda(&QV) },
        qi::InitRegistry {},
    )
}

fn init_registry(env: &mut Env, admin: &Keypair) -> TxResult {
    set_program_upgrade_authority(&mut env.svm, &QV, &admin.pubkey());
    env.send(
        &[init_registry_ix(admin)],
        &[admin],
    )
}

fn init_vault(env: &mut Env, admin: &Keypair, k: u8, mode: u8, mint: Pubkey, signers: Vec<Pubkey>, p: Policy) -> TxResult {
    let vault = vault_pda(k, mode);
    env.send(
        &[ix(
            QV,
            qa::InitializeVault {
                registry: registry(),
                admin: admin.pubkey(),
                vault,
                mint,
                treasury: pda(&[seeds::TREASURY, vault.as_ref()], &QV),
                share_mint: pda(&[seeds::SHARES, vault.as_ref()], &QV),
                escrow: pda(&[seeds::ESCROW, vault.as_ref()], &QV),
                token_program: TOKEN,
                system_program: SYS,
            },
            qi::InitializeVault { vault_kind: k, mode, signers, policy: p },
        )],
        &[admin],
    )
}

fn setup(k: u8) -> V {
    let mut env = Env::new(&[("quorum_vaults", QV), ("mock_grantee", MOCK_GRANTEE_ID)]);
    let admin = env.funded();
    let mint = env.create_mint(&admin.pubkey(), 6);
    init_registry(&mut env, &admin).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let (_, n) = kind::quorum(k).unwrap();
    let signers: Vec<Keypair> = (0..n).map(|_| env.funded()).collect();
    init_vault(&mut env, &admin, k, 0, mint, signers.iter().map(|s| s.pubkey()).collect(), policy()).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let vault = vault_pda(k, 0);
    V {
        treasury: pda(&[seeds::TREASURY, vault.as_ref()], &QV),
        share_mint: pda(&[seeds::SHARES, vault.as_ref()], &QV),
        escrow: pda(&[seeds::ESCROW, vault.as_ref()], &QV),
        registry: registry(),
        env,
        admin,
        signers,
        mint,
        vault,
        kind: k,
    }
}

struct User {
    kp: Keypair,
    tokens: Pubkey,
    shares: Pubkey,
}

impl V {
    fn vault(&self) -> Vault {
        self.env.fetch(&self.vault)
    }
    fn user(&mut self, balance: u64) -> User {
        let kp = self.env.funded();
        let tokens = self.env.token_account(&self.mint, &kp.pubkey(), balance);
        let share_mint = self.share_mint;
        let shares = self.env.token_account(&share_mint, &kp.pubkey(), 0);
        User { kp, tokens, shares }
    }
    fn deposit(&mut self, u: &User, amount: u64) -> TxResult {
        let i = ix(
            QV,
            qa::Deposit {
                vault: self.vault,
                owner: u.kp.pubkey(),
                mint: self.mint,
                source: u.tokens,
                treasury: self.treasury,
                share_mint: self.share_mint,
                share_account: u.shares,
                token_program: TOKEN,
            },
            qi::Deposit { amount },
        );
        self.env.send(&[i], &[&u.kp])
    }
    fn request(&mut self, u: &User, shares: u64) -> (TxResult, Pubkey) {
        let seq = self.vault().queue_tail;
        let request = pda(&[seeds::WITHDRAW, self.vault.as_ref(), &seq.to_le_bytes()], &QV);
        let i = ix(
            QV,
            qa::RequestWithdraw {
                vault: self.vault,
                owner: u.kp.pubkey(),
                share_mint: self.share_mint,
                share_account: u.shares,
                escrow: self.escrow,
                request,
                token_program: TOKEN,
                system_program: SYS,
            },
            qi::RequestWithdraw { shares },
        );
        (self.env.send(&[i], &[&u.kp]), request)
    }
    fn process(&mut self, max: u8, reqs: &[(Pubkey, &User)]) -> TxResult {
        let mut extra = vec![];
        for (r, u) in reqs {
            extra.push(AccountMeta::new(*r, false));
            extra.push(AccountMeta::new(u.tokens, false));
            extra.push(AccountMeta::new(u.kp.pubkey(), false));
        }
        let i = ix_with(
            QV,
            qa::ProcessWithdrawals {
                vault: self.vault,
                mint: self.mint,
                treasury: self.treasury,
                share_mint: self.share_mint,
                escrow: self.escrow,
                token_program: TOKEN,
            },
            qi::ProcessWithdrawals { max },
            extra,
        );
        self.env.send(&[i], &[])
    }
    fn proposal_key(&self, id: u64) -> Pubkey {
        pda(&[seeds::PROPOSAL, self.vault.as_ref(), &id.to_le_bytes()], &QV)
    }
    #[allow(clippy::too_many_arguments)]
    fn propose_by(&mut self, who: &Keypair, act: u8, amount: u64, target: Pubkey, param: u64, adjust: i64, hash: [u8; 32]) -> (TxResult, u64) {
        let id = self.vault().next_proposal;
        let i = ix(
            QV,
            qa::Propose { vault: self.vault, proposer: who.pubkey(), proposal: self.proposal_key(id), system_program: SYS },
            qi::Propose { action_kind: act, amount, target, param, adjust, rationale_hash: hash },
        );
        (self.env.send(&[i], &[who]), id)
    }
    fn propose(&mut self, act: u8, amount: u64, target: Pubkey, param: u64, adjust: i64) -> u64 {
        let s0 = self.signers[0].insecure_clone();
        let (r, id) = self.propose_by(&s0, act, amount, target, param, adjust, h("claude review: approve, low risk"));
        r.map_err(|e| e.meta.logs.join("\n")).unwrap();
        id
    }
    fn approve_by(&mut self, who: &Keypair, id: u64) -> TxResult {
        let i = ix(QV, qa::Approve { vault: self.vault, signer: who.pubkey(), proposal: self.proposal_key(id) }, qi::Approve {});
        self.env.send(&[i], &[who])
    }
    /// Approvals from signers[1..k] (signers[0] proposed).
    fn approve_n(&mut self, id: u64, k: usize) {
        for j in 1..k {
            let s = self.signers[j].insecure_clone();
            self.approve_by(&s, id).map_err(|e| e.meta.logs.join("\n")).unwrap();
        }
    }
    fn quorum(&mut self, id: u64) {
        let t = self.vault().threshold as usize;
        self.approve_n(id, t);
    }
    fn execute(&mut self, who: &Keypair, id: u64) -> TxResult {
        let i = ix(QV, qa::Execute { vault: self.vault, signer: who.pubkey(), proposal: self.proposal_key(id) }, qi::Execute {});
        self.env.send(&[i], &[who])
    }
    fn execute_transfer(&mut self, who: &Keypair, id: u64, dest: Pubkey) -> TxResult {
        let i = ix(
            QV,
            qa::ExecuteTransfer {
                vault: self.vault,
                signer: who.pubkey(),
                proposal: self.proposal_key(id),
                mint: self.mint,
                treasury: self.treasury,
                destination: dest,
                token_program: TOKEN,
            },
            qi::ExecuteTransfer {},
        );
        self.env.send(&[i], &[who])
    }
    fn allowance_key(&self, grantee: &Pubkey) -> Pubkey {
        pda(&[seeds::ALLOWANCE, self.vault.as_ref(), grantee.as_ref()], &QV)
    }
    fn set_allowance(&mut self, who: &Keypair, id: u64, grantee: Pubkey) -> TxResult {
        let i = ix(
            QV,
            qa::SetAllowance {
                vault: self.vault,
                signer: who.pubkey(),
                proposal: self.proposal_key(id),
                grantee_program: grantee,
                allowance: self.allowance_key(&grantee),
                system_program: SYS,
            },
            qi::SetAllowance {},
        );
        self.env.send(&[i], &[who])
    }
    fn grant(&mut self, max_per_draw: u64, max_outstanding: u64) -> Pubkey {
        let id = self.propose(action::SET_ALLOWANCE, max_per_draw, MOCK_GRANTEE_ID, max_outstanding, 0);
        self.quorum(id);
        let s = self.signers[0].insecure_clone();
        self.set_allowance(&s, id, MOCK_GRANTEE_ID).map_err(|e| e.meta.logs.join("\n")).unwrap();
        self.allowance_key(&MOCK_GRANTEE_ID)
    }
    fn cancel(&mut self, who: &Keypair, id: u64) -> TxResult {
        let i = ix(QV, qa::Cancel { vault: self.vault, signer: who.pubkey(), proposal: self.proposal_key(id) }, qi::Cancel {});
        self.env.send(&[i], &[who])
    }
    fn cancel_withdraw(&mut self, who: &User, request: Pubkey) -> TxResult {
        let i = ix(
            QV,
            qa::CancelWithdraw {
                vault: self.vault,
                owner: who.kp.pubkey(),
                share_mint: self.share_mint,
                share_account: who.shares,
                escrow: self.escrow,
                request,
                token_program: TOKEN,
            },
            qi::CancelWithdraw {},
        );
        self.env.send(&[i], &[&who.kp])
    }
    fn pause(&mut self, who: &Keypair) -> TxResult {
        let i = ix(QV, qa::Pause { vault: self.vault, signer: who.pubkey() }, qi::Pause { reason_hash: h("dispute opened") });
        self.env.send(&[i], &[who])
    }
    fn mark(&mut self, who: &Keypair, adjust: i64) -> TxResult {
        let i = ix(QV, qa::MarkNav { vault: self.vault, signer: who.pubkey() }, qi::MarkNav { nav_adjust: adjust, rationale_hash: h("mark") });
        self.env.send(&[i], &[who])
    }
    fn set_policy(&mut self, who: &Keypair, p: Policy, signers: Option<Vec<Pubkey>>, admin: Option<APubkey>) -> TxResult {
        let i = ix(QV, qa::SetPolicy { vault: self.vault, admin: who.pubkey() }, qi::SetPolicy { policy: p, new_signers: signers, new_admin: admin });
        self.env.send(&[i], &[who])
    }
    fn return_funds(&mut self, who: &Keypair, source: Pubkey, amount: u64, basis: u64) -> TxResult {
        let i = ix(
            QV,
            qa::ReturnFunds { vault: self.vault, signer: who.pubkey(), mint: self.mint, source, treasury: self.treasury, token_program: TOKEN },
            qi::ReturnFunds { amount, basis },
        );
        self.env.send(&[i], &[who])
    }
    fn grantee_auth(&self) -> Pubkey {
        pda(&[seeds::GRANTEE_AUTH], &MOCK_GRANTEE_ID)
    }
    fn grantee_ix(&self, name: &str, args: &[u64], pool: Pubkey) -> Instruction {
        let mut data = anchor_disc(name);
        for a in args {
            data.extend_from_slice(&a.to_le_bytes());
        }
        Instruction {
            program_id: MOCK_GRANTEE_ID,
            accounts: vec![
                AccountMeta::new(self.vault, false),
                AccountMeta::new(self.allowance_key(&MOCK_GRANTEE_ID), false),
                AccountMeta::new(self.treasury, false),
                AccountMeta::new(pool, false),
                AccountMeta::new_readonly(self.grantee_auth(), false),
                AccountMeta::new_readonly(TOKEN, false),
                AccountMeta::new_readonly(QV, false),
            ],
            data,
        }
    }
    fn draw(&mut self, pool: Pubkey, amount: u64) -> TxResult {
        let i = self.grantee_ix("draw", &[amount], pool);
        self.env.send(&[i], &[])
    }
    fn repay(&mut self, pool: Pubkey, amount: u64, loss: u64) -> TxResult {
        let i = self.grantee_ix("repay", &[amount, loss], pool);
        self.env.send(&[i], &[])
    }
    /// free + reserved == treasury; outstanding == sum of allowances; queued shares sit in escrow.
    fn check(&self, allowances: &[Pubkey]) {
        let v = self.vault();
        assert_eq!(v.free + v.reserved, self.env.balance(&self.treasury), "free + reserved must equal the treasury");
        let sum: u64 = allowances.iter().map(|a| self.env.fetch::<Allowance>(a).outstanding).sum();
        assert_eq!(v.outstanding, sum, "outstanding must equal the allowances' outstanding");
        assert_eq!(v.queued_shares, self.env.balance(&self.escrow), "queued shares must sit in escrow");
        assert!(v.nav().is_ok());
    }
}


// ======================= audit verification tests (PCV-1, PCV-2, PCV-3) =======================
// Each test asserts the CORRECT behaviour and currently FAILS on the audited code.

/// One compounding single-signer mark step of +/- max_mark_step_bps of current NAV.
fn step_mark(v: &mut V, who: &Keypair, up: bool) -> TxResult {
    let vault = v.vault();
    let nav = vault.nav().unwrap();
    let step = (nav as u128 * vault.max_mark_step_bps as u128 / 10_000) as i64;
    let new = if up { vault.nav_adjust + step } else { vault.nav_adjust - step };
    v.mark(who, new)
}

/// PCV-1a: with NOTHING deployed, one signer can still raise NAV (nav_adjust) by compounding 2% steps.
#[test]
fn pcv1_mark_nav_with_nothing_deployed_must_be_rejected() {
    let mut v = setup(kind::HERALD);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    assert_eq!(v.vault().deployed, 0);
    let s1 = v.signers[1].insecure_clone();
    let mut ok = 0;
    for _ in 0..15 {
        if step_mark(&mut v, &s1, true).is_ok() {
            ok += 1;
        }
    }
    let vault = v.vault();
    println!("successful marks: {ok}, nav_adjust = {} PTS, nav = {} PTS, deployed = {}", vault.nav_adjust / PTS as i64, vault.nav().unwrap() / PTS, vault.deployed);
    assert_eq!(vault.nav_adjust, 0, "nav_adjust must stay 0 when deployed == 0 (nothing to mark)");
}

/// PCV-1b: full theft. Honest B and accomplice A deposit. Signer S inflates NAV with deployed == 0,
/// A queues a withdrawal and is paid out of B's money.
#[test]
fn pcv1_single_signer_cannot_extract_other_depositors_funds() {
    let mut v = setup(kind::HERALD);
    let b = v.user(100_000 * PTS);
    let a = v.user(100_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    v.deposit(&a, 1_000 * PTS).unwrap();
    let a_start = v.env.balance(&a.tokens);
    let s1 = v.signers[1].insecure_clone();
    // A queues withdrawal of all shares first (priced at NAV when processed)
    let a_shares = v.env.balance(&a.shares);
    let (r, ra) = v.request(&a, a_shares);
    r.unwrap();
    // S pumps NAV with a series of +2% marks (no quorum, nothing deployed)
    for _ in 0..15 {
        let _ = step_mark(&mut v, &s1, true);
    }
    v.env.warp(3_601);
    let _ = v.process(5, &[(ra, &a)]);
    let got = v.env.balance(&a.tokens) as i128 - a_start as i128;
    println!("A deposited 1000 PTS, withdrew net {} PTS of {} PTS", (got + 1_000 * PTS as i128) / PTS as i128, 0);
    // A deposited 1000 PTS earlier; a_start is after that deposit, so `got` is the payout.
    assert!(got <= 1_000 * PTS as i128, "A got {} PTS back for a 1000 PTS deposit: paid from B's funds", got / PTS as i128);
}

/// PCV-1c: dilution round trip. S marks NAV down, A deposits cheap, S marks back up, A exits with profit.
#[test]
fn pcv1_mark_down_deposit_mark_up_roundtrip_must_not_profit() {
    let mut v = setup(kind::HERALD);
    let b = v.user(100_000 * PTS);
    let a = v.user(100_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    let s1 = v.signers[1].insecure_clone();
    for _ in 0..10 {
        let _ = step_mark(&mut v, &s1, false);
    }
    v.deposit(&a, 10_000 * PTS).unwrap();
    let a_after_dep = v.env.balance(&a.tokens);
    for _ in 0..25 {
        let _ = step_mark(&mut v, &s1, true);
    }
    let a_shares = v.env.balance(&a.shares);
    let (r, ra) = v.request(&a, a_shares);
    r.unwrap();
    v.env.warp(3_601);
    let _ = v.process(5, &[(ra, &a)]);
    let payout = v.env.balance(&a.tokens) - a_after_dep;
    println!("A paid 10000 PTS, received {} PTS", payout / PTS);
    assert!(payout <= 10_000 * PTS, "A profited {} PTS at B's expense", (payout - 10_000 * PTS) / PTS);
}

/// PCV-1d: withdraw_delay == 0 is accepted by Policy::validate (makes the attack atomic in one slot).
#[test]
fn pcv1_zero_withdraw_delay_policy_is_rejected() {
    let mut v = setup(kind::HERALD);
    let admin = v.admin.insecure_clone();
    expect_err(v.set_policy(&admin, Policy { withdraw_delay: 0, ..policy() }, None, None), e(VaultError::BadPolicy), "zero withdraw delay");
}

/// PCV-1e: return_funds with amount 0 and arbitrary basis can write off value with no transfer.
#[test]
fn pcv1_return_funds_zero_amount_basis_writeoff_needs_real_grant() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    // deploy 5000 via an approved transfer
    let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
    let id = v.propose(action::TRANSFER, 5_000 * PTS, dest, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let s1 = v.signers[1].insecure_clone();
    let src = v.env.token_account(&v.mint.clone(), &s1.pubkey(), 0);
    let nav0 = v.vault().nav().unwrap();
    // a single signer writes off 2% of NAV per call with amount 0, no tokens move
    let mut n = 0;
    for _ in 0..5 {
        if v.return_funds(&s1, src, 0, 1_000 * PTS / 10).is_ok() {
            n += 1;
        }
    }
    let nav1 = v.vault().nav().unwrap();
    println!("return_funds(0, basis) calls ok: {n}; NAV {} -> {} PTS", nav0 / PTS, nav1 / PTS);
    assert_eq!(nav1, nav0, "NAV must not move on a zero-amount return without a matching on-chain transfer");
}

/// PCV-2a: approved transfer must not execute after the signer set is rotated.
#[test]
fn pcv2_approved_transfer_dies_on_signer_rotation() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
    let id = v.propose(action::TRANSFER, 5_000 * PTS, dest, 0, 0);
    v.quorum(id);
    let admin = v.admin.insecure_clone();
    let fresh: Vec<Keypair> = (0..4).map(|_| v.env.funded()).collect();
    v.set_policy(&admin, policy(), Some(fresh.iter().map(|k| k.pubkey()).collect()), None).unwrap();
    expect_err(v.execute_transfer(&fresh[0], id, dest), e(VaultError::StaleSignerSet), "execute stale-epoch approved transfer");
}

/// PCV-2b: approved transfer must not execute after expires_at.
#[test]
fn pcv2_approved_transfer_dies_after_expiry() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
    let id = v.propose(action::TRANSFER, 5_000 * PTS, dest, 0, 0);
    v.quorum(id);
    v.env.warp(30 * 86_400);
    let s0 = v.signers[0].insecure_clone();
    expect_err(v.execute_transfer(&s0, id, dest), e(VaultError::Expired), "execute an expired approved transfer");
}

/// PCV-2c: approved MARK_NAV is applied a month later by a single signer.
#[test]
fn pcv2_approved_mark_nav_dies_after_expiry() {
    let mut v = setup(kind::HERALD);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, 1_500 * PTS as i64);
    v.quorum(id);
    v.env.warp(30 * 86_400);
    let s1 = v.signers[1].insecure_clone();
    expect_err(v.execute(&s1, id), e(VaultError::Expired), "execute expired approved mark");
}

/// PCV-2d: approved SET_ALLOWANCE survives rotation and expiry.
#[test]
fn pcv2_approved_set_allowance_dies_on_rotation() {
    let mut v = setup(kind::HERALD);
    let id = v.propose(action::SET_ALLOWANCE, 1_000 * PTS, MOCK_GRANTEE_ID, 1_000 * PTS, 0);
    v.quorum(id);
    let admin = v.admin.insecure_clone();
    let fresh: Vec<Keypair> = (0..3).map(|_| v.env.funded()).collect();
    v.set_policy(&admin, policy(), Some(fresh.iter().map(|k| k.pubkey()).collect()), None).unwrap();
    expect_err(v.set_allowance(&fresh[0], id, MOCK_GRANTEE_ID), e(VaultError::StaleSignerSet), "stale set_allowance");
}

/// PCV-3: head-of-line blocking is the documented FIFO design (the queue stops at a request free funds
/// cannot cover). The fix is a cancel path: a whale's request that cannot be served can be taken back and
/// the queue then moves on.
#[test]
fn pcv3_cancel_withdraw_unblocks_the_queue() {
    let mut v = setup(kind::SENTINEL);
    let whale = v.user(100_000 * PTS);
    let b = v.user(100_000 * PTS);
    v.deposit(&whale, 5_000 * PTS).unwrap();
    v.deposit(&b, 1_000 * PTS).unwrap();
    let whale_shares = v.env.balance(&whale.shares);
    let (r, rw) = v.request(&whale, 3_000 * PTS);
    r.unwrap();
    let (r, rb) = v.request(&b, 10 * PTS);
    r.unwrap();
    let alw = v.grant(5_500 * PTS, 5_500 * PTS);
    let gauth = v.grantee_auth();
    let pool = v.env.token_account(&v.mint.clone(), &gauth, 0);
    v.draw(pool, 4_000 * PTS).unwrap(); // free = 2000 (P2-01: B's exit must leave 20% of NAV free, so lend less)
    v.env.warp(3_601);
    let before = v.env.balance(&b.tokens);
    let _ = v.process(5, &[(rw, &whale), (rb, &b)]);
    assert_eq!(v.env.balance(&b.tokens), before, "FIFO: B waits behind the whale");
    // only the owner can cancel
    expect_fail(v.cancel_withdraw(&b, rw), "someone else cancels the whale's request");
    // NF-5: the whale's head request was partly filled with what the utilisation gate allows; the rest is cancelled
    let left = v.env.fetch::<quorum_vaults::WithdrawRequest>(&rw).shares;
    v.cancel_withdraw(&whale, rw).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.env.balance(&whale.shares), whale_shares - 3_000 * PTS + left, "the unserved escrowed shares are back");
    assert_eq!(v.vault().queued_shares, 10 * PTS);
    expect_err(v.cancel_withdraw(&whale, rw), e(VaultError::ZeroAmount), "cancel twice");
    // the emptied slot is closed and skipped by the crank; B is paid in the same call
    // (the whale's partial fill already used the gate's headroom, so some funds must come back first)
    v.repay(pool, 1_000 * PTS, 0).unwrap();
    v.process(5, &[(rw, &whale), (rb, &b)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(v.env.balance(&b.tokens) > before, "B's 10 PTS request is served once the whale cancelled");
    assert!(!v.env.exists(&rw));
    let vault = v.vault();
    assert_eq!((vault.queue_head, vault.queued_shares), (2, 0));
    v.check(&[alw]);
}

/// A cancelled request works while the vault is paused, and shares can be re-requested afterwards.
#[test]
fn cancel_withdraw_works_while_paused_and_shares_can_requeue() {
    let mut v = setup(kind::HERALD);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 1_000 * PTS).unwrap();
    let (r, ra) = v.request(&a, 400 * PTS);
    r.unwrap();
    let s0 = v.signers[0].insecure_clone();
    v.pause(&s0).unwrap();
    v.cancel_withdraw(&a, ra).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.env.balance(&a.shares), 1_000 * PTS);
    let (r, _) = v.request(&a, 1_000 * PTS);
    r.unwrap();
    v.check(&[]);
}

/// PCV-1: a deposit or a withdrawal crank in the second a mark landed is refused, and marks are spaced.
#[test]
fn pcv1_no_deposit_or_crank_in_the_marks_second_and_marks_are_spaced() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
    let id = v.propose(action::TRANSFER, 4_000 * PTS, dest, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let (r, ra) = v.request(&a, 100 * PTS);
    r.unwrap();
    v.env.warp(3_601);
    let s1 = v.signers[1].insecure_clone();
    // P2-02: a withdrawal is queued, so a solo mark may raise NAV 0.5% of base (50 PTS) at most
    v.mark(&s1, 50 * PTS as i64).unwrap();
    expect_err(v.deposit(&a, 1 * PTS), e(VaultError::NavJustMarked), "deposit right after a mark");
    expect_err(v.process(1, &[(ra, &a)]), e(VaultError::NavJustMarked), "crank right after a mark");
    expect_err(v.mark(&s1, 150 * PTS as i64), e(VaultError::MarkTooSoon), "second mark inside the interval");
    v.env.warp(2);
    v.process(1, &[(ra, &a)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    v.deposit(&a, 1 * PTS).unwrap();
    // beyond half of deployed (2000) needs a quorum proposal
    v.env.warp(301);
    expect_err(v.mark(&s1, 2_001 * PTS as i64), e(VaultError::MarkTooLarge), "solo mark over half of deployed");
}

/// PROGRAMS-CROSS-1: only the program's upgrade authority can create the registry.
#[test]
fn init_registry_is_gated_on_the_upgrade_authority() {
    let mut env = Env::new(&[("quorum_vaults", QV), ("mock_grantee", MOCK_GRANTEE_ID)]);
    let deployer = env.funded();
    let attacker = env.funded();
    set_program_upgrade_authority(&mut env.svm, &QV, &deployer.pubkey());
    expect_err(env.send(&[init_registry_ix(&attacker)], &[&attacker]), e(VaultError::NotUpgradeAuthority), "attacker inits the registry");
    env.ok(&[init_registry_ix(&deployer)], &[&deployer]);
    assert_eq!(env.fetch::<quorum_vaults::Registry>(&registry()).admin, deployer.pubkey());
}

/// r2 PCV-3 follow-up: a cancelled (0-share) slot needs no destination token account, so an owner who never
/// made one cannot clog the queue; the crank closes it with a placeholder destination.
#[test]
fn r2_cancelled_slot_needs_no_destination_account() {
    let mut v = setup(kind::SENTINEL);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 1_000 * PTS).unwrap();
    let (r, ra) = v.request(&a, 10 * PTS);
    r.unwrap();
    v.cancel_withdraw(&a, ra).map_err(|e| e.meta.logs.join("\n")).unwrap();
    v.env.warp(3_601);
    let nobody_token = Pubkey::new_unique(); // not a token account at all
    let extra = vec![
        AccountMeta::new(ra, false),
        AccountMeta::new_readonly(nobody_token, false),
        AccountMeta::new(a.kp.pubkey(), false),
    ];
    let i = ix_with(
        QV,
        qa::ProcessWithdrawals {
            vault: v.vault,
            mint: v.mint,
            treasury: v.treasury,
            share_mint: v.share_mint,
            escrow: v.escrow,
            token_program: TOKEN,
        },
        qi::ProcessWithdrawals { max: 5 },
        extra,
    );
    v.env.send(&[i], &[]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!v.env.exists(&ra));
    assert_eq!(v.vault().queue_head, 1);
}
