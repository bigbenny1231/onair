/** House runner entry: `node src/main.ts` (Node 22.18+ runs the TypeScript directly). */
import { loadConfig, stopDrainMs } from "./config.ts";
import { installProcessGuards } from "./feed-server.ts";
import { ChainClock } from "./infra.ts";
import { HouseRunner } from "./runner.ts";
import { installRpcStats } from "./rpc-stats.ts";

const cfg = loadConfig();
if (cfg.chainAdapter === "solana" && process.env.SOLANA_RPC_URL) installRpcStats(process.env.SOLANA_RPC_URL);
// RT-D-1: one bad request must not kill the process (every crash voids the open window and loses its in-memory secret).
installProcessGuards((m) => console.error(`${new Date().toISOString()} ${m}`));
let clock: ChainClock | undefined;
if (cfg.clock === "chain") {
  // Clock sysvar: slot u64, epoch_start_timestamp i64, epoch u64, leader_schedule_epoch u64, unix_timestamp i64
  const rpc = process.env.SOLANA_RPC_URL!;
  const readUnixSecs = async () => {
    const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: ["SysvarC1ock11111111111111111111111111111111", { encoding: "base64", commitment: "processed" }] }) });
    const j = (await r.json()) as { result?: { value?: { data: [string, string] } } };
    const data = Buffer.from(j.result?.value?.data[0] ?? "", "base64");
    if (data.length < 40) throw new Error("no Clock sysvar");
    return Number(data.readBigInt64LE(32));
  };
  clock = new ChainClock(readUnixSecs);
  await clock.calibrate();
  setInterval(() => void clock!.sample().catch(() => undefined), 500).unref();
  console.log(`${new Date().toISOString()} HOUSE_CLOCK=chain: following the local validator's clock (offset ${Math.round(clock.offsetMs)} ms)`);
}
const runner = new HouseRunner(cfg, clock ? { clock } : {});
await runner.init();

const shutdown = async (code: number) => {
  await runner.stop().catch(() => undefined);
  process.exit(code);
};
runner.run((e) => {
  runner.log(`fatal: ${e.message}; exiting so the watchdog resumes from the last committed window`);
  void shutdown(1);
});
// A stop (SIGTERM from a deploy, Ctrl-C) drains first: no new window opens and the open ones settle, for at most STOP_DRAIN_MS.
// A second signal stops at once.
const drainCap = stopDrainMs(process.env.STOP_DRAIN_MS);
let stopping = false;
const onStop = () => {
  if (stopping) return void shutdown(0);
  stopping = true;
  runner.log(`stop requested: draining the open windows for up to ${drainCap} ms`);
  void runner.drainAndStop(drainCap).catch(() => undefined).then(() => process.exit(0));
};
process.on("SIGINT", onStop);
process.on("SIGTERM", onStop);
