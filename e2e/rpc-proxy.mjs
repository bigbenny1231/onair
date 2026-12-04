#!/usr/bin/env node
/**
 * Test-only RPC front for the local validator, for the containers of the e2e run (.github/workflows/e2e.yml).
 *
 *   node e2e/rpc-proxy.mjs <listen host> <http port> <ws port> [upstream http port] [upstream ws port]
 *
 * Forwards JSON-RPC over HTTP to 127.0.0.1:8899 and the websocket port byte for byte to 127.0.0.1:8900. One answer is changed:
 * getGenesisHash returns devnet's genesis hash. The RPC gate and the fee faucet refuse to start on any cluster but devnet (a guard
 * that keeps a mainnet key from ever being spent there); this local validator stands in for devnet, so they run unchanged against it.
 * Only the containers use this front; the setup scripts and the test's own chain checks talk to the validator directly.
 */
import http from "node:http";
import net from "node:net";

const [host = "0.0.0.0", httpPort = "18899", wsPort = "18900", upHttp = "8899", upWs = "8900"] = process.argv.slice(2);
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const genesis = (m) => m && typeof m === "object" && m.method === "getGenesisHash";
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    let msg;
    try { msg = JSON.parse(body.toString()); } catch { /* not JSON: forwarded as is */ }
    if (genesis(msg) || (Array.isArray(msg) && msg.length && msg.every(genesis))) {
      const one = (m) => ({ jsonrpc: "2.0", id: m.id ?? null, result: DEVNET_GENESIS });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(msg) ? msg.map(one) : one(msg)));
      return;
    }
    const up = http.request({ host: "127.0.0.1", port: Number(upHttp), method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${upHttp}` } }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    up.end(body);
  });
}).listen(Number(httpPort), host, () => console.log(`rpc front on ${host}:${httpPort} -> 127.0.0.1:${upHttp}`));

net.createServer((c) => {
  const u = net.connect(Number(upWs), "127.0.0.1");
  c.pipe(u).pipe(c);
  c.on("error", () => u.destroy());
  u.on("error", () => c.destroy());
}).listen(Number(wsPort), host, () => console.log(`ws front on ${host}:${wsPort} -> 127.0.0.1:${upWs}`));
