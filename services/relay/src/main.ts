/** Onair relay: house feed fan-out, Bridge feeds and room chat on one port (see server.ts for the routes). */
import { BridgeHub } from "./bridge.ts";
import { CallFeed } from "./calls.ts";
import { ChatHub } from "./chat.ts";
import { loadConfig } from "./config.ts";
import { HouseHub } from "./house.ts";
import { SettleStore } from "./settle-store.ts";
import { IndexerClient } from "./indexer.ts";
import { GatewayModerator, LoggingModerator } from "./moderation.ts";
import { createRelayServer } from "./server.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

// A bug or a hostile request must cost one request, not the process (and with it every Bridge, chat and house socket).
process.on("uncaughtException", (e) => log("uncaughtException (kept serving)", { error: String((e as Error)?.stack ?? e).slice(0, 2000) }));
process.on("unhandledRejection", (e) => log("unhandledRejection (kept serving)", { error: String((e as Error)?.stack ?? e).slice(0, 2000) }));

const cfg = loadConfig();
const indexer = new IndexerClient(cfg.indexerUrl, cfg.indexerAdminToken, fetch, 15_000, cfg.indexerInternalToken);
const moderator =
  cfg.moderation === "gateway" && cfg.gatewayUrl
    ? new GatewayModerator({ url: cfg.gatewayUrl, token: cfg.gatewayToken, deadlineMs: cfg.moderationDeadlineMs, onError: cfg.moderationOnError, log })
    : new LoggingModerator(log);
if (cfg.moderation === "gateway" && !cfg.gatewayUrl) log("WARNING: moderation is gateway but GATEWAY_URL is empty, so chat lines are only logged (set RELAY_MODERATION=logging to silence this in development)");
if (!cfg.archivePath) log("WARNING: RELAY_ARCHIVE_FILE is empty: the house dispute archive is kept in memory only and is lost on restart");
if (!cfg.settleQueuePath) log("WARNING: RELAY_SETTLE_QUEUE is empty: Bridge settles waiting for the chain are kept in memory only and are lost on restart");
if (!cfg.settleToken) log("RELAY_SETTLE_TOKEN is empty: no settler can connect, Bridge settles will wait unacknowledged");
const origin = cfg.publicOrigin || `ws://localhost:${cfg.port}`;
if (!cfg.publicOrigin) log("WARNING: RELAY_PUBLIC_ORIGIN is empty: chat sign-ins are bound to " + origin + " (development only; set it to the public wss:// origin the web app dials)");
const chat = new ChatHub({ origin, moderator, indexer, burst: cfg.chatBurst, refillMs: cfg.chatRefillMs, maxLen: cfg.chatMaxLen, log });
const house = new HouseHub({
  feedUrl: cfg.houseFeedUrl,
  httpUrl: cfg.houseHttpUrl,
  viewersToken: cfg.houseViewersToken,
  archivePath: cfg.archivePath || undefined,
  archiveMaxWindows: cfg.archiveMaxWindows,
  archiveMaxTotalBytes: cfg.archiveMaxTotalBytes,
  archiveRetentionMs: cfg.archiveRetentionMs,
  log,
  onQuestion: (hash, text) => void indexer.putQuestion(hash, text).then((ok) => ok && log("question text published", { hash: hash.slice(0, 12) })),
});
const bridge = new BridgeHub({ allowFixtureKey: cfg.allowFixtureKey, indexer, rooms: chat, proofProgramId: cfg.proofProgramId, settleUrl: cfg.settleUrl, settleToken: cfg.settleToken, store: new SettleStore(cfg.settleQueuePath, { maxPending: cfg.maxPendingSettles, maxPendingPerKey: cfg.maxPendingSettlesPerKey, maxPendingBytes: cfg.maxPendingSettleBytes, maxPendingBytesPerKey: cfg.maxPendingSettleBytesPerKey }), maxSessionBytes: cfg.maxSessionBytes, maxTotalBytes: cfg.maxTotalBytes, log });
const calls = new CallFeed({ indexer, rooms: chat, log });
const server = createRelayServer({ house, chat, bridge, calls, settleToken: cfg.settleToken, corsOrigin: cfg.corsOrigin, maxSocketsPerIp: cfg.maxSocketsPerIp, log });

server.listen(cfg.port, cfg.host, () =>
  log("relay listening", { port: cfg.port, house: cfg.houseFeedUrl || null, indexer: cfg.indexerUrl || null, moderation: moderator instanceof GatewayModerator ? "gateway" : "logging" }),
);
house.start();
calls.start();
bridge.start();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    house.stop();
    calls.stop();
    bridge.stop();
    server.close();
    process.exit(0);
  });
}
