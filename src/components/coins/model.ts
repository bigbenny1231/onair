/** Show Coin view-model: holder level, next level, costs and live holder moments, all derived from the data layer. */
import { useEffect, useState } from "react";
import { api, coins, costForTokens, onChain, streams, useCatalogVersion, useWallet } from "@/data";
import type { Coin, Mode, PerkTier, Position } from "@/data/types";
import { useUI } from "@/state/ui";

export const TERM = "Show Coin";
export const oneLiner = (creator: string, sym: string, hasPerks = true) => (hasPerks ? `Back ${creator}. Hold $${sym} to unlock perks in their streams.` : `Back ${creator}. Hold $${sym} to back their show.`);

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
  // On chain: the wallet's token balance (a holder who bought in another session or wallet app, or before a reload, has no position on screen).
  // Demo: the positions the session bought.
  const held = onChain ? api.coins.held(c.sym, mode) : heldOf(w.positions, c.sym, mode);
  return { c, cr, held, mode, lvl: levelOf(c, held), stream: streams.find((s) => s.creatorId === c.creatorId) };
}

/* ---------- live holder moments (what holding does for you in THIS stream, right now) ---------- */
/** Seconds left until `endsAt` (unix ms), ticking each second; undefined when there is no end time. */
export function useSecondsLeft(endsAt: number | undefined) {
  const [now, set] = useState(Date.now());
  useEffect(() => { if (!endsAt) return; const i = setInterval(() => { if (!document.hidden) set(Date.now()); }, 1000); return () => clearInterval(i); }, [endsAt]);
  return endsAt ? Math.max(0, Math.round((endsAt - now) / 1000)) : undefined;
}
export const mmss = (s: number) => s >= 3600 ? `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/**
 * A holder moment: an open holder vote on the coin. `level` is the perk level the creator set for voting (-1 when they set none: any holder votes).
 * `endsAt` is the vote's real end (unix ms, Solana mode); otherwise `endsIn` says what the data layer knows.
 */
export interface HolderMoment { id: string; voteId: string; level: number; icon: PerkTier["icon"]; kicker: string; title: string; options: [string, string]; split: number; endsAt?: number; endsIn: string; perk?: string }
/** The perk level the creator set for holder votes, or -1 when they set none (any holder votes). */
export const voteLevel = (c: Pick<Coin, "perks">) => c.perks.findIndex((p) => p.icon === "vote");
export function momentsFor(c: Coin, _streamId?: string): HolderMoment[] {
  const level = voteLevel(c);
  // Only votes that are open (a vote the chain says ended is not a live moment); a coin with none shows none.
  return c.votes.filter((v) => v.chain?.open !== false).map((v) => ({
    id: `${c.sym}-vote-${v.id}`, voteId: v.id, level, icon: "vote" as const, kicker: "Holder vote", title: v.q, options: v.options, split: v.split,
    ...(v.endsAt ? { endsAt: v.endsAt } : {}), endsIn: v.endsIn, ...(level >= 0 ? { perk: c.perks[level]!.tier } : {}),
  }));
}
/** Whether a holder can act on a moment: holds the coin, at the level the creator set for it (if any). */
export const canAct = (m: Pick<HolderMoment, "level">, held: number, idx: number) => held > 0 && idx >= m.level;

/* ---------- figures that may have no real source yet (Solana mode marks them in Coin.known) ---------- */
export const knows = (c: Coin, k: keyof NonNullable<Coin["known"]>) => !c.known || c.known[k] !== false;
/** "+4.2%", or "—" when nothing reports the coin's 24h move. */
export const changeLabel = (c: Coin, suffix = "%") => (knows(c, "change24h") ? `${c.change24h >= 0 ? "+" : ""}${c.change24h}${suffix}` : "—");
export const changeTone = (c: Coin, soft = false) => (!knows(c, "change24h") ? (soft ? "bg-white/[.06] text-fg-3" : "text-fg-3") : c.change24h >= 0 ? (soft ? "bg-yes-soft text-yes" : "text-yes") : soft ? "bg-no-soft text-no" : "text-no");
export const holdersLabel = (c: Coin, f: (n: number) => string) => (knows(c, "holders") ? f(c.holders) : "—");
/** What the change measures: "24h", or "since launch" for a coin younger than a day (the indexer's changeBasis). */
export const changePeriod = (c: Pick<Coin, "changeBasis">) => (c.changeBasis === "since_launch" ? "since launch" : "24h");
/** The change where no period is printed beside it: "+4.2%", or "+12% since launch" when it is not a 24 h figure. */
export const changeShort = (c: Coin) => (knows(c, "change24h") && c.changeBasis === "since_launch" ? `${changeLabel(c)} since launch` : changeLabel(c));
/** The curve is full: only once the pool's own graduation point is known. */
export const graduated = (c: Coin) => knows(c, "supply") && c.maxSupply > 0 && c.supply >= c.maxSupply;
