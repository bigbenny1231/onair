//! Unit and property tests for onair_math::calls.
use onair_math::calls::*;
use proptest::prelude::*;

#[test]
fn fee_split_exact() {
    let f = fee_split(1_000_000).unwrap();
    assert_eq!(f, FeeSplit { creator: 8_000, protocol: 7_000, holder: 3_000, resolver: 2_000, total: 20_000 });
    // rounding goes to protocol; parts always sum to the total
    let f = fee_split(149).unwrap();
    assert_eq!(f.total, 2);
    assert_eq!(f.creator + f.protocol + f.holder + f.resolver, f.total);
    assert_eq!(fee_split(0).unwrap(), FeeSplit::default());
    assert_eq!(CREATOR_FEE_BPS + PROTOCOL_FEE_BPS + HOLDER_FEE_BPS + RESOLVER_FEE_BPS, FEE_BPS);
}

#[test]
fn payout_worked() {
    // 600 YES, 400 NO, YES wins: 98% of 400 = 392 shared over 600.
    assert_eq!(payout(100, 600, 400).unwrap(), 100 + 392 * 100 / 600);
    assert_eq!(payout(600, 600, 400).unwrap(), 992);
    // empty losing pool: stake back, never less
    assert_eq!(payout(50, 50, 0).unwrap(), 50);
    assert!(payout(51, 50, 0).is_none());
    assert_eq!(payout(0, 0, 10).unwrap(), 0);
}

#[test]
fn ride_worked_example() {
    // Plan worked example, points with 6 decimals. Rung 1: survive 3000, bust 1000 -> 1.327.
    let p = 1_000_000u64;
    let i1 = apply_step(INDEX_SCALE, 3000 * p, 1000 * p).unwrap();
    assert_eq!(i1, 1_326_666_666);
    assert_eq!(ride_value(100 * p, i1).unwrap(), 132_666_666);
    // Rung 2: survive 3353, bust 1500 -> step 1.438, ride about 190.8
    let i2 = apply_step(i1, 3353 * p, 1500 * p).unwrap();
    let v = ride_value(100 * p, i2).unwrap();
    assert!(v > 190_700_000 && v < 190_900_000, "{v}");
    // joining later at i1 with 132.67 gives 100 shares
    assert_eq!(ride_shares(132_666_666, i1).unwrap(), 99_999_999);
}

#[test]
fn ride_block_matches_step() {
    // The on-chain path (payout of the riders' block, then index from shares) tracks apply_step.
    let total = 2_000_000_000u64;
    let v = ride_value(total, INDEX_SCALE).unwrap();
    let p = payout(v, 3_000_000_000, 1_000_000_000).unwrap();
    let i = index_after_survive(total, p, INDEX_SCALE).unwrap();
    assert_eq!(i, apply_step(INDEX_SCALE, 3_000_000_000, 1_000_000_000).unwrap());
    assert_eq!(index_after_survive(0, 5, 7).unwrap(), 7);
}

