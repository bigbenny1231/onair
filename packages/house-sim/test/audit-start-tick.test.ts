// Audit verify-house: OFF-HOUSE-KEEPERS-2 and -3. Asserts CORRECT behaviour (fails today).
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex } from "../src/bytes.ts";
import { verify } from "../src/verify.ts";
import { botballBundle, canonicalOpen, closeEngine, signer, beacon } from "./helpers.ts";

const opts = () => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
afterAll(() => closeEngine());

describe("OFF-HOUSE-KEEPERS-2: start tick is not bound to anything committed before the beacon", () => {
  it("two bundles with the same open/lock/beacon/secret/cards but different start ticks must not both verify", async () => {
    const ticks = [600, 615, 630, 645, 660, 690];
    const res: { tick: number; ok: boolean; outcome: string }[] = [];
    for (const warmTicks of ticks) {
      // Same signed open (made before the beacon existed) for every run; only the start tick the operator slides to differs.
      const b = await botballBundle({ warmTicks, questionIndex: 0, open: canonicalOpen("botball", 600) });
      const r = await verify(b, opts());
      res.push({ tick: b.startTick, ok: r.ok, outcome: b.verdict.outcome });
    }
    console.log("start tick sweep", JSON.stringify(res));
    expect(res.filter((x) => x.ok).length).toBeLessThanOrEqual(1);
    expect(res.find((x) => x.tick === 600)?.ok).toBe(true);
  }, 600_000);

  it("a bundle that only moves its startTick field fails verify", async () => {
    const b = await botballBundle({ warmTicks: 600 });
    expect((await verify(b, opts())).ok).toBe(true);
    const r = await verify({ ...b, startTick: b.startTick + 1 }, opts());
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => !c.ok)?.name).toMatch(/start tick is the one fixed/);
  }, 300_000);

  it("re-signing the open with a different openTick breaks the drand-bound start rule", async () => {
    const b = await botballBundle({ warmTicks: 600 });
    const r = await verify({ ...b, open: { ...b.open, openTick: b.open.openTick + 30 } }, opts());
    expect(r.ok).toBe(false);
  }, 300_000);
});

describe("OFF-HOUSE-KEEPERS-3: verify does not bind the initial snapshot to a live checkpoint", () => {
  it("bundle exposes a link to the last live checkpoint before the window (prevDigest of checkpoint 0 is checked)", async () => {
    const b = await botballBundle({ warmTicks: 600 });
    // Checkpoint 0 of a bundle recorded from a fabricated snapshot also verifies; correct behaviour needs a live anchor field.
    expect(Object.keys(b)).toContain("liveAnchor");
    expect((await verify(b, opts())).ok).toBe(true);
  }, 300_000);

  it("a bundle whose checkpoint 0 does not link to a signed live checkpoint fails", async () => {
    const b = await botballBundle({ warmTicks: 600 });
    const bad = { ...b, liveAnchor: { ...b.liveAnchor, stateHash: "00".repeat(32) } };
    const r = await verify(bad, opts());
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => !c.ok)?.name).toMatch(/live anchor signed/);
    const far = { ...b, liveAnchor: { ...b.liveAnchor, tick: b.startTick - 10_000 } };
    expect((await verify(far, opts())).ok).toBe(false);
  }, 300_000);
});
