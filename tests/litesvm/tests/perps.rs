//! onair_perps LiteSVM tests. pm-AMM is the real program (built from source); for exact marks
//! the tests write the pool's reserves directly (perps read only reserves, l_zero, end_ts and
//! resolved). quorum_vaults draw/repay are CPI'd for real; while their bodies are stubs the
//! reserve draw is simulated with a direct token move, and repaid amounts stay in escrow
//! (tracked exactly through PositionClosed.vault_repaid).
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;
use perps_helpers::stack::h;

use onair_math::perps::{self as pm, Side, ONE};
use onair_perps::{exit, kind, PositionClosed, PositionOpened};
use solana_keypair::Keypair;
use solana_signer::Signer;

const LONG: u8 = 0;
const SHORT: u8 = 1;

fn closed(meta: &litesvm::types::TransactionMetadata) -> PositionClosed {
    let ev = events::<PositionClosed>(&meta.logs);
    assert_eq!(ev.len(), 1, "one PositionClosed");
    ev.into_iter().next().unwrap()
}

/// Exact expected pnl, written out independently of the library: gains floor, losses ceil,
/// clamped to [-collateral, reserve].
fn expect_pnl(side: u8, entry: u64, mark: u64, c: u64, lev: u64, reserve: u64) -> i128 {
    let (e, now) = if side == LONG { (entry as i128, mark as i128) } else { ((ONE - entry) as i128, (ONE - mark) as i128) };
    let num = c as i128 * lev as i128 * (now - e);
    let raw = if num >= 0 { num / e } else { -((-num + e - 1) / e) };
    raw.clamp(-(c as i128), reserve as i128)
}

struct Opened {
    pos: Pubkey,
    user: Keypair,
    token: Pubkey,
}
use anchor_lang::prelude::Pubkey;

/// A verdict on the perp's market link can only be written once the link ended (wave 1f).
fn to_end(env: &mut Env, k: &PerpKeys) {
    let link: onair_markets::MarketLink = env.get_anchor(&k.m.link);
    if env.now() < link.end_ts {
        h::set_time(&mut env.svm, link.end_ts);
    }
}

/// An account of an unrelated program: onair_proof reads no mode or timing from it (simulates a subject it
/// could not read when the verdict was written, to reach the consumers' backstops).
fn foreign_account() -> solana_account::Account {
    solana_account::Account { lamports: 1_000_000, data: vec![1u8; 8], owner: Pubkey::new_from_array([9u8; 32]), executable: false, rent_epoch: 0 }
}

fn open_user(env: &mut Env, k: &PerpKeys, side: u8, c: u64, lev: u8) -> (Opened, PositionOpened) {
    let (user, token) = env.user(10_000 * UNIT);
    let (pos, meta) = env.open(k, &user, token, side, c, lev);
    println!("open CU {}", meta.compute_units_consumed);
    let ev = events::<PositionOpened>(&meta.logs).pop().unwrap();
    (Opened { pos, user, token }, ev)
}

fn close(env: &mut Env, k: &PerpKeys, o: &Opened) -> litesvm::types::TransactionMetadata {
    let ix = env.exit_ix(k, "close", &o.user.pubkey(), &o.pos, &o.user.pubkey(), o.token);
    let u = o.user.insecure_clone();
    env.ok(&[env.poke_ix(k), ix], &u, &[])
}

fn assert_flat(env: &Env, k: &PerpKeys) {
    let p = env.perp(k);
    assert_eq!(p.total_collateral, 0);
    assert_eq!(p.total_reserved, 0);
    assert_eq!(p.open_positions, 0);
    assert_eq!(p.oi_long + p.oi_short, 0);
}

#[test]
fn open_and_close_long_exact_pnl() {
    let mut env = Env::new();
    let k = env.setup_perp(11, kind::CONTINUOUS, false, 0, 3_600);
    let entry = env.settle_mark_at_z(&k, 0);
    assert_eq!(entry, 500_000);
    let t0 = env.balance(&env.tempo_treasury.clone());
    let (o, ev) = open_user(&mut env, &k, LONG, 100 * UNIT, 10);
    // notional 1,000, fee 1 point, reserve min(3 x 100, 1000 x 0.5/0.5) = 300, knock-out 45c
    assert_eq!(ev.notional, 1_000 * UNIT);
    assert_eq!(ev.open_fee, UNIT);
    assert_eq!(ev.reserve, 300 * UNIT);
    assert_eq!(ev.ko_yes, 450_000);
    assert_eq!(ev.entry, 500_000);
    assert_eq!(env.balance(&o.token), 10_000 * UNIT - 101 * UNIT);
    assert_eq!(env.balance(&env.tempo_treasury.clone()), t0 - 300 * UNIT + UNIT, "fee in, reserve drawn");
    assert_eq!(env.balance(&k.escrow), 400 * UNIT);
    let p = env.perp(&k);
    assert_eq!((p.total_collateral, p.total_reserved, p.oi_long, p.open_positions), (100 * UNIT, 300 * UNIT, 1_000 * UNIT, 1));

    let exit = env.settle_mark_at_z(&k, 260_000); // Phi(0.26)
    let meta = close(&mut env, &k, &o);
    println!("close CU {}", meta.compute_units_consumed);
    let c = closed(&meta);
    let pnl = expect_pnl(LONG, 500_000, exit, 100 * UNIT, 10, 300 * UNIT);
    assert!(pnl > 0);
    assert_eq!(c.reason, exit::CLOSE);
    assert_eq!(c.payout as i128, 100 * UNIT as i128 + pnl);
    assert_eq!(c.pnl as i128, pnl);
    assert_eq!(env.balance(&o.token), 10_000 * UNIT - 101 * UNIT + c.payout);
    // vault: reserve back minus the trader's gain, no income
    assert_eq!(c.vault_loss as i128, pnl);
    assert_eq!(c.vault_repaid + c.vault_loss, 300 * UNIT);
    assert_eq!(c.vault_income, 0);
    assert!(!env.exists(&o.pos), "position closed");
    assert_flat(&env, &k);
}

