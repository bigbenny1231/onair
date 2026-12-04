import type { AddressInfo } from "node:net";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddressDecoder, address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createProofServer } from "../src/server.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { mediamtxIngress, rtmpIngress, STUDIO_DOMAIN, StudioSessions, type StudioWorker } from "../src/studio.js";
import { ProofWorker, type StreamSpec } from "../src/worker.js";
import { AsyncQueue } from "../src/sources/queue.js";
import type { CapturedFrame, FrameSource } from "../src/sources/types.js";
import { subject, tmp } from "./helpers.js";

const CORE = address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79");
const MTX = { rtspBase: "rtsp://mediamtx:8554", publicRtmp: "rtmp://203.0.113.5:1955", publicWhip: "https://box.test/whip", publicHls: "https://box.test/hls" };

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return { address: getAddressDecoder().decode(raw) as string, privateKey };
}
function signed(w: { address: string; privateKey: KeyObject }, action: string, payload: unknown, ts = Math.floor(Date.now() / 1000)) {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, authority: w.address, ts, payload });
  return { message, signature: sign(null, Buffer.from(message), w.privateKey).toString("hex") };
}
function fakeWorker() {
  const started: StreamSpec[] = [];
  const stopped: string[] = [];
  const worker: StudioWorker = {
    startStream: (s) => { started.push(s); return s; },
    stopStream: async (id) => { stopped.push(id); return true; },
    streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }),
    openCall: (c) => c,
  };
  return { worker, started, stopped };
}

describe("MediaMTX ingest: the session response", () => {
  it("hands OBS a server URL (key in the query, stream key empty), the phone a WHIP URL + token, viewers an HLS URL; the worker reads RTSP", async () => {
    const { worker, started } = fakeWorker();
    const sessions = new StudioSessions({ worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE });
    expect(sessions.config()).toMatchObject({ ingest: "mediamtx", whip: true });
    const w = wallet();
    const stream = await subject("mtx-shape");
    const r = await sessions.start(signed(w, "start_stream", { stream, mode: "play" })) as Record<string, unknown>;
    const key = r.streamKey as string;
    expect(key).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(r).toEqual({
      streamKey: key,
      ingestUrl: `rtmp://203.0.113.5:1955/${stream}?user=publisher&pass=${key}`,
      obs: { server: `rtmp://203.0.113.5:1955/${stream}?user=publisher&pass=${key}`, streamKey: "" },
      whipUrl: `https://box.test/whip/${stream}/whip`,
      whipToken: `publisher:${key}`,
      hlsUrl: `https://box.test/hls/${stream}/index.m3u8`,
      kind: "mediamtx",
      streamId: r.streamId,
    });
    expect(started[0]!.source).toEqual({ kind: "url", url: `rtsp://mediamtx:8554/${stream}`, retryMaxMs: 5000 });
    // the HLS URL is public and derivable from the stream address alone: it carries no secret
    expect(String(r.hlsUrl)).not.toContain(key);
    expect(String(r.whipUrl)).not.toContain(key);
  });

  it("config: PROOF_MEDIAMTX_RTSP switches the Studio to MediaMTX and needs the public RTMP server", () => {
    const base = { PROOF_STUDIO: "on", PROOF_DATA_DIR: "/tmp/x", PROOF_MEDIAMTX_RTSP: "rtsp://mediamtx:8554/", PROOF_PUBLIC_RTMP: "rtmp://1.2.3.4:1955", PROOF_PUBLIC_WHIP: "https://h/whip/", PROOF_PUBLIC_HLS: "https://h/hls" };
    const c = loadConfig(base);
    expect(c.studio!.ingest).toBe("mediamtx");
    expect(c.studio!.mediamtx).toMatchObject({ rtspBase: "rtsp://mediamtx:8554", publicRtmp: "rtmp://1.2.3.4:1955", publicWhip: "https://h/whip", publicHls: "https://h/hls" });
    expect(c.studio!.sessionFile).toBe("/tmp/x/studio-sessions.json");
    expect(() => loadConfig({ ...base, PROOF_PUBLIC_RTMP: "" })).toThrow(/PROOF_PUBLIC_RTMP/);
    // without it, the worker's own RTMP gate stays the ingest (the old path)
    expect(loadConfig({ PROOF_STUDIO: "on" }).studio).toMatchObject({ ingest: "rtmp", mediamtx: null });
  });

  it("kicks the publisher when the session ends", async () => {
    const kicked: string[] = [];
    const { worker } = fakeWorker();
    const sessions = new StudioSessions({ worker, ingress: mediamtxIngress({ ...MTX, api: { kickPublisher: async (p) => { kicked.push(p); } } }), feedKeys: [], coreProgram: CORE });
    const w = wallet();
    const stream = await subject("mtx-kick");
    const r = await sessions.start(signed(w, "start_stream", { stream, mode: "play" }));
    await sessions.stop(signed(w, "stop_stream", { streamKey: r.streamKey }));
    expect(kicked).toEqual([stream]);
  });
});

