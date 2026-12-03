//! Call math: parimutuel pools, the 2% losing-pool fee and its split, drand quicknet rounds,
//! and the Ride index (decisions 2, 3, 4 and 17 in the plan).
//!
//! Every function is pure integer math with checked arithmetic. `None` means overflow or an
//! impossible input; on chain that maps to a math error. Tests: crates/onair_math/tests/calls.rs.

/// Basis points denominator.
pub const BPS: u64 = 10_000;
/// Total fee, taken from the losing pool only (2%).
pub const FEE_BPS: u64 = 200;
/// Fee split, in basis points of the losing pool: 0.8% creator, 0.7% protocol, 0.3% holder fund,
/// 0.2% resolvers. Sums to FEE_BPS.
pub const CREATOR_FEE_BPS: u64 = 80;
pub const PROTOCOL_FEE_BPS: u64 = 70;
pub const HOLDER_FEE_BPS: u64 = 30;
pub const RESOLVER_FEE_BPS: u64 = 20;

/// Call windows (decision 4): open 20 s (long enough to call on a phone once the question shows), then a 30 s watch window.
pub const OPEN_SECS: i64 = 20;
pub const WATCH_SECS: i64 = 30;
/// House calls with no reveal this long after the watch window ends void and refund.
pub const REVEAL_GRACE_SECS: i64 = 60;
/// Any call still unsettled this long after its watch window ends may be voided by anyone,
/// so funds can never be stuck (the dispute window is 10 min, so this is longer).
pub const STALE_VOID_SECS: i64 = 15 * 60;

/// drand quicknet (League of Entropy): genesis time and period.
pub const DRAND_GENESIS: i64 = 1_692_803_367;
pub const DRAND_PERIOD: i64 = 3;
/// On house channels the watch window starts on the first drand round published at least this
/// many seconds after lock, so it starts 2 to 5 s after lock.
pub const DRAND_MIN_DELAY: i64 = 2;

/// Ride index fixed point: 1.0 = 1e9.
pub const INDEX_SCALE: u64 = 1_000_000_000;

/// Outcome sides, matching onair_proof::outcome.
pub const SIDE_YES: u8 = 1;
pub const SIDE_NO: u8 = 2;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FeeSplit {
    pub creator: u64,
    pub protocol: u64,
    pub holder: u64,
    pub resolver: u64,
    /// creator + protocol + holder + resolver, always exactly floor(losing * 2%).
    pub total: u64,
}

/// floor(a * b / d) in u128, None on d = 0 or a u64 overflow of the result.
pub fn mul_div(a: u64, b: u64, d: u64) -> Option<u64> {
    if d == 0 {
        return None;
    }
    let v = (a as u128).checked_mul(b as u128)? / d as u128;
    u64::try_from(v).ok()
}

/// The 2% fee on a losing pool, split 0.8 / 0.7 / 0.3 / 0.2. The protocol share absorbs the
/// rounding so the parts always sum to the total.
pub fn fee_split(losing_pool: u64) -> Option<FeeSplit> {
    let total = mul_div(losing_pool, FEE_BPS, BPS)?;
    let creator = mul_div(losing_pool, CREATOR_FEE_BPS, BPS)?;
    let holder = mul_div(losing_pool, HOLDER_FEE_BPS, BPS)?;
    let resolver = mul_div(losing_pool, RESOLVER_FEE_BPS, BPS)?;
    let protocol = total.checked_sub(creator)?.checked_sub(holder)?.checked_sub(resolver)?;
    Some(FeeSplit { creator, protocol, holder, resolver, total })
}

/// What the winning side shares: the losing pool minus the 2% fee.
pub fn distributable(losing_pool: u64) -> Option<u64> {
    losing_pool.checked_sub(fee_split(losing_pool)?.total)
}

/// Parimutuel payout for `stake` on the winning side: the stake back plus its pro-rata share of
/// the distributable losing pool. A winner never gets back less than their stake.
pub fn payout(stake: u64, winning_pool: u64, losing_pool: u64) -> Option<u64> {
    if stake == 0 {
        return Some(0);
    }
    if stake > winning_pool {
        return None;
    }
    let share = mul_div(stake, distributable(losing_pool)?, winning_pool)?;
    stake.checked_add(share)
}

/// The rung step as a fraction (numerator, denominator): (S + 0.98 L) / S.
pub fn rung_step(survive_pool: u64, bust_pool: u64) -> Option<(u64, u64)> {
    if survive_pool == 0 {
        return None;
    }
    Some((survive_pool.checked_add(distributable(bust_pool)?)?, survive_pool))
}

/// Multiply a rider index by a rung's pool step (floor).
pub fn apply_step(index: u64, survive_pool: u64, bust_pool: u64) -> Option<u64> {
    let (n, d) = rung_step(survive_pool, bust_pool)?;
    mul_div(index, n, d)
}

/// Ride shares minted for a stake joining at `index` (shares are the stake measured at 1.0).
pub fn ride_shares(stake: u64, index: u64) -> Option<u64> {
    if index == 0 {
        return None;
    }
    mul_div(stake, INDEX_SCALE, index)
}

/// Current value of `shares` at `index` (floor). A cash-out pays exactly this, so it can never
/// exceed stake x index / entry index.
pub fn ride_value(shares: u64, index: u64) -> Option<u64> {
    mul_div(shares, index, INDEX_SCALE)
}

/// After a survived rung the riders as a block were paid `rider_payout` (their stake on the
/// winning side plus its share). The new index is set so that the value of all shares never
/// exceeds what was paid: floor(rider_payout * 1e9 / total_shares).
pub fn index_after_survive(total_shares: u64, rider_payout: u64, old_index: u64) -> Option<u64> {
    if total_shares == 0 {
        return Some(old_index);
    }
    // A dust block facing a huge pool can overflow u64: clamp. The block then values below what it was paid
    // (shares x u64::MAX / 1e9 < payout), the excess stays in the ride balance as dust.
    Some(mul_div(rider_payout, INDEX_SCALE, total_shares).unwrap_or(u64::MAX))
}

/// The drand quicknet round current at unix time `ts` (0 before genesis).
pub fn drand_round_at(ts: i64) -> u64 {
    if ts < DRAND_GENESIS {
        return 0;
    }
    ((ts - DRAND_GENESIS) / DRAND_PERIOD) as u64 + 1
}

/// Unix time at which drand quicknet round `round` is published.
pub fn drand_round_time(round: u64) -> Option<i64> {
    let r = i64::try_from(round).ok()?.checked_sub(1)?;
    if r < 0 {
        return None;
    }
    DRAND_GENESIS.checked_add(r.checked_mul(DRAND_PERIOD)?)
}

/// The round a house call's watch window starts on: the first round published at least
/// DRAND_MIN_DELAY seconds after lock (so 2 to 5 s after lock).
pub fn drand_watch_round(lock_ts: i64) -> Option<u64> {
    let target = lock_ts.checked_add(DRAND_MIN_DELAY)?;
    if target <= DRAND_GENESIS {
        return Some(1);
    }
    let since = target - DRAND_GENESIS;
    let r = (since + DRAND_PERIOD - 1) / DRAND_PERIOD; // ceil
    u64::try_from(r).ok()?.checked_add(1)
}
