import { describe, expect, it } from "vitest";
import { HouseHub } from "../src/house.ts";

const mk = (token?: string) => new HouseHub({ feedUrl: "", httpUrl: "http://house:8090/", viewersToken: token, log: () => undefined });
const client = (channels: string[]) => ({ channels: new Set(channels) as never, send: () => undefined, buffered: () => 0 });

describe("viewer heartbeat to the house runner", () => {
  it("counts browsers per channel and posts them with the bearer token", async () => {
    const h = mk("tok");
    h.addClient(client(["botball", "hilo"]));
    h.addClient(client(["botball"]));
    expect(h.viewerCounts()).toEqual({ botball: 2, "engine-room": 0, hilo: 1 });
    const seen: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => (seen.push({ url, init }), { ok: true, status: 200 })) as unknown as typeof fetch;
    expect(await h.postViewers(f)).toBe(true);
    expect(seen[0]!.url).toBe("http://house:8090/viewers");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ channels: { botball: 2, "engine-room": 0, hilo: 1 } });
  });
  it("skips without a token, and when nobody is subscribed (after one trailing zero post)", async () => {
    let n = 0;
    const f = (async () => (n++, { ok: true, status: 200 })) as unknown as typeof fetch;
    expect(await mk().postViewers(f)).toBe(false);
    const h = mk("tok");
    expect(await h.postViewers(f)).toBe(false);
    const off = h.addClient(client(["hilo"]));
    expect(await h.postViewers(f)).toBe(true);
    off();
    expect(await h.postViewers(f)).toBe(true); // the room emptied: one all-zero post
    expect(await h.postViewers(f)).toBe(false);
    expect(n).toBe(2);
  });
});
