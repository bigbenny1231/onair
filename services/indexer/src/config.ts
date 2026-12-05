/** Indexer and keeper settings from the environment. */
import type { ProgramIds } from "./chain/onair-client.ts";

export interface IndexerConfig {
  databaseUrl: string;
  rpcUrl: string;
  wsUrl: string;
  port: number;
  host: string;
  adminToken: string | null;
  /** Bearer token of the internal routes (agents' scans, admin); null = those routes answer 401 to everyone. */
  internalToken: string | null;
  corsOrigin: string;
  programIds?: ProgramIds;
  backfillLimit: number;
  finalityMs: number;
  /** Show Coin stats loop period (ms, 0 = off) and seconds between stored price samples (src/coin-stats.ts). */
  coinStatsMs: number;
  coinSampleSecs: number;
  /** A private RPC for the coin holder reads (getProgramAccounts on the token programs, which the public devnet RPC refuses); undefined = rpcUrl. */
  coinStatsRpcUrl?: string;
  /** INDEXER_SNAPSHOT_RPC_URL: a private RPC for the account snapshots (getProgramAccounts) when the main RPC refuses one; undefined = none. */
  snapshotRpcUrl?: string;
  wsMaxPerIp: number;
  trustProxy: boolean;
  /** INDEXER_FOLLOWS_PUBLIC=true: GET /v1/follows/:wallet and the follows:<wallet> topic are public again (default: private, read with a session token). */
  followsPublic: boolean;
  followSessionTtlS: number;
  /** Per-address, per-minute budgets of the public read routes (INDEXER_RL_SCAN / _BOARD / _EVENTS / _READS) and of POST /v1/creator-meta (INDEXER_RL_CREATOR_META). */
  limits: { scan: number; board: number; events: number; reads: number };
  creatorMetaPerMin: number;
  /** COIN_META_PUBLIC_BASE: public base of GET /v1/coin-meta (the metadata JSON's image URL); unset = derived per request. */
  coinMetaBase?: string;
  /** SCREENING_RESULTS_URL: the coin screener's results (GET <url>/<mint>), for the screened description GET /v1/coin-meta may serve; unset = none served. */
  screeningResultsUrl?: string;
}

/** ws(s) URL next to an http(s) RPC URL; solana-test-validator serves websockets on port + 1. */
export function defaultWsUrl(rpcUrl: string): string {
  const u = new URL(rpcUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  if (u.port) u.port = String(Number(u.port) + 1);
  return u.toString();
}

/** INDEXER_COIN_STATS_MS: 0 (or anything not positive) turns the loop off; otherwise at least 5 s (default 60 s), so a typo cannot hammer the RPC. */
export const coinStatsMs = (v: string | undefined): number => {
  const n = Number(v ?? 60_000);
  return Number.isFinite(n) && n > 0 ? Math.max(5000, Math.floor(n)) : 0;
};
const posInt = (v: string | undefined, d: number): number => {
  const x = Number(v);
  return v && Number.isFinite(x) && x >= 1 ? Math.floor(x) : d;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): IndexerConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const rpcUrl = need("SOLANA_RPC_URL");
  const adminToken = env.INDEXER_ADMIN_TOKEN?.trim() || null;
  // The token guards POST /v1/admin/meta (labels, question text, Bridge call templates): a short one is guessable.
  if (adminToken && adminToken.length < 24) throw new Error("INDEXER_ADMIN_TOKEN must be at least 24 characters (openssl rand -hex 32)");
  const internalToken = env.INDEXER_INTERNAL_TOKEN?.trim() || null;
  if (internalToken && internalToken.length < 24) throw new Error("INDEXER_INTERNAL_TOKEN must be at least 24 characters (openssl rand -hex 32)");
  return {
    databaseUrl: need("DATABASE_URL"),
    rpcUrl,
    wsUrl: env.SOLANA_WS_URL || defaultWsUrl(rpcUrl),
    port: Number(env.PORT ?? 8790),
    host: env.HOST ?? "0.0.0.0",
    adminToken,
    internalToken,
    corsOrigin: env.INDEXER_CORS_ORIGIN ?? "*",
    programIds: env.ONAIR_PROGRAM_IDS ? (JSON.parse(env.ONAIR_PROGRAM_IDS) as ProgramIds) : undefined,
    backfillLimit: Number(env.INDEXER_BACKFILL_LIMIT ?? 20000),
    finalityMs: Number(env.INDEXER_FINALITY_MS ?? 4000),
    /** Show Coin stats pass (holders, price samples); 0 turns the loop off. */
    coinStatsMs: coinStatsMs(env.INDEXER_COIN_STATS_MS),
    /** Seconds between stored price samples of a coin (the 24 h change reads them). */
    coinSampleSecs: posInt(env.INDEXER_COIN_SAMPLE_SECS, 300),
    coinStatsRpcUrl: /^https?:\/\/\S+$/.test(env.INDEXER_COIN_STATS_RPC_URL?.trim() ?? "") ? env.INDEXER_COIN_STATS_RPC_URL!.trim() : undefined,
    snapshotRpcUrl: /^https?:\/\/\S+$/.test(env.INDEXER_SNAPSHOT_RPC_URL?.trim() ?? "") ? env.INDEXER_SNAPSHOT_RPC_URL!.trim() : undefined,
    wsMaxPerIp: Number(env.INDEXER_WS_MAX_PER_IP ?? 20),
    trustProxy: env.INDEXER_TRUST_PROXY !== "false",
    followsPublic: env.INDEXER_FOLLOWS_PUBLIC === "true",
    followSessionTtlS: Number(env.INDEXER_FOLLOW_SESSION_TTL_S ?? 7200) || 7200,
    limits: { scan: posInt(env.INDEXER_RL_SCAN, 1200), board: posInt(env.INDEXER_RL_BOARD, 300), events: posInt(env.INDEXER_RL_EVENTS, 600), reads: posInt(env.INDEXER_RL_READS, 3000) },
    creatorMetaPerMin: posInt(env.INDEXER_RL_CREATOR_META, 600),
    coinMetaBase: /^https?:\/\/[^\s"'<>]+$/.test(env.COIN_META_PUBLIC_BASE?.trim() ?? "") ? env.COIN_META_PUBLIC_BASE!.trim() : undefined,
    screeningResultsUrl: /^https?:\/\/[^\s"'<>]+$/.test(env.SCREENING_RESULTS_URL?.trim() ?? "") ? env.SCREENING_RESULTS_URL!.trim() : undefined,
  };
}

/** A URL safe to log: scheme, host and port only. Provider keys live in the userinfo, the path or the query (RT-D-14). */
export function redactUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}`;
  } catch {
    return "(unparseable url)";
  }
}
