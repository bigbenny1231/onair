//! Audit verification tests (verify-mp). Written to PASS once the finding is fixed and FAIL on the current code.
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{InstructionData, ToAccountMetas};
use onair_markets::LiquidityCollected;
use solana_instruction::Instruction;
use solana_signer::Signer;

fn pm_deposit_ix(env: &Env, k: &MarketKeys, who: &Pubkey, coll: Pubkey, amount: u64) -> Instruction {
    Instruction {
        program_id: pm_amm_id(),
        accounts: onair_markets::pm_amm::client::accounts::DepositLiquidity {
            signer: *who,
            market: k.pm_market,
            collateral_mint: env.pts_mint,
            vault: k.pm_vault,
            user_collateral: coll,
            lp_position: pda(&[b"lp", k.pm_market.as_ref(), who.as_ref()], &pm_amm_id()),
            system_program: system(),
            token_program: spl_token(),
        }
        .to_account_metas(None),
        data: onair_markets::pm_amm::client::args::DepositLiquidity { amount }.data(),
    }
}

/// Average (over YES and NO outcomes) of what the Oracle vault gets back from `collect_liquidity`, and the
/// attacker's expected value (fair prior 50/50 on his tokens minus what he spent).
fn scenario(attack: bool, id: u64, dust: u64) -> (u64, i128) {
    let mut env = Env::new();
    // the market only exists funded: the Oracle's 1000 PTS land in the creating transaction
    let k = env.create_market_funded(id, 1_200, 5000, 1_000 * UNIT);
    let (att, coll) = env.user(2_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    if attack {
        // dust bootstrap + dust swaps while no Oracle liquidity is there
        let ix = pm_deposit_ix(&env, &k, &att.pubkey(), coll, 1_000);
        env.ok(&[ix], &att, &[]);
        let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, true, dust);
        env.ok(&[ix], &att, &[]);
        let m = env.pm_market(&k);
        println!("after dust skew: reserve_yes={} reserve_no={}", m.reserve_yes >> 48, m.reserve_no >> 48);
    }
    let m = env.pm_market(&k);
    println!("after oracle deposit: reserve_yes={} reserve_no={}", m.reserve_yes >> 48, m.reserve_no >> 48);
    let c0 = env.balance(&coll);
    // the attacker pushes the price to where it should be with the Oracle's depth: buys the cheap side
    let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, false, 300 * UNIT);
    env.ok(&[ix], &att, &[]);
    let (yb, nb) = (env.balance(&ay), env.balance(&an));
    let spent = (c0 - env.balance(&coll)) as i128;
    let ev = (yb as i128 + nb as i128) / 2 - spent;
    println!("attack={attack} attacker yes={yb} no={nb} spent={spent} EV@50/50={ev}");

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
        let ev = events::<LiquidityCollected>(&meta.logs).pop().unwrap();
        total += ev.returned;
        env.svm = saved;
    }
    (total / 2, ev)
}

/// PMP-1: a third party seeding and skewing the pool before the Oracle deposit must not cost the Oracle.
#[test]
fn pmp1_pre_seeded_skewed_pool_does_not_hurt_oracle_lp() {
    let (ctl_oracle, ctl_att) = scenario(false, 9_801, 0);
    let (atk_oracle, atk_att) = scenario(true, 9_802, 300);
    println!("control: oracle avg return {ctl_oracle}, attacker EV {ctl_att}");
    println!("attack : oracle avg return {atk_oracle}, attacker EV {atk_att}");
    // correct behaviour: the Oracle gets back about what it would have with an unskewed pool (1% tolerance of 1000)
    assert!(atk_oracle + 10 * UNIT >= ctl_oracle, "Oracle LP loses {} base units to the pre-skew", ctl_oracle as i128 - atk_oracle as i128);
}

