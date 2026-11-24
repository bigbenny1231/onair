//! Audit verification tests for onair_coins (PCV-5, PCV-9). Assert correct behaviour; currently FAIL.
use onair_coins::{accounts as ca, action, fund_status, instruction as ci, CoinsConfig, CreatorFund};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

fn decide(t: &mut T, k: &CoinK, act: u8, target: Pubkey, amount: u64, param: u64, yes: u64) -> Pubkey {
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(k, &creator, act, target, amount, param, 600, None).unwrap();
    let v = t.env.funded();
    let (acct, _) = t.buy(k, &v, PTS / 100);
    t.set_base_balance(&acct, yes);
    t.cast(k, &vote, &v, 0, yes).unwrap();
    t.env.warp(600);
    t.execute(&vote).unwrap();
    vote
}

/// PCV-5c: all milestone votes are created and passed BEFORE the deadline; the creator drains the
/// whole fund the second the deadline passes. Correct behaviour: votes must start at/after the deadline.
#[test]
fn pcv5_milestone_votes_before_deadline_must_not_settle() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + 7 * DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![2_500; 4]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 500 * PTS);
    t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    // zero-residual P3-03: a milestone vote cannot even be opened before the fund closed, so nothing can be
    // pre-passed and drained the second the deadline passes
    for i in 0..4u64 {
        let r = t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, i, 600, None);
        assert!(r.is_err(), "milestone {i} vote opened before the deadline");
    }
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    assert_eq!(t.env.balance(&ct), 0);
    let v = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 0, 30_000_000 * TOK);
    // even a passing vote releases one milestone at a time, and only with the backers' approval
    assert!(t.release(&k, &fund, &v, ct).is_err(), "backers have not approved");
    t.vote_milestone(&fund, &a, true).unwrap();
    t.release(&k, &fund, &v, ct).unwrap();
    assert!(t.env.balance(&ct) < 500 * PTS, "creator drained the whole fund");
}

/// PCV-5a: funded fund + creator never opens a vote: backers must eventually be able to refund.
#[test]
fn pcv5_funded_fund_with_no_vote_must_eventually_refund() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![10_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 500 * PTS);
    t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    t.env.set_time(deadline + 365 * DAY);
    let r = t.refund(&k, &fund, &a, a_src);
    println!("refund after 365 days with no vote: ok = {}; fund status = {}", r.is_ok(), t.env.fetch::<CreatorFund>(&fund).status);
    assert!(r.is_ok(), "backers' money is locked forever (status {})", fund_status::RAISING);
}

/// PCV-5b: unbounded deadline accepted at creation.
#[test]
fn pcv5_far_future_deadline_rejected() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let r = t.create_fund(&k, &creator, 100 * PTS, t.env.now() + 100 * 365 * DAY, vec![10_000]);
    assert!(r.is_err(), "a 100-year deadline must be rejected");
}

/// PCV-9: set_config must reject the zero admin.
#[test]
fn pcv9_set_config_rejects_zero_admin() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    let i = set_config_ix(&admin.pubkey(), p, Some(Pubkey::default()));
    let r = t.env.send(&[i], &[&admin]);
    let c: CoinsConfig = t.env.fetch(&config_pda());
    println!("set_config(admin = default) ok: {}, config.admin = {}", r.is_ok(), c.admin);
    assert!(r.is_err(), "zero admin must be rejected");
}

/// PCV-9b: set_config must reject a DBC config that is not owned by the DBC program.
#[test]
fn pcv9_set_config_rejects_bogus_dbc_config() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let mut p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    p.dbc_config = [Pubkey::new_unique(), Pubkey::new_unique()];
    let i = set_config_ix(&admin.pubkey(), p, None);
    assert!(t.env.send(&[i], &[&admin]).is_err(), "nonexistent DBC config keys must be rejected");
}

// ----------------------------------------------------------------------------- fix tests

use anchor_lang::pubkey;
use onair_coins::{CoinsError, Vote, vote_status};
use solana_instruction::AccountMeta;

