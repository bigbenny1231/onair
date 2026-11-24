/**
 * Exact integer mirrors of crates/onair_math (calls) so quotes in the UI equal what the program pays:
 * 2% fee from the losing pool only (0.8 creator, 0.7 protocol, 0.3 holder fund, 0.2 resolvers),
 * winners get stake + stake x (losing - fee) / winning, floor division throughout.
 */
export const BPS = 10_000n;
export const FEE_BPS = 200n;
export const FEE_SPLIT_BPS = { creator: 80n, protocol: 70n, holder: 30n, resolver: 20n } as const;
export const INDEX_SCALE = 1_000_000_000n;

export const mulDiv = (a: bigint, b: bigint, d: bigint) => { if (d === 0n) throw new Error("div by zero"); return (a * b) / d; };

export function feeSplit(losing: bigint) {
  const total = mulDiv(losing, FEE_BPS, BPS);
  const creator = mulDiv(losing, FEE_SPLIT_BPS.creator, BPS);
  const holder = mulDiv(losing, FEE_SPLIT_BPS.holder, BPS);
  const resolver = mulDiv(losing, FEE_SPLIT_BPS.resolver, BPS);
  return { total, creator, holder, resolver, protocol: total - creator - holder - resolver };
}
export const distributable = (losing: bigint) => losing - feeSplit(losing).total;

/** What a winning stake is paid at settle (never below the stake). */
export function payout(stake: bigint, winningPool: bigint, losingPool: bigint): bigint {
  if (stake === 0n) return 0n;
  if (stake > winningPool) throw new Error("stake above winning pool");
  return stake + mulDiv(stake, distributable(losingPool), winningPool);
}

/** Parimutuel multiplier for one more unit on `side` at today's pools (>= 1). */
export function multiplier(yesPool: bigint, noPool: bigint, side: "YES" | "NO"): number {
  const [w, l] = side === "YES" ? [yesPool, noPool] : [noPool, yesPool];
  if (w === 0n) return 1;
  return 1 + Number(distributable(l)) / Number(w);
}

/** Ride: shares minted at an index, value of shares at an index, the index step a surviving rung applies. */
export const rideShares = (stake: bigint, index: bigint) => mulDiv(stake, INDEX_SCALE, index);
export const rideValue = (shares: bigint, index: bigint) => mulDiv(shares, index, INDEX_SCALE);
export const applyStep = (index: bigint, survive: bigint, bust: bigint) => (survive === 0n ? index : mulDiv(index, survive + distributable(bust), survive));
export const indexToNumber = (index: bigint) => Number(index) / 1e9;

/** Dispute bond: 10% of the pot, clamped to [5, 50] units of the mode (base units in). */
export function disputeBond(pot: bigint, unit: bigint): bigint {
  const b = pot / 10n;
  return b < 5n * unit ? 5n * unit : b > 50n * unit ? 50n * unit : b;
}

/** quorum_vaults NAV (onair_math vault::nav): free + reserved + outstanding + deployed + nav_adjust, never below zero. */
export function vaultNav(v: { free: bigint; reserved: bigint; outstanding: bigint; deployed: bigint; navAdjust: bigint }): bigint {
  const n = v.free + v.reserved + v.outstanding + v.deployed + v.navAdjust;
  return n < 0n ? 0n : n;
}
/** Assets paid for redeeming `shares` out of `totalShares` at NAV `nav` (onair_math vault::assets_for_shares: floor, capped at NAV). */
export function assetsForShares(shares: bigint, totalShares: bigint, nav: bigint): bigint {
  if (shares > totalShares) throw new Error("more shares than exist");
  const v = (shares * (nav + 1n)) / (totalShares + 1n);
  return v < nav ? v : nav;
}