#[test]
fn open_and_close_short_pnl_on_no_price() {
    let mut env = Env::new();
    let k = env.setup_perp(12, kind::MOMENT, false, 0, 3_600);
    let entry = env.settle_mark_at_z(&k, z_for_mark(600_000));
    let (o, ev) = open_user(&mut env, &k, SHORT, 200 * UNIT, 5);
    // short knock-out: NO falls to 80% of its entry, i.e. YES = 1 - 0.8 (1 - entry)
    assert_eq!(ev.ko_yes, ONE - (ONE - entry) * 4 / 5);
    let exit = env.settle_mark_at_z(&k, 0); // back to 50c: NO rose from ~40 to 50
    let c = closed(&close(&mut env, &k, &o));
    let pnl = expect_pnl(SHORT, entry, exit, 200 * UNIT, 5, ev.reserve);
    assert_eq!(c.payout as i128, 200 * UNIT as i128 + pnl);
    // the mock's bug divided by the YES entry: 200 x 5 x (entry - exit) / entry
    let buggy = 200 * UNIT as i128 * 5 * (entry as i128 - exit as i128) / entry as i128;
    assert_ne!(pnl, buggy);
    assert!(pnl > buggy, "NO-price pnl is larger when NO is the cheaper side");
    assert_flat(&env, &k);
}

