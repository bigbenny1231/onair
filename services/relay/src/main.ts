/** Onair relay: house feed fan-out, Bridge feeds and room chat on one port (see server.ts for the routes). */
import { BridgeHub } from "./bridge.ts";
import { CallFeed } from "./calls.ts";
import { ChatHub } from "./chat.ts";
import { loadConfig } from "./config.ts";
import { HouseHub } from "./house.ts";
import { IndexerClient } from "./indexer.ts";
import { GatewayModerator, LoggingModerator } from "./moderation.ts";
import { createRelayServer } from "./server.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

const cfg = loadConfig();
const indexer = new IndexerClient(cfg.indexerUrl, cfg.indexerAdminToken);
const moderator =
  cfg.moderation === "gateway" && cfg.gatewayUrl
    ? new GatewayModerator({ url: cfg.gatewayUrl, token: cfg.gatewayToken, deadlineMs: cfg.moderationDeadlineMs, onError: cfg.moderationOnError, log })
    : new LoggingModerator(log);
if (cfg.moderation === "gateway" && !cfg.gatewayUrl) log("RELAY_MODERATION=gateway but GATEWAY_URL is empty: logging moderation");
const chat = new ChatHub({ moderator, indexer, burst: cfg.chatBurst, refillMs: cfg.chatRefillMs, maxLen: cfg.chatMaxLen, log });
const house = new HouseHub({
  feedUrl: cfg.houseFeedUrl,
  httpUrl: cfg.houseHttpUrl,
  log,
  onQuestion: (hash, text) => void indexer.putQuestion(hash, text).then((ok) => ok && log("question text published", { hash: hash.slice(0, 12) })),
});
const bridge = new BridgeHub({ indexer, rooms: chat, proofProgramId: cfg.proofProgramId, settleUrl: cfg.settleUrl, settleToken: cfg.settleToken, log });
const calls = new CallFeed({ indexer, rooms: chat, log });
const server = createRelayServer({ house, chat, bridge, calls, settleToken: cfg.settleToken, corsOrigin: cfg.corsOrigin, maxSocketsPerIp: cfg.maxSocketsPerIp, log });

server.listen(cfg.port, cfg.host, () =>
  log("relay listening", { port: cfg.port, house: cfg.houseFeedUrl || null, indexer: cfg.indexerUrl || null, moderation: moderator instanceof GatewayModerator ? "gateway" : "logging" }),
);
house.start();
calls.start();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    house.stop();
    calls.stop();
    server.close();
    process.exit(0);
  });
}
