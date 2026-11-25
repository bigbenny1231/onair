//! Zero-residual round, package P3 (onair_coins): P3-01 .. P3-09. Every test fails on the previous program.
use onair_coins::{
    accounts as ca, action, fund_status, instruction as ci, meta_hash, vote_status, Coin, CoinsConfig, CoinsError, CreatorFund,
    PayeeApproval, Screening, Vote, ANTI_SNIPE_SECS, KNOWN_PAYEE_DELAY_SECS, MAX_SNIPE_EXTENSIONS, PAYEE_BUDGET_MULT,
    PAYEE_TIMELOCK_SECS,
};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const TL: i64 = PAYEE_TIMELOCK_SECS;

/// Anchor custom error code of any failed send result.
fn code_of<V>(r: &Result<V, litesvm::types::FailedTransactionMetadata>) -> Option<u32> {
    let s = format!("{:?}", r.as_ref().err()?.err);
    let i = s.find("Custom(")?;
    s[i + 7..].split(')').next()?.parse().ok()
}

fn fee_fund(t: &mut T, k: &CoinK, amount: u64) {
    let donor = t.env.funded();
    let src = t.quote_account(k, &donor.pubkey(), amount);
    t.deposit_fees(k, &donor, src, amount).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// Half of the mint circulates: the vote floors count that half (10% quorum, 25% payee bar, 1% veto).
fn circulating(t: &mut T, k: &CoinK) -> u64 {
    let circ = t.env.supply(&k.base) / 2;
    t.set_circulating(k, circ);
    circ
}

/// A fresh wallet holding `amount` base tokens (set directly), for casting votes.
fn holder(t: &mut T, k: &CoinK, amount: u64) -> Keypair {
    let h = t.env.funded();
    let (acct, _) = t.buy(k, &h, PTS / 100);
    t.set_base_balance(&acct, amount);
    h
}

fn cast_new(t: &mut T, k: &CoinK, vote: &Pubkey, opt: u8, amount: u64) {
    // the voter needs the voter level in held tokens, whatever small amount a flip needs
    let h = holder(t, k, amount.max(20_000 * TOK));
    t.cast(k, vote, &h, opt, amount).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// Opens a 10 minute money vote as `proposer`, casts `yes` / `no` from fresh holders and executes it.
#[allow(clippy::too_many_arguments)]
fn money_vote(t: &mut T, k: &CoinK, proposer: &Keypair, act: u8, target: Pubkey, amount: u64, yes: u64, no: u64) -> Pubkey {
    let vote = t.create_vote(k, proposer, act, target, amount, 0, 600, None).unwrap();
    if yes > 0 {
        cast_new(t, k, &vote, 0, yes);
    }
    if no > 0 {
        cast_new(t, k, &vote, 1, no);
    }
    t.env.warp(600);
    t.execute(&vote).unwrap();
    vote
}

// ------------------------------------------------------------------------------------------------ P3-01

/// P3-01 (1): a payee no spend vote paid before needs the 25% payee bar AND a 48 h timelock after the vote passed;
/// afterwards the payee is recorded and an ordinary money vote is enough. The creator's own wallet never gets that
/// exemption.
#[test]
fn p3_01_new_payee_needs_the_bar_and_the_timelock_then_is_approved() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);

    // 12.5% yes: over the 10% floor, under the 25% payee bar, however long we wait
    let low = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ / 8, 0);
    assert_eq!(t.env.fetch::<Vote>(&low).status, vote_status::PASSED);
    t.env.warp(TL);
    expect_err(t.spend(&k, &low, dest), e(CoinsError::PayeeBar), "a new payee needs the payee bar");

    // 40% yes meets the bar, but the money waits out the timelock
    let hi = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ * 2 / 5, 0);
    expect_err(t.spend(&k, &hi, dest), e(CoinsError::PayeeTimelock), "timelock");
    t.env.warp(TL - 1);
    expect_err(t.spend(&k, &hi, dest), e(CoinsError::PayeeTimelock), "one second early");
    t.env.warp(1);
    let m = t.spend(&k, &hi, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(events::<onair_coins::PayeeApproved>(&m.logs).len(), 1);
    assert_eq!(t.env.balance(&dest), 50 * PTS);
    let pa: PayeeApproval = t.env.fetch(&t.payee_pda(&k, &dest));
    assert_eq!((pa.owner, pa.coin, pa.spends), (fresh.pubkey(), k.coin, 1));
    assert_eq!(pa.fund_budget, 50 * PTS * PAYEE_BUDGET_MULT, "NF-6: the approval carries a budget");
    assert_eq!(pa.expires_at, pa.approved_at + onair_coins::PAYEE_APPROVAL_TTL_SECS, "NF-6: and expires");

    // the approved payee is paid by an ordinary money vote (12.5% yes), after only the short known-payee delay (NF-6)
    let again = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ / 8, 0);
    expect_err(t.spend(&k, &again, dest), e(CoinsError::PayeeTimelock), "known payees wait the short delay too");
    t.env.warp(KNOWN_PAYEE_DELAY_SECS);
    t.spend(&k, &again, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest), 100 * PTS);
    assert_eq!(t.env.fetch::<PayeeApproval>(&t.payee_pda(&k, &dest)).spends, 2);

    // the creator's own wallet is never exempt: bar and timelock every time
    let cdest = t.quote_account(&k, &creator.pubkey(), 0);
    let c1 = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, cdest, 20 * PTS, circ * 2 / 5, 0);
    expect_err(t.spend(&k, &c1, cdest), e(CoinsError::PayeeTimelock), "creator timelock");
    t.env.warp(TL);
    t.spend(&k, &c1, cdest).unwrap();
    let c2 = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, cdest, 20 * PTS, circ / 8, 0);
    t.env.warp(TL);
    expect_err(t.spend(&k, &c2, cdest), e(CoinsError::PayeeBar), "creator payee stays under the bar");
}

