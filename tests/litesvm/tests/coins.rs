//! onair_coins LiteSVM tests against the real Meteora DBC program (built from source at a pinned
//! commit): DBC configs from scripts/chain/dbc-config.json, screening-gated pool registration by CPI,
//! buys and sells priced against onair_math's curve, holder levels, lock-to-vote with clock warps,
//! creator funds with milestones and refunds, and the holder fund (fees in, voted spends out).
//!
//! Build first: scripts/chain/docker.sh './scripts/chain/build.sh onair_coins'
//!              scripts/chain/docker.sh './scripts/chain/build-test-programs.sh dbc'
use onair_coins::{
    accounts as ca, action, fund_status, instruction as ci, level_for, meta_hash, seeds, vote_status, Coin,
    CoinsConfig, CoinsError, ConfigParams, Contribution, CreatorFund, Screening, Vote, VoteExecuted, VoteLock,
    DEFAULT_LADDER,
};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;

use onair_math::curve;

use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;


/// expect_err for helpers that return something other than the transaction metadata.
fn xerr<V>(r: Result<V, litesvm::types::FailedTransactionMetadata>, code: u32, what: &str) {
    match r {
        Ok(_) => panic!("{what}: expected error {code}, but it succeeded"),
        Err(e) => expect_err(Err(e), code, what),
    }
}
fn rel_err(got: u64, want: u64) -> f64 {
    (got as f64 - want as f64).abs() / want as f64
}
/// Tokens the curve gives for `quote_in` after DBC's 1% fee on the quote side.
fn curve_tokens(supply: u64, quote_in: u64, qps: u64) -> u64 {
    let net = quote_in - quote_in / 100;
    curve::quote_buy(supply, net, qps, curve::MAX_SUPPLY).unwrap().tokens_out
}

// ------------------------------------------------------------------------------------------- tests

#[test]
fn script_config_prices_match_the_curve_on_real_dbc() {
    let mut t = setup();
    let (k, reg_cu) = t.launch(0, "PixelMarrow", "MARROW");
    println!("register_coin (with DBC pool CPI): {reg_cu} CU");
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.mode, c.pool, c.quote_mint, c.dbc_config), (0, k.pool, t.pts, t.dbc_cfg[0]));
    assert_eq!(c.ladder, DEFAULT_LADDER);
    assert!(t.env.fetch::<Screening>(&pda(&[seeds::SCREENING, k.base.as_ref()], &COINS)).used);
    assert!(t.env.exists(&k.pool), "DBC pool exists");
    assert_eq!(t.env.account(&k.base).unwrap().owner, TOKEN_2022);

    // successive buys follow the curve: 0.5, 20, 400, 2,000 points
    let qps = curve::PLAY_QUOTE_PER_SOL;
    let mut supply = 0u64;
    let buyer = t.env.funded();
    for pts in [PTS / 2, 20 * PTS, 400 * PTS, 2_000 * PTS] {
        let want = curve_tokens(supply, pts, qps);
        let (_, got) = t.buy(&k, &buyer, pts);
        let err = rel_err(got, want);
        println!("buy {:>6} pts at {:>8.3}M: DBC {:>12} curve {:>12} err {:.4}%", pts / PTS, supply as f64 / 1e12, got, want, err * 100.0);
        // a constant-product segment cannot be exactly flat, so the first 1M tokens stay within 1%
        let tol = if supply + got <= 1_000_000 * TOK { 0.01 } else { 0.002 };
        assert!(err < tol, "DBC buy off the curve by {err}");
        supply += got;
    }
    // selling: a small sell reads the local spot price, which a 16-segment fit keeps within about
    // 1.6% of the curve (cumulative costs above stay within 0.04%); the fee comes off the output
    let sell_in = 1_000_000 * TOK;
    let want = curve::quote_sell(supply, sell_in, qps).unwrap();
    let got = t.sell(&k, &buyer, sell_in);
    let err = rel_err(got, want - want / 100);
    println!("sell 1M tokens: DBC {got} curve {want} (before fee) err {:.4}%", err * 100.0);
    assert!(err < 0.017);
    supply -= sell_in;
    // a buy-then-sell round trip never gives back more than it cost
    let rt = t.env.funded();
    let (_, toks) = t.buy(&k, &rt, 50 * PTS);
    supply += toks;
    let back = t.sell(&k, &rt, toks);
    supply -= toks;
    assert!(back < 50 * PTS, "round trip gives back {back}");

    // partner fees go to the holder fund through the fee-claimer PDA
    let m = t.claim_fees(&k).map_err(|e| e.meta.logs.join("\n")).unwrap();
    println!("claim_pool_fees: {} CU", m.compute_units_consumed);
    let got = t.env.balance(&k.holder_fund);
    assert!(got > 0, "holder fund received DBC partner fees");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_fund_in, got);
    let ev = events::<onair_coins::HolderFundDeposited>(&m.logs);
    assert_eq!((ev[0].amount, ev[0].source), (got, 1));

    // graduation: the pool completes at 8,500 points raised, near 47M sold
    let whale = t.env.funded();
    let (bought, spent) = t.buy_to_graduation(&k, &whale, 9_000 * PTS);
    supply += bought;
    println!("whale filled {bought} tokens for {spent} quote units; the rest stays with the buyer");
    assert!(spent < 9_000 * PTS);
    println!("supply at graduation {:.3}M (curve says {:.3}M)", supply as f64 / 1e12,
        curve::supply_at_raise(curve::PLAY_GRADUATION_RAISE, qps).unwrap() as f64 / 1e12);
    assert!(supply > 46_500_000 * TOK && supply < 48_000_000 * TOK);
    let q = t.quote_account(&k, &whale.pubkey(), PTS);
    let b = ata(&whale.pubkey(), &k.base, &TOKEN_2022);
    let ixx = t.swap_ix(&k, &whale.pubkey(), q, b, PTS);
    expect_fail(t.env.send(&[ixx], &[&whale]), "buy after the curve completed");
}

