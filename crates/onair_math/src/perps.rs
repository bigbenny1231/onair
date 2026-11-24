//! Bounded turbo perps on a probability mark (decision 5).
//!
//! A mark is a YES probability in parts per million: `0..=ONE` where `ONE = 1_000_000` is 1.0
//! (100 cents). Longs ride the YES price, shorts ride the NO price (`ONE - mark`), so a short's
//! pnl is measured on its own NO entry, never divided by the YES entry (this fixes the mock's
//! short pnl bug).
//!
//! * Leverage 1..=20x, capped by the market (5x on moment markets) and by [`max_leverage_at`].
//! * Knock-out when the side price falls to `entry * (1 - 1/L)`; the trader then loses exactly
//!   their collateral and nothing more.
//! * Gain cap `K * collateral` (K = 3 continuous, 2 moment). The Tempo vault reserves
//!   `min(K * collateral, gain at side price 1.0)` at open, so it never owes more than it reserved.
//! * 0.10% open fee on notional, paid on top of the collateral.
//! * An hourly borrow fee on notional (pro rata per second) replaces funding.
//!
//! Rounding always favours the vault: gains round down, losses and fees round up.
//! Everything is integer math with checked operations; `None` means overflow or bad input.

/// Probability 1.0 in parts per million.
pub const ONE: u64 = 1_000_000;
pub const BPS: u64 = 10_000;
pub const SECS_PER_HOUR: u64 = 3_600;

pub const MIN_LEVERAGE: u8 = 1;
pub const MAX_LEVERAGE: u8 = 20;
/// Gain cap multiple on continuous markets.
pub const K_CONTINUOUS: u8 = 3;
/// Gain cap multiple on moment markets.
pub const K_MOMENT: u8 = 2;
/// Market-level leverage cap on moment markets.
pub const MOMENT_MAX_LEVERAGE: u8 = 5;
/// 0.10% of notional.
pub const OPEN_FEE_BPS: u16 = 10;
/// Default borrow: 0.01% of notional per hour.
pub const DEFAULT_BORROW_BPS_PER_HOUR: u16 = 1;

/// Leverage curve knots (distance to the nearest edge, in ppm). See [`max_leverage_at`].
pub const EDGE_NO_OPEN: u64 = 20_000; // 2 cents: no new positions closer to an edge
pub const EDGE_LOW: u64 = 150_000; // 15 cents: 5x
pub const EDGE_MID: u64 = 500_000; // 50 cents: 20x
pub const LEV_AT_NO_OPEN: u64 = 1;
pub const LEV_AT_LOW: u64 = 5;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Side {
    Long = 0,
    Short = 1,
}

