/** Number and money labels shared by every view. Pure: no data layer behind it. */
import type { Mode } from "./types";

export const fmt = (n: number, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
export const compact = (n: number) => (Math.abs(n) >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : fmt(n));
/** amount in the mode's unit → label */
export const money = (v: number, mode: Mode, d?: number) => (!Number.isFinite(v) ? "—" : mode === "play" ? `${fmt(Math.round(v))} pts` : `${fmt(v, d ?? (Math.abs(v) < 10 ? 3 : 2))} SOL`);
