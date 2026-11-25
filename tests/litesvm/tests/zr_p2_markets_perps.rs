//! Zero-residual round, package P2 (onair_markets + onair_perps): P2-03 close_with_limit, P2-04 seed floor and cap,
//! P2-05 per-market Tempo draw cap, P2-06 void winner from counted refunds, P2-07 5 minute cut grace with partial
//! weight, P2-08 seed-skew fee, P2-09 a creator launches and funds a market without the admin co-sign.
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{InstructionData, ToAccountMetas};
use onair_markets::{LiquidityCollected, MarketLink};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

const LONG: u8 = 0;

/// One keeper tick at a flat 50% pool.
fn hold(env: &mut Env, k: &PerpKeys) {
    env.set_pm_z(&k.m, 0);
    env.poke(k);
}

fn creator_pda(w: &Pubkey) -> Pubkey {
    pda(&[onair_core::seeds::CREATOR, w.as_ref()], &onair_core::ID)
}

/// A registered non-house creator with `bond` PTS posted, a PTS account and some SOL.
fn plain_creator(env: &mut Env, bond: u64, pts: u64) -> (Keypair, Pubkey) {
    let c = env.stack.creator(&mut env.svm, false, bond);
    env.svm.airdrop(&c.pubkey(), 10_000_000_000).unwrap();
    let t = env.token_account(&c.pubkey(), pts);
    (c, t)
}

/// create_market signed by the plain creator `who`.
fn create_as(env: &Env, k: &MarketKeys, id: u64, secs: i64, price: u16, who: &Pubkey) -> Instruction {
    let mut ix = env.create_market_ix(k, id, secs, price);
    ix.accounts[0].pubkey = *who;
    ix.accounts[1].pubkey = creator_pda(who);
    ix
}

fn spl_transfer(from: Pubkey, to: Pubkey, owner: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: spl_token(),
        accounts: vec![AccountMeta::new(from, false), AccountMeta::new(to, false), AccountMeta::new_readonly(*owner, true)],
        data,
    }
}

// ---------------------------------------------------------------------------------------------------- P2-09

/// P2-09: a creator creates and funds a market alone (no admin signature), within the bounds: the allowance, the
/// per-market creator seed cap and the creator's bond exposure. The admin path still works.
#[test]
fn p2_09_creator_creates_and_funds_a_market_alone() {
    let mut env = Env::new();
    let (c, _t) = plain_creator(&mut env, 1_000_000 * UNIT, 0);
    let k = MarketKeys::derive(41_001);
    let create = create_as(&env, &k, 41_001, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), 1_000 * UNIT, None);
    env.ok(&[create, dep], &c, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.lp_deposited, 1_000 * UNIT);
    assert_eq!(link.creator, c.pubkey());
    let cc: onair_core::Creator = env.get_anchor(&creator_pda(&c.pubkey()));
    assert_eq!(cc.exposure[0], 1_000 * UNIT, "the creator's bond carries the Oracle liquidity");
    assert_eq!(env.oracle.state(&env.svm).outstanding, 1_000 * UNIT);
    env.check_vaults();

    // unfunded: create_market alone is refused
    let k2 = MarketKeys::derive(41_002);
    let create = create_as(&env, &k2, 41_002, 1_200, 5000, &c.pubkey());
    env.fails(&[create], &c, &[], "FundingMissing");

    // over the creator seed cap: refused (the draw itself would fit the allowance and the bond)
    let k3 = MarketKeys::derive(41_003);
    let over = onair_markets::MAX_CREATOR_SEED + 1;
    let create = create_as(&env, &k3, 41_003, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k3, &c.pubkey(), &c.pubkey(), over, None);
    env.fails(&[create.clone(), dep], &c, &[], "SeedOverCap");
    // exactly the cap is fine
    let dep = env.deposit_ix_as(&k3, &c.pubkey(), &c.pubkey(), onair_markets::MAX_CREATOR_SEED, None);
    env.ok(&[create, dep], &c, &[]);
    // and the cap is per market, cumulative: a top-up past it is refused too
    let dep = env.deposit_ix_as(&k3, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.fails(&[dep], &c, &[], "SeedOverCap");
    // ... while the admin tops it up (the admin path is not capped by the creator limit)
    let adm = env.admin.insecure_clone();
    let dep = env.deposit_ix_as(&k3, &adm.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[dep], &adm, &[]);

    // a third wallet may not fund someone else's market
    let (other, _) = plain_creator(&mut env, 0, 0);
    let dep = env.deposit_ix_as(&k, &other.pubkey(), &c.pubkey(), UNIT, None);
    env.fails(&[dep], &other, &[], "NotFunder");

    // the bond still bounds it: a creator with a small bond cannot draw past its exposure cap
    let (poor, _) = plain_creator(&mut env, 10 * UNIT, 0);
    let k4 = MarketKeys::derive(41_004);
    let create = create_as(&env, &k4, 41_004, 1_200, 5000, &poor.pubkey());
    let dep = env.deposit_ix_as(&k4, &poor.pubkey(), &poor.pubkey(), 1_000 * UNIT, None);
    env.fails(&[create, dep], &poor, &[], "ExposureCapExceeded");

    // the admin path (house creator) still works unchanged
    let k5 = env.create_market_funded(41_005, 1_200, 5000, 20_000 * UNIT);
    assert_eq!(env.get_anchor::<MarketLink>(&k5.link).lp_deposited, 20_000 * UNIT);
    env.check_vaults();
}

