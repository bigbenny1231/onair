/** Final off-chain round (web): Higher or Lower pack seed round, operator-trusted replays. */
import { describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { beacon, closeEngine, engine, engineAttestedBundle, hiloBundle, signer } from "../../../packages/house-sim/test/helpers";
import * as sim from "../../../packages/house-sim/src/index.ts";
import { bytesToHex, concatBytes, sha256, utf8ToBytes } from "../../../packages/house-sim/src/bytes.ts";
import { solanaHouse } from "./house";
import type { CallView, ChainPort } from "./port";
import { afterAll } from "vitest";

afterAll(() => closeEngine());

async function run(bundle: any, over: { calls?: Record<string, Partial<CallView>>; gap?: Record<number, Partial<CallView>>; index?: number; rounds?: (stream: string, index: number, n: number) => number[]; engine?: boolean } = {}) {
  const callAddr = getAddressDecoder().decode(new Uint8Array(32).fill(9));
  const secretHash = bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), new Uint8Array(32).fill(9), Uint8Array.from(Buffer.from(bundle.secret, "hex")))));
  const call: Partial<CallView> = { stream: "S", index: over.index ?? 0, questionHash: bundle.open.questionHash, lockAt: bundle.open.lockAtMs / 1000, drandRound: bundle.drand.round, secretHash, openedAt: 1_700_000_100 };
  const outcome = bundle.verdict.outcome === "YES" ? 1 : bundle.verdict.outcome === "NO" ? 2 : 3;
  const asked: { index: number; n: number }[] = [];
  const port = {
    call: async (a: string) => (over.calls?.[a] ?? call) as CallView, stream: async () => ({ creator: "C", isHouse: true }), feedKey: async () => getAddressDecoder().decode(signer.publicKey),
    verdict: async () => ({ evidenceRoot: bundle.verdict.checkpointRoot, outcome }),
    configCommit: async (_c: string, root: string) => (root === bundle.configRoot ? { hash: bundle.configRoot, committedAt: 1_700_000_000 } : { hash: root, committedAt: 1_700_000_101 }),
    callAt: async (_s: string, i: number) => ({ address: `gap${i}`, view: over.gap?.[i] as CallView | undefined }),
    callRoundsBefore: async (stream: string, index: number, n: number) => { asked.push({ index, n }); return over.rounds ? over.rounds(stream, index, n) : []; },
  } as unknown as ChainPort;
  const anchor = (await sim.verify(bundle as never, { chains: [beacon.chain as never], ...(over.engine ? { engine: engine() as never } : {}), call: { pubkey: new Uint8Array(32).fill(9), secretHash } })).openAnchor;
  const indexer = { commitments: async () => (anchor ? [{ address: "X", subject: "S", hash: anchor, committedAt: 1_700_000_101 }] : []) } as never;
  const house = solanaHouse({
    feed: { hello: { drandChain: beacon.chain }, live: () => true } as never, relayUrl: "http://relay", port, indexer, cluster: "localnet", trustRelayDrand: true,
    resolve: () => ({ address: callAddr, streamId: "hilo" }),
    fetch: (async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(bundle)) })) as never,
    ...(over.engine ? { engine: async () => engine() as never } : {}),
  });
  await house.replay("c1");
  return { r: await house.verify({ callId: "c1" } as never), asked };
}

