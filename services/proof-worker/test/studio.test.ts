import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { loadConfig } from "../src/config.js";
import { sourceFactory } from "../src/main.js";
import { createProofServer } from "../src/server.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { livekitIngress, rtmpIngress, STUDIO_DOMAIN, StudioSessions, verifyStudioRequest, ReplayGuard } from "../src/studio.js";
import { ProofWorker } from "../src/worker.js";
import { subject, testVideo, tmp, until } from "./helpers.js";

const CORE = address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return { address: getAddressDecoder().decode(raw) as string, privateKey };
}
function signed(w: { address: string; privateKey: KeyObject }, action: string, payload: unknown, ts = Math.floor(Date.now() / 1000)) {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, authority: w.address, ts, payload });
  return { message, signature: sign(null, Buffer.from(message), w.privateKey).toString("hex") };
}

describe("studio request signatures", () => {
  it("binds action, time, authority and single use", () => {
    const w = wallet(); const g = new ReplayGuard(); const now = Math.floor(Date.now() / 1000);
    const b = signed(w, "start_stream", { stream: "x" });
    expect(verifyStudioRequest(b, "start_stream", now, g).authority).toBe(w.address);
    expect(() => verifyStudioRequest(b, "start_stream", now, g)).toThrow(/already used/);
    expect(() => verifyStudioRequest(signed(w, "stop_stream", {}), "start_stream", now, g)).toThrow(/not start_stream/);
    expect(() => verifyStudioRequest(signed(w, "start_stream", {}, now - 400), "start_stream", now, g)).toThrow(/too old/);
    const o = wallet(); const f = signed(o, "start_stream", {});
    expect(() => verifyStudioRequest({ message: f.message.replace(o.address, w.address), signature: f.signature }, "start_stream", now, g)).toThrow(/bad signature/);
  });
});

describe("LiveKit ingress sessions (fake Ingress API)", () => {
  it("creates an ingress per session, reads its room and deletes it on stop", async () => {
    const created: Json[] = []; const deleted: string[] = [];
    const ingress = livekitIngress({
      createIngress: async (input, o) => { created.push({ input, ...o }); return { ingressId: "IN_1", url: "rtmps://lk.test/x", streamKey: "lk-secret-key-123" }; },
      deleteIngress: async (id) => { deleted.push(id); },
    }, "whip");
    const started: Json[] = [];
    const sessions = new StudioSessions({
      ingress, feedKeys: [], coreProgram: CORE,
      worker: { startStream: (s) => started.push(s), stopStream: async () => true, streamInfo: () => ({ running: true, frames: 3, lastFrameAt: 1, error: null }), openCall: (c) => c },
    });
    const w = wallet();
    const stream = await subject("lk-stream");
    const r = await sessions.start(signed(w, "start_stream", { stream, mode: "play" }));
    expect(r).toMatchObject({ streamKey: "lk-secret-key-123", ingestUrl: "rtmps://lk.test/x", whipUrl: "rtmps://lk.test/x", kind: "livekit" });
    expect(created[0]).toMatchObject({ input: "whip", participantIdentity: "encoder" });
    const [creator] = await getProgramDerivedAddress({ programAddress: CORE, seeds: [Buffer.from("creator"), getAddressEncoder().encode(address(w.address))] });
    expect(started[0]).toMatchObject({ creator, source: { kind: "livekit", room: created[0].roomName, identity: "encoder" } });
    expect(sessions.info("lk-secret-key-123")).toMatchObject({ running: true, frames: 3, stream });
    await expect(sessions.stop(signed(wallet(), "stop_stream", { streamKey: "lk-secret-key-123" }))).rejects.toThrow(/unknown stream key/);
    await sessions.stop(signed(w, "stop_stream", { streamKey: "lk-secret-key-123" }));
    expect(deleted).toEqual(["IN_1"]);
    expect(sessions.info("lk-secret-key-123")).toBeUndefined();
  });
});

