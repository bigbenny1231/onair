//! End-to-end scenarios across all seven Onair programs plus the partner programs (pm-AMM, Meteora
//! DBC), with nothing mocked but plain token balances of test wallets. Each scenario checks the
//! INTERFACES.md invariants it touches: payouts never exceed the pool, winners never get back less
//! than their stake, ride cash-outs never exceed shares x index, vault free + reserved equals its
//! treasury and outstanding equals the allowances' outstanding, no call after lock, excluded wallets
//! rejected, and money is conserved across every ledger.
//!
//! Build first: scripts/chain/test-all.sh (or the build scripts it calls), then
//!   cargo test -p onair-litesvm-tests --test e2e
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;

use anchor_lang::{InstructionData, ToAccountMetas};
use calls_helpers::{self as ch, kp, ok, Env as CallsEnv, UNIT};
use onair_calls::errors::CallsError as E;
use onair_calls::events as cev;
use onair_calls::state::{phase, ride_status};
use onair_math::calls as m;
use onair_proof::{grade, outcome, panel_kind, status};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

fn sentinel(env: &CallsEnv) -> (quorum_vaults::Vault, quorum_vaults::Allowance) {
    let v = env.sentinel.as_ref().unwrap();
    (v.state(&env.svm), env.get(&v.allowance(&onair_calls::ID)))
}

/// (a) House call: sealed secret on open, Sentinel seeds both sides from a real vault, placements,
/// lock records the drand round, the house reveals the window and settles Grade R with its feed key
/// through the Ed25519 precompile, settle_call pays winners and repays the vault (gain booked).
#[test]
fn a_house_call_seeded_by_sentinel_settles_grade_r() {
    let mut env = CallsEnv::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    env.setup_sentinel();
    let (v0, _) = sentinel(&env);
    let keeper = env.keeper.insecure_clone();
    let (y1, y2, n1) = (env.user(5_000), env.user(5_000), env.user(5_000));
    let seed = 100 * UNIT;

    let mut args = env.args(&stream);
    args.seed_each = seed;
    let (r, call) = env.try_open(&keeper, &stream, args);
    let meta = ok(r);
    assert!(meta.logs.iter().any(|l| l.contains(&format!("Program {} invoke", quorum_vaults::ID))), "real Sentinel draw");
    let c = env.call(&call);
    assert_eq!(c.secret_hash, ch::window_hash(&call), "sealed secret is the window commitment");
    let w: onair_proof::Commitment = env.get(&env.wpda(&call));
    assert_eq!((w.hash, w.revealed), (c.secret_hash, false));
    let (v1, a1) = sentinel(&env);
    assert_eq!((a1.outstanding, v1.outstanding, v1.free), (2 * seed, 2 * seed, v0.free - 2 * seed));
    env.check_conservation();

    ok(env.place(&y1, &call, YES, 400 * UNIT));
    ok(env.place(&y2, &call, YES, 100 * UNIT));
    ok(env.place(&n1, &call, NO, 200 * UNIT));
    let c = env.call(&call);
    env.set_time(c.lock_at);
    ch::assert_err(env.place(&n1, &call, NO, UNIT), E::CallLocked); // no call after lock
    ok(env.lock(&call));
    let c = env.call(&call);
    assert_eq!(c.drand_round, m::drand_watch_round(c.lock_at).unwrap(), "lock records the drand round");

    env.set_time(c.watch_ends_at);
    env.set_verdict(&call, outcome::NO, status::PROVISIONAL, c.drand_round);
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.grade, v.outcome, v.drand_round), (grade::REPLAY, outcome::NO, c.drand_round));
    let w: onair_proof::Commitment = env.get(&env.wpda(&call));
    assert!(w.revealed && w.secret == ch::window_secret(&call) && w.drand_round == c.drand_round);

    let meta = ok(env.settle(&call));
    let c = env.call(&call);
    assert_eq!(c.phase, phase::SETTLED);
    // settle recorded the pot on the verdict through onair_proof record_pot (calls CALLER_AUTH)
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).pot, c.yes_pool + c.no_pool);
    assert_eq!(ch::events::<cev::CallPotRecorded>(&meta.logs)[0].pot, c.yes_pool + c.no_pool);
    // vault repay rule: repay closes the 2-seed principal, the excess of the winning seed is booked as gain
    let (w_pool, l_pool) = (200 * UNIT + seed, 500 * UNIT + seed);
    let back = m::payout(seed, w_pool, l_pool).unwrap();
    let rep = &ch::events::<cev::SeedRepaid>(&meta.logs)[0];
    assert_eq!((rep.principal, rep.returned, rep.loss, rep.gain), (2 * seed, back, 0, back - 2 * seed));
    let gb = ch::events::<quorum_vaults::GainBooked>(&meta.logs);
    assert_eq!(gb.len(), 1);
    assert_eq!(gb[0].amount, back - 2 * seed);
    let (v2, a2) = sentinel(&env);
    assert_eq!((a2.outstanding, v2.outstanding), (0, 0), "Sentinel draw closed");
    assert_eq!(v2.free, v0.free + back - 2 * seed);
    assert_eq!(v2.total_gain, v0.total_gain + back - 2 * seed);

    // winners paid, never below stake, never above the pool
    let before = env.balance(&kp(&n1));
    ok(env.claim(&call, &kp(&n1)));
    let got = env.balance(&kp(&n1)) - before;
    assert_eq!(got, m::payout(200 * UNIT, w_pool, l_pool).unwrap());
    assert!(got >= 200 * UNIT);
    ok(env.claim(&call, &kp(&y1)));
    ok(env.claim(&call, &kp(&y2)));
    let c = env.call(&call);
    assert!(c.paid_out + c.fee_total <= c.yes_pool + c.no_pool);
    env.check_conservation();
}

