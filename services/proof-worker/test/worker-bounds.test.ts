import { utimesSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { ProofWorker } from "../src/worker.js";
import { FakeSource, fakeJpeg, tmp } from "./helpers.js";

const ID = (n: number) => "1".repeat(31) + String.fromCharCode(65 + n); // 32 base58 chars
const mk = (o: Partial<ConstructorParameters<typeof ProofWorker>[0]> = {}) => {
  const dir = tmp(); const posted: string[] = [];
  const chain = new LoggingChainAdapter(); const orig = chain.commitFrames.bind(chain);
  chain.commitFrames = async (a) => { posted.push(a.subject); return orig(a); };
  let t = 1_800_000_000_000;
  const w = new ProofWorker({ store: new LocalDiskBlobStore(dir), calls: new CallStore(dir), chain, dataDir: dir, makeSource: () => new FakeSource(), now: () => t, ...o });
  return { w, dir, posted, store: w["o"].store as LocalDiskBlobStore, advance: (ms: number) => { t += ms; }, T: t };
};

describe("OFF-PROOF-BRIDGE-9/10 worker bounds", () => {
  it("posts roots only for verified calls when requireVerified is set", async () => {
    const { w, posted, T } = mk({ requireVerified: true });
    w.startStream({ streamId: "s", source: { kind: "url", url: "/dev/null" } } as never);
    for (const [i, verified] of [[0, false], [1, true]] as const) w.openCall({ callId: ID(i), streamId: "s", openAt: T - 1000, lockAt: T, watchEndsAt: T + 1000, verified });
    await w.ingest("s", { ts: T, jpeg: fakeJpeg("a") });
    for (const i of [0, 1]) await w.closeCall(ID(i));
    expect(posted).toEqual([ID(1)]);
    expect(w.call(ID(0))).toMatchObject({ status: "failed", permanent: true });
  });
  it("caps open calls per stream and finds a stream's open calls without scanning the rest", () => {
    const { w, T } = mk({ maxOpenCallsPerStream: 2 });
    w.openCall({ callId: ID(0), streamId: "s", openAt: T });
    w.openCall({ callId: ID(1), streamId: "s", openAt: T });
    expect(() => w.openCall({ callId: ID(2), streamId: "s", openAt: T })).toThrow(/most open calls/);
    w.openCall({ callId: ID(2), streamId: "other", openAt: T });
    expect(w["o"].calls.openFor("s")).toHaveLength(2);
  });
  it("prunes frames that no call references once they are old", async () => {
    const { w, store, T, dir } = mk({ frameRetentionMs: 1000 });
    w.startStream({ streamId: "s", source: { kind: "url", url: "/dev/null" } } as never);
    w.openCall({ callId: ID(0), streamId: "s", openAt: T, lockAt: T + 1, watchEndsAt: T + 5000 });
    const kept = await w.ingest("s", { ts: T + 10, jpeg: fakeJpeg("kept") });
    const dropped = await store.putFrame(fakeJpeg("dropped"));
    const old = new Date(T - 3_600_000);
    for (const h of [kept!.hash, dropped]) utimesSync(`${dir}/frames/${h.slice(0, 2)}/${h}.jpg`, old, old);
    expect(await w.pruneFrames()).toBe(1);
    expect(await store.hasFrame(kept!.hash)).toBe(true);
    expect(await store.hasFrame(dropped)).toBe(false);
  });
  it("P6-21: a posted call's frames are deleted once its dispute window plus 24 h is past, and not before", async () => {
    const { w, store, T, dir, advance } = mk({ frameRetentionMs: 1000, callFrameRetentionMs: 30 * 3_600_000 });
    w.startStream({ streamId: "s", source: { kind: "url", url: "/dev/null" } } as never);
    w.openCall({ callId: ID(0), streamId: "s", openAt: T, lockAt: T + 1, watchEndsAt: T + 5000 });
    const f = await w.ingest("s", { ts: T + 10, jpeg: fakeJpeg("evidence") });
    await w.closeCall(ID(0));
    expect(w.call(ID(0))?.status).toBe("posted");
    await w.stopStream("s");
    const old = new Date(T - 3_600_000);
    utimesSync(`${dir}/frames/${f!.hash.slice(0, 2)}/${f!.hash}.jpg`, old, old);
    advance(29 * 3_600_000);
    expect(await w.pruneFrames()).toBe(0);
    expect(await store.hasFrame(f!.hash)).toBe(true);
    advance(2 * 3_600_000);
    expect(await w.pruneFrames()).toBe(1);
    expect(await store.hasFrame(f!.hash)).toBe(false);
  });
});
