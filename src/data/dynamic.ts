/**
 * Streams and Show Coins that exist on the indexer but not in the static fixtures: a creator's own stream and coin appear for everyone.
 * The indexer's catalog names every account (creator-published slug / sym, else the address or the on-chain symbol), `/v1/streams`
 * and `/v1/coins` carry the rest (title, category, name, pitch, hue). This module turns the rows the fixtures lack into the same
 * Stream / Creator / Coin objects the app already lists, IN PLACE in the fixture arrays (every lookup by id keeps working), and
 * copies each stream's void-rate gate (`voidGateUntil`, unix s) onto its Stream. Pure: no imports from ./index.
 */
import { useSyncExternalStore } from "react";
import type { Category, Coin, Creator, ProofGrade, Stream } from "./types";
import { hueFor } from "./creatorProfile";
import { coins as fxCoins, tiers } from "./fixtures";

type PerMode = { play?: string; real?: string };
export interface DynCatalog { streams: ({ id: string } & PerMode)[]; coins: ({ sym: string } & PerMode)[] }
export interface DynStreamRow { id: string; title?: string; creatorId?: string; category?: string; kind?: string; coin?: string; markets?: number; segment?: string; grade?: string; tagline?: string; voidGateUntil?: number | null }
/** A row of `/v1/creators`: id is the Creator account, handle as the indexer shows it ("@name"). */
export interface DynCreatorRow { id: string; name?: string; handle?: string; authority?: string }
export interface DynCoinRow { mint: string; sym?: string; name?: string; creatorId?: string; hue?: string | number; pitch?: string; supply?: number; maxSupply?: number; holders?: number; change24h?: number }
export interface Fixtures { streams: Stream[]; creators: Creator[]; coins: Coin[] }

/** Hold amounts of the three holder levels a creator's own coin gets (Studio uses the same). */
export const HOLD_LEVELS = [1000, 10000, 100000];
const CATEGORIES: readonly Category[] = ["IRL", "Gaming", "Game Shows", "Live TV", "Sports", "Music"];
const GRADES: readonly ProofGrade[] = ["F", "C", "R", "M"];
const short = (a: string) => (a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const clip = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : "");
/** A hue the indexer serves as "0".."359" (or a css colour) as a css colour. */
export function hueColor(h: string | number | undefined, seed: string): string {
  if (typeof h === "string" && /^#[0-9a-f]{3,8}$/i.test(h)) return h;
  const n = typeof h === "number" ? h : /^\d{1,3}$/.test(h ?? "") ? Number(h) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 360 ? `hsl(${Math.round(n)} 85% 62%)` : hueFor(seed);
}

let version = 0;
const subs = new Set<() => void>();
export const catalogVersion = () => version;
export const bumpCatalog = () => { version++; subs.forEach((f) => f()); };
/** Re-renders a component whenever the listed streams / creators / coins changed (a creator went live, a coin appeared, a channel paused). */
export function useCatalogVersion(): number {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, catalogVersion, catalogVersion);
}

/** The sample coins the static fixtures ship with (the house channels' demo coins), taken before any merge adds to the array. */
const SAMPLE_SYMS = new Set(fxCoins.map((c) => c.sym));

const dynamicIds = new Set<string>();
const dynamicSyms = new Set<string>();
/** Studio installed its own row for this stream id / coin symbol: the merge leaves it alone from now on. */
export function forgetDynamic(streamId?: string, sym?: string) { if (streamId) dynamicIds.delete(streamId); if (sym) dynamicSyms.delete(sym); }

/**
 * Add (or refresh) the streams and coins the fixtures lack. Returns true when anything changed. Entries are keyed by the catalog id (a creator's
 * slug, "me-<handle>") and symbol; anything the fixtures already hold under that id is left alone (Studio's own entries, the sample set).
 */
