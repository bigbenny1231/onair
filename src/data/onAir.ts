/**
 * Solana mode: which of the app's streams are actually on chain. The indexer's catalog names the stream accounts by app id
 * (their slug label); only those streams are listed, with their real open-market count and no sample viewer count. Listed is
 * not live: whether a listed stream is on air right now is useOnAir's call (house feed, an open or recent call, your own session)
 * (the relay's presence fills that in). The sample creator streams stay out of a chain build, so nothing is shown as live
 * that has no calls behind it. When the catalog names none yet, the house streams are listed (they are the ones the devnet
 * box runs).
 */
import type { Stream } from "./types";
import { isHiddenId } from "./curation";
import type { DynCatalog, DynCoinRow, DynCreatorRow, DynStreamRow } from "./dynamic";

export interface OnAir { ids: Set<string>; markets: Map<string, number>; /** What the indexer said, for dynamic.ts (streams and coins that exist only there). */ catalog?: DynCatalog; rows?: DynStreamRow[]; coinRows?: DynCoinRow[]; creatorRows?: DynCreatorRow[] }

/** The streams to list in solana mode (the same objects, so live updates that mutate them still land). */
export function onAirStreams(all: Stream[], info: OnAir, resetViewers = true): Stream[] {
  const named = all.filter((s) => info.ids.has(s.id) && !isHiddenId(s.id) && !isHiddenId(s.creatorId));
  const keep = named.length ? named : all.filter((s) => s.kind === "house");
  for (const s of keep) { if (resetViewers) s.viewers = 0; s.markets = info.markets.get(s.id) ?? 0; }
  return keep;
}

type CatalogStream = { id: string; play?: string; real?: string };
type CatalogCoin = { sym: string; play?: string; real?: string };
type IndexedStream = DynStreamRow & { markets?: number };

/** Reads /v1/catalog, /v1/streams, /v1/coins and /v1/creators (4 s each; data/index.ts repeats it about every 10 s). A failure gives an empty catalog: house streams only. */
export async function loadOnAir(indexerUrl: string | undefined, fetchImpl: typeof fetch = fetch, timeoutMs = 4000): Promise<OnAir> {
  const empty: OnAir = { ids: new Set(), markets: new Map() };
  if (!indexerUrl) return empty;
  const base = indexerUrl.replace(/\/+$/, "");
  const get = async <T,>(path: string): Promise<T | undefined> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try { const r = await fetchImpl(`${base}${path}`, { signal: ctrl.signal }); return r.ok ? ((await r.json()) as T) : undefined; }
    catch { return undefined; }
    finally { clearTimeout(t); }
  };
  const [cat, rows, coinRows, creatorRows] = await Promise.all([get<{ streams?: CatalogStream[]; coins?: CatalogCoin[] }>("/v1/catalog"), get<IndexedStream[]>("/v1/streams"), get<DynCoinRow[]>("/v1/coins"), get<DynCreatorRow[]>("/v1/creators")]);
  const list = Array.isArray(cat?.streams) ? cat!.streams : [];
  const byAddr = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.id, Number(r.markets) || 0]));
  const markets = new Map<string, number>();
  for (const c of list) {
    if (typeof c?.id !== "string") continue;
    markets.set(c.id, (c.play ? byAddr.get(c.play) ?? 0 : 0) + (c.real ? byAddr.get(c.real) ?? 0 : 0));
  }
  return {
    ids: new Set(list.map((c) => c.id).filter((x): x is string => typeof x === "string")), markets,
    catalog: { streams: list.filter((c) => typeof c?.id === "string"), coins: (Array.isArray(cat?.coins) ? cat!.coins : []).filter((c) => typeof c?.sym === "string") },
    rows: Array.isArray(rows) ? rows : [], coinRows: Array.isArray(coinRows) ? coinRows : undefined,
    ...(Array.isArray(creatorRows) ? { creatorRows } : {}),
  };
}