/// NF-2: a veto is a staked challenge. A 1% holder stakes tokens (locked in the vote's escrow until the lock runs
/// out); a small stake does not cancel a spend that holders backed strongly (the vote is overridden by its own yes
/// weight); R3-5: a stake made after the vote passed counts once, so it needs more than the whole yes tally (one made
/// while the vote was open counts twice, see the r3_5 tests). The creator wallet cannot veto, smaller holders,
/// late vetoes, spent votes and non-spend votes cannot be vetoed.
#[test]
fn p3_01_a_staked_veto_cancels_a_passed_spend_only_when_it_outweighs_the_yes_tally() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let vote = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ * 2 / 5, 0);
    let v = t.env.fetch::<Vote>(&vote);
    assert!(v.veto_floor >= circ / 100, "at least 1% of the circulating supply (the holders' own buys raise it)");
    assert!(v.passed_at > 0);

    let small = holder(&mut t, &k, circ / 200);
    expect_err(t.veto(&k, &vote, &small), e(CoinsError::VetoTooSmall), "half a percent cannot veto");
    // the creator wallet cannot veto, whatever it holds
    let (cacct, _) = t.buy(&k, &creator, PTS / 100);
    t.set_base_balance(&cacct, circ / 2);
    expect_err(t.veto(&k, &vote, &creator), e(CoinsError::CreatorCannotVeto), "creator wallet");
    // a 2% holder stakes: it is locked, and 2% is far under the 40% yes tally: the spend stays alive
    let two = holder(&mut t, &k, circ / 50);
    let m = t.veto(&k, &vote, &two).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled);
    assert_eq!(t.env.balance(&ata(&two.pubkey(), &k.base, &TOKEN_2022)), 0, "the stake leaves the wallet: no flash veto");
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    expect_err(t.release_veto(&k, &vote, &two), e(CoinsError::VetoLocked), "stake is locked");
    // a whale staking 40% (+ the 2% already staked = 42% > the 40% yes tally) cancels it; R3-5: 25% (the old x2 rule) does not
    let mid = holder(&mut t, &k, circ / 4);
    let m = t.veto(&k, &vote, &mid).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled, "27% of the supply staked late is under the 40% yes tally");
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    let whale = holder(&mut t, &k, circ * 2 / 5);
    let m = t.veto(&k, &vote, &whale).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(events::<onair_coins::VoteVetoed>(&m.logs).len(), 1);
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::VETOED);
    t.env.warp(TL);
    expect_err(t.spend(&k, &vote, dest), e(CoinsError::VoteConsumed), "a vetoed vote cannot pay");
    expect_err(t.veto(&k, &vote, &whale), e(CoinsError::NotVetoable), "veto twice");
    // holders re-vote and pass it; the whale's tokens are still locked from the first veto, so it cannot veto again,
    // and a re-vote with more yes weight than twice any stake is not cancellable by a small one anyway
    let again = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ * 2 / 5, 0);
    expect_err(t.veto(&k, &again, &whale), e(CoinsError::VetoTooSmall), "locked tokens cannot be staked again (balance is 0)");
    t.env.warp(TL);
    t.spend(&k, &again, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest), 50 * PTS);
    // the stakes come home after their lock (max(48 h, max vote length) = 7 days here)
    t.env.warp(7 * DAY);
    t.release_veto(&k, &vote, &whale).map_err(|e| e.meta.logs.join("\n")).unwrap();
    t.release_veto(&k, &vote, &two).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&ata(&whale.pubkey(), &k.base, &TOKEN_2022)), circ * 2 / 5);
    t.release_veto(&k, &vote, &mid).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&ata(&two.pubkey(), &k.base, &TOKEN_2022)), circ / 50);
    assert!(!t.env.exists(&veto_pda(&vote, &whale.pubkey())), "the stake account closes");

    // too late: the timelock has run out
    let w2 = t.env.funded();
    let dest2 = t.quote_account(&k, &w2.pubkey(), 0);
    let late = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest2, 50 * PTS, circ * 2 / 5, 0);
    t.env.warp(TL);
    let big = holder(&mut t, &k, circ / 2);
    expect_err(t.veto(&k, &late, &big), e(CoinsError::NotVetoable), "veto after the timelock");
    t.spend(&k, &late, dest2).unwrap();
    expect_err(t.veto(&k, &late, &big), e(CoinsError::NotVetoable), "veto after the spend");

    // a signal vote is not a spend
    let sig = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &sig, 0, 30_000_000 * TOK);
    t.env.warp(600);
    t.execute(&sig).unwrap();
    expect_err(t.veto(&k, &sig, &big), e(CoinsError::NotVetoable), "not a spend vote");
}

/// NF-2: the veto floor is live: tokens that entered circulation after the vote was created raise it, so a holder that
/// met the creation-time 1% cannot veto with less than 1% of today's circulating supply; and vote floors at execution
/// are the larger of the snapshot and the live value.
#[test]
fn nf2_vote_floors_follow_the_live_circulating_supply() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let supply = t.env.supply(&k.base);
    t.set_circulating(&k, supply / 10);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    let v0 = t.env.fetch::<Vote>(&vote);
    assert_eq!(v0.quorum_floor, supply / 100);
    cast_new(&mut t, &k, &vote, 0, supply / 4);
    // the curve sells tokens during the vote: circulating grows 5x before it is settled
    t.set_circulating(&k, supply / 2);
    t.env.warp(600);
    t.execute(&vote).unwrap();
    let v1 = t.env.fetch::<Vote>(&vote);
    assert_eq!((v1.quorum_floor, v1.payee_floor, v1.veto_floor), (supply / 20, supply / 8, supply / 200), "floors rose to the live values");
    assert_eq!(v1.status, vote_status::PASSED);
    // a 1% holder of the OLD circulating supply (0.2% of the new) cannot veto
    let h = holder(&mut t, &k, supply / 1000);
    expect_err(t.veto(&k, &vote, &h), e(CoinsError::VetoTooSmall), "stale snapshot floor");
    // floors never fall: shrinking circulating keeps the snapshot
    t.set_circulating(&k, 1);
    let vote2 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    let before = t.env.fetch::<Vote>(&vote2).quorum_floor;
    t.set_circulating(&k, supply / 2);
    t.env.warp(600);
    t.execute(&vote2).unwrap();
    assert!(t.env.fetch::<Vote>(&vote2).quorum_floor >= before);
}

