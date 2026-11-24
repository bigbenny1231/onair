//! Show Coin curve: p(s) = 1e-8 * max(1, s)^1.6 SOL per token, with s = tokens sold in millions.
//!
//! Exact integer math, no floats. `s^0.6` is the integer fifth root of `s^3`, so every value here is
//! a floor of the true curve at a fixed scale and the area under the curve is monotonic in supply.
//! Meteora DBC prices the live pools (16 constant-product segments fitted to this curve by
//! `scripts/chain/dbc-config.py`); this module is the reference the fit, the services, the tests and
//! the own-curve fallback (plan risk 6) all share.
//!
//! Units: token amounts are base units of a 6-decimal coin mint. Quote amounts are base units of the
//! mode's quote mint, given as `quote_per_sol` (Real: 1e9 lamports; Play: 1e8 PTS base units, since
//! 1 SOL = 100 points and PTS has 6 decimals).

/// Show Coin mint decimals.
pub const TOKEN_DECIMALS: u8 = 6;
/// Base units in one whole token.
pub const TOKEN_UNIT: u128 = 1_000_000;
/// Base units in one million tokens (the curve's `s` unit).
pub const MILLION: u128 = 1_000_000 * TOKEN_UNIT;
/// Real mode quote: lamports per SOL.
pub const REAL_QUOTE_PER_SOL: u64 = 1_000_000_000;
/// Play mode quote: PTS base units per SOL (100 points, 6 decimals).
pub const PLAY_QUOTE_PER_SOL: u64 = 100_000_000;
/// Graduation raise for the full curve: 85 SOL of quote (8,500 points in Play), near 47M sold.
pub const GRADUATION_RAISE_LAMPORTS: u64 = 85 * REAL_QUOTE_PER_SOL;
/// Same raise in Play units (8,500 points).
pub const PLAY_GRADUATION_RAISE: u64 = 8_500 * 1_000_000;
/// Real devnet pools graduate early at 2 SOL (about 11M sold) so they can be filled with faucet SOL.
pub const REAL_DEVNET_GRADUATION_RAISE: u64 = 2 * REAL_QUOTE_PER_SOL;
/// Highest supply this module prices (u128 headroom for `s^3`): 600M tokens.
pub const MAX_SUPPLY: u64 = 600 * MILLION as u64;

/// s inside the root is kept at scale 1e10: s_fp = base units / 100.
const S_SCALE_DIV: u128 = 100;
/// s = 1 at that scale.
const ONE_FP: u128 = 10_000_000_000;
/// `s^0.6` comes back at this scale (1e30 under the fifth root).
const R_SCALE: u128 = 1_000_000;
/// Area is kept at scale 1e26 (s_fp^2 at 1e20 times r at 1e6).
const AREA_SCALE: u128 = 100_000_000_000_000_000_000_000_000;
/// Area reduced to scale 1e12 before multiplying by the quote unit.
const AREA_REDUCE: u128 = 100_000_000_000_000; // 1e14

/// Rounding direction for quote amounts. Up for what a buyer pays, Down for what a seller receives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rounding {
    Down,
    Up,
}

/// floor(x^(1/5)) for any u128.
pub fn iroot5(x: u128) -> u128 {
    if x < 2 {
        return x;
    }
    // Start at a power of two that is >= the true root, then Newton steps from above.
    let bits = 128 - x.leading_zeros();
    let mut r: u128 = 1u128 << bits.div_ceil(5);
    loop {
        let next = (4 * r + x / r.pow(4)) / 5;
        if next >= r {
            break;
        }
        r = next;
    }
    while r.checked_pow(5).map_or(true, |v| v > x) {
        r -= 1;
    }
    while (r + 1).checked_pow(5).is_some_and(|v| v <= x) {
        r += 1;
    }
    r
}

/// s^0.6 at scale 1e6 for supply `supply` (base units), s in millions. None above MAX_SUPPLY.
fn pow06(supply: u64) -> Option<u128> {
    if supply > MAX_SUPPLY {
        return None;
    }
    let s_fp = supply as u128 / S_SCALE_DIV;
    Some(iroot5(s_fp.checked_pow(3)?))
}

