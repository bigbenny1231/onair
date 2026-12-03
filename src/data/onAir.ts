/**
 * Solana mode: which of the app's streams are actually on chain. The indexer's catalog names the stream accounts by app id
 * (their slug label); only those streams are listed as on air, with their real open-market count and no sample viewer count
 * (the relay's presence fills that in). The sample creator streams stay out of a chain build, so nothing is shown as live
 * that has no calls behind it. When the catalog names none yet, the house streams are listed (they are the ones the devnet
 * box runs).
 */
import type { Stream } from "./types";

export interface OnAir { ids: Set<string>; markets: Map<string, number> }

/** The streams to list in solana mode (the same objects, so live updates that mutate them still land). */
export function onAirStreams(all: Stream[], info: OnAir): Stream[] {
  const named = all.filter((s) => info.ids.has(s.id));
  const keep = named.length ? named : all.filter((s) => s.kind === "house");
  for (const s of keep) { s.viewers = 0; s.markets = info.markets.get(s.id) ?? 0; }
  return keep;
}

type CatalogStream = { id: string; play?: string; real?: string };
type IndexedStream = { id: string; markets?: number };

/** Reads /v1/catalog and /v1/streams once at load (4 s each). A failure gives an empty catalog: house streams only. */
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
  const [cat, rows] = await Promise.all([get<{ streams?: CatalogStream[] }>("/v1/catalog"), get<IndexedStream[]>("/v1/streams")]);
  const list = Array.isArray(cat?.streams) ? cat!.streams : [];
  const byAddr = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.id, Number(r.markets) || 0]));
  const markets = new Map<string, number>();
  for (const c of list) {
    if (typeof c?.id !== "string") continue;
    markets.set(c.id, (c.play ? byAddr.get(c.play) ?? 0 : 0) + (c.real ? byAddr.get(c.real) ?? 0 : 0));
  }
  return { ids: new Set(list.map((c) => c.id).filter((x): x is string => typeof x === "string")), markets };
}
