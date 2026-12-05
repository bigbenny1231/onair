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
import { mediamtxApi, mediamtxIngress, rtmpIngress, STUDIO_DOMAIN, StudioSessions, type MediaMtxApi, type StudioWorker } from "../src/studio.js";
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
      // the phone publishes to the hidden path src/<address>, whose Opus audio MediaMTX's FFmpeg re-encodes to AAC on <address>
      whipUrl: `https://box.test/whip/src/${stream}/whip`,
      whipToken: `publisher:${key}`,
      hlsUrl: `https://box.test/hls/${stream}/index.m3u8`,
      kind: "mediamtx",
      streamId: r.streamId,
    });
    expect(started[0]!.source).toEqual({ kind: "url", url: `rtsp://mediamtx:8554/${stream}`, retryMaxMs: 2000 });
    // the HLS URL is public and derivable from the stream address alone: it carries no secret
    expect(String(r.hlsUrl)).not.toContain(key);
    expect(String(r.whipUrl)).not.toContain(key);
  });

  it("config: PROOF_MEDIAMTX_RTSP switches the Studio to MediaMTX and needs the public RTMP server", () => {
    const base = { PROOF_STUDIO: "on", PROOF_DATA_DIR: "/tmp/x", PROOF_MEDIAMTX_RTSP: "rtsp://mediamtx:8554/", PROOF_PUBLIC_RTMP: "rtmp://1.2.3.4:1955", PROOF_PUBLIC_WHIP: "https://h/whip/", PROOF_PUBLIC_HLS: "https://h/hls", PROOF_MEDIAMTX_TRANSCODER_PASS: "transcoder-pass-0123456789" };
    const c = loadConfig(base);
    expect(c.studio!.ingest).toBe("mediamtx");
    expect(c.studio!.mediamtx).toMatchObject({ rtspBase: "rtsp://mediamtx:8554", publicRtmp: "rtmp://1.2.3.4:1955", publicWhip: "https://h/whip", publicHls: "https://h/hls", transcoderPass: "transcoder-pass-0123456789" });
    expect(c.studio!.sessionFile).toBe("/tmp/x/studio-sessions.json");
    expect(() => loadConfig({ ...base, PROOF_PUBLIC_RTMP: "" })).toThrow(/PROOF_PUBLIC_RTMP/);
    // a phone's publish reaches viewers only through the AAC transcoder, so WHIP needs its password (and a long one)
    expect(() => loadConfig({ ...base, PROOF_MEDIAMTX_TRANSCODER_PASS: "" })).toThrow(/PROOF_MEDIAMTX_TRANSCODER_PASS/);
    expect(() => loadConfig({ ...base, PROOF_MEDIAMTX_TRANSCODER_PASS: "short" })).toThrow(/at least 16/);
    // RTMP only (no WHIP): no transcoder, no password needed
    expect(loadConfig({ ...base, PROOF_PUBLIC_WHIP: "", PROOF_MEDIAMTX_TRANSCODER_PASS: "" }).studio!.mediamtx).toMatchObject({ publicWhip: undefined, transcoderPass: undefined });
    // without it, the worker's own RTMP gate stays the ingest (the old path)
    expect(loadConfig({ PROOF_STUDIO: "on" }).studio).toMatchObject({ ingest: "rtmp", mediamtx: null });
  });

  it("kicks the publishers of both of the session's paths when it ends (the phone's src/<address> first, then <address>)", async () => {
    const kicked: string[] = [];
    const { worker } = fakeWorker();
    const sessions = new StudioSessions({ worker, ingress: mediamtxIngress({ ...MTX, api: { kickPublisher: async (p) => { kicked.push(p); } } }), feedKeys: [], coreProgram: CORE });
    const w = wallet();
    const stream = await subject("mtx-kick");
    const r = await sessions.start(signed(w, "start_stream", { stream, mode: "play" }));
    await sessions.stop(signed(w, "stop_stream", { streamKey: r.streamKey }));
    expect(kicked).toEqual([`src/${stream}`, stream]);
  });
});

