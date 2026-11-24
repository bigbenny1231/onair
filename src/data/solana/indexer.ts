/**
 * Indexer REST client (docs/build/INDEXER_API.md) and the catalog that maps app ids to on-chain accounts.
 * Every method returns undefined when no indexer is configured or the call fails, so callers fall back to
 * RPC reads (getProgramAccounts / single accounts) through the ChainPort.
 */
import type { Mode } from "../types";

export type PerMode = Partial<Record<Mode, string>>;
export interface Catalog {
  cluster?: string;
  streams: ({ id: string } & PerMode)[];
  markets: ({ id: string } & PerMode)[];
  perps: ({ sym: string } & PerMode)[];
  coins: ({ sym: string } & PerMode)[];
  vaults: { id: string; kind: number }[];
}
export const emptyCatalog = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });

export interface IxCall { address: string; index: number; phase: number; outcome: number; question: string | null; questionHash: string; openedAt: number; lockAt: number; watchStartsAt: number; watchEndsAt: number; drandRound: number; yesPool: string; noPool: string; ride: string | null; mode: Mode; settledAt: number }
export interface IxRide { address: string; id: number; status: number; surviveSide: number; question: string | null; index: string; rungs: number; riders: number; balance: string; rungCall: string | null; history: { rung: number; call: string; survived: boolean; step: string }[] }
export interface IxWallet { balances: Record<Mode, string>; eligible: boolean; pnl30: Record<Mode, string> }
export interface IxPosition { id: string; kind: "call" | "ride" | "perp" | "market" | "coin" | "vault"; mode: Mode; status: "open" | "won" | "lost" | "closed"; at: number; tx: string; [k: string]: unknown }
export interface IxMarket { link: string; pmMarket: string; stream: string; mode: Mode; kind: number; status: number; outcome: number; yesPriceBps: number; volume: string; endTs: number }
export interface IxPerp { address: string; sym: string; mode: Mode; mark: string; change24h: number; oiLong: string; oiShort: string; borrowBpsHour: number; moment: boolean; settled: boolean }
export interface IxCoin { mint: string; sym: string; mode: Mode; supply: string; holders: number; change24h: number; graduated: boolean; topHolders: { owner: string; amount: string }[] }
export interface IxVault { address: string; kind: number; mode: Mode; tvl: string; navChange30d: number; drawdown: number; agents: number; quorum: [number, number]; series: number[] }
export interface IxVaultLog { id: string; vault: string; agent: string; text: string; signed: [number, number]; tx: string; at: number }
export interface IxProof { subject: string; grade: number; status: number; outcome: number; confidenceBps: number; modelsAgree: boolean; evidenceRoot: string; frameRoot: string | null; frameCount: number; drandRound: number; settledAt: number; disputeEndsAt: number; slot: number; tx: string | null; feedSig: string | null; panel: { wallet: string; vote: number; stake: string }[] }
export interface IxResolver { wallet: string; stake: string; votesCorrect: number; votesWrong: number; votesMissed: number; joinedAt: number; onPanel: boolean }
export interface IxDispute { address: string; subject: string; call: string; question: string | null; disputer: string; bond: string; mode: Mode; status: number; openedAt: number; endsAt: number; votes: { uphold: number; reject: number }; panel: number }

export type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class Indexer {
  constructor(readonly base: string | undefined, private readonly f: Fetch = (u) => fetch(u)) {}
  get enabled() { return !!this.base; }
  private async get<T>(path: string): Promise<T | undefined> {
    if (!this.base) return undefined;
    try {
      const r = await this.f(`${this.base.replace(/\/$/, "")}${path}`);
      return r.ok ? ((await r.json()) as T) : undefined;
    } catch { return undefined; }
  }
  catalog = () => this.get<Catalog>("/v1/catalog");
  calls = (stream: string, limit = 12) => this.get<IxCall[]>(`/v1/streams/${stream}/calls?limit=${limit}`);
  currentRide = (stream: string) => this.get<IxRide>(`/v1/streams/${stream}/rides/current`);
  question = (hash: string) => this.get<{ text: string }>(`/v1/questions/${hash}`);
  wallet = (owner: string) => this.get<IxWallet>(`/v1/wallets/${owner}`);
  positions = (owner: string) => this.get<IxPosition[]>(`/v1/wallets/${owner}/positions`);
  markets = () => this.get<IxMarket[]>("/v1/markets");
  perps = () => this.get<IxPerp[]>("/v1/perps");
  marks = (perp: string, from: number) => this.get<{ time: number; value: string }[]>(`/v1/perps/${perp}/marks?from=${from}`);
  coins = () => this.get<IxCoin[]>("/v1/coins");
  vaults = () => this.get<IxVault[]>("/v1/vaults");
  vaultLog = () => this.get<IxVaultLog[]>("/v1/vaults/log");
  proof = (subject: string) => this.get<IxProof>(`/v1/proofs/${subject}`);
  resolvers = () => this.get<IxResolver[]>("/v1/resolvers");
  disputes = () => this.get<IxDispute[]>("/v1/disputes");
}

/** Catalog from the indexer, else the static catalog file, else empty (every chain lookup then misses). */
export async function loadCatalog(ix: Indexer, catalogUrl: string, f: Fetch = (u) => fetch(u)): Promise<Catalog> {
  const fromIx = await ix.catalog();
  if (fromIx) return { ...emptyCatalog(), ...fromIx };
  try { const r = await f(catalogUrl); if (r.ok) return { ...emptyCatalog(), ...((await r.json()) as Partial<Catalog>) }; } catch { /* no catalog file */ }
  return emptyCatalog();
}
