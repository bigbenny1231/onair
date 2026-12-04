import { describe, expect, it, vi } from "vitest";
import { choosePlayer, isAppleWebKit, playLive, type HlsCtorLike, type LiveState, type VideoLike } from "./hlsPlayback";
import { hlsUrlFor, isHlsUrl } from "./hls";

const IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const ADDR = "3aDoXVVpFcmS5ApSEPZNnai4Q3d6RuRKxSghs78Q8Pn7";
const URL_ = `https://box.test/hls/${ADDR}/index.m3u8`;

function fakeVideo(native: boolean) {
  const listeners = new Map<string, Set<() => void>>();
  const v = {
    src: "",
    loads: 0,
    canPlayType: (t: string) => (native && t === "application/vnd.apple.mpegurl" ? "maybe" : ""),
    removeAttribute(n: string) { if (n === "src") v.src = ""; },
    load() { v.loads++; },
    addEventListener(t: string, fn: () => void) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t)!.add(fn); },
    removeEventListener(t: string, fn: () => void) { listeners.get(t)?.delete(fn); },
    fire(t: string) { for (const fn of [...(listeners.get(t) ?? [])]) fn(); },
    count(t: string) { return listeners.get(t)?.size ?? 0; },
  };
  return v as VideoLike & typeof v;
}

function fakeHls(supported = true) {
  const instances: { url?: string; media?: unknown; handlers: Map<string, (e: string, d: { fatal?: boolean }) => void>; destroyed: boolean; config?: Record<string, unknown> }[] = [];
  class Hls {
    static isSupported() { return supported; }
    static Events = { ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" };
    inst = { handlers: new Map(), destroyed: false } as (typeof instances)[number];
    constructor(config?: Record<string, unknown>) { this.inst.config = config; instances.push(this.inst); }
    loadSource(url: string) { this.inst.url = url; }
    attachMedia(m: unknown) { this.inst.media = m; }
    on(e: string, fn: (e: string, d: { fatal?: boolean }) => void) { this.inst.handlers.set(e, fn); }
    destroy() { this.inst.destroyed = true; }
  }
  return { Hls: Hls as unknown as HlsCtorLike, instances };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
/** A manual clock for the retry timer. */
function timers() {
  const q: { fn: () => void; ms: number }[] = [];
  return { q, setTimeout: (fn: () => void, ms: number) => { q.push({ fn, ms }); return q.length; }, clearTimeout: vi.fn(), run: () => q.shift()?.fn() };
}

describe("HLS URL of a creator stream", () => {
  it("is derived from the public stream address and the configured base; empty without either", () => {
    expect(hlsUrlFor(ADDR, "https://box.test/hls/")).toBe(URL_);
    expect(hlsUrlFor(ADDR, "https://box.test/hls")).toBe(URL_);
    expect(hlsUrlFor(ADDR, "")).toBe("");
    expect(hlsUrlFor(undefined, "https://box.test/hls")).toBe("");
    expect(hlsUrlFor("not-an-address", "https://box.test/hls")).toBe("");
    expect(isHlsUrl(URL_)).toBe(true);
    expect(isHlsUrl("/media/night-market.mp4")).toBe(false);
  });
});

describe("choosePlayer: native HLS on Safari/iOS, hls.js elsewhere (hls.js mocked)", () => {
  it("plays natively on iOS and macOS Safari without downloading hls.js", async () => {
    const loadHls = vi.fn(async () => fakeHls().Hls);
    expect(await choosePlayer(fakeVideo(true), { loadHls, userAgent: IOS })).toEqual({ kind: "native" });
    expect(await choosePlayer(fakeVideo(true), { loadHls, userAgent: MAC_SAFARI })).toEqual({ kind: "native" });
    expect(loadHls).not.toHaveBeenCalled();
    expect(isAppleWebKit(ANDROID_CHROME)).toBe(false);
  });
  it("uses hls.js on Chrome, even when Android Chrome answers canPlayType 'maybe'", async () => {
    const { Hls } = fakeHls();
    const loadHls = vi.fn(async () => Hls);
    expect(await choosePlayer(fakeVideo(false), { loadHls, userAgent: ANDROID_CHROME })).toMatchObject({ kind: "hlsjs" });
    expect(await choosePlayer(fakeVideo(true), { loadHls, userAgent: ANDROID_CHROME })).toMatchObject({ kind: "hlsjs" });
    expect(loadHls).toHaveBeenCalledTimes(2);
  });
  it("falls back to native when hls.js cannot run, and to nothing when neither can", async () => {
    const { Hls } = fakeHls(false);
    expect(await choosePlayer(fakeVideo(true), { loadHls: async () => Hls, userAgent: ANDROID_CHROME })).toEqual({ kind: "native" });
    expect(await choosePlayer(fakeVideo(false), { loadHls: async () => { throw new Error("chunk failed"); }, userAgent: ANDROID_CHROME })).toEqual({ kind: "none" });
  });
});

describe("playLive", () => {
  it("shows off air while the playlist 404s and tries again every few seconds; then attaches hls.js and goes live", async () => {
    const t = timers();
    const { Hls, instances } = fakeHls();
    let status = 404;
    const fetch = vi.fn(async () => ({ ok: status === 200, status }));
    const states: LiveState[] = [];
    const v = fakeVideo(false);
    const p = playLive(v, URL_, (s) => states.push(s), { loadHls: async () => Hls, fetch, userAgent: ANDROID_CHROME, retryMs: 3000, ...t });
    await tick();
    expect(states).toEqual(["loading", "off"]);
    expect(t.q[0]!.ms).toBe(3000);
    expect(instances).toHaveLength(0);
    status = 200;
    t.run();
    await tick(); await tick();
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({ url: URL_, media: v });
    expect(instances[0]!.config).toMatchObject({ lowLatencyMode: false });
    instances[0]!.handlers.get("hlsManifestParsed")!("hlsManifestParsed", {});
    expect(states.at(-1)).toBe("live");
    // the stream drops (fatal error): torn down, off air, retried
    instances[0]!.handlers.get("hlsError")!("hlsError", { fatal: false });
    expect(states.at(-1)).toBe("live");
    instances[0]!.handlers.get("hlsError")!("hlsError", { fatal: true });
    expect(instances[0]!.destroyed).toBe(true);
    expect(states.at(-1)).toBe("off");
    expect(t.q).toHaveLength(1);
    p.stop();
    expect(t.clearTimeout).toHaveBeenCalled();
  });

  it("plays natively on iOS: sets the video's src (no hls.js), live on metadata, retries on error, and detaches on stop", async () => {
    const t = timers();
    const loadHls = vi.fn(async () => fakeHls().Hls);
    const states: LiveState[] = [];
    const v = fakeVideo(true);
    const p = playLive(v, URL_, (s) => states.push(s), { loadHls, fetch: async () => ({ ok: true, status: 200 }), userAgent: IOS, ...t });
    await tick(); await tick();
    expect(v.src).toBe(URL_);
    expect(loadHls).not.toHaveBeenCalled();
    v.fire("loadedmetadata");
    expect(states.at(-1)).toBe("live");
    v.fire("error");
    expect(states.at(-1)).toBe("off");
    expect(v.src).toBe("");
    expect(v.count("error")).toBe(0);
    t.run();
    await tick(); await tick();
    expect(v.src).toBe(URL_);
    p.stop();
    expect(v.src).toBe("");
  });
});