describe("MediaMTX control API client", () => {
  it("sends Basic worker:<pass>, kicks the path's publisher, lists publishing paths, and surfaces refusals", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    let status = 200;
    const fake = (async (url: string, init: RequestInit = {}) => {
      const auth = new Headers(init.headers).get("authorization");
      calls.push({ url, method: init.method ?? "GET", auth });
      if (url.includes("/v3/paths/get/")) return new Response(JSON.stringify({ source: { type: "rtmpConn", id: "c-1" } }), { status });
      if (url.includes("/v3/paths/list")) return new Response(JSON.stringify({ items: [{ name: "A", ready: true, source: { type: "rtmpConn" } }, { name: "B", ready: false, source: null }, { name: "C", ready: false, source: { type: "webRTCSession" } }] }), { status });
      return new Response("", { status });
    }) as unknown as typeof fetch;
    const api = mediamtxApi("http://mediamtx:9997", "the-api-pass-0123456789", fake);
    await api.kickPublisher("Path1");
    expect(calls.map((c) => [c.method, c.url])).toEqual([["GET", "http://mediamtx:9997/v3/paths/get/Path1"], ["POST", "http://mediamtx:9997/v3/rtmpconns/kick/c-1"]]);
    expect(calls.every((c) => c.auth === `Basic ${Buffer.from("worker:the-api-pass-0123456789").toString("base64")}`)).toBe(true);
    expect(await api.listPublishing!()).toEqual(["A", "C"]);
    expect(await api.listSources!()).toEqual([{ path: "A", type: "rtmpConn" }, { path: "C", type: "webRTCSession" }]);
    status = 404;
    await expect(api.kickPublisher("Gone")).resolves.toBeUndefined();
    status = 401;
    await expect(api.kickPublisher("Path1")).rejects.toThrow(/401/);
    await expect(api.listPublishing!()).rejects.toThrow(/401/);
  });
});