fn e(c: CoinsError) -> u32 {
    c.into()
}
const POOL_AUTH: Pubkey = pubkey!("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const TOKEN_2022_PROG: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

/// PROGRAMS-CROSS-1: only the program's upgrade authority can init the config.
#[test]
fn init_config_is_gated_on_the_upgrade_authority() {
    let mut env = Env::new(&[("onair_coins", COINS), ("dynamic_bonding_curve", DBC_ID), ("onair_core", ONAIR_CORE_ID)]);
    let deployer = env.funded();
    let attacker = env.funded();
    let creator = env.funded();
    let pts = core_init_and_register(&mut env, &deployer, &creator);
    let (mut env, screener, keeper, dbc_cfg) = prepare_coins(env, pts);
    set_program_upgrade_authority(&mut env.svm, &COINS, &deployer.pubkey());
    let p = params(screener.pubkey(), keeper.pubkey(), dbc_cfg, pts);
    let r = env.send(&[init_config_ix(&attacker.pubkey(), p, dbc_cfg)], &[&attacker]);
    assert_eq!(err_code(&r), Some(e(CoinsError::NotUpgradeAuthority)), "attacker init");
    env.ok(&[init_config_ix(&deployer.pubkey(), p, dbc_cfg)], &[&deployer]);
    assert_eq!(env.fetch::<CoinsConfig>(&config_pda()).admin, deployer.pubkey());
}

/// PCV-9: init and set_config check the DBC configs (owner, quote mint, fee claimer = this program's PDA).
#[test]
fn config_must_name_real_dbc_configs_with_our_fee_claimer() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    // zero admin is refused with the right code
    let r = t.env.send(&[set_config_ix(&admin.pubkey(), p, Some(Pubkey::default()))], &[&admin]);
    assert_eq!(err_code(&r), Some(e(CoinsError::Unauthorized)));
    // missing remaining accounts
    let i = ix(COINS, ca::SetConfig { config: config_pda(), admin: admin.pubkey() }, ci::SetConfig { params: p, new_admin: None });
    assert_eq!(err_code(&t.env.send(&[i], &[&admin])), Some(e(CoinsError::BadDbcAccount)));
    // configs swapped (Play config in the Real slot): quote mint no longer matches
    let mut q = p;
    q.dbc_config = [t.dbc_cfg[1], t.dbc_cfg[0]];
    assert_eq!(err_code(&t.env.send(&[set_config_ix(&admin.pubkey(), q, None)], &[&admin])), Some(e(CoinsError::BadDbcAccount)));
    // a wallet is not a DBC config
    let mut q = p;
    q.dbc_config = [t.admin.pubkey(), t.dbc_cfg[1]];
    assert_eq!(err_code(&t.env.send(&[set_config_ix(&admin.pubkey(), q, None)], &[&admin])), Some(e(CoinsError::BadDbcAccount)));
    t.env.ok(&[set_config_ix(&admin.pubkey(), p, None)], &[&admin]);
}

/// PCV-5: a funded fund nobody releases for 30 days after the deadline stops being a trap, and a fund
/// that did release once is on the same clock from that release.
#[test]
fn stalled_funded_fund_refunds_what_is_left_after_a_release() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![5_000, 5_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 400 * PTS);
    t.contribute(&k, &fund, &a, a_src, 400 * PTS).unwrap();
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let v0 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 0, 30_000_000 * TOK);
    t.vote_milestone(&fund, &a, true).unwrap();
    t.release(&k, &fund, &v0, ct).unwrap();
    assert_eq!(t.env.balance(&ct), 200 * PTS);
    let r = t.refund(&k, &fund, &a, a_src);
    assert_eq!(err_code(&r), Some(e(CoinsError::NotRefundable)), "inside the stall window");
    let released_at = t.env.now();
    t.env.set_time(released_at + 30 * DAY);
    let before = t.env.balance(&a_src);
    t.refund(&k, &fund, &a, a_src).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&a_src) - before, 200 * PTS, "the unreleased half goes back");
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::FAILED);
}

