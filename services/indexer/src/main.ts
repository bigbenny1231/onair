/** Onair indexer: ingests the seven programs into Postgres and serves the REST + WebSocket API. */
import { createApi } from "./api.ts";
import { OnairClient } from "./chain/onair-client.ts";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { Ingestor } from "./ingest.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

const cfg = loadConfig();
const db = new Db(cfg.databaseUrl);
const applied = await db.migrate();
if (applied.length) log("migrations applied", { applied });
const client = new OnairClient({ rpcUrl: cfg.rpcUrl, commitment: "confirmed", programIds: cfg.programIds });
const ingestor = new Ingestor({ db, client, wsUrl: cfg.wsUrl, log, backfillLimit: cfg.backfillLimit, finalityMs: cfg.finalityMs });
const { server } = createApi({ db, ingestor, adminToken: cfg.adminToken, corsOrigin: cfg.corsOrigin, log });
server.listen(cfg.port, cfg.host, () => log("indexer listening", { port: cfg.port, rpc: cfg.rpcUrl.replace(/\/\/[^@/]*@/, "//") }));
await ingestor.start();
log("ingester running");

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await ingestor.stop();
    server.close();
    await db.close();
    process.exit(0);
  });
}
