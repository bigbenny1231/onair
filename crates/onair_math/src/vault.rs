//! Quorum vault math: NAV, share issue and redemption, repay splits and mark limits.
//!
//! Share math uses a one-unit virtual offset, `shares = amount * (S + 1) / (A + 1)`, and always floors,
//! so rounding never favors the depositor or the withdrawer: whatever is lost to rounding stays with
//! the remaining holders.

/// Basis point denominator.
pub const BPS: u64 = 10_000;

/// NAV = free + reserved + outstanding + deployed + nav_adjust (marked value change of deployed funds).
/// None if it overflows or would go negative.
pub fn nav(free: u64, reserved: u64, outstanding: u64, deployed: u64, nav_adjust: i64) -> Option<u64> {
    let base = (free as i128) + (reserved as i128) + (outstanding as i128) + (deployed as i128);
    let v = base.checked_add(nav_adjust as i128)?;
    if v < 0 {
        return None;
    }
    u64::try_from(v).ok()
}

/// Shares minted for a deposit of `amount` when `total_shares` exist and the vault's NAV is `nav`. Floor.
pub fn shares_for_deposit(amount: u64, total_shares: u64, nav: u64) -> Option<u64> {
    let v = (amount as u128).checked_mul(total_shares as u128 + 1)? / (nav as u128 + 1);
    u64::try_from(v).ok()
}

/// Assets paid for redeeming `shares` out of `total_shares` at NAV `nav`. Floor, capped at NAV.
pub fn assets_for_shares(shares: u64, total_shares: u64, nav: u64) -> Option<u64> {
    if shares > total_shares {
        return None;
    }
    let v = (shares as u128).checked_mul(nav as u128 + 1)? / (total_shares as u128 + 1);
    Some(core::cmp::min(u64::try_from(v).ok()?, nav))
}

/// Share price at 1e9 scale (assets per share), for events and the UI.
pub fn share_price_e9(total_shares: u64, nav: u64) -> u64 {
    let v = (nav as u128 + 1) * 1_000_000_000 / (total_shares as u128 + 1);
    u64::try_from(v).unwrap_or(u64::MAX)
}

/// floor(amount * bps / 10_000).
pub fn bps_of(amount: u64, bps: u64) -> Option<u64> {
    u64::try_from((amount as u128).checked_mul(bps as u128)? / BPS as u128).ok()
}

/// How a grantee's repay(amount, loss) lands on its outstanding principal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RepaySplit {
    /// Principal closed out of the allowance's outstanding.
    pub principal_closed: u64,
    /// Principal written off (loss), part of principal_closed.
    pub loss_applied: u64,
    /// Tokens returned beyond the principal they close (gain to the vault).
    pub gain: u64,
}

/// `amount` tokens come back and `loss` principal is written off. Loss closes first, then the returned
/// amount closes what principal is left; anything beyond the outstanding principal is gain.
pub fn repay_split(amount: u64, loss: u64, outstanding: u64) -> RepaySplit {
    let loss_applied = core::cmp::min(loss, outstanding);
    let principal_from_amount = core::cmp::min(amount, outstanding - loss_applied);
    RepaySplit {
        principal_closed: loss_applied + principal_from_amount,
        loss_applied,
        gain: amount - principal_from_amount,
    }
}

/// True if moving nav_adjust from `old` to `new` stays within `max_step_bps` of the base NAV.
pub fn mark_within(base_nav: u64, old: i64, new: i64, max_step_bps: u16) -> bool {
    let step = (new as i128 - old as i128).unsigned_abs();
    let limit = (base_nav as u128) * (max_step_bps as u128) / (BPS as u128);
    step <= limit
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn first_deposit_is_one_to_one() {
        assert_eq!(shares_for_deposit(5_000, 0, 0), Some(5_000));
        assert_eq!(assets_for_shares(5_000, 5_000, 5_000), Some(5_000));
    }

    #[test]
    fn nav_never_negative() {
        assert_eq!(nav(10, 0, 0, 5, -15), Some(0));
        assert_eq!(nav(10, 0, 0, 5, -16), None);
        assert_eq!(nav(10, 2, 3, 5, 7), Some(27));
    }

    #[test]
    fn repay_cases() {
        // loss: drew 200, 150 back, 50 written off
        assert_eq!(repay_split(150, 50, 200), RepaySplit { principal_closed: 200, loss_applied: 50, gain: 0 });
        // gain: drew 200, 250 back
        assert_eq!(repay_split(250, 0, 200), RepaySplit { principal_closed: 200, loss_applied: 0, gain: 50 });
        // partial close on a larger line
        assert_eq!(repay_split(250, 0, 1_000), RepaySplit { principal_closed: 250, loss_applied: 0, gain: 0 });
    }

    proptest! {
        #[test]
        fn deposit_then_redeem_never_gains(amount in 1u64..1u64 << 50, s in 0u64..1u64 << 50, a in 0u64..1u64 << 50) {
            let minted = shares_for_deposit(amount, s, a).unwrap();
            let back = assets_for_shares(minted, s + minted, a + amount).unwrap();
            prop_assert!(back <= amount);
        }

        #[test]
        fn holders_never_diluted_by_deposit(amount in 0u64..1u64 << 50, s in 0u64..1u64 << 50, a in 0u64..1u64 << 50) {
            let minted = shares_for_deposit(amount, s, a).unwrap();
            let (s2, a2) = (s as u128 + minted as u128, a as u128 + amount as u128);
            // (a2+1)/(s2+1) >= (a+1)/(s+1)
            prop_assert!((a2 + 1) * (s as u128 + 1) >= (a as u128 + 1) * (s2 + 1));
        }

        #[test]
        fn holders_never_diluted_by_withdraw(s in 1u64..1u64 << 50, a in 0u64..1u64 << 50, frac in 0u64..=10_000u64) {
            let shares = (s as u128 * frac as u128 / 10_000) as u64;
            let out = assets_for_shares(shares, s, a).unwrap();
            prop_assert!(out <= a);
            let (s2, a2) = (s as u128 - shares as u128, a as u128 - out as u128);
            prop_assert!((a2 + 1) * (s as u128 + 1) >= (a as u128 + 1) * (s2 + 1));
        }

        #[test]
        fn redeem_all_bounded(s in 1u64..1u64 << 60, a in 0u64..1u64 << 60) {
            prop_assert!(assets_for_shares(s, s, a).unwrap() <= a);
            prop_assert!(assets_for_shares(s + 1, s, a).is_none());
        }

        #[test]
        fn repay_conserves(amount in 0u64..1u64 << 60, loss in 0u64..1u64 << 60, out in 0u64..1u64 << 60) {
            let r = repay_split(amount, loss, out);
            prop_assert!(r.principal_closed <= out);
            prop_assert!(r.loss_applied <= r.principal_closed);
            // tokens back = principal closed - loss + gain
            prop_assert_eq!(amount as u128, (r.principal_closed - r.loss_applied) as u128 + r.gain as u128);
            // gain only once the line is fully closed
            if r.gain > 0 { prop_assert_eq!(r.principal_closed, out); }
        }
    }
}
