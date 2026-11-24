import { LoggingChainAdapter } from "./chain/logging.js";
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
if (chainMode !== "logging") {
  // Wave 2 adds the Solana adapter; until then only the logging adapter exists.
  logger.log("error", `AGENTS_CHAIN=${chainMode} is not available yet; use logging`);
  process.exit(1);
}
const chain = new LoggingChainAdapter(logger);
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
const server = createAgentsServer(runner, token, logger);
server.listen(port, env.HOST ?? "0.0.0.0", () => {
  logger.log("info", "agents listening", { port, chain: chainMode, signers: runner.signers(), devKeys: env.AGENT_DEV_KEYS === "true" });
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => server.close(() => process.exit(0)));