/// PCV-8 / P3-04: money votes carry a quorum floor of 10% of the CIRCULATING base supply (the supply minus the
/// unsold curve tokens the DBC pool vault holds), and the proposer's own tokens do not count toward their own vote.
#[test]
fn money_votes_need_a_supply_share_and_exclude_the_proposer() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let dest = t.quote_account(&k, &creator.pubkey(), 0);
    {
        let donor = t.env.funded();
        let src = t.quote_account(&k, &donor.pubkey(), 1_000 * PTS);
        t.deposit_fees(&k, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    }
    let supply = {
        let a = t.env.account(&k.base).unwrap();
        u64::from_le_bytes(a.data[36..44].try_into().unwrap())
    };
    // a quarter of the mint is out of the pool: that is the circulating supply the floors use
    t.set_circulating(&k, supply / 4);
    let supply = supply / 4;
    let signal = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 600, None).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&signal).quorum_floor, 0);
    let spend = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 5, 0, 600, None).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&spend).quorum_floor, supply / 10);
    // the creator holds tokens and votes yes with them: locked, but not counted
    let (acct, _) = t.buy(&k, &creator, PTS / 100);
    t.set_base_balance(&acct, 50_000_000 * TOK);
    t.cast(&k, &spend, &creator, 0, 40_000_000 * TOK).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&spend).tally, [0, 0], "proposer tokens stay out of the tally");
    // an outside holder under the floor (but over the config quorum) cannot pass it
    let v = t.env.funded();
    let (acct, _) = t.buy(&k, &v, PTS / 100);
    t.set_base_balance(&acct, supply / 20);
    t.cast(&k, &spend, &v, 0, supply / 20).unwrap();
    t.env.warp(600);
    t.execute(&spend).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&spend).status, vote_status::FAILED, "5% of supply is under the 10% floor");
}

/// PCV-9 / CROSS-7: base-side fees in holder_base leave only through a passed HolderBaseSpend vote.
#[test]
fn holder_base_spends_only_on_a_passed_vote() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    t.claim_fees(&k).map_err(|e| e.meta.logs.join("\n")).unwrap(); // creates holder_base
    let hb = pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS);
    {
        let donor = t.env.funded();
        let src = t.quote_account(&k, &donor.pubkey(), 1_000 * PTS);
        t.deposit_fees(&k, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    }
    t.set_base_balance(&hb, 1_000 * TOK);
    let owner = t.env.funded();
    let dest = t.base_ata(&k, &owner.pubkey());
    let creator = t.creator.insecure_clone();
    // holder_base took 4,000 base tokens in (the weekly spend cap is 25% of the inflow)
    t.set_coin(&k, |c| c.holder_base_in = 4_000 * TOK);
    let spend = |t: &mut T, vote: &Pubkey, destination: Pubkey| t.base_spend(&k, vote, destination);
    let open = t.create_vote(&k, &creator, action::HOLDER_BASE_SPEND, dest, 400 * TOK, 0, 600, None).unwrap();
    assert_eq!(err_code(&spend(&mut t, &open, dest)), Some(e(CoinsError::VoteNotExecuted)));
    let passed = decide(&mut t, &k, action::HOLDER_BASE_SPEND, dest, 400 * TOK, 0, 30_000_000 * TOK);
    // a new payee waits out the timelock (P3-01)
    assert_eq!(err_code(&spend(&mut t, &passed, dest)), Some(e(CoinsError::PayeeTimelock)));
    t.env.warp(onair_coins::PAYEE_TIMELOCK_SECS);
    let before = t.env.balance(&dest);
    spend(&mut t, &passed, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest) - before, 400 * TOK);
    assert_eq!(err_code(&spend(&mut t, &passed, dest)), Some(e(CoinsError::VoteConsumed)));
    // a fund-spend vote cannot move base tokens
    let fs = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 1, 0, 30_000_000 * TOK);
    assert_eq!(err_code(&spend(&mut t, &fs, dest)), Some(e(CoinsError::WrongVote)));
}

