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
    /// Deploys `amount` through an approved Transfer proposal (NAV unchanged, nav marks become possible).
    fn deploy(&mut self, amount: u64) -> Pubkey {
        let strategy = self.env.funded();
        let dest = self.env.token_account(&self.mint.clone(), &strategy.pubkey(), 0);
        let id = self.propose(action::TRANSFER, amount, dest, 0, 0);
        self.quorum(id);
        let s0 = self.signers[0].insecure_clone();
        self.execute_transfer(&s0, id, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
        dest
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

#[test]
fn initialize_every_kind_with_its_quorum() {
    let mut env = Env::new(&[("quorum_vaults", QV)]);
    let admin = env.funded();
    let pts = env.create_mint(&admin.pubkey(), 6);
    init_registry(&mut env, &admin).unwrap();
    for (k, (t, n)) in [(kind::SENTINEL, (3, 5)), (kind::ORACLE, (4, 7)), (kind::TEMPO, (3, 4)), (kind::HERALD, (2, 3))] {
        let signers: Vec<Pubkey> = (0..n).map(|_| Keypair::new().pubkey()).collect();
        let r = init_vault(&mut env, &admin, k, 0, pts, signers.clone(), policy());
        let cu = r.as_ref().map(|m| m.compute_units_consumed).unwrap_or(0);
        r.map_err(|e| e.meta.logs.join("\n")).unwrap();
        let v: Vault = env.fetch(&vault_pda(k, 0));
        assert_eq!((v.kind, v.mode, v.threshold, v.signer_count), (k, 0, t, n));
        assert_eq!(&v.signers[..n as usize], &signers[..]);
        assert_eq!(v.admin, admin.pubkey());
        assert_eq!(v.mint, pts);
        assert_eq!(env.supply(&v.share_mint), 0);
        println!("initialize_vault kind {k}: {cu} CU");
        // Real mode takes the native mint
        let r = init_vault(&mut env, &admin, k, 1, NATIVE_MINT, signers, policy());
        r.map_err(|e| e.meta.logs.join("\n")).unwrap();
        assert_eq!(env.fetch::<Vault>(&vault_pda(k, 1)).mint, NATIVE_MINT);
    }
}

#[test]
fn initialize_rejects_bad_sets_mints_and_strangers() {
    let mut env = Env::new(&[("quorum_vaults", QV)]);
    let admin = env.funded();
    let pts = env.create_mint(&admin.pubkey(), 6);
    init_registry(&mut env, &admin).unwrap();
    // the registry is one-time
    expect_fail(init_registry(&mut env, &admin), "second registry");
    let keys = |n: usize| (0..n).map(|_| Keypair::new().pubkey()).collect::<Vec<_>>();
    expect_err(init_vault(&mut env, &admin, kind::SENTINEL, 0, pts, keys(4), policy()), e(VaultError::BadSignerSet), "4 signers for 3-of-5");
    let mut dup = keys(5);
    dup[4] = dup[0];
    expect_err(init_vault(&mut env, &admin, kind::SENTINEL, 0, pts, dup, policy()), e(VaultError::BadSignerSet), "duplicate signer");
    expect_err(init_vault(&mut env, &admin, 9, 0, pts, keys(5), policy()), e(VaultError::BadKind), "unknown kind");
    expect_err(init_vault(&mut env, &admin, kind::TEMPO, 1, pts, keys(4), policy()), e(VaultError::BadMint), "real vault with points mint");
    expect_err(init_vault(&mut env, &admin, kind::TEMPO, 0, NATIVE_MINT, keys(4), policy()), e(VaultError::BadMint), "play vault with native mint");
    expect_err(init_vault(&mut env, &admin, kind::TEMPO, 2, pts, keys(4), policy()), e(VaultError::BadMode), "mode 2");
    let bad = Policy { proposal_ttl: 5, ..policy() };
    expect_err(init_vault(&mut env, &admin, kind::TEMPO, 0, pts, keys(4), bad), e(VaultError::BadPolicy), "ttl too short");
    let stranger = env.funded();
    expect_fail(init_vault(&mut env, &stranger, kind::TEMPO, 0, pts, keys(4), policy()), "non-admin creates a vault");
}

#[test]
fn deposit_mints_shares_at_nav() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(10_000 * PTS);
    let b = v.user(10_000 * PTS);
    let r = v.deposit(&a, 5_000 * PTS).unwrap();
    println!("deposit: {} CU", r.compute_units_consumed);
    assert_eq!(v.env.balance(&a.shares), 5_000 * PTS, "first deposit is 1:1");
    // NAV rises 2% (one agent's max step), so the next depositor gets fewer shares
    v.deploy(1_000 * PTS);
    let s0 = v.signers[0].insecure_clone();
    v.mark(&s0, 100 * PTS as i64).unwrap();
    expect_err(v.deposit(&b, 1_020 * PTS), e(VaultError::NavJustMarked), "deposit in the second of a mark");
    v.env.warp(2);
    v.deposit(&b, 1_020 * PTS).unwrap();
    let got = v.env.balance(&b.shares);
    assert!(got <= 1_000 * PTS && got >= 1_000 * PTS - 2, "shares at NAV, floored: {got}");
    let vault = v.vault();
    assert_eq!(vault.free, 5_020 * PTS);
    assert_eq!(vault.nav().unwrap(), 6_120 * PTS);
    let ev = events::<quorum_vaults::Deposited>(&r.logs);
    assert_eq!(ev.len(), 1);
    v.check(&[]);
}

#[test]
fn deposit_rejects_zero_paused_and_cap() {
    let mut v = setup(kind::HERALD);
    let a = v.user(10_000 * PTS);
    expect_err(v.deposit(&a, 0), e(VaultError::ZeroAmount), "zero deposit");
    let admin = v.admin.insecure_clone();
    v.set_policy(&admin, Policy { deposit_cap: 1_000 * PTS, ..policy() }, None, None).unwrap();
    v.deposit(&a, 600 * PTS).unwrap();
    expect_err(v.deposit(&a, 500 * PTS), e(VaultError::DepositCap), "over the cap");
    let s1 = v.signers[1].insecure_clone();
    v.pause(&s1).unwrap();
    expect_err(v.deposit(&a, 10 * PTS), e(VaultError::Paused), "paused deposit");
    // someone else's token account as the source
    let b = v.user(1_000 * PTS);
    let bad = User { kp: a.kp.insecure_clone(), tokens: b.tokens, shares: a.shares };
    expect_fail(v.deposit(&bad, 1), "spending another wallet's tokens");
    v.check(&[]);
}

#[test]
fn withdraw_queue_fifo_delay_and_liquidity() {
    let mut v = setup(kind::SENTINEL);
    let a = v.user(10_000 * PTS);
    let b = v.user(10_000 * PTS);
    v.deposit(&a, 3_000 * PTS).unwrap();
    v.deposit(&b, 2_000 * PTS).unwrap();
    let (r, ra) = v.request(&a, 1_000 * PTS);
    r.unwrap();
    let (r, rb) = v.request(&b, 2_000 * PTS);
    r.unwrap();
    assert_eq!(v.vault().queued_shares, 3_000 * PTS);
    v.check(&[]);
    // not ready before the epoch delay: nothing processed, nothing moved
    v.process(5, &[(ra, &a), (rb, &b)]).unwrap();
    assert_eq!(v.vault().queue_head, 0);
    // out of order fails
    v.env.warp(3_601);
    expect_err(v.process(5, &[(rb, &b)]), e(VaultError::OutOfOrder), "skip the head of the queue");
    // lend most of the free funds out so only the first request can be paid
    let alw = v.grant(4_000 * PTS, 4_000 * PTS);
    let gauth = v.grantee_auth();
    let pool = v.env.token_account(&v.mint.clone(), &gauth, 0);
    v.draw(pool, 2_500 * PTS).unwrap();
    v.check(&[alw]);
    let before_a = v.env.balance(&a.tokens);
    let before_b0 = v.env.balance(&b.tokens);
    let r = v.process(5, &[(ra, &a), (rb, &b)]).unwrap();
    println!("process_withdrawals (1 paid): {} CU", r.compute_units_consumed);
    // P2-01: the 2,500 lent out are priced at 90% for the exit (haircut 250), so 1,000 shares of 5,000 pay 950 PTS
    let paid_a = v.env.balance(&a.tokens) - before_a;
    assert_eq!(paid_a, (1_000 * PTS as u128 * (4_750 * PTS as u128 + 1) / (5_000 * PTS as u128 + 1)) as u64, "paid at the exit NAV");
    assert!(paid_a < 1_000 * PTS && paid_a >= 949 * PTS);
    assert!(!v.env.exists(&ra), "request closed");
    assert_eq!(v.vault().queue_head, 1, "queue stops at the request free funds cannot cover");
    v.check(&[alw]);
    // the grantee repays, then the rest of the queue clears
    v.repay(pool, 2_500 * PTS, 0).unwrap();
    // NF-5: B's request was partly filled behind A's (what the gate allowed, at the exit price), the rest now at par
    v.process(5, &[(rb, &b)]).unwrap();
    let got_b = v.env.balance(&b.tokens) - before_b0;
    assert!(got_b > 1_950 * PTS && got_b <= 2_000 * PTS, "B got {got_b}");
    let vault = v.vault();
    assert_eq!((vault.queue_head, vault.queue_tail, vault.queued_shares), (2, 2, 0));
    assert_eq!(v.env.supply(&v.share_mint), 2_000 * PTS);
    v.check(&[alw]);
}

#[test]
fn withdraw_rounding_never_favors_the_withdrawer() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(10_000 * PTS);
    let b = v.user(10_000 * PTS);
    v.deposit(&a, 3 * PTS).unwrap();
    // NAV up by a non-round amount
    let s0 = v.signers[0].insecure_clone();
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, 700_000);
    v.quorum(id);
    v.execute(&s0, id).unwrap();
    v.env.warp(2); // deposits wait out the second of a mark
    v.deposit(&b, 7 * PTS + 1).unwrap();
    let nav = v.vault().nav().unwrap();
    let supply = v.env.supply(&v.share_mint);
    let shares = v.env.balance(&b.shares);
    let fair = (shares as u128 * nav as u128 / supply as u128) as u64;
    // mark back so deployed-less NAV stays payable from free
    v.env.warp(301); // P2-02: quorum marks are spaced
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, 0);
    v.quorum(id);
    v.execute(&s0, id).unwrap();
    let nav2 = v.vault().nav().unwrap();
    let fair2 = (shares as u128 * nav2 as u128 / supply as u128) as u64;
    let (r, rq) = v.request(&b, shares);
    r.unwrap();
    v.env.warp(3_601);
    let before = v.env.balance(&b.tokens);
    v.process(1, &[(rq, &b)]).unwrap();
    let paid = v.env.balance(&b.tokens) - before;
    assert!(paid <= fair2 && paid <= fair, "paid {paid} must not exceed the fair share {fair2}");
    assert!(paid <= 7 * PTS + 1, "never more than deposited when NAV did not rise");
    v.check(&[]);
}

