/**
 * Indexer REST client for the routes services/indexer serves (docs/build/INDEXER_API.md) and the catalog that
 * maps app ids to on-chain accounts. The indexer already answers in the app's contract shapes: amounts are
 * SOL-equivalent numbers (Play points / 100), times unix ms, outcomes "YES" / "NO", ids are addresses.
 * Every method gives undefined when no indexer is configured or the call fails, so callers fall back to RPC
 * reads (getProgramAccounts / single accounts) through the ChainPort.
 */
import type { Coin, Dispute, LiveCall, Mode, Perp, Position, Proof, Resolver, Ride, SegmentMarket, Vault, VaultLogEntry } from "../types";

export type PerMode = Partial<Record<Mode, string>>;
export interface Catalog {
  cluster?: string;
  /** `meta` is what a creator published for their own stream or coin (slug, title, sym, name, pitch, hue); absent for the house streams. */
  streams: ({ id: string; meta?: StreamMeta } & PerMode)[];
  markets: ({ id: string } & PerMode)[];
  perps: ({ sym: string } & PerMode)[];
  coins: ({ sym: string; meta?: CoinMeta; mint?: string } & PerMode)[];
  vaults: { id: string; kind: number }[];
}
/** Creator-published meta (indexer POST /v1/creator-meta, contract 2). */
export interface StreamMeta { slug?: string; title?: string; category?: string }
export interface CoinMeta { sym?: string; name?: string; pitch?: string; hue?: number }
export const emptyCatalog = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });

/** `GET /v1/streams/:id/calls`, `/v1/calls/:id`: a LiveCall whose id and streamId are addresses. */
export type IxCall = LiveCall;
/** `GET /v1/streams/:id/ride`: a Ride plus its on-chain status; history callIds are call addresses. */
export type IxRide = Ride & { status: "active" | "busted" | "ended" };
/** A Position with sizes and payouts in SOL-equivalent; callId / streamId / rideId are addresses. */
export type IxPosition = Position & { pnl?: number };
/** `GET /v1/wallets/:addr`: balances and pnl in SOL-equivalent. */
export interface IxWallet { address: string; balance: Record<Mode, number>; positions: IxPosition[]; pnl30: Record<Mode, number> }
/** SegmentMarket keyed by MarketLink address; `yes` is meta while open (0 to 1), 1 or 0 once resolved. */
export type IxMarket = SegmentMarket & { resolved: boolean };
/** Perp keyed by PerpMarket address; `mark` and series values in cents (YES scale), change24h a fraction. */
export type IxPerp = Perp & { id: string; settled: boolean; /** the question its market settles on (indexer: the market's operator meta) */ question?: string };
/**
 * `GET /v1/coins` row. `holders` null = unknown (0 is a real count); `holdersSource` says where a known count comes from (the
 * chain's token accounts, or admin-published meta). `change24h` is a percent, null = unknown; `changeBasis` says what it measures.
 */
export type IxCoin = Omit<Coin, "holders" | "change24h"> & {
  mint: string; holders: number | null; holdersSource?: "chain" | "meta"; holdersAt?: number;
  change24h: number | null; changeBasis?: "24h" | "since_launch"; changeSince?: number; price?: number; priceAt?: number;
};
/** Whether a coin row's holder count is a real number (an older indexer sent 0 for "unknown"). */
export const holdersKnown = (r: Pick<IxCoin, "holders" | "holdersSource"> | undefined): r is Pick<IxCoin, "holders" | "holdersSource"> & { holders: number } =>
  !!r && typeof r.holders === "number" && Number.isFinite(r.holders) && (!!r.holdersSource || r.holders > 0);
/** Whether a coin row's change is a real number (an older indexer sent 0 for "unknown"). */
export const changeKnown = (r: Pick<IxCoin, "change24h" | "changeBasis"> | undefined): r is Pick<IxCoin, "change24h" | "changeBasis"> & { change24h: number } =>
  !!r && typeof r.change24h === "number" && Number.isFinite(r.change24h) && (!!r.changeBasis || r.change24h !== 0);
