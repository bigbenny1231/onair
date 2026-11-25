// Zero-residual round, package P4 (house-runner): P4-01 attested headline calls on Real streams, P4-02 open anchor, P4-03 derived Hilo
// pack, P4-04 pinned gateway fingerprint, P4-05 void rate and /voids, P4-06 feed worker and committed open timeout, P4-07 trust, P4-11
// headline boundary pairing.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it } from "vitest";
import {
  attestationMsg,
  attestDecisionKey,
  attestRecordHash,
  historyHashOf,
  headlineModelPartValue,
  bytesToHex,
  encodeCheckpoint,
  digest,
  hexToBytes,
  houseConfigRoot,
  lockRound,
  openAnchorCommitment,
  OPEN_MS,
  positionHashOf,
  sha256,
  signerFromSeed,
  UciClient,
  utf8ToBytes,
  verify,
  type ReplayBundle,
} from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { getAddressDecoder } from "@solana/kit";
import { AiGateway } from "../src/ai.ts";
import { configParts } from "../src/runner.ts";
import { loadConfig } from "../src/config.ts";
import { FeedWorkerHost } from "../src/feed-host.ts";
import { LoggingChainAdapter } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());

const gatewayKey = signerFromSeed(sha256(utf8ToBytes("zr-p4 gateway attestation key (test only)")));
const GW_PUB = bytesToHex(gatewayKey.publicKey);
const FP = "ab".repeat(32);
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

const LOCAL = { model: "gemma4:e2b", manifest: "cd".repeat(32), modelId: `ollama:gemma4:e2b@sha256:${"cd".repeat(32)}`, part: headlineModelPartValue("gemma4:e2b", "cd".repeat(32)) };

/**
 * A stand-in for the AI gateway: fingerprint, and single-shot signed moves (the last legal move), like services/ai-gateway. The legal moves are
 * the sim's own (`legal` is set by the test), as the real gateway derives them from the FEN; each answer carries a hash-chained log proof.
 */
function fakeGateway(o: { key?: string | null; local?: boolean } = {}) {
  const decided = new Map<string, { move: string; seq: number; prev: string; h: string }>();
  const log: { seq: number; prev: string; h: string }[] = [];
  const state = { down: false, asked: 0, plies: new Map<number, number>(), modes: [] as string[], rewrite: false, legal: (): string[] => [], bodies: [] as Record<string, unknown>[] };
  const head = () => (log.length ? { seq: log.length, h: log[log.length - 1]!.h } : { seq: 0, h: "0".repeat(64) });
  const fetchImpl = async (url: string, init: { body?: string }) => {
    if (state.down) return { ok: false, status: 503, json: async () => ({}) };
    if (url.endsWith("/v1/fingerprint")) return { ok: true, status: 200, json: async () => ({ hash: FP, attestKey: o.key === undefined ? GW_PUB : o.key, models: {}, prompts: {}, headline: { cloudModelIds: ["claude-haiku-5-5"], local: o.local ? LOCAL : null }, attestLogHead: head() }) };
    if (url.endsWith("/v1/attest/headline_move")) {
      state.asked += 1;
      const b = JSON.parse(init.body!) as { configRoot: string; windowId: number; ply: number; fen: string; mode?: string; history: string[] };
      state.bodies.push(b as never);
      state.modes.push(b.mode ?? "cloud");
      state.plies.set(b.ply, (state.plies.get(b.ply) ?? 0) + 1);
      const posHash = bytesToHex(positionHashOf(b.fen));
      const mode = b.mode === "local" ? ("local" as const) : ("cloud" as const);
      const histHash = bytesToHex(historyHashOf(b.history));
      const key = attestDecisionKey(mode, posHash, histHash);
      const modelId = mode === "local" ? LOCAL.modelId : "claude-haiku-5-5";
      if (!decided.has(key)) {
        const legal = state.legal();
        const prev = log.length ? log[log.length - 1]!.h : "0".repeat(64);
        const move = legal[legal.length - 1]!;
        const rec = { seq: log.length + 1, prev, h: attestRecordHash({ prev, seq: log.length + 1, key, move, modelId, illegal: 0, mode }) };
        log.push(rec);
        decided.set(key, { move, ...rec });
      }
      const d = decided.get(key)!;
      // a gateway that rewrote its log (an operator re-rolling) answers with a different line for a seq the runner saw
      const record = state.rewrite ? { seq: d.seq, prev: d.prev, h: "ee".repeat(32) } : { seq: d.seq, prev: d.prev, h: d.h };
      const a = { windowId: b.windowId, ply: b.ply, positionHash: posHash, historyHash: histHash, mode, log: record, illegal: 0, modelId, move: d.move };
      const sig = bytesToHex(gatewayKey.sign(attestationMsg(hexToBytes(b.configRoot), a)));
      return { ok: true, status: 200, json: async () => ({ attestation: { ...a, sig }, key: GW_PUB, proof: { record, head: state.rewrite ? { seq: log.length, h: "ee".repeat(32) } : head() } }) };
    }
    if (url.endsWith("/v1/run")) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, state };
}
const gatewayOf = (fetchImpl: ReturnType<typeof fakeGateway>["fetchImpl"]) => new AiGateway({ url: "http://gateway.test", deadlineMs: 2000, fetchImpl });