#[test]
fn knockout_by_keeper_and_history_evidence() {
    let mut env = Env::new();
    let k = env.setup_perp(13, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (a, ev) = open_user(&mut env, &k, LONG, 100 * UNIT, 10);
    let (b, _) = open_user(&mut env, &k, LONG, 50 * UNIT, 10);
    assert_eq!(ev.ko_yes, 450_000);
    let keeper = env.keeper.insecure_clone();
    // not knocked yet
    let ix = env.exit_ix(&k, "knockout", &keeper.pubkey(), &a.pos, &a.user.pubkey(), a.token);
    env.fails(&[env.poke_ix(&k), ix], &keeper, &[], "NotKnocked");
    // the average dips to ~44c, then recovers to 50c
    env.settle_mark_at_z(&k, z_for_mark(440_000));
    env.warp(40);
    env.settle_mark_at_z(&k, 0);
    // keeper still knocks out A from the mark history
    let ix = env.exit_ix(&k, "knockout", &keeper.pubkey(), &a.pos, &a.user.pubkey(), a.token);
    let meta = env.ok(&[ix], &keeper, &[]);
    println!("knockout CU {}", meta.compute_units_consumed);
    let c = closed(&meta);
    assert_eq!((c.reason, c.payout), (exit::KNOCKOUT, 0));
    assert_eq!(c.vault_repaid, 300 * UNIT);
    assert_eq!(c.vault_income, 100 * UNIT, "lost collateral goes to Tempo");
    assert_eq!(c.pnl, -(100 * UNIT as i64));
    // B tries to close at 50c after the dip: it was knocked too, so it gets nothing
    let c = closed(&close(&mut env, &k, &b));
    assert_eq!((c.reason, c.payout), (exit::KNOCKOUT, 0));
    assert_eq!(env.balance(&b.token), 10_000 * UNIT - 50 * UNIT - UNIT / 2);
    assert_flat(&env, &k);
}

#[test]
fn gain_cap_is_k_times_collateral() {
    let mut env = Env::new();
    let k = env.setup_perp(14, kind::MOMENT, false, 0, 3_600);
    // plan worked example: moment market, long at ~60, 100 collateral, 5x
    let entry = env.settle_mark_at_z(&k, z_for_mark(600_000));
    let (o, ev) = open_user(&mut env, &k, LONG, 100 * UNIT, 5);
    assert_eq!(ev.reserve, 200 * UNIT, "K = 2 on moment markets");
    assert_eq!(ev.ko_yes, entry * 4 / 5);
    // odds jump to ~90: linear gain ~250, capped at 200, close pays 300
    env.settle_mark_at_z(&k, z_for_mark(900_000));
    let c = closed(&close(&mut env, &k, &o));
    assert_eq!(c.payout, 300 * UNIT);
    assert_eq!((c.vault_repaid, c.vault_loss), (0, 200 * UNIT));
    // continuous market: K = 3
    let k2 = env.setup_perp(15, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k2, 0);
    let (o2, ev2) = open_user(&mut env, &k2, LONG, 100 * UNIT, 20);
    assert_eq!(ev2.reserve, 300 * UNIT);
    env.settle_mark_at_z(&k2, z_for_mark(990_000));
    assert_eq!(closed(&close(&mut env, &k2, &o2)).payout, 400 * UNIT);
}

#[test]
fn leverage_limits_near_edges() {
    let mut env = Env::new();
    let k = env.setup_perp(16, kind::CONTINUOUS, false, 0, 3_600);
    let (user, token) = env.user(10_000 * UNIT);
    let try_open = |env: &mut Env, side: u8, lev: u8, needle: Option<&str>| {
        let (ix, _) = env.open_ix(&k, &user.pubkey(), token, side, 10 * UNIT, lev, if side == LONG { ONE } else { 0 });
        match needle {
            Some(n) => env.fails(&[ix], &user, &[], n),
            None => {
                env.ok(&[ix], &user, &[]);
            }
        }
    };
    // at 15 cents (and 85 cents) the curve allows 5x
    let m = env.settle_mark_at_z(&k, z_for_mark(150_000));
    assert!(m >= 150_000 && m < 151_000);
    assert_eq!(pm::max_leverage_at(m), 5);
    try_open(&mut env, LONG, 6, Some("LeverageTooHighHere"));
    try_open(&mut env, SHORT, 6, Some("LeverageTooHighHere"));
    try_open(&mut env, LONG, 5, None);
    let m = env.settle_mark_at_z(&k, z_for_mark(850_000));
    assert_eq!(pm::max_leverage_at(m), 5);
    try_open(&mut env, SHORT, 6, Some("LeverageTooHighHere"));
    try_open(&mut env, SHORT, 5, None);
    // inside 2 cents of an edge nothing opens
    env.settle_mark_at_z(&k, z_for_mark(10_000));
    try_open(&mut env, LONG, 1, Some("LeverageTooHighHere"));
    // at 50c: 20x ok, 21x out of range
    env.settle_mark_at_z(&k, 0);
    try_open(&mut env, LONG, 21, Some("BadLeverage"));
    try_open(&mut env, LONG, 0, Some("BadLeverage"));
    try_open(&mut env, LONG, 20, None);
    // moment markets cap at 5x even at 50c
    let km = env.setup_perp(17, kind::MOMENT, false, 0, 3_600);
    env.settle_mark_at_z(&km, 0);
    let (ix, _) = env.open_ix(&km, &user.pubkey(), token, LONG, 10 * UNIT, 6, ONE);
    env.fails(&[ix], &user, &[], "BadLeverage");
}

#[test]
fn borrow_fee_accrues_with_time() {
    let mut env = Env::new();
    let k = env.setup_perp(18, kind::CONTINUOUS, false, 10, 4 * 3_600); // 0.10% of notional per hour
    env.settle_mark_at_z(&k, 0);
    let (o, ev) = open_user(&mut env, &k, LONG, 100 * UNIT, 5);
    let opened_at = env.now();
    env.warp(2 * 3_600);
    env.set_pm_z(&k.m, 0);
    let meta = close(&mut env, &k, &o);
    let c = closed(&meta);
    let elapsed = (env.now() - opened_at) as u64;
    let due = pm::borrow_fee(ev.notional, 10, elapsed).unwrap();
    // two hours on 500 notional at 0.10%/h is about 1 point
    assert!(due >= UNIT && due < UNIT + UNIT / 100);
    assert_eq!(c.borrow_fee, due);
    assert_eq!(c.payout, 100 * UNIT - due);
    assert_eq!(c.vault_income, due);
    assert_eq!(c.vault_repaid, ev.reserve);
}

#[test]
fn freeze_moment_blocks_opens_not_closes() {
    let mut env = Env::new();
    let k = env.setup_perp(19, kind::MOMENT, true, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (o, _) = open_user(&mut env, &k, LONG, 100 * UNIT, 5);
    let keeper = env.keeper.insecure_clone();
    let now = env.now();
    // only the keeper, only on house perps, only one window ahead
    let (stranger, _) = env.user(0);
    env.fails(&[env.freeze_ix(&k, &stranger.pubkey(), now + 30)], &stranger, &[], "NotKeeper");
    env.fails(&[env.freeze_ix(&k, &keeper.pubkey(), now + 500)], &keeper, &[], "FreezeTooLong");
    env.ok(&[env.freeze_ix(&k, &keeper.pubkey(), now + 30)], &keeper, &[]);
    assert_eq!(env.perp(&k).frozen_until, now + 30);
    // opening during the watch window fails
    let (user, token) = env.user(1_000 * UNIT);
    let (ix, _) = env.open_ix(&k, &user.pubkey(), token, LONG, 10 * UNIT, 2, ONE);
    env.fails(&[env.poke_ix(&k), ix], &user, &[], "CloseOnly");
    // closing is still allowed
    let c = closed(&close(&mut env, &k, &o));
    assert_eq!(c.reason, exit::CLOSE);
    // after the window, opens work again (once the average covers a whole window: a poke every 5 s)
    env.warp(31);
    env.set_pm_z(&k.m, 0);
    env.poke(&k);
    env.hold_z(&k, 0, 15);
    env.open(&k, &user, token, LONG, 10 * UNIT, 2);
    // a non-house perp cannot be frozen
    let k2 = env.setup_perp(20, kind::MOMENT, false, 0, 3_600);
    let now = env.now();
    env.fails(&[env.freeze_ix(&k2, &keeper.pubkey(), now + 30)], &keeper, &[], "NotHouse");
}

#[test]
fn settle_cut_at_average_mark() {
    let mut env = Env::new();
    let k = env.setup_perp(21, kind::CONTINUOUS, false, 0, 600); // cut at +300 s (wave 1h: 300 s before the end)
    env.settle_mark_at_z(&k, 0);
    let (l, lev) = open_user(&mut env, &k, LONG, 100 * UNIT, 4);
    let (s, sev) = open_user(&mut env, &k, SHORT, 100 * UNIT, 4);
    let cut = env.perp(&k).cut_ts;
    // the cut averages the last CUT_TWAP_SECS (wave 1h): move the pool well before it
    env.warp(cut - env.now() - 150);
    let mark = env.settle_mark_at_z(&k, z_for_mark(550_000));
    // close-only in the last minute before the cut
    let left = cut - 55 - env.now();
    env.hold_z(&k, z_for_mark(550_000), left);
    let (u, t) = env.user(100 * UNIT);
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, LONG, UNIT, 1, ONE);
    env.fails(&[ix], &u, &[], "CloseOnly");
    // before the cut, settle_cut is refused
    let cranker = env.keeper.insecure_clone();
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    env.fails(&[ix], &cranker, &[], "BeforeCut");
    // the keeper keeps the average live (a poke every 5 s) up to the cut
    env.hold_z_to_cut(&k, z_for_mark(550_000));
    // past the cut: close and poke are refused, settle_cut latches the average at the cut and pays both
    env.warp(cut - env.now() + 1);
    let ix = env.exit_ix(&k, "close", &l.user.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    let lu = l.user.insecure_clone();
    env.fails(&[ix], &lu, &[], "PastCut");
    env.set_pm_z(&k.m, z_for_mark(550_000));
    env.fails(&[env.poke_ix(&k)], &cranker, &[], "PastCut");
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    let cl = closed(&env.ok(&[ix], &cranker, &[]));
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &s.pos, &s.user.pubkey(), s.token);
    let cs = closed(&env.ok(&[ix], &cranker, &[]));
    assert_eq!((cl.reason, cl.mark), (exit::CUT, mark));
    assert_eq!(cl.payout as i128, 100 * UNIT as i128 + expect_pnl(LONG, 500_000, mark, 100 * UNIT, 4, lev.reserve));
    assert_eq!(cs.payout as i128, 100 * UNIT as i128 + expect_pnl(SHORT, 500_000, mark, 100 * UNIT, 4, sev.reserve));
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::CUT);
    assert_flat(&env, &k);
    // nothing opens after settlement
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, LONG, UNIT, 1, ONE);
    env.fails(&[ix], &u, &[], "AlreadySettled");
}