#[test]
fn real_mode_pool_uses_wrapped_sol_and_graduates_at_two_sol() {
    let mut t = setup();
    let (k, _) = t.launch(1, "Nova Kettle", "NOVA");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).quote_mint, NATIVE_MINT);
    let buyer = t.env.funded();
    let qps = curve::REAL_QUOTE_PER_SOL;
    let (_, got) = t.buy(&k, &buyer, SOL / 10);
    let want = curve_tokens(0, SOL / 10, qps);
    assert!(rel_err(got, want) < 0.002, "real buy {got} vs curve {want}");
    let (more, spent) = t.buy_to_graduation(&k, &buyer, 3 * SOL);
    assert!(spent < 2 * SOL + SOL / 50, "fills only up to the 2 SOL threshold plus fee: {spent}");
    let supply = got + more;
    println!("real supply at 2 SOL graduation: {:.3}M", supply as f64 / 1e12);
    assert!(supply > 10_900_000 * TOK && supply < 11_400_000 * TOK);
    let q = t.quote_account(&k, &buyer.pubkey(), SOL / 100);
    let b = ata(&buyer.pubkey(), &k.base, &TOKEN_2022);
    let ixx = t.swap_ix(&k, &buyer.pubkey(), q, b, SOL / 100);
    expect_fail(t.env.send(&[ixx], &[&buyer]), "real pool completed");
}

