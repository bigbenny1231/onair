// Rehearsal only: stands in for the indexer's admin API so seed-meta.mjs can run; prints what it was asked to write.
import { createServer } from "node:http";
createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    if (req.method === "POST") { const items = JSON.parse(body).items; console.log(JSON.stringify(items.filter((i) => i.kind === "market"))); }
    res.setHeader("content-type", "application/json"); res.end(req.method === "POST" ? "{}" : JSON.stringify({ streams: [] }));
  });
}).listen(Number(process.env.PORT), "127.0.0.1");