/// PCV-6: partner-side DBC claims are wired through the fee-claimer PDA into the holder fund. Before the
/// pool migrates DBC itself refuses (no surplus), which proves the CPI reached DBC with our signer.
#[test]
fn partner_claims_reach_dbc_and_reject_foreign_accounts() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let build = |k: &CoinK, holder_fund: Pubkey, name: &str| {
        let accts = ca::ClaimPartnerFunds {
            config: config_pda(),
            coin: k.coin,
            fee_claimer: fee_claimer(),
            pool_authority: POOL_AUTH,
            dbc_config: k.dbc_cfg,
            pool: k.pool,
            holder_fund,
            quote_vault: dbc_vault(&k.quote, &k.pool),
            quote_mint: k.quote,
            quote_token_program: TOKEN,
            dbc_event_authority: dbc_event_authority(),
            dbc_program: DBC_ID,
        };
        if name == "surplus" {
            ix(COINS, accts, ci::ClaimPartnerSurplus {})
        } else {
            ix(COINS, accts, ci::ClaimMigrationFee {})
        }
    };
    for name in ["surplus", "fee"] {
        let r = t.env.send(&[build(&k, k.holder_fund, name)], &[]);
        let logs = r.as_ref().err().map(|e| e.meta.logs.join("\n")).unwrap_or_default();
        assert!(r.is_err(), "pool has not migrated");
        assert!(logs.contains(&format!("Program {DBC_ID} invoke")), "{name}: CPI must reach DBC. logs:\n{logs}");
        // the destination is pinned to the coin's holder fund
        let other = t.quote_account(&k, &t.admin.pubkey(), 0);
        let r = t.env.send(&[build(&k, other, name)], &[]);
        assert_eq!(err_code(&r), Some(e(CoinsError::BadTokenAccount)));
    }
}

fn decide_vs(t: &mut T, k: &CoinK, target: Pubkey, param: u64, yes: u64, no: u64) -> Pubkey {
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(k, &creator, action::RELEASE_MILESTONE, target, 0, param, 600, None).unwrap();
    for (opt, w) in [(0u8, yes), (1u8, no)] {
        if w > 0 {
            let v = t.env.funded();
            let (acct, _) = t.buy(k, &v, PTS / 100);
            t.set_base_balance(&acct, w);
            t.cast(k, &vote, &v, opt, w).unwrap();
        }
    }
    t.env.warp(600);
    t.execute(&vote).unwrap();
    vote
}

/// r2 PCV-5(d) (reworked by zero-residual P3-03): a failed milestone vote starts the grace clock instead of failing the
/// fund on the spot, and the creator may re-vote inside it; there is no longer a second vote beside the first one.
/// A failed vote nobody answers fails the fund after the grace.
#[test]
fn r2_failed_vote_does_not_preempt_a_passing_revote() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![5_000, 5_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 400 * PTS);
    t.contribute(&k, &fund, &a, a_src, 400 * PTS).unwrap();
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let bad = decide_vs(&mut t, &k, fund, 0, 10_000_000 * TOK, 25_000_000 * TOK);
    // a third party settles the failed vote: the fund does not fail yet, the creator may re-vote
    t.release(&k, &fund, &bad, ct).unwrap();
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::RAISING, "the fund must not fail yet");
    assert!(t.refund(&k, &fund, &a, a_src).is_err(), "no refund inside the grace");
    let good = decide_vs(&mut t, &k, fund, 0, 30_000_000 * TOK, 0);
    t.vote_milestone(&fund, &a, true).unwrap();
    t.release(&k, &fund, &good, ct).unwrap();
    assert_eq!(t.env.balance(&ct), 200 * PTS);
    let f = t.env.fetch::<CreatorFund>(&fund);
    assert_eq!((f.status, f.next_milestone, f.fail_marked_at, f.fail_count), (fund_status::RAISING, 1, 0, 0));
    // milestone 1 is voted down and nobody presents a passing vote: after the grace the backer refunds the rest
    let bad1 = decide_vs(&mut t, &k, fund, 1, 10_000_000 * TOK, 25_000_000 * TOK);
    t.release(&k, &fund, &bad1, ct).unwrap();
    assert!(t.refund(&k, &fund, &a, a_src).is_err());
    t.env.warp(onair_coins::FAIL_GRACE_SECS);
    let before = t.env.balance(&a_src);
    t.refund(&k, &fund, &a, a_src).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&a_src) - before, 200 * PTS);
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::FAILED);
}