#[test]
fn proposals_need_m_of_n() {
    for k in [kind::SENTINEL, kind::ORACLE, kind::TEMPO, kind::HERALD] {
        let mut v = setup(k);
        let a = v.user(10_000 * PTS);
        v.deposit(&a, 5_000 * PTS).unwrap();
        let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
        let t = v.vault().threshold as usize;
        let id = v.propose(action::TRANSFER, 1_000 * PTS, dest, 0, 0);
        for j in 1..t {
            let p: Proposal = v.env.fetch(&v.proposal_key(id));
            assert_eq!(p.status, quorum_vaults::status::OPEN, "kind {k}: open with {} of {t}", p.approval_count);
            let s0 = v.signers[0].insecure_clone();
            expect_err(v.execute_transfer(&s0, id, dest), e(VaultError::NotApproved), "execute before quorum");
            let s = v.signers[j].insecure_clone();
            v.approve_by(&s, id).unwrap();
        }
        let p: Proposal = v.env.fetch(&v.proposal_key(id));
        assert_eq!((p.status, p.approval_count as usize), (quorum_vaults::status::APPROVED, t), "kind {k}");
        assert_eq!(p.rationale_hash, h("claude review: approve, low risk"));
        let vault = v.vault();
        assert_eq!((vault.free, vault.reserved), (4_000 * PTS, 1_000 * PTS), "approved transfer reserves its funds");
        v.check(&[]);
    }
}