/** `coinRows` undefined = /v1/coins did not answer: coins already listed are kept as they are. */
export function mergeIndexed(into: Fixtures, catalog: DynCatalog, rows: DynStreamRow[], coinRows?: DynCoinRow[], creatorRows?: DynCreatorRow[]): boolean {
  let changed = false;
  const rowOf = (e: PerMode) => rows.find((r) => r.id === e.play || r.id === e.real);
  const coinOf = (e: PerMode) => (coinRows ?? []).find((r) => r.mint === e.play || r.mint === e.real);
  const symOfMint = (mint: string | undefined) => (mint ? catalog.coins.find((c) => c.play === mint || c.real === mint)?.sym : undefined);

  for (const e of catalog.streams) {
    if (typeof e.id !== "string" || !e.id) continue;
    const have = into.streams.find((s) => s.id === e.id);
    if (have && !dynamicIds.has(e.id)) continue; // a fixture, or Studio's own entry
    const row = rowOf(e);
    if (!row || row.kind === "house") continue; // nothing to describe it with, or a house channel this build has no renderer for
    const handle = e.id.startsWith("me-") ? e.id.slice(3) : short(e.id);
    const creatorId = e.id; // one creator row per creator stream, keyed like Studio's own (me-<handle>)
    const coin = symOfMint(row.coin);
    const next: Stream = {
      id: e.id, title: clip(row.title, 60) || `${handle} live`, creatorId, category: (CATEGORIES as readonly string[]).includes(row.category ?? "") ? (row.category as Category) : "IRL",
      kind: "creator", renderer: "livekit", video: "", poster: `${import.meta.env?.BASE_URL ?? "/"}media/night-market.jpg`, viewers: have?.viewers ?? 0,
      ...(coin ? { coin } : {}), tagline: clip(row.tagline, 140), markets: Number(row.markets) || 0, segment: clip(row.segment, 40) || "Live", grade: (GRADES as readonly string[]).includes(row.grade ?? "") ? (row.grade as ProofGrade) : "F",
    };
    if (have) {
      const before = JSON.stringify([have.title, have.category, have.coin, have.tagline, have.grade]);
      Object.assign(have, { title: next.title, category: next.category, coin: next.coin, tagline: next.tagline, grade: next.grade, segment: next.segment });
      if (JSON.stringify([have.title, have.category, have.coin, have.tagline, have.grade]) !== before) changed = true;
    } else {
      into.streams.push(next); dynamicIds.add(e.id); changed = true;
    }
    if (!into.creators.some((c) => c.id === creatorId)) {
      const cin = coin ? (coinRows ?? []).find((r) => r.mint === catalog.coins.find((c) => c.sym === coin)?.play || r.mint === catalog.coins.find((c) => c.sym === coin)?.real) : undefined;
      into.creators.push({ id: creatorId, name: clip(cin?.name, 40) || handle, handle, hue: hueFor(handle), verified: false, ...(coin ? { coin } : {}), bond: 0, exposure: 0, exposureCap: 0 });
      changed = true;
    }
  }

  for (const e of catalog.coins) {
    if (typeof e.sym !== "string" || !e.sym) continue;
    const have = into.coins.find((c) => c.sym === e.sym);
    if (have && !dynamicSyms.has(e.sym)) continue;
    const row = coinOf(e);
    if (have && !row) continue; // no fresh data for it (the coin list failed): keep what is shown
    // The coin's creator: the stream that lists it, else (a creator who launched a coin before going live) the creator row of its
    // Creator account, keyed like that creator's stream will be ("me-<handle>"), so the coin page always has a creator to show.
    const cr = row?.creatorId ? creatorRows?.find((x) => x.id === row.creatorId) : undefined;
    const crHandle = cr && typeof cr.handle === "string" ? cr.handle.replace(/^@/, "") : "";
    const okHandle = /^[a-z0-9_]{3,20}$/.test(crHandle) ? crHandle : "";
    const stream = into.streams.find((s) => s.coin === e.sym) ?? (okHandle ? into.streams.find((s) => s.id === `me-${okHandle}`) : undefined);
    const creatorId = stream?.creatorId ?? (okHandle ? `me-${okHandle}` : row?.creatorId ?? "");
    if (creatorId && !into.creators.some((c) => c.id === creatorId)) {
      const handle = okHandle || short(creatorId);
      into.creators.push({ id: creatorId, name: clip(cr?.name, 40) || handle, handle, hue: hueFor(handle), verified: false, coin: e.sym, bond: 0, exposure: 0, exposureCap: 0 });
      changed = true;
    }
    const next: Coin = {
      sym: e.sym, name: clip(row?.name, 60) || e.sym, creatorId, hue: hueColor(row?.hue, e.sym), pitch: clip(row?.pitch, 140),
      // supply and maxSupply are read off the coin's DBC pool by the data layer (the indexer serves a meta default, 800, when unset)
      supply: 0, maxSupply: 0, holders: Number(row?.holders) || 0, change24h: Number(row?.change24h) || 0, known: { supply: false, holders: (Number(row?.holders) || 0) > 0, change24h: (Number(row?.change24h) || 0) !== 0 },
      // The same holder levels Studio gives a creator's own coin (the levels are app-side; nothing on chain names them).
      perks: tiers(e.sym, `Vote on what ${clip(row?.name, 60) || e.sym} does next`).slice(0, 3).map((t, i) => ({ ...t, hold: HOLD_LEVELS[i]! })), votes: [], topHolders: [],
    };
    if (have) {
      const before = JSON.stringify([have.name, have.hue, have.pitch, have.creatorId]);
      Object.assign(have, { name: next.name, hue: next.hue, pitch: next.pitch, creatorId: next.creatorId });
      if (JSON.stringify([have.name, have.hue, have.pitch, have.creatorId]) !== before) changed = true;
    } else { into.coins.push(next); dynamicSyms.add(e.sym); changed = true; }
  }

  // A stream the chain lists that still points at a sample coin the chain does not have (a house channel's demo coin): its coin strip
  // would show sample holders and a price no pool backs (the buy quote never fills), so the stream and its creator drop the coin.
  const listedSyms = new Set(catalog.coins.map((c) => c.sym));
  for (const e of catalog.streams) {
    const s = into.streams.find((x) => x.id === e.id);
    if (!s?.coin || listedSyms.has(s.coin) || !SAMPLE_SYMS.has(s.coin)) continue;
    const sym = s.coin; delete s.coin; changed = true;
    const cr = into.creators.find((c) => c.id === s.creatorId);
    if (cr?.coin === sym) delete cr.coin;
  }
  return changed;
}