fn dispute_payout_ix(env: &CallsEnv, call: &Pubkey, owner: &Pubkey) -> Instruction {
    let c = env.call(call);
    let s = env.stream(&c.stream);
    let verdict = env.vpda(call);
    ch::calls_ix(
        onair_calls::accounts::ClaimDisputePayout {
            stream: c.stream,
            call: *call,
            position: ch::position_pda(call, owner),
            wallet: ch::wallet_pda(owner, s.mode),
            verdict,
            dispute: ch::stack::h::p::dispute(&verdict),
            core_config: ch::core_config_pda(),
            caller_auth: ch::caller_auth(),
            core_vault_auth: ch::stack::h::p::vault_auth(),
            dispute_pool: ch::stack::h::p::dispute_pool(s.mode),
            treasury: ch::treasury_pda(s.mode),
            escrow: ch::escrow_pda(s.mode),
            token_program: anchor_spl::token::spl_token::ID,
            core_program: onair_core::ID,
        },
        onair_calls::instruction::ClaimDisputePayout {},
    )
}

/// (b) Creator call with exposure through real core, a Grade M (AI fast path) verdict, a dispute
/// that a resolver panel overturns: the creator's bond is slashed into the core dispute pool, the
/// wronged side is paid from it pro rata, and the winners already paid keep every unit.
#[test]
fn b_creator_call_grade_m_overturned_pays_wronged_side_from_dispute_pool() {
    let mut env = CallsEnv::new();
    let creator = env.creator(false);
    let auth = kp(&creator);
    let stream = env.create_stream(&creator, 1, None);
    let (a, b, c_, d) = (env.user(5_000), env.user(5_000), env.user(5_000), env.user(5_000));
    let bad = env.user(100);
    env.exclude(&kp(&bad), 3);
    let args = env.args(&stream);
    let call = env.open(&creator, &stream, args);
    ch::assert_err(env.place(&bad, &call, YES, UNIT), E::Excluded); // excluded wallets rejected
    ok(env.place(&a, &call, YES, 600 * UNIT));
    ok(env.place(&b, &call, YES, 200 * UNIT));
    ok(env.place(&c_, &call, NO, 300 * UNIT));
    ok(env.place(&d, &call, NO, 100 * UNIT));
    let creator_pda = ch::creator_pda(&auth);
    let cr: onair_core::Creator = env.get(&creator_pda);
    assert_eq!(cr.exposure[0], 1_200 * UNIT, "placements add exposure in core by CPI");
    let bond0 = cr.bond[0];

    env.warp(12);
    ok(env.lock(&call));
    env.warp(30);
    // Grade M: both models agree with high confidence -> PROVISIONAL at once
    ch::stack::h::ok(env.stack.ai_verdict(&mut env.svm, &auth, &call, 0, outcome::YES, true, 9_500));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.grade, v.status, v.outcome), (grade::MOMENT, status::PROVISIONAL, outcome::YES));
    ok(env.settle(&call));
    let call_s = env.call(&call);
    assert_eq!((call_s.phase, call_s.outcome), (phase::SETTLED, YES));
    assert_eq!(env.get::<onair_core::Creator>(&creator_pda).exposure[0], 0, "exposure released");
    let pot = call_s.yes_pool + call_s.no_pool;
    assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).pot, pot);
    for u in [&a, &b, &c_, &d] {
        ok(env.claim(&call, &kp(u)));
    }
    let paid_a = env.balance(&kp(&a));
    let paid_b = env.balance(&kp(&b));
    assert_eq!(paid_a, 5_000 * UNIT - 600 * UNIT + m::payout(600 * UNIT, 800 * UNIT, 400 * UNIT).unwrap());
    env.check_conservation();

    // dispute: bond = 10% of the pot clamped to [5, 50] points
    let resolvers: Vec<Keypair> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let (_disputer, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, outcome::NO, 100 * UNIT);
    ch::stack::h::ok(r);
    let dbond = (pot / 10).clamp(5 * UNIT, 50 * UNIT);
    assert_eq!(ch::stack::h::token_balance(&env.svm, &dtoken), 100 * UNIT - dbond);
    ch::stack::h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &resolvers, |i| if i == 4 { outcome::YES } else { outcome::NO });
    let pool_key = ch::stack::h::p::dispute_pool(0);
    let pool0 = ch::stack::h::token_balance(&env.svm, &pool_key);
    ch::stack::h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!((v.status, v.outcome, v.original_outcome), (status::OVERTURNED, outcome::NO, outcome::YES));
    let disp: onair_proof::Dispute = env.get(&ch::stack::h::p::dispute(&env.vpda(&call)));
    let slash = pot.max(dbond).min(bond0);
    assert_eq!((disp.slashed, disp.reward), (slash, dbond.min(slash)));
    let cr: onair_core::Creator = env.get(&creator_pda);
    assert_eq!((cr.bond[0], cr.slashed[0]), (bond0 - slash, slash), "creator bond slashed");
    let budget = disp.slashed - disp.reward;
    assert_eq!(ch::stack::h::token_balance(&env.svm, &pool_key), pool0 + budget);
    assert_eq!(ch::stack::h::token_balance(&env.svm, &dtoken), 100 * UNIT + dbond, "disputer: bond back plus reward");

    // winners have nothing owed and keep what they were paid
    let k = env.keeper.insecure_clone();
    let ix = dispute_payout_ix(&env, &call, &kp(&a));
    ch::assert_err(env.send(&[ix], &k, &[]), E::NothingOwed);
    // the wronged NO side: entitled under NO minus received (0), scaled by budget / cap
    let call_s = env.call(&call);
    let (w, l) = (call_s.no_pool, call_s.yes_pool);
    let cap = m::payout(400 * UNIT, w, l).unwrap();
    let mut total = 0;
    for (u, stake) in [(&c_, 300 * UNIT), (&d, 100 * UNIT)] {
        let owed = m::payout(stake, w, l).unwrap();
        let want = ((owed as u128) * (budget.min(cap) as u128) / (cap as u128)) as u64;
        let before = env.balance(&kp(u));
        let ix = dispute_payout_ix(&env, &call, &kp(u));
        let meta = ok(env.send(&[ix], &k, &[]));
        let ev = &ch::events::<cev::CallDisputePaid>(&meta.logs)[0];
        assert_eq!((ev.entitled, ev.amount, ev.outcome, ev.original_outcome), (owed, want, outcome::NO, outcome::YES));
        assert_eq!(env.balance(&kp(u)) - before, want);
        total += want;
        // once only
        let ix = dispute_payout_ix(&env, &call, &kp(u));
        ch::assert_err(env.send(&[ix], &k, &[]), E::AlreadyClaimed);
    }
    assert!(total <= budget, "never more than the slashed bond less the reward");
    assert_eq!(env.call(&call).dispute_paid, total);
    assert_eq!(ch::stack::h::token_balance(&env.svm, &pool_key), pool0 + budget - total);
    assert_eq!((env.balance(&kp(&a)), env.balance(&kp(&b))), (paid_a, paid_b), "winners untouched");
    // the dispute pool payout entered escrow and sits in the owners' wallets
    env.check_conservation();
}

