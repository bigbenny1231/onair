// The chain client's RPC transport retries a rate-limited (429) or briefly failing request, and returns other errors at once.
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { OnairClient } from "../src/chain/onair-client.ts";

let server: Server | undefined;
afterEach(() => server?.close());

async function rpc(statuses: number[]): Promise<{ url: string; calls: () => number }> {
  let n = 0;
  server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const status = statuses[n++] ?? 200;
      if (status !== 200) { res.writeHead(status, status === 429 ? { "retry-after": "0" } : {}); res.end("busy"); return; }
      const { id } = JSON.parse(b);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: 42 }));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server!.address() as { port: number }).port}`, calls: () => n };
}

describe("RPC transport retries", () => {
  it("a 429 and a 503 are retried until the request goes through", async () => {
    const s = await rpc([429, 429, 503]);
    const client = new OnairClient({ rpcUrl: s.url, rpcRetry: true });
    expect(Number(await client.rpc.getBlockHeight().send())).toBe(42);
    expect(s.calls()).toBe(4);
  });

  it("a 403 is not retried", async () => {
    const s = await rpc([403]);
    const client = new OnairClient({ rpcUrl: s.url, rpcRetry: true });
    await expect(client.rpc.getBlockHeight().send()).rejects.toThrow();
    expect(s.calls()).toBe(1);
  });

  it("without rpcRetry a 429 fails at once (services with their own retry loops)", async () => {
    const s = await rpc([429]);
    const client = new OnairClient({ rpcUrl: s.url });
    await expect(client.rpc.getBlockHeight().send()).rejects.toThrow();
    expect(s.calls()).toBe(1);
  });
});

describe("OnairClient.now()", () => {
  it("spaces its three clock reads (300 ms, then 600 ms) and falls back to the local clock", async () => {
    const client = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    const at: number[] = [];
    (client as unknown as { rpc: unknown }).rpc = { getSlot: () => ({ send: async () => { at.push(Date.now()); throw new Error("429"); } }), getBlockTime: () => ({ send: async () => 1 }) };
    const t = await client.now();
    expect(Math.abs(t - Date.now() / 1000)).toBeLessThan(2);
    expect(at).toHaveLength(3);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(290);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(590);
  });
});