/// Area under max(1, x)^1.6 from 0 to s, at scale 1e26 (floor).
pub fn area(supply: u64) -> Option<u128> {
    let s_fp = supply as u128 / S_SCALE_DIV;
    if s_fp <= ONE_FP {
        return s_fp.checked_mul(AREA_SCALE / ONE_FP);
    }
    let r = pow06(supply)?;
    let s26 = s_fp.checked_mul(s_fp)?.checked_mul(r)?; // s^2.6 at 1e26
    // 1 + (s^2.6 - 1) / 2.6
    let tail = s26.checked_sub(AREA_SCALE)?.checked_mul(10)? / 26;
    tail.checked_add(AREA_SCALE)
}

/// Total quote paid to sell `supply` tokens from zero: 0.01 SOL times the area (s in millions).
pub fn cost_to(supply: u64, quote_per_sol: u64, rounding: Rounding) -> Option<u128> {
    let a = area(supply)?;
    // quote = qps * a / 1e28, done as (a / 1e14) * qps / 1e14.
    let a12 = a / AREA_REDUCE;
    let num = a12.checked_mul(quote_per_sol as u128)?;
    let q = num / AREA_REDUCE;
    Some(match rounding {
        Rounding::Down => q,
        Rounding::Up if num % AREA_REDUCE != 0 || a % AREA_REDUCE != 0 => q + 1,
        Rounding::Up => q,
    })
}

/// Quote to move supply from `s0` to `s1` (s1 >= s0). Up for buys (never under-charges), Down for sells.
pub fn cost_between(s0: u64, s1: u64, quote_per_sol: u64, rounding: Rounding) -> Option<u64> {
    if s1 < s0 {
        return None;
    }
    if s1 == s0 {
        return Some(0);
    }
    let (hi_r, lo_r) = match rounding {
        Rounding::Up => (Rounding::Up, Rounding::Down),
        Rounding::Down => (Rounding::Down, Rounding::Up),
    };
    let hi = cost_to(s1, quote_per_sol, hi_r)?;
    let lo = cost_to(s0, quote_per_sol, lo_r)?;
    u64::try_from(hi.saturating_sub(lo)).ok()
}

/// Spot price in quote base units per 1,000 whole tokens (the UI shows per-1K prices). Floor.
pub fn price_per_1k(supply: u64, quote_per_sol: u64) -> Option<u64> {
    // per token = qps * 1e-8 * s^1.6; per 1K = qps * 1e-5 * s^1.6.
    let raw = supply as u128 / S_SCALE_DIV;
    let (s_fp, r) = if raw <= ONE_FP { (ONE_FP, R_SCALE) } else { (raw, pow06(supply)?) };
    let s16 = s_fp.checked_mul(r)?; // s^1.6 at 1e16
    let v = s16.checked_mul(quote_per_sol as u128)? / 1_000_000_000_000_000_000_000u128; // 1e21
    u64::try_from(v).ok()
}

/// Result of a buy quote.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuyQuote {
    pub tokens_out: u64,
    /// Quote actually consumed (<= quote_in, rounded up per the curve).
    pub cost: u64,
    pub supply_after: u64,
}

