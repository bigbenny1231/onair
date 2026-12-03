import { describe, expect, it } from "vitest";
import { address, generateKeyPairSigner } from "@solana/kit";
import { OnairClient, OnairTxError, PENDING_COPY, createRetryingRpc } from "../src/client";

const ix = { programAddress: address("11111111111111111111111111111111"), accounts: [], data: new Uint8Array([1]) };
const rate = () => Object.assign(new Error("Solana error #8100002"), { context: { statusCode: 429 } });

function fake(over: Record<string, unknown>) {
  const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 1 });
  const rpc = {
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: 100n } }) }),
    sendTransaction: () => ({ send: async () => "sig" }),
    getBlockHeight: () => ({ send: async () => 10n }),
    ...over,
  };
  (c as unknown as { rpc: unknown }).rpc = rpc;
  return c;
}

describe("send keeps polling through RPC trouble after the transaction was sent", () => {
  it("a 429 in the status poll does not fail a landed send", async () => {
    let n = 0;
    const c = fake({
      getSignatureStatuses: () => ({ send: async () => { if (n++ < 3) throw rate(); return { value: [{ confirmationStatus: "confirmed", err: null, slot: 5n }] }; } }),
      getTransaction: () => ({ send: async () => { throw rate(); } }),
    });
    const r = await c.send([ix], await generateKeyPairSigner(), { timeoutMs: 5000 });
    expect(r.slot).toBe(5n);
    expect(r.logs).toEqual([]);
  });
  it("an unconfirmed send ends with the check-positions copy and the signature", async () => {
    const c = fake({
      getSignatureStatuses: () => ({ send: async () => { throw rate(); } }),
      getBlockHeight: () => ({ send: async () => 1000n }),
    });
    const e = await c.send([ix], await generateKeyPairSigner(), { timeoutMs: 20 }).catch((x) => x);
    expect(e).toBeInstanceOf(OnairTxError);
    expect(e.message).toContain(PENDING_COPY);
    expect(e.signature).toBeTruthy();
    expect(e.code).toBe("NotConfirmed");
  });
});

describe("retrying transport", () => {
  it("retries a read on 429 but never resends a sendTransaction", async () => {
    const calls: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init: { body?: string }) => {
      const method = JSON.parse(String(init.body)).method as string;
      calls.push(method);
      if (calls.length <= 2 || method === "sendTransaction") return new Response("slow down", { status: 429 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 7 }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
      const rpc = createRetryingRpc("http://127.0.0.1:1", 4);
      expect(await rpc.getSlot().send()).toBe(7n);
      expect(calls.filter((m) => m === "getSlot").length).toBe(3);
      calls.length = 0;
      await expect(rpc.sendTransaction("AAAA" as never, { encoding: "base64" }).send()).rejects.toBeTruthy();
      expect(calls).toEqual(["sendTransaction"]);
    } finally { globalThis.fetch = orig; }
  }, 15000);
});
