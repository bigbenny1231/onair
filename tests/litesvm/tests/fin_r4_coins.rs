//! Fourth final round, onair_coins: NF-B (an "early" veto stake must precede the vote's end by the anti-snipe window) and NF-G
//! (VoteVetoed names the real vetoer on an early-veto cancel). NF-C (bind fallback) is in fin_damm.rs.
use onair_coins::{action, vote_status, CoinsError, Vote, ANTI_SNIPE_SECS};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

fn fee_fund(t: &mut T, k: &CoinK, amount: u64) {
    let donor = t.env.funded();
    let src = t.quote_account(k, &donor.pubkey(), amount);
    t.deposit_fees(k, &donor, src, amount).map_err(|e| e.meta.logs.join("\n")).unwrap();
}
fn circulating(t: &mut T, k: &CoinK) -> u64 {
    let circ = t.env.supply(&k.base) / 2;
    t.set_circulating(k, circ);
    circ
}
fn holder(t: &mut T, k: &CoinK, amount: u64) -> Keypair {
    let h = t.env.funded();
    let (acct, _) = t.buy(k, &h, PTS / 100);
    t.set_base_balance(&acct, amount);
    h
}
fn cast_new(t: &mut T, k: &CoinK, vote: &Pubkey, opt: u8, amount: u64) {
    let h = holder(t, k, amount.max(20_000 * TOK));
    t.cast(k, vote, &h, opt, amount).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// NF-B: a whale that stakes in the last ANTI_SNIPE_SECS of the vote used to get the double weight (its stake is "early" while the
/// vote is OPEN) and the yes side could not answer (a veto does not extend the vote). Now that stake counts once, so cancelling
/// still needs more than the whole yes tally; a stake before the cutoff keeps the double weight.
#[test]
fn nf_b_a_veto_staked_in_the_last_anti_snipe_window_counts_once() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);

    // 40% yes tally; a 25% stake counts 2x = 50% > 40% when it is early ...
    let early_vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &early_vote, 0, circ * 2 / 5);
    let early = holder(&mut t, &k, circ / 4);
    t.veto(&k, &early_vote, &early).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let v = t.env.fetch::<Vote>(&early_vote);
    assert_eq!((v.veto_early, v.veto_staked), (circ / 4, circ / 4), "an early stake counts double");

    // ... but the same stake made in the last ANTI_SNIPE_SECS counts once (25% < 40%): the spend survives
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &vote, 0, circ * 2 / 5);
    let ends_at = t.env.fetch::<Vote>(&vote).ends_at;
    let now = t.env.now();
    t.env.warp(ends_at - ANTI_SNIPE_SECS + 10 - now); // 290 s before the end: inside the window
    let snipe = holder(&mut t, &k, circ / 4);
    let m = t.veto(&k, &vote, &snipe).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled);
    let v = t.env.fetch::<Vote>(&vote);
    assert_eq!((v.veto_early, v.veto_staked, v.status), (0, circ / 4, vote_status::OPEN), "counted once, acts at execute_vote");
    // its tokens are locked at least as long as an early stake's (through the vote's last possible end and the timelock)
    t.env.warp(ANTI_SNIPE_SECS);
    expect_err(t.release_veto(&k, &vote, &snipe), e(CoinsError::VetoLocked), "locked through the veto window");
    t.execute(&vote).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED, "25% once < the 40% yes tally");

    // a stake in the window that DOES exceed the whole yes tally still cancels at execute_vote (the veto is not toothless)
    let vote2 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &vote2, 0, circ / 5);
    let ends2 = t.env.fetch::<Vote>(&vote2).ends_at;
    let now = t.env.now();
    t.env.warp(ends2 - ANTI_SNIPE_SECS + 10 - now);
    let big = holder(&mut t, &k, circ / 4);
    t.veto(&k, &vote2, &big).map_err(|e| e.meta.logs.join("\n")).unwrap();
    t.env.warp(ANTI_SNIPE_SECS);
    let m = t.execute(&vote2).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // NF-G: the cancel names the vetoer that staked, not the default key
    let ev = &events::<onair_coins::VoteVetoed>(&m.logs)[0];
    assert_eq!(ev.vetoer, big.pubkey());
    assert_eq!(ev.vetoer_amount, circ / 4);
    assert_eq!(t.env.fetch::<Vote>(&vote2).status, vote_status::VETOED);
}

/// NF-G: an early-veto cancel at execute_vote reports the latest counted vetoer (not Pubkey::default()).
#[test]
fn nf_g_early_veto_cancel_emits_the_real_vetoer() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &vote, 0, circ * 2 / 5);
    let a = holder(&mut t, &k, circ / 8);
    let b = holder(&mut t, &k, circ / 8);
    t.veto(&k, &vote, &a).map_err(|e| e.meta.logs.join("\n")).unwrap();
    t.veto(&k, &vote, &b).map_err(|e| e.meta.logs.join("\n")).unwrap();
    t.env.warp(600);
    let m = t.execute(&vote).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let ev = &events::<onair_coins::VoteVetoed>(&m.logs)[0];
    assert_eq!(ev.vetoer, b.pubkey());
    assert_eq!(ev.vetoer_amount, circ / 4, "the total staked against the vote");
}
