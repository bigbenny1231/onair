/**
 * The data layer entry point. Components and routes only ever reach data through `api` and the hooks below;
 * nothing outside src/data imports from mock/. VITE_DATA=solana swaps `services` for src/data/solana
 * (same contracts, on @onair/sdk), loaded with a dynamic import so the mock build carries no chain code.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { DATA_SOURCE } from "./source";
import type { Services, StudioState } from "./services/contracts";
import { chatLines, chatNames } from "./fixtures";
import type { CoachCard, Creator, EarningsBreakdown, HouseTick, LiveCall, Mode, OwnCreator, Ride, Stream, VaultLogEntry } from "./types";
import { earningsBreakdown } from "./math";
import { compact, fmt, money } from "./format";
import type { ChatMsg } from "./services/contracts";
import { BEACON_MS, LOCK_MS, OPEN_MS, VERDICT_MS, WATCH_MS } from "./timing";
export { toUnit, fromUnit, maxLeverage, payoutMultiplier, previewPayout, callPayoutPreview, GRADUATION_M, FEE, FEE_SPLIT } from "./math";
export { CREATOR_CALL_FEE, PM_AMM_CREATOR_FEE, EXPOSURE_CAP, MIN_BOND_PLAY_PTS, GRADUATION_SOL, GRADUATION_PTS, GRADUATION_TOKENS_M, bondCap, earningsBreakdown } from "./math";
export { validateProfile, hueFor, streamCategory, profileToCreator, profileToStream } from "./creatorProfile";
export * from "./timing";
export * from "./fixtures";
import { creators as fxCreators, streams as fxStreams } from "./fixtures";
import { loadOnAir, onAirStreams } from "./onAir";
import { applyGates, bumpCatalog, dropSampleCoins, dropSampleStreamCoins, mergeIndexed } from "./dynamic";
import { coins as fxCoins } from "./fixtures";
export { catalogMemo, useCatalogVersion } from "./dynamic";
// What the lists show (Home, Live, search). Solana mode lists only the streams the indexer's catalog names (see onAir.ts) and their
// creators, plus the streams and Show Coins that exist only on the indexer (dynamic.ts, refreshed about every 10 s so a creator's stream and coin
// appear for everyone); `streams` and `creators` stay the full fixtures for lookups by id. Mock mode: the fixtures as they are.
const INDEXER = import.meta.env.VITE_INDEXER_URL as string | undefined;
const onAir = DATA_SOURCE === "solana" ? await loadOnAir(INDEXER) : undefined;
const fixtures = { streams: fxStreams, creators: fxCreators, coins: fxCoins };
// Solana mode: nothing sample is shown as if it were on chain. The sample creators' bonds and the sample coins' perks, votes, holders and fund
// are cleared before the indexer's numbers are merged in (a creator with no Creator account reads "No bond posted"; a coin shows only what its creator set).
if (DATA_SOURCE === "solana") {
  for (const c of fxCreators) Object.assign(c, { bond: 0, exposure: 0, exposureCap: 0 });
  for (const c of fxCoins) { Object.assign(c, { perks: [], votes: [], topHolders: [], holders: 0, change24h: 0 }); delete c.fund; }
}
// A chain build lists only the Show Coins the chain has: the sample coins go before the catalog is merged in, and so do the demo symbols on the
// fixture streams (a house channel's "BOTS" must not pick up a creator's real $BOTS: mergeHouse sets the coin its Stream account holds).
if (DATA_SOURCE === "solana") { dropSampleCoins(fixtures); dropSampleStreamCoins(fixtures, onAir?.catalog); }
if (onAir?.catalog?.streams.length) { mergeIndexed(fixtures, onAir.catalog, onAir.rows ?? [], onAir.coinRows, onAir.creatorRows); applyGates(fxStreams, onAir.catalog, onAir.rows ?? []); }
const listedNow = (o: NonNullable<typeof onAir>, reset: boolean) => onAirStreams(fxStreams, o, reset);
const creatorsOf = (list: Stream[]) => fxCreators.filter((c) => list.some((s) => s.creatorId === c.id));
// Stable arrays (components import them once): refreshed in place, and useCatalogVersion() re-renders whoever reads them.
export const listedStreams: Stream[] = onAir ? listedNow(onAir, true) : fxStreams;
export const listedCreators: Creator[] = onAir ? creatorsOf(listedStreams) : fxCreators;
if (onAir && INDEXER && typeof window !== "undefined") {
  let busy = false;
  let pinPending = false; // some catalog entry could not be pinned (a rate limit): ask again on the next tick
  const refresh = async () => {
    if (busy || (typeof document !== "undefined" && document.hidden)) return;
    busy = true;
    try {
      const o = await loadOnAir(INDEXER);
      if (!o.catalog?.streams.length || !o.rows?.length) return; // the indexer did not answer: keep what is listed
      let changed = mergeIndexed(fixtures, o.catalog, o.rows, o.coinRows, o.creatorRows);
      if (applyGates(fxStreams, o.catalog, o.rows)) changed = true;
      const next = listedNow(o, false);
      if (next.length !== listedStreams.length || next.some((s, i) => listedStreams[i] !== s)) { listedStreams.splice(0, listedStreams.length, ...next); changed = true; }
      const nc = creatorsOf(listedStreams);
      if (nc.length !== listedCreators.length || nc.some((c, i) => listedCreators[i] !== c)) { listedCreators.splice(0, listedCreators.length, ...nc); changed = true; }
      if (changed || pinPending) { pinPending = (await api.streams.refreshCatalog?.().catch(() => false)) === false; }
      if (changed) bumpCatalog();
    } finally { busy = false; }
  };
  setInterval(() => void refresh(), 10_000);
}
export { slippageBps, setSlippageBps, onSlippage, SLIPPAGE_CHOICES } from "./settings";
export { DATA_SOURCE, demoFallback, onChain, chainName, copy, realFunds, realModeLine, NO_DEMO, serverStatus } from "./source";
import { onServerStatus, serverStatus as readServerStatus } from "./source";
/** "retrying" while a devnet build can't reach the Onair server (it keeps asking with backoff instead of showing demo data). */
export function useServerStatus() { return useSyncExternalStore(onServerStatus, readServerStatus, readServerStatus); }
export type * from "./types";

