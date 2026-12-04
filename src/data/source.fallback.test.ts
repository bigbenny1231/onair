import { describe, expect, it } from "vitest";
import { pickSource, probeIndexer, retryDelay, retryUntilUp } from "./source";

const reply = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;

describe("probeIndexer", () => {
  it("is true when /healthz answers 2xx", async () => {
    let asked = "";
    const f = (async (u: string) => { asked = String(u); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    await expect(probeIndexer("https://idx.example/api/", f)).resolves.toBe(true);
    expect(asked).toBe("https://idx.example/api/healthz");
  });
  it("is false on a 500", async () => {
    await expect(probeIndexer("https://idx.example/api", reply(500))).resolves.toBe(false);
  });
  it("is false when the request throws", async () => {
    const f = (async () => { throw new TypeError("Failed to fetch"); }) as unknown as typeof fetch;
    await expect(probeIndexer("https://idx.example/api", f)).resolves.toBe(false);
  });
  it("is false on timeout, even when fetch ignores the abort", async () => {
    const hang = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    await expect(probeIndexer("https://idx.example/api", hang, 20)).resolves.toBe(false);
  });
  it("is false on timeout when fetch honours the abort", async () => {
    const f = ((_u: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as unknown as typeof fetch;
    await expect(probeIndexer("https://idx.example/api", f, 20)).resolves.toBe(false);
  });
  it("is false for an empty url", async () => {
    await expect(probeIndexer(undefined, reply(200))).resolves.toBe(false);
    await expect(probeIndexer("", reply(200))).resolves.toBe(false);
  });
});

describe("pickSource", () => {
  const url = "https://idx.example/api";
  it("is mock when the build did not ask for solana, whatever the probe says", () => {
    expect(pickSource(false, url, true)).toBe("mock");
    expect(pickSource(false, undefined, undefined)).toBe("mock");
  });
  it("is solana when the indexer is up", () => {
    expect(pickSource(true, url, true)).toBe("solana");
  });
  it("is mock when the indexer is down (a build that may fall back)", () => {
    expect(pickSource(true, url, false)).toBe("mock");
  });
  it("a devnet build stays solana when the indexer is down: no silent demo data", () => {
    expect(pickSource(true, url, false, true)).toBe("solana");
  });
  it("is solana with no indexer url (nothing to probe)", () => {
    expect(pickSource(true, undefined, undefined)).toBe("solana");
    expect(pickSource(true, "", undefined)).toBe("solana");
  });
});

describe("retryUntilUp", () => {
  it("keeps asking with a growing wait until the server answers, then says up", async () => {
    const waits: number[] = []; const states: string[] = [];
    let n = 0;
    await retryUntilUp(async () => ++n >= 4, (st) => states.push(st), async (ms) => { waits.push(ms); });
    expect(waits).toEqual([2000, 4000, 8000, 16000]);
    expect(states).toEqual(["up"]);
    expect(retryDelay(10)).toBe(30_000);
  });
});
