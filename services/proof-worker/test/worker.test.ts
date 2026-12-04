import { describe, expect, it } from "vitest";
import { PermanentChainError, type ChainAdapter, type CommitFramesArgs } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { fromHex, leafHash, merkleRoot, toHex, verifyFrame } from "../src/merkle.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { InputError, ProofWorker, type StreamSpec } from "../src/worker.js";
import { fakeJpeg, FakeSource, subject, tmp, until } from "./helpers.js";

const FAST = { maxAttempts: 2, baseMs: 1, maxMs: 2, jitter: 0 };

function setup(opts: { chain?: ChainAdapter; dir?: string; now?: () => number } = {}) {
  const dir = opts.dir ?? tmp();
  const sources = new Map<string, FakeSource>();
  const chain = opts.chain ?? new LoggingChainAdapter();
  const store = new LocalDiskBlobStore(dir);
  const worker = new ProofWorker({
    store,
    calls: new CallStore(dir),
    chain,
    dataDir: dir,
    makeSource: (spec: StreamSpec) => {
      const s = new FakeSource();
      sources.set(spec.streamId, s);
      return s;
    },
    retry: FAST,
    closeGraceMs: 30,
    restartMs: 0,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { dir, worker, chain, store, sources };
}

const T = Date.now() + 3_600_000; // window an hour ahead: closed by hand unless a test says otherwise

describe("call windows", () => {
  it("batches the window's frames, builds the root, posts it once, and serves proofs", async () => {
    const { worker, chain, store, sources } = setup();
    const callId = await subject("w1");
    worker.startStream({ streamId: "s1", source: { kind: "url", url: "rtmp://x/live/s1" } });
    const rec = worker.openCall({ callId, streamId: "s1", openAt: T });
    expect([rec.lockAt - T, rec.watchEndsAt - T]).toEqual([20_000, 50_000]);
    const src = sources.get("s1")!;
    const jpegs: Uint8Array[] = [];
    src.push({ ts: T - 2000, jpeg: fakeJpeg("before") }); // outside
    for (let t = 0; t <= 50_000; t += 2000) {
      const j = fakeJpeg(`f${t}`);
      jpegs.push(j);
      src.push({ ts: T + t, jpeg: j });
    }
    src.push({ ts: T + 52_000, jpeg: fakeJpeg("after") }); // outside
    await until(() => worker.streamInfo("s1")!.frames === 28);

    const closed = await worker.closeCall(callId);
    expect(closed.status).toBe("posted");
    expect(closed.frames.length).toBe(26);
    const want = toHex(merkleRoot(jpegs.map(leafHash)));
    expect(closed.root).toBe(want);
    expect([closed.firstTs, closed.lastTs]).toEqual([Math.floor(T / 1000), Math.floor((T + 50_000) / 1000)]);
    const posted = (chain as LoggingChainAdapter).committed.get(callId)!;
    expect(posted).toMatchObject({ root: want, frameCount: 26, firstTs: closed.firstTs, lastTs: closed.lastTs });

    // Stored bytes are exactly what was hashed; a proof ties them to the root.
    for (const [i, f] of closed.frames.entries()) {
      const bytes = (await store.getFrame(f.hash))!;
      expect(Buffer.from(bytes).equals(Buffer.from(jpegs[i]!))).toBe(true);
      expect(verifyFrame(bytes, worker.proof(callId, { hash: f.hash })!, want)).toBe(true);
    }
    expect(worker.proof(callId, { index: 99 })).toBeNull();

    // Closing again is a no-op; the chain is not called again.
    const n = (chain as LoggingChainAdapter).calls;
    expect((await worker.closeCall(callId)).status).toBe("posted");
    expect((chain as LoggingChainAdapter).calls).toBe(n);
    await worker.shutdown();
  });

  it("overlapping calls on one stream share frames; a late registration picks up recent frames", async () => {
    const { worker, sources } = setup();
    const [a, b] = [await subject("ov-a"), await subject("ov-b")];
    worker.startStream({ streamId: "s2", source: { kind: "url", url: "rtmp://x/live/s2" } });
    const src = sources.get("s2")!;
    for (let t = 0; t <= 20_000; t += 2000) src.push({ ts: T + t, jpeg: fakeJpeg(`o${t}`) });
    await until(() => worker.streamInfo("s2")!.frames === 11);
    // Registered after the frames arrived: recent frames still count.
    worker.openCall({ callId: a, streamId: "s2", openAt: T, lockAt: T + 12_000, watchEndsAt: T + 20_000 });
    worker.openCall({ callId: b, streamId: "s2", openAt: T + 10_000, lockAt: T + 14_000, watchEndsAt: T + 40_000 });
    for (let t = 22_000; t <= 40_000; t += 2000) src.push({ ts: T + t, jpeg: fakeJpeg(`o${t}`) });
    await until(() => worker.streamInfo("s2")!.frames === 21);
    const ra = await worker.closeCall(a);
    const rb = await worker.closeCall(b);
    expect(ra.frames.length).toBe(11);
    expect(rb.frames.length).toBe(16);
    expect(rb.frames[0]!.hash).toBe(ra.frames[5]!.hash);
    expect(rb.frames.map((f) => f.index)).toEqual([...Array(16).keys()]);
    await worker.shutdown();
  });

  it("a window with no frames commits nothing", async () => {
    const { worker, chain } = setup();
    const id = await subject("empty");
    worker.openCall({ callId: id, streamId: "nobody", openAt: T });
    expect((await worker.closeCall(id)).status).toBe("no_frames");
    expect((chain as LoggingChainAdapter).calls).toBe(0);
  });

  it("drops frames that are not JPEGs and 64-byte frames", async () => {
    const { worker } = setup();
    worker.startStream({ streamId: "s3", source: { kind: "url", url: "rtmp://x/live/s3" } });
    expect(await worker.ingest("s3", { ts: T, jpeg: new Uint8Array(300) })).toBeNull();
    const sixtyFour = new Uint8Array(64);
    sixtyFour[0] = 0xff;
    sixtyFour[1] = 0xd8;
    expect(await worker.ingest("s3", { ts: T, jpeg: sixtyFour })).toBeNull();
    expect(await worker.ingest("s3", { ts: T, jpeg: fakeJpeg("ok") })).not.toBeNull();
    await worker.shutdown();
  });

  it("validates call registrations", async () => {
    const { worker } = setup();
    const id = await subject("val");
    expect(() => worker.openCall({ callId: "not-a-key", streamId: "s", openAt: T })).toThrow(InputError);
    expect(() => worker.openCall({ callId: id, streamId: "bad id!", openAt: T })).toThrow(InputError);
    expect(() => worker.openCall({ callId: id, streamId: "s", openAt: T, watchEndsAt: T + 11 * 60_000 })).toThrow(/10 minutes/);
    expect(() => worker.openCall({ callId: id, streamId: "s", openAt: T, lockAt: T - 1 })).toThrow(InputError);
    worker.openCall({ callId: id, streamId: "s", openAt: T });
    expect(worker.openCall({ callId: id, streamId: "s", openAt: T }).callId).toBe(id); // same window: idempotent
    expect(() => worker.openCall({ callId: id, streamId: "s", openAt: T + 1000 })).toThrow(/different window/);
    await worker.shutdown();
  });

  it("closes on its own at watchEndsAt + grace", async () => {
    const { worker, sources, chain } = setup();
    const id = await subject("timer");
    worker.startStream({ streamId: "s4", source: { kind: "url", url: "rtmp://x/live/s4" } });
    const now = Date.now();
    worker.openCall({ callId: id, streamId: "s4", openAt: now - 1000, lockAt: now, watchEndsAt: now + 300 });
    sources.get("s4")!.push({ ts: now - 500, jpeg: fakeJpeg("t1") });
    sources.get("s4")!.push({ ts: now + 100, jpeg: fakeJpeg("t2") });
    await until(() => worker.call(id)?.status === "posted", 5000);
    expect(worker.call(id)!.frames.length).toBe(2);
    expect((chain as LoggingChainAdapter).committed.has(id)).toBe(true);
    await worker.shutdown();
  });
});

describe("posting failures and recovery", () => {
  it("transient failures end as failed, then retryFailed posts (idempotent)", async () => {
    let down = true;
    const inner = new LoggingChainAdapter();
    const flaky: ChainAdapter = { kind: "flaky", commitFrames: (a) => (down ? Promise.reject(new Error("rpc down")) : inner.commitFrames(a)) };
    const { worker } = setup({ chain: flaky });
    const id = await subject("flaky");
    worker.startStream({ streamId: "s5", source: { kind: "url", url: "rtmp://x/live/s5" } });
    worker.openCall({ callId: id, streamId: "s5", openAt: T });
    await worker.ingest("s5", { ts: T + 1, jpeg: fakeJpeg("x") });
    const r = await worker.closeCall(id);
    expect(r).toMatchObject({ status: "failed", permanent: false, lastError: "rpc down" });
    expect(r.attempts).toBe(2);
    down = false;
    await worker.retryFailed();
    expect(worker.call(id)!.status).toBe("posted");
    await worker.shutdown();
  });

  it("a failed root is retried only up to 1 h after its window ended, then given up", async () => {
    let tries = 0;
    let clock = Date.now();
    const down: ChainAdapter = { kind: "down", commitFrames: async () => { tries++; throw new Error("rpc down"); } };
    const { worker } = setup({ chain: down, now: () => clock });
    const id = await subject("aged");
    worker.startStream({ streamId: "s9", source: { kind: "url", url: "rtmp://x/live/s9" } });
    const rec = worker.openCall({ callId: id, streamId: "s9", openAt: T });
    await worker.ingest("s9", { ts: T + 1, jpeg: fakeJpeg("aged") });
    expect((await worker.closeCall(id)).status).toBe("failed");
    const first = tries;
    clock = rec.watchEndsAt + 59 * 60_000;
    await worker.retryFailed();
    expect(tries).toBe(first * 2); // still under an hour: reposted
    clock = rec.watchEndsAt + 61 * 60_000;
    await worker.retryFailed();
    await worker.retryFailed();
    expect(tries).toBe(first * 2); // over an hour: dropped from the retries
    expect(worker.call(id)).toMatchObject({ status: "failed", permanent: true });
    expect(worker.call(id)!.lastError).toMatch(/rpc down \(not retried/);
    await worker.shutdown();
  });

  it("a permanent refusal is not retried", async () => {
    let calls = 0;
    const refuse: ChainAdapter = { kind: "refuse", commitFrames: async () => { calls++; throw new PermanentChainError("a different frame root is already committed"); } };
    const { worker } = setup({ chain: refuse });
    const id = await subject("perm");
    worker.openCall({ callId: id, streamId: "s6", openAt: T });
    worker.startStream({ streamId: "s6", source: { kind: "url", url: "rtmp://x/live/s6" } });
    await worker.ingest("s6", { ts: T + 1, jpeg: fakeJpeg("y") });
    expect((await worker.closeCall(id)).permanent).toBe(true);
    await worker.retryFailed();
    expect(calls).toBe(1);
    await worker.shutdown();
  });

  it("a restart reposts closed-but-unposted calls and reschedules open ones", async () => {
    const dir = tmp();
    const seen: CommitFramesArgs[] = [];
    const down: ChainAdapter = { kind: "down", commitFrames: async (a) => { seen.push(a); throw new Error("rpc down"); } };
    const first = setup({ chain: down, dir });
    const [a, b] = [await subject("rec-a"), await subject("rec-b")];
    first.worker.startStream({ streamId: "s7", source: { kind: "url", url: "rtmp://x/live/s7" } });
    first.worker.openCall({ callId: a, streamId: "s7", openAt: T });
    const soon = Date.now();
    first.worker.openCall({ callId: b, streamId: "s7", openAt: soon - 2000, lockAt: soon - 1000, watchEndsAt: soon + 400 });
    await first.worker.ingest("s7", { ts: T + 5, jpeg: fakeJpeg("r1") });
    await first.worker.ingest("s7", { ts: soon - 100, jpeg: fakeJpeg("r2") });
    expect((await first.worker.closeCall(a)).status).toBe("failed");
    await first.worker.shutdown(); // b is still open on disk

    const chain = new LoggingChainAdapter();
    const second = setup({ chain, dir });
    await second.worker.recover();
    expect(second.worker.call(a)!.status).toBe("posted");
    expect(chain.committed.get(a)!.root).toBe(seen[0]!.root);
    await until(() => second.worker.call(b)?.status === "posted", 5000);
    expect(second.worker.call(b)!.root).toBe(toHex(merkleRoot([fromHex(second.worker.call(b)!.frames[0]!.hash)])));
    await second.worker.shutdown();
  });
});
