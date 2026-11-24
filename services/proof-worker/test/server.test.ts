import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { checkSourceUrl, loadConfig } from "../src/config.js";
import { sourceFactory } from "../src/main.js";
import { leafHash, toHex, verifyFrame, verifyProof } from "../src/merkle.js";
import { createProofServer } from "../src/server.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { ProofWorker } from "../src/worker.js";
import { jpegSize, subject, testVideo, tmp, until } from "./helpers.js";

const TOKEN = "test-token-123456";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const j = async (r: Response | Promise<Response>): Promise<Json> => (await r).json();

describe("HTTP API over a real ffmpeg pipeline (synthetic testsrc stream, logging chain)", () => {
  const dir = tmp();
  const chain = new LoggingChainAdapter();
  const store = new LocalDiskBlobStore(dir);
  const cfg = loadConfig({ PROOF_DATA_DIR: dir, PROOF_ALLOW_FILE_INPUTS: "true", PROOF_WORKER_TOKEN: TOKEN });
  const worker = new ProofWorker({ store, calls: new CallStore(dir), chain, dataDir: dir, makeSource: sourceFactory(cfg), closeGraceMs: 0 });
  const server = createProofServer(worker, store, TOKEN, undefined, {
    allowedSources: (s) => checkSourceUrl((s as { url: string }).url, cfg.allowFileInputs),
  });
  let base = "";
  const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: auth, body: JSON.stringify(body) });

  beforeAll(async () => {
    testVideo(16);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.close();
    await worker.shutdown();
  });

  it("guards internal routes and validates inputs", async () => {
    expect((await fetch(base + "/healthz")).status).toBe(200);
    expect((await fetch(base + "/streams", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await post("/streams", { streamId: "x", source: { kind: "ftp" } })).status).toBe(400);
    expect((await post("/streams", { streamId: "x", source: { kind: "url", url: "gopher://h/x" } })).status).toBe(400);
    expect((await post("/calls", { callId: "nope", streamId: "x", openAt: Date.now() })).status).toBe(400);
    expect(() => checkSourceUrl("/etc/passwd", false)).toThrow();
    expect(() => checkSourceUrl("srt://host:9000?mode=caller", false)).not.toThrow();
    expect((await fetch(base + "/calls/11111111111111111111111111111112/frames")).status).toBe(404);
    expect((await fetch(base + "/frames/" + "0".repeat(64))).status).toBe(404);
  });

  it("stream -> call window -> root posted -> frames, frame bytes, proofs and the clip served", async () => {
    const callId = await subject("server-e2e");
    const openAt = Date.now() - 500;
    let r = await post("/calls", { callId, streamId: "cam1", openAt });
    expect(r.status).toBe(200);
    r = await post("/streams", { streamId: "cam1", source: { kind: "url", url: testVideo(16) } });
    expect(r.status).toBe(200);
    await until(async () => (await j(fetch(base + "/streams/cam1", { headers: auth }))).running === false, 30_000);

    r = await post(`/calls/${callId}/close`, {});
    const closed = await j(r);
    expect(closed.status).toBe("posted");
    expect(closed.frameCount).toBeGreaterThanOrEqual(8);
    expect(closed.root.kind).toBe("frame");
    expect(chain.committed.get(callId)!.root).toBe(closed.root.hash);

    const list = await j(fetch(`${base}/calls/${callId}/frames`));
    expect(list.frames.length).toBe(closed.frameCount);
    expect(list.clip.seconds).toBeGreaterThanOrEqual(12);

    for (const f of list.frames.slice(0, 3)) {
      const res = await fetch(base + f.url);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(toHex(leafHash(bytes))).toBe(f.hash);
      expect(jpegSize(bytes).width).toBe(1280);
      const proof = await j(fetch(`${base}/calls/${callId}/proof/${f.hash}`));
      expect(proof.index).toBe(f.index);
      expect(verifyFrame(bytes, proof, closed.root.hash)).toBe(true);
    }
    const byIndex = await j(fetch(`${base}/calls/${callId}/proof?index=${closed.frameCount - 1}`));
    expect(verifyProof(byIndex, closed.root.hash)).toBe(true);

    const clip = await fetch(`${base}/calls/${callId}/clip`);
    expect(clip.status).toBe(200);
    expect(clip.headers.get("content-type")).toBe("video/mp4");
    const clipBytes = Buffer.from(await clip.arrayBuffer());
    expect(clipBytes.subarray(4, 8).toString()).toBe("ftyp");
    expect(clip.headers.get("x-clip-sha256")).toBe(list.clip.sha256);
  });
});
