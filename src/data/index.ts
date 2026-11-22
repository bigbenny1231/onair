/**
 * The data layer entry point. Swap `services` for a Solana/API-backed implementation here —
 * nothing in components/ or routes/ imports from mock/ directly except unit helpers below.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { services } from "./mock";
import { chatLines, chatNames } from "./fixtures";
import type { LiveCall, Mode } from "./types";
import type { ChatMsg } from "./services/contracts";
export { markOf, curvePrice, toUnit, fromUnit } from "./mock";
export * from "./fixtures";
export type * from "./types";

export const api = services;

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

export function useLiveCall(streamId: string) {
  const [c, set] = useState<LiveCall>();
  useEffect(() => api.streams.subscribeCall(streamId, set), [streamId]);
  return c;
}

export function useChat(streamId: string, max = 60) {
  const [msgs, set] = useState<ChatMsg[]>([]);
  useEffect(() => { set(seedChat()); return api.streams.subscribeChat(streamId, (m) => set((xs) => [...xs.slice(-max + 1), m])); }, [streamId, max]);
  return msgs;
}

function seedChat(): ChatMsg[] {
  return Array.from({ length: 14 }, (_, i) => {
    const who = chatNames[(i * 7) % chatNames.length];
    return i % 4 === 2 ? { id: `seed${i}`, who, text: "", kind: "call" as const, side: (i % 3 ? "YES" : "NO") as "YES" | "NO", amount: [100, 250, 500][i % 3] } : { id: `seed${i}`, who, text: chatLines[(i * 5) % chatLines.length], kind: "msg" as const };
  });
}

export function useWallet() {
  return useSyncExternalStore(api.wallet.subscribe, api.wallet.get);
}

export function useMark(sym: string, initial: number) {
  const [v, set] = useState(initial);
  useEffect(() => api.perps.subscribeMark(sym, (p) => set(p.value)), [sym]);
  return v;
}

/** formatting */
export const fmt = (n: number, d = 0) => n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
export const compact = (n: number) => (Math.abs(n) >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : Math.abs(n) >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : fmt(n));
/** amount in the mode's unit → label */
export const money = (v: number, mode: Mode, d?: number) => (mode === "play" ? `${fmt(Math.round(v))} pts` : `${fmt(v, d ?? (Math.abs(v) < 10 ? 3 : 2))} SOL`);
export const pct = (v: number, d = 0) => `${v.toFixed(d)}%`;
export { CALL_MS } from "./mock/engine";
/** parimutuel multiplier for a side given pools (2% fee) */
export const multiplier = (c: LiveCall, side: "YES" | "NO") => Math.max(1.05, ((c.yesPool + c.noPool) * 0.98) / (side === "YES" ? c.yesPool : c.noPool));
/** Show Coin price per 1M tokens in the active mode's unit. */
export const coinPx = (sym: string, mode: Mode) => services.coins.price(sym) * 1e6 * (mode === "play" ? 100 : 1);
export const coinPxLabel = (sym: string, mode: Mode) => (mode === "play" ? `${fmt(Math.round(coinPx(sym, mode)))} pts` : `${coinPx(sym, mode).toFixed(3)} SOL`);