#[test]
fn proposal_failures() {
    let mut v = setup(kind::SENTINEL);
    let a = v.user(10_000 * PTS);
    v.deposit(&a, 5_000 * PTS).unwrap();
    let dest = v.env.token_account(&v.mint.clone(), &Keypair::new().pubkey(), 0);
    let outsider = v.env.funded();
    let (r, _) = v.propose_by(&outsider, action::TRANSFER, 10, dest, 0, 0, h("x"));
    expect_err(r, e(VaultError::NotSigner), "outsider proposes");
    let s0 = v.signers[0].insecure_clone();
    let (r, _) = v.propose_by(&s0, action::TRANSFER, 10, dest, 0, 0, [0u8; 32]);
    expect_err(r, e(VaultError::MissingRationale), "no rationale hash");
    let (r, _) = v.propose_by(&s0, 7, 10, dest, 0, 0, h("x"));
    expect_err(r, e(VaultError::BadAction), "unknown action");
    let (r, _) = v.propose_by(&s0, action::SET_ALLOWANCE, 10, MOCK_GRANTEE_ID, 5, 0, h("x"));
    expect_err(r, e(VaultError::BadAction), "max per draw above max outstanding");
    let id = v.propose(action::TRANSFER, 10 * PTS, dest, 0, 0);
    expect_err(v.approve_by(&outsider, id), e(VaultError::NotSigner), "outsider approves");
    expect_err(v.approve_by(&s0, id), e(VaultError::AlreadyApproved), "proposer approves twice");
    let s1 = v.signers[1].insecure_clone();
    v.approve_by(&s1, id).unwrap();
    expect_err(v.approve_by(&s1, id), e(VaultError::AlreadyApproved), "double approve");
    // expiry
    v.env.warp(3_601);
    let s2 = v.signers[2].insecure_clone();
    expect_err(v.approve_by(&s2, id), e(VaultError::Expired), "approve after ttl");
    // anyone may cancel an expired proposal
    v.cancel(&outsider, id).unwrap();
    let p: Proposal = v.env.fetch(&v.proposal_key(id));
    assert_eq!(p.status, quorum_vaults::status::CANCELLED);
    // a transfer bigger than free cannot reach quorum
    let id = v.propose(action::TRANSFER, 6_000 * PTS, dest, 0, 0);
    v.approve_n(id, 2);
    let s2 = v.signers[2].insecure_clone();
    expect_err(v.approve_by(&s2, id), e(VaultError::InsufficientFree), "transfer over free");
    v.check(&[]);
}

