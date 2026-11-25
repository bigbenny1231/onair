// Round 2 of the zero-residual fixes for P4 (house-sim side): re-derivable headline moves, independent attestation key, derived Hilo pack id,
// pinned needs the chain's anchors, the anchor binds the call, the committed model ids.
import { afterAll, describe, expect, it } from "vitest";
import { base58Decode, bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { lockRound } from "../src/drand.ts";
import { ATTEST_DECLINE } from "../src/attest.ts";
import { derivePack, hiloPackId } from "../src/hilo/dataset.ts";
import { SAMPLE_FACT_SETS } from "../src/hilo/facts.ts";
import { openAnchorCommitment } from "../src/feed.ts";
import { HEADLINE_REQUEST_VECTOR_CTX, headlineChatBody, headlineModelId, headlineModelPartValue, headlineSpecHash, ollamaRederiver, parseHeadlineModelPart, stableJson, type RederiveFn } from "../src/headline-model.ts";
import { verify, type VerifyOptions } from "../src/verify.ts";
import { ATTEST_KEY_HEX, attestedMoves, beacon, clockFor, closeEngine, engine, engineAttestedBundle, hiloBundle, LOCAL_MODEL, LOCK_AT, PACK_SEED_ROUND, rootFor, seed, signer, testPackSeed } from "./helpers.ts";
import { ATTEST_KEY_PART } from "../src/attest.ts";
import { HEADLINE_MODEL_IDS_PART, HEADLINE_MODEL_PART } from "../src/headline-model.ts";

afterAll(() => closeEngine());

const CALL = seed("zr-p45r2 call address");
const commit = (secret: string) => bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, hexToBytes(secret))));
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const localParts = (modelId = headlineModelId(LOCAL_MODEL.model, LOCAL_MODEL.manifest)) => [
  { key: ATTEST_KEY_PART, value: ATTEST_KEY_HEX },
  { key: HEADLINE_MODEL_IDS_PART, value: modelId },
  { key: HEADLINE_MODEL_PART, value: headlineModelPartValue(LOCAL_MODEL.model, LOCAL_MODEL.manifest) },
];
const pinOpts = (b: ReplayBundle, extra = localParts()): VerifyOptions => ({
  chains: [beacon.chain],
  engine: engine(),
  expectedFeedKey: bytesToHex(signer.publicKey),
  expectedConfigRoot: bytesToHex(rootFor(b.channel, clockFor(b.channel, b.startTick), b.channel === "engine-room" ? extra : [], 22_000)),
  expectedLockAtMs: LOCK_AT,
  expectedDrandRound: lockRound(beacon.chain, LOCK_AT),
  expectedQuestionHash: b.open.questionHash,
  call: { pubkey: CALL, secretHash: commit(b.secret) },
});
const modelSays: RederiveFn = async (ctx) => {
  const m = attestedMoves.get(ctx.fen);
  return !m || m === ATTEST_DECLINE ? null : m;
};

