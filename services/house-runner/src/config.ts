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
    botballMatchWindows: Number(env.BOTBALL_MATCH_WINDOWS ?? 20),
    channels: channels as RunnerConfig["channels"],
    publicBaseUrl: env.PUBLIC_BASE_URL ?? `http://localhost:${port}`,
    heartbeatFile: env.HEARTBEAT_FILE ?? `${dataDir}/heartbeat`,
    chainAdapter: env.CHAIN_ADAPTER === "solana" ? "solana" : "logging",
    clock: env.HOUSE_CLOCK === "chain" ? "chain" : "system",
  };
}
