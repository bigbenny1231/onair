// A stand-in for an RPC that limits this address: getProgramAccounts answers HTTP 413 and websocket upgrades are refused (403);
// every other JSON-RPC call is passed to public devnet.
import http from "node:http";
const UP = "https://api.devnet.solana.com";
http.createServer(async (req, res) => {
  let body = ""; for await (const c of req) body += c;
  if (body.includes('"getProgramAccounts"')) { res.writeHead(413); return res.end("Request Entity Too Large"); }
  const r = await fetch(UP, { method: "POST", headers: { "content-type": "application/json" }, body });
  res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text());
}).on("upgrade", (_req, sock) => { sock.end("HTTP/1.1 403 Forbidden\r\n\r\n"); }).listen(8899, "127.0.0.1", () => console.log("limiting rpc on 8899"));