#[test]
fn settle_outcome_yes_no_and_void() {
    let mut env = Env::new();
    let k = env.setup_perp(22, kind::MOMENT, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (l, lev) = open_user(&mut env, &k, LONG, 100 * UNIT, 3);
    let (s, _) = open_user(&mut env, &k, SHORT, 100 * UNIT, 3);
    let cranker = env.keeper.insecure_clone();
    // pending verdict is not usable
    to_end(&mut env, &k);
    env.set_verdict(k.m.link, onair_proof::outcome::YES, onair_proof::status::PENDING);
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    env.fails(&[ix], &cranker, &[], "VerdictNotReady");
    // Finding 5 (reviewer test c): a PROVISIONAL verdict can still be disputed, so nothing latches on it
    env.set_verdict(k.m.link, onair_proof::outcome::YES, onair_proof::status::PROVISIONAL);
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    env.fails(&[ix], &cranker, &[], "VerdictNotReady");
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::NONE);
    // final Yes: long settles at 1.0 (capped at 2x), short loses its collateral
    env.set_verdict(k.m.link, onair_proof::outcome::YES, onair_proof::status::FINAL);
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    let meta = env.ok(&[ix], &cranker, &[]);
    println!("settle_outcome CU {}", meta.compute_units_consumed);
    let cl = closed(&meta);
    assert_eq!((cl.reason, cl.mark), (exit::OUTCOME, ONE));
    assert_eq!(cl.payout, 100 * UNIT + lev.reserve);
    assert_eq!(lev.reserve, 200 * UNIT);
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &s.pos, &s.user.pubkey(), s.token);
    let cs = closed(&env.ok(&[ix], &cranker, &[]));
    assert_eq!(cs.payout, 0);
    assert_flat(&env, &k);

    // void: collateral back, reserve back to the vault
    let k2 = env.setup_perp(23, kind::CONTINUOUS, false, 50, 3_600);
    env.settle_mark_at_z(&k2, 0);
    let (v, vev) = open_user(&mut env, &k2, LONG, 100 * UNIT, 10);
    to_end(&mut env, &k2);
    env.set_verdict(k2.m.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    let ix = env.exit_ix(&k2, "settle_outcome", &cranker.pubkey(), &v.pos, &v.user.pubkey(), v.token);
    let cv = closed(&env.ok(&[ix], &cranker, &[]));
    assert_eq!((cv.reason, cv.payout, cv.borrow_fee), (exit::VOID, 100 * UNIT, 0));
    assert_eq!((cv.vault_repaid, cv.vault_loss, cv.vault_income), (vev.reserve, 0, 0));
    // No outcome on a third market: long loses
    let k3 = env.setup_perp(24, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k3, 0);
    let (n, _) = open_user(&mut env, &k3, LONG, 100 * UNIT, 2);
    to_end(&mut env, &k3);
    env.set_verdict(k3.m.link, onair_proof::outcome::NO, onair_proof::status::FINAL);
    let ix = env.exit_ix(&k3, "settle_outcome", &cranker.pubkey(), &n.pos, &n.user.pubkey(), n.token);
    assert_eq!(closed(&env.ok(&[ix], &cranker, &[])).payout, 0);
}

