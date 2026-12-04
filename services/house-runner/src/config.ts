import { parseMarketRules } from "./market-resolver.ts";

/** Runner settings from the environment. Every value has a local default so `npm start` works offline. */
export interface RunnerConfig {
  dataDir: string;
  port: number;
  host: string;
  /** "drand" (HTTP relays, BLS-verified) or "local" (LOCAL TEST BEACON, not drand; offline runs only). */
  beaconMode: "drand" | "local";
  drandUrls: string[];
  /** AI gateway base URL; empty = scripted coaches and engine-only chess. */
  aiGatewayUrl: string;
  aiGatewayToken: string;
  /** P4-01: a separate attestation signer (AI_ATTEST_URL / AI_ATTEST_TOKEN): the key lives in a container that holds no API keys. Empty = the AI gateway signs. */
  aiAttestUrl: string;
  aiAttestToken: string;
  aiDeadlineMs: number;
  coachModel: string;
  headlineModels: [string, string];
  /** Daily headline game start, "HH:MM" UTC; empty disables it. */
  headlineUtc: string;
  /** How long the daily headline (AI vs AI) game runs from headlineUtc, ms (HEADLINE_DURATION_MS, default 1 hour, at most 24 hours: all day). */
  headlineDurationMs: number;
  /**
   * Calls on LLM headline games (default on, set HEADLINE_WINDOWS=false to cut them). With the AI gateway's attestation key pinned in the
   * config root every model move is gateway-signed and single-shot, so Real-mode streams take calls on the headline game too (P4-01).
   * Without it (no key, gateway down) only Play-mode streams do, with the moves labelled operator-trusted.
   */
  headlineWindows: boolean;
  /**
   * HEADLINE_REAL_STREAMS (P4-01): whether Real-mode streams take calls on LLM headline games. Independence is required, because a signature by
   * the key the operator named proves nothing against the operator:
   *   "off" (default): Play-mode streams only. Play-mode headline games are unchanged (Claude and Gemini through the gateway).
   *   "rederivable": the headline game is played by the gateway's pinned LOCAL model (greedy decoding, manifest digest committed in the config
   *      root); anyone re-derives every move (VerifyOptions.rederiveMove). Needs GATEWAY_HEADLINE_LOCAL_MODEL / _MANIFEST on the gateway.
   *   "independent-key": cloud models, but the attestation key is held by a signer the operator does not control, and the web verifies against
   *      that key from an independent source (VerifyOptions.expectedAttestKey). The runner cannot check that; the operator asserts it.
   */
  headlineRealStreams: "off" | "rederivable" | "independent-key";
  /**
   * The longest an open may take from the bind to the lock, ms (OPEN_TIMEOUT_MS, default OPEN_MS + the open_call timeout = 30000). Committed
   * in the config root (part `timing`): the chain's lock_at must land within it and verify() bounds its bind replay by it (P4-06).
   */
  openTimeoutMs: number;
  /**
   * P4-05: stop opening house calls when `max` of the last `of` locked windows were voided after lock, until `cooldownMs` have passed since the NEWEST of them (the program's rule: the record starts over then). The ledger's
   * on-chain cap of P1-04 is 3 in 20 (HOUSE_VOID_RATE_MAX / HOUSE_VOID_RATE_OF): these are the DEFAULTS, read from VOID_CAP_MAX, VOID_CAP_OF
   * and VOID_COOLDOWN_MS so the runner follows whatever the program is deployed with.
   */
  voidCap: { max: number; of: number; cooldownMs: number };
  /** Serve the feed (HTTP and WebSocket) and write the heartbeat from a worker thread, so a busy sim never delays /status (P4-06). */
  feedWorker: boolean;
  /** Windows per Botball match before a fresh kickoff. */
  botballMatchWindows: number;
  channels: ("botball" | "engine-room" | "hilo")[];
  /** Base URL that bundles are served from (written into settle calls). */
  publicBaseUrl: string;
  heartbeatFile: string;
  /** "logging" (default, JSON lines in DATA_DIR) or "solana" (onair_calls + onair_proof over SOLANA_RPC_URL). */
  chainAdapter: "logging" | "solana";
  /**
   * ARCHIVE_DIGEST_RELAY_URL: the relay's base URL (internal). With the solana chain adapter set, the runner posts the relay's daily house-archive digest on chain
   * as an SPL Memo (archive-digest.ts). Empty = no digest posts.
   */
  archiveDigestRelayUrl: string;
  /** "system" (default) or "chain": follow the local validator's clock (dev only; see ChainClock). */
  clock: "system" | "chain";
  /**
   * HOUSE_IDLE_PAUSE_MS (default 300000; 0 = always on): a channel stops opening windows this long after the last viewer left, and opens again within one
   * window of the next one. Every window costs the house keeper account rent, so an unwatched stream burns SOL for nothing.
   */
  idlePauseMs: number;
  /** HOUSE_STAGGER_MS (default 19000; 0 = off): the 2nd and 3rd channel's first open is this much (and twice this much) later than the 1st's. */
  staggerMs: number;
  /** HOUSE_VIEWERS_TOKEN: bearer token for POST /viewers (the relay's viewer heartbeat). Empty: only direct internal calls (no X-Forwarded-For) are accepted. */
  viewersToken: string;
  /** HOUSE_BUNDLE_RETENTION_HOURS (default 72; 0 = keep forever): replay bundles older than this are deleted (the newest 50 per channel always stay). */
  bundleRetentionHours: number;
  /**
   * HOUSE_MARKET_RULES: "<link>:<ruleId>,..." (market-resolver.ts). Each named house market (an onair_markets MarketLink on a house stream) gets
   * its verdict from the house's own channel state under that rule; a house market without a rule is left alone. Empty = none.
   */
  marketRules: Record<string, string>;
}

