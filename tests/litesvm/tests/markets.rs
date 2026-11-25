//! onair_markets LiteSVM tests against the real pm-AMM program (sparkfun-labs/pm-amm built from
//! source) with a PDA as market authority and a custom mint (our PTS) as collateral.
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;
use perps_helpers::stack::h;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{InstructionData, ToAccountMetas};
use onair_markets::{status, FeesRouted, LiquidityCollected, MarketCreated, MarketLink, MarketResolved};
use solana_instruction::Instruction;
use solana_signer::Signer;

/// An account of an unrelated program: onair_proof reads no mode or timing from it (simulates a subject it
/// could not read when the verdict was written, to reach the consumers' backstops).
fn foreign_account() -> solana_account::Account {
    solana_account::Account { lamports: 1_000_000, data: vec![1u8; 8], owner: Pubkey::new_from_array([9u8; 32]), executable: false, rent_epoch: 0 }
}

fn resolve_ix(env: &Env, k: &MarketKeys, cranker: &Pubkey) -> Instruction {
    env.resolve_ix(k, cranker)
}

fn route_ix(env: &Env, k: &MarketKeys, cranker: &Pubkey, creator_token: Pubkey) -> Instruction {
    Instruction {
        program_id: onair_markets::ID,
        accounts: onair_markets::accounts::RouteFees {
            cranker: *cranker,
            link: k.link,
            authority: k.authority,
            fee_account: k.fees,
            creator_token,
            collateral_mint: env.pts_mint,
            ret: k.ret,
            oracle_vault: env.oracle_vault,
            allowance: allowance(&env.oracle_vault, &onair_markets::ID),
            oracle_treasury: env.oracle_treasury,
            grantee_auth: grantee(&onair_markets::ID),
            quorum_vaults_program: quorum_vaults::ID,
            system_program: system(),
            token_program: spl_token(),
        }
        .to_account_metas(None),
        data: onair_markets::instruction::RouteFees {}.data(),
    }
}

fn collect_ix(env: &Env, k: &MarketKeys, cranker: &Pubkey) -> Instruction {
    env.collect_ix(k, cranker)
}

fn create_ix(_env: &Env, k: &MarketKeys, signer: &Pubkey, end_ts: i64, mint: Pubkey) -> Instruction {
    Instruction {
        program_id: onair_markets::ID,
        accounts: onair_markets::accounts::CreateMarket {
            creator: *signer,
            core_creator: pda(&[onair_core::seeds::CREATOR, signer.as_ref()], &onair_core::ID),
            core_config: core_config(),
            link: k.link,
            authority: k.authority,
            pm_market: k.pm_market,
            collateral_mint: mint,
            yes_mint: k.yes_mint,
            no_mint: k.no_mint,
            pm_vault: k.pm_vault,
            yes_metadata: k.yes_meta,
            no_metadata: k.no_meta,
            fee_account: k.fees,
            stage: k.stage,
            token_metadata_program: pk(MPL_ID),
            pm_amm_program: pm_amm_id(),
            system_program: system(),
            token_program: spl_token(),
            rent: pk("SysvarRent111111111111111111111111111111111"),
            instructions: pk("Sysvar1nstructions1111111111111111111111111"),
        }
        .to_account_metas(None),
        data: onair_markets::instruction::CreateMarket {
            market_id: k.market_id,
            end_ts,
            name: "Claude wins this game".into(),
            initial_price_bps: 5000,
            kind: onair_markets::kind::STREAM,
            mode: 0,
            stream: Pubkey::new_unique(),
            segment: 1,
        }
        .data(),
    }
}

#[test]
fn create_market_with_pda_authority_and_pts_collateral() {
    let mut env = Env::new();
    let k = MarketKeys::derive(9_001);
    let end = env.now() + 900;
    let ix = create_ix(&env, &k, &env.creator.pubkey(), end, env.pts_mint);
    let c = env.creator.insecure_clone();
    // Audit PMP-1: a market is created and funded by the Oracle in one transaction.
    let dep = env.deposit_ix(&k, FIRST_DEPOSIT);
    let a = env.admin.insecure_clone();
    let alone = env.send(&[ix.clone()], &c, &[]);
    assert!(alone.is_err() && alone.unwrap_err().meta.logs.join("\n").contains("FundingMissing"), "an unfunded create_market must be refused");
    let meta = env.ok(&[ix, dep], &c, &[&a]);
    println!("create_market CU {}", meta.compute_units_consumed);
    let ev = events::<MarketCreated>(&meta.logs).pop().unwrap();
    assert_eq!((ev.pm_market, ev.end_ts, ev.kind), (k.pm_market, end, onair_markets::kind::STREAM));
    // pm-AMM accepted our PDA as authority and our PTS mint as collateral
    let m = env.pm_market(&k);
    assert_eq!(m.authority, k.authority);
    assert_eq!(m.collateral_mint, env.pts_mint);
    assert_eq!(m.end_ts, end);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.pm_market, link.creator, link.status, link.mode), (k.pm_market, env.creator.pubkey(), status::OPEN, 0));
    assert_eq!(link.fee_account, k.fees);
    // the authority PDA is a bare system account that stays rent-exempt
    let auth = env.svm.get_account(&k.authority).unwrap();
    assert_eq!(auth.owner, system());
    assert!(auth.data.is_empty() && auth.lamports > 0);
}

