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
    let votes: Vec<Pubkey> = (0..4).map(|i| decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, i, 30_000 * TOK)).collect();
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let mut ok = 0;
    for v in &votes {
        if t.release(&k, &fund, v, ct).is_ok() {
            ok += 1;
        }
    }
    println!("released {ok}/4 milestones at the deadline instant, creator holds {} PTS", t.env.balance(&ct) / PTS);
    assert!(t.env.balance(&ct) < 500 * PTS, "creator drained the whole fund with votes opened before the deadline");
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
    let i = ix(COINS, ca::SetConfig { config: config_pda(), admin: admin.pubkey() }, ci::SetConfig { params: p, new_admin: Some(Pubkey::default().to_bytes().into()) });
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
    let i = ix(COINS, ca::SetConfig { config: config_pda(), admin: admin.pubkey() }, ci::SetConfig { params: p, new_admin: None });
    assert!(t.env.send(&[i], &[&admin]).is_err(), "nonexistent DBC config keys must be rejected");
}
