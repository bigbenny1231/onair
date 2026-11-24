/**
 * Per-device trading settings. Slippage tolerance bounds every swap (minimum out) and perp open (limit mark):
 * default 1%, kept in this browser only.
 */
const KEY = "onair.slippageBps";
export const DEFAULT_SLIPPAGE_BPS = 100;
export const SLIPPAGE_CHOICES = [50, 100, 300] as const;
let cur = DEFAULT_SLIPPAGE_BPS;
try { const v = Number(globalThis.localStorage?.getItem(KEY)); if (Number.isFinite(v) && v >= 10 && v <= 1000) cur = Math.round(v); } catch { /* private mode */ }
const subs = new Set<() => void>();
export const slippageBps = () => cur;
export function setSlippageBps(bps: number) {
  cur = Math.min(1000, Math.max(10, Math.round(bps)));
  try { globalThis.localStorage?.setItem(KEY, String(cur)); } catch { /* private mode */ }
  subs.forEach((f) => f());
}
export const onSlippage = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