#[test]
fn create_market_guards() {
    let mut env = Env::new();
    let now = env.now();
    let c = env.creator.insecure_clone();
    // end must be more than 300 s out
    let k = MarketKeys::derive(9_002);
    let ix = create_ix(&env, &k, &c.pubkey(), now + 300, env.pts_mint);
    env.fails(&[ix], &c, &[], "EndTooSoon");
    // wrong mint for Play mode
    let other = Pubkey::new_unique();
    let ma = env.mint_auth.pubkey();
    env.set_mint(other, &ma, 6);
    let ix = create_ix(&env, &k, &c.pubkey(), now + 900, other);
    env.fails(&[ix], &c, &[], "WrongMint");
    // pm market address must match the id
    let mut k2 = MarketKeys::derive(9_003);
    k2.pm_market = MarketKeys::derive(9_004).pm_market;
    let k2 = MarketKeys { link: pda(&[onair_markets::seeds::LINK, k2.pm_market.as_ref()], &onair_markets::ID), ..k2 };
    let mut ix = create_ix(&env, &k2, &c.pubkey(), now + 900, env.pts_mint);
    // keep the instruction's market_id at 9_003 while the account is 9_004's
    ix.data = onair_markets::instruction::CreateMarket {
        market_id: 9_003,
        end_ts: now + 900,
        name: "x".into(),
        initial_price_bps: 5000,
        kind: 0,
        mode: 0,
        stream: Pubkey::new_unique(),
        segment: 0,
    }
    .data();
    env.fails(&[ix], &c, &[], "");
    // a wallet without a Creator account cannot create
    let (stranger, _) = env.user(0);
    let k3 = MarketKeys::derive(9_005);
    let ix = create_ix(&env, &k3, &stranger.pubkey(), now + 900, env.pts_mint);
    env.fails(&[ix], &stranger, &[], "AccountNotInitialized");
}

#[test]
fn oracle_liquidity_swaps_fees_resolve_and_collect() {
    let mut env = Env::new();
    let k = env.create_market(9_010, 1_200, 5000);
    // Oracle vault liquidity through the grantee draw, deposited by the market authority
    let meta = env.deposit(&k, 1_000 * UNIT);
    println!("deposit_liquidity CU {}", meta.compute_units_consumed);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.lp_deposited, 1_000 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.balance(&k.pm_vault), 1_000 * UNIT + FIRST_DEPOSIT);
    assert!(env.exists(&k.lp_position), "LP position belongs to the market authority");
    // only the admin may pull Oracle liquidity
    let (stranger, _) = env.user(0);
    let mut ix = env.deposit_ix(&k, UNIT);
    ix.accounts[0].pubkey = stranger.pubkey();
    env.fails(&[ix], &stranger, &[], "NotFunder");

    // traders swap on pm-AMM directly; the authority's 1% lands in our fee account
    let (t1, c1) = env.user(1_000 * UNIT);
    let (y1, n1) = env.trader_accounts(&t1.pubkey(), &k);
    let ix = env.swap_ix(&k, &t1.pubkey(), c1, y1, n1, true, 300 * UNIT);
    env.ok(&[ix], &t1, &[]);
    let (t2, c2) = env.user(1_000 * UNIT);
    let (y2, n2) = env.trader_accounts(&t2.pubkey(), &k);
    let ix = env.swap_ix(&k, &t2.pubkey(), c2, y2, n2, false, 100 * UNIT);
    env.ok(&[ix], &t2, &[]);
    assert_eq!(env.balance(&k.fees), 4 * UNIT, "1% of 400 volume");
    assert_eq!(env.balance(&env.dao_token.clone()), 4 * UNIT, "pm-AMM DAO keeps its half");

    // route: 0.5% creator, 0.5% Oracle vault
    let creator_token = env.token_account(&env.creator.pubkey(), 0);
    let ot0 = env.balance(&env.oracle_treasury.clone());
    let cr = env.keeper.insecure_clone();
    let meta = env.ok(&[route_ix(&env, &k, &cr.pubkey(), creator_token)], &cr, &[]);
    let ev = events::<FeesRouted>(&meta.logs).pop().unwrap();
    assert_eq!((ev.to_creator, ev.to_oracle), (2 * UNIT, 2 * UNIT));
    assert_eq!(env.balance(&creator_token), 2 * UNIT);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + 2 * UNIT);
    // creator share only to the creator's own token account
    let ix = env.swap_ix(&k, &t1.pubkey(), c1, y1, n1, true, 100 * UNIT);
    env.ok(&[ix], &t1, &[]);
    let wrong = env.token_account(&t1.pubkey(), 0);
    env.fails(&[route_ix(&env, &k, &cr.pubkey(), wrong)], &cr, &[], "WrongTokenAccount");

    // resolve needs a final verdict, and the verdict can only be written once the market ended (wave 1f)
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "AccountNotInitialized");
    let auth = env.creator.pubkey();
    let r = env.stack.settle_feed(&mut env.svm, &auth, &k.link, onair_proof::grade::FEED, 0, onair_proof::outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::SubjectNotReady));
    env.warp(1_201);
    env.set_verdict(k.link, onair_proof::outcome::YES, onair_proof::status::PROVISIONAL);
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "VerdictNotFinal");
    env.set_verdict(k.link, onair_proof::outcome::YES, onair_proof::status::FINAL);
    let ot_before_collect = env.balance(&env.oracle_treasury.clone());
    let meta = env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    println!("resolve CU {}", meta.compute_units_consumed);
    let ev = events::<MarketResolved>(&meta.logs).pop().unwrap();
    assert_eq!(ev.outcome, onair_proof::outcome::YES);
    let m = env.pm_market(&k);
    assert!(m.resolved);
    assert_eq!(m.winning_side, 1);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.status, status::RESOLVED);
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "NotOpen");

    // a YES holder claims on pm-AMM directly
    let yes_bal = env.balance(&y1);
    assert!(yes_bal > 0);

    // collect the Oracle LP position back: residuals + winnings, then repay the vault
    let meta = env.ok(&[collect_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    println!("collect_liquidity CU {}", meta.compute_units_consumed);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 1_000 * UNIT + FIRST_DEPOSIT);
    assert_eq!(ev.returned, ev.principal - ev.loss + ev.gain);
    assert!(ev.returned > 0);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot_before_collect + ev.returned);
    // everything returned went back to the Oracle treasury: repay closed the principal draw
    // (returned principal + written-off loss) and book_gain took the rest
    assert_eq!(env.balance(&k.ret), 0);
    let ov = env.oracle.state(&env.svm);
    assert_eq!(ov.outstanding, 0, "the market's draw is fully closed");
    env.check_vaults();
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.status, status::COLLECTED);
    // the pm-AMM vault still covers every outstanding winning token
    assert!(env.balance(&k.pm_vault) >= yes_bal);
}