/** A row of `GET /v1/streams`: `voidGateUntil` (unix s) is set while the void-rate gate closes the channel, else null. */
export interface IxStream { id: string; markets?: number; voidGateUntil?: number | null; authority?: string; isHouse?: boolean; nextCall?: number; live?: boolean; [k: string]: unknown }
/** Vault keyed by address; navChange30d and drawdown are fractions; `kind` is the vault kind. */
export type IxVault = Vault & { kind: number; mode: Mode; paused: boolean };
/** Vault log entry; `vault` is the vault address. */
export type IxVaultLog = VaultLogEntry;
export type IxProof = Proof & { feedKey?: string; status: "pending" | "provisional" | "final" | "disputed" | "overturned"; mode: Mode };
/** Resolver with its wallet and Resolver account; accuracy is a fraction; `mode` is the account's pool and `stake` is at that pool's scale (SOL-equivalent). */
export type IxResolver = Resolver & { wallet: string; address?: string };
/** Dispute whose callId is the call address. */
export type IxDispute = Dispute;
/** `GET /v1/events` (the public raw feed): `data` is the decoded event, u64 as decimal strings. */
export interface IxEvent { signature: string; seq: number; slot: number; block_time: number | null; program: string; name: string; data: Record<string, unknown> }
export interface IxLeader { rank: number; wallet: string; name: string; pnl: number; wins: number; calls: number; staked: number; winRate: number }
export interface IxBadges { wallet: string; holder: boolean; coins: { mint: string; sym: string }[]; resolver: boolean; creator: boolean }

