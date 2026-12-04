/**
 * The words a segment market row shows: its liquidity in the mode's unit, when it closes, and whether it can still be traded.
 * Pure (no data layer): the stream room, the All markets list and Studio share them.
 */
import { money } from "@/data/format";
import { toUnit } from "@/data/math";
import type { Mode, SegmentMarket } from "@/data/types";

/** What one tap on a market's Yes or No buys (the stream room's quick buy), in the mode's unit. */
export const MARKET_TAP: Record<Mode, number> = { play: 100, real: 0.25 };

/**
 * A market's `volume` is the liquidity in its pool, SOL-equivalent (the indexer's LiquidityDeposited sum), not traded volume:
 * 1,000 PTS deposited is 10 there, so Play shows it x100 as points.
 */
export const liquidityLabel = (volumeSol: number, mode: Mode) => `${money(toUnit(volumeSol, mode), mode)} liquidity`;

type Lifecycle = Pick<SegmentMarket, "ended" | "endsAt" | "voided" | "outcome" | "closesIn">;

/** Trading is over: the data layer says so (resolved, voided, past its end on chain), its end time has passed, or its label says closed. */
export function marketEnded(m: Lifecycle, now = Date.now()): boolean {
  return !!m.ended || !!m.voided || !!m.outcome || (typeof m.endsAt === "number" && m.endsAt > 0 && m.endsAt <= now) || /^closed$/i.test(m.closesIn.trim());
}

/** "closes in 12m" while open; "Trading ended" or "Resolved · YES won" after (never "closes in closed"). */
export function closesLabel(m: Lifecycle, now = Date.now()): string {
  if (m.outcome) return `Resolved · ${m.outcome} won`;
  if (marketEnded(m, now)) return "Trading ended";
  return `closes in ${m.closesIn}`;
}

/** The line under the Yes / No buttons: what a tap does while open, why they are off once trading is over. */
export function tradeNote(m: Lifecycle, mode: Mode, now = Date.now()): string {
  if (m.outcome) return `Resolved · ${m.outcome} won`;
  if (marketEnded(m, now)) return "Trading ended · result pending";
  return `Each tap buys ${money(MARKET_TAP[mode], mode)} · tap again to sell`;
}