describe("POST /mediamtx/auth", () => {
  const { worker } = fakeWorker();
  const sessions = new StudioSessions({ worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE });
  const server = createProofServer({} as ProofWorker, new LocalDiskBlobStore(tmp()), "tok-123456", undefined, { studio: sessions });
  let base = "";
  const w = wallet();
  let stream = "";
  let key = "";
  const auth = (b: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(`${base}/mediamtx/auth`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ user: "", password: "", token: "", ip: "172.18.0.9", id: null, query: "", ...b }) }).then((r) => r.status);
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stream = await subject("mtx-auth");
    key = (await sessions.start(signed(w, "start_stream", { stream, mode: "play" }))).streamKey;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("allows a publish only to a live session's path with that session's key", async () => {
    // OBS over RTMP: user/pass in the query (MediaMTX also fills user/password)
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, query: `user=publisher&pass=${key}` })).toBe(200);
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, user: "publisher", password: key })).toBe(200);
    // the phone over WHIP: Bearer publisher:<key> (as user/password, or as the raw token)
    expect(await auth({ action: "publish", protocol: "webrtc", path: stream, token: `publisher:${key}` })).toBe(200);
    expect(await auth({ action: "publish", protocol: "webrtc", path: stream, user: "publisher", password: key })).toBe(200);
    // wrong or missing key, another path, a protocol creators do not use
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, query: `user=publisher&pass=${key}x` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtmp", path: await subject("mtx-other"), password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtsp", path: stream, password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "srt", path: stream, password: key })).toBe(401);
  });

  it("allows public reads over HLS and WebRTC and the worker's RTSP read; refuses RTMP reads, playback and the API", async () => {
    expect(await auth({ action: "read", protocol: "hls", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "webrtc", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "rtsp", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "rtmp", path: stream })).toBe(401);
    expect(await auth({ action: "playback", protocol: "", path: stream })).toBe(401);
    expect(await auth({ action: "api", protocol: "", path: "" })).toBe(401);
  });

  it("refuses anything that came through the public proxy", async () => {
    expect(await auth({ action: "read", protocol: "hls", path: stream }, { "x-forwarded-for": "198.51.100.7" })).toBe(403);
  });

  it("refuses the key once the session has ended", async () => {
    await sessions.stop(signed(w, "stop_stream", { streamKey: key }));
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, password: key })).toBe(401);
  });
});

