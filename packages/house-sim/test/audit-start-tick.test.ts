// Audit verify-house: OFF-HOUSE-KEEPERS-2 and -3. Asserts CORRECT behaviour (fails today).
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex } from "../src/bytes.ts";
import { verify } from "../src/verify.ts";
import { botballBundle, closeEngine, signer, beacon } from "./helpers.ts";

const opts = () => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
afterAll(() => closeEngine());

describe("OFF-HOUSE-KEEPERS-2: start tick is not bound to anything committed before the beacon", () => {
  it("two bundles with the same open/lock/beacon/secret/cards but different start ticks must not both verify", async () => {
    const ticks = [600, 615, 630, 645, 660, 690];
    const res: { tick: number; ok: boolean; outcome: string }[] = [];
    for (const warmTicks of ticks) {
      const b = await botballBundle({ warmTicks, questionIndex: 0 });
      const r = await verify(b, opts());
      res.push({ tick: b.startTick, ok: r.ok, outcome: b.verdict.outcome });
    }
    console.log("start tick sweep", JSON.stringify(res));
    expect(res.filter((x) => x.ok).length).toBeLessThanOrEqual(1);
  }, 600_000);
});

describe("OFF-HOUSE-KEEPERS-3: verify does not bind the initial snapshot to a live checkpoint", () => {
  it("bundle exposes a link to the last live checkpoint before the window (prevDigest of checkpoint 0 is checked)", async () => {
    const b = await botballBundle({ warmTicks: 600 });
    // Checkpoint 0 of a bundle recorded from a fabricated snapshot also verifies; correct behaviour needs a live anchor field.
    expect(Object.keys(b)).toContain("liveAnchor");
    expect((await verify(b, opts())).ok).toBe(true);
  }, 300_000);
});
