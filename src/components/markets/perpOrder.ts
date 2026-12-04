/**
 * The perp order panel's sizes and trading window, from what the market says (pure, no data layer).
 * A live perp's open-interest room can be a few points per side, so fixed 100 / 250 / 500 / 1000 presets would open disabled.
 */
import type { Mode, Perp } from "@/data/types";

/** The presets and default when the room is large or unknown (the panel's long-standing ones). */
export const BASE_PRESETS: Record<Mode, number[]> = { play: [100, 250, 500, 1000], real: [0.25, 0.5, 1, 2] };
export const BASE_COLLATERAL: Record<Mode, number> = { play: 250, real: 0.5 };
export const DEFAULT_LEVERAGE = 2;
/** The smallest size worth offering: a whole point in Play, a thousandth of a SOL in Real. */
const FLOOR: Record<Mode, number> = { play: 1, real: 0.001 };

/** 1-2-5 steps from the mode's floor up to `max` (inclusive), ascending. */
function niceSteps(max: number, mode: Mode): number[] {
  const out: number[] = [];
  for (let mag = FLOOR[mode]; mag <= max * 1.0001 && out.length < 64; mag *= 10) {
    for (const k of [1, 2, 5]) { const v = +(k * mag).toPrecision(6); if (v <= max * 1.0001) out.push(v); }
  }
  return out;
}

/**
 * Collateral presets. `room` is the notional either side can still open (mode units; the larger of the two sides): when even the
 * largest base preset fits at the default leverage the base presets stay; otherwise the four largest 1-2-5 amounts that fit the room
 * (about 12 pts of room gives 1, 2, 5, 10).
 */
export function collateralPresets(room: number | undefined, mode: Mode): number[] {
  const base = BASE_PRESETS[mode];
  if (room === undefined || !Number.isFinite(room) || room >= base[base.length - 1]! * DEFAULT_LEVERAGE) return base;
  const steps = niceSteps(room, mode);
  return steps.length ? steps.slice(-4) : [FLOOR[mode]];
}

/** The default collateral: the largest preset (never above the usual default) whose position fits the side's room at `lev`; else the smallest preset. */
export function defaultCollateral(presets: number[], room: number | undefined, lev: number, mode: Mode): number {
  const cap = BASE_COLLATERAL[mode];
  const fits = presets.filter((x) => x <= cap && (room === undefined || x * Math.max(1, lev) <= room));
  return fits.length ? fits[fits.length - 1]! : Math.min(...presets);
}

/** When opens stop (unix ms): the close-only start when known, else the cut. Undefined when no source says. */
export const tradingStopsAt = (p: Pick<Perp, "closeOnlyAt" | "cutAt">): number | undefined =>
  (typeof p.closeOnlyAt === "number" && p.closeOnlyAt > 0 ? p.closeOnlyAt : typeof p.cutAt === "number" && p.cutAt > 0 ? p.cutAt : undefined);

/** No new positions: the perp settled, or its close-only window (or cut) has started. */
export function perpStopped(p: Pick<Perp, "closeOnlyAt" | "cutAt" | "settled">, now = Date.now()): boolean {
  const at = tradingStopsAt(p);
  return !!p.settled || (at !== undefined && at <= now);
}

/** "Dec 4, 2026, 6:30 PM" in the viewer's own time zone. */
export const localDateTime = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