/// P2-09: the draw stays bounded by the allowance's max_per_draw even for a creator within the seed cap.
#[test]
fn p2_09_creator_draw_is_bounded_by_the_allowance() {
    let mut env = Env::new();
    // shrink the Oracle allowance: max_per_draw 500 PTS
    let key = env.oracle.allowance(&onair_markets::ID);
    let mut a: quorum_vaults::Allowance = env.get_anchor(&key);
    a.max_per_draw = 500 * UNIT;
    let space = env.svm.get_account(&key).unwrap().data.len();
    env.set_anchor(key, quorum_vaults::ID, &a, space);
    let (c, _t) = plain_creator(&mut env, 1_000_000 * UNIT, 0);
    let k = MarketKeys::derive(41_010);
    let create = create_as(&env, &k, 41_010, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), 501 * UNIT, None);
    env.fails(&[create.clone(), dep], &c, &[], "OverMaxDraw");
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), 500 * UNIT, None);
    env.ok(&[create, dep], &c, &[]);
}

// ---------------------------------------------------------------------------------------------------- P2-04

/// P2-04: the seed floor is one whole unit of the mode's mint (a PTS in Play, 0.01 SOL in Real).
#[test]
fn p2_04_seed_floor_is_a_whole_unit() {
    assert_eq!(onair_markets::MIN_SEED, UNIT);
    assert_eq!(onair_markets::min_seed(0), UNIT);
    assert_eq!(onair_markets::min_seed(1), 10_000_000);
    assert_eq!(onair_markets::max_creator_seed(0), 10_000 * UNIT);
    assert_eq!(onair_markets::max_creator_seed(1), 5_000_000_000);
    let mut env = Env::new();
    let k = MarketKeys::derive(41_020);
    let create = env.create_market_ix(&k, 41_020, 1_200, 5000);
    let dust = env.deposit_ix(&k, UNIT - 1);
    let c = env.creator.insecure_clone();
    let a = env.admin.insecure_clone();
    env.fails(&[create.clone(), dust], &c, &[&a], "FundingMissing");
    let ok = env.deposit_ix(&k, UNIT);
    env.ok(&[create, ok], &c, &[&a]);
}

// ---------------------------------------------------------------------------------------------------- P2-08