#[test]
fn screening_gates_registration() {
    let mut t = setup();
    let creator = t.creator.insecure_clone();
    let (name, sym, uri) = ("Channel Velvet", "VELVET", "https://onair.example/v.json");
    let mh = meta_hash(name, sym, uri);

    // only the screening key may attest
    let mint = Keypair::new();
    let stranger = t.env.funded();
    expect_err(t.attest_as(&stranger, &mint.pubkey(), &creator.pubkey(), true, mh, 600), e(CoinsError::Unauthorized), "stranger attests");
    expect_err(t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 2 * DAY), e(CoinsError::BadConfig), "ttl too long");

    // rejected
    let k = t.keys(&mint.pubkey(), 0);
    t.attest(&mint.pubkey(), &creator.pubkey(), false, mh, 600).unwrap();
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningRejected), "rejected coin");

    // approved, but name differs from what was screened
    t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600).unwrap();
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, "Channel Velvet 2", sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningMismatch), "renamed coin");

    // wrong mode's quote mint and DBC config
    let mut wrong = k;
    wrong.quote = NATIVE_MINT;
    wrong.pool = dbc_pool(&k.dbc_cfg, &k.base, &NATIVE_MINT);
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &wrong, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::BadMint), "real quote in play mode");
    let mut wrong = k;
    wrong.dbc_cfg = t.dbc_cfg[1];
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &wrong, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::BadDbcAccount), "real DBC config in play mode");

    // someone else with no onair_core creator profile cannot use the screening
    let other = t.env.funded();
    let r = t.env.send(&[cu(400_000), t.register_ix(&other.pubkey(), &t.keys(&mint.pubkey(), 0), 0, name, sym, uri)], &[&other, &mint]);
    expect_fail(r, "no creator profile");

    // expired
    t.env.warp(601);
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningExpired), "expired screening");

    // fresh attestation registers; it cannot be reused or re-attested
    let m = t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600).unwrap();
    assert_eq!(events::<onair_coins::ScreeningAttested>(&m.logs)[0].meta_hash, mh);
    let m = t.env.ok(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    let ev = events::<onair_coins::CoinRegistered>(&m.logs);
    assert_eq!((ev[0].coin, ev[0].pool, ev[0].creator), (k.coin, k.pool, creator.pubkey()));
    expect_err(t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600), e(CoinsError::ScreeningUsed), "re-attest after register");
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_fail(r, "register twice");
}

#[test]
fn holder_levels_follow_balances_and_locks() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let fan = t.env.funded();
    // a real buy of 0.005 points gets about 5,000 tokens: Fan
    let (acct, got) = t.buy(&k, &fan, PTS / 200);
    assert_eq!(level_for(got, &DEFAULT_LADDER), 1);
    let m = t.level(&k, &fan.pubkey(), 1, &[]).unwrap();
    assert_eq!(m.return_data.data, vec![1u8]);
    println!("assert_holder_level: {} CU", m.compute_units_consumed);
    expect_err(t.level(&k, &fan.pubkey(), 2, &[]), e(CoinsError::LevelTooLow), "fan is not a voter");

    // exact ladder boundaries
    for (amount, lvl) in [(999 * TOK, 0u8), (1_000 * TOK, 1), (9_999 * TOK, 1), (10_000 * TOK, 2), (50_000 * TOK, 3),
        (149_999 * TOK, 3), (150_000 * TOK, 4), (500_000 * TOK, 5), (9_000_000 * TOK, 5)] {
        t.set_base_balance(&acct, amount);
        let m = t.level(&k, &fan.pubkey(), 0, &[]).unwrap();
        assert_eq!(m.return_data.data, vec![lvl], "{amount}");
    }

    // tokens locked in a vote still count toward the level
    let voter = t.env.funded();
    let (vacct, _) = t.buy(&k, &voter, PTS / 20); // ~50k tokens
    t.set_base_balance(&vacct, 60_000 * TOK);
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 3_600, None).unwrap();
    t.cast(&k, &vote, &voter, 0, 55_000 * TOK).unwrap();
    let lock = lock_pda(&vote, &voter.pubkey());
    expect_err(t.level(&k, &voter.pubkey(), 3, &[]), e(CoinsError::LevelTooLow), "balance alone after locking");
    let m = t.level(&k, &voter.pubkey(), 3, &[lock]).unwrap();
    assert_eq!(m.return_data.data, vec![3u8]);
    expect_err(t.level(&k, &voter.pubkey(), 0, &[lock, lock]), e(CoinsError::BadLock), "same lock twice");
    expect_err(t.level(&k, &fan.pubkey(), 0, &[lock]), e(CoinsError::BadLock), "someone else's lock");
}