/// (c) A house Ride across three seeded rungs with a cash-out between rungs, Grade R verdicts.
#[test]
fn c_ride_three_rungs_with_cash_out() {
    let mut env = CallsEnv::new();
    let house = env.creator(true);
    let stream = env.create_stream(&house, 1, None);
    env.setup_sentinel();
    let keeper = env.keeper.insecure_clone();
    let ride = env.start_ride(&house, &stream, NO);
    let (r1, r2) = (env.user(5_000), env.user(5_000));
    let (yc, nc) = (env.user(20_000), env.user(20_000));
    ok(env.join(&r1, &ride, 1_000 * UNIT));
    ok(env.join(&r2, &ride, 500 * UNIT));
    let seed = 50 * UNIT;
    let mut index_prev = m::INDEX_SCALE;
    for rung_n in 1..=3u8 {
        let mut args = env.args(&stream);
        args.ride_rung = true;
        args.seed_each = seed;
        let (r, call) = env.try_open(&keeper, &stream, args);
        ok(r);
        let cc = env.call(&call);
        assert_eq!(cc.ride, ride);
        ok(env.place(&yc, &call, YES, 400 * UNIT));
        ok(env.place(&nc, &call, NO, 300 * UNIT));
        let c = env.call(&call);
        env.set_time(c.lock_at);
        ch::assert_err(env.cash_out(&r1, &ride), E::RideLocked);
        ok(env.lock(&call));
        let c = env.call(&call);
        env.set_time(c.watch_ends_at);
        env.set_verdict(&call, outcome::NO, status::PROVISIONAL, c.drand_round);
        assert_eq!(env.get::<onair_proof::Verdict>(&env.vpda(&call)).grade, grade::REPLAY);
        ok(env.settle(&call));
        let rd = env.ride(&ride);
        assert_eq!((rd.rungs, rd.status), (rung_n as u32, ride_status::ACTIVE));
        assert!(rd.index > index_prev, "surviving a rung raises the index");
        index_prev = rd.index;
        // riders' claim on the ride never exceeds what it holds
        assert!(m::ride_value(rd.total_shares, rd.index).unwrap() <= rd.balance);
        ok(env.claim(&call, &kp(&yc)));
        ok(env.claim(&call, &kp(&nc)));
        let (_, al) = sentinel(&env);
        assert_eq!(al.outstanding, 0, "rung {rung_n}: seeds repaid");
        env.check_conservation();
        if rung_n == 1 {
            // between rungs r2 cashes out at shares x index
            let rp: onair_calls::state::RidePosition = env.get(&ch::rider_pda(&ride, &kp(&r2)));
            let want = m::ride_value(rp.shares, rd.index).unwrap();
            let before = env.balance(&kp(&r2));
            let meta = ok(env.cash_out(&r2, &ride));
            assert_eq!(env.balance(&kp(&r2)) - before, want);
            assert_eq!(ch::events::<cev::RideCashedOut>(&meta.logs)[0].payout, want);
            assert!(want as u128 <= rp.shares as u128 * rd.index as u128 / m::INDEX_SCALE as u128);
            assert!(want > 500 * UNIT);
        }
    }
    // after three rungs r1 cashes out the rest
    let rd = env.ride(&ride);
    let rp: onair_calls::state::RidePosition = env.get(&ch::rider_pda(&ride, &kp(&r1)));
    let want = m::ride_value(rp.shares, rd.index).unwrap();
    let before = env.balance(&kp(&r1));
    ok(env.cash_out(&r1, &ride));
    assert_eq!(env.balance(&kp(&r1)) - before, want);
    assert!(want > 1_000 * UNIT, "three survived rungs pay above the stake");
    env.check_conservation();
}