describe("Higher or Lower: the pack seed round is the lock round of the call before the pack's FIRST window", () => {
  it("window k of a pack (question id k) is checked against call index-k-1, not index-1", async () => {
    const b = await hiloBundle(3, 21); // question id 3: the 4th window of its pack
    const seedRound = (b.question as { seed: { round: number } }).seed.round;
    // call index 10 is window 3, so the pack's seed is the lock round of call 6; rounds come nearest first (calls 9, 8, 7, 6)
    const rounds = (_s: string, _i: number, n: number) => [5009, 5008, 5007, seedRound].slice(0, n).concat(Array(Math.max(0, n - 4)).fill(1));
    const { r, asked } = await run(b, { index: 10, rounds });
    expect(asked[0]).toEqual({ index: 10, n: 4 });
    expect(r.detail ?? "").not.toMatch(/pack seed round is the one fixed on chain/);
    expect(r.ok).toBe(true);
  }, 300_000);
  it("an operator that seeded from another round is still caught", async () => {
    const b = await hiloBundle(3, 21);
    const { r } = await run(b, { index: 10, rounds: (_s, _i, n) => [5009, 5008, 5007, 5006].slice(0, n) });
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/pack seed round is the one fixed on chain/);
  }, 300_000);
  it("the first window after a fresh start (no call before the pack) replays OK and says its seed is not pinned, never 'does not match' (fin-off2)", async () => {
    const b = await hiloBundle(3, 21);
    const { r } = await run(b, { index: 2, rounds: () => [] });
    expect(r.ok).toBe(true);
    expect(r.seedPinned).toBe(false);
    expect(r.independent).toBe(false);
    expect(r.detail).toMatch(/seed is not pinned to the chain/);
    expect(r.detail).not.toMatch(/does not match|Check failed/);
  }, 300_000);
  it("a pack that names its seed call (seed.call) is pinned to it however many other calls sit between (fin-off2)", async () => {
    const b = await hiloBundle(3, 21);
    const seed = (b.question as { seed: { round: number; call?: string } }).seed;
    seed.call = "SeedCall";
    // call 10 is window 3, so the pack's first window is call 7; two extra calls (5 and 6) came after the seed call 4, so counting would name call 6
    // ZR5 (L7): the seed call must be the LATEST one that locked: the extra calls 5 and 6 were opened and voided by the operator before lock (phase VOIDED, reason OPERATOR)
    const calls = { SeedCall: { stream: "S", index: 4, drandRound: seed.round, phase: 2 } };
    const gap = { 5: { stream: "S", index: 5, drandRound: 1, phase: 3, voidReason: 4 }, 6: { stream: "S", index: 6, drandRound: 1, phase: 3, voidReason: 4 } };
    const ok = await run(b, { index: 10, calls, gap, rounds: () => [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] });
    expect(ok.r.ok).toBe(true);
    expect(ok.r.seedPinned).toBeUndefined();
    expect(ok.asked).toHaveLength(0); // no counting needed
    // an extra call between that DID lock (the operator naming an older locked call than the latest): a failure, with the latest locked call's round expected
    const locked = await run(b, { index: 10, calls, gap: { ...gap, 6: { stream: "S", index: 6, drandRound: 77, phase: 1 } } });
    expect(locked.r.ok).toBe(false);
    expect(locked.r.detail ?? "").toMatch(/not the latest call that locked/);
    // the calls between cannot be read: replayed, the seed reported as not pinned, never as a mismatch
    const unread = await run(b, { index: 10, calls, gap: { 5: gap[5] } });
    expect(unread.r.ok).toBe(true);
    expect(unread.r.seedPinned).toBe(false);
    // the named call locked at another round, is on another stream, or is not before the pack: a failure
    for (const [bad, why] of [[{ stream: "S", index: 4, drandRound: seed.round + 1 }, /not the lock round of the call it names/], [{ stream: "Other", index: 4, drandRound: seed.round }, /another stream/], [{ stream: "S", index: 8, drandRound: seed.round }, /not before the pack's first window/]] as const) {
      const r = await run(b, { index: 10, calls: { SeedCall: bad } });
      expect(r.r.ok, why.source).toBe(false);
      expect(r.r.detail ?? "").toMatch(why);
    }
  }, 600_000);
});

describe("an honest LLM headline window that is only operator-trusted replays OK", () => {
  it("passes with independent=false and a detail that says operator-trusted, never 'does not match'", async () => {
    const b = await engineAttestedBundle();
    const { r } = await run(b, { engine: true });
    expect(r.ok).toBe(true);
    expect(r.independent).toBe(false);
    expect(r.trust).toBe("operator-trusted");
    expect(r.detail).toMatch(/operator-trusted/);
  }, 300_000);
});