/// NF-7 / R3-6: after graduation anyone may bind the DAMM pool's base vault, but only the vault of the pool DBC's migration
/// creates for this coin (derived from its DBC config's migration option and mints): no admin or keeper can pick another
/// vault. Its tokens are pool liquidity, not circulating supply, so floors drop them; once bound it must be passed.
#[test]
fn nf7_floors_exclude_the_bound_damm_pool_vault() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let supply = t.env.supply(&k.base);
    t.set_circulating(&k, supply); // nothing left on the curve: graduated
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let before = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, PTS, 0, 600, None).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&before).quorum_floor, supply / 10);
    // a token account of the base mint owned by the DAMM pool authority holds 60% of the supply, but at an address of the
    // attacker's choosing (an ATA of the pool authority)
    let damm_auth = pda(&[b"pool_authority"], &onair_coins::DAMM_V2_ID);
    let vault = t.base_ata(&k, &damm_auth);
    t.set_base_balance(&vault, supply * 6 / 10);
    let bind = |t: &mut T, who: &Keypair, vault: Pubkey, coin: Pubkey| {
        t.env.send(
            &[ix(
                COINS,
                ca::BindDammVault { coin, dbc_config: k.dbc_cfg, damm_vault: vault, damm_pool_authority: damm_auth, signer: who.pubkey() },
                ci::BindDammVault {},
            )],
            &[who],
        )
    };
    let rando = t.env.funded();
    // a vault not owned by the DAMM authority is refused
    let not_damm = t.base_ata(&k, &rando.pubkey());
    let keeper = t.keeper.insecure_clone();
    expect_fail(bind(&mut t, &keeper, not_damm, k.coin), "vault not owned by the DAMM authority");
    // the pool authority's own account at a free address is refused too, whoever signs (admin / keeper have no say)
    expect_err(bind(&mut t, &keeper, vault, k.coin), e(CoinsError::BadDammAccount), "not the derived pool vault (keeper)");
    let admin = t.admin.insecure_clone();
    expect_err(bind(&mut t, &admin, vault, k.coin), e(CoinsError::BadDammAccount), "not the derived pool vault (admin)");
    // the derived vault: DBC config migrates to DAMM v2 with fee option 2 (FixedBps100): config Hv8Lm.., pool and vault by DAMM seeds
    let cfg = t.env.account(&k.dbc_cfg).unwrap();
    assert_eq!((cfg.data[onair_coins::DBC_CFG_MIGRATION_OPTION_OFFSET], cfg.data[onair_coins::DBC_CFG_MIGRATION_FEE_OPTION_OFFSET]), (1, 2));
    let damm_config = onair_coins::DAMM_V2_MIGRATION_CONFIGS[2];
    let (derived, pool) = onair_coins::damm_base_vault_of(&k.base, &k.quote, &damm_config);
    // same derivation spelled out with the DAMM v2 seeds
    let (hi, lo) = if k.base.to_bytes() > k.quote.to_bytes() { (k.base, k.quote) } else { (k.quote, k.base) };
    let pool2 = pda(&[b"pool", damm_config.as_ref(), hi.as_ref(), lo.as_ref()], &onair_coins::DAMM_V2_ID);
    assert_eq!(pool, pool2);
    assert_eq!(derived, pda(&[b"token_vault", k.base.as_ref(), pool2.as_ref()], &onair_coins::DAMM_V2_ID));
    // DAMM creates the vault at that address (clone the pool authority's account there)
    let mut acct = t.env.account(&vault).unwrap();
    acct.lamports = acct.lamports.max(10_000_000);
    t.env.svm.set_account(derived, acct).unwrap();
    // anyone can bind it (permissionless and idempotent) ...
    bind(&mut t, &rando, derived, k.coin).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Coin>(&k.coin).damm_base_vault, derived);
    bind(&mut t, &rando, derived, k.coin).map_err(|e| e.meta.logs.join("\n")).unwrap();
    // ... and a vault bound can be replaced by nothing else
    expect_err(bind(&mut t, &keeper, vault, k.coin), e(CoinsError::BadDammAccount), "no rebind to another vault");
    let vault = derived;
    // floors now count only the 40% outside the pool
    let after = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, PTS, 0, 600, None).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&after).quorum_floor, supply * 4 / 100);
    // the bound vault must be passed
    let id = t.env.fetch::<Coin>(&k.coin).next_vote;
    let vote = t.vote_pda(&k, id);
    let r = t.env.send(
        &[ix(
            COINS,
            ca::CreateVote {
                config: config_pda(),
                coin: k.coin,
                vote,
                escrow: pda(&[onair_coins::seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                base_mint: k.base,
                base_vault: dbc_vault(&k.base, &k.pool),
                damm_vault: None,
                fund: None,
                proposer_token: None,
                proposer: creator.pubkey(),
                base_token_program: TOKEN_2022,
                system_program: SYS,
            },
            ci::CreateVote {
                vote_action: action::HOLDER_FUND_SPEND,
                target: dest,
                amount: PTS,
                param: 0,
                question_hash: h("q"),
                duration_secs: 600,
            },
        )],
        &[&creator],
    );
    expect_err(r, e(CoinsError::DammVaultRequired), "bound vault omitted");
}

/// NF-6: an approval expires after its TTL and carries a budget; a spend over the remaining budget or after expiry is
/// an unknown payee again (payee bar and timelock).
#[test]
fn nf6_payee_approval_expires_and_has_a_budget() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 4_000 * PTS); // weekly cap 1000 PTS
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let first = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ * 2 / 5, 0);
    t.env.warp(TL);
    t.spend(&k, &first, dest).unwrap();
    let pa: PayeeApproval = t.env.fetch(&t.payee_pda(&k, &dest));
    assert_eq!(pa.fund_budget, 200 * PTS);
    // over the budget: a 12.5% vote for 250 PTS is not enough any more
    let big = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 250 * PTS, circ / 8, 0);
    t.env.warp(TL);
    expect_err(t.spend(&k, &big, dest), e(CoinsError::PayeeBar), "over the approval's budget");
    // within it: 150 PTS goes through after the short delay and the budget shrinks
    let ok = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 150 * PTS, circ / 8, 0);
    t.env.warp(KNOWN_PAYEE_DELAY_SECS);
    t.env.warp(7 * DAY);
    t.spend(&k, &ok, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<PayeeApproval>(&t.payee_pda(&k, &dest)).fund_budget, 50 * PTS);
    // after the TTL even a small spend needs the bar again
    t.env.warp(onair_coins::PAYEE_APPROVAL_TTL_SECS);
    let late = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 10 * PTS, circ / 8, 0);
    t.env.warp(TL);
    expect_err(t.spend(&k, &late, dest), e(CoinsError::PayeeBar), "expired approval");
    let strong = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 10 * PTS, circ * 2 / 5, 0);
    t.env.warp(TL);
    t.spend(&k, &strong, dest).unwrap();
    assert!(t.env.fetch::<PayeeApproval>(&t.payee_pda(&k, &dest)).expires_at > t.env.now());
}

/// NF-8: base tokens that reached holder_base outside the claim paths are booked by the permissionless sync.
#[test]
fn nf8_unbooked_holder_base_balance_can_be_synced() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    t.claim_fees(&k).unwrap(); // creates holder_base
    let hb = pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS);
    let sync = |t: &mut T| {
        t.env.send(&[ix(COINS, ca::SyncHolderBase { coin: k.coin, holder_base: hb }, ci::SyncHolderBase {})], &[])
    };
    expect_err(sync(&mut t), e(CoinsError::NothingToSync), "nothing unbooked");
    t.set_base_balance(&hb, 8_000 * TOK);
    sync(&mut t).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_base_in, 8_000 * TOK);
    expect_err(sync(&mut t), e(CoinsError::NothingToSync), "already booked");
    // a spend then raises the out counter, and the books still balance
    t.set_coin(&k, |c| c.holder_base_out = 1_000 * TOK);
    t.set_base_balance(&hb, 7_500 * TOK); // 8000 in - 1000 out = 7000 expected; 500 arrived outside
    sync(&mut t).unwrap();
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_base_in, 8_500 * TOK);
}