// ------------------------------------------------------------------ perps and markets

use perps_helpers::{self as ph, Env as PerpEnv};

fn expect_pnl(side: u8, entry: u64, mark: u64, c: u64, lev: u64, reserve: u64) -> i128 {
    const ONE: i128 = 1_000_000;
    let (e, now) = if side == 0 { (entry as i128, mark as i128) } else { (ONE - entry as i128, ONE - mark as i128) };
    let num = c as i128 * lev as i128 * (now - e);
    let raw = if num >= 0 { num / e } else { -((-num + e - 1) / e) };
    raw.clamp(-(c as i128), reserve as i128)
}

/// Swap on pm-AMM (real), then let the mark catch up (wave 1g: a sample moves at most 10 points, so a poke a
/// second for a few seconds) and cover a whole 15 s window (a poke every 5 s). Gives the mark.
fn move_mark_by_swap(env: &mut PerpEnv, k: &ph::PerpKeys, trader: &Keypair, coll: Pubkey, yes: Pubkey, no: Pubkey, buy_yes: bool, amount: u64) -> u64 {
    let ix = env.swap_ix(&k.m, &trader.pubkey(), coll, yes, no, buy_yes, amount);
    env.ok(&[ix], trader, &[]);
    keep_mark_live(env, k, 8, 15);
    env.perp(k).last_mark
}