#[test]
fn guards_excluded_stale_slippage_owner_paused() {
    let mut env = Env::new();
    let k = env.setup_perp(25, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    // excluded wallet
    let (bad, bt) = env.user(1_000 * UNIT);
    env.exclude(&bad.pubkey());
    let (ix, _) = env.open_ix(&k, &bad.pubkey(), bt, LONG, UNIT, 2, ONE);
    env.fails(&[ix], &bad, &[], "Excluded");
    // slippage
    let (u, t) = env.user(1_000 * UNIT);
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, LONG, UNIT, 2, 499_999);
    env.fails(&[ix], &u, &[], "Slippage");
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, SHORT, UNIT, 2, 500_001);
    env.fails(&[ix], &u, &[], "Slippage");
    // stale mark
    env.warp(31);
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, LONG, UNIT, 2, ONE);
    env.fails(&[ix], &u, &[], "StaleMark");
    env.set_pm_z(&k.m, 0);
    env.poke(&k);
    env.hold_z(&k, 0, 15);
    // the reserve comes from a real Tempo draw: past the allowance's outstanding cap quorum_vaults refuses it
    let (whale, wt) = env.user(2_000_000 * UNIT);
    let (ix, _) = env.open_ix(&k, &whale.pubkey(), wt, LONG, 1_500_000 * UNIT, 2, ONE);
    env.fails(&[ix], &whale, &[], "");
    // a stranger cannot close someone else's position
    let (pos, _) = env.open(&k, &u, t, LONG, UNIT, 2);
    let (s, st) = env.user(0);
    let ix = env.exit_ix(&k, "close", &s.pubkey(), &pos, &u.pubkey(), t);
    env.fails(&[ix], &s, &[], "NotOwner");
    let _ = st;
    // paused
    env.set_paused(true);
    let (ix, _) = env.open_ix(&k, &u.pubkey(), t, LONG, UNIT, 2, ONE);
    env.fails(&[ix], &u, &[], "Paused");
}

#[test]
fn real_pm_amm_swaps_move_the_mark() {
    let mut env = Env::new();
    let k = env.setup_perp(26, kind::CONTINUOUS, false, 0, 3_600);
    let meta = env.poke(&k);
    println!("poke CU {}", meta.compute_units_consumed);
    assert!((env.perp(&k).last_mark as i64 - 500_000).abs() <= 2);
    // a trader buys YES through pm-AMM itself (fees to the DAO and our fee account)
    let (t, tok) = env.user(5_000 * UNIT);
    let (y, n) = env.trader_accounts(&t.pubkey(), &k.m);
    let ix = env.swap_ix(&k.m, &t.pubkey(), tok, y, n, true, 2_000 * UNIT);
    env.ok(&[ix], &t, &[]);
    // wave 1g: a sample moves at most 10 points from the one before, so the recorded spot catches up over pokes
    for _ in 0..8 {
        env.poke(&k);
        env.warp(1);
    }
    env.poke(&k);
    let spot = env.perp(&k).ring[env.perp(&k).ring_head as usize].spot as f64 / 1e6;
    // cross-check our integer pricing against the float formula P = Phi((y - x) / (L0 sqrt(T - t)))
    let m = env.pm_market(&k.m);
    let f = |b: u128| b as f64 / (1u128 << 48) as f64;
    let leff = f(m.l_zero) * ((m.end_ts - env.now()) as f64).sqrt();
    let z = (f(m.reserve_no) - f(m.reserve_yes)) / leff;
    let expected = 0.5 * (1.0 + erf(z / std::f64::consts::SQRT_2));
    assert!(spot > 0.5, "buying YES raises the mark");
    assert!((spot - expected).abs() < 2e-5, "spot {spot} vs float {expected}");
    // the fee account collected the authority's 1%
    assert_eq!(env.balance(&k.m.fees), 20 * UNIT);
}

/// erf via Abramowitz-Stegun 7.1.26 refined by one Newton step on a series; plenty for 2e-5.
fn erf(x: f64) -> f64 {
    // Taylor series converges fast for |x| < 3
    let mut sum = x;
    let mut term = x;
    let x2 = x * x;
    for n in 1..200 {
        term *= -x2 / n as f64;
        sum += term / (2 * n + 1) as f64;
    }
    2.0 / std::f64::consts::PI.sqrt() * sum
}

