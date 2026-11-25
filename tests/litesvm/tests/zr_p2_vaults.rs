//! Zero-residual round, package P2 (quorum_vaults): P2-01 exit haircut and utilisation gate, P2-02 deposit anchor,
//! quorum mark cap and spacing, and the solo up-step while a withdrawal is queued.
//!
//! Build first: scripts/chain/docker.sh './scripts/chain/build.sh quorum_vaults'
//!              scripts/chain/docker.sh './scripts/chain/build-test-programs.sh mock_grantee'




//!


use anchor_lang::prelude::Pubkey as APubkey;
use onair_litesvm_tests::coins_helpers::*;
use quorum_vaults::{accounts as qa, action, instruction as qi, kind, seeds, Allowance, Policy, Vault, VaultError};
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


const D: u64 = PTS;

/// A token account owned by the mock grantee's authority (what draw pays into and repay pulls from).
fn pool_of(v: &mut V) -> Pubkey {
    let (mint, auth) = (v.mint, v.grantee_auth());
    v.env.token_account(&mint, &auth, 0)
}

fn deploy(v: &mut V, amount: u64) -> User {
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, amount, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).map_err(|e| e.meta.logs.join("\n")).unwrap();
    sink
}

/// Quorum MarkNav proposal executed by signer 0.
fn quorum_mark(v: &mut V, adjust: i64) -> TxResult {
    let id = v.propose(action::MARK_NAV, 0, Pubkey::default(), 0, adjust);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute(&s0, id)
}