#[test]
fn votes_lock_tokens_until_the_end_and_settle() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let keeper = t.keeper.insecure_clone();
    let a = t.env.funded();
    let b = t.env.funded();
    let fan = t.env.funded();
    let (a_acct, a_got) = t.buy(&k, &a, PTS / 20); // ~50k
    let (b_acct, b_got) = t.buy(&k, &b, PTS / 50); // ~20k
    t.buy(&k, &fan, PTS / 200); // ~5k: Fan only

    // who may open what
    xerr(t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 30, None), e(CoinsError::BadDuration), "too short");
    xerr(t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 8 * DAY, None), e(CoinsError::BadDuration), "too long");
    xerr(t.create_vote(&k, &creator, 9, Pubkey::default(), 0, 0, 600, None), e(CoinsError::BadAction), "unknown action");
    xerr(t.create_vote(&k, &a, action::SIGNAL, Pubkey::default(), 0, 0, 600, Some(a_acct)), e(CoinsError::LevelTooLow), "Insider cannot propose");
    let producer = t.env.funded();
    let (p_acct, _) = t.buy(&k, &producer, PTS / 5);
    t.set_base_balance(&p_acct, 150_000 * TOK);
    let pv = t.create_vote(&k, &producer, action::SPAWN_MARKET, Pubkey::default(), 0, 0, 600, Some(p_acct)).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&pv).proposer, producer.pubkey());
    xerr(t.create_vote(&k, &producer, action::HOLDER_FUND_SPEND, p_acct, 5, 0, 600, Some(p_acct)), e(CoinsError::Unauthorized), "holder cannot propose spends");
    xerr(t.create_vote(&k, &producer, action::SIGNAL, Pubkey::default(), 0, 0, 600, None), e(CoinsError::Unauthorized), "holder without token account");
    t.create_vote(&k, &keeper, action::HOLDER_CALL, Pubkey::default(), 0, 0, 600, None).unwrap();

    let vote = t.create_vote(&k, &creator, action::SPAWN_MARKET, Pubkey::default(), 0, 0, 3_600, None).unwrap();
    let escrow = pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS);
    expect_err(t.cast(&k, &vote, &fan, 0, 1_000 * TOK), e(CoinsError::LevelTooLow), "fan votes");
    expect_err(t.cast(&k, &vote, &a, 2, TOK), e(CoinsError::BadOption), "option 2");
    expect_err(t.cast(&k, &vote, &a, 0, 0), e(CoinsError::ZeroAmount), "zero lock");
    let m = t.cast(&k, &vote, &a, 0, 30_000 * TOK).unwrap();
    println!("cast_vote (first, inits lock): {} CU", m.compute_units_consumed);
    // a voter can add to the same side but not switch; adding works even below the level now,
    // because what is already locked counts
    expect_err(t.cast(&k, &vote, &a, 1, TOK), e(CoinsError::LockMismatch), "switch sides");
    t.cast(&k, &vote, &a, 0, a_got - 30_000 * TOK).unwrap();
    assert_eq!(t.env.balance(&a_acct), 0);
    t.cast(&k, &vote, &b, 1, b_got).unwrap();
    assert_eq!(t.env.balance(&escrow), a_got + b_got);
    let v: Vote = t.env.fetch(&vote);
    assert_eq!((v.tally, v.voters), ([a_got, b_got], 2));
    let l: VoteLock = t.env.fetch(&lock_pda(&vote, &a.pubkey()));
    assert_eq!((l.amount, l.option, l.unlocks_at), (a_got, 0, v.ends_at));

    // locked until the end
    expect_err(t.unlock(&k, &vote, &a), e(CoinsError::StillLocked), "unlock early");
    expect_err(t.execute(&vote), e(CoinsError::VoteOpen), "execute early");
    t.env.warp(3_599);
    expect_err(t.unlock(&k, &vote, &a), e(CoinsError::StillLocked), "one second before the end");
    t.env.warp(1);
    expect_err(t.cast(&k, &vote, &b, 1, TOK), e(CoinsError::VoteClosed), "cast after end");
    let m = t.execute(&vote).unwrap();
    let ev = events::<VoteExecuted>(&m.logs);
    assert_eq!(ev.len(), 1);
    assert!(ev[0].passed);
    assert_eq!((ev[0].action, ev[0].tally), (action::SPAWN_MARKET, [a_got, b_got]));
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    expect_err(t.execute(&vote), e(CoinsError::VoteClosed), "execute twice");

    let m = t.unlock(&k, &vote, &a).unwrap();
    println!("unlock: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&a_acct), a_got);
    assert!(!t.env.exists(&lock_pda(&vote, &a.pubkey())), "lock closed");
    expect_fail(t.unlock(&k, &vote, &a), "unlock twice");
    t.unlock(&k, &vote, &b).unwrap();
    assert_eq!(t.env.balance(&b_acct), b_got);
    assert_eq!(t.env.balance(&escrow), 0);

    // below quorum fails even when option 0 leads
    let small = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 60, None).unwrap();
    t.set_base_balance(&b_acct, 15_000 * TOK);
    t.cast(&k, &small, &b, 0, 15_000 * TOK).unwrap();
    t.env.warp(60);
    let m = t.execute(&small).unwrap();
    assert!(!events::<VoteExecuted>(&m.logs)[0].passed, "15k < 20k quorum");
    assert_eq!(t.env.fetch::<Vote>(&small).status, vote_status::FAILED);
}

