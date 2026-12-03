/**
 * HTTP front of the devnet fee faucet (faucet.ts). POST /faucet {"wallet": "<address>"} -> {"ok": true, "lamports", "signature"}
 * or 4xx {"error"}. GET /healthz. Behind Caddy at /faucet (the client address comes from X-Forwarded-For, set by Caddy).
 *   SOLANA_RPC_URL     devnet RPC (the genesis hash is checked at start: devnet only)
 *   FAUCET_KEYPAIR     the funded keypair file that pays the grants
 *   FAUCET_CORS_ORIGIN the web app's origin
 *   PORT               default 8796
 */
import { createServer } from "node:http";
import { address, AccountRole, type Instruction } from "@solana/kit";
import { loadKeypairFile, OnairClient, SYSTEM_PROGRAM, u64le } from "../chain/onair-client.ts";
import { FaucetBook } from "./faucet.ts";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const env = process.env;
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const rpcUrl = env.SOLANA_RPC_URL;
const keyFile = env.FAUCET_KEYPAIR;
if (!rpcUrl || !keyFile) throw new Error("SOLANA_RPC_URL and FAUCET_KEYPAIR are required");
const client = new OnairClient({ rpcUrl, commitment: "confirmed", pollMs: 1000, rpcRetry: true });
const genesis = String(await client.rpc.getGenesisHash().send());
if (genesis !== DEVNET_GENESIS) throw new Error(`the faucet runs on devnet only (genesis ${genesis})`);
const payer = await loadKeypairFile(keyFile);
const book = new FaucetBook();
const origin = env.FAUCET_CORS_ORIGIN ?? "";
const port = Number(env.PORT ?? 8796);

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...(origin ? { "access-control-allow-origin": origin, vary: "origin" } : {}) });
    res.end(text);
  };
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && path === "/healthz") return send(200, { ok: true });
  if (req.method === "OPTIONS" && path === "/faucet") {
    res.writeHead(204, { ...(origin ? { "access-control-allow-origin": origin } : {}), "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
    return res.end();
  }
  if (req.method !== "POST" || path !== "/faucet") return send(404, { error: "not found" });
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 1024) return send(413, { error: "body too large" }); }
  let wallet: unknown;
  try { wallet = (JSON.parse(raw) as { wallet?: unknown }).wallet; } catch { return send(400, { error: "send JSON {\"wallet\": \"<address>\"}" }); }
  const no = book.precheck(wallet, ip);
  if (no) return send(429, { error: no });
  const w = wallet as string;
  // Recorded before any await, so concurrent requests cannot all pass the checks; released again when no grant is sent.
  book.record(w, ip);
  try {
    const bal = BigInt((await client.rpc.getBalance(address(w)).send()).value);
    const full = book.balanceCheck(bal);
    if (full) { book.release(w, ip); return send(409, { error: full }); }
  } catch { book.release(w, ip); return send(502, { error: "could not read the wallet balance; try again" }); }
  try {
    const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(book.grant), 4);
    const ix = { programAddress: SYSTEM_PROGRAM, accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: address(w), role: AccountRole.WRITABLE }], data } as Instruction;
    const r = await client.send([ix], { payer });
    log("granted", { wallet: w, lamports: String(book.grant), signature: r.signature });
    return send(200, { ok: true, lamports: String(book.grant), signature: r.signature });
  } catch (e) {
    book.release(w, ip);
    log("grant failed", { wallet: w, error: String((e as Error)?.message ?? e).slice(0, 300) });
    return send(502, { error: "the transfer did not go through; try again" });
  }
});
server.listen(port, "0.0.0.0", () => log("faucet listening", { port, payer: payer.address }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => server.close(() => process.exit(0)));