#[test]
fn void_verdict_leaves_pm_amm_unresolved() {
    let mut env = Env::new();
    let k = env.create_market(9_020, 1_200, 5000);
    env.deposit(&k, 500 * UNIT);
    // A verdict, Void included, is written only once the market ended (wave 1f).
    env.warp(1_201);
    env.set_verdict(k.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    let cr = env.keeper.insecure_clone();
    // void leaves pm-AMM unresolved: holders redeem pairs on pm-AMM
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.outcome), (status::VOID, onair_proof::outcome::VOID));
    assert!(!env.pm_market(&k).resolved);
    // Finding 3 (reviewer test c): the Oracle principal comes back from a voided market.
    let ot0 = env.balance(&env.oracle_treasury.clone());
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 500 * UNIT + FIRST_DEPOSIT);
    assert!(ev.loss <= 1, "nothing traded: the whole principal is back, dust at most: {:?}", (ev.returned, ev.loss));
    assert_eq!(ev.returned, ev.principal - ev.loss + ev.gain);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + ev.returned);
    assert_eq!(env.balance(&k.ret), 0);
    assert_eq!(env.oracle.state(&env.svm).outstanding, 0, "the market's draw is fully closed");
    env.check_vaults();
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.status, status::COLLECTED);
    env.fails(&[collect_ix(&env, &k, &cr.pubkey())], &cr, &[], "NotResolved");
}

#[test]
fn void_market_after_trading_returns_oracle_funds() {
    let mut env = Env::new();
    let k = env.create_market(9_021, 400, 5000);
    env.deposit(&k, 800 * UNIT);
    let (t1, c1) = env.user(1_000 * UNIT);
    let (y1, n1) = env.trader_accounts(&t1.pubkey(), &k);
    let ix = env.swap_ix(&k, &t1.pubkey(), c1, y1, n1, true, 200 * UNIT);
    env.ok(&[ix], &t1, &[]);
    env.warp(401);
    env.set_verdict(k.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    let cr = env.keeper.insecure_clone();
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let ot0 = env.balance(&env.oracle_treasury.clone());
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 800 * UNIT + FIRST_DEPOSIT);
    assert!(ev.returned > 0);
    assert_eq!(ev.returned, ev.principal - ev.loss + ev.gain);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + ev.returned);
    assert_eq!(env.balance(&k.ret), 0, "nothing stranded in the return account");
    assert_eq!(env.oracle.state(&env.svm).outstanding, 0);
    env.check_vaults();
}

#[test]
fn no_verdict_resolves_no_side() {
    let mut env = Env::new();
    let k = env.create_market(9_030, 400, 3000);
    env.deposit(&k, 500 * UNIT);
    env.warp(401);
    env.set_verdict(k.link, onair_proof::outcome::NO, onair_proof::status::FINAL);
    let cr = env.keeper.insecure_clone();
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let m = env.pm_market(&k);
    assert!(m.resolved);
    assert_eq!(m.winning_side, 2);
    // nothing traded, so the LP gets its full principal back
    let meta = env.ok(&[collect_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 500 * UNIT + FIRST_DEPOSIT);
    assert!(ev.loss <= 3, "rounding dust at most: {:?}", (ev.returned, ev.loss));
}

// ------------------------------------------------------------------ wave 1d regressions

/// Wave 1e, item 1: onair_proof refuses a verdict under the market's wrong mode at write time (it reads
/// MarketLink.mode from the trailing subject account). Backstop, for one whose subject could not be read when
/// it was written: resolve waits while it can still be disputed (no early void that skips the window) and
/// voids only once it is FINAL; the Oracle principal then comes back.
#[test]
fn wrong_mode_verdict_is_refused_at_write_and_voids_the_market_only_once_final() {
    let mut env = Env::new();
    let k = env.create_market(9_101, 400, 5000);
    env.deposit(&k, 500 * UNIT);
    let raw = env.svm.get_account(&k.link).unwrap().data;
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(raw[onair_proof::params::MARKET_LINK_MODE_OFFSET], link.mode);
    assert_eq!(link.mode, 0);
    env.warp(401);
    let auth = env.creator.pubkey();
    let r = env.stack.settle_feed(&mut env.svm, &auth, &k.link, onair_proof::grade::FEED, 1, onair_proof::outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::BadMode));
    // Backstop: the link is unreadable while the verdict is written (simulated by an account of another program).
    let saved = env.svm.get_account(&k.link).unwrap();
    env.svm.set_account(k.link, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &k.link, onair_proof::grade::FEED, 1, onair_proof::outcome::YES, 0));
    env.svm.set_account(k.link, saved).unwrap();
    let cr = env.keeper.insecure_clone();
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "VerdictNotFinal");
    let v: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.link));
    assert_eq!(v.mode, 1);
    h::set_time(&mut env.svm, v.dispute_ends_at);
    h::ok(env.stack.finalize(&mut env.svm, &k.link));
    let meta = env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    assert_eq!(events::<MarketResolved>(&meta.logs).pop().unwrap().outcome, onair_proof::outcome::VOID);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.outcome), (status::VOID, onair_proof::outcome::VOID));
    assert!(!env.pm_market(&k).resolved);
    let meta = env.collect_void(&k, &cr);
    assert_eq!(events::<LiquidityCollected>(&meta.logs).pop().unwrap().principal, 500 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.oracle.state(&env.svm).outstanding, 0);
    env.check_vaults();
}