/// Randomized trade sequence: after every step the escrow holds every open position's
/// collateral plus reserved gain (plus exactly the repayments the stub vault left behind),
/// no position pays more than collateral + reserve, nobody loses more than collateral, and
/// tokens are conserved across traders, escrow and the Tempo treasury.
#[test]
fn vault_exposure_invariant_randomized() {
    let mut env = Env::new();
    let k = env.setup_perp(27, kind::CONTINUOUS, false, 5, 14_400);
    env.settle_mark_at_z(&k, 0);
    let mut seed: u64 = 0x5eed_0f_0a1;
    let mut rnd = move |n: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    let users: Vec<(Keypair, Pubkey)> = (0..6).map(|_| env.user(100_000 * UNIT)).collect();
    let tracked = |env: &Env| -> u128 {
        let mut s = env.balance(&env.tempo_treasury) as u128 + env.balance(&k.escrow) as u128;
        for (_, t) in users.iter() {
            s += env.balance(t) as u128;
        }
        s
    };
    let start = tracked(&env);
    let mut open: Vec<(usize, Pubkey, PositionOpened)> = Vec::new();
    let keeper = env.keeper.insecure_clone();
    for step in 0..60 {
        // move the pool somewhere between 8c and 92c and let the average catch up
        let target = 80_000 + rnd(840_000);
        env.settle_mark_at_z(&k, z_for_mark(target));
        env.warp(rnd(3) as i64);
        if env.now() != env.perp(&k).last_mark_ts {
            env.set_pm_z(&k.m, z_for_mark(target));
            env.poke(&k);
        }
        let mark = env.perp(&k).last_mark;
        let action = rnd(3);
        if action < 2 || open.is_empty() {
            let ui = rnd(users.len() as u64) as usize;
            let side = rnd(2) as u8;
            let maxl = pm::max_leverage_at(mark).min(20);
            if maxl == 0 {
                continue;
            }
            let lev = 1 + rnd(maxl as u64) as u8;
            // Wave 1h: stay within the side's open-interest cap (refused above it, see open_interest_cap test).
            let c = ((1 + rnd(500)) * UNIT).min(env.oi_room(&k, side) / lev as u64 * 99 / 100);
            if c < UNIT {
                continue;
            }
            let (u, t) = (users[ui].0.insecure_clone(), users[ui].1);
            let (pos, meta) = env.open(&k, &u, t, side, c, lev);
            open.push((ui, pos, events::<PositionOpened>(&meta.logs).pop().unwrap()));
        } else {
            let i = rnd(open.len() as u64) as usize;
            let (ui, pos, ev) = open.remove(i);
            let (u, t) = (users[ui].0.insecure_clone(), users[ui].1);
            let side = Side::from_u8(ev.side).unwrap();
            let ko_now = pm::is_knocked(side, ev.ko_yes, mark);
            let meta = if ko_now && rnd(2) == 0 {
                let ix = env.exit_ix(&k, "knockout", &keeper.pubkey(), &pos, &u.pubkey(), t);
                env.ok(&[ix], &keeper, &[])
            } else {
                let ix = env.exit_ix(&k, "close", &u.pubkey(), &pos, &u.pubkey(), t);
                env.ok(&[ix], &u, &[])
            };
            let c = closed(&meta);
            assert!(c.payout <= ev.collateral + ev.reserve, "step {step}: paid more than collateral + reserve");
            assert!(c.pnl >= -(ev.collateral as i64), "step {step}: lost more than collateral");
            assert!(c.vault_loss <= ev.reserve, "step {step}: vault owed more than it reserved");
            assert_eq!(c.payout + c.vault_repaid + c.vault_income, ev.collateral + ev.reserve);
        }
        let p = env.perp(&k);
        let sum_c: u64 = open.iter().map(|o| o.2.collateral).sum();
        let sum_r: u64 = open.iter().map(|o| o.2.reserve).sum();
        assert_eq!((p.total_collateral, p.total_reserved), (sum_c, sum_r), "step {step}: totals track positions");
        // repay and book_gain move the vault's share out at once, so escrow is exactly the open book
        assert_eq!(env.balance(&k.escrow), sum_c + sum_r, "step {step}: escrow covers every position exactly");
        let tempo_al: quorum_vaults::Allowance = env.get_anchor(&env.tempo.allowance(&onair_perps::ID));
        assert_eq!(tempo_al.outstanding, sum_r, "step {step}: Tempo outstanding is exactly the open reserves");
        env.check_vaults();
        assert_eq!(tracked(&env), start, "step {step}: tokens conserved");
    }
}

// ------------------------------------------------------------------ wave 1c regressions

/// Finding 7: opens wait until the mark average covers the full window; one fresh sample, or two
/// pushes in the same transaction, never make a mark.
#[test]
fn open_refused_until_mark_is_warm() {
    let mut env = Env::new();
    let k = env.setup_perp(40, kind::CONTINUOUS, false, 0, 3_600);
    let (u, t) = env.user(1_000 * UNIT);
    env.set_pm_z(&k.m, 0);
    // poke + poke + open in one transaction: zero seconds of history
    let (open, _) = env.open_ix(&k, &u.pubkey(), t, LONG, 10 * UNIT, 2, ONE);
    env.fails(&[env.poke_ix(&k), env.poke_ix(&k), open.clone()], &u, &[], "MarkWarmingUp");
    env.poke(&k);
    env.warp(5);
    env.poke(&k);
    let (open, _) = env.open_ix(&k, &u.pubkey(), t, LONG, 10 * UNIT, 2, ONE);
    env.fails(&[open], &u, &[], "MarkWarmingUp");
    assert!(env.perp(&k).mark_weight_secs < pm::MIN_MARK_WEIGHT_SECS as u32);
    // wave 1g: one sample counts for at most 5 s, so a lone old sample never warms the mark
    env.warp(16);
    env.poke(&k);
    assert!(env.perp(&k).mark_weight_secs < pm::MIN_MARK_WEIGHT_SECS as u32);
    let (open, _) = env.open_ix(&k, &u.pubkey(), t, LONG, 10 * UNIT, 2, ONE);
    env.fails(&[open], &u, &[], "MarkWarmingUp");
    env.hold_z(&k, 0, 15);
    assert!(env.perp(&k).mark_weight_secs >= pm::MIN_MARK_WEIGHT_SECS as u32);
    let (open, _) = env.open_ix(&k, &u.pubkey(), t, LONG, 10 * UNIT, 2, ONE);
    env.ok(&[open], &u, &[]);
}