/// `catch_up` pokes one second apart, then a poke every 5 s for `hold` seconds (the real pool, untouched).
fn keep_mark_live(env: &mut PerpEnv, k: &ph::PerpKeys, catch_up: usize, hold: i64) {
    for _ in 0..catch_up {
        env.poke(k);
        env.warp(1);
    }
    env.poke(k);
    let mut left = hold;
    while left > 0 {
        let step = left.min(5);
        env.warp(step);
        env.poke(k);
        left -= step;
    }
}

/// (d) Perp open and close against the real Tempo vault and the real pm-AMM mark moved by swaps.
#[test]
fn d_perp_round_trip_on_real_tempo_and_pm_amm_mark() {
    let mut env = PerpEnv::new();
    let k = env.setup_perp(41, onair_perps::kind::CONTINUOUS, false, 0, 3_600);
    let (t, tok) = env.user(20_000 * UNIT);
    let (ty, tn) = env.trader_accounts(&t.pubkey(), &k.m);
    let entry_mark = move_mark_by_swap(&mut env, &k, &t, tok, ty, tn, true, 500 * UNIT);
    assert!(entry_mark > 500_000, "buying YES lifted the mark: {entry_mark}");

    let (u, ut) = env.user(1_000 * UNIT);
    let tempo0 = env.tempo.state(&env.svm);
    let tracked = |env: &PerpEnv| env.balance(&ut) as u128 + env.balance(&env.tempo_treasury) as u128 + env.balance(&k.escrow) as u128;
    let start = tracked(&env);
    let (pos, meta) = env.open(&k, &u, ut, 0, 100 * UNIT, 3);
    let op = ph::events::<onair_perps::PositionOpened>(&meta.logs).pop().unwrap();
    assert_eq!(op.entry, entry_mark);
    let al: quorum_vaults::Allowance = env.get_anchor(&env.tempo.allowance(&onair_perps::ID));
    assert_eq!(al.outstanding, op.reserve, "the reserve is a real Tempo draw");
    assert_eq!(env.balance(&k.escrow), op.collateral + op.reserve);
    env.check_vaults();

    // more YES buying moves the mark up; the long closes in gain
    let exit_mark = move_mark_by_swap(&mut env, &k, &t, tok, ty, tn, true, 1_500 * UNIT);
    assert!(exit_mark > entry_mark);
    let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    let meta = env.ok(&[env.poke_ix(&k), ix], &u, &[]);
    let cl = ph::events::<onair_perps::PositionClosed>(&meta.logs).pop().unwrap();
    let pnl = expect_pnl(0, op.entry, cl.mark, op.collateral, 3, op.reserve);
    assert!(pnl > 0);
    assert_eq!(cl.pnl as i128, pnl - cl.borrow_fee as i128);
    assert_eq!(cl.payout + cl.vault_repaid + cl.vault_income, op.collateral + op.reserve);
    assert!(cl.payout <= op.collateral + op.reserve, "payout bounded by collateral + reserve");
    let al: quorum_vaults::Allowance = env.get_anchor(&env.tempo.allowance(&onair_perps::ID));
    assert_eq!(al.outstanding, 0, "repay closed the reserve draw");
    let tempo1 = env.tempo.state(&env.svm);
    assert_eq!(tempo1.total_gain, tempo0.total_gain + op.open_fee + cl.vault_income, "fee and income booked as gain");
    assert_eq!(env.balance(&k.escrow), 0);
    assert_eq!(tracked(&env), start, "tokens conserved across trader, escrow and Tempo");
    env.check_vaults();
}

