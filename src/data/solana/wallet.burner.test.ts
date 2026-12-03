import { afterEach, describe, expect, it } from "vitest";
import { forgetPlayBurner, playBurner } from "./wallet";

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
});