/// Finding 9b: once a VOID is latched, knockout is closed: every position settles through
/// settle_outcome and gets its collateral back, knock-out evidence or not.
#[test]
fn knockout_refused_after_void_latch() {
    let mut env = Env::new();
    let k = env.setup_perp(41, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (a, _) = open_user(&mut env, &k, LONG, 100 * UNIT, 10);
    let (b, bev) = open_user(&mut env, &k, LONG, 100 * UNIT, 10);
    // both are knocked by a dip in the mark history
    env.settle_mark_at_z(&k, z_for_mark(440_000));
    to_end(&mut env, &k);
    env.set_verdict(k.m.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    let keeper = env.keeper.insecure_clone();
    let ix = env.exit_ix(&k, "settle_outcome", &keeper.pubkey(), &a.pos, &a.user.pubkey(), a.token);
    let ca = closed(&env.ok(&[ix], &keeper, &[]));
    assert_eq!((ca.reason, ca.payout), (exit::VOID, 100 * UNIT));
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::VOID);
    let ix = env.exit_ix(&k, "knockout", &keeper.pubkey(), &b.pos, &b.user.pubkey(), b.token);
    env.fails(&[ix], &keeper, &[], "AlreadySettled");
    let ix = env.exit_ix(&k, "settle_outcome", &keeper.pubkey(), &b.pos, &b.user.pubkey(), b.token);
    let cb = closed(&env.ok(&[ix], &keeper, &[]));
    assert_eq!((cb.reason, cb.payout, cb.vault_repaid), (exit::VOID, 100 * UNIT, bev.reserve));
    assert_flat(&env, &k);
}

/// Finding 9a (disputed): an owner who closed their token account cannot block their own exit. Any
/// cranker can create a token account owned by the position owner (no owner signature needed) in the
/// same transaction and settle to it.
#[test]
fn closed_owner_token_account_cannot_block_settlement() {
    let mut env = Env::new();
    let k = env.setup_perp(42, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (a, _) = open_user(&mut env, &k, LONG, 100 * UNIT, 3);
    // the owner closes (here: removes) their token account
    env.svm.set_account(a.token, solana_account::Account::default()).unwrap();
    to_end(&mut env, &k);
    env.set_verdict(k.m.link, onair_proof::outcome::VOID, onair_proof::status::FINAL);
    let keeper = env.keeper.insecure_clone();
    let stale = env.exit_ix(&k, "settle_outcome", &keeper.pubkey(), &a.pos, &a.user.pubkey(), a.token);
    env.fails(&[stale], &keeper, &[], "");
    // the keeper makes a fresh token account for the owner and settles into it, in one transaction
    let fresh = Keypair::new();
    let space = 165u64;
    let lamports = env.svm.minimum_balance_for_rent_exemption(space as usize);
    let mut data = vec![0u8; 4];
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(spl_token().as_ref());
    let create = solana_instruction::Instruction {
        program_id: anchor_lang::system_program::ID,
        accounts: vec![
            solana_instruction::AccountMeta::new(keeper.pubkey(), true),
            solana_instruction::AccountMeta::new(fresh.pubkey(), true),
        ],
        data,
    };
    let mut init_data = vec![18u8]; // InitializeAccount3
    init_data.extend_from_slice(a.user.pubkey().as_ref());
    let init = solana_instruction::Instruction {
        program_id: spl_token(),
        accounts: vec![
            solana_instruction::AccountMeta::new(fresh.pubkey(), false),
            solana_instruction::AccountMeta::new_readonly(env.pts_mint, false),
        ],
        data: init_data,
    };
    let settle = env.exit_ix(&k, "settle_outcome", &keeper.pubkey(), &a.pos, &a.user.pubkey(), fresh.pubkey());
    let c = closed(&env.ok(&[create, init, settle], &keeper, &[&fresh]));
    assert_eq!((c.reason, c.payout), (exit::VOID, 100 * UNIT));
    assert_eq!(env.balance(&fresh.pubkey()), 100 * UNIT);
    assert_flat(&env, &k);
}

// ------------------------------------------------------------------ wave 1d regressions

/// Wave 1e item 1: a wrong-mode verdict is refused at write time (onair_proof reads the MarketLink mode).
/// Backstop for one that still lands: it cannot latch while PROVISIONAL (no free option for the creator) and
/// latches VOID (collateral back) only once FINAL. An overturned verdict settles on the panel's outcome.
#[test]
fn wrong_mode_verdict_voids_only_once_final_and_overturned_verdict_settles() {
    use onair_proof::{outcome, panel_kind, status as vs};
    let mut env = Env::new();
    let cranker = env.keeper.insecure_clone();
    let auth = env.creator.pubkey();

    let k = env.setup_perp(41, kind::CONTINUOUS, false, 50, 3_600);
    env.settle_mark_at_z(&k, 0);
    let (v, vev) = open_user(&mut env, &k, LONG, 100 * UNIT, 10);
    to_end(&mut env, &k);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &k.m.link, onair_proof::grade::FEED, 1, outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::BadMode));
    // Backstop: the link is unreadable while the verdict is written (simulated by an account of another program).
    let saved = env.svm.get_account(&k.m.link).unwrap();
    env.svm.set_account(k.m.link, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &k.m.link, onair_proof::grade::FEED, 1, outcome::YES, 0));
    env.svm.set_account(k.m.link, saved).unwrap();
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &v.pos, &v.user.pubkey(), v.token);
    env.fails(&[ix.clone()], &cranker, &[], "VerdictNotReady");
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::NONE);
    let ver: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.m.link));
    h::set_time(&mut env.svm, ver.dispute_ends_at);
    h::ok(env.stack.finalize(&mut env.svm, &k.m.link));
    let cv = closed(&env.ok(&[ix], &cranker, &[]));
    assert_eq!((cv.reason, cv.payout), (exit::VOID, 100 * UNIT));
    assert_eq!(cv.vault_repaid, vev.reserve);
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::VOID);

    // Overturned YES -> NO: the long loses, as on a FINAL NO.
    let k2 = env.setup_perp(42, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k2, 0);
    let (n, _) = open_user(&mut env, &k2, LONG, 100 * UNIT, 2);
    let rs: Vec<_> = (0..5).map(|_| env.stack.resolver(&mut env.svm)).collect();
    to_end(&mut env, &k2);
    env.set_verdict(k2.m.link, outcome::YES, vs::PROVISIONAL);
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &k2.m.link, &auth, 0, outcome::NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &k2.m.link, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &k2.m.link, panel_kind::DISPUTE, &rs, |_| outcome::NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &k2.m.link, &auth, 0, &dtoken));
    let ver: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k2.m.link));
    assert_eq!((ver.status, ver.outcome), (vs::OVERTURNED, outcome::NO));
    let ix = env.exit_ix(&k2, "settle_outcome", &cranker.pubkey(), &n.pos, &n.user.pubkey(), n.token);
    assert_eq!(closed(&env.ok(&[ix], &cranker, &[])).payout, 0);
    assert_eq!(env.perp(&k2).settle_kind, onair_perps::settle_kind::OUTCOME);
}