/// Casts `yes` / `no` token weights on an open vote, waits for its end and executes it.
fn settle_vote(t: &mut T, k: &CoinK, vote: &Pubkey, yes: u64, no: u64) {
    for (opt, w) in [(0u8, yes), (1u8, no)] {
        if w > 0 {
            let v = t.env.funded();
            let (acct, _) = t.buy(k, &v, PTS / 100);
            t.set_base_balance(&acct, w);
            t.cast(k, vote, &v, opt, w).unwrap();
        }
    }
    t.env.warp(600);
    t.execute(vote).unwrap();
}

/// Opens, votes and executes a fund-type vote with `yes` / `no` token weights.
fn decide(t: &mut T, k: &CoinK, act: u8, target: Pubkey, amount: u64, param: u64, yes: u64, no: u64) -> Pubkey {
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(k, &creator, act, target, amount, param, 600, None).unwrap();
    settle_vote(t, k, &vote, yes, no);
    vote
}

#[test]
fn creator_fund_milestones_then_failed_vote_refunds_the_rest() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + 7 * DAY;
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![5_000, 4_000]), e(CoinsError::BadMilestones), "sum 9000");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![]), e(CoinsError::BadMilestones), "none");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![2_500; 5]), e(CoinsError::BadMilestones), "five");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, t.env.now(), vec![10_000]), e(CoinsError::BadDeadline), "past deadline");
    let stranger = t.env.funded();
    xerr(t.create_fund(&k, &stranger, 1_000 * PTS, deadline, vec![10_000]), e(CoinsError::Unauthorized), "not the creator");
    let fund = t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![4_000, 3_500, 2_500]).unwrap();

    let a = t.env.funded();
    let b = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 900 * PTS);
    let b_src = t.quote_account(&k, &b.pubkey(), 300 * PTS);
    expect_err(t.contribute(&k, &fund, &a, a_src, 0), e(CoinsError::ZeroAmount), "zero");
    let m = t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    println!("contribute (first): {} CU", m.compute_units_consumed);
    t.contribute(&k, &fund, &a, a_src, 400 * PTS).unwrap();
    t.contribute(&k, &fund, &b, b_src, 300 * PTS).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.raised, f.backers), (1_200 * PTS, 2));
    assert_eq!(t.env.fetch::<Contribution>(&contrib_pda(&fund, &a.pubkey())).amount, 900 * PTS);
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "refund while raising");

    let creator_token = t.quote_account(&k, &creator.pubkey(), 0);
    // P3-03: a milestone vote can only be opened once the fund closed (it used to be openable and then useless)
    xerr(
        t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 0, 600, None),
        e(CoinsError::FundNotFunded),
        "milestone vote before the deadline",
    );
    t.env.set_time(deadline);
    let extra = t.quote_account(&k, &b.pubkey(), PTS);
    expect_err(t.contribute(&k, &fund, &b, extra, PTS), e(CoinsError::FundClosed), "contribute after the deadline");

    let v0 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 0, 30_000_000 * TOK, 0);
    // P3-01: the holder vote alone is not enough, the backers must approve (a: 900 of 1200)
    expect_err(t.release(&k, &fund, &v0, creator_token), e(CoinsError::BackerApproval), "backers have not approved");
    t.vote_milestone(&fund, &a, true).unwrap();
    // milestone 0 (40%) passes
    let m = t.release(&k, &fund, &v0, creator_token).unwrap();
    println!("release_milestone: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&creator_token), 480 * PTS);
    expect_err(t.release(&k, &fund, &v0, creator_token), e(CoinsError::VoteConsumed), "same vote twice");
    let stranger_token = t.quote_account(&k, &stranger.pubkey(), 0);
    // one pending vote per fund: a vote for milestone 1 stays open until it is settled
    let v1 = t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 1, 600, None).unwrap();
    xerr(t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 1, 600, None), e(CoinsError::PendingVote), "second pending vote");
    expect_err(t.release(&k, &fund, &v1, creator_token), e(CoinsError::VoteNotExecuted), "open vote");
    settle_vote(&mut t, &k, &v1, 30_000_000 * TOK, 0);
    // backers: a's vote was for milestone 0, so milestone 1 has none yet
    expect_err(t.release(&k, &fund, &v1, creator_token), e(CoinsError::BackerApproval), "a milestone's backer votes do not carry over");
    t.vote_milestone(&fund, &b, true).unwrap();
    t.vote_milestone(&fund, &a, true).unwrap();
    expect_fail(t.release(&k, &fund, &v1, stranger_token), "payout to someone else");
    let signal = decide(&mut t, &k, action::SIGNAL, fund, 0, 1, 30_000_000 * TOK, 0);
    expect_err(t.release(&k, &fund, &signal, creator_token), e(CoinsError::WrongVote), "signal vote");
    t.release(&k, &fund, &v1, creator_token).unwrap();
    assert_eq!(t.env.balance(&creator_token), 480 * PTS + 420 * PTS);
    xerr(t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 0, 600, None), e(CoinsError::MilestoneOrder), "an already released milestone");

    // milestone 2 is voted down: the failure grace starts (audit r2), then the fund fails and the last 300 points
    // go back pro rata
    let v2 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 2, 10_000_000 * TOK, 25_000_000 * TOK);
    t.release(&k, &fund, &v2, creator_token).unwrap();
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).fail_count, 1);
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::RAISING);
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "refund inside the grace");
    t.env.warp(onair_coins::FAIL_GRACE_SECS);
    let a_before = t.env.balance(&a_src);
    let m = t.refund(&k, &fund, &a, a_src).unwrap();
    let ev = events::<onair_coins::FundFailed>(&m.logs);
    assert_eq!((ev[0].reason, ev[0].refund_base), (1, 300 * PTS));
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.status, f.released), (fund_status::FAILED, 900 * PTS));
    println!("refund: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&a_src) - a_before, 225 * PTS); // 900/1200 of 300
    t.refund(&k, &fund, &b, b_src).unwrap();
    assert_eq!(t.env.balance(&b_src), 75 * PTS);
    assert_eq!(t.env.balance(&pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS)), 0);
    expect_fail(t.refund(&k, &fund, &a, a_src), "refund twice");
    assert!(!t.env.exists(&contrib_pda(&fund, &a.pubkey())));
}