/// Wave 1g item 2 (the proven attack): after the cut a same-transaction "buy 3000 YES, poke, sell back", then a
/// poke 16 s later, carried the pushed spot over the whole window and settled a 10x long at the pushed mark (500000
/// to 792593, 100 collateral paid 400). Now no poke lands at or after the cut and settle_cut averages the samples
/// taken before it; before the cut one pushed sample moves at most 10 points and counts for at most 5 of the 15 s;
/// and a lone pushed sample with nobody poking after it never makes a settlement mark.
#[test]
fn perp_cut_mark_manipulation_refused() {
    use onair_markets::pm_amm::types::SwapDirection;
    let mut env = PerpEnv::new();
    let (a, atok) = env.user(50_000 * UNIT);
    // the attacker's same-second round trip: how many YES 3000 buys, probed on a copy of the chain
    let round_trip = |env: &mut PerpEnv, k: &ph::PerpKeys, ay: Pubkey, an: Pubkey| -> Vec<Instruction> {
        let buy = env.swap_ix(&k.m, &a.pubkey(), atok, ay, an, true, 3_000 * UNIT);
        let saved = env.svm.clone();
        let before = env.balance(&ay);
        env.ok(&[buy.clone()], &a, &[]);
        let got = env.balance(&ay) - before;
        env.svm = saved;
        let sell = env.swap_dir_ix(&k.m, &a.pubkey(), atok, ay, an, SwapDirection::YesToUsdc, got);
        vec![buy, env.poke_ix(k), sell]
    };
    let poke_every_5s_until = |env: &mut PerpEnv, k: &ph::PerpKeys, t: i64| {
        while env.now() + 5 <= t {
            env.warp(5);
            env.poke(k);
        }
        let d = t - env.now();
        if d > 0 {
            env.warp(d);
        }
    };

    // Perp 1: honest keeper, attack before and after the cut.
    let k = env.setup_perp(43, onair_perps::kind::CONTINUOUS, false, 0, 600); // cut at +570 s
    let (ay, an) = env.trader_accounts(&a.pubkey(), &k.m);
    keep_mark_live(&mut env, &k, 0, 15);
    let honest = env.perp(&k).last_mark;
    let (u, ut) = env.user(1_000 * UNIT);
    let (pos, _) = env.open(&k, &u, ut, 0, 100 * UNIT, 10);
    let cut = env.perp(&k).cut_ts;
    poke_every_5s_until(&mut env, &k, cut - 16);
    env.poke(&k);
    // before the cut: the round trip lands, but the sample it records is clamped to +10 points
    let ixs = round_trip(&mut env, &k, ay, an);
    let meta = env.ok(&ixs, &a, &[]);
    let pushed = ph::events::<onair_perps::MarkPoked>(&meta.logs).pop().unwrap();
    assert!(pushed.spot > honest + onair_math::perps::MAX_SPOT_STEP_PPM, "the swap pushed the pool spot far: {}", pushed.spot);
    let p = env.perp(&k);
    assert!(p.ring[p.ring_head as usize].spot as u64 <= honest + onair_math::perps::MAX_SPOT_STEP_PPM + 2_000, "recorded sample clamped");
    // the keeper keeps poking every 5 s up to the cut
    poke_every_5s_until(&mut env, &k, cut - 1);
    env.poke(&k);
    // after the cut: the same round trip (and a poke alone) is refused
    env.warp(cut - env.now() + 1);
    let ixs = round_trip(&mut env, &k, ay, an);
    env.fails(&ixs, &a, &[], "PastCut");
    env.warp(16);
    env.fails(&[env.poke_ix(&k)], &a, &[], "PastCut");
    let cranker = env.keeper.insecure_clone();
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &pos, &u.pubkey(), ut);
    let cl = ph::events::<onair_perps::PositionClosed>(&env.ok(&[ix], &cranker, &[]).logs).pop().unwrap();
    // one clamped sample for at most 5 of the 15 s: at most a third of 10 points (plus the pool's own drift)
    println!("honest {honest} pushed spot {} settle mark {} payout {}", pushed.spot, cl.mark, cl.payout);
    let moved = (cl.mark as i64 - honest as i64).unsigned_abs();
    assert!(moved <= onair_math::perps::MAX_SPOT_STEP_PPM / 3 + 2_000, "settle mark {} vs honest {honest}", cl.mark);
    assert!(cl.payout < 200 * UNIT, "a 10x long on 100 no longer settles near 400: {}", cl.payout);

    // Perp 2: nobody pokes after the pushed sample: no settlement mark at the cut (settle_outcome decides).
    let k2 = env.setup_perp(44, onair_perps::kind::CONTINUOUS, false, 0, 600);
    let (by, bn) = env.trader_accounts(&a.pubkey(), &k2.m);
    keep_mark_live(&mut env, &k2, 0, 15);
    let (u2, ut2) = env.user(1_000 * UNIT);
    let (pos2, _) = env.open(&k2, &u2, ut2, 0, 100 * UNIT, 10);
    let cut2 = env.perp(&k2).cut_ts;
    poke_every_5s_until(&mut env, &k2, cut2 - 16);
    let ixs = round_trip(&mut env, &k2, by, bn);
    env.ok(&ixs, &a, &[]);
    env.warp(cut2 - env.now() + 1);
    let ix = env.exit_ix(&k2, "settle_cut", &cranker.pubkey(), &pos2, &u2.pubkey(), ut2);
    env.fails(&[ix], &cranker, &[], "StaleMark");
    assert_eq!(env.perp(&k2).settle_kind, onair_perps::settle_kind::NONE);
}