/// PMP-1 (grief variant): a dust swap that pushes the pool to the price limit makes the Oracle's own deposit revert.
#[test]
fn pmp1_dust_skew_cannot_block_oracle_deposit() {
    let mut env = Env::new();
    let k = env.create_market_funded(9_803, 1_200, 5000, 1_000 * UNIT);
    let (att, coll) = env.user(2_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    let ix = pm_deposit_ix(&env, &k, &att.pubkey(), coll, 1_000);
    env.ok(&[ix], &att, &[]);
    let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, true, 20_000);
    env.ok(&[ix], &att, &[]);
    // a later Oracle top-up still works
    let ix = env.deposit_ix(&k, 1_000 * UNIT);
    let a = env.admin.insecure_clone();
    env.send(&[ix], &a, &[]).expect("Oracle deposit must still work after a third party seeded the pool");
}

fn pm_withdraw_all_ix(env: &Env, k: &MarketKeys, who: &Pubkey, yes: Pubkey, no: Pubkey) -> Instruction {
    let lp = pda(&[b"lp", k.pm_market.as_ref(), who.as_ref()], &pm_amm_id());
    let acc = env.svm.get_account(&lp).unwrap();
    // LpPosition: 8 disc + owner 32 + market 32 -> shares u128 at 72
    let shares = u128::from_le_bytes(acc.data[72..88].try_into().unwrap());
    Instruction {
        program_id: pm_amm_id(),
        accounts: onair_markets::pm_amm::client::accounts::WithdrawLiquidity {
            signer: *who,
            market: k.pm_market,
            collateral_mint: env.pts_mint,
            yes_mint: k.yes_mint,
            no_mint: k.no_mint,
            lp_position: lp,
            user_yes: yes,
            user_no: no,
            token_program: spl_token(),
        }
        .to_account_metas(None),
        data: onair_markets::pm_amm::client::args::WithdrawLiquidity { shares_to_burn: shares }.data(),
    }
}

/// PMP-1: a market cannot be created without the Oracle deposit in the same transaction, and the deposit must be
/// for this market, so no window exists in which a third party can bootstrap or skew the pool.
#[test]
fn pmp1_create_market_requires_the_oracle_deposit_in_the_same_tx() {
    let mut env = Env::new();
    let k = MarketKeys::derive(9_804);
    let c = env.creator.insecure_clone();
    let a = env.admin.insecure_clone();
    let create = env.create_market_ix(&k, 9_804, 1_200, 5000);
    env.fails(&[create.clone()], &c, &[], "FundingMissing");
    // a deposit for another market does not count
    let other = MarketKeys::derive(9_805);
    let wrong = env.deposit_ix(&other, 1_000 * UNIT);
    env.fails(&[create.clone(), wrong], &c, &[&a], "FundingMissing");
    // a zero amount does not count
    let zero = env.deposit_ix(&k, 0);
    env.fails(&[create.clone(), zero], &c, &[&a], "FundingMissing");
    // not adjacent does not count
    let dep = env.deposit_ix(&k, 1_000 * UNIT);
    // an unrelated instruction in between (a 1 lamport system transfer)
    let mut data = vec![2u8, 0, 0, 0];
    data.extend_from_slice(&1u64.to_le_bytes());
    let pad = Instruction {
        program_id: system(),
        accounts: vec![meta(c.pubkey(), true, true), meta(a.pubkey(), true, false)],
        data,
    };
    env.fails(&[create.clone(), pad, dep.clone()], &c, &[&a], "FundingMissing");
    env.ok(&[create, dep], &c, &[&a]);
    assert_eq!(env.pm_market(&k).l_zero >> 48 > 0, true);
}

