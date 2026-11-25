// RT-C-1 (red team C): the operator must not be able to choose the window's initial world after the drand beacon is public.
// Fix: the window secret (so the on-chain commitment sha256("ONAIR_WINDOW_V1\0" || call || secret)) is DERIVED from the live world at
// open time (bindSecret), and verify() re-runs that world forward to the start tick. Two worlds cannot both verify for one call.
import { describe, expect, it } from "vitest";
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { lockRound } from "../src/drand.ts";
import { encodeOpen, secretHash } from "../src/feed.ts";
import { verify, type VerifyOptions } from "../src/verify.ts";
import { beacon, botballBundle, clockFor, LOCK_AT, rootFor, seed, signer } from "./helpers.ts";

const CALL = seed("some call address");
const commit = (secret: string) => bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, hexToBytes(secret))));
const opts = (b: ReplayBundle, onChainSecret: string): VerifyOptions => ({
  chains: [beacon.chain],
  expectedFeedKey: bytesToHex(signer.publicKey),
  expectedConfigRoot: bytesToHex(rootFor("botball", clockFor("botball", 600))),
  expectedLockAtMs: LOCK_AT,
  expectedDrandRound: lockRound(beacon.chain, LOCK_AT),
  expectedQuestionHash: b.open.questionHash,
  call: { pubkey: CALL, secretHash: commit(onChainSecret) },
});
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);
const resignOpen = (b: ReplayBundle, secret: string): ReplayBundle => {
  const open = { ...b.open, secretHash: bytesToHex(secretHash(hexToBytes(secret))) };
  const msg = encodeOpen({ channel: b.channel, windowId: b.windowId, openAtMs: open.openAtMs, lockAtMs: open.lockAtMs, openTick: open.openTick, secretHash: hexToBytes(open.secretHash), questionId: open.questionId, questionHash: hexToBytes(open.questionHash), configRoot: hexToBytes(b.configRoot) });
  return { ...b, secret, open: { ...open, sig: bytesToHex(signer.sign(msg)) } };
};

describe("RT-C-1 the initial world is bound to the on-chain window commitment", () => {
  it("an honest bundle verifies and is pinned; a bundle without bind cannot be pinned to a call", async () => {
    const a = await botballBundle({ windowId: 7, worldSeed: "world A" });
    const r = await verify(a, opts(a, a.secret));
    expect(failed(r)).toEqual([]);
    // P4-02: without the chain's open anchor a call-pinned window is not pinned; with it, it is.
    expect(r.pinned).toBe(false);
    expect((await verify(a, { ...opts(a, a.secret), expectedOpenAnchor: r.openAnchor! })).pinned).toBe(true);
    const { bind: _b, ...nobind } = a;
    const r2 = await verify(nobind as ReplayBundle, opts(a, a.secret));
    expect(r2.ok).toBe(false);
    expect(failed(r2)[0]).toMatch(/bind present/);
  }, 300_000);

  it("a second world cannot verify against the same on-chain call (equivocation fails)", async () => {
    const a = await botballBundle({ windowId: 7, worldSeed: "world A" });
    const b = await botballBundle({ windowId: 7, worldSeed: "world B" });
    expect(b.initial).not.toEqual(a.initial);
    const chainOpts = opts(a, a.secret); // the call committed to A's secret before the beacon
    expect((await verify(a, chainOpts)).ok).toBe(true);
    // B as the operator built it: its own derived secret does not match the commitment.
    const rb = await verify(b, chainOpts);
    expect(rb.ok).toBe(false);
    expect(failed(rb)[0]).toBe("window secret matches the call's on-chain commitment");
    // The attacker claims A's secret (re-signing the open message, it holds the feed key) but keeps B's world and B's bind:
    // the secret is not derived from B's bound world.
    const forged = await verify(resignOpen(b, a.secret), chainOpts);
    expect(forged.ok).toBe(false);
    expect(failed(forged)).toContain("window secret is derived from the bound live world");
    // Same, with A's bind but B's world: the start-tick world is not A's world run forward.
    const swapped = await verify({ ...resignOpen(b, a.secret), ...(a.bind ? { bind: a.bind } : {}) }, chainOpts);
    expect(swapped.ok).toBe(false);
    expect(failed(swapped)[0]).toBe("start-tick world is the bound world run forward");
  }, 600_000);
});
