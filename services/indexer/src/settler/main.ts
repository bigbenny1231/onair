/**
 * Settler process: connects to the relay's /settlers socket and puts each Bridge settle on chain (see settler.ts).
 *
 *   SOLANA_RPC_URL        RPC endpoint (required)
 *   SETTLER_KEYPAIR       Solana keypair file of the FEE PAYER (default /keys/settler.json). It signs only as fee payer
 *                         and pays the Verdict account's rent; it holds no authority over anything else.
 *   RELAY_WS_URL          relay settlers socket (default ws://relay:8795/settlers)
 *   RELAY_SETTLE_TOKEN    bearer token for it (required, same value as the relay's)
 *   ONAIR_PROGRAM_IDS     JSON program id overrides, as everywhere
 *   SETTLER_INTERVAL_MS   pass period (default 1000)
 *   SETTLER_DAILY_PER_CREATOR     verdicts one creator may have landed per UTC day (default 200; 0 = unlimited)
 *   SETTLER_DATA_DIR      directory for budget.json, the per-creator daily counters (default /data; they survive a restart)
 *   SETTLER_MIN_BALANCE_LAMPORTS  payer floor: below it settles WAIT (never rejected) and an ALERT is logged (default 20000000)
 */
import { address } from "@solana/kit";
import WebSocket from "ws";
import { loadKeypairFile, OnairClient, type ProgramIds } from "../chain/onair-client.ts";
import { dataDirProblem, runSettler, Settler, type Report, type SettleMsg } from "./settler.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const env = process.env;
process.on("uncaughtException", (e) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: "uncaughtException (kept running)", error: String((e as Error)?.stack ?? e).slice(0, 2000) })));
process.on("unhandledRejection", (e) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: "unhandledRejection (kept running)", error: String((e as Error)?.stack ?? e).slice(0, 2000) })));
const rpcUrl = env.SOLANA_RPC_URL;
const token = env.RELAY_SETTLE_TOKEN;
if (!rpcUrl || !token) throw new Error("SOLANA_RPC_URL and RELAY_SETTLE_TOKEN are required");
const relayUrl = env.RELAY_WS_URL ?? "ws://relay:8795/settlers";
const client = new OnairClient({ rpcUrl, commitment: "confirmed", programIds: env.ONAIR_PROGRAM_IDS ? (JSON.parse(env.ONAIR_PROGRAM_IDS) as ProgramIds) : undefined });
const payer = await loadKeypairFile(env.SETTLER_KEYPAIR ?? "/keys/settler.json");

let ws: WebSocket | null = null;
const outbox: Report[] = [];
const send = (r: Report) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(r));
  else outbox.push(r); // sent when the relay is back; the relay also re-sends anything it has not heard about
};
const dataDir = env.SETTLER_DATA_DIR ?? "/data";
const dirProblem = dataDirProblem(dataDir);
if (dirProblem) {
  // Fail loudly once and stop: a settler that cannot persist its daily budget would reset every creator's counter on each restart.
  log("ERROR: the settler data directory is not writable; refusing to start", { dataDir, error: dirProblem });
  process.exit(1);
}
const settler = new Settler({
  client,
  payer,
  report: send,
  log,
  dailyPerCreator: Number(env.SETTLER_DAILY_PER_CREATOR ?? 200),
  dataDir,
  minBalanceLamports: BigInt(env.SETTLER_MIN_BALANCE_LAMPORTS ?? 20_000_000),
});
const ac = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (ac.abort(), ws?.terminate()));

function connect(backoff = 1000): void {
  if (ac.signal.aborted) return;
  const s = new WebSocket(relayUrl, { headers: { authorization: `Bearer ${token}` } });
  ws = s;
  s.on("open", () => {
    log("connected to the relay", { url: relayUrl });
    backoff = 1000;
    for (const r of outbox.splice(0)) s.send(JSON.stringify(r));
  });
  s.on("message", (raw) => {
    try {
      const m = JSON.parse(String(raw)) as SettleMsg | { type: string };
      if (m.type === "settle") settler.accept(m as SettleMsg);
      else if (m.type === "error") log("relay error", { message: (m as { message?: string }).message });
    } catch (e) {
      log("bad message from the relay", { error: String(e) });
    }
  });
  s.on("close", () => {
    if (ws === s) ws = null;
    setTimeout(() => connect(Math.min(15_000, backoff * 2)), backoff).unref();
  });
  s.on("error", () => s.terminate());
}

async function checkBalance(): Promise<void> {
  try {
    const { value } = await client.rpc.getBalance(address(payer.address), { commitment: "confirmed" }).send();
    if (value < BigInt(env.SETTLER_MIN_BALANCE_LAMPORTS ?? 20_000_000)) log("ALERT: settler payer balance is below the floor; settles wait until it is funded", { payer: payer.address, lamports: Number(value) });
  } catch {
    /* RPC trouble is reported by the settles themselves */
  }
}

log("settler running", { payer: payer.address, relay: relayUrl });
connect();
await checkBalance();
const balanceTimer = setInterval(checkBalance, 300_000);
balanceTimer.unref();
await runSettler(settler, Number(env.SETTLER_INTERVAL_MS ?? 1000), ac.signal, log);
clearInterval(balanceTimer);