describe("MediaMTX: publishers without a session are kicked", () => {
  function fakeApi(publishing: string[] = [], fail = false) {
    const kicked: string[] = [];
    const api: MediaMtxApi = {
      kickPublisher: async (p) => { if (fail) throw new Error("MediaMTX API paths/get answered 500"); kicked.push(p); },
      listPublishing: async () => publishing,
    };
    return { api, kicked };
  }

  it("restore() kicks the paths of rows it does not restore (too old, unrestorable), never a path a restored session holds", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "s.json");
    const live = await subject("orph-live");
    const old = await subject("orph-old");
    writeFileSync(sessionFile, JSON.stringify({ v: 1, sessions: [
      { authority: wallet().address, stream: live, streamId: "studio-live01", creator: live, streamKey: "keykeykeykeykeyA", startedAt: Date.now() - 60_000, calls: 0, tier: "bonded", persist: {} },
      { authority: wallet().address, stream: old, streamId: "studio-old001", creator: old, streamKey: "keykeykeykeykeyB", startedAt: Date.now() - 13 * 3_600_000, calls: 0, tier: "bonded", persist: {} },
      // a second row for the live path (another wallet): skipped, but its path belongs to the restored session, so nothing is kicked for it
      { authority: wallet().address, stream: live, streamId: "studio-dup001", creator: live, streamKey: "keykeykeykeykeyC", startedAt: Date.now() - 30_000, calls: 0, tier: "bonded", persist: {} },
      // a path that is not base58: the MediaMTX ingress cannot rebuild it
      { authority: wallet().address, stream: "not-a-path", streamId: "studio-bad001", creator: live, streamKey: "keykeykeykeykeyD", startedAt: Date.now() - 30_000, calls: 0, tier: "bonded", persist: {} },
    ] }));
    const { api, kicked } = fakeApi();
    const sessions = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress({ ...MTX, api }), feedKeys: [], coreProgram: CORE, sessionFile });
    expect(await sessions.restore()).toBe(1);
    // both paths of each stream that was not restored (the phone's src/ path too); none of the live stream's
    expect(kicked.sort()).toEqual([old, `src/${old}`, "not-a-path", "src/not-a-path"].sort());
  });

  it("the idle sweep kicks every publishing path with no live session (a corrupt sessions file, a kick that failed earlier)", async () => {
    const dir = tmp();
    const sessionFile = join(dir, "s.json");
    writeFileSync(sessionFile, "{ not json");
    const mine = await subject("orph-mine");
    const stray = await subject("orph-stray");
    const phone = await subject("orph-phone");
    // a live session's phone path (src/<mine>) is the session's; a phone path with no session is an orphan like any other
    const { api, kicked } = fakeApi([mine, `src/${mine}`, stray, `src/${phone}`]);
    const warns: string[] = [];
    const sessions = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress({ ...MTX, api }), feedKeys: [], coreProgram: CORE, sessionFile, log: (l, m) => { if (l === "warn") warns.push(m); } });
    expect(await sessions.restore()).toBe(0);
    expect(warns.some((m) => /unreadable/.test(m))).toBe(true);
    await sessions.start(signed(wallet(), "start_stream", { stream: mine, mode: "play" }));
    expect(kicked).toEqual([]); // a start does not wait on the orphan check
    expect(await sessions.sweep()).toBe(0);
    // a bare address is kicked on both of its paths; a src/ path alone
    expect(kicked).toEqual([`src/${stray}`, stray, `src/${phone}`]);
  });

  it("end() does not kick a path that a newer session took meanwhile, and logs a kick that failed", async () => {
    const stream = await subject("orph-race");
    const kicked: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = fakeWorker();
    let hold = false;
    const worker: StudioWorker = { ...f.worker, stopStream: async (id) => { if (hold) await gate; f.stopped.push(id); return true; } };
    const sessions = new StudioSessions({ worker, ingress: mediamtxIngress({ ...MTX, api: { kickPublisher: async (p) => { kicked.push(p); } } }), feedKeys: [], coreProgram: CORE });
    const owner = wallet();
    const operator = wallet();
    const a = await sessions.start(signed(owner, "start_stream", { stream, mode: "play" }));
    hold = true;
    const stopping = sessions.stop(signed(owner, "stop_stream", { streamKey: a.streamKey }));
    await new Promise((r) => setTimeout(r, 10));
    hold = false;
    // while the first session is being ended, the stream's operator starts a new one on the same path
    await sessions.start(signed(operator, "start_stream", { stream, mode: "play" }));
    release();
    await stopping;
    expect(kicked).toEqual([]);

    const warns: { m: string; f?: Record<string, unknown> }[] = [];
    const failing = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress({ ...MTX, api: fakeApi([], true).api }), feedKeys: [], coreProgram: CORE, log: (l, m, fl) => { if (l === "warn") warns.push({ m, f: fl }); } });
    const w = wallet();
    const s2 = await subject("orph-fail");
    const b = await failing.start(signed(w, "start_stream", { stream: s2, mode: "play" }));
    await failing.stop(signed(w, "stop_stream", { streamKey: b.streamKey }));
    expect(warns).toEqual([{ m: expect.stringMatching(/could not kick/), f: { path: s2, error: expect.stringMatching(/500/) } }]);
  });

  it("logs a sessions file that cannot be written", async () => {
    const warns: string[] = [];
    const dir = tmp();
    writeFileSync(join(dir, "file"), "x");
    const sessions = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, sessionFile: join(dir, "file", "s.json"), log: (l, m) => { if (l === "warn") warns.push(m); } });
    await sessions.start(signed(wallet(), "start_stream", { stream: await subject("save-fail"), mode: "play" }));
    expect(warns.some((m) => /not saved/.test(m))).toBe(true);
  });
});