/// What the Oracle loses on a seed priced at `price_bps` when an accomplice buys the pool back to 50%: the average,
/// over a YES and a NO outcome, of the liquidity collected, against the 50% control.
fn oracle_avg_return(id: u64, price_bps: u16, attack: bool) -> (u64, i128) {
    let mut env = Env::new();
    let k = env.create_market_funded(id, 1_200, price_bps, 1_000 * UNIT);
    let (att, coll) = env.user(5_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    let c0 = env.balance(&coll);
    if attack {
        for _ in 0..300 {
            let spot = onair_perps::live_spot_ppm(&env.pm_market(&k), env.now()).unwrap();
            let done = if price_bps < 5_000 { spot >= 500_000 } else { spot <= 500_000 };
            if done {
                break;
            }
            let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, price_bps < 5_000, 10 * UNIT);
            env.ok(&[ix], &att, &[]);
        }
    }
    let (yb, nb) = (env.balance(&ay), env.balance(&an));
    let spent = (c0 - env.balance(&coll)) as i128;
    // the accomplice's expected value at a fair 50/50 prior: half of its tokens, minus what it paid
    let ev = (yb as i128 + nb as i128) / 2 - spent;
    let mut total = 0u64;
    for outcome in [onair_proof::outcome::YES, onair_proof::outcome::NO] {
        let saved = env.svm.clone();
        env.warp(1_201);
        env.set_verdict(k.link, outcome, onair_proof::status::FINAL);
        let cr = env.keeper.insecure_clone();
        let ix = env.resolve_ix(&k, &cr.pubkey());
        env.ok(&[ix], &cr, &[]);
        let ix = env.collect_ix(&k, &cr.pubkey());
        let meta = env.ok(&[ix], &cr, &[]);
        total += events::<LiquidityCollected>(&meta.logs).pop().unwrap().returned;
        env.svm = saved;
    }
    (total / 2, ev)
}

/// P2-08: the seed-skew fee covers what an accomplice can take from the Oracle at the band edge, measured on the
/// real pm-AMM; it is zero at 50% and rises with the square of the skew.
#[test]
fn p2_08_skew_fee_covers_the_measured_oracle_cost() {
    let seed = 1_000 * UNIT;
    assert_eq!(onair_markets::skew_fee(seed, 5000), 0);
    let f55 = onair_markets::skew_fee(seed, 5500);
    let f45 = onair_markets::skew_fee(seed, 4500);
    let f525 = onair_markets::skew_fee(seed, 5250);
    assert_eq!(f55, f45, "symmetric");
    assert_eq!(f55, 7_000_000, "0.7% of 1000 PTS at the band edge");
    assert_eq!(f525, f55 / 4, "quadratic in the skew");
    let (ctl, _) = oracle_avg_return(41_030, 5000, false);
    for (id, bps) in [(41_031u64, 5500u16), (41_032, 4500)] {
        let (atk, ev) = oracle_avg_return(id, bps, true);
        let oracle_cost = ctl as i128 - atk as i128;
        let fee = onair_markets::skew_fee(seed, bps) as i128;
        println!("seed {bps} bps: oracle return {atk} vs control {ctl} (cost {oracle_cost}), accomplice EV {ev}, fee {fee}");
        assert!(fee >= oracle_cost, "the fee {fee} must cover the Oracle's cost {oracle_cost} at {bps} bps");
        assert!(ev - fee <= 0, "the accomplice attack nets {} after the creator's fee at {bps} bps", ev - fee);
    }
}

