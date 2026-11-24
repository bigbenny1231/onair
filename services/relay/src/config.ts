/** Relay settings from the environment. Every value has a local default so `npm start` works offline. */
export interface RelayConfig {
  port: number;
  host: string;
  /** House runner feed (ws://.../feed) and its HTTP base for bundles; empty = no house fan-out. */
  houseFeedUrl: string;
  houseHttpUrl: string;
  /** Indexer REST base (creators and feed keys, catalog, badges); empty = no Bridge feeds, no badges. */
  indexerUrl: string;
  /** Bearer token for POST /v1/admin/meta: the relay publishes house question text it has hashed itself. */
  indexerAdminToken: string;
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
    indexerUrl: env.INDEXER_URL ?? "",
    indexerAdminToken: env.INDEXER_ADMIN_TOKEN ?? "",
    moderation,
    gatewayUrl: env.GATEWAY_URL ?? "",
    gatewayToken: env.GATEWAY_TOKEN ?? "",
    moderationOnError: env.RELAY_MODERATION_ON_ERROR === "show" ? "show" : "hold",
    moderationDeadlineMs: Number(env.RELAY_MODERATION_DEADLINE_MS ?? 8000),
    chatBurst: Number(env.RELAY_CHAT_BURST ?? 5),
    chatRefillMs: Number(env.RELAY_CHAT_REFILL_MS ?? 2000),
    chatMaxLen: Number(env.RELAY_CHAT_MAX_LEN ?? 280),
    proofProgramId: env.ONAIR_PROOF_PROGRAM_ID ?? programIdFrom(env.ONAIR_PROGRAM_IDS) ?? "EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ",
    settleToken: env.RELAY_SETTLE_TOKEN ?? "",
    settleUrl: env.RELAY_SETTLE_URL ?? "",
    corsOrigin: env.RELAY_CORS_ORIGIN ?? "",
    settleQueuePath: env.RELAY_SETTLE_QUEUE ?? "",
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
