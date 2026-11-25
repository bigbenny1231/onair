// Audit verify-house: OFF-HOUSE-KEEPERS-1 / -5 / -6 (keeper side). Each test asserts CORRECT behaviour.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { OnairClient } from "../src/chain/onair-client.ts";
import { Keeper } from "../src/keeper/keeper.ts";

const SYSTEM = "11111111111111111111111111111111";

class MockClient extends OnairClient {
  rawCalls = 0;
  accCalls = 0;
  poisoned = new Set<string>();
  calls: { address: string; data: any }[] = [];
  stream = { creator: "", is_house: true } as any;
  constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
  async fetchRaw(addr: string) {
    this.rawCalls++;
    if (this.poisoned.has(addr)) return { data: new Uint8Array(0), owner: SYSTEM, lamports: 890_880n };
    return null;
  }
  async accounts(_p: any, name: string): Promise<any> { return name === "Call" ? this.calls : []; }
  async account(p: any, addr: string, name?: string): Promise<any> {
    if (name === "Stream") return this.stream;
    this.accCalls++;
    return super.account(p, addr, name);
  }
}

async function setup(n: number, phase = 2) {
  const c = new MockClient();
  const creator = (await generateKeyPairSigner()).address;
  c.stream.creator = creator;
  const addrs: string[] = [];
  for (let i = 0; i < n; i++) addrs.push((await generateKeyPairSigner()).address);
  c.calls = addrs.map((a) => ({
    address: a,
    data: { phase, stream: creator, yes_pool: 0n, no_pool: 0n, rider_pool: 0n, lock_at: 0n, watch_ends_at: 0n, reveal_deadline: 0n },
  }));
  return { c, creator, addrs };
}

describe("OFF-HOUSE-KEEPERS-1: system-owned account at a Verdict PDA", () => {
  it("keeper.runOnce does not throw when one call's verdict PDA is pre-funded by System", async () => {
    const { c, creator, addrs } = await setup(2, 1);
    c.poisoned.add(await c.verdictAddress(addrs[0]!, creator));
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => 1_000 });
    await expect(k.runOnce()).resolves.toBeDefined();
  });
  it("later (healthy) calls are still visited after a poisoned one", async () => {
    // Locked calls (a settled call with no pot needs no verdict read at all, see OFF-HOUSE-KEEPERS-5).
    const { c, creator, addrs } = await setup(2, 1);
    c.poisoned.add(await c.verdictAddress(addrs[0]!, creator));
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => 1_000 });
    await k.runOnce().catch(() => undefined);
    expect(c.rawCalls).toBeGreaterThanOrEqual(2); // verdict read for both calls
  });
});

describe("OFF-HOUSE-KEEPERS-5: per-pass cost", () => {
  it("does not do one verdict RPC per SETTLED call", async () => {
    const { c } = await setup(200);
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => 1_000 });
    await k.runOnce();
    expect(c.rawCalls).toBeLessThan(20); // O(open+locked), not O(all)
  });
});

describe("OFF-HOUSE-KEEPERS-6: clock", () => {
  it("OnairClient.now() survives getBlockTime throwing once", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    let n = 0;
    (c as any).rpc = {
      getSlot: () => ({ send: async () => 5n }),
      getBlockTime: () => ({ send: async () => { if (n++ === 0) throw new Error("Block not available for slot 5"); return 1234n; } }),
    };
    await expect(c.now()).resolves.toBe(1234);
  });
  it("runOnce isolates phases: a throwing calls() does not starve verdicts()", async () => {
    const { c } = await setup(1);
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => 1_000 });
    let verdictsRan = false;
    (k as any).calls = async () => { throw new Error("boom"); };
    (k as any).verdicts = async () => { verdictsRan = true; return []; };
    await k.runOnce().catch(() => undefined);
    expect(verdictsRan).toBe(true);
  });
});
