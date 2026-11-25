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
/** An open call on a creator's own stream, as read from chain (GET /v1/creators/:id/bridge-calls). */
export interface BridgeCallRow { subject: string; streamId: string; mode: number; questionHash: string; question?: string; template?: string; params?: Record<string, unknown>; watchAt: number; watchEndsAt: number }

export type Fetch = typeof fetch;

export class IndexerClient {
  private cache = new Map<string, { at: number; v: unknown }>();
  readonly base: string;
  private readonly adminToken: string;
  /** INDEXER_INTERNAL_TOKEN (P5-10): sent on every request to the indexer, and used for the admin write when set. */
  private readonly internalToken: string;
  private readonly f: Fetch;
  private readonly ttlMs: number;
  constructor(base: string, adminToken = "", f: Fetch = fetch, ttlMs = 15_000, internalToken = "") {
    this.base = base;
    this.adminToken = adminToken;
    this.internalToken = internalToken;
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
      const r = await this.f(`${this.base.replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(5000), ...(this.internalToken ? { headers: { authorization: `Bearer ${this.internalToken}` } } : {}) });
      if (!r.ok) return undefined;
      const v = (await r.json()) as T;
      this.cache.set(path, { at: Date.now(), v });
      if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
      return v;
    } catch {
      return undefined;
    }
  }

  /**
   * The creator whose on-chain feed key is `feedKey`. `register_creator` does not make feed keys unique, so a key on
   * more than one creator account is ambiguous and belongs to nobody (a copied key must not pick whichever row is
   * first). `ttl` 0 = a fresh read; the default is a few seconds so a flood of connects is one fetch, not one each.
   */
  async creatorByFeedKey(feedKey: string, ttl = 5000): Promise<CreatorRow | undefined> {
    const rows = (await this.get<CreatorRow[]>("/v1/creators", ttl))?.filter((c) => c.feedKey === feedKey) ?? [];
    return rows.length === 1 ? rows[0] : undefined;
  }

  /**
   * Every creator account carrying `feedKey` (normally one). A key on several accounts is not refused: the relay then
   * resolves each call through its own on-chain Stream -> Creator link, so a copied key cannot lock the owner out (RT-C-8).
   */
  async creatorsByFeedKey(feedKey: string, ttl = 5000): Promise<CreatorRow[]> {
    return ((await this.get<CreatorRow[]>("/v1/creators", ttl)) ?? []).filter((c) => c.feedKey === feedKey).slice(0, 8);
  }

  /** Open calls on the creator's own streams with their on-chain windows (template and params when published). */
  async bridgeCalls(creatorId: string): Promise<BridgeCallRow[]> {
    return (await this.get<BridgeCallRow[]>(`/v1/creators/${creatorId}/bridge-calls`, 2000)) ?? [];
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
    // An address is a stream only if the indexer knows it (one cached list, not a lookup per room): a made-up address
    // must not turn every join into a fresh indexer query (RT-D-5).
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(room)) return ((await this.get<StreamRow[]>("/v1/streams")) ?? []).some((s) => s.id === room) ? room : undefined;
    const row = (await this.catalogStreams()).find((s) => s.id === room);
    return row?.play ?? row?.real;
  }

  async badges(wallet: string, stream?: string): Promise<Badges | undefined> {
    return this.get<Badges>(`/v1/badges/${wallet}${stream ? `?stream=${stream}` : ""}`, 60_000);
  }

  async call(address: string, ttl = 3_600_000): Promise<CallRow | undefined> {
    return this.get<CallRow>(`/v1/calls/${address}`, ttl);
  }

  /** One stream with its creator (a stream's creator never changes, so a hit may be kept long). */
  async stream(id: string, ttl = 600_000): Promise<StreamRow | undefined> {
    return this.get<StreamRow>(`/v1/streams/${id}`, ttl);
  }

  /** Publishes question text keyed by its sha256 (the caller hashed it, so the label cannot be wrong). */
  async putQuestion(hashHex: string, text: string): Promise<boolean> {
    if (!this.base || !(this.internalToken || this.adminToken)) return false;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}/v1/admin/meta`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.internalToken || this.adminToken}` },
        body: JSON.stringify({ kind: "question", id: hashHex, data: { text } }),
        signal: AbortSignal.timeout(5000),
      });
      return r.ok;
    } catch {
      return false;
    }
  }

  /**
   * Records the creator's signed scoreboard for a Grade F call (POST /v1/feed-values, internal token only). True once the indexer
   * holds a value for the call (stored now or already there). The indexer reads the numbers from the signed message itself.
   */
  async putFeedValue(subject: string, message: string, signature: string): Promise<boolean> {
    if (!this.base || !this.internalToken) return false;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}/v1/feed-values`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.internalToken}` },
        body: JSON.stringify({ subject, message, signature }),
        signal: AbortSignal.timeout(5000),
      });
      // 400 = the indexer will never take this message (not a score-bearing event): done, not retried
      return r.ok || r.status === 400;
    } catch {
      return false;
    }
  }
}