/// Market disputes: the bond is sized from the Oracle liquidity (onair_proof reads MarketLink.lp_deposited
/// at its pinned offset), and an overturned verdict, which carries the panel's outcome, resolves the market
/// (it used to need FINAL, which an overturned verdict never becomes).
#[test]
fn market_dispute_bond_from_liquidity_and_overturned_verdict_resolves() {
    use onair_proof::{outcome, panel_kind, status as vs};
    let mut env = Env::new();
    // The layout onair_proof reads raw.
    assert_eq!(onair_proof::MARKETS_PROGRAM_ID, onair_markets::ID);
    assert_eq!(&onair_proof::market_link_discriminator()[..], <MarketLink as anchor_lang::Discriminator>::DISCRIMINATOR);
    let k = env.create_market(9_102, 1_200, 5000);
    env.deposit(&k, 200 * UNIT);
    // Wave 1g item 3: the liquidity is the creator's exposure, so an overturn has a bond to slash.
    assert_eq!(env.core_creator().exposure[0], 200 * UNIT + FIRST_DEPOSIT);
    let raw = env.svm.get_account(&k.link).unwrap().data;
    let off = onair_proof::params::MARKET_LINK_LP_OFFSET;
    assert_eq!(u64::from_le_bytes(raw[off..off + 8].try_into().unwrap()), 200 * UNIT + FIRST_DEPOSIT);

    let rs: Vec<_> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let ck = env.creator.insecure_clone();
    h::bond(&mut env.svm, &ck, 0, 1_000 * UNIT);
    env.warp(1_201);
    env.set_verdict(k.link, outcome::YES, vs::PROVISIONAL);
    let auth = env.creator.pubkey();
    let pool0 = env.balance(&h::p::dispute_pool(0));
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &k.link, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let disp: onair_proof::Dispute = env.get_anchor(&h::p::dispute(&env.verdict_of(&k.link)));
    assert_eq!(disp.bond, 20 * UNIT + FIRST_DEPOSIT / 10, "10% of 200 liquidity");
    assert!(disp.market_subject);
    h::ok(env.stack.draw_panel(&mut env.svm, &k.link, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &k.link, panel_kind::DISPUTE, &rs, |_| outcome::NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &k.link, &auth, 0, &dtoken));
    let v: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.link));
    assert_eq!((v.status, v.outcome), (vs::OVERTURNED, outcome::NO));
    // Wave 1e item 4: the slash uses the same stake as the bond (the liquidity), not the 50-unit bond cap.
    assert_eq!(v.pot, 200 * UNIT + FIRST_DEPOSIT);
    let disp: onair_proof::Dispute = env.get_anchor(&h::p::dispute(&env.verdict_of(&k.link)));
    assert_eq!(disp.slashed, 200 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.core_creator().slashed[0], 200 * UNIT + FIRST_DEPOSIT, "taken from the creator bond");
    // Wave 1h item 4: nothing pays a market's wronged side from the dispute pool, so the whole slash goes to the
    // disputer (bond back plus 200) and none of it is stranded in the pool.
    assert_eq!(disp.reward, 200 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.balance(&dtoken), 100 * UNIT - 20 * UNIT + 20 * UNIT + 200 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.balance(&h::p::dispute_pool(0)), pool0, "nothing left in the dispute pool");
    let cr = env.keeper.insecure_clone();
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let m = env.pm_market(&k);
    assert!(m.resolved);
    assert_eq!(m.winning_side, 2);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.outcome), (status::RESOLVED, outcome::NO));
}

/// N4 / wave 1e item 3 on a market: a dispute nobody can hear lapses after LAPSE_SECS to VOID (the creator's
/// verdict does not win by default), the market voids so traders and the Oracle get their money back, and the
/// disputer gets the bond back.
#[test]
fn unheard_market_dispute_lapses_to_void() {
    use onair_proof::{outcome, status as vs};
    let mut env = Env::new();
    let k = env.create_market(9_103, 1_200, 5000);
    env.deposit(&k, 1_000 * UNIT);
    // A dispute opens only while a panel could be drawn (wave 1f); nobody draws one here.
    for _ in 0..3 {
        env.stack.resolver(&mut env.svm);
    }
    env.warp(1_201);
    env.set_verdict(k.link, outcome::YES, vs::PROVISIONAL);
    let auth = env.creator.pubkey();
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &k.link, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    let disp: onair_proof::Dispute = env.get_anchor(&h::p::dispute(&env.verdict_of(&k.link)));
    assert_eq!(disp.bond, 50 * UNIT, "10% of 1,000 liquidity, capped at 50");
    let cr = env.keeper.insecure_clone();
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "VerdictNotFinal");
    env.warp(onair_proof::params::LAPSE_SECS);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &k.link, &auth, 0, &dtoken));
    assert_eq!(env.balance(&dtoken), 100 * UNIT);
    let v: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.link));
    assert_eq!((v.status, v.outcome, v.original_outcome), (vs::FINAL, outcome::VOID, outcome::YES));
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.outcome), (status::VOID, outcome::VOID));
    assert!(!env.pm_market(&k).resolved);
    // Wave 1g: a lapse keeps VOID (a fair refund now), and the Oracle principal comes back after the window.
    let meta = env.collect_void(&k, &cr);
    assert_eq!(events::<LiquidityCollected>(&meta.logs).pop().unwrap().principal, 1_000 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.core_creator().exposure[0], 0);
    env.check_vaults();
}

// ------------------------------------------------------------------ wave 1f regressions

