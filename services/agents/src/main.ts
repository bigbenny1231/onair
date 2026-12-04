import type { ChainAdapter } from "./chain/adapter.js";
import { resolveStudioAudience, type MintStatus } from "./studio.js";
import { LoggingChainAdapter } from "./chain/logging.js";
import { SolanaChainReader } from "./chain/reader.js";
import { SolanaChainAdapter } from "./chain/solana.js";
import { EventFeeder } from "./feeder.js";
import { createMetaFetcher } from "./screening/metadata.js";
import { HttpGatewayClient } from "./gateway-client.js";
import { JsonLogger } from "./log.js";
import { loadPolicies } from "./policies.js";
import { loadKeys, Runner } from "./runner.js";
import { loadExtraTerms } from "./screening/swarm.js";
import { createAgentsServer } from "./server.js";

const env = process.env;
const token = env.AGENTS_TOKEN?.trim() || null;
// Each service has its own gateway token with only its jobs (GATEWAY_CALLER_TOKENS on the gateway); AGENTS_GATEWAY_TOKEN wins over the shared GATEWAY_TOKEN.
const gatewayToken = env.AGENTS_GATEWAY_TOKEN?.trim() || env.GATEWAY_TOKEN?.trim() || null;
const logger = new JsonLogger([token ?? undefined, gatewayToken ?? undefined]);

if (!token && env.AGENTS_ALLOW_NO_AUTH !== "true") {
  logger.log("error", "AGENTS_TOKEN is required (set AGENTS_ALLOW_NO_AUTH=true only for local development)");
  process.exit(1);
}

const keys = loadKeys(env.AGENT_KEYS_DIR, env.AGENT_DEV_KEYS === "true");
const chainMode = env.AGENTS_CHAIN ?? "logging";
let chain: ChainAdapter;
let chainReader: SolanaChainReader | undefined;
let creatorFacts: ((a: string) => Promise<{ bonded: boolean; excluded: boolean }>) | undefined;
let mintStatus: ((m: string) => Promise<MintStatus>) | undefined;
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
  mintStatus = (m) => sol.mintStatus(m);
  const idxUrl = env.INDEXER_URL?.trim().replace(/\/$/, "");
  chainReader = new SolanaChainReader(
    sol.client,
    idxUrl
      ? async () => {
          const res = await fetch(`${idxUrl}/v1/disputes`, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) throw new Error(`indexer /v1/disputes HTTP ${res.status}`);
          const rows = (await res.json()) as { status?: string }[];
          return rows.filter((d) => d.status === undefined || d.status === "open").length;
        }
      : undefined,
    idxUrl ? { url: idxUrl, token: env.INDEXER_INTERNAL_TOKEN?.trim() || undefined } : undefined,
  );
} else {
  logger.log("error", `AGENTS_CHAIN must be logging or solana, not ${chainMode}`);
  process.exit(1);
}
const indexerUrl = env.INDEXER_URL?.trim().replace(/\/$/, "") || undefined;
// Fail closed: only the exact word "accept" keeps an unchecked feed; anything else (or nothing) asks the panel.
const uncheckedFeedPolicy = env.VERDICT_UNCHECKED_FEED === "accept" ? "accept" : "panel";
if (uncheckedFeedPolicy === "accept") logger.log("warn", "VERDICT_UNCHECKED_FEED=accept: a grade F feed the AI could not check is kept as signed", {});
const gatewayClient = new HttpGatewayClient(env.GATEWAY_URL ?? "http://ai-gateway:8787", gatewayToken);
const runner = new Runner({
  gateway: gatewayClient,
  chain,
  keys,
  policies: loadPolicies(env.AGENTS_POLICY_PATH),
  logger,
  verdict: {
    minConfidence: Number(env.VERDICT_MIN_CONFIDENCE ?? 0.7),
    uncheckedFeedPolicy,
    creatorAuthoredMaxBps: 8999,
  },
  metaFetcher: env.SCREENING_FETCH_URI === "false" ? undefined : createMetaFetcher(),
  skipUriPrefix: env.SCREENING_SKIP_URI_PREFIX?.trim() || undefined,
  symbolReservationS: env.SCREENING_TTL_S ? Number(env.SCREENING_TTL_S) : 86_400,
  // Symbols that exist on chain come from the indexer's coin list, so uniqueness never rests on this process's memory.
  symbolSource: indexerUrl
    ? async () => {
        const res = await fetch(`${indexerUrl}/v1/coins`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`indexer /v1/coins HTTP ${res.status}`);
        return ((await res.json()) as { sym?: string; mint?: string }[]).filter((c) => c.sym && c.mint).map((c) => ({ symbol: String(c.sym).toUpperCase(), mint: String(c.mint) }));
      }
    : undefined,
  extraTerms: loadExtraTerms(env.SCREENING_EXTRA_TERMS_FILE),
  hostConcurrency: Number(env.HOST_CONCURRENCY ?? 1) || 1,
  // Screening results (digests, result hash, what was bound) survive a restart: the recheck route can still answer for a coin screened yesterday (P6-08).
  screeningFile: env.AGENTS_DATA_DIR?.trim() ? `${env.AGENTS_DATA_DIR.trim()}/screenings.jsonl` : undefined,
});