impl Side {
    pub fn from_u8(v: u8) -> Option<Side> {
        match v {
            0 => Some(Side::Long),
            1 => Some(Side::Short),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PerpError {
    BadMark,
    BadLeverage,
    LeverageTooHighHere,
    ZeroCollateral,
    Overflow,
}

/// Price of the position's own side: YES for longs, NO for shorts.
pub fn side_price(side: Side, mark: u64) -> u64 {
    match side {
        Side::Long => mark,
        Side::Short => ONE.saturating_sub(mark),
    }
}

/// Maximum leverage allowed for a new position at `mark`.
///
/// With `d = min(mark, 1 - mark)`, the distance to the nearest edge:
/// * `d < 2c`: 0 (opening is refused, the market is effectively decided)
/// * `2c <= d < 15c`: linear from 1x to 5x, floored
/// * `15c <= d <= 50c`: linear from 5x at 15c to 20x at 50c, floored
///
/// So 15 cents (or 85 cents) allows 5x, 30 cents 11x, 50 cents 20x. Both sides use the
/// same curve because either edge can be hit by one jump.
pub fn max_leverage_at(mark: u64) -> u8 {
    if mark >= ONE {
        return 0;
    }
    let d = core::cmp::min(mark, ONE - mark);
    if d < EDGE_NO_OPEN {
        return 0;
    }
    let lev = if d < EDGE_LOW {
        LEV_AT_NO_OPEN + (d - EDGE_NO_OPEN) * (LEV_AT_LOW - LEV_AT_NO_OPEN) / (EDGE_LOW - EDGE_NO_OPEN)
    } else {
        LEV_AT_LOW + (d - EDGE_LOW) * (MAX_LEVERAGE as u64 - LEV_AT_LOW) / (EDGE_MID - EDGE_LOW)
    };
    core::cmp::min(lev, MAX_LEVERAGE as u64) as u8
}

/// Knock-out trigger in YES space. Longs knock out when `mark <= ko`, shorts when `mark >= ko`.
/// Side price trigger is `floor(entry_side * (L - 1) / L)`; at or past it the pnl is <= -collateral.
pub fn knockout_yes(side: Side, entry: u64, lev: u8) -> Option<u64> {
    if lev == 0 || entry == 0 || entry >= ONE {
        return None;
    }
    let e = side_price(side, entry) as u128;
    let l = lev as u128;
    let ko_side = (e * (l - 1) / l) as u64;
    Some(match side {
        Side::Long => ko_side,
        Side::Short => ONE - ko_side,
    })
}

/// True when `mark` is at or past the knock-out trigger.
pub fn is_knocked(side: Side, ko_yes: u64, mark: u64) -> bool {
    match side {
        Side::Long => mark <= ko_yes,
        Side::Short => mark >= ko_yes,
    }
}

/// True when any mark in `[min_mark, max_mark]` reached the trigger.
pub fn range_crossed(side: Side, ko_yes: u64, min_mark: u64, max_mark: u64) -> bool {
    match side {
        Side::Long => min_mark <= ko_yes,
        Side::Short => max_mark >= ko_yes,
    }
}

/// Raw linear pnl, before the gain cap and the collateral floor.
/// `collateral * L * (side_now - side_entry) / side_entry`; gains floor, losses ceil.
pub fn raw_pnl(side: Side, entry: u64, mark: u64, collateral: u64, lev: u8) -> Option<i128> {
    if entry == 0 || entry >= ONE || mark > ONE {
        return None;
    }
    let e = side_price(side, entry) as i128;
    let now = side_price(side, mark) as i128;
    let num = (collateral as i128).checked_mul(lev as i128)?.checked_mul(now - e)?;
    if num >= 0 {
        Some(num / e)
    } else {
        // ceil of the magnitude
        Some(-((-num + e - 1) / e))
    }
}

/// Pnl clamped to `[-collateral, reserve]`.
pub fn bounded_pnl(side: Side, entry: u64, mark: u64, collateral: u64, lev: u8, reserve: u64) -> Option<i128> {
    let p = raw_pnl(side, entry, mark, collateral, lev)?;
    Some(p.clamp(-(collateral as i128), reserve as i128))
}

/// The most this position can ever gain: `min(K * collateral, gain at side price 1.0)`.
/// The vault reserves exactly this at open.
pub fn max_gain(side: Side, entry: u64, collateral: u64, lev: u8, k: u8) -> Option<u64> {
    if entry == 0 || entry >= ONE {
        return None;
    }
    let cap = (collateral as u128).checked_mul(k as u128)?;
    let e = side_price(side, entry) as u128;
    let full = (collateral as u128).checked_mul(lev as u128)?.checked_mul(ONE as u128 - e)? / e;
    u64::try_from(core::cmp::min(cap, full)).ok()
}

/// Ceil(amount * bps / 10_000).
pub fn fee_ceil(amount: u64, bps: u16) -> Option<u64> {
    let n = (amount as u128).checked_mul(bps as u128)?;
    u64::try_from((n + BPS as u128 - 1) / BPS as u128).ok()
}

/// Borrow fee on notional for `elapsed_secs`, pro rata per second, rounded up.
pub fn borrow_fee(notional: u64, bps_per_hour: u16, elapsed_secs: u64) -> Option<u64> {
    let n = (notional as u128).checked_mul(bps_per_hour as u128)?.checked_mul(elapsed_secs as u128)?;
    let d = BPS as u128 * SECS_PER_HOUR as u128;
    u64::try_from((n + d - 1) / d).ok()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct OpenQuote {
    pub notional: u64,
    /// Open fee, paid on top of the collateral.
    pub fee: u64,
    pub collateral: u64,
    /// Max gain, reserved from the vault.
    pub reserve: u64,
    pub ko_yes: u64,
}

/// Quote a new position. `market_max_lev` is the market's own cap (20 continuous, 5 moment).
pub fn quote_open(
    side: Side,
    entry: u64,
    collateral: u64,
    lev: u8,
    k: u8,
    fee_bps: u16,
    market_max_lev: u8,
) -> Result<OpenQuote, PerpError> {
    if entry == 0 || entry >= ONE {
        return Err(PerpError::BadMark);
    }
    if collateral == 0 {
        return Err(PerpError::ZeroCollateral);
    }
    if lev < MIN_LEVERAGE || lev > MAX_LEVERAGE || lev > market_max_lev {
        return Err(PerpError::BadLeverage);
    }
    if lev > max_leverage_at(entry) {
        return Err(PerpError::LeverageTooHighHere);
    }
    let notional = collateral.checked_mul(lev as u64).ok_or(PerpError::Overflow)?;
    let fee = fee_ceil(notional, fee_bps).ok_or(PerpError::Overflow)?;
    let reserve = max_gain(side, entry, collateral, lev, k).ok_or(PerpError::Overflow)?;
    let ko_yes = knockout_yes(side, entry, lev).ok_or(PerpError::BadMark)?;
    Ok(OpenQuote { notional, fee, collateral, reserve, ko_yes })
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub struct Settlement {
    /// Paid to the trader.
    pub payout: u64,
    /// Everything else in escrow for this position: `collateral + reserve - payout`.
    pub to_vault: u64,
    /// Part of the reserve the trader keeps (`payout - collateral`, if positive).
    pub gain: u64,
    /// Collateral the trader lost (`collateral - payout`, if positive), borrow included.
    pub loss: u64,
    /// Borrow fee actually collected (capped at what was left).
    pub borrow: u64,
    pub knocked: bool,
}

/// Settle a position at `mark`. `knocked_before` is the mark-history evidence that the trigger
/// was reached at any point since open; a knocked position pays nothing.
/// Invariant: `payout <= collateral + reserve` and `payout + to_vault == collateral + reserve`.
pub fn settle(
    side: Side,
    entry: u64,
    ko_yes: u64,
    mark: u64,
    collateral: u64,
    lev: u8,
    reserve: u64,
    borrow_due: u64,
    knocked_before: bool,
) -> Option<Settlement> {
    let total = collateral.checked_add(reserve)?;
    let knocked = knocked_before || is_knocked(side, ko_yes, mark);
    if knocked {
        return Some(Settlement { payout: 0, to_vault: total, gain: 0, loss: collateral, borrow: 0, knocked: true });
    }
    let pnl = bounded_pnl(side, entry, mark, collateral, lev, reserve)?;
    let before_borrow = (collateral as i128) + pnl; // in [0, collateral + reserve]
    let borrow = core::cmp::min(borrow_due as i128, before_borrow);
    let payout = (before_borrow - borrow) as u64;
    Some(Settlement {
        payout,
        to_vault: total - payout,
        gain: payout.saturating_sub(collateral),
        loss: collateral.saturating_sub(payout),
        borrow: borrow as u64,
        knocked: payout == 0,
    })
}

/// Void settlement: collateral back, no pnl, no borrow; the reserve goes back to the vault.
pub fn settle_void(collateral: u64, reserve: u64) -> Option<Settlement> {
    Some(Settlement { payout: collateral, to_vault: reserve, gain: 0, loss: 0, borrow: 0, knocked: false })
}

/// Time-weighted average over `[now - window, now]` of a step series given newest first as
/// `(ts, price)`, together with the seconds of the window the series covers (its weight, at most
/// `window`). Each price holds from its ts until the next newer sample (or `now`). A sample
/// stamped `now` has zero weight, so a same-second spot move cannot move the mark. With no weight
/// yet (every sample stamped `now`) the mark falls back to the newest price with weight 0: callers
/// that price a trade must refuse it until the weight reaches the window ([`MIN_MARK_WEIGHT_SECS`]).
pub fn twap_weighted<I: IntoIterator<Item = (i64, u64)>>(newest_first: I, now: i64, window: i64) -> Option<(u64, u64)> {
    twap_capped(newest_first, now, window, i64::MAX)
}

/// [`twap_weighted`] where a sample is believed for at most `max_hold` seconds after its ts (wave 1g): a gap in
/// the series longer than that carries no weight, so one sample (a same-transaction swap, poke, swap back)
/// never carries the whole window however long nobody pokes after it. The weight can then stay below the
/// window, and callers that need a full window refuse the mark.
pub fn twap_capped<I: IntoIterator<Item = (i64, u64)>>(newest_first: I, now: i64, window: i64, max_hold: i64) -> Option<(u64, u64)> {
    let start = now.checked_sub(window)?;
    let mut seg_end = now;
    let mut acc: u128 = 0;
    let mut wsum: u128 = 0;
    let mut newest: Option<u64> = None;
    for (ts, price) in newest_first {
        if newest.is_none() {
            newest = Some(price);
        }
        if ts > seg_end {
            continue; // future-stamped sample, ignore
        }
        let seg_start = core::cmp::max(ts, start);
        let held_end = core::cmp::min(seg_end, ts.saturating_add(max_hold.max(0)));
        if held_end > seg_start {
            let w = (held_end - seg_start) as u128;
            acc = acc.checked_add((price as u128).checked_mul(w)?)?;
            wsum += w;
        }
        if ts <= start {
            break;
        }
        seg_end = ts;
    }
    if wsum == 0 {
        return newest.map(|p| (p, 0));
    }
    Some((u64::try_from(acc / wsum).ok()?, u64::try_from(wsum).ok()?))
}

/// The mark alone (see [`twap_weighted`]).
pub fn twap<I: IntoIterator<Item = (i64, u64)>>(newest_first: I, now: i64, window: i64) -> Option<u64> {
    twap_weighted(newest_first, now, window).map(|(m, _)| m)
}

/// Opens need the average mark to cover its whole 15 s window: one same-transaction swap and
/// poke can then move the mark by at most (seconds it held) / window of the move.
pub const MIN_MARK_WEIGHT_SECS: u64 = 15;

/// Wave 1g: one recorded spot sample may move at most this far (ppm) from the sample before it. A real jump
/// reaches the mark over a few pokes (one per second at most); a same-transaction swap, poke, swap back moves
/// one sample by at most this much.
pub const MAX_SPOT_STEP_PPM: u64 = 100_000;

/// Wave 1g: the seconds one sample is believed for in the average: a third of the window (at least 1), so a
/// full-weight mark needs at least three samples spread over the window.
pub fn max_sample_hold(window: i64) -> i64 {
    (window / 3).max(1)
}

/// `spot` limited to within `max_step` of `prev`.
pub fn clamp_step(prev: u64, spot: u64, max_step: u64) -> u64 {
    spot.clamp(prev.saturating_sub(max_step), prev.saturating_add(max_step))
}

// ---------------------------------------------------------------------------------------------
// pm-AMM spot price: P = Phi((y - x) / (L0 * sqrt(T - t)))
// ---------------------------------------------------------------------------------------------

/// Standard normal CDF at z = k * 0.02 for k = 0..=300, scaled by 1e9.
const PHI_LUT: [u64; 301] = [
    500000000, 507978314, 515953437, 523922183, 531881372, 539827837, 547758426, 555670005,
    563559463, 571423716, 579259709, 587064423, 594834872, 602568113, 610261248, 617911422,
    625515835, 633071736, 640576433, 648027292, 655421742, 662757273, 670031446, 677241890,
    684386303, 691462461, 698468212, 705401484, 712260281, 719042691, 725746882, 732371107,
    738913700, 745373085, 751747770, 758036348, 764237502, 770350003, 776372708, 782304562,
    788144601, 793891946, 799545807, 805105479, 810570345, 815939875, 821213620, 826391220,
    831472393, 836456941, 841344746, 846135770, 850830050, 855427700, 859928910, 864333939,
    868643119, 872856849, 876975597, 880999893, 884930330, 888767563, 892512303, 896165319,
    899727432, 903199515, 906582491, 909877328, 913085038, 916206678, 919243341, 922196159,
    925066300, 927854963, 930563377, 933192799, 935744512, 938219823, 940620059, 942946567,
    945200708, 947383862, 949497417, 951542774, 953521342, 955434537, 957283779, 959070491,
    960796097, 962462020, 964069681, 965620498, 967115881, 968557237, 969945961, 971283440,
    972571050, 973810155, 975002105, 976148236, 977249868, 978308306, 979324837, 980300730,
    981237234, 982135579, 982996977, 983822617, 984613665, 985371269, 986096552, 986790616,
    987454539, 988089375, 988696156, 989275890, 989829561, 990358130, 990862532, 991343681,
    991802464, 992239746, 992656369, 993053149, 993430881, 993790335, 994132258, 994457377,
    994766392, 995059984, 995338812, 995603512, 995854699, 996092967, 996318892, 996533026,
    996735904, 996928041, 997109932, 997282055, 997444870, 997598818, 997744323, 997881795,
    998011624, 998134187, 998249843, 998358939, 998461805, 998558758, 998650102, 998736127,
    998817109, 998893315, 998964997, 999032397, 999095745, 999155261, 999211154, 999263625,
    999312862, 999359047, 999402352, 999442939, 999480965, 999516576, 999549913, 999581108,
    999610288, 999637571, 999663071, 999686894, 999709143, 999729912, 999749293, 999767371,
    999784227, 999799936, 999814573, 999828203, 999840891, 999852698, 999863681, 999873892,
    999883383, 999892200, 999900389, 999907990, 999915043, 999921586, 999927652, 999933274,
    999938483, 999943306, 999947772, 999951904, 999955726, 999959259, 999962525, 999965542,
    999968329, 999970901, 999973274, 999975464, 999977482, 999979342, 999981056, 999982635,
    999984088, 999985425, 999986654, 999987785, 999988824, 999989779, 999990655, 999991460,
    999992199, 999992876, 999993497, 999994066, 999994587, 999995065, 999995502, 999995902,
    999996268, 999996602, 999996908, 999997187, 999997442, 999997675, 999997888, 999998081,
    999998258, 999998419, 999998566, 999998699, 999998821, 999998931, 999999032, 999999124,
    999999207, 999999282, 999999351, 999999413, 999999470, 999999521, 999999567, 999999609,
    999999648, 999999682, 999999713, 999999742, 999999767, 999999790, 999999811, 999999830,
    999999847, 999999863, 999999877, 999999889, 999999900, 999999911, 999999920, 999999928,
    999999935, 999999942, 999999948, 999999954, 999999958, 999999963, 999999967, 999999970,
    999999973, 999999976, 999999979, 999999981, 999999983, 999999985, 999999987, 999999988,
    999999989, 999999990, 999999991, 999999992, 999999993, 999999994, 999999995, 999999995,
    999999996, 999999996, 999999997, 999999997, 999999997, 999999998, 999999998, 999999998,
    999999998, 999999999, 999999999, 999999999, 999999999,
];
const LUT_STEP_MICRO: u64 = 20_000;

/// Standard normal CDF of `z_micro / 1e6`, in ppm. Linear interpolation of a 0.02-step table
/// (max error about 1.3e-5, i.e. 0.0013 cents). Saturates beyond |z| = 6.
pub fn normal_cdf_ppm(z_micro: i64) -> u64 {
    let a = z_micro.unsigned_abs();
    let upper = if a >= 300 * LUT_STEP_MICRO {
        PHI_LUT[300]
    } else {
        let i = (a / LUT_STEP_MICRO) as usize;
        let f = a % LUT_STEP_MICRO;
        let lo = PHI_LUT[i];
        let hi = PHI_LUT[i + 1];
        lo + (hi - lo) * f / LUT_STEP_MICRO
    };
    let v = if z_micro >= 0 { upper } else { 1_000_000_000 - upper };
    (v + 500) / 1_000
}

/// Integer square root (floor).
pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// `a * b / c` (floor). On overflow, drops low bits of `a` and `c` together, which keeps the
/// ratio to within one part in 2^(bits left in c). `None` if `c` is zero.
pub fn mul_div_approx(mut a: u128, b: u128, mut c: u128) -> Option<u128> {
    if c == 0 {
        return None;
    }
    loop {
        if let Some(p) = a.checked_mul(b) {
            return Some(p / c);
        }
        a >>= 1;
        c >>= 1;
        if c == 0 {
            return None;
        }
    }
}

/// pm-AMM YES spot price in ppm from the market account's raw fields: reserves and `l_zero` are
/// I80F48 bit patterns (the shared scale cancels), `secs_left = end_ts - now > 0`.
pub fn pm_amm_price_ppm(reserve_yes_bits: u128, reserve_no_bits: u128, l_zero_bits: u128, secs_left: u64) -> Option<u64> {
    if l_zero_bits == 0 || secs_left == 0 || reserve_yes_bits > i128::MAX as u128 || reserve_no_bits > i128::MAX as u128 {
        return None;
    }
    let (d, neg) = if reserve_no_bits >= reserve_yes_bits {
        (reserve_no_bits - reserve_yes_bits, false)
    } else {
        (reserve_yes_bits - reserve_no_bits, true)
    };
    // ratio = |y - x| / L0 in micro units; z = ratio / sqrt(T - t)
    let ratio_micro = mul_div_approx(d, 1_000_000, l_zero_bits)?;
    let sqrt_micro = isqrt_u128((secs_left as u128).checked_mul(1_000_000_000_000)?);
    if sqrt_micro == 0 {
        return None;
    }
    let z = mul_div_approx(ratio_micro, 1_000_000, sqrt_micro)?;
    let z = core::cmp::min(z, 7_000_000) as i64;
    Some(normal_cdf_ppm(if neg { -z } else { z }))
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn worked_example_long() {
        // Plan 03: moment market, K=2, long at 60, 100 collateral, 5x.
        let q = quote_open(Side::Long, 600_000, 100_000_000, 5, K_MOMENT, OPEN_FEE_BPS, MOMENT_MAX_LEVERAGE).unwrap();
        assert_eq!(q.notional, 500_000_000);
        assert_eq!(q.fee, 500_000); // 0.50
        assert_eq!(q.reserve, 200_000_000); // gain cap 200
        assert_eq!(q.ko_yes, 480_000); // knock-out 48
        // Jump to 90: linear gain 250, capped at 200, close pays 300.
        let s = settle(Side::Long, 600_000, q.ko_yes, 900_000, q.collateral, 5, q.reserve, 0, false).unwrap();
        assert_eq!(s.payout, 300_000_000);
        assert_eq!(s.to_vault, 0);
        // Cap reached at 84.
        assert_eq!(raw_pnl(Side::Long, 600_000, 840_000, 100_000_000, 5).unwrap(), 200_000_000);
        // Gap to 30: knocked out, loses 100.
        let s = settle(Side::Long, 600_000, q.ko_yes, 300_000, q.collateral, 5, q.reserve, 0, false).unwrap();
        assert!(s.knocked);
        assert_eq!(s.payout, 0);
        assert_eq!(s.to_vault, 300_000_000);
    }

    #[test]
    fn worked_example_short() {
        // Short at 60: NO side at 40, 200 collateral, 5x. Knock-out NO 32 = YES 68.
        let q = quote_open(Side::Short, 600_000, 200_000_000, 5, K_MOMENT, OPEN_FEE_BPS, MOMENT_MAX_LEVERAGE).unwrap();
        assert_eq!(q.ko_yes, 680_000);
        assert!(is_knocked(Side::Short, q.ko_yes, 900_000));
        // Short pnl is on the NO price: YES 60 -> 50 means NO 40 -> 50, +25% x 5 = +125% (capped 2x).
        assert_eq!(raw_pnl(Side::Short, 600_000, 500_000, 200_000_000, 5).unwrap(), 250_000_000);
        // The mock's bug would have computed 200 * 5 * (60-50)/60 = 166.67.
        let s = settle(Side::Short, 600_000, q.ko_yes, 500_000, q.collateral, 5, q.reserve, 0, false).unwrap();
        assert_eq!(s.payout, 200_000_000 + 250_000_000);
    }

    #[test]
    fn leverage_curve_knots() {
        assert_eq!(max_leverage_at(500_000), 20);
        assert_eq!(max_leverage_at(150_000), 5);
        assert_eq!(max_leverage_at(850_000), 5);
        assert_eq!(max_leverage_at(300_000), 11);
        assert_eq!(max_leverage_at(20_000), 1);
        assert_eq!(max_leverage_at(19_999), 0);
        assert_eq!(max_leverage_at(0), 0);
        assert_eq!(max_leverage_at(ONE), 0);
        assert_eq!(quote_open(Side::Long, 150_000, 1_000, 6, 3, 10, 20), Err(PerpError::LeverageTooHighHere));
        assert!(quote_open(Side::Long, 150_000, 1_000, 5, 3, 10, 20).is_ok());
        assert_eq!(quote_open(Side::Long, 500_000, 1_000, 6, 2, 10, 5), Err(PerpError::BadLeverage));
    }

    #[test]
    fn borrow_fee_hourly() {
        // 500 notional at 1 bp/h for one hour = 0.05
        assert_eq!(borrow_fee(500_000_000, 1, 3_600).unwrap(), 50_000);
        assert_eq!(borrow_fee(500_000_000, 1, 1).unwrap(), 14); // ceil(13.9)
        assert_eq!(borrow_fee(500_000_000, 1, 0).unwrap(), 0);
    }

    #[test]
    fn twap_basic() {
        // 50 for 10 s, then 60 for the last 5 s of a 15 s window.
        let s = [(95, 600_000), (80, 500_000)];
        assert_eq!(twap(s, 100, 15).unwrap(), (500_000 * 10 + 600_000 * 5) / 15);
        // A sample at `now` has no weight.
        let s = [(100, 900_000), (80, 500_000)];
        assert_eq!(twap(s, 100, 15).unwrap(), 500_000);
        // Single sample at now falls back to it.
        assert_eq!(twap([(100, 420_000)], 100, 15).unwrap(), 420_000);
        assert_eq!(twap(core::iter::empty(), 100, 15), None);
        // weights: a lone same-second sample has none; an old sample covers the whole window
        assert_eq!(twap_weighted([(100, 420_000)], 100, 15), Some((420_000, 0)));
        assert_eq!(twap_weighted([(100, 1), (90, 500_000)], 100, 15), Some((500_000, 10)));
        assert_eq!(twap_weighted([(100, 1), (80, 500_000)], 100, 15), Some((500_000, 15)));
        // wave 1g: one sample is believed for at most max_hold seconds
        assert_eq!(max_sample_hold(15), 5);
        assert_eq!(twap_capped([(100, 1), (90, 500_000)], 100, 15, 5), Some((500_000, 5)));
        assert_eq!(twap_capped([(100, 1), (80, 500_000)], 100, 15, 5), Some((1, 0)));
        assert_eq!(twap_capped([(100, 1), (95, 800_000), (90, 500_000), (85, 500_000)], 100, 15, 5), Some((600_000, 15)));
        assert_eq!(clamp_step(500_000, 900_000, MAX_SPOT_STEP_PPM), 600_000);
        assert_eq!(clamp_step(50_000, 0, MAX_SPOT_STEP_PPM), 0);
        assert_eq!(clamp_step(950_000, ONE, MAX_SPOT_STEP_PPM), ONE);
    }

    #[test]
    fn cdf_values() {
        assert_eq!(normal_cdf_ppm(0), 500_000);
        assert_eq!(normal_cdf_ppm(1_000_000), 841_345);
        assert_eq!(normal_cdf_ppm(-1_000_000), 158_655);
        assert_eq!(normal_cdf_ppm(10_000_000), 1_000_000);
        // off-grid: Phi(0.253) = 0.599863
        assert!((normal_cdf_ppm(253_000) as i64 - 599_863).abs() <= 15);
    }

    #[test]
    fn pm_amm_price_symmetry() {
        let l0: u128 = 1u128 << 70;
        assert_eq!(pm_amm_price_ppm(5 << 60, 5 << 60, l0, 600).unwrap(), 500_000);
        let up = pm_amm_price_ppm(1 << 60, 9 << 60, l0, 600).unwrap();
        let dn = pm_amm_price_ppm(9 << 60, 1 << 60, l0, 600).unwrap();
        assert!(up > 500_000);
        assert_eq!(up + dn, ONE);
        assert_eq!(pm_amm_price_ppm(1, 2, 0, 600), None);
        assert_eq!(pm_amm_price_ppm(1, 2, 5, 0), None);
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(2_000))]

        #[test]
        fn nobody_loses_more_than_collateral_and_vault_never_owes_more_than_reserved(
            long in any::<bool>(), entry in 20_000u64..=980_000, mark in 0u64..=ONE,
            collateral in 1u64..1_000_000_000_000, lev in 1u8..=20, moment in any::<bool>(),
            borrow in 0u64..2_000_000_000_000, evidence in any::<bool>(),
        ) {
            let side = if long { Side::Long } else { Side::Short };
            let (k, mlev) = if moment { (K_MOMENT, MOMENT_MAX_LEVERAGE) } else { (K_CONTINUOUS, MAX_LEVERAGE) };
            if let Ok(q) = quote_open(side, entry, collateral, lev, k, OPEN_FEE_BPS, mlev) {
                prop_assert!(q.reserve <= collateral * k as u64);
                let s = settle(side, entry, q.ko_yes, mark, q.collateral, lev, q.reserve, borrow, evidence).unwrap();
                prop_assert!(s.payout <= q.collateral + q.reserve);
                prop_assert_eq!(s.payout + s.to_vault, q.collateral + q.reserve);
                prop_assert!(s.loss <= q.collateral);
                prop_assert!(s.gain <= q.reserve);
                if is_knocked(side, q.ko_yes, mark) || evidence { prop_assert_eq!(s.payout, 0); }
            }
        }

        #[test]
        fn reserve_is_reachable_max(long in any::<bool>(), entry in 20_000u64..=980_000,
            collateral in 1u64..1_000_000_000_000, lev in 1u8..=20) {
            let side = if long { Side::Long } else { Side::Short };
            if let Ok(q) = quote_open(side, entry, collateral, lev, K_CONTINUOUS, OPEN_FEE_BPS, MAX_LEVERAGE) {
                // best case for the side: YES 1.0 for longs, YES 0 for shorts
                let best = if long { ONE } else { 0 };
                let p = bounded_pnl(side, entry, best, collateral, lev, q.reserve).unwrap();
                prop_assert_eq!(p, q.reserve as i128);
            }
        }

        #[test]
        fn short_pnl_mirrors_long_on_no_price(entry in 20_000u64..=980_000, mark in 0u64..=ONE,
            collateral in 1u64..1_000_000_000_000, lev in 1u8..=20) {
            let short = raw_pnl(Side::Short, entry, mark, collateral, lev).unwrap();
            let mirrored = raw_pnl(Side::Long, ONE - entry, ONE - mark, collateral, lev).unwrap();
            prop_assert_eq!(short, mirrored);
            prop_assert_eq!(knockout_yes(Side::Short, entry, lev).unwrap(), ONE - knockout_yes(Side::Long, ONE - entry, lev).unwrap());
        }

        #[test]
        fn knockout_means_full_loss(long in any::<bool>(), entry in 20_000u64..=980_000,
            collateral in 1u64..1_000_000_000_000, lev in 2u8..=20, past in 0u64..100_000) {
            let side = if long { Side::Long } else { Side::Short };
            let ko = knockout_yes(side, entry, lev).unwrap();
            let mark = if long { ko.saturating_sub(past) } else { core::cmp::min(ONE, ko + past) };
            let p = raw_pnl(side, entry, mark, collateral, lev).unwrap();
            prop_assert!(p <= -(collateral as i128));
        }

        #[test]
        fn long_pnl_monotone(entry in 20_000u64..=980_000, a in 0u64..=ONE, b in 0u64..=ONE,
            collateral in 1u64..1_000_000_000, lev in 1u8..=20) {
            let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
            prop_assert!(raw_pnl(Side::Long, entry, lo, collateral, lev).unwrap() <= raw_pnl(Side::Long, entry, hi, collateral, lev).unwrap());
            prop_assert!(raw_pnl(Side::Short, entry, lo, collateral, lev).unwrap() >= raw_pnl(Side::Short, entry, hi, collateral, lev).unwrap());
        }

        #[test]
        fn leverage_curve_monotone_toward_middle(a in 0u64..=500_000, b in 0u64..=500_000) {
            let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
            prop_assert!(max_leverage_at(lo) <= max_leverage_at(hi));
            prop_assert_eq!(max_leverage_at(lo), max_leverage_at(ONE - lo));
        }

        #[test]
        fn twap_within_sample_range(prices in proptest::collection::vec((1i64..30, 0u64..=ONE), 1..40), window in 1i64..120) {
            // build newest-first series ending at now = 1_000
            let mut ts = 1_000i64;
            let mut series = std::vec::Vec::new();
            for (gap, p) in prices.iter() { series.push((ts, *p)); ts -= gap; }
            let t = twap(series.iter().copied(), 1_000, window).unwrap();
            let mn = prices.iter().map(|x| x.1).min().unwrap();
            let mx = prices.iter().map(|x| x.1).max().unwrap();
            prop_assert!(t >= mn && t <= mx);
        }

        /// The weight never passes the window, and a full-weight mark stays inside the range of the
        /// samples that held during the window.
        #[test]
        fn twap_weight_bounded(prices in proptest::collection::vec((0i64..30, 0u64..=ONE), 1..40), window in 1i64..120) {
            let mut ts = 1_000i64;
            let mut series = std::vec::Vec::new();
            for (gap, p) in prices.iter() { series.push((ts, *p)); ts -= gap; }
            let (m, w) = twap_weighted(series.iter().copied(), 1_000, window).unwrap();
            prop_assert!(w <= window as u64);
            let mn = prices.iter().map(|x| x.1).min().unwrap();
            let mx = prices.iter().map(|x| x.1).max().unwrap();
            prop_assert!(m >= mn && m <= mx);
            if series.iter().all(|s| s.0 == 1_000) { prop_assert_eq!(w, 0); }
        }

        /// Manipulation bound: from a settled history at `base` covering the full window, a trader
        /// who pushes the spot to `pushed` at `now - d` (and pokes again at `now`, same second or
        /// not) moves the mark by at most |pushed - base| * d / window. A same-second swap and poke
        /// (d = 0) cannot move it at all.
        #[test]
        fn twap_same_tx_push_bounded(base in 0u64..=ONE, pushed in 0u64..=ONE, d in 0i64..15, extra in 0usize..5) {
            let window = MIN_MARK_WEIGHT_SECS as i64;
            let now = 10_000i64;
            // settled samples once per second for well over a window, then the pushed sample
            let mut series = std::vec::Vec::new();
            series.push((now - d, pushed));
            for k in 0..(window as usize + 10 + extra) { series.push((now - d - 1 - k as i64, base)); }
            let (m, w) = twap_weighted(series.iter().copied(), now, window).unwrap();
            prop_assert_eq!(w, window as u64);
            let moved = if m > base { m - base } else { base - m };
            let full = if pushed > base { pushed - base } else { base - pushed };
            prop_assert!((moved as u128) * (window as u128) <= (full as u128) * (d as u128) + window as u128);
            if d == 0 { prop_assert_eq!(m, base); }
        }

        /// Wave 1g: a pushed sample followed by any silence carries at most max_sample_hold of the window, and a
        /// full-weight capped mark moves by at most |pushed - base| * hold / window.
        #[test]
        fn twap_capped_gap_bounded(base in 0u64..=ONE, pushed in 0u64..=ONE, gap in 0i64..120) {
            let window = MIN_MARK_WEIGHT_SECS as i64;
            let hold = max_sample_hold(window);
            let now = 10_000i64;
            let mut series = std::vec![(now, base), (now - gap, pushed)];
            for k in 0..40 { series.push((now - gap - 1 - k as i64, base)); }
            let (m, w) = twap_capped(series.iter().copied(), now, window, hold).unwrap();
            prop_assert!(w <= window as u64);
            if w == window as u64 {
                let moved = if m > base { m - base } else { base - m };
                let full = if pushed > base { pushed - base } else { base - pushed };
                prop_assert!((moved as u128) * (window as u128) <= (full as u128) * (hold as u128) + window as u128);
            }
        }

        #[test]
        fn cdf_monotone_and_symmetric(a in -8_000_000i64..8_000_000, b in -8_000_000i64..8_000_000) {
            let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
            prop_assert!(normal_cdf_ppm(lo) <= normal_cdf_ppm(hi));
            let s = normal_cdf_ppm(a) + normal_cdf_ppm(-a);
            prop_assert!((999_999..=1_000_001).contains(&s));
        }

        /// Vault exposure over a random trade sequence: the vault funds each reserve from free,
        /// and after every step free + reserved + escrowed collateral covers every open
        /// position's maximum payout, and free never goes negative.
        #[test]
        fn vault_exposure_invariant(ops in proptest::collection::vec(
            (any::<bool>(), 50_000u64..=950_000, 1u64..10_000_000_000, 1u8..=20, 0u64..=ONE, any::<bool>()), 1..80)) {
            let mut free: u64 = 1_000_000_000_000;
            let mut reserved: u64 = 0;
            let mut escrow_collateral: u64 = 0;
            let mut open: std::vec::Vec<(Side, u64, u64, u64, u8, u64)> = std::vec::Vec::new();
            let start_total = free;
            let mut traders_in: u128 = 0; let mut traders_out: u128 = 0;
            for (long, entry, coll, lev, mark, close) in ops {
                if close && !open.is_empty() {
                    let (side, e, ko, c, l, r) = open.remove(0);
                    let s = settle(side, e, ko, mark, c, l, r, 0, false).unwrap();
                    reserved -= r; escrow_collateral -= c;
                    free += s.to_vault; traders_out += s.payout as u128;
                } else {
                    let side = if long { Side::Long } else { Side::Short };
                    if let Ok(q) = quote_open(side, entry, coll, lev, K_CONTINUOUS, OPEN_FEE_BPS, MAX_LEVERAGE) {
                        if q.reserve > free { continue; } // vault refuses what it cannot reserve
                        free -= q.reserve; reserved += q.reserve; escrow_collateral += q.collateral;
                        free += q.fee; traders_in += (q.collateral + q.fee) as u128;
                        open.push((side, entry, q.ko_yes, q.collateral, lev, q.reserve));
                    }
                }
                let max_owed: u64 = open.iter().map(|p| p.3 + p.5).sum();
                prop_assert!(reserved + escrow_collateral >= max_owed);
            }
            // conservation: tokens are neither created nor destroyed
            let held = free as u128 + reserved as u128 + escrow_collateral as u128;
            prop_assert_eq!(held + traders_out, start_total as u128 + traders_in);
        }
    }
}
