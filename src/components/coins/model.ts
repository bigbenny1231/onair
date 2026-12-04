/** Show Coin view-model: holder level, next level, costs and live holder moments, all derived from the data layer. */
import { useEffect, useState } from "react";
import { api, coins, costForTokens, onChain, questions, streams, useCatalogVersion, useWallet } from "@/data";
import type { Coin, Mode, PerkTier, Position } from "@/data/types";
import { useUI } from "@/state/ui";

export const TERM = "Show Coin";
export const oneLiner = (creator: string, sym: string) => `Back ${creator}. Hold $${sym} to unlock perks in their streams.`;

export const heldOf = (positions: Position[], sym: string, mode: Mode) =>
  positions.filter((p) => p.kind === "coin" && p.sym === sym && p.mode === mode && p.status !== "closed").reduce((a, p) => a + p.size, 0);

export interface Level { idx: number; cur?: PerkTier; next?: PerkTier; prog: number; toNext: number }
export function levelOf(c: Coin, held: number): Level {
  let idx = -1; c.perks.forEach((p, i) => { if (held >= p.hold) idx = i; });
  const cur = idx >= 0 ? c.perks[idx] : undefined; const next = c.perks[idx + 1];
  const lo = cur?.hold ?? 0;
  const prog = next ? Math.max(0, Math.min(100, ((held - lo) / (next.hold - lo)) * 100)) : 100;
  return { idx, cur, next, prog, toNext: next ? Math.max(0, next.hold - held) : 0 };
}

/** Amount in the active mode's unit needed to reach `hold` tokens from `held`. */
export const costIn = (sym: string, need: number, mode: Mode) => { if (need <= 0) return 0; const sol = costForTokens(sym, need * 1.002); return mode === "play" ? Math.ceil(sol * 100) : Math.ceil(sol * 1000) / 1000; };

export function useShowCoin(sym?: string) {
  const w = useWallet();
  useCatalogVersion(); // re-render when the coin's pool or creator arrives
  const mode = useUI((s) => s.mode);
  const c = coins.find((x) => x.sym === sym);
  if (!c) return null;
  // A coin whose creator row has not arrived yet (a new creator's coin, before the next catalog read) still renders, under a short name.
  const cr = api.streams.creator(c.creatorId) ?? { id: c.creatorId, name: c.name, handle: c.sym.toLowerCase(), hue: c.hue, verified: false, coin: c.sym, bond: 0, exposure: 0, exposureCap: 0 };
  const held = heldOf(w.positions, c.sym, mode);
  return { c, cr, held, mode, lvl: levelOf(c, held), stream: streams.find((s) => s.creatorId === c.creatorId) };
}

/* ---------- live holder moments (what holding does for you in THIS stream, right now) ---------- */
const T0 = Date.now();
const seedOf = (s: string) => { let h = 7; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 997; return h; };
/** Seconds left on a looping holder window, so the countdown always reads as "live". */
export function useLoopCountdown(key: string, period = 180) {
  const [now, set] = useState(Date.now());
  useEffect(() => { const i = setInterval(() => { if (!document.hidden) set(Date.now()); }, 1000); return () => clearInterval(i); }, []);
  const off = seedOf(key) % 60;
  return Math.max(1, Math.round(period - (((now - T0) / 1000 + off) % period)));
}
export const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export interface HolderMoment { id: string; level: number; icon: PerkTier["icon"]; kicker: string; title: string; options?: [string, string]; split?: number; period: number; perk: string }
export function momentsFor(c: Coin, streamId?: string): HolderMoment[] {
  // These are illustrations on looping timers (a sample question, a countdown nothing on chain runs): a chain build shows none.
  if (onChain) return [];
  const v = c.votes[0];
  const q = (streamId && questions[streamId]?.[2]) || questions[streams.find((s) => s.creatorId === c.creatorId)?.id ?? ""]?.[2] || "Next big moment lands this minute?";
  // A new Show Coin has no vote yet (votes: []): the vote moment is left out rather than read from nothing.
  const vote: HolderMoment[] = v ? [{ id: `${c.sym}-vote`, level: 1, icon: "vote", kicker: "Holder vote", title: v.q, options: v.options, split: v.split, period: 180, perk: c.perks[1].tier }] : [];
  return [
    ...vote,
    { id: `${c.sym}-call`, level: 2, icon: "spark", kicker: "Holder-only call · +10% payout", title: q, period: 95, perk: c.perks[2].tier },
  ];
}

/* ---------- figures that may have no real source yet (Solana mode marks them in Coin.known) ---------- */
export const knows = (c: Coin, k: keyof NonNullable<Coin["known"]>) => !c.known || c.known[k] !== false;
/** "+4.2%", or "—" when nothing reports the coin's 24h move. */
export const changeLabel = (c: Coin, suffix = "%") => (knows(c, "change24h") ? `${c.change24h >= 0 ? "+" : ""}${c.change24h}${suffix}` : "—");
export const changeTone = (c: Coin, soft = false) => (!knows(c, "change24h") ? (soft ? "bg-white/[.06] text-fg-3" : "text-fg-3") : c.change24h >= 0 ? (soft ? "bg-yes-soft text-yes" : "text-yes") : soft ? "bg-no-soft text-no" : "text-no");
export const holdersLabel = (c: Coin, f: (n: number) => string) => (knows(c, "holders") ? f(c.holders) : "—");
/** The curve is full: only once the pool's own graduation point is known. */
export const graduated = (c: Coin) => knows(c, "supply") && c.maxSupply > 0 && c.supply >= c.maxSupply;