function intIn(v: string | undefined, dflt: number, min: number, max: number, name: string): number {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

/**
 * STOP_DRAIN_MS: how long a stop (SIGTERM from a deploy) waits for the open windows to settle before it shuts down. A window opened just
 * before the signal needs about 20 s open + beacon + 30 s watch + verdict + a settle with retries (up to the reveal grace), so the default is
 * 110 s and the cap 120 s; the runner's own stop adds up to 10 s. Kept below the container's stop grace period
 * (deploy/docker-compose.yml stop_grace_period: 150s), so Docker never kills the runner mid-window.
 */
export const DEFAULT_STOP_DRAIN_MS = 110_000;
export const MAX_STOP_DRAIN_MS = 120_000;
export function stopDrainMs(v: string | undefined): number {
  return intIn(v, DEFAULT_STOP_DRAIN_MS, 1_000, MAX_STOP_DRAIN_MS, "STOP_DRAIN_MS");
}

function realStreamsOf(v: string | undefined): RunnerConfig["headlineRealStreams"] {
  const t = (v ?? "off").trim().toLowerCase();
  if (t === "off" || t === "rederivable" || t === "independent-key") return t;
  throw new Error("HEADLINE_REAL_STREAMS must be off, rederivable or independent-key");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const dataDir = env.DATA_DIR ?? "./data";
  const port = Number(env.PORT ?? 8787);
  const channels = (env.HOUSE_CHANNELS ?? "botball,engine-room,hilo").split(",").map((s) => s.trim()).filter(Boolean);
  for (const c of channels) if (c !== "botball" && c !== "engine-room" && c !== "hilo") throw new Error(`unknown channel ${c}`);
  const beaconMode = env.BEACON_MODE === "local" ? "local" : "drand";
  if (env.HOUSE_CLOCK === "chain" && (beaconMode !== "local" || env.CHAIN_ADAPTER !== "solana" || !env.SOLANA_RPC_URL))
    throw new Error("HOUSE_CLOCK=chain is for local validator runs only: it needs BEACON_MODE=local, CHAIN_ADAPTER=solana and SOLANA_RPC_URL");
  // The local test beacon is not drand: whoever knows its seed knows every window's entropy. Only a local validator may use it.
  if (beaconMode === "local" && env.CHAIN_ADAPTER === "solana") {
    let host = "";
    try {
      host = new URL(env.SOLANA_RPC_URL ?? "").hostname.replace(/^\[|\]$/g, "");
    } catch {
      throw new Error("BEACON_MODE=local with CHAIN_ADAPTER=solana needs a valid SOLANA_RPC_URL");
    }
    const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "host.docker.internal";
    if (!loopback && env.ONAIR_CLUSTER !== "localnet")
      throw new Error(`BEACON_MODE=local is the LOCAL TEST BEACON (not drand) and is refused against ${host || "this RPC"}: use it only with a local validator (loopback RPC, or ONAIR_CLUSTER=localnet)`);
  }
  return {
    dataDir,
    port,
    host: env.HOST ?? "0.0.0.0",
    beaconMode,
    drandUrls: (env.DRAND_URLS ?? "https://api.drand.sh,https://drand.cloudflare.com,https://api2.drand.sh,https://api3.drand.sh").split(",").map((s) => s.trim()).filter(Boolean),
    aiGatewayUrl: env.AI_GATEWAY_URL ?? "",
    aiGatewayToken: env.AI_GATEWAY_TOKEN ?? "",
    aiAttestUrl: env.AI_ATTEST_URL ?? "",
    aiAttestToken: env.AI_ATTEST_TOKEN ?? "",
    aiDeadlineMs: Number(env.AI_DEADLINE_MS ?? 2000),
    coachModel: env.COACH_MODEL ?? "claude-haiku-5-5",
    headlineModels: [env.HEADLINE_WHITE_MODEL ?? "claude-haiku-5-5", env.HEADLINE_BLACK_MODEL ?? "gemini-flash"],
    headlineUtc: env.ENGINE_HEADLINE_UTC ?? "01:00",
    headlineDurationMs: intIn(env.HEADLINE_DURATION_MS, 3_600_000, 60_000, 86_400_000, "HEADLINE_DURATION_MS"),
    headlineWindows: env.HEADLINE_WINDOWS !== "false",
    headlineRealStreams: realStreamsOf(env.HEADLINE_REAL_STREAMS),
    openTimeoutMs: intIn(env.OPEN_TIMEOUT_MS, 30_000, 25_000, 300_000, "OPEN_TIMEOUT_MS"),
    voidCap: { max: intIn(env.VOID_CAP_MAX, 3, 0, 1000, "VOID_CAP_MAX"), of: intIn(env.VOID_CAP_OF, 20, 1, 1000, "VOID_CAP_OF"), cooldownMs: intIn(env.VOID_COOLDOWN_MS, 3_600_000, 1000, 7 * 86_400_000, "VOID_COOLDOWN_MS") },
    feedWorker: env.FEED_WORKER !== "false",
    botballMatchWindows: Number(env.BOTBALL_MATCH_WINDOWS ?? 20),
    channels: channels as RunnerConfig["channels"],
    publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://localhost:${port}`,
    heartbeatFile: env.HEARTBEAT_FILE ?? `${dataDir}/heartbeat`,
    chainAdapter: env.CHAIN_ADAPTER === "solana" ? "solana" : "logging",
    archiveDigestRelayUrl: env.ARCHIVE_DIGEST_RELAY_URL ?? "",
    clock: env.HOUSE_CLOCK === "chain" ? "chain" : "system",
    idlePauseMs: intIn(env.HOUSE_IDLE_PAUSE_MS, 300_000, 0, 7 * 86_400_000, "HOUSE_IDLE_PAUSE_MS"),
    staggerMs: intIn(env.HOUSE_STAGGER_MS, 19_000, 0, 60_000, "HOUSE_STAGGER_MS"),
    viewersToken: env.HOUSE_VIEWERS_TOKEN ?? "",
    bundleRetentionHours: intIn(env.HOUSE_BUNDLE_RETENTION_HOURS, 72, 0, 24 * 365, "HOUSE_BUNDLE_RETENTION_HOURS"),
    marketRules: parseMarketRules(env.HOUSE_MARKET_RULES),
  };
}
