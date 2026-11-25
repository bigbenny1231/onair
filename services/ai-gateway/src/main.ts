import { buildFromEnv } from "./app.js";
import { createGatewayServer, parseCallerTokens } from "./server.js";

let built: ReturnType<typeof buildFromEnv>;
try {
  built = buildFromEnv();
} catch (e) {
  console.error(JSON.stringify({ level: "error", msg: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
}
const { gateway, token, logger, dryRun, missing, release, attestor } = built;
if (attestor?.log.repairedTornLine) logger.log("warn", "attestation log: a torn last line (a crash during an append, never released) was cut off", {});
if (attestor?.log.archivedLegacy) logger.log("warn", "attestation log: the unchained log of the first release was set aside", { file: attestor.log.archivedLegacy });
if (attestor) logger.log("info", "headline attestation", { mode: attestor.local ? "local-deterministic (re-derivable)" : "cloud (not re-derivable: independent key required for Real streams)", logHead: attestor.head });
if (dryRun) logger.log("warn", "DRY RUN: every answer is canned stub output. Never post it on chain.", {});
if (!token && process.env.GATEWAY_ALLOW_NO_AUTH !== "true") {
  logger.log("error", "GATEWAY_TOKEN is required (set GATEWAY_ALLOW_NO_AUTH=true only for local development)");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "0.0.0.0";
const server = createGatewayServer({ gateway, token, logger, callers: parseCallerTokens(process.env.GATEWAY_CALLER_TOKENS) });
server.listen(port, host, () => {
  logger.log("info", "ai-gateway listening", {
    port,
    dryRun,
    capUsd: gateway.config.monthlyCapUsd,
    fingerprint: gateway.fingerprint().hash,
    notConfigured: missing,
  });
});
// Free local calls are written as one aggregate row per minute; push the finished minutes out even when traffic stops.
setInterval(() => { try { gateway.ledger.flushFree(); } catch { /* disk trouble never stops the gateway */ } }, 60_000).unref();
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    try { gateway.ledger.flushFree(true); } catch { /* nothing more to do */ }
    release();
    server.close(() => process.exit(0));
  });
}