/// P3-01 (d): sock-puppet backers. The approval bar is 2/3 of the outside money, so puppets funded by the creator must
/// out-fund the honest backers two to one; a backer token account delegated to the creator is refused. (A creator
/// can still fund puppets from fresh wallets: that residual is documented, not detectable on chain.)
#[test]
fn p3_01_sock_puppet_backers_need_two_thirds_of_the_outside_money() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![10_000]).unwrap();
    let (honest, puppet) = (t.env.funded(), t.env.funded());
    let h_src = t.quote_account(&k, &honest.pubkey(), 300 * PTS);
    let p_src = t.quote_account(&k, &puppet.pubkey(), 400 * PTS);
    t.contribute(&k, &fund, &honest, h_src, 300 * PTS).unwrap();
    // a token account the creator can spend from is the creator's money
    let mut acc = t.env.account(&p_src).unwrap();
    acc.data[72..76].copy_from_slice(&1u32.to_le_bytes());
    acc.data[76..108].copy_from_slice(creator.pubkey().as_ref());
    t.env.svm.set_account(p_src, acc).unwrap();
    expect_err(t.contribute(&k, &fund, &puppet, p_src, 400 * PTS), e(CoinsError::CreatorDelegated), "delegated to the creator");
    let mut acc = t.env.account(&p_src).unwrap();
    acc.data[72..76].copy_from_slice(&0u32.to_le_bytes());
    t.env.svm.set_account(p_src, acc).unwrap();
    t.contribute(&k, &fund, &puppet, p_src, 400 * PTS).unwrap();
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let v0 = money_vote_release(&mut t, &k, fund, 0);
    // the puppet is 57% of the outside money: under 2/3, so the honest backer who stays silent (or says no) stalls it
    t.vote_milestone(&fund, &puppet, true).unwrap();
    expect_err(t.release(&k, &fund, &v0, ct), e(CoinsError::BackerApproval), "57% is under 2/3");
    t.vote_milestone(&fund, &honest, true).unwrap();
    t.release(&k, &fund, &v0, ct).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// P3-06: the production default mask blocks the harmful bits and lets advisory ones register; tests use u32::MAX.
#[test]
fn p3_06_production_default_mask_blocks_harm_but_not_advisory_flags() {
    use onair_coins::risk::*;
    assert_eq!(DEFAULT_BLOCKING_MASK & (PARODY | NEEDS_REVIEW | POLITICAL), 0, "advisory bits do not block");
    for b in [SCAM, IMPERSONATION, HATE_OR_HARASSMENT, SEXUAL_CONTENT, COPYRIGHT_OR_TRADEMARK, MISLEADING_CLAIMS] {
        assert_ne!(DEFAULT_BLOCKING_MASK & b, 0);
    }
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let mut p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    p.blocking_risk_mask = DEFAULT_BLOCKING_MASK;
    t.env.ok(&[set_config_ix(&admin.pubkey(), p, None)], &[&admin]);
    let creator = t.creator.insecure_clone();
    let (name, sym, uri) = ("PixelMarrow", "MARROW", "https://onair.example/coins/MARROW.json");
    let mh = meta_hash(name, sym, uri);
    let content = h("screened content");
    let m1 = Keypair::new();
    attest_raw(&mut t, &m1.pubkey(), &creator.pubkey(), true, SCAM | PARODY, mh, content).unwrap();
    expect_err(register_with(&mut t, &m1, name, sym, uri, content), e(CoinsError::RiskFlagged), "scam bit blocks");
    attest_raw(&mut t, &m1.pubkey(), &creator.pubkey(), true, PARODY | NEEDS_REVIEW, mh, content).unwrap();
    register_with(&mut t, &m1, name, sym, uri, content).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// P3-01 (2): backers vote on every milestone, weighted by contribution; the release needs backers holding half of the
/// outside money on top of the holder vote. The creator's own money does not count either way.
#[test]
fn p3_01_backers_must_approve_each_milestone_by_weight() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![5_000, 5_000]).unwrap();
    let (a, b) = (t.env.funded(), t.env.funded());
    let a_src = t.quote_account(&k, &a.pubkey(), 500 * PTS);
    let b_src = t.quote_account(&k, &b.pubkey(), 200 * PTS);
    let c_src = t.quote_account(&k, &creator.pubkey(), 300 * PTS);
    t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    t.contribute(&k, &fund, &b, b_src, 200 * PTS).unwrap();
    t.contribute(&k, &fund, &creator, c_src, 300 * PTS).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.raised, f.creator_raised), (1_000 * PTS, 300 * PTS));
    // not before the fund closed
    expect_err(t.vote_milestone(&fund, &a, true), e(CoinsError::FundNotFunded), "backer vote before the deadline");
    t.env.set_time(deadline);
    // the creator's wallet cannot vote as a backer, and a stranger has no contribution to vote with
    expect_err(t.vote_milestone(&fund, &creator, true), e(CoinsError::CreatorCannotBackerVote), "creator");
    let stranger = t.env.funded();
    expect_fail(t.vote_milestone(&fund, &stranger, true), "not a backer");

    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let v0 = money_vote_release(&mut t, &k, fund, 0);
    expect_err(t.release(&k, &fund, &v0, ct), e(CoinsError::BackerApproval), "nobody approved");
    // b alone holds 200 of the 700 outside money (28%): not enough
    t.vote_milestone(&fund, &b, true).unwrap();
    expect_err(t.release(&k, &fund, &v0, ct), e(CoinsError::BackerApproval), "28% is under half");
    // a (71%) votes no, then changes their mind: counted once
    t.vote_milestone(&fund, &a, false).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.backer_yes, f.backer_no), (200 * PTS, 500 * PTS));
    expect_err(t.release(&k, &fund, &v0, ct), e(CoinsError::BackerApproval), "a said no");
    t.vote_milestone(&fund, &a, true).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.backer_yes, f.backer_no), (700 * PTS, 0));
    t.release(&k, &fund, &v0, ct).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&ct), 500 * PTS);
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.backer_yes, f.backer_no, f.next_milestone), (0, 0, 1), "tallies reset for the next milestone");
}

/// P3-01 (2): backers that never approve do not lock the fund forever: after BACKER_WINDOW_SECS the passed holder vote
/// counts as a failed one.
#[test]
fn p3_01_a_silent_backer_side_turns_a_passed_vote_into_a_failed_one_after_the_window() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![10_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 500 * PTS);
    t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    t.env.set_time(deadline);
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    let v0 = money_vote_release(&mut t, &k, fund, 0);
    expect_err(t.release(&k, &fund, &v0, ct), e(CoinsError::BackerApproval), "no backer vote yet");
    t.env.warp(onair_coins::BACKER_WINDOW_SECS);
    t.release(&k, &fund, &v0, ct).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.fail_count, f.status, f.released), (1, fund_status::RAISING, 0));
    assert_eq!(f.pending_vote, Pubkey::default());
    assert_eq!(t.env.balance(&ct), 0, "nothing was released");
}

fn money_vote_release(t: &mut T, k: &CoinK, fund: Pubkey, param: u64) -> Pubkey {
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(k, &creator, action::RELEASE_MILESTONE, fund, 0, param, 600, None).unwrap();
    cast_new(t, k, &vote, 0, 30_000_000 * TOK);
    t.env.warp(600);
    t.execute(&vote).unwrap();
    vote
}

// ------------------------------------------------------------------------------------------------ P3-03