fn resolve_ix(env: &PerpEnv, k: &ph::MarketKeys, cranker: &Pubkey) -> Instruction {
    Instruction {
        program_id: onair_markets::ID,
        accounts: onair_markets::accounts::Resolve {
            cranker: *cranker,
            link: k.link,
            authority: k.authority,
            pm_market: k.pm_market,
            verdict: env.verdict_of(&k.link),
            pm_amm_program: ph::pm_amm_id(),
        }
        .to_account_metas(None),
        data: onair_markets::instruction::Resolve {}.data(),
    }
}

fn collect_ix(env: &PerpEnv, k: &ph::MarketKeys, cranker: &Pubkey) -> Instruction {
    Instruction {
        program_id: onair_markets::ID,
        accounts: onair_markets::accounts::CollectLiquidity {
            cranker: *cranker,
            link: k.link,
            authority: k.authority,
            pm_market: k.pm_market,
            collateral_mint: env.pts_mint,
            yes_mint: k.yes_mint,
            no_mint: k.no_mint,
            pm_vault: k.pm_vault,
            stage: k.stage,
            lp_yes: k.lp_yes,
            lp_no: k.lp_no,
            ret: k.ret,
            lp_position: k.lp_position,
            oracle_vault: env.oracle_vault,
            allowance: ph::allowance(&env.oracle_vault, &onair_markets::ID),
            oracle_treasury: env.oracle_treasury,
            grantee_auth: ph::grantee(&onair_markets::ID),
            quorum_vaults_program: quorum_vaults::ID,
            pm_amm_program: ph::pm_amm_id(),
            system_program: ph::system(),
            token_program: ph::spl_token(),
        }
        .to_account_metas(None),
        data: onair_markets::instruction::CollectLiquidity {}.data(),
    }
}

