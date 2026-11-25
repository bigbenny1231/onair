//! RED TEAM B: perps / markets attacks. Each test prints numbers and asserts the CORRECT (safe) behaviour, so it
//! FAILS while the weakness exists.
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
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

fn pm_withdraw_ix(env: &Env, k: &MarketKeys, who: &Pubkey, yes: Pubkey, no: Pubkey, shares: u128) -> Instruction {
    Instruction {
        program_id: pm_amm_id(),
        accounts: onair_markets::pm_amm::client::accounts::WithdrawLiquidity {
            signer: *who,
            market: k.pm_market,
            collateral_mint: env.pts_mint,
            yes_mint: k.yes_mint,
            no_mint: k.no_mint,
            lp_position: pda(&[b"lp", k.pm_market.as_ref(), who.as_ref()], &pm_amm_id()),
            user_yes: yes,
            user_no: no,
            token_program: spl_token(),
        }
        .to_account_metas(None),
        data: onair_markets::pm_amm::client::args::WithdrawLiquidity { shares_to_burn: shares }.data(),
    }
}

fn tempo_nav(env: &Env) -> u64 {
    env.get_anchor::<quorum_vaults::Vault>(&env.tempo_vault).nav().unwrap()
}

/// Returns (tempo vault loss, attacker net wealth change), in base units.
fn run(id: u64, stuff: u64) -> (i128, i128, u64) {
    let mut env = Env::new();
    let secs = 3_600;
    // Oracle seeds the market atomically (a small seed: 1,000 PTS)
    let k = env.create_market_funded(id, secs, 5000, 1_000 * UNIT);
    let (att, coll) = env.user(stuff + 100_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    let w0 = env.balance(&coll) as i128;
    // 1. attacker stuffs the pool with LP BEFORE the admin lists the perp
    if stuff > 0 {
        let ix = pm_deposit_ix(&env, &k, &att.pubkey(), coll, stuff);
        env.ok(&[ix], &att, &[]);
    }
    // 2. admin lists the perp at the latest cut; oi_cap is sized from the (stuffed) depth
    let now = env.now();
    let cut = onair_perps::latest_cut(now, now + secs);
    let (cix, pk) = env.create_perp_ix(&k, 0, cut, false, 1);
    let a = env.admin.insecure_clone();
    env.ok(&[cix], &a, &[]);
    for _ in 0..9 {
        env.warp(5);
        env.poke(&pk);
    }
    let nav0 = tempo_nav(&env);
    let cap = env.perp(&pk).oi_cap;
    let room = env.oi_room(&pk, 0);
    println!("stuff={stuff}: oi_cap={cap} room(long)={room} mark={}", env.perp(&pk).last_mark);
    // 3. attacker opens the max long (20x)
    let collateral = room / 20;
    env.poke(&pk);
    let (pos, _) = env.open(&pk, &att, coll, 0, collateral, 20);
    let notional = env.perp(&pk).oi_long;
    // 4. attacker withdraws the stuffed LP: the pool is thin again but the open interest stays
    if stuff > 0 {
        let lp: onair_markets::pm_amm::accounts::LpPosition =
            env.get_anchor(&pda(&[b"lp", k.pm_market.as_ref(), att.pubkey().as_ref()], &pm_amm_id()));
        let ix = pm_withdraw_ix(&env, &k, &att.pubkey(), ay, an, lp.shares);
        env.ok(&[ix], &att, &[]);
    }
    env.warp(5);
    env.poke(&pk);
    println!("after withdraw: live oi cap now {} vs open notional {}", env.perp(&pk).oi_cap, notional);
    // 5. push the thin pool up ~9 points with real swaps (chunks of 2 PTS), then hold with pokes
    let target = env.perp(&pk).last_mark + 90_000;
    for _ in 0..400 {
        let spot = onair_perps::live_spot_ppm(&env.pm_market(&k), env.now()).unwrap();
        if spot >= target {
            break;
        }
        let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, true, 2 * UNIT);
        env.ok(&[ix], &att, &[]);
    }
    for _ in 0..8 {
        env.warp(5);
        env.poke(&pk);
    }
    let mark = env.perp(&pk).last_mark;
    // 6. close at the moved mark
    env.poke(&pk);
    let cix = env.exit_ix(&pk, "close", &att.pubkey(), &pos, &att.pubkey(), coll);
    let r = env.svm.send_transaction(solana_transaction::Transaction::new(
        &[&att],
        solana_message::Message::new(&[cix], Some(&att.pubkey())),
        env.svm.latest_blockhash(),
    ));
    if let Err(e) = &r {
        println!("close failed: {:?} {:?}", e.err, e.meta.logs.last());
    }
    let nav1 = tempo_nav(&env);
    let spot = onair_perps::live_spot_ppm(&env.pm_market(&k), env.now()).unwrap() as i128;
    let (yb, nb) = (env.balance(&ay) as i128, env.balance(&an) as i128);
    let w1 = env.balance(&coll) as i128 + (yb * spot + nb * (1_000_000 - spot)) / 1_000_000;
    println!("stuff={stuff}: notional={notional} mark {} -> {mark}; tempo NAV {nav0} -> {nav1}; attacker wealth {w0} -> {w1}", 500_000);
    (nav0 as i128 - nav1 as i128, w1 - w0, notional)
}

