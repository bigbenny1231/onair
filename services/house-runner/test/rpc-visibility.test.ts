// /status visibility for a slow shared RPC: request and 429 counts, decoded simulation logs, and abandoned opens voided off the open lane.
import { describe, expect, it } from "vitest";
import { installRpcStats, rpcStats } from "../src/rpc-stats.ts";
import { explainRpcError } from "../src/solana-chain.ts";

describe("rpc stats", () => {
  it("counts only the RPC host's requests and its 429s", async () => {
    const calls: string[] = [];
    const f = { fetch: (async (u: string) => { calls.push(u); return new Response("", { status: u.includes("busy") ? 429 : 200 }); }) as unknown as typeof fetch };
    installRpcStats("https://rpc.example/?api-key=x", f);
    const before = rpcStats();
    await f.fetch("https://rpc.example/");
    await f.fetch("https://rpc.example/busy");
    await f.fetch("https://other.example/busy");
    const after = rpcStats();
    expect(after.requests - before.requests).toBe(2);
    expect(after.rateLimited - before.rateLimited).toBe(1);
    expect(calls.length).toBe(3);
  });
});

describe("explainRpcError", () => {
  it("turns a kit -32002 error into its code and last program log lines", () => {
    const ctx = new URLSearchParams({ __code: "-32002", logs: JSON.stringify(["Program X invoke [1]", "Program log: AnchorError occurred. Error Code: Unauthorized.", "Program X failed"]) }).toString();
    const m = `Solana error #-32002; Decode this error by running \`npx @solana/errors decode -- -32002 '${Buffer.from(ctx).toString("base64")}'\``;
    const out = explainRpcError(m);
    expect(out).toMatch(/^RPC error -32002: /);
    expect(out).toMatch(/Unauthorized/);
  });
  it("leaves other messages alone", () => {
    expect(explainRpcError("stream X does not exist")).toBe("stream X does not exist");
  });
});