describe("POST /mediamtx/auth", () => {
  const { worker } = fakeWorker();
  const API_PASS = "api-pass-0123456789abcdef";
  const TRANSCODER_PASS = "transcoder-pass-0123456789abcdef";
  // a publish that is let in holds the stream against the other encoder for 15 s (see the one-encoder tests below): the clock moves past it
  let clock = Date.now();
  const sessions = new StudioSessions({ worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE, mediaApiPass: API_PASS, transcoderPass: TRANSCODER_PASS, now: () => clock });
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
    clock += 16_000;
    // the phone over WHIP, to the hidden path src/<address>: Bearer publisher:<key> (as user/password, or as the raw token)
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/${stream}`, token: `publisher:${key}` })).toBe(200);
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/${stream}`, user: "publisher", password: key })).toBe(200);
    // WHIP straight to <address> would skip the AAC transcode, and RTMP to src/ would feed the transcoder: both refused, even with the key
    expect(await auth({ action: "publish", protocol: "webrtc", path: stream, token: `publisher:${key}` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtmp", path: `src/${stream}`, query: `user=publisher&pass=${key}` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/${await subject("mtx-other")}`, token: `publisher:${key}` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/src/${stream}`, token: `publisher:${key}` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/${stream}`, token: `publisher:${key}x` })).toBe(401);
    clock += 16_000;
    // wrong or missing key, another path, a protocol creators do not use
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, query: `user=publisher&pass=${key}x` })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtmp", path: await subject("mtx-other"), password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtsp", path: stream, password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "srt", path: stream, password: key })).toBe(401);
  });

  it("allows MediaMTX's FFmpeg to publish <address> over RTSP only from loopback, as transcoder, with PROOF_MEDIAMTX_TRANSCODER_PASS", async () => {
    const t = { action: "publish", protocol: "rtsp", path: stream, user: "transcoder", password: TRANSCODER_PASS, ip: "127.0.0.1" };
    expect(await auth(t)).toBe(200);
    expect(await auth({ ...t, ip: "::1" })).toBe(200);
    expect(await auth({ ...t, ip: "::ffff:127.0.0.1" })).toBe(200);
    // another container on the internal network (or anyone else) with the right password: refused
    expect(await auth({ ...t, ip: "172.18.0.9" })).toBe(401);
    expect(await auth({ ...t, ip: "" })).toBe(401);
    // wrong, empty or truncated password, another user, the session key instead of the password
    expect(await auth({ ...t, password: TRANSCODER_PASS + "x" })).toBe(401);
    expect(await auth({ ...t, password: TRANSCODER_PASS.slice(0, -1) })).toBe(401);
    expect(await auth({ ...t, password: "" })).toBe(401);
    expect(await auth({ ...t, user: "publisher" })).toBe(401);
    expect(await auth({ ...t, password: key })).toBe(401);
    expect(await auth({ ...t, user: "publisher", password: key })).toBe(401);
    expect(await auth({ ...t, user: "", password: "", token: `transcoder:${TRANSCODER_PASS}` })).toBe(401);
    // only to <address> of a live session: never the phone's src/ path, a stream with no session, or a non-address
    expect(await auth({ ...t, path: `src/${stream}` })).toBe(401);
    expect(await auth({ ...t, path: await subject("mtx-nosession") })).toBe(401);
    expect(await auth({ ...t, path: "all_others" })).toBe(401);
    // a worker without the password refuses the transcoder
    const bare = new StudioSessions({ worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE });
    expect(bare.authorizeMedia({ ...t, password: "" })).toBe(false);
  });

  it("allows public reads over HLS and WebRTC and the worker's RTSP read; refuses RTMP reads, playback and the API without the worker's password", async () => {
    expect(await auth({ action: "read", protocol: "hls", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "webrtc", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "rtsp", path: stream })).toBe(200);
    expect(await auth({ action: "read", protocol: "rtmp", path: stream })).toBe(401);
    expect(await auth({ action: "playback", protocol: "", path: stream })).toBe(401);
    expect(await auth({ action: "api", protocol: "", path: "" })).toBe(401);
  });

  it("allows MediaMTX's control API only to user worker with PROOF_MEDIAMTX_API_PASS (any other container on the network is refused)", async () => {
    expect(await auth({ action: "api", path: "", user: "worker", password: API_PASS })).toBe(200);
    expect(await auth({ action: "api", path: "", user: "worker", password: API_PASS + "x" })).toBe(401);
    expect(await auth({ action: "api", path: "", user: "worker", password: "" })).toBe(401);
    expect(await auth({ action: "api", path: "", user: "publisher", password: API_PASS })).toBe(401);
    expect(await auth({ action: "api", path: "", token: `worker:${API_PASS}` })).toBe(401);
    // a session key is no API password
    expect(await auth({ action: "api", path: "", user: "worker", password: key })).toBe(401);
    // a worker without the password refuses the API to everyone
    const bare = new StudioSessions({ worker, ingress: mediamtxIngress(MTX), feedKeys: [], coreProgram: CORE });
    expect(bare.authorizeMedia({ action: "api", user: "worker", password: "" })).toBe(false);
    expect(bare.authorizeMedia({ action: "api", user: "worker", password: API_PASS })).toBe(false);
  });

  it("refuses anything that came through the public proxy", async () => {
    expect(await auth({ action: "read", protocol: "hls", path: stream }, { "x-forwarded-for": "198.51.100.7" })).toBe(403);
  });

  it("refuses the key (and the transcoder) once the session has ended", async () => {
    await sessions.stop(signed(w, "stop_stream", { streamKey: key }));
    expect(await auth({ action: "publish", protocol: "rtmp", path: stream, password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "webrtc", path: `src/${stream}`, password: key })).toBe(401);
    expect(await auth({ action: "publish", protocol: "rtsp", path: stream, user: "transcoder", password: TRANSCODER_PASS, ip: "127.0.0.1" })).toBe(401);
  });
});