#[test]
fn fund_missing_its_goal_refunds_everything() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![10_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 600 * PTS);
    t.contribute(&k, &fund, &a, a_src, 600 * PTS).unwrap();
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "before deadline");
    t.env.set_time(deadline);
    xerr(
        t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 0, 600, None),
        e(CoinsError::FundNotFunded),
        "goal missed: no milestone vote can open",
    );
    let m = t.refund(&k, &fund, &a, a_src).unwrap();
    assert_eq!(events::<onair_coins::FundFailed>(&m.logs)[0].reason, 0);
    assert_eq!(t.env.balance(&a_src), 600 * PTS);
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::FAILED);
}

#[test]
fn holder_fund_takes_fees_and_spends_only_on_a_passed_vote() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let payer = t.env.funded();
    let src = t.quote_account(&k, &payer.pubkey(), 500 * PTS);
    expect_err(t.deposit_fees(&k, &payer, src, 0), e(CoinsError::ZeroAmount), "zero");
    let m = t.deposit_fees(&k, &payer, src, 500 * PTS).unwrap();
    assert_eq!(events::<onair_coins::HolderFundDeposited>(&m.logs)[0].total_in, 500 * PTS);
    assert_eq!(t.env.balance(&k.holder_fund), 500 * PTS);

    let dest = t.quote_account(&k, &payer.pubkey(), 0);
    let other = t.quote_account(&k, &payer.pubkey(), 0);
    let creator = t.creator.insecure_clone();
    xerr(t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 0, 0, 600, None), e(CoinsError::BadAction), "zero spend");
    let open = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 600, None).unwrap();
    expect_err(t.spend(&k, &open, dest), e(CoinsError::VoteNotExecuted), "open vote");
    let failed = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 12_000_000 * TOK, 25_000_000 * TOK);
    expect_err(t.spend(&k, &failed, dest), e(CoinsError::WrongVote), "failed vote");
    let passed = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 30_000_000 * TOK, 0);
    expect_err(t.spend(&k, &passed, other), e(CoinsError::WrongVote), "other destination");
    // P3-01: a payee no vote has paid before waits 48 h after the vote passed
    expect_err(t.spend(&k, &passed, dest), e(CoinsError::PayeeTimelock), "new payee timelock");
    t.env.warp(onair_coins::PAYEE_TIMELOCK_SECS);
    let m = t.spend(&k, &passed, dest).unwrap();
    println!("fund_spend: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&dest), 100 * PTS);
    assert_eq!(t.env.balance(&k.holder_fund), 400 * PTS);
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.holder_fund_in, c.holder_fund_out), (500 * PTS, 100 * PTS));
    expect_err(t.spend(&k, &passed, dest), e(CoinsError::VoteConsumed), "spend twice");

    // RT-B-4: the fund pays at most 25% of its lifetime inflow (125 of 500) per 7 days
    let second = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 30_000_000 * TOK, 0);
    t.env.warp(onair_coins::KNOWN_PAYEE_DELAY_SECS);
    expect_err(t.spend(&k, &second, dest), e(CoinsError::SpendCap), "over the period cap");
    t.env.warp(7 * DAY);
    t.spend(&k, &second, dest).unwrap();
    assert_eq!(t.env.balance(&dest), 200 * PTS);

    // a vote from another coin cannot spend this fund
    let (k2, _) = t.launch(0, "Nova Kettle", "NOVA");
    {
        let donor = t.env.funded();
        let src = t.quote_account(&k2, &donor.pubkey(), 1_000 * PTS);
        t.deposit_fees(&k2, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    }
    let foreign = decide(&mut t, &k2, action::HOLDER_FUND_SPEND, dest, PTS, 0, 30_000_000 * TOK, 0);
    expect_err(t.spend(&k, &foreign, dest), e(CoinsError::WrongVote), "foreign vote");
}