/// P3-03: one pending milestone vote per fund (set by create_vote, required and cleared by release); the second
/// failed vote in a row fails the fund at once, a passing vote resets the count.
#[test]
fn p3_03_one_pending_vote_and_two_failures_fail_the_fund() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 100 * PTS, deadline, vec![5_000, 5_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 400 * PTS);
    t.contribute(&k, &fund, &a, a_src, 400 * PTS).unwrap();
    let ct = t.quote_account(&k, &creator.pubkey(), 0);
    xerr_vote(&mut t, &k, &creator, fund, 0, CoinsError::FundNotFunded, "before the deadline");
    t.env.set_time(deadline);
    // the fund must be named, and the vote is for the next milestone
    let r = t.create_vote_with(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 0, 600, None, None);
    assert_eq!(code_of(&r), Some(e(CoinsError::BadAction)), "no fund account");
    xerr_vote(&mut t, &k, &creator, fund, 1, CoinsError::MilestoneOrder, "skipping a milestone");

    // vote 1 fails; a failed settle clears the pending slot and starts the grace
    let bad1 = t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 0, 600, None).unwrap();
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).pending_vote, bad1);
    xerr_vote(&mut t, &k, &creator, fund, 0, CoinsError::PendingVote, "second pending vote");
    cast_new(&mut t, &k, &bad1, 0, 10_000_000 * TOK);
    cast_new(&mut t, &k, &bad1, 1, 25_000_000 * TOK);
    t.env.warp(600);
    t.execute(&bad1).unwrap();
    t.release(&k, &fund, &bad1, ct).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.fail_count, f.status, f.pending_vote), (1, fund_status::RAISING, Pubkey::default()));
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "grace still running");

    // a passing re-vote releases and resets the failure count
    let good = money_vote_release(&mut t, &k, fund, 0);
    t.vote_milestone(&fund, &a, true).unwrap();
    t.release(&k, &fund, &good, ct).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.fail_count, f.next_milestone, f.pending_vote), (0, 1, Pubkey::default()));

    // two failed votes in a row fail the fund immediately, no grace to wait out
    for i in 0..2 {
        let bad = t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 1, 600, None).unwrap();
        cast_new(&mut t, &k, &bad, 0, 10_000_000 * TOK);
        cast_new(&mut t, &k, &bad, 1, 25_000_000 * TOK);
        t.env.warp(600);
        t.execute(&bad).unwrap();
        let m = t.release(&k, &fund, &bad, ct).unwrap();
        let failed = events::<onair_coins::FundFailed>(&m.logs);
        assert_eq!(failed.len(), i, "only the second failure fails the fund");
        if i == 1 {
            assert_eq!((failed[0].reason, failed[0].refund_base), (3, 200 * PTS));
        }
    }
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::FAILED);
    let before = t.env.balance(&a_src);
    t.refund(&k, &fund, &a, a_src).unwrap();
    assert_eq!(t.env.balance(&a_src) - before, 200 * PTS, "backers get the unreleased half back without waiting");
}

fn xerr_vote(t: &mut T, k: &CoinK, creator: &Keypair, fund: Pubkey, param: u64, code: CoinsError, what: &str) {
    let r = t.create_vote(k, creator, action::RELEASE_MILESTONE, fund, 0, param, 600, None);
    assert_eq!(code_of(&r), Some(e(code)), "{what}");
}

// ------------------------------------------------------------------------------------------------ P3-04

/// P3-04: the floors count the circulating supply (mint supply minus what the DBC pool vault still holds).
#[test]
fn p3_04_floors_use_the_circulating_supply() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let creator = t.creator.insecure_clone();
    let w = t.env.funded();
    let dest = t.quote_account(&k, &w.pubkey(), 0);
    let supply = t.env.supply(&k.base);
    // freshly launched: the curve holds (nearly) everything, so almost nothing circulates
    let v0 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, PTS, 0, 600, None).unwrap();
    let f0 = t.env.fetch::<Vote>(&v0).quorum_floor;
    assert!(f0 < supply / 1_000, "floor {f0} is far under 10% of the minted supply {supply}");
    t.set_circulating(&k, supply / 5);
    let v1 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, PTS, 0, 600, None).unwrap();
    let v = t.env.fetch::<Vote>(&v1);
    assert_eq!((v.quorum_floor, v.payee_floor, v.veto_floor), (supply / 50, supply / 20, supply / 500));
    // nothing circulates: floors never read as zero (a zero floor would turn the money rules off)
    t.set_circulating(&k, 0);
    let v2 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, PTS, 0, 600, None).unwrap();
    let v = t.env.fetch::<Vote>(&v2);
    assert_eq!((v.quorum_floor, v.payee_floor, v.veto_floor), (1, 1, 1));
}

/// P3-04: HOLDER_BASE_SPEND is capped at 25% of what holder_base took in per 7 days, like fund spends.
#[test]
fn p3_04_base_spend_is_capped_per_week() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    t.claim_fees(&k).unwrap(); // creates holder_base
    let hb = pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS);
    t.set_base_balance(&hb, 10_000 * TOK);
    t.set_coin(&k, |c| c.holder_base_in = 4_000 * TOK);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let owner = t.env.funded();
    let dest = t.base_ata(&k, &owner.pubkey());
    // a vote above the weekly cap (1,000 of 4,000) is refused up front
    let r = t.create_vote(&k, &creator, action::HOLDER_BASE_SPEND, dest, 1_001 * TOK, 0, 600, None);
    assert_eq!(code_of(&r), Some(e(CoinsError::SpendCap)));
    let first = money_vote(&mut t, &k, &creator, action::HOLDER_BASE_SPEND, dest, 1_000 * TOK, circ * 2 / 5, 0);
    t.env.warp(TL);
    let before = t.env.balance(&dest);
    t.base_spend(&k, &first, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest) - before, 1_000 * TOK);
    // the payee is approved now, yet a second spend in the same week hits the cap
    let second = money_vote(&mut t, &k, &creator, action::HOLDER_BASE_SPEND, dest, 100 * TOK, circ / 8, 0);
    t.env.warp(KNOWN_PAYEE_DELAY_SECS);
    expect_err(t.base_spend(&k, &second, dest), e(CoinsError::SpendCap), "same week");
    t.env.warp(7 * DAY);
    t.base_spend(&k, &second, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest) - before, 1_100 * TOK);
}

// ------------------------------------------------------------------------------------------------ P3-05

/// P3-05: the coin creator's wallet cannot count its tokens in a money vote started by someone else (best effort: a
/// second wallet can); the payee bar and the timelock apply whoever voted.
#[test]
fn p3_05_creator_wallet_is_excluded_and_the_bar_holds_regardless_of_the_voters() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let keeper = t.keeper.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    // the keeper proposes; the creator votes yes with a fortune: locked, not counted
    let vote = t.create_vote(&k, &keeper, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    let (cacct, _) = t.buy(&k, &creator, PTS / 100);
    t.set_base_balance(&cacct, circ);
    t.cast(&k, &vote, &creator, 0, circ / 2).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).tally, [0, 0], "creator tokens stay out of a money vote");
    // a sock puppet carries the vote past the floor, but not past the payee bar of a fresh payee
    cast_new(&mut t, &k, &vote, 0, circ / 8);
    t.env.warp(600);
    t.execute(&vote).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    t.env.warp(TL);
    expect_err(t.spend(&k, &vote, dest), e(CoinsError::PayeeBar), "bar applies whoever voted");
    // on a plain signal the creator's tokens still count
    let sig = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 600, None).unwrap();
    t.cast(&k, &sig, &creator, 0, circ / 4).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&sig).tally, [circ / 4, 0]);
}

