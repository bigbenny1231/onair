/**
 * Wave 1h perp rules the programs enforce, mirrored for clients:
 *   cut gap   create_market needs cut_ts <= latestCut(now, end_ts): end minus max(300 s, a quarter of the time left)
 *   OI cap    open refuses (OpenInterestCap) once a side's open notional passes 2 x oi_cap x that side's price
 *             (YES price for longs, NO price for shorts), so a 50% price carries exactly oi_cap
 */
import { CUT_GAP_DIVISOR, MIN_CUT_GAP_SECS, PPM } from "./constants";

/** Latest cut a perp listed at `now` on a market ending at `endTs` may use (onair_perps latest_cut). */
export function latestCut(now: bigint | number, endTs: bigint | number): bigint {
  const end = BigInt(endTs);
  const left = end - BigInt(now);
  const gap = left / BigInt(CUT_GAP_DIVISOR);
  return end - (gap > BigInt(MIN_CUT_GAP_SECS) ? gap : BigInt(MIN_CUT_GAP_SECS));
}

export interface CutCheck { ok: boolean; latest: bigint }
/** Whether `cutTs` is allowed for a perp listed now (BadCut otherwise). */
export function cutCheck(i: { now: bigint | number; endTs: bigint | number; cutTs: bigint | number }): CutCheck {
  const latest = latestCut(i.now, i.endTs);
  return { ok: BigInt(i.cutTs) <= latest, latest };
}

/** A side's open notional cap at a YES price (ppm): 2 x oiCap x the side's price (onair_perps oi_fits). */
export function sideCap(oiCap: bigint, side: "LONG" | "SHORT", yesPpm: bigint): bigint {
  const price = side === "LONG" ? yesPpm : PPM - yesPpm;
  return (oiCap * 2n * (price < 0n ? 0n : price)) / PPM;
}

export interface OiSide { cap: bigint; open: bigint; room: bigint }
/** Cap, open notional and room left on each side of a perp at a YES price (ppm). oiCap 0 (no cap set) reads as no room. */
export function oiRoom(m: { oiCap: bigint; oiLong: bigint; oiShort: bigint }, yesPpm: bigint): { long: OiSide; short: OiSide } {
  const side = (s: "LONG" | "SHORT", open: bigint): OiSide => {
    const cap = sideCap(m.oiCap, s, yesPpm);
    return { cap, open, room: cap > open ? cap - open : 0n };
  };
  return { long: side("LONG", m.oiLong), short: side("SHORT", m.oiShort) };
}

/**
 * fin-chain: whether `wallet` may list a perp on this market from the app (the program's create_market creator path): it is the market's
 * creator, it funded the market itself (`creatorDeposits > 0`; admin-funded and house markets are listed by Onair) and the market is open.
 * Gives the reason it may not, or undefined.
 */
export function creatorPerpListable(link: { creator: string; creatorDeposits: number; lpDeposited: bigint; status: number }, wallet: string): "not-creator" | "not-creator-funded" | "not-open" | undefined {
  if (link.creator !== wallet) return "not-creator";
  if (link.creatorDeposits === 0 || link.lpDeposited === 0n) return "not-creator-funded";
  if (link.status !== 0) return "not-open";
  return undefined;
}
