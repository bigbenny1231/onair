// ZR5 (L7): the Hilo pack's seed call is exact: the latest call that locked before the pack's first window, not any of the last 80.
import { describe, expect, it } from "vitest";
import { callNeverLocked, MAX_SEED_GAP, resolvePackSeed, type SeedCallRead } from "../src/hilo/seedpin.ts";

const STREAM = "Stream1";
/** A stream whose call i locked at round 1000 + i, except the indexes in `unlocked` (opened, then voided by the operator before lock). */
function chain(unlocked: number[] = [], missing: number[] = []) {
  const read = (i: number): SeedCallRead | undefined => (missing.includes(i) ? undefined : { stream: STREAM, index: i, drandRound: 1000 + i, neverLocked: unlocked.includes(i) });
  return { read, readCall: async (a: string) => read(Number(a.replace("call", ""))), readIndex: async (i: number) => read(i) };
}
const base = (c: ReturnType<typeof chain>, seedIdx: number, o: { callIndex?: number; questionId?: number; noIndex?: boolean } = {}) => ({
  seed: { round: 1000 + seedIdx, call: `call${seedIdx}` }, stream: STREAM, callIndex: o.callIndex ?? 105, questionId: o.questionId ?? 5,
  readCall: c.readCall, ...(o.noIndex ? {} : { readIndex: c.readIndex }), roundOfIndex: async () => undefined,
});

describe("ZR5 L7 the Hilo seed call is pinned to the exact latest locked call", () => {
  // the pack's first window is call 100 (call 105 is its window 5)
  it("the call right before the first window pins", async () => {
    expect(await resolvePackSeed(base(chain(), 99))).toMatchObject({ status: "pinned", round: 1099, via: "seed-call" });
  });
  it("calls opened and voided before lock in between do not count: the seed is the latest one that LOCKED", async () => {
    expect(await resolvePackSeed(base(chain([99, 98]), 97))).toMatchObject({ status: "pinned", round: 1097 });
  });
  it("naming an earlier locked call (the operator picking among published rounds) is wrong, with the right round as the expected one", async () => {
    const r = await resolvePackSeed(base(chain(), 90));
    expect(r).toMatchObject({ status: "wrong", expected: 1099 });
    // every one of the old 80 candidates is refused
    for (const k of [98, 97, 80, 40, 25]) expect((await resolvePackSeed(base(chain(), k))).status).toBe("wrong");
    // an earlier call hidden behind unlocked ones is still not the latest locked call
    expect(await resolvePackSeed(base(chain([99]), 97))).toMatchObject({ status: "wrong", expected: 1098 });
    expect(MAX_SEED_GAP).toBeLessThan(80);
  });
  it("a call that never locked cannot be the seed; the first window or later is not before the pack", async () => {
    expect((await resolvePackSeed(base(chain([99]), 99))).status).toBe("wrong");
    expect((await resolvePackSeed(base(chain(), 100))).status).toBe("wrong");
    expect((await resolvePackSeed({ ...base(chain(), 99), seed: { round: 1, call: "call99" } })).status).toBe("wrong"); // round is not that call's
  });
  it("a gap call that cannot be read leaves the seed unpinned (replayed, never called a mismatch); no reader for the gap likewise", async () => {
    expect((await resolvePackSeed(base(chain([99], [99]), 98))).status).toBe("unpinned");
    expect((await resolvePackSeed(base(chain([99]), 98, { noIndex: true }))).status).toBe("unpinned");
    expect((await resolvePackSeed(base(chain(), 99, { noIndex: true }))).status).toBe("pinned"); // nothing in between to read
  });
  it("callNeverLocked: open, or voided by the operator before lock; everything else reached lock", () => {
    expect(callNeverLocked(0)).toBe(true);
    expect(callNeverLocked(3, 4)).toBe(true);
    expect(callNeverLocked(3, 1)).toBe(false); // voided for no reveal: it did lock
    expect(callNeverLocked(1)).toBe(false);
    expect(callNeverLocked(2)).toBe(false);
  });
});
