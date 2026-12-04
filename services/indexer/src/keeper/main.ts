/**
 * Keeper process: KEEPER_KEYPAIR signs; one pass every KEEPER_INTERVAL_MS, and perp mark pokes every KEEPER_POKE_MS
 * (default 2000, 0 turns them off), each also sent through KEEPER_POKE_RPC_URL when set (a private RPC; its URL is never logged).
 * The key is never logged.
 */
import { createSolanaRpc } from "@solana/kit";
import { loadKeypairFile, OnairClient, type ProgramIds } from "../chain/onair-client.ts";
import { Keeper, runKeeper, runPokes } from "./keeper.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const env = process.env;
process.on("uncaughtException", (e) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: "uncaughtException (kept running)", error: String((e as Error)?.stack ?? e).slice(0, 2000) })));
process.on("unhandledRejection", (e) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: "unhandledRejection (kept running)", error: String((e as Error)?.stack ?? e).slice(0, 2000) })));
const rpcUrl = env.SOLANA_RPC_URL;
const keyFile = env.KEEPER_KEYPAIR;
if (!rpcUrl || !keyFile) throw new Error("SOLANA_RPC_URL and KEEPER_KEYPAIR are required");
const client = new OnairClient({ rpcUrl, commitment: "confirmed", programIds: env.ONAIR_PROGRAM_IDS ? (JSON.parse(env.ONAIR_PROGRAM_IDS) as ProgramIds) : undefined });
const signer = await loadKeypairFile(keyFile);
// A second RPC for perp pokes only (the box's private devnet RPC); ignored when unset, not a URL, or the same as SOLANA_RPC_URL.
const pokeRpcUrl = ((u) => (u && /^https?:\/\//.test(u) && u !== rpcUrl ? u : undefined))(env.KEEPER_POKE_RPC_URL?.trim());
const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const keeper = new Keeper({
  client, signer, log,
  priorityMicroLamports: num(env.KEEPER_PRIORITY_MICROLAMPORTS, 0),
  rebroadcastMs: num(env.KEEPER_REBROADCAST_MS, 2000),
  concurrency: num(env.KEEPER_CONCURRENCY, 4),
  closeBudget: num(env.KEEPER_CLOSE_BUDGET, 25),
  closeEveryPasses: num(env.KEEPER_CLOSE_EVERY_PASSES, 15),
  slowEveryPasses: num(env.KEEPER_SLOW_EVERY, 1),
  withdrawBatch: num(env.KEEPER_WITHDRAW_BATCH, 5),
  // Accounts of each kind read in full per closeouts pass (a rotating cursor over the rest). On a shared public RPC keep it small.
  closeScan: num(env.KEEPER_CLOSE_SCAN, 200),
  // One poke per perp about this often (a trade needs a landed sample at least every 5 s over the last 15 s).
  pokeEverySecs: Math.max(1, num(env.KEEPER_POKE_MS, 2000) / 1000),
  pokeRpcs: pokeRpcUrl ? [createSolanaRpc(pokeRpcUrl)] : [],
});
const ac = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ac.abort());
log("keeper running", { signer: signer.address, everyMs: Number(env.KEEPER_INTERVAL_MS ?? 2000), pokeRpc: pokeRpcUrl ? "private" : "none" });
const pokeMs = num(env.KEEPER_POKE_MS, 2000);
await Promise.all([runKeeper(keeper, Number(env.KEEPER_INTERVAL_MS ?? 2000), ac.signal, log), pokeMs > 0 ? runPokes(keeper, pokeMs, ac.signal, log) : Promise.resolve()]);