class PlayChain extends LoggingChainAdapter {
  override modeFor(): "play" {
    return "play";
  }
}

class RealChain extends LoggingChainAdapter {
  override modeFor(): "play" {
    return "real" as never;
  }
}

describe("P4-01 Real-mode streams take calls on the headline game with gateway-attested moves", () => {
  it("opens and plays windows on an LLM game, records every move's attestation, labels them gateway-attested and verifies", async () => {
    const gw = fakeGateway();
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "", headlineRealStreams: "independent-key" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    expect(env.runner.gateway!.attestKey).toBe(GW_PUB);
    await env.runUntil(T0 + 55_000, 500);
    const open = env.of("phase", "engine-room").find((e) => e.phase === "open")!;
    expect(open).toBeDefined();
    expect(open.trust).toBe("gateway-attested");
    const verdict = env.of("verdict", "engine-room")[0]!;
    expect(verdict.trust).toBe("gateway-attested");
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    expect((bundle.display as { trust?: string }).trust).toBe("gateway-attested");
    expect(bundle.attestations!.length).toBeGreaterThanOrEqual(bundle.inputs.length);
    expect(new Set(bundle.attestations!.map((a) => a.ply)).size).toBe(bundle.attestations!.length); // one per ply
    // final integration: the gateway's decision-log head at the bind goes into the open anchor; every attestation carries the log line after it
    const head = bundle.bind!.attestHead!;
    expect(head).toMatchObject({ seq: expect.any(Number), h: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(bundle.attestations!.every((a) => !!a.log && a.log.seq > head.seq)).toBe(true);
    // the key and the fingerprint are committed in the config root
    expect(bundle.configParts.find((p) => p.key === "gateway.attest.key")!.value).toBe(GW_PUB);
    expect(bundle.configParts.find((p) => p.key === "gateway.fingerprint")!.value).toBe(FP);
    expect(bundle.configParts.find((p) => p.key === "gateway.headline.model-ids")!.value).toBe("claude-haiku-5-5");
    expect(bundle.configParts.find((p) => p.key === "gateway.headline.model")!.value).toBe("none");
    const base = { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot), expectedGatewayFingerprint: FP };
    // a key only the operator named is not an independent check: without the independent key the label is operator-trusted
    const solo = await verify(bundle, base);
    expect(failed(solo)).toEqual([]);
    expect(solo.trust).toBe("operator-trusted");
    const r = await verify(bundle, { ...base, expectedAttestKey: GW_PUB });
    expect(failed(r)).toEqual([]);
    expect(r.trust).toBe("gateway-attested");
    expect(r.attestCheck).toBe("expected-key");
    expect((env.runner.engineRoom!.status() as { trust: { current: string; played: Record<string, number> } }).trust.played["gateway-attested"]).toBeGreaterThan(0);
    // an operator who re-rolled: a second attestation for a ply, or another move under the same signature, fails verify
    const tampered = JSON.parse(JSON.stringify(bundle)) as ReplayBundle;
    tampered.attestations![0]!.move = tampered.attestations![0]!.move === "a2a3" ? "a2a4" : "a2a3";
    expect(failed(await verify(tampered, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey) }))[0]).toMatch(/signed by the pinned gateway key/);
    // the request carried only the position and the game: no legal list, no deadline (the gateway derives and decides them)
    const sent = gw.state.bodies[0]!;
    expect(sent.legalMoves).toBeUndefined();
    expect(sent.deadlineMs).toBeUndefined();
    expect(Array.isArray(sent.history)).toBe(true);
  }, 240_000);

  it("by default (HEADLINE_REAL_STREAMS=off) a Real-mode stream takes no call on the headline game, even with a gateway key: a key the operator chose proves nothing against the operator", async () => {
    const gw = fakeGateway();
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    expect(env.runner.cfg.headlineRealStreams).toBe("off");
    await env.runUntil(T0 + 40_000, 500);
    expect(env.of("phase", "engine-room").filter((e) => e.phase === "open")).toHaveLength(0);
    expect(gw.state.asked).toBe(0);
    expect((env.runner.engineRoom!.status() as { headline: { realStreams: string; independent: boolean } }).headline).toMatchObject({ realStreams: "off", independent: false });
  }, 120_000);

  it("a Play-mode stream still airs and takes calls on the headline game by default, labelled operator-trusted (the feature is not cut)", async () => {
    const gw = fakeGateway();
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new PlayChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    await env.runUntil(T0 + 55_000, 500);
    const open = env.of("phase", "engine-room").find((e) => e.phase === "open")!;
    expect(open).toBeDefined();
    expect(open.trust).toBe("operator-trusted");
  }, 240_000);

  it("HEADLINE_REAL_STREAMS=rederivable: the local model plays under its own name, its manifest is committed, every move re-derives and the window is gateway-attested by rederivation", async () => {
    const gw = fakeGateway({ local: true });
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: LOCAL.model }, { kind: "input", name: LOCAL.model }] },
      cfg: { headlineUtc: "", headlineRealStreams: "rederivable" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    expect(env.runner.cfg.headlineModels).toEqual([LOCAL.model, LOCAL.model]);
    await env.runUntil(T0 + 55_000, 500);
    expect(gw.state.modes.every((m) => m === "local")).toBe(true);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    expect(bundle.configParts.find((p) => p.key === "gateway.headline.model")!.value).toBe(LOCAL.part);
    expect(bundle.configParts.find((p) => p.key === "gateway.headline.model-ids")!.value).toBe(LOCAL.modelId);
    expect(bundle.configParts.find((p) => p.key === "chess.headline-models")!.value).toBe(`${LOCAL.model},${LOCAL.model}`);
    const legalAt = new Map<string, string>();
    const rederiveMove = async (ctx: { fen: string; legal: string[]; model: string; manifest: string }) => {
      expect(ctx.model).toBe(LOCAL.model);
      expect(ctx.manifest).toBe(LOCAL.manifest);
      const m = ctx.legal[ctx.legal.length - 1]!; // the fake model's rule: the last legal move (the order is the sim's own)
      legalAt.set(ctx.fen, m);
      return m;
    };
    const r = await verify(bundle, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot), rederiveMove });
    expect(failed(r)).toEqual([]);
    expect(r.trust).toBe("gateway-attested");
    expect(r.attestCheck).toBe("rederived");
    expect(legalAt.size).toBeGreaterThan(5);
  }, 240_000);

  it("HEADLINE_REAL_STREAMS=rederivable without a local model on the gateway falls back to no Real-mode headline calls", async () => {
    const gw = fakeGateway({ local: false });
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "a" }, { kind: "input", name: "b" }] },
      cfg: { headlineUtc: "", headlineRealStreams: "rederivable" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    await env.runUntil(T0 + 40_000, 500);
    expect(env.of("phase", "engine-room").filter((e) => e.phase === "open")).toHaveLength(0);
  }, 120_000);

  it("a gateway whose decision log was rewritten (a re-roll) is refused by the runner's own witness: the ply is not attested and the Real-mode window voids", async () => {
    const gw = fakeGateway();
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "", headlineRealStreams: "independent-key" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    await env.runUntil(T0 + 30_000, 500);
    expect(env.of("phase", "engine-room").some((e) => e.phase === "open")).toBe(true);
    gw.state.rewrite = true;
    await env.runUntil(T0 + 70_000, 500);
    const voids = env.of("verdict", "engine-room").filter((e) => e.outcome === "VOID");
    expect(voids.length).toBeGreaterThan(0);
    expect(String(voids[0]!.reason)).toMatch(/not attested/);
  }, 240_000);

  it("a gateway that is down on a Real-mode stream opens nothing; a window already playing is voided (never played on an unattested move)", async () => {
    const gw = fakeGateway();
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "", headlineRealStreams: "independent-key" },
    });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    await env.runUntil(T0 + 30_000, 500); // window 1 is open and about to start
    gw.state.down = true; // the gateway goes away mid-window
    await env.runUntil(T0 + 60_000, 500);
    const voids = env.of("verdict", "engine-room").filter((e) => e.outcome === "VOID");
    expect(voids.length).toBeGreaterThan(0);
    expect(String(voids[0]!.reason)).toMatch(/not attested/);
    const opensDuringOutage = env.of("phase", "engine-room").filter((e) => e.phase === "open" && (e.openAtMs as number) > T0 + 40_000);
    expect(opensDuringOutage).toHaveLength(0);
  }, 240_000);

  it("without the key in the gateway's fingerprint the old rule stands: a Real-mode stream opens no call on the headline game", async () => {
    const gw = fakeGateway({ key: null });
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl), chessPlayers: [{ kind: "input", name: "a" }, { kind: "input", name: "b" }] },
      cfg: { headlineUtc: "" },
    });
    await env.runUntil(T0 + 40_000, 500);
    expect(env.of("phase", "engine-room").filter((e) => e.phase === "open")).toHaveLength(0);
    expect(env.runner.parts.find((p) => p.key === "gateway.attest.key")!.value).toBe("none");
  }, 120_000);
});