// ------------------------------------------------------------------ wave 1f regressions

/// Wave 1f item 1: a verdict on the perp's market link before the link's end is refused when written; one that
/// still lands (backstop) never latches, even once FINAL, and the perp settles at its cut on the average mark.
#[test]
fn verdict_before_the_market_end_never_latches_the_perp() {
    use onair_proof::outcome;
    let mut env = Env::new();
    let cranker = env.keeper.insecure_clone();
    let auth = env.creator.pubkey();
    let k = env.setup_perp(61, kind::CONTINUOUS, false, 0, 600); // link ends at +600 s, cut at +570 s
    env.settle_mark_at_z(&k, 0);
    let (l, _) = open_user(&mut env, &k, LONG, 100 * UNIT, 2);
    env.warp(100);
    let r = env.stack.settle_feed(&mut env.svm, &auth, &k.m.link, onair_proof::grade::FEED, 0, outcome::YES, 0);
    h::expect_code(r, u32::from(onair_proof::ProofError::SubjectNotReady));
    // Backstop: a mid-life Yes lands while the link is unreadable (simulated), then becomes FINAL.
    let saved = env.svm.get_account(&k.m.link).unwrap();
    env.svm.set_account(k.m.link, foreign_account()).unwrap();
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &k.m.link, onair_proof::grade::FEED, 0, outcome::YES, 0));
    env.svm.set_account(k.m.link, saved).unwrap();
    // A live average up to the cut (wave 1g: no poke at or after it).
    let cut = env.perp(&k).cut_ts;
    env.hold_z_to_cut(&k, 0);
    env.warp(cut - env.now() + 1);
    let ver: onair_proof::Verdict = env.get_anchor(&env.verdict_of(&k.m.link));
    h::set_time(&mut env.svm, ver.dispute_ends_at);
    h::ok(env.stack.finalize(&mut env.svm, &k.m.link));
    let ix = env.exit_ix(&k, "settle_outcome", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    env.fails(&[ix], &cranker, &[], "VerdictNotReady");
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::NONE);
    // The cut settles it on the mark instead.
    let ix = env.exit_ix(&k, "settle_cut", &cranker.pubkey(), &l.pos, &l.user.pubkey(), l.token);
    assert_eq!(closed(&env.ok(&[ix], &cranker, &[])).reason, exit::CUT);
    assert_eq!(env.perp(&k).settle_kind, onair_perps::settle_kind::CUT);
}

/// Wave 1h item 2: open interest per side is capped against the pm-AMM depth left at the cut (OI_CAP_BPS of
/// L_eff), so the cost of pushing the cut mark grows with the size it could move. The cap counts a side's
/// notional at that side's price, so at extreme prices (where the pool is thin for that side) the room shrinks.
#[test]
fn open_interest_cap_follows_pool_depth_and_price() {
    let l_zero_bits: u128 = (10_000u128 * 1_000_000) << 48;
    let cap = onair_perps::oi_cap_for(l_zero_bits, 3_600, 3_000);
    assert_eq!(cap, 10_000 * 1_000_000 * 24 * onair_perps::OI_CAP_BPS / 10_000, "1% of L * sqrt(600)");
    assert!(onair_perps::oi_cap_for(l_zero_bits, 3_600, 3_600 - 30) < cap / 4, "a cut near the end has little room");
    assert!(onair_perps::oi_fits(cap, cap, Side::Long, ONE / 2));
    assert!(!onair_perps::oi_fits(cap + 1, cap, Side::Long, ONE / 2));
    assert!(!onair_perps::oi_fits(cap, cap, Side::Long, ONE / 10), "a cheap side has less room");
    assert!(onair_perps::oi_fits(cap / 5, cap, Side::Long, ONE / 10));
    assert!(!onair_perps::oi_fits(cap, cap, Side::Short, ONE * 9 / 10), "the short side uses the NO price");

    // on chain: the cap is set at create and enforced at open
    let mut env = Env::new();
    let k = env.setup_perp(74, kind::CONTINUOUS, false, 0, 3_600);
    env.settle_mark_at_z(&k, 0);
    let p = env.perp(&k);
    assert!(p.oi_cap > 0);
    let room = env.oi_room(&k, 0);
    let (u, ut) = env.user(1_000_000 * UNIT);
    let (ix, _) = env.open_ix(&k, &u.pubkey(), ut, 0, room / 10 + 1, 10, 1_000_000);
    env.fails(&[ix], &u, &[], "OpenInterestCap");
    env.open(&k, &u, ut, 0, room / 10, 10);
}