/// P2-08: a non-house creator's market opened at 55% charges the skew fee on the first deposit (into the stage, so it
/// reaches the Oracle vault at collection); at 50% nothing is charged; without the fee account the deposit is refused.
#[test]
fn p2_08_first_deposit_charges_the_skew_fee_to_the_creator() {
    let mut env = Env::new();
    let (c, t) = plain_creator(&mut env, 1_000_000 * UNIT, 100 * UNIT);
    let seed = 1_000 * UNIT;
    let fee = onair_markets::skew_fee(seed, 5500);
    assert!(fee > 0 && fee < 100 * UNIT);
    // no fee account: refused
    let k = MarketKeys::derive(41_040);
    let create = create_as(&env, &k, 41_040, 1_200, 5500, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), seed, None);
    env.fails(&[create.clone(), dep], &c, &[], "SkewFeeMissing");
    // with it: the fee leaves the creator and sits in the stage next to the seed's pool deposit
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), seed, Some(t));
    env.ok(&[create, dep], &c, &[]);
    assert_eq!(env.balance(&t), 100 * UNIT - fee);
    assert_eq!(env.balance(&k.stage), fee);
    // P2-08 / NF-1: a second deposit is charged too (on its own amount, at the live pool price), not just the first
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.fails(&[dep], &c, &[], "SkewFeeMissing");
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, Some(t));
    env.ok(&[dep], &c, &[]);
    let fee2 = 100 * UNIT - fee - env.balance(&t);
    assert!(fee2 > 0 && fee2 <= onair_markets::skew_fee(UNIT, 5_500), "fee on the 1 PTS top-up: {fee2}");
    // at 50% no account is needed and nothing is charged
    let k2 = MarketKeys::derive(41_041);
    let create = create_as(&env, &k2, 41_041, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k2, &c.pubkey(), &c.pubkey(), seed, None);
    env.ok(&[create, dep], &c, &[]);
    assert_eq!(env.balance(&t), 100 * UNIT - fee - fee2);
    // the fee comes home with the liquidity: a market that voids returns the stage to the Oracle vault
    env.warp(1_201);
    let link: MarketLink = env.get_anchor(&k.link);
    assert_eq!(link.seed_price_bps, 5500);
    let cr = env.keeper.insecure_clone();
    // (the verdict is written under the market creator; resolve_ix uses the house verdict address, so rewrite it)
    let verdict = env.stack.make_verdict(&mut env.svm, &mut env.resolvers, &c.pubkey(), &k.link, 0, onair_proof::outcome::YES, onair_proof::status::FINAL);
    let mut rix = env.resolve_ix(&k, &cr.pubkey());
    rix.accounts[4].pubkey = verdict;
    env.ok(&[rix], &cr, &[]);
    let ot0 = env.balance(&env.oracle_treasury.clone());
    let mut cix = env.collect_ix(&k, &cr.pubkey());
    let house = creator_pda(&env.creator.pubkey());
    for a in cix.accounts.iter_mut() {
        if a.pubkey == house {
            a.pubkey = creator_pda(&c.pubkey());
        }
    }
    let meta = env.ok(&[cix], &cr, &[]);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    assert!(ev.returned >= fee + fee2, "the skew fee is part of what comes back to the Oracle");
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + ev.returned);
    env.check_vaults();
}

// ---------------------------------------------------------------------------------------------------- NF-1

/// Pushes the pool price with an accomplice's swaps (buy YES raises it) until the live spot reaches `target_ppm`.
fn push_to(env: &mut Env, k: &MarketKeys, att: &Keypair, coll: Pubkey, ay: Pubkey, an: Pubkey, target_ppm: u64, step: u64) {
    for _ in 0..400 {
        let spot = onair_perps::live_spot_ppm(&env.pm_market(k), env.now()).unwrap();
        if spot >= target_ppm {
            return;
        }
        let ix = env.swap_ix(k, &att.pubkey(), coll, ay, an, true, step);
        env.ok(&[ix], att, &[]);
    }
    panic!("could not push the pool to {target_ppm}");
}

