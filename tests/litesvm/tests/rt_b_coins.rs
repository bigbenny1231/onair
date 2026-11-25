//! RED TEAM B: onair_coins attacks.
use onair_coins::{action, vote_status, CoinsError, Vote};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_signer::Signer;

fn supply_of(t: &T, base: &solana_pubkey::Pubkey) -> u64 {
    let a = t.env.account(base).unwrap();
    u64::from_le_bytes(a.data[36..44].try_into().unwrap())
}

/// RT-B-5: the proposer-exclusion of PCV-8 is a no-op (the creator votes from a second wallet) and the vote can
/// be won in its last second, after the honest holders have shown their hand. The creator proposes spending the
/// WHOLE holder fund to their own account; a sock puppet with a bit over 1% of supply passes it.
#[test]
fn rtb5_creator_sock_puppet_drains_holder_fund_in_last_second() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    // holder fund: 1,000 PTS of fees
    let donor = t.env.funded();
    let src = t.quote_account(&k, &donor.pubkey(), 1_000 * PTS);
    t.deposit_fees(&k, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let fund_before = t.env.balance(&k.holder_fund);
    let dest = t.quote_account(&k, &creator.pubkey(), 0);
    // half of the mint is circulating (the rest is the unsold curve in the DBC pool); the vote floors count that half
    let supply = supply_of(&t, &k.base) / 2;
    t.set_circulating(&k, supply);
    // the most a spend vote may ask for is the weekly cap (25% of the fund's lifetime inflow); more is refused up front
    let cap = t.env.fetch::<onair_coins::Coin>(&k.coin).holder_fund_in / 4;
    xerr_spend_over_cap(&mut t, &k, &creator, dest, fund_before);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, cap, 0, 600, None).unwrap();
    let floor = t.env.fetch::<Vote>(&vote).quorum_floor;
    println!("supply {supply}, floor {floor} (1%), holder fund {fund_before}");
    // honest holder with 5% of supply votes NO at once
    let honest = t.env.funded();
    let (acct, _) = t.buy(&k, &honest, PTS / 100);
    t.set_base_balance(&acct, supply / 20);
    t.cast(&k, &vote, &honest, 1, supply / 20).unwrap();
    // the creator's own wallet is excluded from the tally ...
    let (cacct, _) = t.buy(&k, &creator, PTS / 100);
    t.set_base_balance(&cacct, supply / 10);
    t.cast(&k, &vote, &creator, 0, supply / 10).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).tally[0], 0, "proposer tokens excluded");
    // ... so the creator hands the same tokens to a second wallet, which votes in the last second
    t.env.warp(599);
    let sock = t.env.funded();
    let (sacct, _) = t.buy(&k, &sock, PTS / 100);
    t.set_base_balance(&sacct, supply / 20 + supply / 100); // 6% > the honest 5%
    t.cast(&k, &vote, &sock, 0, supply / 20 + supply / 100).unwrap();
    // zero-residual P3-08: the sock puppet's 6% does not flip the outcome (it is still under the floor and the 2x
    // majority), so nothing is extended and the vote simply ends and fails
    t.env.warp(1);
    t.execute(&vote).unwrap();
    let v = t.env.fetch::<Vote>(&vote);
    println!("tally {:?} status {}", v.tally, v.status);
    // ... 6% of the circulating supply neither reaches the 10% floor nor a 2x majority over the honest 5%
    assert_eq!(v.status, vote_status::FAILED);
    assert!(t.spend(&k, &vote, dest).is_err());
    let got = t.env.balance(&dest);
    println!("creator received {got} of {fund_before}");
    assert_eq!(got, 0, "creator drained the holder fund: {got}");
}

/// RT-B-4: even a passing vote cannot drain the fund to the creator in one go: a creator-bound spend needs 25% of the
/// supply in yes votes and a 3x majority, and the fund pays at most 25% of its inflow per week.
#[test]
fn rtb5b_creator_payee_needs_a_big_yes_and_the_period_cap_holds() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let donor = t.env.funded();
    let src = t.quote_account(&k, &donor.pubkey(), 1_000 * PTS);
    t.deposit_fees(&k, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let dest = t.quote_account(&k, &creator.pubkey(), 0);
    let supply = supply_of(&t, &k.base) / 2;
    t.set_circulating(&k, supply);
    // 15% yes, nothing against: passes the 10% floor but not the 25% creator-payee bar
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 600, None).unwrap();
    let y = t.env.funded();
    let (acct, _) = t.buy(&k, &y, PTS / 100);
    t.set_base_balance(&acct, supply / 100 * 15);
    t.cast(&k, &vote, &y, 0, supply / 100 * 15).unwrap();
    t.env.warp(600);
    t.execute(&vote).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    t.env.warp(onair_coins::PAYEE_TIMELOCK_SECS);
    expect_err(t.spend(&k, &vote, dest), e(CoinsError::PayeeBar), "creator payee needs 25% of the circulating supply");
    // a spend above the weekly cap (25% of the inflow = 250) is refused when the vote is created (it could never pay)
    xerr_spend_over_cap(&mut t, &k, &creator, dest, 300 * PTS);
    // 30% yes passes the bar; 200 fits the cap, but the period total (200 + 100 > 250) does not
    let big = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 200 * PTS, 0, 600, None).unwrap();
    let y2 = t.env.funded();
    let (acct2, _) = t.buy(&k, &y2, PTS / 100);
    t.set_base_balance(&acct2, supply / 100 * 30);
    t.cast(&k, &big, &y2, 0, supply / 100 * 30).unwrap();
    t.env.warp(600);
    t.execute(&big).unwrap();
    expect_err(t.spend(&k, &big, dest), e(CoinsError::PayeeTimelock), "even a passing creator spend waits 48 h");
    t.env.warp(onair_coins::PAYEE_TIMELOCK_SECS);
    t.spend(&k, &big, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let small = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 600, None).unwrap();
    let y3 = t.env.funded();
    let (acct3, _) = t.buy(&k, &y3, PTS / 100);
    t.set_base_balance(&acct3, supply / 100 * 30);
    t.cast(&k, &small, &y3, 0, supply / 100 * 30).unwrap();
    t.env.warp(600);
    t.execute(&small).unwrap();
    t.env.warp(onair_coins::PAYEE_TIMELOCK_SECS);
    expect_err(t.spend(&k, &small, dest), e(CoinsError::SpendCap), "period cap: 200 already left this week");
    assert_eq!(t.env.balance(&dest), 200 * PTS);
}

fn xerr_spend_over_cap(t: &mut T, k: &CoinK, creator: &solana_keypair::Keypair, dest: solana_pubkey::Pubkey, amount: u64) {
    let r = t.create_vote(k, creator, action::HOLDER_FUND_SPEND, dest, amount, 0, 600, None);
    assert!(r.is_err(), "R2: a spend vote above the weekly cap is refused at creation");
}
