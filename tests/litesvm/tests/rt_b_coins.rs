//! RED TEAM B: onair_coins attacks.
use onair_coins::{action, vote_status, Vote};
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
    let supply = supply_of(&t, &k.base);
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
    // RT-B-4 (fixed): the last-second yes vote pushes the end out, so the vote is still open at the original end
    // and the honest side can answer ...
    t.env.warp(1);
    assert!(t.execute(&vote).is_err(), "anti-snipe: the vote is extended by a last-minute vote");
    assert!(t.env.fetch::<Vote>(&vote).ends_at > t.env.now());
    t.env.warp(onair_coins::ANTI_SNIPE_SECS);
    t.execute(&vote).unwrap();
    let v = t.env.fetch::<Vote>(&vote);
    println!("tally {:?} status {}", v.tally, v.status);
    // ... and 6% of supply neither reaches the 10% floor nor a 2x majority over the honest 5%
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
    let supply = supply_of(&t, &k.base);
    // 15% yes, nothing against: passes the 10% floor but not the 25% creator-payee bar
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 600, None).unwrap();
    let y = t.env.funded();
    let (acct, _) = t.buy(&k, &y, PTS / 100);
    t.set_base_balance(&acct, supply / 100 * 15);
    t.cast(&k, &vote, &y, 0, supply / 100 * 15).unwrap();
    t.env.warp(600);
    t.execute(&vote).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    assert!(t.spend(&k, &vote, dest).is_err(), "creator payee needs 25% of the supply");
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
    t.spend(&k, &big, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let small = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 600, None).unwrap();
    let y3 = t.env.funded();
    let (acct3, _) = t.buy(&k, &y3, PTS / 100);
    t.set_base_balance(&acct3, supply / 100 * 30);
    t.cast(&k, &small, &y3, 0, supply / 100 * 30).unwrap();
    t.env.warp(600);
    t.execute(&small).unwrap();
    assert!(t.spend(&k, &small, dest).is_err(), "period cap: 200 already left this week");
    assert_eq!(t.env.balance(&dest), 200 * PTS);
}

fn xerr_spend_over_cap(t: &mut T, k: &CoinK, creator: &solana_keypair::Keypair, dest: solana_pubkey::Pubkey, amount: u64) {
    let r = t.create_vote(k, creator, action::HOLDER_FUND_SPEND, dest, amount, 0, 600, None);
    assert!(r.is_err(), "R2: a spend vote above the weekly cap is refused at creation");
}

/// R2 (coins anti-snipe, symmetric): on a max-duration money vote the last ANTI_SNIPE_SECS are closed to BOTH sides
/// (a last-second NO used to be accepted while every YES was refused); earlier votes still extend the end.
#[test]
fn r2_anti_snipe_window_is_closed_to_both_sides() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let donor = t.env.funded();
    let src = t.quote_account(&k, &donor.pubkey(), 1_000 * PTS);
    t.deposit_fees(&k, &donor, src, 1_000 * PTS).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let dest = t.quote_account(&k, &solana_pubkey::Pubkey::new_unique(), 0);
    let supply = supply_of(&t, &k.base);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 100 * PTS, 0, 7 * 86_400, None).unwrap();
    let v0 = t.env.fetch::<Vote>(&vote);
    assert_eq!(v0.ends_at, v0.starts_at + 7 * 86_400, "max-duration vote");
    let (h1, h2, h3) = (t.env.funded(), t.env.funded(), t.env.funded());
    for h in [&h1, &h2, &h3] {
        let (acct, _) = t.buy(&k, h, PTS / 100);
        t.set_base_balance(&acct, supply / 50);
    }
    // 100 s before the end: neither a NO nor a YES is accepted (the vote could not be extended to answer it)
    t.env.set_time(v0.ends_at - 100);
    assert!(t.cast(&k, &vote, &h1, 1, supply / 50).is_err(), "last-window NO refused");
    assert!(t.cast(&k, &vote, &h2, 0, supply / 50).is_err(), "last-window YES refused");
    // more than ANTI_SNIPE_SECS before the end: either side may vote and the vote is not extended past the end
    t.env.set_time(v0.ends_at - onair_coins::ANTI_SNIPE_SECS - 10);
    t.cast(&k, &vote, &h1, 1, supply / 50).unwrap();
    t.cast(&k, &vote, &h2, 0, supply / 50).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).ends_at, v0.ends_at);
}
