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
  aiDeadlineMs: number;
  coachModel: string;
  headlineModels: [string, string];
  /** Daily headline game start, "HH:MM" UTC; empty disables it. */
  headlineUtc: string;
  /**
   * Calls on LLM headline games (default on, set HEADLINE_WINDOWS=false to cut them): honoured on Play-mode streams only,
   * where the model's moves are operator-trusted and labelled so. A Real-mode stream never opens a call on a headline game.
   */
  headlineWindows: boolean;
  /** Windows per Botball match before a fresh kickoff. */
  botballMatchWindows: number;
  channels: ("botball" | "engine-room" | "hilo")[];
  /** Base URL that bundles are served from (written into settle calls). */
  publicBaseUrl: string;
  heartbeatFile: string;
  /** "logging" (default, JSON lines in DATA_DIR) or "solana" (onair_calls + onair_proof over SOLANA_RPC_URL). */
  chainAdapter: "logging" | "solana";
  /** "system" (default) or "chain": follow the local validator's clock (dev only; see ChainClock). */
  clock: "system" | "chain";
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
    aiDeadlineMs: Number(env.AI_DEADLINE_MS ?? 2000),
    coachModel: env.COACH_MODEL ?? "claude-haiku-5-5",
    headlineModels: [env.HEADLINE_WHITE_MODEL ?? "claude-haiku-5-5", env.HEADLINE_BLACK_MODEL ?? "gemini-flash"],
    headlineUtc: env.ENGINE_HEADLINE_UTC ?? "01:00",
    headlineWindows: env.HEADLINE_WINDOWS !== "false",
    botballMatchWindows: Number(env.BOTBALL_MATCH_WINDOWS ?? 20),
    channels: channels as RunnerConfig["channels"],
    publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://localhost:${port}`,
    heartbeatFile: env.HEARTBEAT_FILE ?? `${dataDir}/heartbeat`,
    chainAdapter: env.CHAIN_ADAPTER === "solana" ? "solana" : "logging",
    clock: env.HOUSE_CLOCK === "chain" ? "chain" : "system",
  };
}
