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



// ======================= RED TEAM B: vault attacks =======================

fn step_mark(v: &mut V, who: &Keypair, up: bool) -> TxResult {
    let vault = v.vault();
    let nav = vault.nav().unwrap() as i128 - vault.nav_adjust as i128; // base NAV, the mark limit is measured on it
    // P2-02: while a withdrawal is queued an upward solo mark is held to 0.5% of base NAV
    let bps = if up && vault.queued_shares > 0 { vault.max_mark_step_bps.min(50) } else { vault.max_mark_step_bps };
    let step = (nav as u128 * bps as u128 / 10_000) as i64;
    let new = if up { vault.nav_adjust + step } else { vault.nav_adjust - step };
    v.mark(who, new)
}


/// RT-B-1: one rogue agent signer (no quorum) + a pre-queued accomplice withdrawal. The accomplice queues a
/// full withdrawal, waits out withdraw_delay, then the signer walks nav_adjust up +step every 300 s (16 marks,
/// each within max_mark_step_bps and the 50%-of-deployed solo bound). One second after the last mark the
/// accomplice's request is cranked at the pumped NAV. The 3600 s "pause window" never applies: the request was
/// ready before the first mark, and only the SAME second as a mark is blocked.
#[test]
fn rtb1_rogue_signer_marks_up_then_preready_withdrawal_cashes_out() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    let a = v.user(1_000_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    v.deposit(&a, 3_000 * PTS).unwrap();
    // quorum deploys 8000 PTS of the vault (cost basis), leaving 5000 free
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, 8_000 * PTS, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(v.vault().deployed, 8_000 * PTS);
    // accomplice queues all shares and the request ripens
    let a_shares = v.env.balance(&a.shares);
    let (r, ra) = v.request(&a, a_shares);
    r.unwrap();
    v.env.warp(3_601);
    let nav_fair = v.vault().nav().unwrap();
    let s1 = v.signers[1].insecure_clone();
    let mut marks = 0;
    for _ in 0..40 {
        if step_mark(&mut v, &s1, true).is_ok() {
            marks += 1;
        }
        v.env.warp(301);
    }
    let vault = v.vault();
    println!("marks accepted: {marks}, nav_adjust {} PTS ({}% of deployed), nav {} -> {} PTS", vault.nav_adjust / PTS as i64, vault.nav_adjust * 100 / vault.deployed as i64, nav_fair / PTS, vault.nav().unwrap() / PTS);
    let before = v.env.balance(&a.tokens);
    v.process(5, &[(ra, &a)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let got = v.env.balance(&a.tokens) - before;
    println!("accomplice deposited 3000 PTS, cashed out {} PTS (fair share at pre-mark NAV: {} PTS)", got / PTS, 3_000);
    assert!(got <= 3_000 * PTS, "accomplice extracted {} PTS above its 3000 PTS from the other depositor", (got - 3_000 * PTS) / PTS);
}

/// RT-B-2: same single signer, but a one-shot: mark once (+step), crank the ready withdrawal one second later.
#[test]
fn rtb2_single_mark_then_crank_next_second() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    let a = v.user(1_000_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    v.deposit(&a, 3_000 * PTS).unwrap();
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, 8_000 * PTS, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).unwrap();
    let a_shares = v.env.balance(&a.shares);
    let (r, ra) = v.request(&a, a_shares);
    r.unwrap();
    v.env.warp(3_601);
    let s1 = v.signers[1].insecure_clone();
    step_mark(&mut v, &s1, true).unwrap();
    // same second: refused
    assert!(v.process(5, &[(ra, &a)]).is_err());
    v.env.warp(1);
    let before = v.env.balance(&a.tokens);
    v.process(5, &[(ra, &a)]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let got = v.env.balance(&a.tokens) - before;
    println!("one mark, crank at +1 s: accomplice got {} PTS for 3000 PTS deposited", got as f64 / PTS as f64);
    assert!(got <= 3_000 * PTS, "profit {} base units", got.saturating_sub(3_000 * PTS));
}

/// RT-B-1 (drift cap): solo marks cannot walk nav_adjust more than one step away from where the 24 h window began,
/// however many marks (300 s apart) the signer makes; the first mark is accepted, the rest of the window are refused.
#[test]
fn rtb1b_solo_marks_cannot_drift_beyond_one_step_per_day() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    v.deposit(&b, 13_000 * PTS).unwrap();
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, 8_000 * PTS, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).unwrap();
    let s1 = v.signers[1].insecure_clone();
    let (mut ok_marks, mut refused) = (0, 0);
    for _ in 0..40 {
        if step_mark(&mut v, &s1, true).is_ok() { ok_marks += 1 } else { refused += 1 }
        v.env.warp(301);
    }
    assert_eq!(ok_marks, 1, "only the first mark of the window counts");
    assert!(refused >= 39);
    let drift = v.vault().nav_adjust;
    assert!(drift as u128 * 10_000 <= 13_000 * PTS as u128 * 200 + 1, "one step (2%) at most, got {drift}");
    // a day later the signer may move again
    v.env.warp(86_400);
    step_mark(&mut v, &s1, true).unwrap();
}