/// RT-B-4: pm-AMM lets anyone deposit and withdraw liquidity. The perp sizes its open-interest cap from the
/// depth at listing and only ratchets it down for NEW opens, so an LP who stuffs the pool before listing,
/// opens at the stuffed cap and then withdraws leaves positions ~100x too big for the real pool: the mark
/// is then cheap to move and Tempo pays the reserve.
#[test]
fn rtb4_lp_stuffing_before_listing_then_withdraw() {
    let (loss0, net0, n0) = run(10_001, 0);
    let (loss1, net1, n1) = run(10_002, 500_000 * UNIT);
    println!("CONTROL: tempo loss {loss0}, attacker net {net0}, notional {n0}");
    println!("ATTACK : tempo loss {loss1}, attacker net {net1}, notional {n1}");
    // RT-B-3 (fixed): the cap is sized from the Oracle's own LP, so stuffing the pool changes nothing: the stuffed
    // run is capped exactly like the control (the ~21 PTS both runs show is the same token mark-to-market).
    assert!(n1 <= n0 + 1_000, "stuffing must not grow the position: {n1} vs {n0}");
    assert!(loss1 <= loss0 + 1_000, "Tempo loses {loss1} stuffed vs {loss0} control");
    assert!(net1 <= net0 + 1_000_000, "attacker nets +{net1} stuffed vs +{net0} control");
}

/// Average Oracle return over YES/NO outcomes and the attacker's EV at a fair 50/50 prior.
fn seed_price_scenario(id: u64, price_bps: u16, attack: bool) -> (u64, i128) {
    let mut env = Env::new();
    let k = env.create_market_funded(id, 1_200, price_bps, 1_000 * UNIT);
    let (att, coll) = env.user(5_000 * UNIT);
    let (ay, an) = env.trader_accounts(&att.pubkey(), &k);
    let c0 = env.balance(&coll);
    if attack {
        // the creator's accomplice pulls the pool up to the fair 50% with real swaps
        for _ in 0..300 {
            let spot = onair_perps::live_spot_ppm(&env.pm_market(&k), env.now()).unwrap();
            if spot >= 500_000 {
                break;
            }
            let ix = env.swap_ix(&k, &att.pubkey(), coll, ay, an, true, 10 * UNIT);
            env.ok(&[ix], &att, &[]);
        }
    }
    let (yb, nb) = (env.balance(&ay), env.balance(&an));
    let spent = (c0 - env.balance(&coll)) as i128;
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
        let ev = events::<onair_markets::LiquidityCollected>(&meta.logs).pop().unwrap();
        total += ev.returned;
        env.svm = saved;
    }
    (total / 2, ev)
}

/// RT-B-6: create_market takes `initial_price_bps` from the market creator (pm-AMM accepts 1%..99%), onair_markets
/// does not bound it, and the Oracle then seeds a pool priced there. A creator (or accomplice) who sets 1% and
/// buys YES back up to 50% takes the Oracle's seed at no risk, whatever the outcome.
#[test]
fn rtb6_creator_chosen_seed_price_is_an_oracle_giveaway() {
    let (ctl_oracle, ctl_att) = seed_price_scenario(10_101, 5000, false);
    // RT-B-5 (fixed): a creator market may only open at 45%..55% (the 1% attack is refused on chain, see
    // audit_markets_perps::rtb6_creator_seed_price_is_bounded); even the worst in-band price costs the Oracle little.
    let (atk_oracle, atk_att) = seed_price_scenario(10_102, 4_500, true);
    println!("control: oracle avg return {ctl_oracle} (seed 1000000000), attacker EV {ctl_att}");
    println!("attack : oracle avg return {atk_oracle}, attacker EV at fair 50/50 prior {atk_att}");
    assert!(atk_oracle * 100 >= ctl_oracle * 95, "oracle returns {atk_oracle} of 1000 PTS");
    assert!(atk_att <= 60_000_000, "attacker EV +{atk_att} on a 1000 PTS seed");
}

/// R2: third-party liquidity added after the Oracle's seed (before listing) neither raises nor shrinks the cap.
#[test]
fn r2_third_party_lp_does_not_move_the_perp_cap() {
    let cap = |stuff: u64| -> u64 {
        let mut env = Env::new();
        let secs = 3_600;
        let k = env.create_market_funded(77, secs, 5000, 1_000 * UNIT);
        let (att, coll) = env.user(stuff + 100_000 * UNIT);
        if stuff > 0 {
            let ix = pm_deposit_ix(&env, &k, &att.pubkey(), coll, stuff);
            env.ok(&[ix], &att, &[]);
        }
        let now = env.now();
        let cut = onair_perps::latest_cut(now, now + secs);
        let (cix, pk) = env.create_perp_ix(&k, 0, cut, false, 1);
        let a = env.admin.insecure_clone();
        env.ok(&[cix], &a, &[]);
        env.perp(&pk).oi_cap
    };
    let base = cap(0);
    let stuffed = cap(500_000 * UNIT);
    println!("cap alone {base}, with a 500x third-party LP {stuffed}");
    assert!(stuffed > 0, "a stuffed pool must not zero the cap");
    assert!(stuffed <= base, "a stuffed pool must not raise the cap");
    assert!(stuffed * 100 >= base * 90, "a stuffed pool must not shrink the cap by more than 10%: {stuffed} vs {base}");
}
