import { afterEach, describe, expect, it } from "vitest";
import { forgetPlayBurner, playBurner, WalletManager } from "./wallet";
import { solanaConfig } from "./config";

const mem = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) } });
afterEach(() => mem.clear());

describe("Play burner persistence", () => {
  it("a reload gets the same key on devnet", async () => {
    const a = await playBurner("devnet"); const b = await playBurner("devnet");
    expect(b.address).toBe(a.address);
    forgetPlayBurner("devnet");
    expect((await playBurner("devnet")).address).not.toBe(a.address);
  });
  it("never stores a key on mainnet", async () => {
    await playBurner("mainnet");
    expect([...mem.keys()]).toEqual([]);
  });
  it("the devnet test wallet is kept across reloads by the wallet manager (Play and Real alike) until it is forgotten", async () => {
    const cfg = solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "devnet" });
    const a = new WalletManager(cfg, () => []);
    const first = await a.connect();
    expect(a.kind).toBe("burner");
    const b = new WalletManager(cfg, () => []); // a reload
    expect(await b.connect()).toBe(first);
    await b.disconnect(); forgetPlayBurner("devnet");
    expect(await new WalletManager(cfg, () => []).connect()).not.toBe(first);
  });
});