describe("P4-01 independence: the committed local model re-derives every attested move", () => {
  it("an honest local-model window re-derives, is gateway-attested by rederivation, and pins once the chain anchor is given", async () => {
    const b = await engineAttestedBundle({ local: true });
    const seen: string[] = [];
    const rederiveMove: RederiveFn = async (ctx) => {
      seen.push(ctx.model);
      expect(ctx.legal.length).toBeGreaterThan(0);
      expect(["white", "black"]).toContain(ctx.side);
      return modelSays(ctx);
    };
    const first = await verify(b, { ...pinOpts(b), rederiveMove });
    expect(failed(first)).toEqual([]);
    expect(first.trust).toBe("gateway-attested");
    expect(first.attestCheck).toBe("rederived");
    expect(seen.length).toBeGreaterThan(8);
    expect(first.pinned).toBe(false); // no chain anchor yet
    const r = await verify(b, { ...pinOpts(b), rederiveMove, expectedOpenAnchor: first.openAnchor! });
    expect(r.pinned).toBe(true);
    // without a rederiver and without an independent key the signature alone is operator-trusted
    const solo = await verify(b, pinOpts(b));
    expect(solo.trust).toBe("operator-trusted");
    expect(solo.pinned).toBe(false);
  }, 600_000);

  it("a move the committed model does not give fails verify (the operator picked it), and so does a model that gives no legal move", async () => {
    const b = await engineAttestedBundle({ local: true });
    const wrong: RederiveFn = async (ctx) => (ctx.legal.find((m) => m !== attestedMoves.get(ctx.fen)) ?? null);
    const r = await verify(b, { ...pinOpts(b), rederiveMove: wrong });
    expect(r.ok).toBe(false);
    expect(r.checks.at(-1)!.detail).toMatch(/the committed model answers/);
    const none: RederiveFn = async () => null;
    const r2 = await verify(b, { ...pinOpts(b), rederiveMove: none });
    expect(r2.ok).toBe(false);
    expect(r2.checks.at(-1)!.detail).toMatch(/gives no legal move/);
    // an outage of the verifier's own model never passes
    const down: RederiveFn = async () => { throw new Error("ollama down"); };
    const r3 = await verify(b, { ...pinOpts(b), rederiveMove: down });
    expect(r3.ok).toBe(false);
    expect(r3.trust).not.toBe("gateway-attested");
  }, 600_000);

  it("a decline is re-derived too: the model must also give no legal move", async () => {
    const b = await engineAttestedBundle({ local: true, decline: true });
    expect(b.attestations!.some((a) => a.move === ATTEST_DECLINE)).toBe(true);
    const r = await verify(b, { ...pinOpts(b), rederiveMove: modelSays });
    expect(failed(r)).toEqual([]);
    expect(r.attestCheck).toBe("rederived");
  }, 600_000);

  it("an attestation naming a model the config does not list fails; so does a bundle whose config commits no model ids", async () => {
    const b = await engineAttestedBundle({ modelId: "claude-opus-5-5" });
    const r = await verify(b, { ...pinOpts(b, [{ key: ATTEST_KEY_PART, value: ATTEST_KEY_HEX }, { key: HEADLINE_MODEL_IDS_PART, value: "claude-haiku-5-5" }]), expectedAttestKey: ATTEST_KEY_HEX });
    expect(r.ok).toBe(false);
    expect(r.checks.at(-1)!.detail).toMatch(/which the committed config does not list/);
    const c = await engineAttestedBundle({ noModelIds: true });
    const noIds = await verify(c, { ...pinOpts(c, [{ key: ATTEST_KEY_PART, value: ATTEST_KEY_HEX }]), expectedAttestKey: ATTEST_KEY_HEX });
    expect(noIds.ok).toBe(false);
    expect(failed(noIds)).toContain("config commits the model ids the gateway may attest with");
  }, 600_000);

  it("a model part for another prompt or request spec is not this verifier's (it is ignored, so nothing re-derives)", () => {
    const good = headlineModelPartValue("m:1", "cd".repeat(32));
    expect(parseHeadlineModelPart(good)).toEqual({ model: "m:1", manifest: "cd".repeat(32) });
    expect(parseHeadlineModelPart(good.replace(headlineSpecHash(), "00".repeat(32)))).toBeNull();
    expect(parseHeadlineModelPart("none")).toBeNull();
    expect(parseHeadlineModelPart(undefined)).toBeNull();
    expect(parseHeadlineModelPart(headlineModelPartValue("m:1", "short").replace("short", "xyz"))).toBeNull();
  });

  it("the request body is fixed (test vector shared with the gateway) and sorts the legal moves", () => {
    const body = headlineChatBody("m:1", HEADLINE_REQUEST_VECTOR_CTX);
    expect(bytesToHex(sha256(utf8ToBytes(stableJson(body))))).toBe(REQUEST_VECTOR);
    const shuffled = headlineChatBody("m:1", { ...HEADLINE_REQUEST_VECTOR_CTX, legal: ["g8f6", "a7a6", "e7e5"] });
    expect(stableJson(shuffled)).toBe(stableJson(body));
    expect((body.options as Record<string, number>).temperature).toBe(0);
    expect((body.options as Record<string, number>).top_k).toBe(1);
  });

  it("ollamaRederiver refuses a different manifest digest, asks the pinned model and maps illegal answers to null", async () => {
    const ctx = { ...HEADLINE_REQUEST_VECTOR_CTX, model: "m:1", manifest: "cd".repeat(32) };
    let reply = '{"move":"e7e5"}';
    const calls: string[] = [];
    const mk = (digest: string): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "m:1", digest }] }));
      expect(JSON.parse(String(init?.body)).model).toBe("m:1");
      return new Response(JSON.stringify({ message: { content: reply } }));
    }) as typeof fetch;
    await expect(ollamaRederiver({ baseUrl: "http://x:11434", fetchImpl: mk("ee".repeat(32)) })(ctx)).rejects.toThrow(/committed manifest digest/);
    const ok = ollamaRederiver({ baseUrl: "http://x:11434/", fetchImpl: mk(`sha256:${"cd".repeat(32)}`) });
    expect(await ok(ctx)).toBe("e7e5");
    reply = '{"move":"a1a8"}';
    expect(await ok(ctx)).toBeNull();
    reply = "not json";
    expect(await ok(ctx)).toBeNull();
    expect(calls.filter((c) => c.endsWith("/api/tags")).length).toBe(2); // one check per model (the failed one was not cached)
  });
});