/// Wave 1f item 1: no verdict on a market before its end (onair_proof reads MarketLink.end_ts at its pinned
/// offset), nor on a market that does not exist yet (its link address is predictable). Backstop for an early
/// verdict that still lands: it never resolves the market, which voids once the verdict is FINAL.
#[test]
fn verdict_before_the_market_ends_or_exists_is_refused_and_an_early_one_voids() {
    let mut env = Env::new();
    let auth = env.creator.pubkey();
    // Not created yet: refused.
    let future = MarketKeys::derive(9_111);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &future.link, onair_proof::grade::FEED, 0, onair_proof::outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::WrongSubject));
    let k = env.create_market(9_111, 400, 5000);
    assert_eq!(k.link, future.link);
    env.deposit(&k, 500 * UNIT);
    let raw = env.svm.get_account(&k.link).unwrap().data;
    let link: MarketLink = env.get_anchor(&k.link);
    let o = onair_proof::params::MARKET_LINK_END_TS_OFFSET;
    assert_eq!(i64::from_le_bytes(raw[o..o + 8].try_into().unwrap()), link.end_ts);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &k.link, onair_proof::grade::FEED, 0, onair_proof::outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::SubjectNotReady));
    // Backstop: an early Yes lands while the link is unreadable (simulated).
    let saved = env.svm.get_account(&k.link).unwrap();
    env.svm.set_account(k.link, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &k.link, onair_proof::grade::FEED, 0, onair_proof::outcome::YES, 0));
    env.svm.set_account(k.link, saved).unwrap();
    let cr = env.keeper.insecure_clone();
    env.warp(401);
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "VerdictNotFinal");
    let v: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.link));
    assert!(v.settled_at < link.end_ts);
    h::set_time(&mut env.svm, v.dispute_ends_at.max(link.end_ts));
    h::ok(env.stack.finalize(&mut env.svm, &k.link));
    let meta = env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    assert_eq!(events::<MarketResolved>(&meta.logs).pop().unwrap().outcome, onair_proof::outcome::VOID);
    assert!(!env.pm_market(&k).resolved);
    let meta = env.collect_void(&k, &cr);
    assert_eq!(events::<LiquidityCollected>(&meta.logs).pop().unwrap().principal, 500 * UNIT + FIRST_DEPOSIT);
    env.check_vaults();
}

/// Wave 1f item 2: a Real-mode market opens only with the onair_proof ResolverRegistry passed (first trailing
/// account) holding at least REAL_MIN_RESOLVERS staked resolvers. Play mode is not gated.
#[test]
fn real_market_opens_only_with_enough_staked_resolvers() {
    use solana_instruction::AccountMeta;
    let mut env = Env::new();
    let c = env.creator.insecure_clone();
    let native = onair_core::constants::NATIVE_MINT;
    if !env.exists(&native) {
        let ma = env.mint_auth.pubkey();
        env.set_mint(native, &ma, 9);
    }
    let k = MarketKeys::derive(9_120);
    let end = env.now() + 900;
    let real_ix = |env: &Env, reg: Option<Pubkey>| {
        let mut ix = create_ix(env, &k, &c.pubkey(), end, native);
        let d = onair_markets::instruction::CreateMarket {
            market_id: k.market_id,
            end_ts: end,
            name: "Real market".into(),
            initial_price_bps: 5000,
            kind: onair_markets::kind::STREAM,
            mode: 1,
            stream: Pubkey::new_unique(),
            segment: 1,
        };
        ix.data = d.data();
        if let Some(r) = reg {
            ix.accounts.push(AccountMeta::new_readonly(r, false));
        }
        ix
    };
    env.fails(&[real_ix(&env, None)], &c, &[], "TooFewResolvers");
    env.fails(&[real_ix(&env, Some(h::p::registry()))], &c, &[], "TooFewResolvers");
    env.fails(&[real_ix(&env, Some(h::p::proof_config()))], &c, &[], "TooFewResolvers");
    // P1-01: Real markets open against the Real (wSOL-staked) resolver registry.
    for _ in 0..onair_proof::params::REAL_MIN_RESOLVERS - 1 {
        env.stack.resolver_real(&mut env.svm);
    }
    env.fails(&[real_ix(&env, Some(h::p::registry_real()))], &c, &[], "TooFewResolvers");
    env.stack.resolver_real(&mut env.svm);
    // With enough resolvers the registry check passes and the market then wants its Oracle deposit in the same
    // tx (audit PMP-1; the Real-mode Oracle vault is not set up in this suite, so only that refusal is reached).
    env.fails(&[real_ix(&env, Some(h::p::registry_real()))], &c, &[], "FundingMissing");
    // Play needs neither: every other market in this suite opens in Play with no registry passed.
}

// ------------------------------------------------------------------ wave 1g regressions

