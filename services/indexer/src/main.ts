/** Onair indexer: ingests the seven programs into Postgres and serves the REST + WebSocket API. */
import { createApi } from "./api.ts";
import { address, createSolanaRpc } from "@solana/kit";
import { OnairClient, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "./chain/onair-client.ts";
import { defaultWsUrl, loadConfig, redactUrl } from "./config.ts";
import { Db } from "./db.ts";
import { Ingestor } from "./ingest.ts";
import { readPoolFees } from "./pool-fees.ts";
import { CoinStats, rpcCoinChain } from "./coin-stats.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

// A bug or a hostile request must cost one request, not the process (RT-D-1).
process.on("uncaughtException", (e) => log("uncaughtException (kept serving)", { error: String((e as Error)?.stack ?? e).slice(0, 2000) }));
process.on("unhandledRejection", (e) => log("unhandledRejection (kept serving)", { error: String((e as Error)?.stack ?? e).slice(0, 2000) }));

const cfg = loadConfig();
const db = new Db(cfg.databaseUrl);
const applied = await db.migrate();
if (applied.length) log("migrations applied", { applied });
const client = new OnairClient({ rpcUrl: cfg.rpcUrl, commitment: "confirmed", programIds: cfg.programIds, rpcRetry: true });
// The public devnet RPC refuses big snapshots from a busy address: a private RPC (when set) answers those, and only those.
const snapshotRpc = cfg.snapshotRpcUrl ? createSolanaRpc(cfg.snapshotRpcUrl) : undefined;
if (cfg.snapshotRpcUrl) log("account snapshot fallback rpc", { rpc: redactUrl(cfg.snapshotRpcUrl) });
// The same private RPC's websocket takes over the subscriptions only if the main websocket keeps failing (it bills by data volume).
const fallbackWsUrl = cfg.snapshotRpcUrl ? defaultWsUrl(cfg.snapshotRpcUrl) : undefined;
const ingestor = new Ingestor({ db, client, wsUrl: cfg.wsUrl, log, backfillLimit: cfg.backfillLimit, finalityMs: cfg.finalityMs, snapshotRpc, fallbackWsUrl });
/** Non-zero token mints of a wallet across both token programs (chat holder badges). */
async function heldMints(wallet: string): Promise<string[]> {
  const out: string[] = [];
  for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const { value } = await client.rpc.getTokenAccountsByOwner(address(wallet), { programId }, { encoding: "jsonParsed" }).send();
    for (const a of value) {
      const info = (a.account.data as unknown as { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string } } } }).parsed?.info;
      if (info?.mint && info.tokenAmount?.amount && info.tokenAmount.amount !== "0") out.push(info.mint);
    }
  }
  return out;
}
const { server } = createApi({ db, ingestor, adminToken: cfg.adminToken, internalToken: cfg.internalToken, poolFees: (pools) => readPoolFees(client, pools), corsOrigin: cfg.corsOrigin, log, heldMints, wsMaxPerIp: cfg.wsMaxPerIp, trustProxy: cfg.trustProxy, followsPublic: cfg.followsPublic, followSessionTtlS: cfg.followSessionTtlS, limits: cfg.limits, creatorMetaPerMin: cfg.creatorMetaPerMin, coinMetaBase: cfg.coinMetaBase, screeningResultsUrl: cfg.screeningResultsUrl });
server.listen(cfg.port, cfg.host, () => log("indexer listening", { port: cfg.port, rpc: redactUrl(cfg.rpcUrl) }));
await ingestor.start();
log("ingester running");
// Show Coin holders, top holders, price samples and the 24 h change, read off the chain (src/coin-stats.ts).
const coinStatsStop = new AbortController();
// The holder count lists a coin's token accounts, which the public devnet RPC refuses for the token programs: a private RPC
// (INDEXER_COIN_STATS_RPC_URL) is used for these reads when one is set.
const coinRpc = cfg.coinStatsRpcUrl ? createSolanaRpc(cfg.coinStatsRpcUrl) : client.rpc;
if (cfg.coinStatsRpcUrl) log("coin stats rpc", { rpc: redactUrl(cfg.coinStatsRpcUrl) });
const coinStats = new CoinStats({ db, chain: rpcCoinChain(coinRpc as never), log, everyMs: cfg.coinStatsMs, sampleEverySecs: cfg.coinSampleSecs });
ingestor.on("event", (e) => coinStats.noteEvent(e));
const coinStatsDone = cfg.coinStatsMs > 0 ? coinStats.run(coinStatsStop.signal) : Promise.resolve();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    coinStatsStop.abort();
    await ingestor.stop();
    server.close();
    await coinStatsDone; // the pass in flight finishes its writes before the pool closes
    await db.close();
    process.exit(0);
  });
}