const REQUEST_VECTOR = "16d5cc00de53cda5909c37393c4bc9b83dce6280052d1b14ae8488c254b2b496";

describe("P4-03 the pack id is derived from the seed round", () => {
  it("derivePack refuses a free-text pack id; verify refuses a bundle whose seed carries one", async () => {
    const seedOk = testPackSeed();
    expect(seedOk.packId).toBe(hiloPackId(seedOk.round));
    expect(() => derivePack(SAMPLE_FACT_SETS, { ...seedOk, packId: "grind-me-17" })).toThrow(/pack id must be hilo-/);
    const b = await hiloBundle();
    const t = clone(b);
    const q = t.question as Extract<ReplayBundle["question"], { channel: "hilo" }>;
    q.seed = { ...q.seed!, packId: "grind-me-17" };
    const r = await verify(t, { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toBe("pack id is derived from the seed round (hilo-<round>)");
  }, 300_000);

  it("a pack is a pure function of the round: another round gives another pack, the same round the same pack", () => {
    const s1 = testPackSeed();
    const a = derivePack(SAMPLE_FACT_SETS, s1);
    const b = derivePack(SAMPLE_FACT_SETS, { ...s1 });
    expect(a.pack.root).toBe(b.pack.root);
    const round2 = PACK_SEED_ROUND + 1;
    const c = derivePack(SAMPLE_FACT_SETS, { round: round2, signature: beacon.sign(round2), packId: hiloPackId(round2), count: s1.count });
    expect(c.pack.root).not.toBe(a.pack.root);
  });
});

describe("P4-02 the open anchor binds the call", () => {
  it("the commitment changes with the call address; base58 decodes a Solana address to 32 bytes", () => {
    const m = new Uint8Array([1, 2, 3]);
    const d = new Uint8Array(32).fill(7);
    const legacy = bytesToHex(openAnchorCommitment(m, d));
    const withCall = bytesToHex(openAnchorCommitment(m, d, CALL));
    const other = bytesToHex(openAnchorCommitment(m, d, seed("another call")));
    expect(new Set([legacy, withCall, other]).size).toBe(3);
    expect(base58Decode("11111111111111111111111111111111")).toEqual(new Uint8Array(32));
    expect(base58Decode("So11111111111111111111111111111111111111112")!.length).toBe(32);
    expect(base58Decode("0OIl")).toBeNull();
  });
});