// ------------------------------------------------------------------------------------------------ P3-06 / P3-07

fn attest_raw(t: &mut T, base: &Pubkey, creator: &Pubkey, approved: bool, flags: u32, mh: [u8; 32], content: [u8; 32]) -> TxResult {
    let s = t.screener.insecure_clone();
    t.env.send(
        &[ix(
            COINS,
            ca::AttestScreening {
                config: config_pda(),
                screening: pda(&[onair_coins::seeds::SCREENING, base.as_ref()], &COINS),
                screener: s.pubkey(),
                system_program: SYS,
            },
            ci::AttestScreening {
                base_mint: *base,
                creator: *creator,
                approved,
                risk_flags: flags,
                meta_hash: mh,
                rationale_hash: h("why"),
                ttl_secs: 3_600,
                content_hash: content,
            },
        )],
        &[&s],
    )
}

fn register_with(t: &mut T, mint: &Keypair, name: &str, sym: &str, uri: &str, content: [u8; 32]) -> TxResult {
    let creator = t.creator.insecure_clone();
    let k = t.keys(&mint.pubkey(), 0);
    let ixx = t.register_ix_with(&creator.pubkey(), &k, 0, name, sym, uri, content);
    t.env.send(&[cu(400_000), ixx], &[&creator, mint])
}

/// P3-06: a screening whose risk flags hit the configured blocking mask cannot register, even when approved.
#[test]
fn p3_06_blocking_risk_flags_refuse_registration() {
    let mut t = setup();
    let creator = t.creator.insecure_clone();
    let (name, sym, uri) = ("PixelMarrow", "MARROW", "https://onair.example/coins/MARROW.json");
    let mh = meta_hash(name, sym, uri);
    let content = h("screened content");
    assert_eq!(t.env.fetch::<CoinsConfig>(&config_pda()).blocking_risk_mask, u32::MAX);
    // flagged: refused
    let mint = Keypair::new();
    attest_raw(&mut t, &mint.pubkey(), &creator.pubkey(), true, 0b10, mh, content).unwrap();
    expect_err(register_with(&mut t, &mint, name, sym, uri, content), e(CoinsError::RiskFlagged), "flagged screening");
    // the admin narrows the mask to bit 0: bit 1 is advisory now, bit 0 still blocks
    let admin = t.admin.insecure_clone();
    let mut p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    p.blocking_risk_mask = 0b01;
    t.env.ok(&[set_config_ix(&admin.pubkey(), p, None)], &[&admin]);
    assert_eq!(t.env.fetch::<CoinsConfig>(&config_pda()).blocking_risk_mask, 0b01);
    let mint2 = Keypair::new();
    attest_raw(&mut t, &mint2.pubkey(), &creator.pubkey(), true, 0b01, mh, content).unwrap();
    expect_err(register_with(&mut t, &mint2, name, sym, uri, content), e(CoinsError::RiskFlagged), "blocking bit");
    attest_raw(&mut t, &mint2.pubkey(), &creator.pubkey(), true, 0b10, mh, content).unwrap();
    register_with(&mut t, &mint2, name, sym, uri, content).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(t.env.exists(&t.keys(&mint2.pubkey(), 0).coin));
}

/// P3-07: the attestation carries the content digest; register refuses a different one; Coin stores the digest and the
/// symbol so clients can compare fetched bytes and bind coin entries to their symbol.
#[test]
fn p3_07_content_hash_and_symbol_are_stored_and_enforced() {
    let mut t = setup();
    let creator = t.creator.insecure_clone();
    let (name, sym, uri) = ("PixelMarrow", "MARROW", "https://onair.example/coins/MARROW.json");
    let mh = meta_hash(name, sym, uri);
    let content = h("sha256(metadata || image)");
    let mint = Keypair::new();
    // an approval without a digest vouches for nothing
    let r = attest_raw(&mut t, &mint.pubkey(), &creator.pubkey(), true, 0, mh, [0u8; 32]);
    expect_err(r, e(CoinsError::BadConfig), "approval without content hash");
    attest_raw(&mut t, &mint.pubkey(), &creator.pubkey(), true, 0, mh, content).unwrap();
    let scr: Screening = t.env.fetch(&pda(&[onair_coins::seeds::SCREENING, mint.pubkey().as_ref()], &COINS));
    assert_eq!(scr.content_hash, content);
    expect_err(register_with(&mut t, &mint, name, sym, uri, h("swapped image")), e(CoinsError::ContentMismatch), "other digest");
    expect_err(register_with(&mut t, &mint, name, sym, uri, [0u8; 32]), e(CoinsError::ContentMismatch), "zero digest");
    let creator_k = creator.insecure_clone();
    let k = t.keys(&mint.pubkey(), 0);
    let ixx = t.register_ix_with(&creator_k.pubkey(), &k, 0, name, sym, uri, content);
    let m = t.env.ok(&[cu(400_000), ixx], &[&creator_k, &mint]);
    let ev = events::<onair_coins::CoinRegistered>(&m.logs);
    assert_eq!(ev[0].content_hash, content);
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.content_hash, c.symbol.as_str()), (content, "MARROW"));
}

// ------------------------------------------------------------------------------------------------ P3-08

fn cast_amount_to_flip(v: &Vote) -> (u8, u64) {
    let (yes, no) = (v.tally[0], v.tally[1]);
    let passes = yes > no && yes >= 2 * no && yes + no >= v.quorum_floor;
    if passes {
        // a no vote that breaks the 2x majority
        (1, yes / 2 + 1 - no)
    } else {
        // a yes vote that restores it and the floor
        (0, (2 * no).max(v.quorum_floor + 1) - yes)
    }
}

