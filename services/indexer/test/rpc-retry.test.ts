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

describe("program errors in a CPI", () => {
  const client = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
  const calls = client.ids.onair_calls, core = client.ids.onair_core;
  const fromLogs = (logs: string[], raw?: unknown) => (client as any).fromLogs("transaction failed", logs, raw) as { program?: string; code?: number; errorName?: string; permanent: boolean };
  it("names the inner program's error (the AnchorError line), not the outer program's error with the same number", () => {
    const logs = [
      "Program ComputeBudget111111111111111111111111111111 invoke [1]",
      "Program ComputeBudget111111111111111111111111111111 success",
      `Program ${calls} invoke [1]`,
      "Program log: Instruction: ReleaseCallExposure",
      `Program ${core} invoke [2]`,
      "Program log: Instruction: ReleaseExposure",
      "Program log: AnchorError thrown in programs/onair_core/src/lib.rs:412. Error Code: DisputeOpen. Error Number: 6016. Error Message: A dispute against this creator is open.",
      `Program ${core} consumed 9000 of 380000 compute units`,
      `Program ${core} failed: custom program error: 0x1780`,
      `Program ${calls} consumed 21000 of 399850 compute units`,
      `Program ${calls} failed: custom program error: 0x1780`,
    ];
    expect(fromLogs(logs, { InstructionError: [1, { Custom: 6016 }] })).toMatchObject({ program: core, code: 6016, errorName: "DisputeOpen", permanent: true });
  });
  it("without an AnchorError line, the first failed line (the innermost program) decides", () => {
    const logs = [
      `Program ${calls} invoke [1]`,
      `Program ${core} invoke [2]`,
      `Program ${core} failed: custom program error: 0x1780`,
      `Program ${calls} failed: custom program error: 0x1780`,
    ];
    expect(fromLogs(logs)).toMatchObject({ program: core, code: 6016, errorName: "DisputeOpen" });
  });
  it("a top-level refusal is still read as before", () => {
    const logs = [
      `Program ${calls} invoke [1]`,
      "Program log: AnchorError occurred. Error Code: BadVerdict. Error Number: 6016. Error Message: x.",
      `Program ${calls} failed: custom program error: 0x1780`,
    ];
    expect(fromLogs(logs)).toMatchObject({ program: calls, code: 6016, errorName: "BadVerdict" });
  });
});