describe("P4-11 the headline game starts at the first game boundary and is attested across it", () => {
  it("a game that ends before the first window starts leads to the headline pair inside the bind-to-start replay, and the window verifies", async () => {
    const gw = fakeGateway();
    // 16:00 UTC is the headline hour (T0 is exactly 16:00 UTC), the house engines are playing, and their game is over.
    const env = await makeEnv({ channels: ["engine-room"], overrides: { engine, chain: new RealChain(), gateway: gatewayOf(gw.fetchImpl) }, cfg: { headlineUtc: "16:00", headlineRealStreams: "independent-key" } });
    gw.state.legal = () => env.runner.engineRoom!.sim.legalMoves();
    const ch = env.runner.engineRoom!;
    ch.sim.state.result = "1-0";
    ch.sim.state.rest = 0;
    await env.runUntil(T0 + 55_000, 500);
    expect(ch.sim.state.players.every((p) => p.kind === "input")).toBe(true);
    expect(ch.sim.state.next).toBeNull();
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    expect(bundle.configParts.find((p) => p.key === "chess.headline-schedule")!.value).toContain("16:00");
    const r = await verify(bundle, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot), expectedAttestKey: GW_PUB });
    expect(failed(r)).toEqual([]);
    expect(r.trust).toBe("gateway-attested");
  }, 240_000);
});