/// PMP-2: depth that is withdrawn after listing must not keep the perp's open-interest cap high.
#[test]
fn pmp2_oi_cap_follows_depth_after_third_party_lp_withdraws() {
    let mut env = Env::new();
    let id = 9_820;
    let k = env.create_market(id, 3_600, 5000);
    env.deposit(&k, 1_000 * UNIT);
    let (lp, lp_coll) = env.user(500_000 * UNIT);
    let (ly, ln) = env.trader_accounts(&lp.pubkey(), &k);
    let ix = pm_deposit_ix(&env, &k, &lp.pubkey(), lp_coll, 400_000 * UNIT);
    env.ok(&[ix], &lp, &[]);
    let now = env.now();
    let cut = onair_perps::latest_cut(now, now + 3_600);
    let (ix, pk) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, cut, false, 0);
    let a = env.admin.insecure_clone();
    env.ok(&[ix], &a, &[]);
    let stored = env.perp(&pk).oi_cap;
    // the third party leaves
    let ix = pm_withdraw_all_ix(&env, &k, &lp.pubkey(), ly, ln);
    env.ok(&[ix], &lp, &[]);
    let pm = env.pm_market(&k);
    let live = onair_perps::oi_cap_for(pm.l_zero, pm.end_ts, cut);
    println!("stored oi_cap={stored} cap from live depth={live} ratio={}", stored / live.max(1));
    for _ in 0..8 {
        env.warp(5);
        env.poke(&pk);
    }
    println!("mark={}", env.perp(&pk).last_mark);
    // open interest between the live-depth cap and the stored cap must be refused
    let notional = live * 2; // at a 50% mark a side may carry cap * 2 * 0.5 = cap
    let (u, ut) = env.user(1_000_000 * UNIT);
    let (ix, _) = env.open_ix(&pk, &u.pubkey(), ut, 0, notional / 10, 10, 1_000_000);
    env.fails(&[ix], &u, &[], "OpenInterestCap");
}

/// PMP-4: in a quiet market the stored reserves are stale (pm-AMM rescales them on accrue), so the spot the perp
/// reads from the raw account drifts away from the real pm-AMM price. Perp spot must equal the post-accrue price.
#[test]
fn pmp4_perp_spot_matches_pm_amm_price_after_quiet_time() {
    let mut env = Env::new();
    let k = env.create_market(9_830, 1_200, 7000);
    env.deposit(&k, 1_000 * UNIT);
    env.warp(900);
    let spot = |env: &Env| {
        let m = env.pm_market(&k);
        let now = env.now();
        let _ = now;
        // the stored reserves are valid for end_ts - last_accrual_ts (what pm-AMM's accrue would use)
        onair_math::perps::pm_amm_price_ppm(m.reserve_yes, m.reserve_no, m.l_zero, (m.end_ts - m.last_accrual_ts) as u64).unwrap()
    };
    let stale = spot(&env);
    let ix = Instruction {
        program_id: pm_amm_id(),
        accounts: onair_markets::pm_amm::client::accounts::Accrue { market: k.pm_market }.to_account_metas(None),
        data: onair_markets::pm_amm::client::args::Accrue {}.data(),
    };
    let kp = env.keeper.insecure_clone();
    env.ok(&[ix], &kp, &[]);
    let fresh = spot(&env);
    println!("perp-style spot on raw reserves={stale} ppm, after pm-AMM accrue={fresh} ppm (initial 700000)");
    assert!((stale as i64 - fresh as i64).abs() < 5_000, "stale spot {stale} vs real {fresh}");
}

/// PMP-4 (program side): the mark poke_mark records in a quiet market follows the real pm-AMM price.
#[test]
fn pmp4_poke_mark_records_accrual_aware_spot() {
    let mut env = Env::new();
    let k = env.create_market_funded(9_831, 1_200, 7000, 1_000 * UNIT);
    let now = env.now();
    let cut = onair_perps::latest_cut(now, now + 1_200);
    let (ix, pk) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, cut, false, 0);
    let a = env.admin.insecure_clone();
    env.ok(&[ix], &a, &[]);
    env.warp(800);
    env.poke(&pk);
    let mark = env.perp(&pk).last_mark;
    println!("mark after 800 quiet seconds = {mark} (pool price 700000)");
    assert!((mark as i64 - 700_000).abs() < 5_000, "mark {mark} drifted from the real price");
}