/** Copy each stream's void-rate gate (unix s, null when open) onto its Stream; true when one changed. */
export function applyGates(streams: Stream[], catalog: DynCatalog, rows: DynStreamRow[]): boolean {
  let changed = false;
  for (const e of catalog.streams) {
    const s = streams.find((x) => x.id === e.id); if (!s) continue;
    const r = rows.find((x) => x.id === e.play) ?? rows.find((x) => x.id === e.real);
    const gate = typeof r?.voidGateUntil === "number" ? r.voidGateUntil : undefined;
    if (s.voidGateUntil !== gate) { s.voidGateUntil = gate; changed = true; }
  }
  return changed;
}

/**
 * Solana mode: take the sample Show Coins (the static fixtures' demo coins) out of the coin list, so every coin anything lists, searches or
 * opens is one the chain has. A coin the catalog does name under a sample's symbol comes back through mergeIndexed with the indexer's own
 * meta and figures, never the sample's holders, votes or supply. Returns true when anything was removed.
 */
export function dropSampleCoins(into: Pick<Fixtures, "coins">): boolean {
  const before = into.coins.length;
  for (let i = into.coins.length - 1; i >= 0; i--) { const c = into.coins[i]!; if (SAMPLE_SYMS.has(c.sym) && !dynamicSyms.has(c.sym)) into.coins.splice(i, 1); }
  return into.coins.length !== before;
}
