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

async function run(bundle: any, over: { index?: number; rounds?: (stream: string, index: number, n: number) => number[]; engine?: boolean } = {}) {
  const callAddr = getAddressDecoder().decode(new Uint8Array(32).fill(9));
  const secretHash = bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), new Uint8Array(32).fill(9), Uint8Array.from(Buffer.from(bundle.secret, "hex")))));
  const call: Partial<CallView> = { stream: "S", index: over.index ?? 0, questionHash: bundle.open.questionHash, lockAt: bundle.open.lockAtMs / 1000, drandRound: bundle.drand.round, secretHash, openedAt: 1_700_000_100 };
  const outcome = bundle.verdict.outcome === "YES" ? 1 : bundle.verdict.outcome === "NO" ? 2 : 3;
  const asked: { index: number; n: number }[] = [];
  const port = {
    call: async () => call, stream: async () => ({ creator: "C", isHouse: true }), feedKey: async () => getAddressDecoder().decode(signer.publicKey),
    verdict: async () => ({ evidenceRoot: bundle.verdict.checkpointRoot, outcome }),
    configCommit: async (_c: string, root: string) => (root === bundle.configRoot ? { hash: bundle.configRoot, committedAt: 1_700_000_000 } : { hash: root, committedAt: 1_700_000_101 }),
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
  it("the first window after a fresh start (no call before the pack) stays unpinned", async () => {
    const b = await hiloBundle(3, 21);
    const { r, asked } = await run(b, { index: 2, rounds: () => [] });
    expect(asked.every((a) => a.n === 80)).toBe(true);
    expect(r.ok).toBe(false);
  }, 300_000);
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