/// P2-01 (RT-B-6): lent-out funds are valued at par for deposits but at (1 - haircut) for exits, so an informed LP
/// who leaves before a loss on the lent funds is realized does not take par out of the remaining LP.
#[test]
fn p2_01_exit_prices_lent_funds_with_a_haircut_and_the_rest_stays_for_remaining_lps() {
    let run = |informed_exit: bool| -> (u64, u64) {
        let mut v = setup(kind::TEMPO);
        let a = v.user(10_000 * D);
        let b = v.user(10_000 * D);
        v.deposit(&a, 1_000 * D).unwrap();
        v.deposit(&b, 1_000 * D).unwrap();
        let allowance = v.grant(1_000 * D, 1_000 * D);
        assert_eq!(v.env.fetch::<Allowance>(&allowance).exit_haircut_bps, quorum_vaults::DEFAULT_EXIT_HAIRCUT_BPS);
        let pool = pool_of(&mut v);
        v.draw(pool, 400 * D).unwrap();
        // deposits stay at par: NAV 2000 for 2000 shares
        let vault = v.vault();
        assert_eq!(vault.nav().unwrap(), 2_000 * D);
        assert_eq!(vault.exit_discount, 40 * D, "10% of the 400 lent");
        let c = v.user(10_000 * D);
        v.env.warp(1);
        v.deposit(&c, 100 * D).unwrap();
        assert_eq!(v.env.balance(&c.shares), 100 * D, "a deposit is priced at par");
        v.env.warp(1);
        let mut a_got = 0;
        if informed_exit {
            let sh = v.env.balance(&a.shares);
            let (r, req) = v.request(&a, sh);
            r.unwrap();
            v.env.warp(3_601);
            let before = v.env.balance(&a.tokens);
            v.process(5, &[(req, &a)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
            a_got = v.env.balance(&a.tokens) - before;
        }
        // the lent funds are then lost: all 400 written off
        v.repay(pool, 0, 400 * D).unwrap();
        v.check(&[v.allowance_key(&MOCK_GRANTEE_ID)]);
        assert_eq!(v.vault().exit_discount, 0, "the discount follows the allowance's outstanding");
        let nav_left = v.vault().nav().unwrap();
        (a_got, nav_left)
    };
    let (_, nav_no_exit) = run(false);
    let (a_got, nav_after_exit) = run(true);
    // A's par share of the 2100 NAV is 1000/2100*... compute: without any haircut A would take 1000/2100 of par 2100 = 1000
    println!("informed exit paid {} PTS; remaining NAV {} PTS (no exit run: {} PTS)", a_got / D, nav_after_exit / D, nav_no_exit / D);
    assert!(a_got < 1_000 * D, "exit at par on the lent funds is the bug: got {a_got}");
    // A owns 1000/2100 of everything: 1000/2100 * (2100 - 0.9*... ) with 10% haircut on 400 lent: pays < par by ~19
    assert!(a_got <= 1_000 * D - 15 * D, "haircut is about 10% of A's 190 PTS lent share, got {a_got}");
    // the remaining LPs keep the difference: they hold more than the pro-rata of the post-loss NAV
    // (A leaving at par would have left nav_no_exit - 1000; the haircut stays behind on top of that)
    assert_eq!(nav_after_exit + a_got, nav_no_exit, "nothing leaks: what A did not take stays in the vault");
    assert!(nav_after_exit >= nav_no_exit - 1_000 * D + 15 * D, "remaining LPs keep the haircut: {nav_after_exit}");
}

/// P2-01: the utilisation gate: an exit that would leave free funds under 20% of NAV is only paid as far as the gate
/// allows (a partial fill of the head request, NF-5), never past it; the rest is paid when funds come back.
#[test]
fn p2_01_utilisation_gate_holds_an_exit_that_drains_free_funds() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(10_000 * D);
    let b = v.user(10_000 * D);
    v.deposit(&a, 1_000 * D).unwrap();
    v.deposit(&b, 1_000 * D).unwrap();
    let allowance = v.grant(2_000 * D, 2_000 * D);
    let pool = pool_of(&mut v);
    v.draw(pool, 1_300 * D).unwrap();
    // A asks for half: 500 shares ~ 467 PTS, free 700 -> 233 is 15% of the remaining NAV: only 375 PTS fit the gate
    let (r, req) = v.request(&a, 500 * D);
    r.unwrap();
    v.env.warp(3_601);
    v.process(5, &[(req, &a)]).unwrap();
    assert_eq!(v.vault().queue_head, 0, "the head request stays queued with its remainder");
    let paid = v.env.balance(&a.tokens) - 9_000 * D;
    assert!(paid > 0 && paid <= 375 * D, "paid {paid}: at most what the gate allows");
    let vt = v.vault();
    assert!(vt.free as u128 * 10_000 >= vt.nav().unwrap() as u128 * quorum_vaults::MIN_FREE_BPS, "free funds stay at or above 20% of NAV");
    // a repayment brings free funds back: the rest goes through
    v.repay(pool, 600 * D, 0).unwrap();
    v.process(5, &[(req, &a)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.vault().queue_head, 1);
    assert!(v.env.balance(&a.tokens) > 9_000 * D + 400 * D);
    v.check(&[allowance]);
}

/// NF-5 / P2-01: one oversized head request cannot stall the queue: it is partly filled with whatever the gate leaves
/// free, shrinks on every crank, and the requests behind it are served once it is done.
#[test]
fn nf5_an_oversized_head_request_is_partly_filled_instead_of_blocking_the_queue() {
    let mut v = setup(kind::TEMPO);
    let a = v.user(10_000 * D);
    let b = v.user(10_000 * D);
    v.deposit(&a, 1_000 * D).unwrap();
    v.deposit(&b, 1_000 * D).unwrap();
    let allowance = v.grant(2_000 * D, 2_000 * D);
    let pool = pool_of(&mut v);
    v.draw(pool, 1_300 * D).unwrap();
    // A (head) wants everything, B behind it a little
    let sa = v.env.balance(&a.shares);
    let (r, req_a) = v.request(&a, sa);
    r.unwrap();
    let (r, req_b) = v.request(&b, 100 * D);
    r.unwrap();
    v.env.warp(3_601);
    let a0 = v.env.balance(&a.tokens);
    let m = v.process(5, &[(req_a, &a), (req_b, &b)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(events::<quorum_vaults::WithdrawPartiallyProcessed>(&m.logs).len(), 1);
    let got1 = v.env.balance(&a.tokens) - a0;
    assert!(got1 > 0, "the head made progress");
    let r1: quorum_vaults::WithdrawRequest = v.env.fetch(&req_a);
    assert!(r1.shares < sa && r1.shares > 0, "the remainder stays queued: {}", r1.shares);
    assert_eq!(v.vault().queue_head, 0);
    assert_eq!(v.vault().queued_shares, r1.shares + 100 * D);
    assert_eq!(v.vault().queued_shares, v.env.balance(&v.escrow));
    // the gate holds: free funds never drop under 20% of NAV
    let vt = v.vault();
    assert!(vt.free as u128 * 10_000 >= vt.nav().unwrap() as u128 * quorum_vaults::MIN_FREE_BPS);
    // repayments release the rest, then B is served behind it
    v.repay(pool, 1_300 * D, 0).unwrap();
    v.process(5, &[(req_a, &a), (req_b, &b)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.vault().queue_head, 2, "head finished, B served");
    assert_eq!(v.env.balance(&a.shares), 0);
    v.check(&[allowance]);
    // a partly filled request can still be cancelled for the remainder
    let c = v.user(10_000 * D);
    v.deposit(&c, 500 * D).unwrap();
    v.draw(pool, 1_000 * D).unwrap();
    let sc = v.env.balance(&c.shares);
    let (r, req_c) = v.request(&c, sc);
    r.unwrap();
    v.env.warp(3_601);
    v.process(5, &[(req_c, &c)]).unwrap();
    let left: quorum_vaults::WithdrawRequest = v.env.fetch(&req_c);
    if left.shares > 0 {
        v.cancel_withdraw(&c, req_c).map_err(|e| e.meta.logs.join("\n")).unwrap();
        assert_eq!(v.env.balance(&c.shares), left.shares);
    }
}

/// P2-01: the haircut is a SetAllowance parameter (`adjust`), 0 keeps it, above 50% is refused.
#[test]
fn p2_01_haircut_is_set_by_the_allowance_proposal() {
    let mut v = setup(kind::TEMPO);
    let id = v.propose(action::SET_ALLOWANCE, 10 * D, MOCK_GRANTEE_ID, 100 * D, 2_500);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.set_allowance(&s0, id, MOCK_GRANTEE_ID).unwrap();
    assert_eq!(v.env.fetch::<Allowance>(&v.allowance_key(&MOCK_GRANTEE_ID)).exit_haircut_bps, 2_500);
    // adjust 0 on an update keeps it
    let id = v.propose(action::SET_ALLOWANCE, 20 * D, MOCK_GRANTEE_ID, 200 * D, 0);
    v.quorum(id);
    v.set_allowance(&s0, id, MOCK_GRANTEE_ID).unwrap();
    assert_eq!(v.env.fetch::<Allowance>(&v.allowance_key(&MOCK_GRANTEE_ID)).exit_haircut_bps, 2_500);
    // over the maximum is refused at propose
    let (r, _) = v.propose_by(&s0, action::SET_ALLOWANCE, 10 * D, MOCK_GRANTEE_ID, 100 * D, 5_001, h("x"));
    expect_err(r, e(VaultError::BadAction), "haircut over 50%");
}

/// P2-02: a rogue quorum marks the deployed funds down, deposits at the low NAV, marks back and exits. Deposits are
/// priced at the pre-mark-down NAV (decaying over a day), so the round trip makes nothing; after a day the price is the
/// NAV again.
#[test]
fn p2_02_mark_down_deposit_sandwich_gets_the_anchor_price() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * D);
    v.deposit(&b, 10_000 * D).unwrap();
    deploy(&mut v, 8_000 * D);
    // one quorum mark (within the 25% cap): NAV 10_000 -> 7_500
    v.env.warp(301);
    quorum_mark(&mut v, -2_500 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.vault().nav().unwrap(), 7_500 * D);
    assert_eq!(v.vault().nav_anchor, 10_000 * D);
    // NF-4: the next 25% step is over the 24 h window cap
    v.env.warp(301);
    let r = quorum_mark(&mut v, -5_000 * D as i64);
    expect_err(r, e(VaultError::MarkTooLarge), "50% inside the window");
    // the attacker deposits 5000 at "NAV 7500": it would get 6667 shares, but the price is the pre-mark NAV: 5000
    let c = v.user(1_000_000 * D);
    v.env.warp(2);
    v.deposit(&c, 5_000 * D).unwrap();
    let got = v.env.balance(&c.shares);
    assert!(got <= 5_000 * D * 101 / 100, "deposit must be priced at the pre-mark NAV, got {got} shares");
    // mark back up and the round trip is worth what it put in
    v.env.warp(301);
    quorum_mark(&mut v, 0).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let vault = v.vault();
    let worth = (vault.nav().unwrap() as u128 * got as u128 / v.env.supply(&v.share_mint) as u128) as u64;
    assert!(worth <= 5_000 * D * 101 / 100, "the sandwich must not profit: worth {worth}");
    // a day after the mark-down the anchor is gone
    v.env.warp(86_401);
    let d = v.user(1_000_000 * D);
    let (supply, nav) = (v.env.supply(&v.share_mint), v.vault().nav().unwrap());
    v.deposit(&d, 1_000 * D).unwrap();
    let got_d = v.env.balance(&d.shares);
    let want = (1_000 * D) as u128 * (supply as u128 + 1) / (nav as u128 + 1);
    assert_eq!(got_d as u128, want, "after the window deposits are priced at NAV");
}

/// NF-3: the anchor's premium decays linearly over the window and a further mark-down re-anchors from the decayed
/// value: slow daily drift never keeps deposits priced at a stale high NAV.
#[test]
fn nf3_deposit_anchor_decays_and_does_not_extend_with_slow_drift() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * D);
    v.deposit(&b, 10_000 * D).unwrap();
    deploy(&mut v, 8_000 * D);
    let s1 = v.signers[1].insecure_clone();
    // day 0: NAV 10_000 -> 9_900 (anchor 10_000)
    v.env.warp(301);
    v.mark(&s1, -100 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // 12 h later the premium (100) has decayed to about half
    v.env.warp(43_200);
    let now = v.env.now();
    let dn = v.vault().deposit_nav(now).unwrap();
    assert!(dn > 9_900 * D + 45 * D && dn < 9_900 * D + 55 * D, "half the premium left: {dn}");
    // 23 h after the first mark: a second step down (-200 total, inside the 2% window cap)
    v.env.warp(23 * 3_600 - 43_200 - 301);
    v.mark(&s1, -200 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // a day on, a third (new window): NAV 9_700
    v.env.warp(86_400);
    v.mark(&s1, -300 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let nav = v.vault().nav().unwrap();
    assert_eq!(nav, 9_700 * D);
    v.env.warp(1);
    let now = v.env.now();
    let dn = v.vault().deposit_nav(now).unwrap();
    // only the latest step (100) is still a premium; the old anchor (10_000, a 300 premium) would have kept the full
    // cumulative decline priced in
    assert!(dn <= nav + 100 * D + 100, "premium {} must be at most the last step", dn - nav);
    assert!(dn < 10_000 * D - 150 * D, "the original anchor must not survive: {dn}");
}

/// P2-02 / NF-4: a quorum MarkNav moves NAV at most 25% of base NAV per step AND per 24 h window, and is spaced 300 s
/// from the last mark.
#[test]
fn p2_02_quorum_mark_is_capped_and_spaced() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * D);
    v.deposit(&b, 10_000 * D).unwrap();
    deploy(&mut v, 8_000 * D);
    v.env.warp(301);
    // 30% of base NAV: refused
    let r = quorum_mark(&mut v, -3_000 * D as i64);
    expect_err(r, e(VaultError::MarkTooLarge), "a 30% quorum mark");
    // 25% exactly: accepted
    quorum_mark(&mut v, -2_500 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // straight after: too soon
    let r = quorum_mark(&mut v, -3_000 * D as i64);
    expect_err(r, e(VaultError::MarkTooSoon), "a second quorum mark inside 300 s");
    // spaced, but a further 25% inside the same 24 h window is refused (cumulative cap)
    v.env.warp(301);
    let r = quorum_mark(&mut v, -5_000 * D as i64);
    expect_err(r, e(VaultError::MarkTooLarge), "50% inside the window");
    // the other direction back toward the window's start is fine, up to the window cap from its start
    quorum_mark(&mut v, -1_000 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // a new window a day later allows another 25%
    v.env.warp(86_401);
    quorum_mark(&mut v, -3_500 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// P2-02: while a withdrawal is queued a solo mark may raise NAV only 0.5% of base per window (2% otherwise).
#[test]
fn p2_02_solo_up_step_is_half_a_percent_while_a_withdrawal_is_queued() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * D);
    let a = v.user(1_000_000 * D);
    v.deposit(&b, 10_000 * D).unwrap();
    v.deposit(&a, 3_000 * D).unwrap();
    deploy(&mut v, 8_000 * D);
    let s1 = v.signers[1].insecure_clone();
    // nothing queued: +2% of 13_000 = 260 is fine
    v.env.warp(301);
    v.mark(&s1, 260 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    v.mark(&s1, 0).unwrap_err();
    v.env.warp(86_401);
    v.mark(&s1, 0).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // a request is queued: only +0.5% (65) up
    let sh = v.env.balance(&a.shares);
    v.request(&a, sh).0.unwrap();
    v.env.warp(301);
    let r = v.mark(&s1, 100 * D as i64);
    expect_err(r, e(VaultError::MarkTooLarge), "+0.77% while queued");
    v.mark(&s1, 65 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // marking down is not held to the half-percent (only to the usual step)
    v.env.warp(301);
    v.mark(&s1, 5 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// R3-4: the quorum window cap is carry-over accounting, not a fixed window that restarts all at once. Two 25% marks made
/// 300 s apart across the old window boundary moved NAV about +/-56%; now the allowance regains only linearly (25% per 24 h),
/// so the second mark gets a sliver and the full 25% again only a day after the first.
#[test]
fn r3_4_quorum_marks_cannot_double_across_a_window_boundary() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * D);
    v.deposit(&b, 10_000 * D).unwrap();
    deploy(&mut v, 8_000 * D);
    // the first quorum mark starts the window (a mark to the current value)
    v.env.warp(301);
    quorum_mark(&mut v, 0).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // 24 h less 5 minutes later: the full 25% for this window
    v.env.warp(86_100);
    quorum_mark(&mut v, -2_500 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // 5 minutes on, the old fixed window rolled over here and allowed another 25% (-5000); now it does not
    v.env.warp(301);
    expect_err(quorum_mark(&mut v, -5_000 * D as i64), e(VaultError::MarkTooLarge), "a second 25% across the boundary");
    expect_err(quorum_mark(&mut v, -3_000 * D as i64), e(VaultError::MarkTooLarge), "even a 5% step");
    // what has been earned back in those 5 minutes (25% x 301 / 86400 = 8.7 points) is allowed, nothing like 25%
    quorum_mark(&mut v, -2_508 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // a day after the first mark the full allowance is back: another 25% step is fine
    v.env.warp(86_400);
    quorum_mark(&mut v, -5_000 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.vault().nav_adjust, -5_000 * D as i64);
    // and moving back toward the reference is always allowed
    v.env.warp(301);
    quorum_mark(&mut v, -4_000 * D as i64).map_err(|e| e.meta.logs.join("\n")).unwrap();
}
