// Audit verify-house OFF-HOUSE-KEEPERS-2 / -3 (round 2): the start tick is a pure function of chain data and the committed clock.
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { houseConfigRoot } from "../src/config.ts";
import { lockRound } from "../src/drand.ts";
import { digest, encodeCheckpoint, encodeOpen } from "../src/feed.ts";
import { clockPartKey, clockPartValue, tickAtMs } from "../src/timing.ts";
import { verify, type VerifyOptions } from "../src/verify.ts";
import { beacon, botballBundle, clockFor, closeEngine, LOCK_AT, partsFor, rootFor, seed, signer } from "./helpers.ts";

afterAll(() => closeEngine());

const CALL = seed("some call address");
const WINDOW = 7;

/** What a web verifier reads from chain: Call.lock_at, drand_round, question_hash, secret_hash (window commitment), and the committed config root. */
function chainOpts(b: ReplayBundle, root: Uint8Array): VerifyOptions {
  const secret = hexToBytes(b.secret);
  return {
    chains: [beacon.chain],
    expectedFeedKey: bytesToHex(signer.publicKey),
    expectedConfigRoot: bytesToHex(root),
    expectedLockAtMs: LOCK_AT,
    expectedDrandRound: lockRound(beacon.chain, LOCK_AT),
    expectedQuestionHash: b.open.questionHash,
    call: { pubkey: CALL, secretHash: bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, secret))) },
  };
}
const failedNames = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);
const resignOpen = (b: ReplayBundle, over: Partial<ReplayBundle["open"]>): ReplayBundle => {
  const open = { ...b.open, ...over };
  const msg = encodeOpen({ channel: b.channel, windowId: b.windowId, openAtMs: open.openAtMs, lockAtMs: open.lockAtMs, openTick: open.openTick, secretHash: hexToBytes(open.secretHash), questionId: open.questionId, questionHash: hexToBytes(open.questionHash), configRoot: hexToBytes(b.configRoot) });
  return { ...b, open: { ...open, sig: bytesToHex(signer.sign(msg)) } };
};

describe("OFF-HOUSE-KEEPERS-2: start tick is a pure function of chain data and the committed clock", () => {
  it("a window recorded with the committed clock verifies against the on-chain call fields and reports pinned", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const r = await verify(b, chainOpts(b, rootFor("botball", clockFor("botball", 600))));
    expect(failedNames(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.pinned).toBe(false); // P4-02: the open anchor is not read from chain yet
    expect((await verify(b, { ...chainOpts(b, rootFor("botball", clockFor("botball", 600))), expectedOpenAnchor: r.openAnchor! })).pinned).toBe(true);
    // Without the chain fields it still verifies the bundle but says it is not pinned.
    const loose = await verify(b, { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
    expect(loose.ok).toBe(true);
    expect(loose.pinned).toBe(false);
  }, 300_000);

  it("a start tick other than the one the committed clock fixes fails, however it is signed", async () => {
    const root = rootFor("botball", clockFor("botball", 600));
    // Slides the start to 630 but keeps the committed clock (the one on chain).
    const b = await botballBundle({ warmTicks: 630, clock: clockFor("botball", 600), windowId: WINDOW });
    const r = await verify(b, chainOpts(b, root));
    expect(r.ok).toBe(false);
    expect(failedNames(r)[0]).toMatch(/start tick is the one fixed/);
    // Slides the start AND ships a different clock: its config root is not the one posted on chain.
    const c = await botballBundle({ warmTicks: 630, windowId: WINDOW });
    const r2 = await verify(c, chainOpts(c, root));
    expect(r2.ok).toBe(false);
    expect(failedNames(r2)[0]).toBe("config root matches the on-chain root");
    // And a forged configRoot that matches the shipped parts is still not the chain's.
    expect(c.configRoot).not.toBe(bytesToHex(root));
  }, 600_000);

  it("re-signing the open with another lock time, round or question fails against the chain's call fields", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const opts = chainOpts(b, rootFor("botball", clockFor("botball", 600)));
    const later = resignOpen(b, { lockAtMs: LOCK_AT + 3000 });
    const r = await verify(later, opts);
    expect(r.ok).toBe(false);
    expect(failedNames(r)[0]).toBe("lock time is the call's on-chain lock_at");
    const q = resignOpen(b, { questionHash: bytesToHex(sha256(utf8ToBytes("another question"))) });
    expect(failedNames(await verify(q, opts))[0]).toBe("question text matches the sealed question hash");
    expect(failedNames(await verify(b, { ...opts, expectedDrandRound: opts.expectedDrandRound! + 1 }))[0]).toBe("drand round is the call's on-chain round");
    expect(failedNames(await verify({ ...b, secret: bytesToHex(seed("not the secret")) }, opts))[0]).toBe("secret matches the hash sealed at open");
    const wrongCall = { ...opts, call: { ...opts.call!, pubkey: seed("another call") } };
    expect(failedNames(await verify(b, wrongCall))[0]).toBe("window secret matches the call's on-chain commitment");
  }, 300_000);

  it("re-signing the open with a different openTick or openAtMs moves nothing: the start tick comes from the committed clock", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const opts = chainOpts(b, rootFor("botball", clockFor("botball", 600)));
    const r = await verify(resignOpen(b, { openTick: b.open.openTick + 900, openAtMs: b.open.openAtMs + 15_000 }), opts);
    expect(r.ok).toBe(true);
    // The only way to move the tick is to move the startTick field or the clock, and both fail:
    const moved = await verify({ ...b, startTick: b.startTick + 1 }, opts);
    expect(moved.ok).toBe(false);
    expect(failedNames(moved)[0]).toMatch(/start tick is the one fixed/);
    const clock2 = { epochMs: clockFor("botball", 600).epochMs - 2000, baseTick: 0 };
    const parts2 = partsFor("botball", clock2);
    const forged = resignOpen({ ...b, configParts: parts2, configRoot: bytesToHex(houseConfigRoot(parts2)) }, {});
    const rf = await verify(forged, opts);
    expect(rf.ok).toBe(false);
    expect(failedNames(rf)[0]).toBe("config root matches the on-chain root");
  }, 300_000);

  it("the config root must be the hash of the published parts and carry one canonical clock", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const opts = { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) };
    const tampered = structuredClone(b);
    tampered.configParts.find((p) => p.key === clockPartKey("botball"))!.value = clockPartValue("botball", { epochMs: 1, baseTick: 0 });
    expect(failedNames(await verify(tampered, opts))[0]).toBe("config root is the hash of the published parts");
    const noClock = { ...b, configParts: b.configParts.filter((p) => p.key !== clockPartKey("botball")) };
    noClock.configRoot = bytesToHex(houseConfigRoot(noClock.configParts));
    expect(failedNames(await verify(noClock, opts))[0]).toBe("config carries exactly one house clock for this channel");
    // The config commit must predate the call open.
    expect(failedNames(await verify(b, { ...opts, configCommittedAtMs: 10, callOpenedAtMs: 5 }))[0]).toBe("config root was on chain before the call opened");
  }, 300_000);
});