/// Most tokens `quote_in` buys at supply `supply`, rounded so the buyer is never over-served.
/// `cap` is the graduation supply; a quote stops there.
pub fn quote_buy(supply: u64, quote_in: u64, quote_per_sol: u64, cap: u64) -> Option<BuyQuote> {
    let cap = core::cmp::min(cap, MAX_SUPPLY);
    if supply > cap {
        return None;
    }
    let (mut lo, mut hi) = (0u64, cap - supply);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        if cost_between(supply, supply + mid, quote_per_sol, Rounding::Up)? <= quote_in {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let cost = cost_between(supply, supply + lo, quote_per_sol, Rounding::Up)?;
    Some(BuyQuote { tokens_out: lo, cost, supply_after: supply + lo })
}

/// Quote received for selling `tokens_in` at supply `supply` (floor, never over-pays the seller).
pub fn quote_sell(supply: u64, tokens_in: u64, quote_per_sol: u64) -> Option<u64> {
    let s0 = supply.checked_sub(tokens_in)?;
    cost_between(s0, supply, quote_per_sol, Rounding::Down)
}

/// Smallest supply whose cumulative raise reaches `raise` (the graduation supply).
pub fn supply_at_raise(raise: u64, quote_per_sol: u64) -> Option<u64> {
    let (mut lo, mut hi) = (0u64, MAX_SUPPLY);
    if cost_to(hi, quote_per_sol, Rounding::Down)? < raise as u128 {
        return None;
    }
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        if cost_to(mid, quote_per_sol, Rounding::Down)? >= raise as u128 {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Some(lo)
}

/// Tokens that go into the locked LP at graduation: raise / p(graduation supply), floor.
pub fn graduation_lp_tokens(grad_supply: u64, raise: u64, quote_per_sol: u64) -> Option<u64> {
    let p1k = price_per_1k(grad_supply, quote_per_sol)? as u128;
    if p1k == 0 {
        return None;
    }
    u64::try_from((raise as u128).checked_mul(1_000 * TOKEN_UNIT)? / p1k).ok()
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use proptest::prelude::*;

    fn f_price(s: f64) -> f64 {
        1e-8 * s.max(1.0).powf(1.6)
    }
    /// Exact float integral of the front end's curve, SOL for s0..s1 (millions).
    fn f_cost(s0: f64, s1: f64) -> f64 {
        let a = |s: f64| if s <= 1.0 { s } else { 1.0 + (s.powf(2.6) - 1.0) / 2.6 };
        0.01 * (a(s1) - a(s0))
    }
    /// The front end's quote (src/data/mock/index.ts): a 0.05M-step left sum. Returns whole tokens.
    fn fe_quote(s0: f64, sol: f64) -> f64 {
        let (mut s, mut left, step) = (s0, sol, 0.05);
        while left > 0.0 && s < 800.0 {
            let cost = f_price(s) * step * 1e6;
            if cost > left {
                s += (left / cost) * step;
                left = 0.0;
            } else {
                left -= cost;
                s += step;
            }
        }
        (s - s0) * 1e6
    }
    const M: u64 = MILLION as u64;

    #[test]
    fn iroot5_exact() {
        for x in [0u128, 1, 31, 32, 33, 243, 244, 1u128 << 100, u128::MAX] {
            let r = iroot5(x);
            assert!(r.pow(5) <= x);
            assert!((r + 1).checked_pow(5).map_or(true, |v| v > x));
        }
    }

    #[test]
    fn graduation_points() {
        let s = supply_at_raise(GRADUATION_RAISE_LAMPORTS, REAL_QUOTE_PER_SOL).unwrap();
        let m = s as f64 / M as f64;
        assert!((46.5..47.5).contains(&m), "grad supply {m}M");
        let sp = supply_at_raise(PLAY_GRADUATION_RAISE, PLAY_QUOTE_PER_SOL).unwrap();
        assert!((sp as i128 - s as i128).abs() < M as i128 / 100);
        let lp = graduation_lp_tokens(s, GRADUATION_RAISE_LAMPORTS, REAL_QUOTE_PER_SOL).unwrap() as f64 / M as f64;
        assert!((17.0..19.0).contains(&lp), "lp {lp}M");
        assert!((64.0..66.0).contains(&(m + lp)), "mint {}M", m + lp);
        let sd = supply_at_raise(REAL_DEVNET_GRADUATION_RAISE, REAL_QUOTE_PER_SOL).unwrap() as f64 / M as f64;
        assert!((10.5..11.5).contains(&sd), "devnet grad {sd}M");
    }

    #[test]
    fn level_costs_as_shown() {
        // Plan decision 13: at 10M sold Co-host (500K tokens) costs about 20 points; near graduation about 230.
        let k500 = 500_000 * TOKEN_UNIT as u64;
        let at10 = cost_between(10 * M, 10 * M + k500, PLAY_QUOTE_PER_SOL, Rounding::Up).unwrap() as f64 / 1e6;
        assert!((19.0..21.5).contains(&at10), "co-host at 10M = {at10}");
        let near = cost_between(46 * M, 46 * M + k500, PLAY_QUOTE_PER_SOL, Rounding::Up).unwrap() as f64 / 1e6;
        assert!((215.0..245.0).contains(&near), "co-host near graduation = {near}");
    }

    #[test]
    fn price_matches_front_end() {
        for s in [0.5f64, 1.0, 2.0, 10.0, 25.0, 47.0, 300.0] {
            let p = price_per_1k((s * M as f64) as u64, REAL_QUOTE_PER_SOL).unwrap() as f64;
            let want = f_price(s) * 1e3 * 1e9;
            assert!((p - want).abs() <= want * 2e-6 + 1.0, "s={s} {p} vs {want}");
        }
    }

    #[test]
    fn rejects_out_of_range() {
        assert!(area(MAX_SUPPLY + 1).is_none());
        assert!(cost_between(5, 4, REAL_QUOTE_PER_SOL, Rounding::Up).is_none());
        assert!(quote_sell(10, 11, REAL_QUOTE_PER_SOL).is_none());
    }

    proptest! {
        #[test]
        fn cost_matches_exact_integral(s0 in 0u64..60 * M, d in 1u64..20 * M) {
            let s1 = s0 + d;
            let q = cost_between(s0, s1, REAL_QUOTE_PER_SOL, Rounding::Up).unwrap() as f64;
            let want = f_cost(s0 as f64 / M as f64, s1 as f64 / M as f64) * 1e9;
            // r = s^0.6 is floored at 1e-6, so the error is at most s^2 * 1e-6 / 2.6 * 1e7 lamports.
            let s = s1 as f64 / M as f64;
            let tol = s * s * 1e7 * 1.2e-6 / 2.6 + want * 1e-9 + 2.0;
            prop_assert!((q - want).abs() <= tol, "{} vs {} tol {}", q, want, tol);
        }

        #[test]
        fn quote_matches_front_end(s0m in 2.0f64..45.0, sol in 0.001f64..5.0) {
            let s0 = (s0m * M as f64) as u64;
            let qin = (sol * 1e9) as u64;
            let q = quote_buy(s0, qin, REAL_QUOTE_PER_SOL, MAX_SUPPLY).unwrap();
            let fe = fe_quote(s0m, sol);
            let tokens = q.tokens_out as f64 / TOKEN_UNIT as f64;
            // The front end's 0.05M left sum over-serves by up to about 0.05 * 1.6 / (2 s) relative.
            let tol = 0.05 * 1.6 / s0m + 1e-4;
            prop_assert!((tokens - fe).abs() <= fe * tol + 1.0, "{} vs fe {}", tokens, fe);
            prop_assert!(q.cost <= qin);
        }

        #[test]
        fn quote_matches_exact_curve(s0 in 0u64..45 * M, qin in 1_000u64..20_000_000_000u64) {
            let q = quote_buy(s0, qin, REAL_QUOTE_PER_SOL, MAX_SUPPLY).unwrap();
            let paid = f_cost(s0 as f64 / M as f64, q.supply_after as f64 / M as f64) * 1e9;
            let s = q.supply_after as f64 / M as f64;
            prop_assert!(paid <= qin as f64 + s * s * 5e-6 * 1e7 / 2.6 + 2.0);
        }

        #[test]
        fn buy_then_sell_never_gains(s0 in 0u64..40 * M, qin in 1u64..10_000_000_000u64) {
            let q = quote_buy(s0, qin, REAL_QUOTE_PER_SOL, MAX_SUPPLY).unwrap();
            let back = quote_sell(q.supply_after, q.tokens_out, REAL_QUOTE_PER_SOL).unwrap();
            prop_assert!(back <= q.cost);
            prop_assert!(q.cost <= qin);
        }

        #[test]
        fn area_monotonic(a in 0u64..MAX_SUPPLY, d in 0u64..1_000_000_000u64) {
            let b = core::cmp::min(a + d, MAX_SUPPLY);
            prop_assert!(area(a).unwrap() <= area(b).unwrap());
        }

        #[test]
        fn split_buys_cost_no_less(s0 in 0u64..40 * M, t1 in 1u64..2 * M, t2 in 1u64..2 * M) {
            let one = cost_between(s0, s0 + t1 + t2, PLAY_QUOTE_PER_SOL, Rounding::Up).unwrap();
            let two = cost_between(s0, s0 + t1, PLAY_QUOTE_PER_SOL, Rounding::Up).unwrap()
                + cost_between(s0 + t1, s0 + t1 + t2, PLAY_QUOTE_PER_SOL, Rounding::Up).unwrap();
            prop_assert!(two + 1 >= one);
        }
    }
}
