import { afterEach, describe, expect, it, vi } from "vitest";

// solana mode: a creator stream is on air from what actually runs (its video, an open or recent call), not always as in the mock layer
vi.mock("./source", async (orig) => ({ ...(await orig<typeof import("./source")>()), DATA_SOURCE: "solana" }));

const { onAirNow, readLive, VIDEO_SEEN_MS } = await import("./index");
const { gradeForCategory } = await import("./dynamic");

const ADDR = "HoMbi5QDC5sqT4PVsqyz7YjVBhyCxyzghXgL22MDNwR2";
const url = `https://box.example/hls/${ADDR}/index.m3u8`;

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("a creator streaming video with no call open is on air", () => {
  it("on air while MediaMTX lists the stream's playlist, off air again once it stops answering", async () => {
    const t0 = Date.now();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("#EXTM3U\n#EXT-X-VERSION:9\n", { status: 200 })));
    const s = { id: "me-vid1", kind: "creator" as const, video: url };
    expect(onAirNow(s, t0)).toBe(false);
    await readLive(s);
    expect(onAirNow(s, Date.now())).toBe(true);
    // the reading goes stale: off air unless read again
    expect(onAirNow(s, Date.now() + VIDEO_SEEN_MS + 1)).toBe(false);
  });
  it("a 404 (no video coming in), an error page or a failed fetch is not on air", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("404 page not found", { status: 404 })));
    const a = { id: "me-vid2", kind: "creator" as const, video: url };
    await readLive(a);
    expect(onAirNow(a)).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>oops</html>", { status: 200 })));
    const b = { id: "me-vid3", kind: "creator" as const, video: url };
    await readLive(b);
    expect(onAirNow(b)).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network"); }));
    const c = { id: "me-vid4", kind: "creator" as const, video: url };
    await readLive(c);
    expect(onAirNow(c)).toBe(false);
  });
  it("only a creator stream with an HLS playlist is read (no fetch for a house channel or a sample loop)", async () => {
    const f = vi.fn(async () => new Response("#EXTM3U\n", { status: 200 }));
    vi.stubGlobal("fetch", f);
    await readLive({ id: "house-x", kind: "house", video: url });
    await readLive({ id: "me-loop", kind: "creator", video: "/media/loop.mp4" });
    await readLive({ id: "me-none", kind: "creator", video: "" });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("a creator stream with no grade on file", () => {
  it("is proven the way its category is: camera streams by Proof of Moment, never shown as a signed game feed", () => {
    expect(gradeForCategory("IRL")).toBe("M");
    expect(gradeForCategory("Music")).toBe("M");
    expect(gradeForCategory(undefined)).toBe("M");
    expect(gradeForCategory("Game Shows")).toBe("C");
    expect(gradeForCategory("Gaming")).toBe("F");
  });
});
