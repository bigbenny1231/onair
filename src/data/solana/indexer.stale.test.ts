import { describe, expect, it } from "vitest";
import { Indexer } from "./indexer";

describe("Indexer stale answers", () => {
  const body = (v: unknown) => ({ ok: true, status: 200, json: async () => v });
  it("keeps the last good answer on 5xx and on a network error", async () => {
    let mode: "ok" | "500" | "net" | "404" = "ok";
    const ix = new Indexer("https://x/api", async () => {
      if (mode === "net") throw new Error("offline");
      if (mode === "500") return { ok: false, status: 503, json: async () => ({}) };
      if (mode === "404") return { ok: false, status: 404, json: async () => ({}) };
      return body([{ id: "a" }]);
    });
    expect(await ix.markets()).toEqual([{ id: "a" }]);
    mode = "500"; expect(await ix.markets()).toEqual([{ id: "a" }]);
    mode = "net"; expect(await ix.markets()).toEqual([{ id: "a" }]);
    mode = "404"; expect(await ix.markets()).toBeUndefined();
  });
  it("a hung request ends by its timeout signal and does not freeze the path", async () => {
    let n = 0; let sig: AbortSignal | undefined;
    const ix = new Indexer("https://x/api", (_u, init) => { n++; sig = init?.signal ?? undefined; return n === 1 ? new Promise((_r, rej) => sig?.addEventListener("abort", () => rej(new Error("aborted")))) : Promise.resolve(body([1])); });
    expect(sig).toBeUndefined();
    void ix.perps();
    expect(sig).toBeInstanceOf(AbortSignal);
    await new Promise((r) => setTimeout(r, 10));
    expect(n).toBe(1);
  });
});
