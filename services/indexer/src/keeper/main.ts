/** Keeper process: KEEPER_KEYPAIR signs; one pass every KEEPER_INTERVAL_MS. The key is never logged. */
import { loadKeypairFile, OnairClient, type ProgramIds } from "../chain/onair-client.ts";
import { Keeper, runKeeper } from "./keeper.ts";

const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const env = process.env;
const rpcUrl = env.SOLANA_RPC_URL;
const keyFile = env.KEEPER_KEYPAIR;
if (!rpcUrl || !keyFile) throw new Error("SOLANA_RPC_URL and KEEPER_KEYPAIR are required");
const client = new OnairClient({ rpcUrl, commitment: "confirmed", programIds: env.ONAIR_PROGRAM_IDS ? (JSON.parse(env.ONAIR_PROGRAM_IDS) as ProgramIds) : undefined });
const signer = await loadKeypairFile(keyFile);
const keeper = new Keeper({ client, signer, log });
const ac = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => ac.abort());
log("keeper running", { signer: signer.address, everyMs: Number(env.KEEPER_INTERVAL_MS ?? 2000) });
await runKeeper(keeper, Number(env.KEEPER_INTERVAL_MS ?? 2000), ac.signal, log);