// Only the layer that runs is loaded: the mock (and its engine timers) never ships in or runs from a chain build.
export const api: Services = DATA_SOURCE === "solana" ? (await import("./solana")).createSolanaApi() : (await import("./mock")).services;
/** Live perp mark (YES scale, 0 to 100). */
export const markOf = (sym: string) => api.perps.mark(sym);
/** The coin curve: SOL per token at s million sold. */
export const curvePrice = (s: number) => api.coins.curvePrice(s);

/** Minimal async-resource hook (swap for TanStack Query when wiring real APIs). */
export function useResource<T>(key: string, fn: () => Promise<T>) {
  const [state, set] = useState<{ data?: T; loading: boolean }>(() => ({ data: cache.get(key) as T | undefined, loading: !cache.has(key) }));
  useEffect(() => {
    let live = true;
    if (cache.has(key)) { set({ data: cache.get(key) as T, loading: false }); return; }
    set({ loading: true });
    fn().then((d) => { cache.set(key, d); if (live) set({ data: d, loading: false }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}
const cache = new Map<string, unknown>();

/**
 * A list from `api` for the list pages. Mock: the fixtures as they are (no request). VITE_DATA=solana: what is on
 * chain (the services keep only cataloged items, with live numbers), loaded and refreshed every `refreshMs`.
 */
export function useApiList<T>(key: string, load: () => Promise<T[]>, fixtures: T[], refreshMs = 8000): { items: T[]; loading: boolean; /** The last load failed (rate limit, network): the page shows "Couldn't load, retrying" instead of an empty list. */ error: boolean; reload: () => void } {
  const onChainList = DATA_SOURCE === "solana";
  const [state, set] = useState<{ items: T[]; loading: boolean; error: boolean }>(() => (onChainList ? { items: (lists.get(key) as T[] | undefined) ?? [], loading: !lists.has(key), error: false } : { items: fixtures, loading: false, error: false }));
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!onChainList) return;
    let live = true;
    const run = () => { if (typeof document !== "undefined" && document.hidden) return Promise.resolve(); return load().then((items) => { lists.set(key, items); if (live) set({ items, loading: false, error: false }); }).catch(() => { if (live) set((x) => ({ ...x, loading: false, error: true })); }); };
    void run();
    const t = setInterval(run, refreshMs);
    return () => { live = false; clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, onChainList, refreshMs]);
  return { ...state, reload: () => setTick((n) => n + 1) };
}
const lists = new Map<string, unknown>();

/** `enabled` false: no subscription and no polling (a stream scrolled far off screen keeps its last call). */
export function useLiveCall(streamId: string, enabled = true) {
  const [c, set] = useState<LiveCall>();
  // Drop the previous stream's call: a stream with no call on chain must not show the last one.
  useEffect(() => { set(undefined); }, [streamId]);
  useEffect(() => (enabled ? api.streams.subscribeCall(streamId, set) : undefined), [streamId, enabled]);
  return c;
}

export function useChat(streamId: string, max = 60) {
  const [msgs, set] = useState<ChatMsg[]>([]);
  // Mock mode opens on sample lines; on chain the room starts empty and fills with real messages.
  useEffect(() => { set(DATA_SOURCE === "mock" ? seedChat() : []); return api.streams.subscribeChat(streamId, (m) => set((xs) => [...xs.slice(-max + 1), m])); }, [streamId, max]);
  return msgs;
}

function seedChat(): ChatMsg[] {
  return Array.from({ length: 14 }, (_, i) => {
    const who = chatNames[(i * 7) % chatNames.length];
    return i % 4 === 2 ? { id: `seed${i}`, who, text: "", kind: "call" as const, side: (i % 3 ? "YES" : "NO") as "YES" | "NO", amount: [100, 250, 500][i % 3] } : { id: `seed${i}`, who, text: chatLines[(i * 5) % chatLines.length], kind: "msg" as const };
  });
}

/** The studio state, re-rendered on every studio change (profile, live, bond, fees). */
export function useStudio(): StudioState {
  return useSyncExternalStore(api.studio.subscribe, api.studio.state);
}

/** The connected creator (profile, stream and Show Coin). Undefined until a profile exists. Re-reads on every studio change. */
export function useOwn(): OwnCreator | undefined {
  const [own, set] = useState<OwnCreator | undefined>(() => api.studio.own());
  useEffect(() => {
    set(api.studio.own());
    return api.studio.subscribe(() => set(api.studio.own()));
  }, []);
  return own;
}

/** The creator's last-30-day earnings by source. */
export function useEarnings(): EarningsBreakdown {
  return earningsBreakdown(useStudio().fees30d);
}

export function useWallet() {
  return useSyncExternalStore(api.wallet.subscribe, api.wallet.get);
}

export function useMark(sym: string, initial: number) {
  const [v, set] = useState(initial);
  useEffect(() => api.perps.subscribeMark(sym, (p) => set(p.value)), [sym]);
  return v;
}

export function useRide(streamId: string | undefined) {
  const [r, set] = useState<Ride | undefined>(() => (streamId ? api.rides.current(streamId) : undefined));
  useEffect(() => { if (!streamId) { set(undefined); return; } return api.rides.subscribe(streamId, set); }, [streamId]);
  return r;
}

export function useHouseTicks(streamId: string | undefined) {
  const [t, set] = useState<HouseTick>();
  useEffect(() => (streamId ? api.house.subscribeTicks(streamId, set) : undefined), [streamId]);
  return t;
}

/** Whether a house channel's live feed is flowing (always true in the mock layer, which simulates it). Calls on an offline channel are closed. */
export function useHouseOnline(streamId: string | undefined) {
  const read = () => !streamId || !api.house.online || api.house.online(streamId);
  const [on, set] = useState(read);
  useEffect(() => { set(read()); if (!streamId || !api.house.online) return; const i = setInterval(() => set(read()), 1000); return () => clearInterval(i); }, [streamId]); // eslint-disable-line react-hooks/exhaustive-deps
  return on;
}

/** How long after its newest call a creator stream still reads as on air (the indexer's own "went live" gap, LIVE_GAP_MS). */
export const RECENT_CALL_MS = 10 * 60_000;
const callSeen = new Map<string, { open: boolean; at: number; read: number }>();
const callReads = new Map<string, Promise<void>>();
/** Read a stream's newest call from the indexer (shared by every tile that shows the stream, at most every 10 s). */
function readRecentCall(id: string): Promise<void> {
  const seen = callSeen.get(id);
  if (!api.streams.recentCall || (seen && Date.now() - seen.read < 10_000)) return Promise.resolve();
  let p = callReads.get(id);
  if (!p) {
    p = api.streams.recentCall(id).then((c) => { callSeen.set(id, c ? { ...c, read: Date.now() } : { open: false, at: 0, read: Date.now() }); }, () => undefined).finally(() => callReads.delete(id));
    callReads.set(id, p);
  }
  return p;
}
/** How long a creator's HLS playlist that answered keeps the stream on air (the playlist is read again every 15 s while it is on screen). */
export const VIDEO_SEEN_MS = 30_000;
const videoSeen = new Map<string, { live: boolean; read: number }>();
const videoReads = new Map<string, Promise<void>>();
/**
 * Read a creator stream's HLS playlist (MediaMTX lists it only while video is coming in): a creator who streams with no call open is on air too.
 * Shared by every tile that shows the stream, at most every 10 s.
 */
function readVideo(id: string, url: string | undefined): Promise<void> {
  if (!url || !/\.m3u8(?:[?#]|$)/i.test(url) || typeof fetch !== "function") return Promise.resolve();
  const seen = videoSeen.get(id);
  if (seen && Date.now() - seen.read < 10_000) return Promise.resolve();
  let p = videoReads.get(id);
  if (!p) {
    // a playlist that hangs (MediaMTX still cutting its first segment) counts as not yet live after 5 s
    const ctl = typeof AbortController === "function" ? new AbortController() : undefined;
    const timer = ctl ? setTimeout(() => ctl.abort(), 5_000) : undefined;
    p = fetch(url, { cache: "no-store", ...(ctl ? { signal: ctl.signal } : {}) })
      .then(async (r) => { const live = r.ok && (await r.text()).trimStart().startsWith("#EXTM3U"); videoSeen.set(id, { live, read: Date.now() }); },
        () => { videoSeen.set(id, { live: false, read: Date.now() }); })
      .finally(() => { if (timer) clearTimeout(timer); videoReads.delete(id); });
    videoReads.set(id, p);
  }
  return p;
}
/** Read what tells whether a stream is on air: its newest call, and for a creator stream its live video. */
export function readLive(s: Pick<Stream, "id" | "kind"> & { video?: string }): Promise<void> {
  return Promise.all([readRecentCall(s.id), s.kind === "creator" ? readVideo(s.id, s.video) : undefined]).then(() => undefined);
}
/** Whether a stream is on air right now, from what actually runs (pure: used by useOnAir and tests). */
export function onAirNow(s: Pick<Stream, "id" | "kind"> & { video?: string }, at = Date.now()): boolean {
  if (DATA_SOURCE !== "solana") return true; // the mock engine runs every stream
  if (s.kind === "house" && api.house.online?.(s.id)) return true; // the house feed is flowing
  const st = api.studio.state();
  if (st.live && (st.streamId === s.id || api.studio.own()?.stream.id === s.id)) return true; // your own stream: the proof worker sees frames
  const v = s.kind === "creator" ? videoSeen.get(s.id) : undefined;
  if (v?.live && at - v.read < VIDEO_SEEN_MS) return true; // a creator's video is coming in (MediaMTX lists its playlist)
  const c = callSeen.get(s.id);
  return !!c && (c.open || (c.at > 0 && at - c.at < RECENT_CALL_MS)); // an open call, or one in the last 10 minutes
}
/**
 * Live status of a stream: in solana mode a house channel is on air while its house feed flows, a creator stream while the indexer shows an
 * open or recent call (or, for your own stream, while the proof worker has your session). Everything else is off air. Mock: always on air.
 */
export function useOnAir(s: (Pick<Stream, "id" | "kind"> & { video?: string }) | undefined): boolean {
  const id = s?.id, kind = s?.kind, video = s?.video;
  const read = () => (id && kind ? onAirNow({ id, kind, video }) : false);
  const [on, set] = useState(read);
  useEffect(() => {
    set(read());
    if (!id || DATA_SOURCE !== "solana") return;
    let live = true;
    const poll = () => { if (typeof document !== "undefined" && document.hidden) return; void readLive({ id, kind: kind!, video }).then(() => live && set(read())); };
    poll();
    const tick = setInterval(() => set(read()), 1000);
    const fetchT = setInterval(poll, 15_000);
    // back from a hidden tab: read again at once rather than up to 15 s later (the last reading may have gone stale meanwhile)
    const onShow = () => poll();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onShow);
    return () => { live = false; clearInterval(tick); clearInterval(fetchT); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onShow); };
  }, [id, kind, video]); // eslint-disable-line react-hooks/exhaustive-deps
  return on;
}

/** How many of `list` are on air now (the same test as useOnAir), for "N on air" counts. Mock: all of them. */
export function useOnAirCount(list: Stream[]): number {
  const count = () => (DATA_SOURCE === "solana" ? list.filter((s) => onAirNow(s)).length : list.length);
  const [n, set] = useState(count);
  useEffect(() => {
    set(count());
    if (DATA_SOURCE !== "solana") return;
    const fetchAll = () => { if (!(typeof document !== "undefined" && document.hidden)) for (const s of list) void readLive(s); };
    fetchAll();
    const tick = setInterval(() => set(count()), 2000);
    const fetchT = setInterval(fetchAll, 15_000);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", fetchAll);
    return () => { clearInterval(tick); clearInterval(fetchT); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", fetchAll); };
  }, [list, list.length]); // eslint-disable-line react-hooks/exhaustive-deps
  return n;
}

/** While a house stream is on screen: ping the runner that someone watches, and return why it has no call yet (if it says). */
export function useHouseWatch(streamId: string | undefined, active = true): string | undefined {
  const [note, set] = useState<string | undefined>();
  useEffect(() => {
    if (!streamId || !active || !api.house.watch) return;
    const stop = api.house.watch(streamId);
    const t = setInterval(() => set(api.house.note?.(streamId)), 1000);
    return () => { stop(); clearInterval(t); set(undefined); };
  }, [streamId, active]);
  return note;
}

export function useCoaches(streamId: string | undefined) {
  const [c, set] = useState<CoachCard[]>(() => (streamId ? api.house.coaches(streamId) : []));
  useEffect(() => { if (!streamId) return; set(api.house.coaches(streamId)); return api.house.subscribeCoaches(streamId, set); }, [streamId]);
  return c;
}

export function useVaultLog(vault?: string, max = 20) {
  const pick = () => api.vaults.log().filter((e) => !vault || e.vault === vault).slice(0, max);
  const [log, set] = useState<VaultLogEntry[]>(pick);
  useEffect(() => api.vaults.subscribeLog(() => set(pick())), [vault, max]); // eslint-disable-line react-hooks/exhaustive-deps
  return log;
}

/** formatting (pure, in ./format so view helpers can be tested without the data layer) */
export { fmt, compact, money };
export const pct = (v: number, d = 0) => `${v.toFixed(d)}%`;
/** Parimutuel multiplier for a side at today's pools. The 2% fee comes from the losing pool, so it never drops below 1. */
export const multiplier = (c: LiveCall, side: "YES" | "NO") => api.calls.multiplier(c, side);
/** YES share of the pool in percent; an empty pool (a call nobody has made yet) reads as an even split. */
export const yesShare = (c: Pick<LiveCall, "yesPool" | "noPool">) => (c.yesPool + c.noPool > 0 ? (c.yesPool / (c.yesPool + c.noPool)) * 100 : 50);
/** When the call's current phase ends, and how long the phase runs, for rings and bars. */
export function phaseClock(c: LiveCall): { endsAt: number; total: number } {
  switch (c.status) {
    case "open": return { endsAt: c.lockAt, total: OPEN_MS };
    case "closed": return { endsAt: c.watchAt, total: LOCK_MS + BEACON_MS };
    case "watch": return { endsAt: c.watchEndsAt, total: WATCH_MS };
    case "resolving": return { endsAt: c.watchEndsAt + VERDICT_MS, total: VERDICT_MS };
    default: return { endsAt: c.watchEndsAt + VERDICT_MS, total: VERDICT_MS };
  }
}
/** Show Coin price per 1K tokens in the active mode's unit (1K tokens = the first holder level, so it's the price people actually think in). */
export const coinPx = (sym: string, mode: Mode) => api.coins.price(sym) * 1e3 * (mode === "play" ? 100 : 1);
/** Format a per-token SOL price as a per-1K label in the active mode. */
export const pxPer1K = (solPerToken: number, mode: Mode) => { const v = solPerToken * 1e3 * (mode === "play" ? 100 : 1); if (!(v > 0)) return "—"; return mode === "play" ? `${smallPx(v, 1) ?? fmt(v, v < 100 ? 1 : 0)} pts` : `${smallPx(v) ?? v.toFixed(3)} SOL`; };
/** A fresh curve's price can sit far below the usual decimals: two significant digits rather than a rounded 0.000. */
const smallPx = (v: number, below = 0.01) => (v > 0 && v < below ? v.toPrecision(2) : undefined);
export const coinPxLabel = (sym: string, mode: Mode) => (api.coins.graduated?.(sym) ? "Graduated" : pxPer1K(api.coins.price(sym), mode));
/** A price of 0 is one not read yet (Solana mode, before the pool): "—", never a price of zero. */
export const coinPxFmt = (mode: Mode) => (v: number) => (!(v > 0) ? "—" : smallPx(v, mode === "play" ? 1 : 0.01) ?? (mode === "play" ? fmt(v, v < 100 ? 1 : 0) : v.toFixed(3)));
/** SOL needed (from the current curve) to end up holding `tokens` more. Binary search on the quote. */
export const costForTokens = (sym: string, tokens: number) => {
  if (tokens <= 0) return 0;
  // No price yet (Solana mode, before the coin's pool is read): no cost rather than the search's upper bound.
  if (!(api.coins.quote(sym, 0.001).tokens > 0)) return NaN;
  let lo = 0, hi = 1;
  while (api.coins.quote(sym, hi).tokens < tokens && hi < 1e6) hi *= 2;
  // Even the search's cap does not buy that many (past the end of the curve, or a pool that stops swapping): no cost ("—"), never ~1e6 SOL.
  if (api.coins.quote(sym, hi).tokens < tokens) return NaN;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (api.coins.quote(sym, mid).tokens < tokens) lo = mid; else hi = mid; }
  return hi;
};