/// PMP-3: a trader who does not poke can close at a mark up to 30 s old after the pool has moved against him.
#[test]
fn pmp3_close_at_stale_mark_after_pool_moved_against_trader() {
    let mut env = Env::new();
    let k = env.setup_perp(9_840, onair_perps::kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (u, ut) = env.user(10_000 * UNIT);
    let (pos, _) = env.open(&k, &u, ut, 0, 100 * UNIT, 10);
    let after_open = env.balance(&ut);
    env.warp(20);
    env.set_pm_z(&k.m, -600_000); // pool falls to ~27%: the long is under water
    // (a) honest path: the keeper pokes (every 5 s) -> the long is knocked out
    let saved = env.svm.clone();
    for _ in 0..3 {
        env.set_pm_z(&k.m, -600_000);
        env.poke(&k);
        env.warp(5);
        env.set_pm_z(&k.m, -600_000);
    }
    let kp = env.keeper.insecure_clone();
    let ix = env.exit_ix(&k, "knockout", &kp.pubkey(), &pos, &u.pubkey(), ut);
    let r = env.send(&[ix], &kp, &[]);
    println!("keeper knockout after pokes: ok={} mark={}", r.is_ok(), env.perp(&k).last_mark);
    env.svm = saved;
    // (b) the trader does not poke and closes at the 20 s old mark
    let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    let r = env.send(&[ix], &u, &[]);
    let got = env.balance(&ut) - after_open;
    println!("close without poke: ok={} refunded={} (collateral 100 UNIT)", r.is_ok(), got / UNIT);
    assert!(r.is_err() || got == 0, "trader escaped a losing position at a 20 s old mark and got {got} back");
}

/// PMP-6: knock-out evidence must not expire. A long whose mark crossed its trigger and then recovered, with
/// nobody calling knockout for ~18 minutes, must still be knocked at close.
#[test]
fn pmp6_knockout_evidence_survives_ring_and_bucket_rollover() {
    let mut env = Env::new();
    let k = env.setup_perp(9_860, onair_perps::kind::CONTINUOUS, false, 0, 7_200);
    env.settle_mark_at_z(&k, 0);
    let (u, ut) = env.user(10_000 * UNIT);
    let (pos, _) = env.open(&k, &u, ut, 0, 100 * UNIT, 10); // KO at 45c
    // dip: the recorded mark reaches 40c
    for _ in 0..12 {
        env.warp(5);
        env.set_pm_z(&k.m, -600_000);
        env.poke(&k);
    }
    let low = env.perp(&k).last_mark;
    assert!(low <= 450_000, "mark must have crossed the trigger, got {low}");
    // recovery, pokes every 4 s for 1,100 s (> 256 ring samples and > 16 min of buckets), no keeper knockout
    let mut t = 0;
    while t < 1_100 {
        env.warp(4);
        t += 4;
        env.set_pm_z(&k.m, 100_000);
        env.poke(&k);
    }
    println!("mark now {}", env.perp(&k).last_mark);
    let before = env.balance(&ut);
    let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    let r = env.send(&[ix], &u, &[]);
    let got = env.balance(&ut) - before;
    println!("close: ok={} paid={} (collateral 100 UNIT)", r.is_ok(), got / UNIT);
    assert!(r.is_err() || got == 0, "knocked-out position paid {got} after its evidence expired");
}

struct H { kp: solana_keypair::Keypair, coll: Pubkey, yes: Pubkey, no: Pubkey }
fn holder(env: &mut Env, k: &MarketKeys, funds: u64) -> H {
    let (kp, coll) = env.user(funds);
    let (yes, no) = env.trader_accounts(&kp.pubkey(), k);
    H { kp, coll, yes, no }
}

/// PMP-5: after the void window the winner is whichever side the escrow holds in excess at collect time, and a
/// holder can flip that in the same transaction as collect_liquidity, turning a passive holder's tokens into 0.
#[test]
fn pmp5_void_winner_cannot_be_flipped_in_the_collect_transaction() {
    let mut env = Env::new();
    let k = env.create_market(9_850, 1_200, 5000);
    env.deposit(&k, 1_000 * UNIT);
    let att = holder(&mut env, &k, 10_000 * UNIT);
    let pas = holder(&mut env, &k, 10_000 * UNIT);
    for (h, yes, amt) in [(&att, true, 400 * UNIT), (&pas, false, 100 * UNIT)] {
        let ix = env.swap_ix(&k, &h.kp.pubkey(), h.coll, h.yes, h.no, yes, amt);
        env.ok(&[ix], &h.kp, &[]);
    }
    let link: onair_markets::MarketLink = env.get_anchor(&k.link);
    let now = env.now();
    env.warp(link.end_ts + onair_markets::MARKET_STALE_SECS - now);
    let cr = env.keeper.insecure_clone();
    let ix = env.void_stale_ix(&k, &cr.pubkey());
    env.ok(&[ix], &cr, &[]);
    // measure the escrow excess with a 1-token refund on a copy
    let saved = env.svm.clone();
    let ix = env.refund_void_ix(&k, &att.kp.pubkey(), Some(att.yes), None, att.coll, 1, 0);
    env.ok(&[ix], &att.kp, &[]);
    let (ly, ln) = (env.balance(&k.lp_yes), env.balance(&k.lp_no));
    env.svm = saved;
    println!("escrow after 1-token refund: yes={ly} no={ln}");
    let flip = ln.saturating_sub(ly) + 2;
    // wait out the refund window (no refunds by anyone), then flip + collect in ONE transaction
    let end = link_refund_end(&env, &k);
    let now = env.now();
    env.warp(end - now);
    let ix1 = env.refund_void_ix(&k, &att.kp.pubkey(), Some(att.yes), None, att.coll, flip, 0);
    let ix2 = env.collect_ix(&k, &att.kp.pubkey());
    let r = env.send(&[ix1, ix2], &att.kp, &[]);
    println!("flip+collect ok={}", r.is_ok());
    // the fix: refunds are closed from the moment the window ends, so there is nothing to flip with
    let blocked = match &r {
        Err(e) => e.meta.logs.join("\n").contains("RefundWindowClosed"),
        Ok(_) => false,
    };
    assert!(blocked, "refund_void must be refused once the refund window has ended");
    let ix2 = env.collect_ix(&k, &att.kp.pubkey());
    env.ok(&[ix2], &att.kp, &[]);
    let p_no = env.balance(&pas.no);
    let before = env.balance(&pas.coll);
    let ix = env.claim_ix(&k, &pas.kp.pubkey(), pas.yes, pas.no, pas.coll);
    let _ = env.send(&[ix], &pas.kp, &[]);
    let paid = env.balance(&pas.coll) - before;
    println!("passive NO holder: {p_no} NO tokens, claim paid {paid}; winning side {}", env.pm_market(&k).winning_side);
    assert!(paid >= p_no / 2, "passive holder was flipped to {paid} of {p_no}");
}

fn link_refund_end(env: &Env, k: &MarketKeys) -> i64 {
    let link: onair_markets::MarketLink = env.get_anchor(&k.link);
    link.refund_ends_at().unwrap()
}

/// PMP-8: after the market is collected the authority PDA must not keep the unspent metadata allowance.
#[test]
fn pmp8_authority_lamports_are_returned_after_collect() {
    let mut env = Env::new();
    let k = env.create_market(9_870, 1_200, 5000);
    env.deposit(&k, 100 * UNIT);
    env.warp(1_201);
    env.set_verdict(k.link, onair_proof::outcome::YES, onair_proof::status::FINAL);
    let cr = env.keeper.insecure_clone();
    let ix = env.resolve_ix(&k, &cr.pubkey());
    env.ok(&[ix], &cr, &[]);
    // not before the collection
    let sweep = |env: &Env| Instruction {
        program_id: onair_markets::ID,
        accounts: onair_markets::accounts::SweepAuthority {
            link: k.link,
            authority: k.authority,
            creator: env.creator.pubkey(),
            system_program: system(),
        }
        .to_account_metas(None),
        data: onair_markets::instruction::SweepAuthority {}.data(),
    };
    let ix = sweep(&env);
    env.fails(&[ix], &cr, &[], "NotResolved");
    let ix = env.collect_ix(&k, &cr.pubkey());
    env.ok(&[ix], &cr, &[]);
    let before = env.svm.get_account(&env.creator.pubkey()).unwrap().lamports;
    let ix = sweep(&env);
    env.ok(&[ix], &cr, &[]);
    let gained = env.svm.get_account(&env.creator.pubkey()).unwrap().lamports - before;
    println!("creator got {gained} lamports back");
    assert!(gained > 10_000_000, "the creator must get the unspent allowance back");
    let ix = sweep(&env);
    env.fails(&[ix], &cr, &[], "NothingToRoute");
    let lam = env.svm.get_account(&k.authority).unwrap().lamports;
    let floor = 890_880; // rent-exempt minimum for a 0-byte account
    println!("authority lamports after collect: {lam}");
    // no instruction can move them out; a sweep (fix) would leave <= rent_exempt(0) + dust
    assert!(lam <= floor + 1_000_000, "{lam} lamports stranded in the authority PDA");
}

/// r2: the Oracle's first deposit must be at least MIN_SEED base units (no dust-funded markets).
#[test]
fn r2_funded_market_rejects_a_dust_seed() {
    let mut env = Env::new();
    let k = MarketKeys::derive(9_806);
    let c = env.creator.insecure_clone();
    let a = env.admin.insecure_clone();
    let create = env.create_market_ix(&k, 9_806, 1_200, 5000);
    let dust = env.deposit_ix(&k, onair_markets::MIN_SEED - 1);
    env.fails(&[create.clone(), dust], &c, &[&a], "FundingMissing");
    let ok = env.deposit_ix(&k, onair_markets::MIN_SEED);
    env.ok(&[create, ok], &c, &[&a]);
}

/// RT-B-5: a non-house creator may only open a market at a seed price of 45%..55%: the creator-chosen 1% that made
/// the Oracle's seed a giveaway is refused on chain. (House markets set any price: see rt_b_perps.)
#[test]
fn rtb6_creator_seed_price_is_bounded() {
    let mut env = Env::new();
    let (auth, _feed) = {
        let auth = env.user(0).0;
        let feed = solana_keypair::Keypair::new();
        let i = Instruction {
            program_id: onair_core::ID,
            accounts: onair_core::accounts::RegisterCreator {
                authority: auth.pubkey(),
                config: core_config(),
                creator: pda(&[onair_core::seeds::CREATOR, auth.pubkey().as_ref()], &onair_core::ID),
                feed_key_claim: pda(&[b"feed_key", feed.pubkey().as_ref()], &onair_core::ID),
                system_program: system(),
            }
            .to_account_metas(None),
            data: onair_core::instruction::RegisterCreator { feed_key: feed.pubkey() }.data(),
        };
        env.ok(&[i], &auth, &[]);
        (auth, feed)
    };
    for (id, bps) in [(20_001u64, 100u16), (20_002, 4_499), (20_003, 5_501), (20_004, 9_900)] {
        let k = MarketKeys::derive(id);
        let mut create = env.create_market_ix(&k, id, 3_600, bps);
        // sign as the plain creator: swap the house creator for this wallet in the first two accounts
        create.accounts[0].pubkey = auth.pubkey();
        create.accounts[1].pubkey = pda(&[onair_core::seeds::CREATOR, auth.pubkey().as_ref()], &onair_core::ID);
        let r = env.svm.send_transaction(solana_transaction::Transaction::new(
            &[&auth],
            solana_message::Message::new(&[create], Some(&auth.pubkey())),
            env.svm.latest_blockhash(),
        ));
        let err = r.err().expect("out-of-band seed price must be refused");
        assert!(
            err.meta.logs.iter().any(|l| l.contains("SeedPriceOutOfBand")),
            "{bps} bps: {:?}",
            err.meta.logs.last()
        );
    }
}