#[test]
fn drand_rounds() {
    assert_eq!(drand_round_at(DRAND_GENESIS - 1), 0);
    assert_eq!(drand_round_at(DRAND_GENESIS), 1);
    assert_eq!(drand_round_at(DRAND_GENESIS + 2), 1);
    assert_eq!(drand_round_at(DRAND_GENESIS + 3), 2);
    assert_eq!(drand_round_time(1).unwrap(), DRAND_GENESIS);
    assert_eq!(drand_round_time(2).unwrap(), DRAND_GENESIS + 3);
    assert!(drand_round_time(0).is_none());
    let lock = DRAND_GENESIS + 300; // exactly on round 101
    let r = drand_watch_round(lock).unwrap();
    assert_eq!(r, 102);
    assert_eq!(drand_round_time(r).unwrap(), lock + 3);
    let lock = DRAND_GENESIS + 301;
    assert_eq!(drand_round_time(drand_watch_round(lock).unwrap()).unwrap(), lock + 2);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn fee_parts_sum(l in 0u64..=u64::MAX / BPS) {
        let f = fee_split(l).unwrap();
        prop_assert_eq!(f.creator + f.protocol + f.holder + f.resolver, f.total);
        prop_assert_eq!(f.total, ((l as u128) * 200 / 10_000) as u64);
        prop_assert_eq!(distributable(l).unwrap() + f.total, l);
        prop_assert!(f.creator == ((l as u128) * 80 / 10_000) as u64);
    }

    #[test]
    fn payouts_never_exceed_pool(
        stakes in proptest::collection::vec((1u64..1_000_000_000_000, any::<bool>()), 1..60),
        yes_wins in any::<bool>(),
    ) {
        let yes: u64 = stakes.iter().filter(|s| s.1).map(|s| s.0).sum();
        let no: u64 = stakes.iter().filter(|s| !s.1).map(|s| s.0).sum();
        let (w, l) = if yes_wins { (yes, no) } else { (no, yes) };
        prop_assume!(w > 0);
        let mut paid = 0u64;
        for (amt, side) in &stakes {
            if *side == yes_wins {
                let p = payout(*amt, w, l).unwrap();
                prop_assert!(p >= *amt, "winner below stake");
                paid += p;
            }
        }
        let fee = fee_split(l).unwrap().total;
        prop_assert!(paid + fee <= yes + no);
        // rounding dust is bounded by the number of winners
        let winners = stakes.iter().filter(|s| s.1 == yes_wins).count() as u64;
        prop_assert!(yes + no - paid - fee <= winners);
    }

    #[test]
    fn ride_cash_outs_never_exceed_index(
        joins in proptest::collection::vec(1u64..1_000_000_000_000, 1..20),
        rungs in proptest::collection::vec((1u64..1_000_000_000_000, 0u64..1_000_000_000_000), 1..8),
    ) {
        // Riders join at 1.0, then survive every rung; callers add to both sides.
        let mut index = INDEX_SCALE;
        let shares: Vec<u64> = joins.iter().map(|s| ride_shares(*s, index).unwrap()).collect();
        let total: u64 = shares.iter().sum();
        for (callers_survive, bust) in rungs {
            let v = ride_value(total, index).unwrap();
            let survive_pool = v + callers_survive;
            let p = payout(v, survive_pool, bust).unwrap();
            let new_index = index_after_survive(total, p, index).unwrap();
            // the block's value at the new index never exceeds what the call paid it
            prop_assert!(ride_value(total, new_index).unwrap() <= p);
            index = new_index;
        }
        let outs: u64 = shares.iter().map(|s| ride_value(*s, index).unwrap()).sum();
        prop_assert!(outs <= ride_value(total, index).unwrap());
        for (s, j) in shares.iter().zip(&joins) {
            // a cash-out is stake x index (floor), never more
            let exact = (*j as u128) * (index as u128) / (INDEX_SCALE as u128);
            prop_assert!(ride_value(*s, index).unwrap() as u128 <= exact);
        }
    }

    #[test]
    fn bust_zeroes(shares in 1u64..u64::MAX) {
        prop_assert_eq!(ride_value(shares, 0).unwrap(), 0);
    }

    #[test]
    fn step_never_below_one(s in 1u64..u64::MAX / 4, l in 0u64..u64::MAX / 4, i in 1u64..1_000_000_000_000_000) {
        if let Some(n) = apply_step(i, s, l) { prop_assert!(n >= i); }
    }

    #[test]
    fn watch_round_lands_2_to_5s(lock in DRAND_GENESIS..DRAND_GENESIS + 10_000_000_000) {
        let r = drand_watch_round(lock).unwrap();
        let t = drand_round_time(r).unwrap();
        prop_assert!(t >= lock + 2 && t < lock + 5, "lock {} t {}", lock, t);
        prop_assert_eq!(drand_round_at(t), r);
    }
}