describe("MediaMTX: one encoder at a time per stream, and a cap on live phones", () => {
  async function setup(maxLiveWhip?: number) {
    let clock = Date.now();
    let listed: { path: string; type: string }[] = [];
    const api: MediaMtxApi = { kickPublisher: async () => undefined, listPublishing: async () => listed.map((l) => l.path), listSources: async () => listed };
    const sessions = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress({ ...MTX, api }), feedKeys: [], coreProgram: CORE, now: () => clock, ...(maxLiveWhip !== undefined ? { maxLiveWhip } : {}) });
    const w = wallet();
    const stream = await subject(`one-enc-${Math.random()}`);
    const r = await sessions.start(signed(w, "start_stream", { stream, mode: "play" }));
    const key = r.streamKey as string;
    const obs = () => sessions.authorizeMediaDetail({ action: "publish", protocol: "rtmp", path: stream, query: `user=publisher&pass=${key}` });
    const phone = () => sessions.authorizeMediaDetail({ action: "publish", protocol: "webrtc", path: `src/${stream}`, token: `publisher:${key}` });
    return { sessions, stream, key, obs, phone, list: (l: typeof listed) => { listed = l; return sessions.refreshPublishers(); }, tick: (ms: number) => { clock += ms; } };
  }

  it("refuses the phone while OBS holds the stream, and OBS while the phone does; the same encoder reconnecting is let in", async () => {
    const t = await setup();
    expect(t.obs()).toEqual({ ok: true });
    // OBS was just let in (MediaMTX does not list it yet): the phone is refused with words the app shows, and the session says why
    expect(t.phone()).toEqual({ ok: false, reason: "obs_live" });
    expect(t.sessions.info(t.key)).toMatchObject({ blockedBy: "obs" });
    expect(t.obs()).toEqual({ ok: true }); // OBS reconnecting takes its own path back
    t.tick(16_000);
    await t.list([{ path: t.stream, type: "rtmpConn" }]); // MediaMTX lists OBS: still refused after the 15 s
    expect(t.phone()).toMatchObject({ reason: "obs_live" });
    // OBS stops: the phone goes live, and the transcoder's RTSP publish of <address> is the phone's, not OBS
    await t.list([]);
    expect(t.phone()).toEqual({ ok: true });
    t.tick(16_000);
    await t.list([{ path: `src/${t.stream}`, type: "webRTCSession" }, { path: t.stream, type: "rtspSession" }]);
    expect(t.phone()).toEqual({ ok: true }); // the phone reconnecting
    expect(t.obs()).toEqual({ ok: false, reason: "phone_live" });
    expect(t.sessions.info(t.key)).toMatchObject({ blockedBy: "phone" });
    // the reason is shown for 30 s
    t.tick(31_000);
    expect(t.sessions.info(t.key)).not.toHaveProperty("blockedBy");
    // a wrong key is refused without a reason (nothing to tell a stranger)
    expect(t.sessions.authorizeMediaDetail({ action: "publish", protocol: "rtmp", path: t.stream, password: "nope" })).toEqual({ ok: false });
  });

  it("the auth hook answers MediaMTX with the reason, which MediaMTX hands to the WHIP client", async () => {
    const t = await setup();
    const server = createProofServer({} as ProofWorker, new LocalDiskBlobStore(tmp()), "tok-123456", undefined, { studio: t.sessions });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mediamtx/auth`;
      const post = (b: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      expect((await post({ action: "publish", protocol: "rtmp", path: t.stream, password: t.key })).status).toBe(200);
      const r = await post({ action: "publish", protocol: "webrtc", path: `src/${t.stream}`, token: `publisher:${t.key}` });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "obs_live: Your OBS stream is live; stop it to go live from the phone" });
      expect(await (await post({ action: "publish", protocol: "rtmp", path: t.stream, password: "wrong" })).json()).toEqual({ error: "not allowed" });
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });

  it("caps the phones live at once (PROOF_MAX_LIVE_WHIP); a phone already live may reconnect; 0 is no cap", async () => {
    const t = await setup(2);
    const others = [await subject("cap-a"), await subject("cap-b")];
    await t.list(others.map((o) => ({ path: `src/${o}`, type: "webRTCSession" })));
    expect(t.phone()).toEqual({ ok: false, reason: "phone_cap" });
    await t.list([{ path: `src/${others[0]}`, type: "webRTCSession" }]);
    expect(t.phone()).toEqual({ ok: true });
    // now three are live (the pending one counts): this phone may still reconnect
    await t.list([...others, t.stream].map((o) => ({ path: `src/${o}`, type: "webRTCSession" })));
    expect(t.phone()).toEqual({ ok: true });
    const free = await setup(0);
    await free.list(Array.from({ length: 50 }, (_, i) => ({ path: `src/${others[0]}${i}`, type: "webRTCSession" })));
    expect(free.phone()).toEqual({ ok: true });
    // the default is 10
    const def = await setup();
    await def.list(Array.from({ length: 10 }, (_, i) => ({ path: `src/x${i}`, type: "webRTCSession" })));
    expect(def.phone()).toMatchObject({ reason: "phone_cap" });
  });

  it("a failed MediaMTX list keeps the last one; with no live session the list is dropped and MediaMTX is not asked", async () => {
    let calls = 0;
    let fail = false;
    const api: MediaMtxApi = { kickPublisher: async () => undefined, listSources: async () => { calls++; if (fail) throw new Error("paths/list answered 500"); return [{ path: "src/abc", type: "webRTCSession" }]; } };
    const warns: string[] = [];
    const sessions = new StudioSessions({ worker: fakeWorker().worker, ingress: mediamtxIngress({ ...MTX, api }), feedKeys: [], coreProgram: CORE, log: (l, m) => { if (l === "warn") warns.push(m); } });
    await sessions.refreshPublishers();
    expect(calls).toBe(0);
    const w = wallet();
    const r = await sessions.start(signed(w, "start_stream", { stream: await subject("list-fail"), mode: "play" }));
    await sessions.refreshPublishers();
    fail = true;
    await sessions.refreshPublishers();
    expect(calls).toBe(2);
    expect(warns).toEqual(["could not list MediaMTX publishers"]);
    await sessions.stop(signed(w, "stop_stream", { streamKey: r.streamKey }));
    await sessions.refreshPublishers();
    expect(calls).toBe(2);
  });

  it("config: PROOF_MAX_LIVE_WHIP defaults to 10", () => {
    const base = { PROOF_STUDIO: "on", PROOF_DATA_DIR: "/tmp/x", PROOF_MEDIAMTX_RTSP: "rtsp://mediamtx:8554", PROOF_PUBLIC_RTMP: "rtmp://1.2.3.4:1955" };
    expect(loadConfig(base).studio!.mediamtx!.maxLiveWhip).toBe(10);
    expect(loadConfig({ ...base, PROOF_MAX_LIVE_WHIP: "4" }).studio!.mediamtx!.maxLiveWhip).toBe(4);
    expect(() => loadConfig({ ...base, PROOF_MAX_LIVE_WHIP: "-1" })).toThrow(/PROOF_MAX_LIVE_WHIP/);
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
    expect(b.started).toEqual([{ streamId: r.streamId, creator: a.started[0]!.creator, source: { kind: "url", url: `rtsp://mediamtx:8554/${stream}`, retryMaxMs: 2000 } }]);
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