#[test]
fn transfer_reserves_then_deploys_and_cancel_releases() {
    let mut v = setup(kind::ORACLE);
    let a = v.user(10_000 * PTS);
    v.deposit(&a, 5_000 * PTS).unwrap();
    let strategy = v.env.funded();
    let dest = v.env.token_account(&v.mint.clone(), &strategy.pubkey(), 0);
    let id = v.propose(action::TRANSFER, 1_500 * PTS, dest, 0, 0);
    v.quorum(id);
    let other = v.env.token_account(&v.mint.clone(), &strategy.pubkey(), 0);
    let s3 = v.signers[3].insecure_clone();
    expect_err(v.execute_transfer(&s3, id, other), e(VaultError::BadTokenAccount), "wrong destination");
    let r = v.execute_transfer(&s3, id, dest).unwrap();
    assert_eq!(v.env.balance(&dest), 1_500 * PTS);
    let vault = v.vault();
    assert_eq!((vault.free, vault.reserved, vault.deployed), (3_500 * PTS, 0, 1_500 * PTS));
    assert_eq!(vault.nav().unwrap(), 5_000 * PTS, "deployed funds stay in NAV");
    assert_eq!(events::<quorum_vaults::Transferred>(&r.logs).len(), 1);
    expect_err(v.execute_transfer(&s3, id, dest), e(VaultError::NotApproved), "execute twice");
    v.check(&[]);
    // an approved transfer cancelled by its proposer goes back to free
    let id = v.propose(action::TRANSFER, 500 * PTS, dest, 0, 0);
    v.quorum(id);
    assert_eq!(v.vault().reserved, 500 * PTS);
    let s1 = v.signers[1].insecure_clone();
    expect_err(v.cancel(&s1, id), e(VaultError::Unauthorized), "non-proposer cancels before expiry");
    let s0 = v.signers[0].insecure_clone();
    v.cancel(&s0, id).unwrap();
    assert_eq!((v.vault().free, v.vault().reserved), (3_500 * PTS, 0));
    v.check(&[]);
    // the strategy returns 1,560 on 1,500 basis: gain within one agent's mark limit
    let st = strategy.insecure_clone();
    expect_err(v.return_funds(&st, dest, 1_560 * PTS, 1_500 * PTS), e(VaultError::NotSigner), "non-signer returns");
    // move the strategy's tokens to the signer's account so the signer can return them
    let src = v.env.token_account(&v.mint.clone(), &s0.pubkey(), 1_560 * PTS);
    expect_err(v.return_funds(&s0, src, 0, 0), e(VaultError::ZeroAmount), "empty return");
    expect_err(v.return_funds(&s0, src, 0, 1_500 * PTS), e(VaultError::MarkTooLarge), "write off all deployed funds alone");
    v.return_funds(&s0, src, 1_560 * PTS, 1_500 * PTS).unwrap();
    let vault = v.vault();
    assert_eq!((vault.deployed, vault.nav_adjust, vault.free), (0, 0, 5_060 * PTS));
    assert_eq!(vault.total_gain, 60 * PTS);
    v.check(&[]);
}