export type Fetch = (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class Indexer {
  constructor(readonly base: string | undefined, private readonly f: Fetch = (u, i) => fetch(u, i)) {}
  get enabled() { return !!this.base; }
  /** R2 (RT-D-7): identical reads in flight share one request (a markets call per row is one call), and a read the indexer refuses with 429 or 5xx, or that fails on the network or times out (6 s), keeps showing the last good answer instead of dropping the data. */
  private flights = new Map<string, Promise<unknown>>();
  private last = new Map<string, { at: number; v: unknown }>();
  private static readonly STALE_MS = 5 * 60_000;
  private static readonly TIMEOUT_MS = 6_000;
  private get<T>(path: string): Promise<T | undefined> {
    if (!this.base) return Promise.resolve(undefined);
    const live = this.flights.get(path);
    if (live) return live as Promise<T | undefined>;
    const p = this.fetchOnce<T>(path).finally(() => this.flights.delete(path));
    this.flights.set(path, p);
    return p;
  }
  private async fetchOnce<T>(path: string): Promise<T | undefined> {
    const stale = () => { const old = this.last.get(path); return old && Date.now() - old.at < Indexer.STALE_MS ? (old.v as T) : undefined; };
    try {
      // A request that hangs must not freeze its path (identical reads share one flight): give up after 6 s.
      const r = await this.f(`${this.base!.replace(/\/$/, "")}${path}`, { signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(Indexer.TIMEOUT_MS) : undefined });
      if (r.ok) {
        const v = (await r.json()) as T;
        this.last.set(path, { at: Date.now(), v });
        if (this.last.size > 200) this.last.delete(this.last.keys().next().value!);
        return v;
      }
      // Rate limited, or the server is having a bad moment (5xx): keep showing the last good answer for a while. A 404 or 400 is a real answer.
      return r.status === 429 || r.status >= 500 ? stale() : undefined;
    } catch { return stale(); }
  }
  /** A creator's commitments of one kind in a time range (unix s), oldest first: the house's open-anchor commitments of a call. Untrusted: each is checked on chain by the caller. */
  commitments(creator: string, kind: number, from: number, to: number): Promise<{ address: string; subject: string; hash: string; committedAt: number }[] | undefined> {
    return this.get(`/v1/commitments?creator=${encodeURIComponent(creator)}&kind=${kind}&from=${Math.max(1, Math.floor(from))}&to=${Math.floor(to)}`);
  }
  /** A signed write (follow / unfollow, a follows session): the body is the exact signed message and its hex signature. Throws the indexer's own error text; answers its JSON. */
  async signed(method: "POST" | "DELETE" | "PUT", path: string, body: unknown): Promise<Record<string, unknown> | undefined> {
    if (!this.base) throw new Error("Connect the indexer first");
    const r = await this.f(`${this.base.replace(/\/$/, "")}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = (await r.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!r.ok) throw new Error((out as { error?: string } | undefined)?.error ?? `The indexer answered ${r.status}`);
    return out;
  }
  /** The streams a wallet follows, read with the wallet's session token (private: the indexer answers nobody else). "unauthorized" = no valid session (expired, or the indexer restarted). */
  async followsMe(token: string): Promise<{ stream: string; since: number }[] | "unauthorized" | undefined> {
    if (!this.base) return undefined;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}/v1/follows/me`, { headers: { authorization: `Bearer ${token}` } });
      if (r.status === 401) return "unauthorized";
      return r.ok ? ((await r.json()) as { stream: string; since: number }[]) : undefined;
    } catch { return undefined; }
  }
  /** The push socket: the same host, ws or wss. */
  get wsUrl() { return this.base ? this.base.replace(/^http/, "ws").replace(/\/$/, "") : undefined; }
  streams = () => this.get<IxStream[]>("/v1/streams");
  catalog = () => this.get<Catalog>("/v1/catalog");
  /** Newest first. */
  events = (name: string, sinceSlot?: number, limit = 100) => this.get<IxEvent[]>(`/v1/events?name=${encodeURIComponent(name)}${sinceSlot !== undefined ? `&sinceSlot=${sinceSlot}` : ""}&limit=${limit}`);
  /** `GET /v1/streams/:id/call`: the stream's newest call, open or not (undefined when it has none). */
  currentCall = (stream: string) => this.get<IxCall>(`/v1/streams/${stream}/call`);
  calls = (stream: string, limit = 12) => this.get<IxCall[]>(`/v1/streams/${stream}/calls?limit=${limit}`);
  currentRide = (stream: string) => this.get<IxRide>(`/v1/streams/${stream}/ride`);
  question = (hash: string) => this.get<{ text: string }>(`/v1/questions/${hash}`);
  wallet = (owner: string) => this.get<IxWallet>(`/v1/wallets/${owner}`);
  markets = () => this.get<IxMarket[]>("/v1/markets");
  perps = () => this.get<IxPerp[]>("/v1/perps");
  coins = () => this.get<IxCoin[]>("/v1/coins");
  vaults = () => this.get<IxVault[]>("/v1/vaults");
  vaultLog = (limit = 60) => this.get<IxVaultLog[]>(`/v1/vaults/log?limit=${limit}`);
  proof = (callAddress: string) => this.get<IxProof>(`/v1/proofs/${callAddress}`);
  resolvers = () => this.get<IxResolver[]>("/v1/resolvers");
  disputes = () => this.get<IxDispute[]>("/v1/disputes");
  leaderboard = (mode: Mode, days = 30, limit = 50) => this.get<IxLeader[]>(`/v1/leaderboard?mode=${mode}&days=${days}&limit=${limit}`);
  creator = (id: string) => this.get<{ id: string; authority: string; feedKey: string }>(`/v1/creators/${id}`);
  badges = (wallet: string, stream?: string) => this.get<IxBadges>(`/v1/badges/${wallet}${stream ? `?stream=${stream}` : ""}`);
}

/** Catalog from the indexer, else the static catalog file, else empty (every chain lookup then misses). */
export async function loadCatalog(ix: Indexer, catalogUrl: string, f: Fetch = (u) => fetch(u)): Promise<Catalog> {
  const fromIx = await ix.catalog();
  if (fromIx) return { ...emptyCatalog(), ...fromIx };
  try { const r = await f(catalogUrl); if (r.ok) return { ...emptyCatalog(), ...((await r.json()) as Partial<Catalog>) }; } catch { /* no catalog file */ }
  return emptyCatalog();
}