describe("P4-02 the open anchor", () => {
  it("is committed through the chain adapter before the window opens and matches what verify() recomputes; a failed commit voids the call before lock", async () => {
    const env = await makeEnv({ channels: ["botball"] });
    await env.runUntil(T0 + 60_000);
    const anchors = env.chain.calls.filter((c) => c.kind === "commitOpenAnchor");
    expect(anchors.length).toBeGreaterThanOrEqual(1);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    const posted = (anchors[0]!.args as { hash: string }).hash;
    const r = await verify(bundle, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot), expectedOpenAnchor: posted });
    expect(failed(r)).toEqual([]);
    expect(r.openAnchor).toBe(posted);
    // the open phase event announces it, and the bind checkpoint is a public signed live checkpoint at the bind tick
    expect(env.of("phase", "botball").find((e) => e.phase === "open")!.openAnchor).toBe(posted);
    expect(bundle.bind!.checkpoint!.tick).toBe(bundle.bind!.tick);
    const bc = bundle.bind!.checkpoint!;
    expect(bytesToHex(openAnchorCommitment(new Uint8Array(0), digest(encodeCheckpoint({ channel: "botball", windowId: bc.windowId, tick: bc.tick, stateHash: hexToBytes(bc.stateHash), prevDigest: hexToBytes(bc.prevDigest) }))))).toHaveLength(64);

    class NoAnchorChain extends LoggingChainAdapter {
      override async commitOpenAnchor(): Promise<void> {
        throw new Error("rpc down");
      }
    }
    const noAnchor = new NoAnchorChain();
    const bad = await makeEnv({ channels: ["botball"], overrides: { chain: noAnchor } });
    await bad.runUntil(T0 + 30_000);
    expect(bad.of("phase", "botball").filter((e) => e.phase === "open")).toHaveLength(0);
    const v = bad.of("verdict", "botball")[0]!;
    expect(v.outcome).toBe("VOID");
    expect(String(v.reason)).toMatch(/open anchor/);
    expect(noAnchor.calls.some((c) => c.kind === "voidCall")).toBe(true);
    expect(noAnchor.calls.some((c) => c.kind === "lockCall")).toBe(false);
  }, 120_000);
});

