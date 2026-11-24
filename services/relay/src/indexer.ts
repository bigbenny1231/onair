/**
 * The few indexer reads the relay needs (docs/build/INDEXER_API.md), cached briefly: creators with their
 * on-chain feed keys (the expected key for a Bridge session), streams per creator, the catalog (app ids to
 * stream addresses), chat badges, and the admin meta write for house question text.
 */
export interface CreatorRow { id: string; authority: string; feedKey: string; name?: string }
export interface StreamRow { id: string; creatorId: string; mode: "play" | "real" }
export interface CatalogRow { id: string; play?: string; real?: string }
export interface Badges { wallet: string; holder: boolean; coins: { mint: string; sym: string }[]; resolver: boolean; creator: boolean }
export interface CallRow { id: string; streamId: string }

export type Fetch = typeof fetch;

export class IndexerClient {
  private cache = new Map<string, { at: number; v: unknown }>();
  readonly base: string;
  private readonly adminToken: string;
  private readonly f: Fetch;
  private readonly ttlMs: number;
  constructor(base: string, adminToken = "", f: Fetch = fetch, ttlMs = 15_000) {
    this.base = base;
    this.adminToken = adminToken;
    this.f = f;
    this.ttlMs = ttlMs;
  }

  get enabled(): boolean {
    return !!this.base;
  }

  private async get<T>(path: string, ttl = this.ttlMs): Promise<T | undefined> {
    if (!this.base) return undefined;
    const hit = this.cache.get(path);
    if (hit && Date.now() - hit.at < ttl) return hit.v as T;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return undefined;
      const v = (await r.json()) as T;
      this.cache.set(path, { at: Date.now(), v });
      if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
      return v;
    } catch {
      return undefined;
    }
  }

  /** The creator whose on-chain feed key is `feedKey` (fresh read: a session is never accepted on a stale key). */
  async creatorByFeedKey(feedKey: string): Promise<CreatorRow | undefined> {
    const rows = await this.get<CreatorRow[]>("/v1/creators", 0);
    return rows?.find((c) => c.feedKey === feedKey);
  }

  async streamsOf(creatorId: string): Promise<StreamRow[]> {
    return ((await this.get<StreamRow[]>("/v1/streams")) ?? []).filter((s) => s.creatorId === creatorId);
  }

  async catalogStreams(): Promise<CatalogRow[]> {
    return (await this.get<{ streams: CatalogRow[] }>("/v1/catalog"))?.streams ?? [];
  }

  /** Room names for a stream address: the address itself and its app id when the catalog names it. */
  async roomsFor(streamAddress: string): Promise<{ rooms: string[]; mode?: "play" | "real" }> {
    const row = (await this.catalogStreams()).find((s) => s.play === streamAddress || s.real === streamAddress);
    return { rooms: row ? [row.id, streamAddress] : [streamAddress], mode: row ? (row.play === streamAddress ? "play" : "real") : undefined };
  }

  /** The stream address behind a room (an app id resolves through the catalog, Play first). */
  async streamFor(room: string): Promise<string | undefined> {
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(room)) return room;
    const row = (await this.catalogStreams()).find((s) => s.id === room);
    return row?.play ?? row?.real;
  }

  async badges(wallet: string, stream?: string): Promise<Badges | undefined> {
    return this.get<Badges>(`/v1/badges/${wallet}${stream ? `?stream=${stream}` : ""}`, 60_000);
  }

  async call(address: string): Promise<CallRow | undefined> {
    return this.get<CallRow>(`/v1/calls/${address}`, 3_600_000);
  }

  /** Publishes question text keyed by its sha256 (the caller hashed it, so the label cannot be wrong). */
  async putQuestion(hashHex: string, text: string): Promise<boolean> {
    if (!this.base || !this.adminToken) return false;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}/v1/admin/meta`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.adminToken}` },
        body: JSON.stringify({ kind: "question", id: hashHex, data: { text } }),
        signal: AbortSignal.timeout(5000),
      });
      return r.ok;
    } catch {
      return false;
    }
  }
}
