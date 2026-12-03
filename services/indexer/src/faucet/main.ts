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
import { FaucetBook, limitsFromEnv } from "./faucet.ts";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const env = process.env;
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const rpcUrl = env.SOLANA_RPC_URL;
const keyFile = env.FAUCET_KEYPAIR;
if (!rpcUrl || !keyFile) throw new Error("SOLANA_RPC_URL and FAUCET_KEYPAIR are required");
const client = new OnairClient({ rpcUrl, commitment: "confirmed", pollMs: 1000, rpcRetry: true });
const payer = await loadKeypairFile(keyFile);
// The cluster check runs in the background with backoff (the public devnet RPC rate limits a busy address); until it has passed,
// POST /faucet answers 503. Any cluster other than devnet stops the process.
let devnetChecked = false;
void (async () => {
  for (let wait = 2000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      const genesis = String(await client.rpc.getGenesisHash().send());
      if (genesis !== DEVNET_GENESIS) { log("not devnet: stopping", { genesis }); process.exit(1); }
      devnetChecked = true; log("devnet confirmed"); return;
    } catch (e) { log("cluster check failed; retrying", { error: String((e as Error)?.message ?? e).slice(0, 160), inMs: wait }); }
    await new Promise((r) => setTimeout(r, wait));
  }
})();
const book = new FaucetBook(limitsFromEnv(env));
// FAUCET_WATCH="keeper:<addr>,settler:<addr>,...": public addresses whose devnet SOL balance GET /faucet/status reports (read at most once a minute),
// so a service wallet running dry shows on one URL before its service stops. Addresses only; no key is read.
const watch = (env.FAUCET_WATCH ?? "").split(",").map((p) => p.split(":").map((x) => x.trim())).filter(([n, a]) => n && a && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) as [string, string][];
let watchCache: { at: number; body: Record<string, unknown> } | null = null;
async function statusBody(): Promise<Record<string, unknown>> {
  if (watchCache && Date.now() - watchCache.at < 60_000) return watchCache.body;
  const sol = async (a: string) => { try { return Number((await client.rpc.getBalance(address(a)).send()).value) / 1e9; } catch { return null; } };
  const balances: Record<string, number | null> = { faucet: await sol(payer.address) };
  for (const [n, a] of watch) balances[n] = await sol(a);
  const body = { ok: true, devnetChecked, ...book.status, balancesSol: balances, at: new Date().toISOString() };
  watchCache = { at: Date.now(), body };
  return body;
}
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
  if (req.method === "GET" && path === "/faucet/status") return send(200, await statusBody());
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
  if (!devnetChecked) return send(503, { error: "the faucet is starting; try again in a minute" });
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