/// Wave 1g item 1: a void market is a fair refund for every holder. pm-AMM has no 50/50 resolution, so
/// onair_markets escrows the refund: each YES or NO handed in pays 0.5 (a one-sided holder included), the
/// Oracle's LP tokens and paired collateral are the float, and a refund the float cannot cover waits
/// (`RefundNotReady`, nothing moves). Liquidity is collected only after the refund window; pm-AMM is then
/// resolved to the side the escrow holds in excess, which the escrow claims (wave 1h), so a late holder of the
/// other side gets 0 and nothing is left stranded in pm-AMM or in the escrow.
#[test]
fn void_refunds_every_holder_half_and_strands_nothing() {
    use onair_proof::{outcome, status as vs};
    let mut env = Env::new();
    let k = env.create_market(9_201, 1_200, 5000);
    env.deposit(&k, 1_000 * UNIT);
    let mut holders = Vec::new();
    for (buy_yes, amount) in [(true, 300 * UNIT), (false, 100 * UNIT), (true, 50 * UNIT)] {
        let (t, c) = env.user(1_000 * UNIT);
        let (y, n) = env.trader_accounts(&t.pubkey(), &k);
        let ix = env.swap_ix(&k, &t.pubkey(), c, y, n, buy_yes, amount);
        env.ok(&[ix], &t, &[]);
        holders.push((t, c, y, n));
    }
    let (a, ca, ya, _) = &holders[0];
    let (b, cb, _, nb) = &holders[1];
    let (late, cl, yl, nl) = &holders[2];
    let (a, b, late) = (a.insecure_clone(), b.insecure_clone(), late.insecure_clone());
    let (ca, ya, cb, nb, cl, yl, nl) = (*ca, *ya, *cb, *nb, *cl, *yl, *nl);
    // No refund on an open market.
    let ix = env.refund_void_ix(&k, &a.pubkey(), Some(ya), None, ca, UNIT, 0);
    env.fails(&[ix], &a, &[], "NotResolved");
    env.warp(1_201);
    env.set_verdict(k.link, outcome::VOID, vs::FINAL);
    let cr = env.keeper.insecure_clone();
    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.void_at), (status::VOID, env.now()));
    let vault0 = env.balance(&k.pm_vault);
    let ot0 = env.balance(&env.oracle_treasury.clone());

    // The one-sided NO holder first, then the YES holder: half a unit for every token.
    let n_b = env.balance(&nb);
    assert!(n_b > 0);
    let before = env.balance(&cb);
    let meta = env.ok(&[env.refund_void_ix(&k, &b.pubkey(), None, Some(nb), cb, 0, n_b)], &b, &[]);
    println!("refund_void CU {}", meta.compute_units_consumed);
    let ev = events::<onair_markets::VoidRefunded>(&meta.logs).pop().unwrap();
    assert_eq!((ev.yes, ev.no, ev.payout), (0, n_b, n_b / 2));
    assert_eq!((env.balance(&cb), env.balance(&nb)), (before + n_b / 2, 0));
    let y_a = env.balance(&ya);
    let before = env.balance(&ca);
    env.ok(&[env.refund_void_ix(&k, &a.pubkey(), Some(ya), None, ca, y_a, 0)], &a, &[]);
    assert_eq!((env.balance(&ca), env.balance(&ya)), (before + y_a / 2, 0));
    // A refund the escrow cannot cover waits and moves nothing (tokens it could never pair, simulated).
    let fake = Pubkey::new_unique();
    env.set_token(fake, &k.no_mint, &b.pubkey(), 100_000 * UNIT);
    let cb0 = env.balance(&cb);
    let ix = env.refund_void_ix(&k, &b.pubkey(), None, Some(fake), cb, 0, 100_000 * UNIT);
    env.fails(&[ix], &b, &[], "RefundNotReady");
    assert_eq!((env.balance(&fake), env.balance(&cb)), (100_000 * UNIT, cb0));
    env.svm.set_account(fake, solana_account::Account::default()).unwrap();
    // Only the market's own mints and vault (a wrong vault, here the stage, is refused).
    let mut ix = env.refund_void_ix(&k, &a.pubkey(), Some(ya), None, ca, 2, 0);
    ix.accounts[7].pubkey = k.stage;
    env.fails(&[ix], &a, &[], "WrongTokenAccount");

    // The late holder skips the window: collect waits for it, then pm-AMM resolves to the escrow's excess side
    // (NO: the escrow holds everything but the late holder's YES) and the escrow claims it (wave 1h).
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 1_000 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + ev.returned);
    assert_eq!((env.balance(&k.stage), env.balance(&k.ret)), (0, 0), "nothing left in the escrow's collateral");
    assert_eq!((tokens(&env, &k.lp_yes), tokens(&env, &k.lp_no)), (0, 0), "the escrow claimed and burned its tokens");
    assert_eq!(env.oracle.state(&env.svm).outstanding, 0);
    let m = env.pm_market(&k);
    assert!(m.resolved);
    assert_eq!(m.winning_side, 2, "the escrow's excess side wins");
    // The late YES holder skipped the window: its claim pays nothing.
    let before = env.balance(&cl);
    env.ok(&[env.claim_ix(&k, &late.pubkey(), yl, nl, cl)], &late, &[]);
    assert_eq!(env.balance(&cl), before);
    let dust = env.balance(&k.pm_vault);
    assert!(dust <= 2, "nothing but rounding dust left in pm-AMM: {dust}");
    // Conservation: everything pm-AMM held at the void went to the refunds or back to the Oracle.
    let paid = n_b / 2 + y_a / 2;
    assert_eq!(vault0, paid + ev.returned + dust, "{:?}", (vault0, paid, ev.returned));
    env.check_vaults();
    // The creator's exposure was held until the collect, then released.
    assert_eq!(env.core_creator().exposure[0], 0);
}