fn snipe_run(open_with_yes_passing: bool) {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let w = t.env.funded();
    let dest = t.quote_account(&k, &w.pubkey(), 0);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 7 * DAY, None).unwrap();
    let v0 = t.env.fetch::<Vote>(&vote);
    assert_eq!(v0.ends_at, v0.starts_at + 7 * DAY, "a max-length vote");
    let floor = v0.quorum_floor;
    // opening position, far from the end: passing (4 floors yes) or failing (below the floor)
    t.env.set_time(v0.starts_at + 1_000);
    cast_new(&mut t, &k, &vote, 0, if open_with_yes_passing { floor + floor / 3 } else { floor / 2 });
    assert_eq!(t.env.fetch::<Vote>(&vote).ends_at, v0.ends_at, "an early vote extends nothing");
    // an early flip extends nothing either
    t.env.set_time(v0.starts_at + 2_000);
    let v = t.env.fetch::<Vote>(&vote);
    let (opt, amt) = cast_amount_to_flip(&v);
    cast_new(&mut t, &k, &vote, opt, amt);
    assert_eq!(t.env.fetch::<Vote>(&vote).ends_at, v0.ends_at, "an early flip is not a snipe");
    assert_eq!(t.env.fetch::<Vote>(&vote).extensions, 0);
    // now flip it back and forth inside the last window, 50 s before each current end
    let hard = v0.starts_at + 7 * DAY + MAX_SNIPE_EXTENSIONS as i64 * ANTI_SNIPE_SECS;
    for i in 0..=MAX_SNIPE_EXTENSIONS {
        let v = t.env.fetch::<Vote>(&vote);
        t.env.set_time(v.ends_at - 50);
        let (opt, amt) = cast_amount_to_flip(&v);
        cast_new(&mut t, &k, &vote, opt, amt);
        let after = t.env.fetch::<Vote>(&vote);
        if i < MAX_SNIPE_EXTENSIONS {
            assert_eq!(after.extensions, i + 1, "flip {i}");
            assert_eq!(after.ends_at, t.env.now() + ANTI_SNIPE_SECS, "the other side gets a full window to answer");
        } else {
            assert_eq!((after.extensions, after.ends_at), (MAX_SNIPE_EXTENSIONS, v.ends_at), "the extensions are bounded");
        }
        assert!(after.ends_at <= hard, "hard limit max_vote_secs + N * window");
    }
    // the answer of the other side is accepted inside the extended window (it used to be refused near the hard limit)
    let v = t.env.fetch::<Vote>(&vote);
    assert!(v.ends_at > v0.ends_at);
    t.env.set_time(v.ends_at - 1);
    assert!(t.execute(&vote).is_err(), "still open until the extended end");
    t.env.set_time(v.ends_at);
    t.execute(&vote).unwrap();
}

/// P3-08: a vote that flips the outcome in the last window extends the vote (either side first, bounded count); an
/// early flip or a vote piling on the winning side does not.
#[test]
fn p3_08_flip_extension_is_symmetric_and_bounded_no_whale_first() {
    snipe_run(true);
}

#[test]
fn p3_08_flip_extension_is_symmetric_and_bounded_yes_whale_first() {
    snipe_run(false);
}

#[test]
fn p3_08_piling_on_the_winner_in_the_last_window_extends_nothing() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let _circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let w = t.env.funded();
    let dest = t.quote_account(&k, &w.pubkey(), 0);
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 3_600, None).unwrap();
    let v0 = t.env.fetch::<Vote>(&vote);
    cast_new(&mut t, &k, &vote, 0, v0.quorum_floor * 2);
    t.env.set_time(v0.ends_at - 10);
    cast_new(&mut t, &k, &vote, 0, v0.quorum_floor);
    let v = t.env.fetch::<Vote>(&vote);
    assert_eq!((v.ends_at, v.extensions), (v0.ends_at, 0));
    // a small losing vote that does not change the result extends nothing either
    cast_new(&mut t, &k, &vote, 1, v0.quorum_floor / 10);
    assert_eq!(t.env.fetch::<Vote>(&vote).ends_at, v0.ends_at);
    // non-money votes are never extended
    let sig = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 3_600, None).unwrap();
    let s0 = t.env.fetch::<Vote>(&sig);
    t.env.set_time(s0.ends_at - 10);
    cast_new(&mut t, &k, &sig, 0, 30_000_000 * TOK);
    assert_eq!(t.env.fetch::<Vote>(&sig).ends_at, s0.ends_at);
}

// ------------------------------------------------------------------------------------------------ P3-09

/// P3-09: a config whose max vote length is not above the anti-snipe window (every money vote would be refused), or
/// whose votes could be a blink long, is rejected, at init and at set_config.
#[test]
fn p3_09_config_validates_the_vote_duration_range() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let base = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    for (min, max, ok) in [
        (60, 300, false),
        (60, 301, true),
        (60, 60, false),
        (30, 7 * DAY, false),
        (0, 7 * DAY, false),
        (400, 300, false),
        (60, 7 * DAY, true),
    ] {
        let mut p = base;
        p.min_vote_secs = min;
        p.max_vote_secs = max;
        let r = t.env.send(&[set_config_ix(&admin.pubkey(), p, None)], &[&admin]);
        if ok {
            r.map_err(|e| e.meta.logs.join("\n")).unwrap_or_else(|l| panic!("min {min} max {max} should pass: {l}"));
        } else {
            assert_eq!(err_code(&r), Some(e(CoinsError::BadConfig)), "min {min} max {max}");
        }
    }
    // init_config goes through the same validation
    let mut env = Env::new(&[("onair_coins", COINS), ("dynamic_bonding_curve", DBC_ID), ("onair_core", ONAIR_CORE_ID)]);
    let deployer = env.funded();
    let creator = env.funded();
    let pts = core_init_and_register(&mut env, &deployer, &creator);
    let (mut env, screener, keeper, dbc_cfg) = prepare_coins(env, pts);
    set_program_upgrade_authority(&mut env.svm, &COINS, &deployer.pubkey());
    let mut p = params(screener.pubkey(), keeper.pubkey(), dbc_cfg, pts);
    p.max_vote_secs = 300;
    let r = env.send(&[init_config_ix(&deployer.pubkey(), p, dbc_cfg)], &[&deployer]);
    assert_eq!(err_code(&r), Some(e(CoinsError::BadConfig)), "init with max_vote_secs = 300");
}

// ------------------------------------------------------------------------------------------------ P3-02

fn claim_creation_fee_ix(k: &CoinK, holder_fund: Pubkey, creator_wallet: Pubkey) -> solana_instruction::Instruction {
    ix(
        COINS,
        ca::ClaimPoolCreationFee {
            config: config_pda(),
            coin: k.coin,
            fee_claimer: fee_claimer(),
            dbc_config: k.dbc_cfg,
            pool: k.pool,
            holder_fund,
            creator_wallet,
            quote_token_program: TOKEN,
            dbc_event_authority: dbc_event_authority(),
            dbc_program: DBC_ID,
        },
        ci::ClaimPartnerPoolCreationFee {},
    )
}

fn fee_setup(fee: u64) -> T {
    let mut env = Env::new(&[("onair_coins", COINS), ("dynamic_bonding_curve", DBC_ID), ("onair_core", ONAIR_CORE_ID)]);
    let admin = env.funded();
    let creator = env.funded();
    let pts = core_init_and_register(&mut env, &admin, &creator);
    setup_coins_fee(env, admin, creator, pts, fee)
}