/// R2 (judge new finding): return_funds rewrites nav_adjust (a realized return, not a mark); the solo anchor moves by
/// the same delta, so a legitimate one-step re-mark right afterwards is accepted (it was refused for up to 24 h).
#[test]
fn r2_return_funds_shifts_the_solo_anchor() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    v.deposit(&b, 13_000 * PTS).unwrap();
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, 8_000 * PTS, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).unwrap();
    let s1 = v.signers[1].insecure_clone();
    // a first solo mark opens the 24 h window (anchor = 0), then 1,000 PTS of cost is written off via return_funds
    step_mark(&mut v, &s1, true).unwrap();
    let before = v.vault();
    let nav0 = before.nav().unwrap();
    let mint = v.mint;
    let src = v.env.token_account(&mint, &s1.pubkey(), 0);
    v.return_funds(&s1, src, 0, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let after = v.vault();
    assert_eq!(after.nav().unwrap(), nav0, "return_funds with no cash keeps NAV");
    // the anchor moved with nav_adjust: the distance from the anchor is unchanged (one step)
    assert_eq!(after.nav_adjust - after.solo_anchor_adjust, before.nav_adjust - before.solo_anchor_adjust);
    v.env.warp(301);
    // a legitimate downward re-mark of one step (within the same 24 h window) is accepted
    let vault = v.vault();
    let base = vault.nav().unwrap() as i128 - vault.nav_adjust as i128;
    let step = (base as u128 * vault.max_mark_step_bps as u128 / 10_000) as i64;
    let back = vault.nav_adjust - step; // one step below the current mark, still within one step of the shifted anchor
    v.mark(&s1, back).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// RT-B-1 (min of request and process): NAV raised by a quorum-less path after the request is not paid to a
/// request made before it; the request pays min(worth at request, worth at processing).
#[test]
fn rtb1c_request_is_priced_at_the_lower_of_request_and_process_nav() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    let a = v.user(1_000_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    v.deposit(&a, 3_000 * PTS).unwrap();
    let sink = v.user(0);
    let id = v.propose(action::TRANSFER, 8_000 * PTS, sink.tokens, 0, 0);
    v.quorum(id);
    let s0 = v.signers[0].insecure_clone();
    v.execute_transfer(&s0, id, sink.tokens).unwrap();
    let a_shares = v.env.balance(&a.shares);
    let (r, ra) = v.request(&a, a_shares);
    r.unwrap();
    let req: WithdrawRequest = v.env.fetch(&ra);
    assert!(req.assets_cap >= 2_999 * PTS && req.assets_cap <= 3_000 * PTS, "cap {}", req.assets_cap);
    v.env.warp(3_601);
    let s1 = v.signers[1].insecure_clone();
    step_mark(&mut v, &s1, true).unwrap();
    v.env.warp(1);
    let before = v.env.balance(&a.tokens);
    v.process(5, &[(ra, &a)]).unwrap();
    assert!(v.env.balance(&a.tokens) - before <= req.assets_cap);
}

/// RT-B-7: a request must be at least 0.01% of the supply (or the owner's whole balance): no 1-share slot spam.
#[test]
fn rtb7_tiny_withdraw_requests_are_refused() {
    let mut v = setup(kind::HERALD);
    let b = v.user(1_000_000 * PTS);
    v.deposit(&b, 10_000 * PTS).unwrap();
    let (r, _) = v.request(&b, 1);
    assert_eq!(err_code(&r), Some(e(VaultError::RequestTooSmall)));
    let supply = u64::from_le_bytes(v.env.account(&v.share_mint).unwrap().data[36..44].try_into().unwrap());
    let min = supply / 10_000 + 1;
    let (r, _) = v.request(&b, min);
    r.unwrap();
}