/// Wave 1g item 3: a market rides on its creator's onair_core bond like a call does. The Oracle liquidity is
/// added to the creator's exposure at deposit (refused over the bond's cap) and released at collect, so an
/// overturned verdict has a bond to slash. A market nobody resolves voids permissionlessly
/// `MARKET_STALE_SECS` after its end (only with no verdict at all) and refunds like any void market.
#[test]
fn market_exposure_rides_on_the_creator_bond_and_a_stale_market_voids() {
    let mut env = Env::new();
    let k = env.create_market(9_202, 1_200, 5000);
    let cap_bps = 8_000u64;
    env.set_creator_bond(1_000 * UNIT);
    let ix = env.deposit_ix(&k, 1_000 * UNIT * cap_bps / 10_000 + 1);
    let adm = env.admin.insecure_clone();
    env.fails(&[ix], &adm, &[], "ExposureCapExceeded");
    env.deposit(&k, 500 * UNIT);
    assert_eq!(env.core_creator().exposure[0], 500 * UNIT + FIRST_DEPOSIT);
    let (t, c) = env.user(1_000 * UNIT);
    let (y, n) = env.trader_accounts(&t.pubkey(), &k);
    let ix = env.swap_ix(&k, &t.pubkey(), c, y, n, true, 100 * UNIT);
    env.ok(&[ix], &t, &[]);

    let cr = env.keeper.insecure_clone();
    env.warp(1_201);
    env.fails(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[], "NotStale");
    let link: MarketLink = env.get_anchor(&k.link);
    let now = env.now();
    env.warp(link.end_ts + onair_markets::MARKET_STALE_SECS - 1 - now);
    env.fails(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[], "NotStale");
    env.warp(1);
    // Any verdict, even a provisional one, goes through resolve instead. (P1-02: this late only a VOID verdict can still be written.)
    let saved = env.svm.clone();
    env.set_verdict(k.link, onair_proof::outcome::VOID, onair_proof::status::PROVISIONAL);
    env.fails(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[], "VerdictInFlight");
    env.svm = saved;
    // The verdict address is checked.
    let mut ix = env.void_stale_ix(&k, &cr.pubkey());
    ix.accounts[2].pubkey = Pubkey::new_unique();
    env.fails(&[ix], &cr, &[], "WrongVerdict");
    let meta = env.ok(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[]);
    assert_eq!(events::<MarketResolved>(&meta.logs).pop().unwrap().outcome, onair_proof::outcome::VOID);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!((link.status, link.outcome, link.void_at), (status::VOID, onair_proof::outcome::VOID, env.now()));
    env.fails(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[], "NotOpen");
    // A verdict written later can no longer resolve it.
    env.set_verdict(k.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "NotOpen");
    // The holder refunds at 0.5; the window runs from the void, not the end.
    let yes = env.balance(&y);
    let before = env.balance(&c);
    env.ok(&[env.refund_void_ix(&k, &t.pubkey(), Some(y), None, c, yes, 0)], &t, &[]);
    assert_eq!(env.balance(&c), before + yes / 2);
    assert_eq!(link.refund_ends_at().unwrap(), link.void_at + onair_markets::VOID_REFUND_SECS);
    assert_eq!(env.core_creator().exposure[0], 500 * UNIT + FIRST_DEPOSIT, "held while refunds are open");
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 500 * UNIT + FIRST_DEPOSIT);
    assert_eq!(env.core_creator().exposure[0], 0);
    assert!(env.balance(&k.pm_vault) <= 2, "nothing but rounding dust left in pm-AMM");
    env.check_vaults();
}

// ------------------------------------------------------------------ wave 1h regressions

/// A holder in the void tests: wallet, collateral, YES and NO accounts, and collateral spent so far.
struct Holder {
    kp: solana_keypair::Keypair,
    coll: Pubkey,
    yes: Pubkey,
    no: Pubkey,
    start: u64,
}

fn holder(env: &mut Env, k: &MarketKeys, funds: u64) -> Holder {
    let (kp, coll) = env.user(funds);
    let (yes, no) = env.trader_accounts(&kp.pubkey(), k);
    Holder { kp, coll, yes, no, start: funds }
}

/// Net collateral result of a holder (what it holds now minus what it started with).
fn net(env: &Env, h: &Holder) -> i128 {
    env.balance(&h.coll) as i128 - h.start as i128
}

fn tokens(env: &Env, a: &Pubkey) -> u64 {
    env.svm.get_account(a).filter(|x| x.data.len() >= 72).map(|_| env.balance(a)).unwrap_or(0)
}

fn buy(env: &mut Env, k: &MarketKeys, h: &Holder, yes: bool, amount: u64) {
    let ix = env.swap_ix(k, &h.kp.pubkey(), h.coll, h.yes, h.no, yes, amount);
    env.ok(&[ix], &h.kp, &[]);
}

/// Refund `yes` / `no`; Some(payout) when it went through.
fn try_refund(env: &mut Env, k: &MarketKeys, h: &Holder, yes: u64, no: u64) -> Option<u64> {
    if yes + no == 0 {
        return None;
    }
    let before = env.balance(&h.coll);
    let ix = env.refund_void_ix(k, &h.kp.pubkey(), (yes > 0).then_some(h.yes), (no > 0).then_some(h.no), h.coll, yes, no);
    env.send(&[ix], &h.kp, &[]).ok().map(|_| env.balance(&h.coll) - before)
}

/// The Oracle's LP tokens at the void (YES + NO), measured on a copy of the chain: a 1-token refund withdraws the
/// LP into the escrow and redeems every pair into the stage, so LP = escrow tokens - 1 + 2 x stage.
fn lp_tokens_at_void(env: &mut Env, k: &MarketKeys, h: &Holder) -> u64 {
    let saved = env.svm.clone();
    let stage0 = env.balance(&k.stage);
    assert_eq!(tokens(env, &k.lp_yes) + tokens(env, &k.lp_no), 0, "measured before any refund");
    let ix = env.refund_void_ix(k, &h.kp.pubkey(), Some(h.yes), None, h.coll, 1, 0);
    env.ok(&[ix], &h.kp, &[]);
    let lp = env.balance(&k.lp_yes) + env.balance(&k.lp_no) - 1 + 2 * (env.balance(&k.stage) - stage0);
    env.svm = saved;
    lp
}

/// Wave 1h item 1, the reviewer's drain: buy about equal YES and NO, let the market void with no verdict
/// (void_stale), refund one side until the escrow refuses, wait out the window and claim the other side.
/// It used to resolve against the escrow's excess, so the Oracle got 0 of 1,000 and the attacker netted +960.
/// Now the escrow's excess side wins and the escrow claims it, so every refunded token is worth at least the
/// 0.5 it was paid and the attacker loses.
#[test]
fn void_drain_by_one_sided_refunds_loses_money() {
    let mut env = Env::new();
    let k = env.create_market(9_210, 1_200, 5000);
    env.deposit(&k, 1_000 * UNIT);
    let a = holder(&mut env, &k, 10_000 * UNIT);
    buy(&mut env, &k, &a, true, 500 * UNIT);
    buy(&mut env, &k, &a, false, 500 * UNIT);
    let link: MarketLink = env.get_anchor(&k.link);
    let now = env.now();
    env.warp(link.end_ts + onair_markets::MARKET_STALE_SECS - now);
    let cr = env.keeper.insecure_clone();
    env.ok(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[]);
    let vault0 = env.balance(&k.pm_vault);
    let lp = lp_tokens_at_void(&mut env, &k, &a);
    // Refund YES in shrinking chunks until the escrow refuses.
    let mut refunded = 0;
    let mut chunk = tokens(&env, &a.yes);
    while chunk > 0 {
        let left = tokens(&env, &a.yes);
        if left == 0 {
            break;
        }
        match try_refund(&mut env, &k, &a, chunk.min(left), 0) {
            Some(p) => refunded += p,
            None => chunk /= 2,
        }
    }
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    let m = env.pm_market(&k);
    let _ = env.send(&[env.claim_ix(&k, &a.kp.pubkey(), a.yes, a.no, a.coll)], &a.kp, &[]);
    let residue = env.balance(&k.pm_vault);
    println!(
        "attacker net {} refunds {} oracle back {} of 1000 (lp tokens {lp}) winning side {} residue {residue}",
        net(&env, &a), refunded, ev.returned, m.winning_side
    );
    assert!(net(&env, &a) < 0, "the drain loses money now: {}", net(&env, &a));
    assert!(ev.returned >= lp / 2, "the Oracle keeps at least half a unit per LP token: {} vs {}", ev.returned, lp / 2);
    assert!(ev.returned > 900 * UNIT, "the Oracle is not drained: {}", ev.returned);
    assert!(residue <= 4);
    assert_eq!(vault0, (env.balance(&a.coll) as i128 - (a.start as i128 - 1_000 * UNIT as i128)) as u64 + ev.returned + residue);
    env.check_vaults();
}