#[test]
fn pause_by_one_unpause_by_quorum() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(10_000 * PTS);
    v.deposit(&a, 1_000 * PTS).unwrap();
    let outsider = v.env.funded();
    expect_err(v.pause(&outsider), e(VaultError::NotSigner), "outsider pauses");
    let s2 = v.signers[2].insecure_clone();
    v.pause(&s2).unwrap();
    assert!(v.vault().paused);
    expect_err(v.deposit(&a, 1), e(VaultError::Paused), "deposit while paused");
    let s0 = v.signers[0].insecure_clone();
    expect_err(v.mark(&s0, 1), e(VaultError::Paused), "mark while paused");
    // withdrawals can still be queued but not processed
    let (r, rq) = v.request(&a, 100 * PTS);
    r.unwrap();
    v.env.warp(3_601);
    expect_err(v.process(1, &[(rq, &a)]), e(VaultError::Paused), "process while paused");
    // unpause needs 3 of 4
    let id = v.propose(action::UNPAUSE, 0, Pubkey::default(), 0, 0);
    v.approve_n(id, 2);
    expect_err(v.execute(&s0, id), e(VaultError::NotApproved), "unpause with 2 of 4");
    let s2 = v.signers[2].insecure_clone();
    v.approve_by(&s2, id).unwrap();
    v.execute(&s0, id).unwrap();
    assert!(!v.vault().paused);
    v.process(1, &[(rq, &a)]).unwrap();
    // the admin can pause too
    let admin = v.admin.insecure_clone();
    v.pause(&admin).unwrap();
    assert!(v.vault().paused);
    v.check(&[]);
}

#[test]
fn mark_nav_limits() {
    let mut v = setup(kind::HERALD);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let s1 = v.signers[1].insecure_clone();
    // nothing deployed: nothing to mark
    expect_err(v.mark(&s1, 1), e(VaultError::MarkTooLarge), "mark with nothing deployed");
    v.deploy(5_000 * PTS);
    // 2% of 10,000 = 200 points per single-agent step
    v.mark(&s1, 200 * PTS as i64).unwrap();
    assert_eq!(v.vault().nav().unwrap(), 10_200 * PTS);
    expect_err(v.mark(&s1, 0), e(VaultError::MarkTooSoon), "second mark right away");
    v.env.warp(301);
    expect_err(v.mark(&s1, 500 * PTS as i64), e(VaultError::MarkTooLarge), "step over 2%");
    expect_err(v.mark(&s1, 3_000 * PTS as i64), e(VaultError::MarkTooLarge), "over half of deployed");
    v.mark(&s1, 0).unwrap();
    let outsider = v.env.funded();
    expect_err(v.mark(&outsider, 0), e(VaultError::NotSigner), "outsider marks");
    // P2-02: a quorum mark is spaced from the last mark and moves NAV at most 25% of base NAV (so NAV cannot go negative in one step)
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, -(20_000 * PTS as i64));
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    expect_err(v.execute(&s0, id), e(VaultError::MarkTooSoon), "quorum mark right after a mark");
    v.env.warp(301);
    expect_err(v.execute(&s0, id), e(VaultError::MarkTooLarge), "mark below zero is over the quorum step");
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, 1_500 * PTS as i64);
    v.quorum(id);
    let r = v.execute(&s0, id).unwrap();
    assert_eq!(v.vault().nav().unwrap(), 11_500 * PTS);
    assert_eq!(events::<quorum_vaults::NavMarked>(&r.logs)[0].proposal, Some(id));
    v.check(&[]);
}