/// (e) A market resolved from a real verdict: Grade M with the models split goes to a review panel of
/// staked resolvers, which rules YES; the dispute window passes and finalize makes it FINAL; resolve
/// settles pm-AMM and the Oracle liquidity comes home through repay + book_gain.
#[test]
fn e_market_resolved_from_real_review_panel_verdict() {
    let mut env = PerpEnv::new();
    let k = env.create_market(9_501, 1_800, 5000);
    env.deposit(&k, 1_000 * UNIT);
    let al: quorum_vaults::Allowance = env.get_anchor(&env.oracle.allowance(&onair_markets::ID));
    assert_eq!(al.outstanding, 1_000 * UNIT, "liquidity is a real Oracle draw");
    let (t, c) = env.user(1_000 * UNIT);
    let (y, n) = env.trader_accounts(&t.pubkey(), &k);
    let ix = env.swap_ix(&k, &t.pubkey(), c, y, n, true, 200 * UNIT);
    env.ok(&[ix], &t, &[]);

    let cr = env.keeper.insecure_clone();
    // The verdict can only be written once the market ended (wave 1f).
    let end = env.pm_market(&k).end_ts;
    let now = env.now();
    if now <= end {
        env.warp(end - now + 1);
    }
    env.set_verdict(k.link, outcome::YES, status::PENDING);
    env.fails(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[], "VerdictNotFinal");
    env.set_verdict(k.link, outcome::YES, status::FINAL); // review panel, then finalize after the window
    let v: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.link));
    assert_eq!((v.grade, v.outcome, v.status), (grade::MOMENT, outcome::YES, status::FINAL));
    let panel: onair_proof::Panel =
        env.get_anchor(&ph::pda(&[onair_proof::seeds::PANEL, env.verdict_of(&k.link).as_ref(), &[panel_kind::REVIEW]], &onair_proof::ID));
    assert!(panel.tallied && panel.result == outcome::YES);

    env.ok(&[resolve_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let pm = env.pm_market(&k);
    assert!(pm.resolved && pm.winning_side == 1);
    let ot0 = env.balance(&env.oracle_treasury.clone());
    let meta = env.ok(&[collect_ix(&env, &k, &cr.pubkey())], &cr, &[]);
    let ev = ph::events::<onair_markets::LiquidityCollected>(&meta.logs).pop().unwrap();
    assert_eq!(ev.principal, 1_000 * UNIT);
    assert_eq!(ev.returned, ev.principal - ev.loss + ev.gain);
    assert_eq!(env.balance(&env.oracle_treasury.clone()), ot0 + ev.returned);
    let al: quorum_vaults::Allowance = env.get_anchor(&env.oracle.allowance(&onair_markets::ID));
    assert_eq!(al.outstanding, 0);
    // the pm-AMM vault still covers every winning token
    assert!(env.balance(&k.pm_vault) >= env.balance(&y));
    env.check_vaults();
}

/// (f) A holder-only call on a creator stream whose coin is a real DBC-registered onair_coins coin:
/// only a wallet holding at least the threshold of that coin (bought on the DBC curve) may call.
#[test]
fn f_holder_only_call_gated_by_real_dbc_coin_balance() {
    let mut env = CallsEnv::new();
    ch::stack::load(&mut env.svm, onair_coins::ID, "onair_coins");
    ch::stack::load(&mut env.svm, ch::stack::DBC_ID, "dynamic_bonding_curve");
    let creator = env.creator(false);
    let holder = env.user(1_000);
    let outsider = env.user(1_000);

    // onair_coins + DBC on the same chain: screen, register (DBC pool by CPI), buy on the curve
    let svm = std::mem::take(&mut env.svm);
    let payer = Keypair::new();
    let mut cenv = onair_litesvm_tests::coins_helpers::Env { svm, payer };
    cenv.svm.airdrop(&cenv.payer.pubkey(), 1_000_000_000_000).unwrap();
    let coins_admin = cenv.funded();
    let mut t = coins_flow::setup_coins(cenv, coins_admin, creator.insecure_clone(), env.pts_mint);
    let (coin, _) = t.launch(0, "Blue Bots", "BLUE");
    let (holder_ata, bought) = t.buy(&coin, &holder, 50 * UNIT);
    let (outsider_ata, small) = t.buy(&coin, &outsider, UNIT);
    assert!(bought > 0 && small > 0 && small < bought);
    let reg: onair_coins::Coin = t.env.fetch(&coin.coin);
    assert_eq!((reg.base_mint, reg.creator_profile), (coin.base, ch::creator_pda(&kp(&creator))));
    env.svm = std::mem::take(&mut t.env.svm);

    let stream = env.create_stream(&creator, 7, Some(coin.base));
    let mut args = env.args(&stream);
    args.holder_threshold = bought;
    let call = env.open(&creator, &stream, args);
    // no coin account, then a real balance below the threshold: refused
    ch::assert_err(env.place(&outsider, &call, NO, UNIT), E::HolderGate);
    let ix = env.ix_place(&kp(&outsider), &kp(&outsider), &call, NO, UNIT, false, Some(outsider_ata));
    let o = outsider.insecure_clone();
    ch::assert_err(env.send(&[ix], &o, &[]), E::HolderGate);
    let ix = env.ix_place(&kp(&holder), &kp(&holder), &call, YES, 10 * UNIT, false, Some(holder_ata));
    let h = holder.insecure_clone();
    ok(env.send(&[ix], &h, &[]));
    // someone else's coin balance does not count
    let ix = env.ix_place(&kp(&outsider), &kp(&outsider), &call, NO, UNIT, false, Some(holder_ata));
    ch::assert_err(env.send(&[ix], &o, &[]), E::HolderGate);
    assert_eq!(env.call(&call).yes_pool, 10 * UNIT);
    env.check_conservation();
}

/// Events are decoded by their 8-byte discriminator, which Anchor derives from the event name alone,
/// so two programs emitting events with the same name collide in any client that reads logs from
/// cross-program transactions (the indexer included). Keep every event name unique across programs.
#[test]
fn event_names_are_unique_across_programs() {
    let root = format!("{}/../../programs", env!("CARGO_MANIFEST_DIR"));
    let mut seen: std::collections::BTreeMap<String, String> = Default::default();
    for prog in std::fs::read_dir(&root).unwrap() {
        let prog = prog.unwrap().path();
        let src = prog.join("src");
        if !src.is_dir() {
            continue;
        }
        let mut stack = vec![src];
        while let Some(dir) = stack.pop() {
            for f in std::fs::read_dir(&dir).unwrap() {
                let f = f.unwrap().path();
                if f.is_dir() {
                    stack.push(f);
                    continue;
                }
                let text = std::fs::read_to_string(&f).unwrap_or_default();
                let mut lines = text.lines();
                while let Some(l) = lines.next() {
                    if l.trim() != "#[event]" {
                        continue;
                    }
                    let next = lines.by_ref().map(str::trim).find(|x| !x.starts_with("#[") && !x.starts_with("///")).unwrap_or("");
                    if let Some(name) = next.strip_prefix("pub struct ").and_then(|r| r.split(|c: char| !c.is_alphanumeric() && c != '_').next()) {
                        let owner = prog.file_name().unwrap().to_string_lossy().to_string();
                        if let Some(prev) = seen.insert(name.to_string(), owner.clone()) {
                            assert_eq!(prev, owner, "event {name} is defined in both {prev} and {owner}");
                        }
                    }
                }
            }
        }
    }
    assert!(seen.len() > 50, "found {} events", seen.len());
}