describe("P4-03 Higher or Lower packs derive from the committed dataset and a drand beacon", () => {
  it("the first pack uses a published round, the next pack uses the lock round of the latest window, and every bundle verifies", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    (env.runner.hilo as unknown as { packSize: number }).packSize = 2;
    await env.runUntil(T0 + 175_000, 500);
    const b1 = JSON.parse(readFileSync(join(env.dataDir, "bundles", "hilo", "1.json"), "utf8")) as ReplayBundle;
    const b2 = JSON.parse(readFileSync(join(env.dataDir, "bundles", "hilo", "2.json"), "utf8")) as ReplayBundle;
    const b3 = JSON.parse(readFileSync(join(env.dataDir, "bundles", "hilo", "3.json"), "utf8")) as ReplayBundle;
    const seed = (b: ReplayBundle) => (b.question as { seed: { round: number } }).seed.round;
    expect(seed(b1)).toBeLessThan(b1.drand.round);
    expect(seed(b2)).toBe(seed(b1)); // same pack
    expect(seed(b3)).toBe(b2.drand.round); // the next pack is seeded by the lock round of the window before it (fixed on chain)
    for (const b of [b1, b2, b3]) {
      const r = await verify(b, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot), expectedPackSeedRound: seed(b) });
      expect(failed(r), `window ${b.windowId}`).toEqual([]);
      expect(r.packSeedRound).toBe(seed(b));
    }
    expect(b1.configParts.find((p) => p.key === "hilo.dataset")!.value).toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);
});

describe("fin-off2: a Hilo pack's seed names the on-chain call whose lock round it is", () => {
  class KnowsCalls extends LoggingChainAdapter {
    callFor(_c: string, windowId: number): string { return getAddressDecoder().decode(new Uint8Array(32).fill(windowId + 1)); }
    override async openCall(a: Parameters<LoggingChainAdapter["openCall"]>[0]) {
      await super.openCall(a);
      return { lockAtMs: a.openAtMs + OPEN_MS };
    }
  }
  it("the first pack (a published round) names none; the next pack names the previous window's call, so a verifier pins the seed however many calls sit between", async () => {
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain: new KnowsCalls() } });
    (env.runner.hilo as unknown as { packSize: number }).packSize = 2;
    await env.runUntil(T0 + 175_000, 500);
    const bundle = (n: number) => JSON.parse(readFileSync(join(env.dataDir, "bundles", "hilo", `${n}.json`), "utf8")) as ReplayBundle;
    const seed = (b: ReplayBundle) => (b.question as { seed: { round: number; call?: string } }).seed;
    expect(seed(bundle(1)).call).toBeUndefined(); // nothing locked yet on this channel: nothing on chain to name
    expect(seed(bundle(3)).call).toBe(getAddressDecoder().decode(new Uint8Array(32).fill(3))); // the window before the new pack (window 2)
    expect(seed(bundle(3)).round).toBe(bundle(2).drand.round);
    // the field is not part of what the pack is derived from, so every bundle still verifies
    for (const n of [1, 2, 3]) expect(failed(await verify(bundle(n), { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) }))).toEqual([]);
  }, 120_000);
});