#[test]
fn config_is_admin_only_and_validated() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let mut p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    let set = |p: ConfigParams, who: &Keypair, new_admin: Option<Pubkey>| {
        set_config_ix(&who.pubkey(), p, new_admin)
    };
    let stranger = t.env.funded();
    expect_err(t.env.send(&[set(p, &stranger, None)], &[&stranger]), e(CoinsError::Unauthorized), "stranger");
    let mut bad = p;
    bad.ladder = [1, 2, 2, 3, 4];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadConfig), "flat ladder");
    let mut bad = p;
    bad.quote_mint = [NATIVE_MINT, NATIVE_MINT];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadMint), "play on wrapped SOL");
    let mut bad = p;
    bad.quote_mint = [t.pts, t.pts];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadMint), "real on points");
    p.min_vote_quorum = 1;
    t.env.ok(&[set(p, &admin, Some(stranger.pubkey()))], &[&admin]);
    let c: CoinsConfig = t.env.fetch(&config_pda());
    assert_eq!((c.admin, c.min_vote_quorum), (stranger.pubkey(), 1));
    expect_err(t.env.send(&[set(p, &admin, None)], &[&admin]), e(CoinsError::Unauthorized), "old admin");
    let r = t.env.send(
        &[init_config_ix(&admin.pubkey(), p, p.dbc_config)],
        &[&admin],
    );
    expect_fail(r, "init twice");
}