#[test]
fn set_policy_admin_only_and_signer_rotation() {
    let mut v = setup(kind::HERALD);
    let outsider = v.env.funded();
    expect_fail(v.set_policy(&outsider, policy(), None, None), "outsider sets policy");
    let s0 = v.signers[0].insecure_clone();
    expect_fail(v.set_policy(&s0, policy(), None, None), "an agent sets policy");
    let admin = v.admin.insecure_clone();
    v.set_policy(&admin, Policy { withdraw_delay: 7_200, ..policy() }, None, None).unwrap();
    assert_eq!(v.vault().withdraw_delay, 7_200);
    expect_err(v.set_policy(&admin, Policy { max_mark_step_bps: 5_000, ..policy() }, None, None), e(VaultError::BadPolicy), "mark step over 20%");
    // an open proposal stops counting once the signer set changes
    let id = v.propose(action::UNPAUSE, 0, Pubkey::default(), 0, 0);
    let fresh: Vec<Keypair> = (0..3).map(|_| v.env.funded()).collect();
    expect_err(v.set_policy(&admin, policy(), Some(vec![fresh[0].pubkey(), fresh[1].pubkey()]), None), e(VaultError::BadSignerSet), "2 signers for 2-of-3");
    v.set_policy(&admin, policy(), Some(fresh.iter().map(|k| k.pubkey()).collect()), None).unwrap();
    expect_err(v.approve_by(&fresh[1], id), e(VaultError::StaleSignerSet), "approval from the new set on an old proposal");
    expect_err(v.approve_by(&s0, id), e(VaultError::StaleSignerSet), "old signer approves an old proposal");
    // rotate the admin (Squads multisig vault key changes)
    let new_admin = v.env.funded();
    v.set_policy(&admin, policy(), None, Some(new_admin.pubkey())).unwrap();
    expect_fail(v.set_policy(&admin, policy(), None, None), "old admin after rotation");
    v.set_policy(&new_admin, policy(), None, None).unwrap();
}

