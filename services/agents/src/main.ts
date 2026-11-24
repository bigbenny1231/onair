import type { ChainAdapter } from "./chain/adapter.js";
import { LoggingChainAdapter } from "./chain/logging.js";
import { SolanaChainAdapter } from "./chain/solana.js";
import { HttpGatewayClient } from "./gateway-client.js";
import { JsonLogger } from "./log.js";
import { loadPolicies } from "./policies.js";
import { loadKeys, Runner } from "./runner.js";
import { loadExtraTerms } from "./screening/swarm.js";
import { createAgentsServer } from "./server.js";

const env = process.env;
const token = env.AGENTS_TOKEN?.trim() || null;
const gatewayToken = env.GATEWAY_TOKEN?.trim() || null;
const logger = new JsonLogger([token ?? undefined, gatewayToken ?? undefined]);

if (!token && env.AGENTS_ALLOW_NO_AUTH !== "true") {
  logger.log("error", "AGENTS_TOKEN is required (set AGENTS_ALLOW_NO_AUTH=true only for local development)");
  process.exit(1);
}

const keys = loadKeys(env.AGENT_KEYS_DIR, env.AGENT_DEV_KEYS === "true");
const chainMode = env.AGENTS_CHAIN ?? "logging";
let chain: ChainAdapter;
let creatorFacts: ((a: string) => Promise<{ bonded: boolean; excluded: boolean }>) | undefined;
if (chainMode === "logging") chain = new LoggingChainAdapter(logger);
else if (chainMode === "solana") {
  if (!env.SOLANA_RPC_URL) {
    logger.log("error", "AGENTS_CHAIN=solana needs SOLANA_RPC_URL");
    process.exit(1);
  }
  chain = new SolanaChainAdapter({
    rpcUrl: env.SOLANA_RPC_URL,
    keys: Object.values(keys),
    programIds: env.ONAIR_PROGRAM_IDS ? JSON.parse(env.ONAIR_PROGRAM_IDS) : undefined,
    commitment: env.SOLANA_COMMITMENT === "finalized" ? "finalized" : "confirmed",
    screeningTtlS: env.SCREENING_TTL_S ? Number(env.SCREENING_TTL_S) : undefined,
  });
  const sol = chain as SolanaChainAdapter;
  creatorFacts = (a) => sol.creatorFacts(a);
} else {
  logger.log("error", `AGENTS_CHAIN must be logging or solana, not ${chainMode}`);
  process.exit(1);
}
const runner = new Runner({
  gateway: new HttpGatewayClient(env.GATEWAY_URL ?? "http://ai-gateway:8787", gatewayToken),
  chain,
  keys,
  policies: loadPolicies(env.AGENTS_POLICY_PATH),
  logger,
  verdict: {
    minConfidence: Number(env.VERDICT_MIN_CONFIDENCE ?? 0.7),
    uncheckedFeedPolicy: env.VERDICT_UNCHECKED_FEED === "panel" ? "panel" : "accept",
  },
  extraTerms: loadExtraTerms(env.SCREENING_EXTRA_TERMS_FILE),
  hostConcurrency: Number(env.HOST_CONCURRENCY ?? 1) || 1,
});

const port = Number(env.PORT ?? 8788);
// Studio coin screening (wallet-signed, public): AGENTS_STUDIO_ORIGINS is a comma list of page origins, or "*".
const studioOrigins = (env.AGENTS_STUDIO_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const server = createAgentsServer(runner, token, logger, { creatorFacts, origins: studioOrigins });
server.listen(port, env.HOST ?? "0.0.0.0", () => {
  logger.log("info", "agents listening", { port, chain: chainMode, signers: runner.signers(), devKeys: env.AGENT_DEV_KEYS === "true" });
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => server.close(() => process.exit(0)));