describe("P4-04 the gateway fingerprint is in the config root", () => {
  it("changes the root when the gateway's fingerprint or attestation key changes", () => {
    const cfg = loadConfig({ DATA_DIR: "x" });
    const root = (fp: string | null, key: string | null) => bytesToHex(houseConfigRoot(configParts(cfg, testBeacon.chain, true, { fingerprint: fp, attestKey: key })));
    expect(root(FP, GW_PUB)).not.toBe(root("cd".repeat(32), GW_PUB));
    expect(root(FP, GW_PUB)).not.toBe(root(FP, null));
    expect(root(FP, GW_PUB)).toBe(root(FP, GW_PUB));
  });
});

describe("P4-05 post-lock void rate", () => {
  it("is shown on /status; opening pauses at the cap and /voids lists the records", async () => {
    const env = await makeEnv({ channels: ["hilo"], cfg: { voidCap: { max: 2, of: 20, cooldownMs: 600_000 } } });
    // every drand round is withheld: each window voids at its start tick (a post-lock void)
    const orig = env.beacon.get.bind(env.beacon);
    let first = true; // the first pack's seed round is fetched once; every window's lock round after that is withheld
    env.beacon.get = async (round: number) => {
      if (first) {
        first = false;
        return orig(round);
      }
      throw new Error("withheld (test)");
    };
    await env.runUntil(T0 + 200_000, 500);
    const st = env.runner.hilo!.status() as { voidRate: { postLockVoids: number; locked: number; rate: number; atCap: boolean; cap: { max: number } }; postLockVoids: number };
    expect(st.voidRate.cap.max).toBe(2);
    expect(st.voidRate.postLockVoids).toBe(2);
    expect(st.voidRate.rate).toBe(1);
    expect(st.voidRate.atCap).toBe(true);
    // no third window was opened once the cap was reached
    expect(env.of("phase", "hilo").filter((e) => e.phase === "open")).toHaveLength(2);
    expect(env.of("fault", "hilo").some((f) => f.kind === "void_cap")).toBe(true);
    // after the cooldown the rolling window forgets them and opening resumes
    env.beacon.get = orig;
    await env.runUntil(T0 + 200_000 + 620_000, 5_000);
    expect(env.of("phase", "hilo").filter((e) => e.phase === "open").length).toBeGreaterThan(2);
  }, 240_000);

  it("GET /voids lists post-lock and pre-lock voids newest first", async () => {
    const { FeedServer } = await import("../src/feed-server.ts");
    const { DiskStore } = await import("../src/infra.ts");
    const dir = mkdtempSync(join(tmpdir(), "voids-list-"));
    const store = new DiskStore(dir);
    store.writeJson("voids/hilo/3.json", { v: 1, channel: "hilo", at: 3000, kind: "post_lock", reason: "beacon" });
    store.writeJson("voids/botball/9.json", { v: 1, channel: "botball", at: 9000, kind: "pre_lock", reason: "open_call timeout" });
    const fs = new FeedServer({ store, hello: () => ({}), status: () => ({}), log: () => undefined });
    const port = await fs.listen(0, "127.0.0.1");
    const all = (await (await fetch(`http://127.0.0.1:${port}/voids`)).json()) as { voids: { channel: string; windowId: number }[]; postLock: number };
    expect(all.voids.map((v) => `${v.channel}/${v.windowId}`)).toEqual(["botball/9", "hilo/3"]);
    expect(all.postLock).toBe(1);
    const one = (await (await fetch(`http://127.0.0.1:${port}/voids/hilo`)).json()) as { voids: unknown[] };
    expect(one.voids).toHaveLength(1);
    await fs.close();
  });
});

