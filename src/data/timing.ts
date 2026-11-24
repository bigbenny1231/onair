/**
 * Call timing (decision 4): open 12 s, lock, a 30-second watch window, about 4 s for the verdict.
 * House channels start the window 2 to 5 s after lock, when the drand round lands (decision 17).
 * `?call=N` shortens the watch window for recordings (works before or after the hash route).
 */
const qp = (() => {
  if (typeof location === "undefined") return new URLSearchParams();
  const p = new URLSearchParams(location.search); const h = location.hash.split("?")[1];
  if (h) new URLSearchParams(h).forEach((v, k) => p.set(k, v));
  return p;
})();
export const OPEN_MS = 12_000;
export const WATCH_MS = (Number(qp.get("call")) || 30) * 1000;
/** Creator streams: the window starts as soon as the lock lands. */
export const LOCK_MS = 800;
/** House channels: wait for the drand round fixed at lock. */
export const BEACON_MS = 3_000;
export const VERDICT_MS = 4_000;
/** How long the result stays up before the next call opens. */
export const SHOW_MS = 4_000;
/** Kept for countdown rings: they count down the open phase. */
export const CALL_MS = OPEN_MS;