describe("studio sessions survive a restart (studio-sessions.json)", () => {
  it("reloads a live MediaMTX session with the same key, restarts its frame source and keeps authorizing its publisher", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "studio-sessions.json");
    const a = fakeWorker();
    const before = new StudioSessions({ worker: a.worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, sessionFile });
    const w = wallet();
    const stream = await subject("mtx-persist");
    const r = await before.start(signed(w, "start_stream", { stream, mode: "play" }));
    expect(existsSync(sessionFile)).toBe(true);
    expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    await before.shutdown(); // process exit keeps the saved session
    expect(a.stopped).toEqual([r.streamId]);

    const b = fakeWorker();
    const after = new StudioSessions({ worker: b.worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, sessionFile });
    expect(await after.restore()).toBe(1);
    expect(b.started).toEqual([{ streamId: r.streamId, creator: a.started[0]!.creator, source: { kind: "url", url: `rtsp://mediamtx:8554/${stream}`, retryMaxMs: 5000 } }]);
    expect(after.info(r.streamKey)).toMatchObject({ streamId: r.streamId, stream });
    expect(after.authorizeMedia({ action: "publish", protocol: "rtmp", path: stream, password: r.streamKey })).toBe(true);
    // stop works on the restored session
    await after.stop(signed(w, "stop_stream", { streamKey: r.streamKey }));
    expect(JSON.parse(readFileSync(sessionFile, "utf8")).sessions).toEqual([]);
    expect(after.authorizeMedia({ action: "publish", protocol: "rtmp", path: stream, password: r.streamKey })).toBe(false);
  });

  it("a restored session's idle clocks restart at the restore (frame counters start again at 0)", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "s.json");
    let now = Date.now();
    const a = fakeWorker();
    const one = new StudioSessions({ worker: a.worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, sessionFile, now: () => now });
    const w = wallet();
    const r = await one.start(signed(w, "start_stream", { stream: await subject("mtx-idle"), mode: "play" }, Math.floor(now / 1000)));
    now += 10 * 60_000; // 10 minutes later the worker restarts (past the 3-minute no-frame limit counted from the start)
    const b = fakeWorker();
    const two = new StudioSessions({ worker: b.worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, sessionFile, now: () => now });
    expect(await two.restore()).toBe(1);
    expect(await two.sweep()).toBe(0);
    expect(two.info(r.streamKey)).toBeDefined();
    now += 4 * 60_000; // still no frame 4 minutes after the restore: closed
    expect(await two.sweep()).toBe(1);
  });

  it("drops sessions past their maximum age and broken rows; the RTMP gate reclaims the session's own port", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "s.json");
    const old = Date.now() - 13 * 3_600_000;
    const stream = await subject("rtmp-persist");
    const stream2 = await subject("rtmp-old");
    const w = wallet();
    writeFileSync(sessionFile, JSON.stringify({ v: 1, sessions: [
      { authority: w.address, stream, streamId: "studio-aaaaaa", creator: stream, streamKey: "keykeykeykeykey1", startedAt: Date.now() - 60_000, calls: 2, tier: "bonded", persist: { port: 19601 } },
      { authority: wallet().address, stream: stream2, streamId: "studio-bbbbbb", creator: stream2, streamKey: "keykeykeykeykey2", startedAt: old, calls: 0, tier: "bonded", persist: { port: 19600 } },
      { nonsense: true },
    ] }));
    const f = fakeWorker();
    const sessions = new StudioSessions({ worker: f.worker, ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://h:{port}/live", portBase: 19600, ports: 2 }), feedKeys: [], coreProgram: CORE, sessionFile });
    expect(await sessions.restore()).toBe(1);
    expect(f.started[0]).toMatchObject({ streamId: "studio-aaaaaa", source: { kind: "url", url: "rtmp://127.0.0.1:19601/live/keykeykeykeykey1", listen: true } });
    expect(JSON.parse(readFileSync(sessionFile, "utf8")).sessions.map((s: { streamId: string }) => s.streamId)).toEqual(["studio-aaaaaa"]);
  });
});

describe("worker: a URL source's restart back-off honours retryMaxMs", () => {
  it("retries a MediaMTX path that has no publisher yet at the capped interval, not doubling toward a minute", async () => {
    const dir = tmp();
    let made = 0;
    const failing = (): FrameSource => ({
      kind: "test",
      frames() { made++; const q = new AsyncQueue<CapturedFrame>(() => undefined); queueMicrotask(() => { q.fail(new Error("404 no one is publishing")); q.end(); }); return q; },
      async close() {},
    });
    const worker = new ProofWorker({ store: new LocalDiskBlobStore(dir), calls: new CallStore(dir), chain: new LoggingChainAdapter(), dataDir: dir, makeSource: failing, restartMs: 10 });
    worker.startStream({ streamId: "mtx-retry", source: { kind: "url", url: "rtsp://mediamtx:8554/x", retryMaxMs: 20 } });
    await new Promise((r) => setTimeout(r, 300));
    await worker.stopStream("mtx-retry");
    // 10, 20, 20, 20 ... ms: well over 8 tries in 300 ms (uncapped doubling would give about 5)
    expect(made).toBeGreaterThan(8);
  });
});