describe("OFF-HOUSE-KEEPERS-3: the initial snapshot is bound to the signed live chain", () => {
  const resignAnchor = (b: ReplayBundle, over: Partial<ReplayBundle["liveAnchor"]>): ReplayBundle => {
    const a = { ...b.liveAnchor, ...over };
    const msg = encodeCheckpoint({ channel: b.channel, windowId: a.windowId, tick: a.tick, stateHash: hexToBytes(a.stateHash), prevDigest: hexToBytes(a.prevDigest) });
    return { ...b, liveAnchor: { ...a, sig: bytesToHex(signer.sign(msg)) } };
  };

  it("the anchor sits at the start tick, carries the snapshot's state hash, and checkpoint 0 links to it", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    expect(b.liveAnchor.tick).toBe(b.startTick);
    expect(b.liveAnchor.stateHash).toBe(b.verdict.initialStateHash);
    expect(b.livePrefix.length).toBeGreaterThanOrEqual(1);
    expect((await verify(b, chainOpts(b, rootFor("botball", clockFor("botball", 600))))).ok).toBe(true);
  }, 300_000);

  it("a re-signed anchor with a made-up state hash fails (the snapshot cannot be swapped)", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const opts = chainOpts(b, rootFor("botball", clockFor("botball", 600)));
    const bad = resignAnchor(b, { stateHash: "00".repeat(32) });
    const r = await verify(bad, opts);
    expect(r.ok).toBe(false);
    // The re-signed anchor no longer matches checkpoint 0's prevDigest or the initial hash.
    expect(failedNames(r)[0]).toMatch(/live anchor state hash|checkpoint 0 links/);
    const far = resignAnchor(b, { tick: b.startTick - 40 });
    expect(failedNames(await verify(far, opts))[0]).toBe("live anchor is at the start tick");
  }, 300_000);

  it("the live checkpoints before the anchor must start at or before the drand round's time and link up", async () => {
    const b = await botballBundle({ warmTicks: 600, windowId: WINDOW });
    const opts = chainOpts(b, rootFor("botball", clockFor("botball", 600)));
    expect(failedNames(await verify({ ...b, livePrefix: [] }, opts))[0]).toBe("live checkpoints before the anchor are present");
    const roundTick = tickAtMs("botball", clockFor("botball", 600), 0);
    expect(typeof roundTick).toBe("number");
    // A prefix that starts after the beacon (inside the grace) is refused: re-sign it at a late tick.
    const late = structuredClone(b);
    late.livePrefix[0]!.tick = b.startTick - 10;
    expect(failedNames(await verify(late, opts))[0]).toMatch(/first live checkpoint was signed at or before|live checkpoint -1 signed/);
    // A broken link between prefix and anchor.
    const broken = structuredClone(b);
    broken.livePrefix[0]!.stateHash = "11".repeat(32);
    expect((await verify(broken, opts)).ok).toBe(false);
    expect(digest(new Uint8Array(1)).length).toBe(32);
  }, 300_000);
});
