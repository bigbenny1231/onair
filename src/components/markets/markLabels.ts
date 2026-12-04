/**
 * The perp page's words about its mark, from what the chain says (no fixed figures): the TWAP window the mark averages over
 * (PerpMarket.twap_window_secs, through the indexer) and how often a mark lands (the gap between recent mark samples; the demo
 * ticks every second). A source that says nothing gives no label rather than a guess.
 */
import type { Perp } from "@/data/types";

const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`;
};

/** "15s avg" when the market states its averaging window; undefined when nothing does. */
export function markAvgLabel(p: Pick<Perp, "twapSecs">): string | undefined {
  return typeof p.twapSecs === "number" && p.twapSecs > 0 ? `${p.twapSecs}s avg` : undefined;
}

/**
 * The live line over the chart: "Live · 5s marks" at the cadence marks really land; "Last mark 4m ago" once the newest mark is
 * well past that cadence (six gaps, at least a minute), so a stalled feed does not read as live; "Waiting for marks" with none.
 */
export function markFeedLabel(p: Pick<Perp, "markEverySecs" | "lastMarkAt">, nowMs: number): { live: boolean; text: string } {
  const every = typeof p.markEverySecs === "number" && p.markEverySecs > 0 ? p.markEverySecs : undefined;
  const last = typeof p.lastMarkAt === "number" && p.lastMarkAt > 0 ? p.lastMarkAt : undefined;
  if (last !== undefined && nowMs - last > Math.max(60_000, (every ?? 0) * 6000)) return { live: false, text: `Last mark ${ago(nowMs - last)} ago` };
  if (every !== undefined) return { live: true, text: `Live · ${ago(every * 1000)} marks` };
  if (last !== undefined) return { live: true, text: "Live" };
  return { live: false, text: "Waiting for marks" };
}