/// NF-1 (P2-09 follow-up): a creator opens a market with a 1 PTS seed at 50%, an accomplice pushes the shallow pool far
/// from 50%, and the creator then tops it up with the Oracle's money. pm-AMM deposits at the current price, so the
/// accomplice would take the added liquidity back out by trading the price home. The top-up is now refused outside the
/// seed band, so the attack cannot start.
#[test]
fn nf1_late_top_up_with_the_pool_pushed_away_from_the_band_is_refused() {
    let mut env = Env::new();
    let (c, t) = plain_creator(&mut env, 1_000_000 * UNIT, 1_000 * UNIT);
    let k = MarketKeys::derive(41_060);
    let create = create_as(&env, &k, 41_060, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[create, dep], &c, &[]);
    let (att, coll) = env.user(5_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    push_to(&mut env, &k, &att, coll, ay, an, 900_000, 2 * UNIT);
    let big = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), 9_999 * UNIT, Some(t));
    env.fails(&[big], &c, &[], "PoolPriceOutOfBand");
    // the admin top-up path is unchanged (trusted, not price-gated)
    let adm = env.admin.insecure_clone();
    let dep = env.deposit_ix_as(&k, &adm.pubkey(), &c.pubkey(), 100 * UNIT, None);
    env.ok(&[dep], &adm, &[]);
}

/// NF-1: even the in-band version of the attack (push the pool to the 55% edge, top up big, trade home) loses money:
/// the skew fee on the top-up, at the live price, is at least what the accomplice can take.
#[test]
fn nf1_in_band_late_top_up_attack_nets_nothing_after_the_skew_fee() {
    let mut env = Env::new();
    let (c, t) = plain_creator(&mut env, 1_000_000 * UNIT, 1_000 * UNIT);
    let k = MarketKeys::derive(41_061);
    let create = create_as(&env, &k, 41_061, 1_200, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[create, dep], &c, &[]);
    let (att, coll) = env.user(5_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    let c0 = env.balance(&coll);
    push_to(&mut env, &k, &att, coll, ay, an, 540_000, UNIT / 20);
    let t0 = env.balance(&t);
    let top = 5_000 * UNIT;
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), top, Some(t));
    env.ok(&[dep], &c, &[]);
    let fee = (t0 - env.balance(&t)) as i128;
    let expected = onair_markets::skew_fee(top, 5_400) as i128;
    assert!(fee >= expected * 9 / 10, "the top-up pays the skew fee at the live price: paid {fee}, expected about {expected}");
    // the accomplice trades the (now deep) pool back to 50%
    for _ in 0..600 {
        let spot = onair_perps::live_spot_ppm(&env.pm_market(&k), env.now()).unwrap();
        if spot <= 500_000 {
            break;
        }
        let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, false, 20 * UNIT);
        env.ok(&[ix], &att, &[]);
    }
    let (yb, nb) = (env.balance(&ay), env.balance(&an));
    let spent = (c0 - env.balance(&coll)) as i128;
    let ev = (yb as i128 + nb as i128) / 2 - spent;
    println!("in-band late top-up: accomplice EV {ev}, creator's skew fee {fee}");
    assert!(ev - fee <= 0, "the attack must lose money after the fee: ev {ev} fee {fee}");
}

/// NF-1: a creator makes at most MAX_CREATOR_DEPOSITS deposits and only in the first CREATOR_TOPUP_WINDOW_SECS; the
/// admin is not limited by either.
#[test]
fn nf1_creator_top_ups_are_limited_by_count_and_by_time() {
    let mut env = Env::new();
    let (c, _t) = plain_creator(&mut env, 1_000_000 * UNIT, 0);
    let k = MarketKeys::derive(41_062);
    let create = create_as(&env, &k, 41_062, 3_000, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[create, dep], &c, &[]);
    for _ in 1..onair_markets::MAX_CREATOR_DEPOSITS {
        let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
        env.ok(&[dep], &c, &[]);
    }
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.fails(&[dep], &c, &[], "TooManyCreatorDeposits");
    assert_eq!(env.get_anchor::<MarketLink>(&k.link).creator_deposits, onair_markets::MAX_CREATOR_DEPOSITS);
    // a second market: one top-up after the window is refused, the admin's is not
    let k2 = MarketKeys::derive(41_063);
    let create = create_as(&env, &k2, 41_063, 3_000, 5000, &c.pubkey());
    let dep = env.deposit_ix_as(&k2, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[create, dep], &c, &[]);
    env.warp(onair_markets::CREATOR_TOPUP_WINDOW_SECS + 1);
    let dep = env.deposit_ix_as(&k2, &c.pubkey(), &c.pubkey(), UNIT, None);
    env.fails(&[dep], &c, &[], "TopupWindowClosed");
    let adm = env.admin.insecure_clone();
    let dep = env.deposit_ix_as(&k2, &adm.pubkey(), &c.pubkey(), UNIT, None);
    env.ok(&[dep], &adm, &[]);
}

