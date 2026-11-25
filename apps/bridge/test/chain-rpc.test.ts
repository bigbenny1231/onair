import { sha256 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";
import { describe, expect, it } from "vitest";
import { DEFAULT_CHAIN_PROGRAMS, sdkCallChain } from "../src/chain.ts";

const disc = (n: string) => sha256(new TextEncoder().encode(`account:${n}`)).subarray(0, 8);
const key = (n: number) => new Uint8Array(32).fill(n);
const addr = (n: number) => base58.encode(key(n));

function call(): Uint8Array {
  const d = new Uint8Array(290); // longer than the layout the reader needs: appended fields must not matter
  d.set(disc("Call"), 0); d.set(key(1), 8); d.set(key(3), 48);
  const v = new DataView(d.buffer);
  v.setBigInt64(89, 1_000n, true); v.setBigInt64(97, 1_010n, true); v.setBigInt64(105, 1_040n, true);
  d[242] = 0;
  return d;
}
function stream(): Uint8Array {
  const d = new Uint8Array(160);
  d.set(disc("Stream"), 0); d.set(key(9), 8); d.set(key(2), 40); d.set(key(8), 72); d[112] = 1; d[113] = 0;
  return d;
}
function creator(): Uint8Array {
  const d = new Uint8Array(100);
  d.set(disc("Creator"), 0); d.set(key(9), 8); d.set(key(7), 40);
  return d;
}

function rpc(accounts: Record<string, { owner: string; data: Uint8Array } | null>): typeof fetch {
  return (async (_u: unknown, init: { body: string }) => {
    const [a] = JSON.parse(init.body).params as [string];
    const acc = accounts[a] ?? null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: acc && { owner: acc.owner, data: [Buffer.from(acc.data).toString("base64"), "base64"] } } }));
  }) as unknown as typeof fetch;
}

describe("sdkCallChain over plain RPC", () => {
  const P = DEFAULT_CHAIN_PROGRAMS;
  const good = { [addr(5)]: { owner: P.calls, data: call() }, [addr(1)]: { owner: P.calls, data: stream() }, [addr(2)]: { owner: P.core, data: creator() } };
  // the Call at addr(5) names stream addr(1)
  it("decodes the call, its stream and the creator's feed key", async () => {
    const c = await sdkCallChain("http://x", {}, rpc(good)).readCall(addr(5));
    expect(c).toEqual({ stream: addr(1), mode: 1, isHouse: false, feedKey: addr(7), questionHash: "03".repeat(32), lockAt: 1000, watchStartsAt: 1010, watchEndsAt: 1040, outcome: 0 });
  });
  it("null for a missing call; refuses a wrong owner program or a wrong account type", async () => {
    expect(await sdkCallChain("http://x", {}, rpc({})).readCall(addr(5))).toBeNull();
    await expect(sdkCallChain("http://x", {}, rpc({ ...good, [addr(5)]: { owner: P.core, data: call() } })).readCall(addr(5))).rejects.toThrow(/owned by/);
    await expect(sdkCallChain("http://x", {}, rpc({ ...good, [addr(5)]: { owner: P.calls, data: stream() } })).readCall(addr(5))).rejects.toThrow(/not a Call/);
  });
});