describe("P4-06 the feed on its own thread, and the committed open timeout", () => {
  it("a busy sim thread does not delay /status; the heartbeat follows the sim loop's progress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feed-worker-"));
    const hb = join(dir, "heartbeat");
    const host = new FeedWorkerHost({ dataDir: dir, host: "127.0.0.1", port: 0, heartbeatFile: hb, staleMs: 1500 }, () => undefined);
    const port = await host.listen();
    host.snapshot({ feedKey: "k" }, { ok: true });
    host.beat();
    // a client on ANOTHER thread polls /status while this (the sim) thread is blocked for 1.5 s
    const probe = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       (async () => { let max = 0; const end = Date.now() + 1800; let n = 0;
         while (Date.now() < end) { const t = Date.now(); const r = await fetch("http://127.0.0.1:" + workerData.port + "/status"); await r.json(); max = Math.max(max, Date.now() - t); n++; await new Promise(r => setTimeout(r, 50)); }
         parentPort.postMessage({ max, n }); })();`,
      { eval: true, workerData: { port } },
    );
    const done = new Promise<{ max: number; n: number }>((res) => probe.once("message", res));
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    while (Date.now() - t0 < 1500) { /* a busy sim tick */ }
    const got = await done;
    expect(got.n).toBeGreaterThan(5);
    expect(got.max).toBeLessThan(400);
    // heartbeat: written while the sim thread reports progress, stale when it stops
    await new Promise((r) => setTimeout(r, 1100));
    const first = Number(readFileSync(hb, "utf8"));
    expect(Date.now() - first).toBeLessThan(2500);
    await new Promise((r) => setTimeout(r, 3000));
    const later = Number(readFileSync(hb, "utf8"));
    expect(Date.now() - later).toBeGreaterThan(1500);
    await host.close();
  }, 30_000);

  it("serves the WebSocket feed and routes from the worker with the same documents", async () => {
    const env = await makeEnv({ channels: ["hilo"], overrides: { noServer: false }, cfg: { feedWorker: true } });
    const base = `http://127.0.0.1:${env.runner.port}`;
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(`ws://127.0.0.1:${env.runner.port}/feed`);
    const msgs: { type: string; events?: { type: string }[] }[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    await new Promise((r) => setTimeout(r, 100));
    expect(msgs[0]!.type).toBe("hello");
    await env.runUntil(T0 + 55_000, 250);
    await new Promise((r) => setTimeout(r, 400));
    const events = msgs.filter((m) => m.type === "batch").flatMap((m) => m.events!);
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["phase", "checkpoint", "verdict"]));
    expect((await (await fetch(`${base}/health`)).json())).toEqual({ ok: true });
    const bundle = (await (await fetch(`${base}/bundles/hilo/1.json`)).json()) as ReplayBundle;
    expect(bundle.windowId).toBe(1);
    const status = (await (await fetch(`${base}/status`)).json()) as { status: { channel: string }[]; trust: Record<string, { current: string }> };
    expect(status.status.map((s) => s.channel)).toEqual(["hilo"]);
    expect(status.trust.hilo!.current).toBe("deterministic"); // P4-07
    ws.close();
    await env.runner.stop();
  }, 120_000);

  it("the committed timing carries the open timeout and the chain's lock_at is bounded by it", async () => {
    const env = await makeEnv({ channels: ["botball"], cfg: { openTimeoutMs: 40_000 } });
    const timing = JSON.parse(env.runner.parts.find((p) => p.key === "timing")!.value) as { openTimeoutMs: number; OPEN_MS: number };
    expect(timing.openTimeoutMs).toBe(40_000);
    expect(timing.OPEN_MS).toBe(OPEN_MS);
    class SlowLockChain extends LoggingChainAdapter {
      calls_: Record<string, string> = {};
      override async openCall(a: { windowId: number; openAtMs: number }) {
        this.calls_[String(a.windowId)] = "c";
        return { lockAtMs: a.openAtMs + 35_000 }; // a 35 s open: inside the committed 40 s, outside the default 22 s
      }
      callFor(_c: string, id: number) {
        return this.calls_[String(id)];
      }
    }
    const slow = await makeEnv({ channels: ["botball"], cfg: { openTimeoutMs: 40_000 }, overrides: { chain: new SlowLockChain() } });
    await slow.runUntil(T0 + 110_000);
    const b = JSON.parse(readFileSync(join(slow.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    expect(b.open.lockAtMs - b.open.openAtMs).toBe(35_000);
    const r = await verify(b, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(slow.runner.configRoot) });
    expect(failed(r)).toEqual([]); // verify's bind replay bound comes from the committed 40 s, not a constant
    expect(lockRound(testBeacon.chain, b.open.lockAtMs)).toBe(b.drand.round);
  }, 240_000);
});