/// P2-08: the fee is charged on every creator deposit, so a 1-unit first deposit followed by a big second one in the same
/// transaction pays the fee on the big one (it used to pay nothing).
#[test]
fn p2_08_a_tiny_first_deposit_does_not_dodge_the_fee_on_a_big_second_one() {
    let mut env = Env::new();
    let (c, t) = plain_creator(&mut env, 1_000_000 * UNIT, 500 * UNIT);
    let k = MarketKeys::derive(41_064);
    let create = create_as(&env, &k, 41_064, 1_200, 5400, &c.pubkey());
    let d1 = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), UNIT, Some(t));
    env.ok(&[create, d1], &c, &[]);
    let d2 = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), 9_000 * UNIT, Some(t));
    env.ok(&[d2], &c, &[]);
    let paid = 500 * UNIT - env.balance(&t);
    let want = onair_markets::skew_fee(9_000 * UNIT, 5_400);
    assert!(paid as u128 * 100 >= want as u128 * 95, "paid {paid}, the fee on the big deposit alone is {want}");
}

// ---------------------------------------------------------------------------------------------------- P2-06

/// P2-06: the void winner is decided by what the escrow received on purpose (the Oracle's LP tokens and the holders'
/// refunds), so a token donated straight into the escrow's YES account cannot flip it against holders who skipped
/// the refund window.
#[test]
fn p2_06_donation_cannot_tilt_the_void_winner() {
    use onair_proof::{outcome, status as vs};
    let mut env = Env::new();
    let k = env.create_market(41_050, 1_200, 5000);
    env.deposit(&k, 1_000 * UNIT);
    // a NO holder who refunds in the window, and a YES holder (the donor) who does not
    let (nb, cb) = env.user(1_000 * UNIT);
    let (ybn, nbn) = env.trader_accounts(&nb.pubkey(), &k);
    env.ok(&[env.swap_ix(&k, &nb.pubkey(), cb, ybn, nbn, false, 300 * UNIT)], &nb, &[]);
    let (don, cd) = env.user(5_000 * UNIT);
    let (yd, nd) = env.trader_accounts(&don.pubkey(), &k);
    env.ok(&[env.swap_ix(&k, &don.pubkey(), cd, yd, nd, true, 800 * UNIT)], &don, &[]);
    // a NO holder who also skips the window (it makes the donation able to outweigh the escrow's excess)
    let (skip, cs) = env.user(1_000 * UNIT);
    let (ys, ns) = env.trader_accounts(&skip.pubkey(), &k);
    env.ok(&[env.swap_ix(&k, &skip.pubkey(), cs, ys, ns, false, 300 * UNIT)], &skip, &[]);
    env.warp(1_201);
    env.set_verdict(k.link, outcome::VOID, vs::FINAL);
    let cr = env.keeper.insecure_clone();
    env.ok(&[env.resolve_ix(&k, &cr.pubkey())], &cr, &[]);
    // the NO holder refunds inside the window
    let n_b = env.balance(&nbn);
    env.ok(&[env.refund_void_ix(&k, &nb.pubkey(), None, Some(nbn), cb, 0, n_b)], &nb, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    println!("counted escrow tokens: yes {} no {}", link.void_yes, link.void_no);
    assert!(link.void_no >= n_b, "the refund is counted");
    let counted_no_wins = link.void_no > link.void_yes;
    // the donor sends its whole YES balance into the escrow's YES account, after the last refund
    let donated = env.balance(&yd);
    env.ok(&[spl_transfer(yd, k.lp_yes, &don.pubkey(), donated)], &don, &[]);
    let (ey, en) = (env.balance(&k.lp_yes), env.balance(&k.lp_no));
    println!("escrow balances after the donation: yes {ey} no {en} (counted: {} / {})", link.void_yes, link.void_no);
    assert!(
        (ey > en) != (link.void_yes > link.void_no),
        "the donation must be big enough to flip the raw balances against the counted side, or this test proves nothing"
    );
    let meta = env.collect_void(&k, &cr);
    let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
    let m = env.pm_market(&k);
    assert!(m.resolved);
    let counted_side = if counted_no_wins { 2 } else { 1 };
    assert_eq!(m.winning_side, counted_side, "the counted side wins, not the donated one");
    assert!(ev.returned > 0);
    env.check_vaults();
}

// ---------------------------------------------------------------------------------------------------- P2-03

fn close_limit_ix(env: &Env, k: &PerpKeys, signer: &Pubkey, position: &Pubkey, owner_token: Pubkey, min_payout: u64) -> Instruction {
    Instruction {
        program_id: onair_perps::ID,
        accounts: env.exit_accounts(k, signer, position, signer, owner_token).to_account_metas(None),
        data: onair_perps::instruction::CloseWithLimit { min_payout }.data(),
    }
}

/// P2-03: close_with_limit reverts when the payout at send time is under the floor (the mark moved after the dry run);
/// the plain close path is unchanged.
#[test]
fn p2_03_close_with_limit_protects_against_a_mark_move() {
    let mut env = Env::new();
    let k = env.setup_perp(41_060, onair_perps::kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (u, ut) = env.user(1_000 * UNIT);
    let (pos, _) = env.open(&k, &u, ut, LONG, 100 * UNIT, 5);
    // dry run: what a close pays at the current mark
    let saved = env.svm.clone();
    let b0 = env.balance(&ut);
    let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    env.ok(&[ix], &u, &[]);
    let simulated = env.balance(&ut) - b0;
    env.svm = saved;
    // the floor at the simulated payout holds while the mark is where it was
    let ix = close_limit_ix(&env, &k, &u.pubkey(), &pos, ut, simulated);
    let saved = env.svm.clone();
    env.ok(&[ix], &u, &[]);
    env.svm = saved;
    // the mark moves against the long: the same floor now reverts, the plain close still goes through
    env.settle_mark_at_z(&k, -150_000);
    let ix = close_limit_ix(&env, &k, &u.pubkey(), &pos, ut, simulated);
    env.fails(&[ix], &u, &[], "Slippage");
    let b1 = env.balance(&ut);
    let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    env.ok(&[ix], &u, &[]);
    let paid = env.balance(&ut) - b1;
    assert!(paid < simulated, "the mark moved against the long: {paid} < {simulated}");
    env.check_vaults();
}

// ---------------------------------------------------------------------------------------------------- P2-05

/// P2-05: one perp market can hold at most 25% of the Tempo allowance's max_outstanding as reserve; another market
/// still opens.
#[test]
fn p2_05_one_market_cannot_starve_the_others_of_the_tempo_allowance() {
    let mut env = Env::new();
    let a = env.setup_perp(41_070, onair_perps::kind::CONTINUOUS, false, 0, 3_600);
    let b = env.setup_perp(41_071, onair_perps::kind::CONTINUOUS, false, 0, 3_600);
    // a small allowance so the cap is reachable: max_outstanding 400 PTS -> 100 PTS per market
    let key = env.tempo.allowance(&onair_perps::ID);
    let mut al: quorum_vaults::Allowance = env.get_anchor(&key);
    al.max_outstanding = 400 * UNIT;
    let space = env.svm.get_account(&key).unwrap().data.len();
    env.set_anchor(key, quorum_vaults::ID, &al, space);
    let cap = 400 * UNIT * onair_perps::PER_MARKET_DRAW_BPS / 10_000;
    assert_eq!(cap, 100 * UNIT);
    let (u, ut) = env.user(100_000 * UNIT);
    env.settle_mark_at_z(&a, 0);
    let mut opened = 0;
    loop {
        let (ix, _) = env.open_ix(&a, &u.pubkey(), ut, LONG, 10 * UNIT, 5, 1_000_000);
        match env.send(&[ix], &u, &[]) {
            Ok(_) => opened += 1,
            Err(e) => {
                assert!(e.meta.logs.join("\n").contains("MarketDrawCap"), "stopped for the wrong reason: {:?}", e.meta.logs.last());
                break;
            }
        }
        assert!(opened < 100, "the cap never bit");
    }
    assert!(opened >= 1);
    let pa = env.perp(&a);
    assert!(pa.total_reserved <= cap && pa.total_reserved > 0, "reserved {} within the cap {cap}", pa.total_reserved);
    // the other market is unaffected
    env.settle_mark_at_z(&b, 0);
    let (pos, _) = env.open(&b, &u, ut, LONG, 10 * UNIT, 5);
    let _ = pos;
    assert!(env.perp(&b).total_reserved > 0);
    // exits free the room: close one of a's positions and open again
    env.check_vaults();
}

// ---------------------------------------------------------------------------------------------------- P2-07

/// P2-07: after a missed poke the cut settles 5 minutes after the cut at partial weight (at least 60 s of the 120 s
/// average); less weight than that keeps waiting for the market's own outcome; a flat price is unaffected.
#[test]
fn p2_07_cut_settles_after_five_minutes_at_partial_weight() {
    assert_eq!(onair_perps::CUT_GRACE_SECS, 300);
    assert_eq!(onair_perps::CUT_MIN_PARTIAL_SECS, 60);
    let mut env = Env::new();
    let k = env.setup_perp(41_080, onair_perps::kind::CONTINUOUS, false, 0, 1_200);
    env.settle_mark_at_z(&k, 0);
    let (u, ut) = env.user(1_000 * UNIT);
    let (pos, _) = env.open(&k, &u, ut, LONG, 100 * UNIT, 5);
    let cut = env.perp(&k).cut_ts;
    // keep poking every 5 s until 85 s before the cut, then stop: the 120 s window keeps only 35 s of weight
    while env.now() + 5 <= cut - 85 {
        env.warp(5);
        hold(&mut env, &k);
    }
    let weak = env.svm.clone();
    let cranker = env.keeper.insecure_clone();
    env.warp(cut - env.now() + onair_perps::CUT_GRACE_SECS + 1);
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &pos, &u.pubkey(), ut);
    env.fails(&[ix], &cranker, &[], "StaleMark");
    // with the pokes kept up to 40 s before the cut (80 s of weight), it settles once the grace has run, not before
    env.svm = weak;
    while env.now() + 5 <= cut - 40 {
        env.warp(5);
        hold(&mut env, &k);
    }
    env.warp(cut - env.now() + onair_perps::CUT_GRACE_SECS - 1);
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &pos, &u.pubkey(), ut);
    env.fails(&[ix.clone()], &cranker, &[], "StaleMark");
    env.warp(1);
    env.ok(&[ix], &cranker, &[]);
    let m = env.perp(&k);
    assert_eq!(m.settle_kind, onair_perps::settle_kind::CUT);
    // flat price: the partial average is the flat mark
    assert_eq!(m.settle_mark, onair_math::perps::normal_cdf_ppm(0));
    env.check_vaults();
}
