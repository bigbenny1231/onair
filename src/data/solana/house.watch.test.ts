import { afterEach, describe, expect, it, vi } from "vitest";
import { solanaHouse } from "./house";

afterEach(() => vi.useRealTimers());
describe("house watch", () => {
  it("pings /watch on open and every 60 s, and turns the runner's status into a note", async () => {
    vi.useFakeTimers();
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(u);
      if (u.endsWith("/status")) return { ok: true, json: async () => ({ status: [{ channel: "hilo", paused: { reason: "waiting for viewers" }, warmingUp: false }, { channel: "botball", paused: { reason: "house keeper out of SOL" } }] }) };
      return { ok: true, json: async () => ({}) };
    }) as unknown as typeof fetch;
    const h = solanaHouse({ liveUrl: "https://x/live/", port: {} as never, indexer: {} as never, cluster: "devnet", resolve: () => undefined, fetch: f });
    const stop = h.watch!("hilo");
    await vi.advanceTimersByTimeAsync(10);
    expect(urls[0]).toBe("https://x/live/watch?channel=hilo");
    expect(h.note!("hilo")).toBe("Starting up, first call in a few seconds");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(urls.filter((u) => u.includes("/watch")).length).toBe(2);
    stop();
    const stop2 = h.watch!("botball"); await vi.advanceTimersByTimeAsync(10); stop2();
    expect(h.note!("botball")).toBe("Paused: house wallet is being topped up");
  });
  it("ignores errors", async () => {
    const h = solanaHouse({ liveUrl: "https://x/live", port: {} as never, indexer: {} as never, cluster: "devnet", resolve: () => undefined, fetch: (async () => { throw new Error("down"); }) as never });
    const stop = h.watch!("hilo"); await new Promise((r) => setTimeout(r, 5)); stop();
    expect(h.note!("hilo")).toBeUndefined();
  });
});