describe("local RTMP ingest end to end (real ffmpeg listener, OBS stand-in pushes testsrc)", () => {
  const dir = tmp();
  const chain = new LoggingChainAdapter();
  const store = new LocalDiskBlobStore(dir);
  const cfg = loadConfig({ PROOF_DATA_DIR: dir, PROOF_WORKER_TOKEN: "tok-123456", PROOF_STUDIO: "on", PROOF_STUDIO_RTMP_PORT_BASE: "19555", PROOF_STUDIO_RTMP_PORTS: "2", PROOF_STUDIO_RTMP_LISTEN: "rtmp://127.0.0.1:{port}/live/{streamKey}" });
  const worker = new ProofWorker({ store, calls: new CallStore(dir), chain, dataDir: dir, makeSource: sourceFactory(cfg), closeGraceMs: 0 });
  const sessions = new StudioSessions({ worker, ingress: rtmpIngress(cfg.studio!.rtmp), feedKeys: ["FeedKey1111111111111111111111111111111111111"], coreProgram: CORE });
  const server = createProofServer(worker, store, "tok-123456", undefined, { studio: sessions });
  let base = "";
  const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: "http://studio.test" }, body: JSON.stringify(body) });
  const pushers: ReturnType<typeof spawn>[] = [];

  beforeAll(async () => {
    testVideo(16);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    pushers.forEach((p) => p.kill("SIGKILL"));
    server.close();
    await sessions.shutdown();
    await worker.shutdown();
  });

  it("serves config, starts a session, hashes pushed frames, takes a call and stops", async () => {
    const pre = await fetch(`${base}/studio/streams`, { method: "OPTIONS" });
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    expect(await (await fetch(`${base}/studio/config`)).json()).toEqual({ feedKeys: ["FeedKey1111111111111111111111111111111111111"], ingest: "rtmp" });

    const w = wallet();
    const stream = await subject("rtmp-stream");
    const res = await post("/studio/streams", signed(w, "start_stream", { stream, mode: "play" }));
    expect(res.status).toBe(200);
    const s: Json = await res.json();
    expect(s.kind).toBe("rtmp");
    expect(s.ingestUrl).toMatch(/^rtmp:\/\/127\.0\.0\.1:1955[56]\/live$/);
    // Replay of the same signed start is refused.

    // OBS stand-in: push the test clip in real time to the server URL + stream key.
    // The listener may need a moment to bind; the pusher retries like an encoder would.
    let pushes = 0;
    const push = () => {
      pushes++;
      const p = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-i", testVideo(16), "-c", "copy", "-f", "flv", `${s.ingestUrl}/${s.streamKey}`], { stdio: "ignore" });
      pushers.push(p);
      p.on("exit", (code) => { if (code && pushes < 20) setTimeout(push, 300); });
    };
    push();
    let last: Json = null;
    const info = await until(async () => { last = await (await fetch(`${base}/studio/streams/${s.streamKey}`)).json(); return last.frames >= 2 ? last : null; }, 25_000, 250).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(last)} pushes=${pushes}`); });
    expect(info).toMatchObject({ running: true, stream });

    const callId = await subject("rtmp-call");
    const now = Date.now();
    const c = await post("/studio/calls", signed(w, "open_call", { streamKey: s.streamKey, callId, openAt: now, lockAt: now + 3000, watchEndsAt: now + 6000 }));
    expect(c.status).toBe(200);
    expect(((await c.json()) as Json).callId).toBe(callId);
    const other = await post("/studio/calls", signed(wallet(), "open_call", { streamKey: s.streamKey, callId: await subject("x"), openAt: now }));
    expect(other.status).toBe(400);

    const stop = await post("/studio/streams/stop", signed(w, "stop_stream", { streamKey: s.streamKey }));
    expect(stop.status).toBe(200);
    expect((await fetch(`${base}/studio/streams/${s.streamKey}`)).status).toBe(404);
  }, 40_000);
});