#[test]
fn allowance_draw_repay_limits() {
    let mut v = setup(kind::SENTINEL);
    let a = v.user(100_000 * PTS);
    v.deposit(&a, 10_000 * PTS).unwrap();
    let gauth = v.grantee_auth();
    let pool = v.env.token_account(&v.mint.clone(), &gauth, 0);
    // no allowance yet: the draw fails (account missing)
    expect_fail(v.draw(pool, 100 * PTS), "draw before any allowance");
    let alw = v.grant(200 * PTS, 500 * PTS);
    let al: Allowance = v.env.fetch(&alw);
    assert_eq!((al.max_per_draw, al.max_outstanding, al.grantee_auth), (200 * PTS, 500 * PTS, gauth));
    let r = v.draw(pool, 200 * PTS).unwrap();
    println!("draw (via grantee CPI): {} CU", r.compute_units_consumed);
    assert_eq!(v.env.balance(&pool), 200 * PTS);
    v.check(&[alw]);
    expect_err(v.draw(pool, 201 * PTS), e(VaultError::OverMaxDraw), "over max per draw");
    v.draw(pool, 200 * PTS).unwrap();
    expect_err(v.draw(pool, 101 * PTS), e(VaultError::OverMaxOutstanding), "over max outstanding");
    v.draw(pool, 100 * PTS).unwrap();
    v.check(&[alw]);
    let vault = v.vault();
    assert_eq!((vault.free, vault.outstanding), (9_500 * PTS, 500 * PTS));
    assert_eq!(vault.nav().unwrap(), 10_000 * PTS, "lent funds stay in NAV");
    // a seed comes back with a gain on a fully-closed line: 500 drawn, 560 back
    v.env.credit(&pool, 60 * PTS);
    let r = v.repay(pool, 560 * PTS, 0).unwrap();
    println!("repay (via grantee CPI): {} CU", r.compute_units_consumed);
    let ev = &events::<quorum_vaults::Repaid>(&r.logs)[0];
    assert_eq!((ev.principal_closed, ev.gain, ev.loss), (500 * PTS, 60 * PTS, 0));
    assert_eq!(v.vault().nav().unwrap(), 10_060 * PTS);
    v.check(&[alw]);
    // a seed lost to a bust: 200 drawn, 150 back, 50 written off
    v.draw(pool, 200 * PTS).unwrap();
    v.repay(pool, 150 * PTS, 50 * PTS).unwrap();
    let vault = v.vault();
    assert_eq!((vault.outstanding, vault.total_loss), (0, 50 * PTS));
    assert_eq!(vault.nav().unwrap(), 10_010 * PTS);
    v.check(&[alw]);
    // pausing stops draws; repays still land
    v.draw(pool, 100 * PTS).unwrap();
    let s4 = v.signers[4].insecure_clone();
    v.pause(&s4).unwrap();
    expect_err(v.draw(pool, 10 * PTS), e(VaultError::Paused), "draw while paused");
    v.repay(pool, 100 * PTS, 0).unwrap();
    v.check(&[alw]);
    // a stranger signing as grantee_auth directly is not the grantee PDA
    let stranger = v.env.funded();
    let i = ix(
        QV,
        qa::Draw { vault: v.vault, allowance: alw, treasury: v.treasury, destination: pool, grantee_auth: stranger.pubkey(), token_program: TOKEN },
        qi::Draw { amount: 1 },
    );
    let id = v.propose(action::UNPAUSE, 0, Pubkey::default(), 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute(&s0, id).unwrap();
    expect_err(v.env.send(&[i], &[&stranger]), e(VaultError::BadGrantee), "stranger draws");
    // lowering the allowance below what is outstanding blocks new draws but not repays
    v.draw(pool, 200 * PTS).unwrap();
    let id = v.propose(action::SET_ALLOWANCE, 50 * PTS, MOCK_GRANTEE_ID, 100 * PTS, 0);
    v.quorum(id);
    v.set_allowance(&s0, id, MOCK_GRANTEE_ID).unwrap();
    expect_err(v.draw(pool, 1), e(VaultError::OverMaxOutstanding), "draw over a lowered cap");
    v.repay(pool, 200 * PTS, 0).unwrap();
    v.draw(pool, 50 * PTS).unwrap();
    v.check(&[alw]);
    // the vault cannot lend more than it holds free
    let id = v.propose(action::SET_ALLOWANCE, 1_000_000 * PTS, MOCK_GRANTEE_ID, 1_000_000 * PTS, 0);
    v.quorum(id);
    v.set_allowance(&s0, id, MOCK_GRANTEE_ID).unwrap();
    let free = v.vault().free;
    expect_err(v.draw(pool, free + 1), e(VaultError::InsufficientFree), "draw over free");
    v.check(&[alw]);
}

#[test]
fn set_allowance_needs_an_approved_allowance_proposal() {
    let mut v = setup(kind::TEMPO);
    let s0 = v.signers[0].insecure_clone();
    let id = v.propose(action::SET_ALLOWANCE, 10, MOCK_GRANTEE_ID, 20, 0);
    expect_err(v.set_allowance(&s0, id, MOCK_GRANTEE_ID), e(VaultError::NotApproved), "allowance before quorum");
    v.quorum(id);
    let other = Keypair::new().pubkey();
    let i = ix(
        QV,
        qa::SetAllowance {
            vault: v.vault,
            signer: s0.pubkey(),
            proposal: v.proposal_key(id),
            grantee_program: other,
            allowance: v.allowance_key(&other),
            system_program: SYS,
        },
        qi::SetAllowance {},
    );
    expect_err(v.env.send(&[i], &[&s0]), e(VaultError::BadAction), "allowance for a different grantee");
    let unpause = v.propose(action::UNPAUSE, 0, Pubkey::default(), 0, 0);
    v.quorum(unpause);
    expect_err(v.set_allowance(&s0, unpause, MOCK_GRANTEE_ID), e(VaultError::NotApproved), "unpause proposal used as allowance");
    v.set_allowance(&s0, id, MOCK_GRANTEE_ID).unwrap();
    expect_err(v.set_allowance(&s0, id, MOCK_GRANTEE_ID), e(VaultError::NotApproved), "allowance proposal reused");
    let _ = WithdrawRequest::DISCRIMINATOR;
}

use anchor_lang::Discriminator;