/// P3-02: the partner's pool-creation fee (90% of what the creator paid when opening the pool) is claimed through the
/// fee-claimer PDA: Real coins into the holder fund (wrapped SOL, synced and booked), Play coins back to the creator's
/// wallet. Receivers are pinned; a second claim is refused by DBC.
#[test]
fn p3_02_partner_pool_creation_fee_is_claimed_into_the_holder_fund() {
    let fee = 10_000_000; // 0.01 SOL
    let partner = fee - fee / 10;
    let mut t = fee_setup(fee);
    let (k, _) = t.launch(1, "RealMarrow", "RMARROW");
    assert_eq!(t.env.balance(&k.holder_fund), 0);
    let wallet = t.creator.pubkey();
    // receivers are pinned to the coin's holder fund and creator wallet
    let stranger_fund = t.env.token_account(&NATIVE_MINT, &Pubkey::new_unique(), 0);
    let r = t.env.send(&[claim_creation_fee_ix(&k, stranger_fund, wallet)], &[]);
    assert_eq!(err_code(&r), Some(e(CoinsError::BadTokenAccount)));
    let r = t.env.send(&[claim_creation_fee_ix(&k, k.holder_fund, Pubkey::new_unique())], &[]);
    assert_eq!(err_code(&r), Some(e(CoinsError::Unauthorized)));
    // anyone may call
    let m = t.env.ok(&[claim_creation_fee_ix(&k, k.holder_fund, wallet)], &[]);
    let ev = events::<onair_coins::PoolCreationFeeClaimed>(&m.logs);
    assert_eq!((ev[0].amount, ev[0].to_holder_fund), (partner, true));
    assert_eq!(t.env.balance(&k.holder_fund), partner, "wrapped SOL synced into the holder fund");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_fund_in, partner, "booked as inflow");
    // claimed once
    let r = t.env.send(&[claim_creation_fee_ix(&k, k.holder_fund, wallet)], &[]);
    assert!(r.is_err(), "the DBC pool's flag is set");
    // the fee is spendable through the normal vote rules like any other inflow
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_fund_out, 0);

    // Play coin: no SOL fund, the fee goes back to the creator's wallet
    let (kp, _) = t.launch(0, "PlayMarrow", "PMARROW");
    let before = t.env.account(&wallet).unwrap().lamports;
    let m = t.env.ok(&[claim_creation_fee_ix(&kp, kp.holder_fund, wallet)], &[]);
    let ev = events::<onair_coins::PoolCreationFeeClaimed>(&m.logs);
    assert_eq!((ev[0].amount, ev[0].to_holder_fund), (partner, false));
    assert_eq!(t.env.account(&wallet).unwrap().lamports - before, partner);
    assert_eq!(t.env.balance(&kp.holder_fund), 0);
    assert_eq!(t.env.fetch::<Coin>(&kp.coin).holder_fund_in, 0);
}

// ------------------------------------------------------------------------------------------------ R3-5 / R3-6

/// R3-5 (veto last-mover): a holder of more than half of the final yes tally used to cancel a passed spend by buying in after
/// seeing the result (a stake counted twice). A stake made after the vote passed now counts once: it must exceed the whole yes
/// tally. A stake made while the vote was open still counts twice and decides at `execute_vote`.
#[test]
fn r3_5_a_late_veto_needs_more_than_the_whole_yes_tally() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    let vote = money_vote(&mut t, &k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, circ * 2 / 5, 0);
    // a last-mover holding 25% of the supply (62% of the 40% yes tally) bought after the result: no cancel any more
    let mover = holder(&mut t, &k, circ / 4);
    let m = t.veto(&k, &vote, &mover).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled);
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    // the spend goes through after its timelock
    t.env.warp(TL);
    t.spend(&k, &vote, dest).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&dest), 50 * PTS);
    let v = t.env.fetch::<Vote>(&vote);
    assert_eq!((v.veto_staked, v.veto_early), (circ / 4, 0));
}

#[test]
fn r3_5_a_veto_staked_while_the_vote_is_open_counts_twice_and_decides_at_execute() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    fee_fund(&mut t, &k, 1_000 * PTS);
    let circ = circulating(&mut t, &k);
    let creator = t.creator.insecure_clone();
    let fresh = t.env.funded();
    let dest = t.quote_account(&k, &fresh.pubkey(), 0);
    // --- a big early stake (25% x 2 = 50% > the 40% yes tally) cancels the vote at execution
    let vote = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &vote, 0, circ * 2 / 5);
    let early = holder(&mut t, &k, circ / 4);
    let m = t.veto(&k, &vote, &early).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(!events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled, "decided at execute_vote, not before");
    let v = t.env.fetch::<Vote>(&vote);
    assert_eq!((v.status, v.veto_early, v.veto_staked), (vote_status::OPEN, circ / 4, circ / 4));
    // the lock outlasts the vote and its timelock
    t.env.warp(600);
    expect_err(t.release_veto(&k, &vote, &early), e(CoinsError::VetoLocked), "locked through the vote");
    let m = t.execute(&vote).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(events::<onair_coins::VoteVetoed>(&m.logs).len(), 1);
    let v = t.env.fetch::<Vote>(&vote);
    assert_eq!((v.status, v.consumed), (vote_status::VETOED, true));
    expect_err(t.spend(&k, &vote, dest), e(CoinsError::VoteConsumed), "a vetoed vote cannot pay");
    expect_err(t.veto(&k, &vote, &early), e(CoinsError::NotVetoable), "vetoed already");
    t.env.warp(TL + 7 * DAY);
    t.release_veto(&k, &vote, &early).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.balance(&ata(&early.pubkey(), &k.base, &TOKEN_2022)), circ / 4);

    // --- a small early stake (10% x 2 = 20% < 40%) leaves the vote alive; a late one adds at weight 1: 20% + 21% > 40% cancels
    let vote2 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    cast_new(&mut t, &k, &vote2, 0, circ * 2 / 5);
    let small = holder(&mut t, &k, circ / 10);
    t.veto(&k, &vote2, &small).map_err(|e| e.meta.logs.join("\n")).unwrap();
    t.env.warp(600);
    t.execute(&vote2).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&vote2).status, vote_status::PASSED);
    let late = holder(&mut t, &k, circ * 21 / 100);
    let m = t.veto(&k, &vote2, &late).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert!(events::<onair_coins::VetoStaked>(&m.logs)[0].cancelled, "2 x 10% early + 21% late > the 40% yes tally");
    assert_eq!(t.env.fetch::<Vote>(&vote2).status, vote_status::VETOED);

    // --- an early stake below the floor, or on a vote that has ended, is refused
    let vote3 = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 50 * PTS, 0, 600, None).unwrap();
    let tiny = holder(&mut t, &k, circ / 200);
    expect_err(t.veto(&k, &vote3, &tiny), e(CoinsError::VetoTooSmall), "below the 1% floor");
    t.env.warp(600);
    let after = holder(&mut t, &k, circ / 10);
    expect_err(t.veto(&k, &vote3, &after), e(CoinsError::NotVetoable), "the vote ended and nobody executed it yet: wait for the result, then it is a late veto");
    // a signal vote is not a spend, open or not
    let sig = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 600, None).unwrap();
    let big = holder(&mut t, &k, circ / 10);
    expect_err(t.veto(&k, &sig, &big), e(CoinsError::NotVetoable), "not a spend vote");
}