/// Wave 1h item 1, the general bound: random swaps before the end, a void (verdict or stale), random refunds in
/// any order and mix (one-sided, partial, after a refusal), the collect, then every late holder claims. Always:
/// nothing is created or stranded (what pm-AMM held at the void = refunds + claims + what the Oracle got back,
/// up to rounding dust); the Oracle gets back at least half a unit per LP token it held at the void, so refunds
/// and claims together never pay more than the LP deposited plus fees; and an attacker trading alone (equal
/// YES and NO, any refund pattern) never ends up ahead.
#[test]
fn void_payouts_never_exceed_the_deposit_plus_fees() {
    let mut seed: u64 = 0x1f2e3d4c5b6a7988;
    let mut rnd = move |n: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    for case in 0..10u64 {
        let mut env = Env::new();
        let k = env.create_market(9_300 + case, 1_200, 5000);
        env.deposit(&k, 1_000 * UNIT);
        let alone = case % 3 == 0;
        let n = if alone { 1 } else { 3 };
        let hs: Vec<Holder> = (0..n).map(|_| holder(&mut env, &k, 10_000 * UNIT)).collect();
        // The first holder trades both sides equally; the others pick a side.
        for step in 0..(2 + rnd(4)) {
            let i = if step == 0 { 0 } else { rnd(n as u64) as usize };
            let amount = (10 + rnd(300)) * UNIT;
            if i == 0 {
                buy(&mut env, &k, &hs[0], true, amount);
                buy(&mut env, &k, &hs[0], false, amount);
            } else {
                let side = rnd(2) == 0;
                buy(&mut env, &k, &hs[i], side, amount);
            }
        }
        let cr = env.keeper.insecure_clone();
        let link: MarketLink = env.get_anchor(&k.link);
        if case % 2 == 0 {
            let now = env.now();
            env.warp(link.end_ts + onair_markets::MARKET_STALE_SECS - now);
            env.ok(&[env.void_stale_ix(&k, &cr.pubkey())], &cr, &[]);
        } else {
            let now = env.now();
            env.warp(link.end_ts - now + 1);
            env.set_verdict(k.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
            env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
        }
        // No trading after the end.
        let ix = env.swap_ix(&k, &hs[0].kp.pubkey(), hs[0].coll, hs[0].yes, hs[0].no, true, UNIT);
        assert!(env.send(&[ix], &hs[0].kp, &[]).is_err());
        let vault0 = env.balance(&k.pm_vault);
        let probe = hs.iter().position(|h| tokens(&env, &h.yes) > 1).unwrap();
        let lp = lp_tokens_at_void(&mut env, &k, &hs[probe]);
        let mut refunds = 0u64;
        for _ in 0..12 {
            let h = &hs[rnd(n as u64) as usize];
            let (y, no) = (tokens(&env, &h.yes), tokens(&env, &h.no));
            let (ry, rn) = match rnd(4) {
                0 => (y, 0),
                1 => (0, no),
                2 => (y / 2, no / 3),
                _ => (rnd(y + 1), rnd(no + 1)),
            };
            if let Some(p) = try_refund(&mut env, &k, h, ry, rn) {
                assert_eq!(p, (ry + rn) / 2, "a refund pays exactly half a unit per token");
                refunds += p;
            }
        }
        let meta = env.collect_void(&k, &cr);
        let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
        let mut claims = 0u64;
        for h in &hs {
            if tokens(&env, &h.yes) + tokens(&env, &h.no) > 0 {
                let before = env.balance(&h.coll);
                env.ok(&[env.claim_ix(&k, &h.kp.pubkey(), h.yes, h.no, h.coll)], &h.kp, &[]);
                claims += env.balance(&h.coll) - before;
            }
        }
        let residue = env.balance(&k.pm_vault) + env.balance(&k.stage);
        println!("case {case}: vault {vault0} refunds {refunds} claims {claims} oracle {} lp/2 {} residue {residue}", ev.returned, lp / 2);
        assert!(residue <= 4, "nothing stranded: {residue}");
        assert_eq!(vault0, refunds + claims + ev.returned + residue, "case {case}: conservation");
        assert!(ev.returned >= lp / 2, "case {case}: the Oracle keeps half a unit per LP token: {} vs {}", ev.returned, lp / 2);
        assert!(ev.returned >= 1_000 * UNIT, "case {case}: the Oracle gets its deposit back: {}", ev.returned);
        if alone {
            assert!(net(&env, &hs[0]) <= 0, "case {case}: an attacker alone never ends up ahead: {}", net(&env, &hs[0]));
        }
        env.check_vaults();
    }
}