const port = Number(env.PORT ?? 8788);
// Studio coin screening (wallet-signed, public): AGENTS_STUDIO_ORIGINS is a comma list of page origins, or "*".
const studioOrigins = (env.AGENTS_STUDIO_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const aud = resolveStudioAudience(env, chainMode);
if (aud.error) {
  logger.log("error", aud.error, {});
  process.exit(1);
}
if (aud.warn) logger.log("warn", aud.warn, {});
const studioAudience = aud.audience;
const dataDir = env.AGENTS_DATA_DIR?.trim();
const server = createAgentsServer(runner, token, logger, {
  creatorFacts,
  mintStatus,
  aiStatus: () => gatewayClient.health(),
  origins: studioOrigins,
  trustProxy: env.STUDIO_TRUST_PROXY === "true",
  audience: studioAudience,
  replayFile: dataDir ? `${dataDir}/studio-replay.log` : undefined,
  textFile: dataDir ? `${dataDir}/texts.jsonl` : undefined,
  claimTtlS: env.SCREENING_TTL_S ? Number(env.SCREENING_TTL_S) : undefined,
});
// The feeder makes the agents act on their own: vault snapshots from chain, verdict requests from the indexer and the
// proof worker, host packs from the house runner. Off when none of its sources is configured.
const feeder = new EventFeeder(
  { indexerUrl, indexerToken: env.INDEXER_INTERNAL_TOKEN?.trim() || undefined, proofUrl: env.PROOF_WORKER_URL?.trim() || undefined, houseUrl: env.HOUSE_URL?.trim() || undefined, pollMs: Number(env.FEED_POLL_MS ?? 5000) || 5000, feedGraceMs: Number(env.FEED_GRACE_MS ?? 120000) || 120000, vaultMs: Number(env.FEED_VAULT_MS ?? 60000) || 60000, scanMs: Number(env.FEED_SCAN_MS ?? 120000) || 120000, stateDir: env.AGENTS_DATA_DIR?.trim() || undefined, trustIndexer: env.FEED_TRUST_INDEXER === "true" },
  {
    handle: (e) => runner.handle(e),
    chain: chainReader,
    logger,
    // Which frames the models see is chosen with the verdict key's signature over (call, committed root): unpredictable to the
    // creator, yet reproducible from the signature by anyone who audits it.
    frameLimits: () => gatewayClient.limits(),
    sampleSeed: (subject, root) => keys.verdict.sign(new TextEncoder().encode(`onair-frame-sample-v1|${subject}|${root}`)),
  },
);
if (!env.AGENTS_DATA_DIR?.trim()) logger.log("warn", "AGENTS_DATA_DIR is not set: the feeder cursor and seen set are in memory only and a restart re-reads recent events", {});
if (env.FEED_TRUST_INDEXER === "true") logger.log("warn", "FEED_TRUST_INDEXER=true: question text and house flag are NOT checked against the chain (development only)", {});
server.listen(port, env.HOST ?? "0.0.0.0", () => {
  logger.log("info", "agents listening", { port, chain: chainMode, signers: runner.signers(), devKeys: env.AGENT_DEV_KEYS === "true" });
});
if (env.FEEDER_ENABLED !== "false") feeder.start();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { feeder.stop(); server.close(() => process.exit(0)); });
