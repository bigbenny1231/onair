import { normalizeRelayOrigin } from "./chat.ts";

/** Relay settings from the environment. Every value has a local default so `npm start` works offline. */
export interface RelayConfig {
  port: number;
  host: string;
  /** House runner feed (ws://.../feed) and its HTTP base for bundles; empty = no house fan-out. */
  houseFeedUrl: string;
  houseHttpUrl: string;
  /** HOUSE_VIEWERS_TOKEN: bearer token of the house runner's POST /viewers (the viewer heartbeat). Empty: no heartbeat. */
  houseViewersToken: string;
  /** Indexer REST base (creators and feed keys, catalog, badges); empty = no Bridge feeds, no badges. */
  indexerUrl: string;
  /** Bearer token for POST /v1/admin/meta: the relay publishes house question text it has hashed itself. */
  indexerAdminToken: string;
  /** INDEXER_INTERNAL_TOKEN: the indexer's internal bearer token (P5-10), sent on every indexer request. */
  indexerInternalToken: string;
  /** "gateway" (services/ai-gateway chat_moderation, local model first) or "logging" (log every line, show it). */
  moderation: "gateway" | "logging";
  gatewayUrl: string;
  gatewayToken: string;
  /** What a line gets when the gateway cannot answer: "hold" (default, not shown) or "show". */
  moderationOnError: "hold" | "show";
  moderationDeadlineMs: number;
  /** Chat limits: a token bucket per wallet (burst, then one line per refill interval). */
  chatBurst: number;
  chatRefillMs: number;
  chatMaxLen: number;
  /**
   * This relay's public WebSocket origin, e.g. wss://onair.example.com (RELAY_PUBLIC_ORIGIN; http(s) accepted, path dropped).
   * The chat sign-in message names it (`relay: <origin>`); the web build signs the origin of VITE_RELAY_URL. Empty:
   * main.ts falls back to ws://localhost:<port> and warns (development only).
   */
  publicOrigin: string;
  /** onair_proof program id the Bridge binds its sessions to. */
  proofProgramId: string;
  /** Who settles Bridge settles: WebSocket subscribers on /settlers with this token, and/or an HTTP POST target. */
  settleToken: string;
  settleUrl: string;
  /**
   * Allowed browser origins for WebSocket upgrades, comma separated. "*" = any (dev only). Empty (the default) = the
   * relay's own host and loopback origins.
   */
  corsOrigin: string;
  /** Durable settle queue file (JSON); empty = memory only (lost on restart). */
  settleQueuePath: string;
  /** Accept the published test fixture feed key (RELAY_ALLOW_FIXTURE_KEY=true; development only). */
  allowFixtureKey: boolean;
  /** House dispute archive (P5-08): windows kept, bytes in all, ms kept after the verdict. */
  archiveMaxWindows: number;
  /** RELAY_ARCHIVE_FILE: the dispute archive's snapshot on disk (empty: memory only). */
  archivePath: string;
  archiveMaxTotalBytes: number;
  archiveRetentionMs: number;
  maxSocketsPerIp: number;
  /** Bridge memory bounds (bytes kept per session / in all), see BridgeHub. */
  maxSessionBytes: number;
  maxTotalBytes: number;
  /** Unfinished settles allowed in total and per feed key (a full queue refuses the newcomer). */
  maxPendingSettles: number;
  maxPendingSettlesPerKey: number;
  /** Bytes of unfinished settles (leaf messages) in total and per feed key. */
  maxPendingSettleBytes: number;
  maxPendingSettleBytesPerKey: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const houseFeedUrl = env.HOUSE_FEED_URL ?? "";
  const houseHttp = env.HOUSE_HTTP_URL ?? (houseFeedUrl ? houseFeedUrl.replace(/^ws/, "http").replace(/\/feed$/, "") : "");
  // Chat is moderated by default; "logging" (show and log everything) is an explicit dev choice.
  const moderation = env.RELAY_MODERATION === "logging" ? "logging" : "gateway";
  return {
    port: Number(env.PORT ?? 8795),
    host: env.HOST ?? "0.0.0.0",
    houseFeedUrl,
    houseHttpUrl: houseHttp,
    houseViewersToken: env.HOUSE_VIEWERS_TOKEN ?? "",
    indexerUrl: env.INDEXER_URL ?? "",
    indexerAdminToken: env.INDEXER_ADMIN_TOKEN ?? "",
    indexerInternalToken: env.INDEXER_INTERNAL_TOKEN ?? "",
    moderation,
    gatewayUrl: env.GATEWAY_URL ?? "",
    gatewayToken: env.GATEWAY_TOKEN ?? "",
    moderationOnError: env.RELAY_MODERATION_ON_ERROR === "show" ? "show" : "hold",
    moderationDeadlineMs: Number(env.RELAY_MODERATION_DEADLINE_MS ?? 8000),
    chatBurst: Number(env.RELAY_CHAT_BURST ?? 5),
    chatRefillMs: Number(env.RELAY_CHAT_REFILL_MS ?? 2000),
    chatMaxLen: Number(env.RELAY_CHAT_MAX_LEN ?? 280),
    publicOrigin: normalizeRelayOrigin(env.RELAY_PUBLIC_ORIGIN),
    proofProgramId: env.ONAIR_PROOF_PROGRAM_ID ?? programIdFrom(env.ONAIR_PROGRAM_IDS) ?? "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q",
    settleToken: env.RELAY_SETTLE_TOKEN ?? "",
    settleUrl: env.RELAY_SETTLE_URL ?? "",
    corsOrigin: env.RELAY_CORS_ORIGIN ?? "",
    settleQueuePath: env.RELAY_SETTLE_QUEUE ?? "",
    allowFixtureKey: env.RELAY_ALLOW_FIXTURE_KEY === "true",
    archivePath: env.RELAY_ARCHIVE_FILE ?? "",
    archiveMaxWindows: Number(env.RELAY_ARCHIVE_MAX_WINDOWS ?? 120),
    archiveMaxTotalBytes: Number(env.RELAY_ARCHIVE_MAX_BYTES ?? 64 * 1024 * 1024),
    archiveRetentionMs: Number(env.RELAY_ARCHIVE_RETENTION_MS ?? 2 * 3600_000),
    maxSocketsPerIp: Number(env.RELAY_MAX_SOCKETS_PER_IP ?? 24),
    maxSessionBytes: Number(env.RELAY_MAX_SESSION_BYTES ?? 8 * 1024 * 1024),
    maxTotalBytes: Number(env.RELAY_MAX_TOTAL_BYTES ?? 96 * 1024 * 1024),
    maxPendingSettles: Number(env.RELAY_MAX_PENDING_SETTLES ?? 5000),
    maxPendingSettlesPerKey: Number(env.RELAY_MAX_PENDING_SETTLES_PER_KEY ?? 50),
    maxPendingSettleBytes: Number(env.RELAY_MAX_PENDING_SETTLE_BYTES ?? 64 * 1024 * 1024),
    maxPendingSettleBytesPerKey: Number(env.RELAY_MAX_PENDING_SETTLE_BYTES_PER_KEY ?? 8 * 1024 * 1024),
  };
}

function programIdFrom(json: string | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const v = (JSON.parse(json) as Record<string, unknown>).onair_proof;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}
