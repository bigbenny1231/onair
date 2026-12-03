// fin-off2: an honest headline window that repeats a position the REAL gateway (services/ai-gateway Attestor + AttestLog) already decided verifies.
// The gateway answers a repeat from its once-per-position cache with the ORIGINAL log record (a seq below the window's committed head).
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { attestDecisionKey, attestRecordHash, bytesToHex, historyHashOf, UciClient, verify, verifyAttestationSig, hexToBytes, type ReplayBundle } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiGateway } from "../src/ai.ts";
import { LoggingChainAdapter } from "../src/infra.ts";
import { Attestor } from "../../ai-gateway/src/attest.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());
const FP = "ab".repeat(32);
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

class RealChain extends LoggingChainAdapter {
  override modeFor(): "play" { return "real" as never; }
}

/** The real Attestor behind the runner's fetch: nothing here fakes the log, the cache or the signature. */
function realGateway() {
  const dir = mkdtempSync(join(tmpdir(), "fin2-attest-"));
  const seed = Buffer.from("11".repeat(32), "hex");
  const runJob = async (input: Record<string, unknown>) => ({
    status: "ok", job: "headline_chess", output: { move: (input.legalMoves as string[]).at(-1) }, model: "m", provider: null, capped: false, attempts: [], costUsd: 0, latencyMs: 0, dryRun: false, requestId: "r",
  }) as never;
  const attestor = new Attestor(seed, runJob, () => "claude-haiku-5-5", join(dir, "attest-log.jsonl"));
  const asked: { seq: number; headSeq: number; ply: number; windowId: number }[] = [];
  const fetchImpl = async (url: string, init: { body?: string }) => {
    if (url.endsWith("/v1/fingerprint")) return { ok: true, status: 200, json: async () => ({ hash: FP, attestKey: attestor.publicKeyHex, models: {}, prompts: {}, headline: { cloudModelIds: ["claude-haiku-5-5"], local: null }, attestLogHead: attestor.head }) };
    if (url.endsWith("/v1/attest/headline_move")) {
      const r = await attestor.attest(JSON.parse(init.body!));
      asked.push({ seq: r.proof.record.seq, headSeq: r.proof.head.seq, ply: r.ply, windowId: r.windowId });
      const { proof, ...attestation } = r;
      return { ok: true, status: 200, json: async () => ({ attestation, key: attestor.publicKeyHex, proof }) };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  };
  return { attestor, fetchImpl, asked };
}

describe("the attestation log head and a repeated position through the real gateway", () => {
  it("a restarted game repeats window 1's positions: the gateway answers from its log (records below the new window's head) and the bundle still verifies", async () => {
    const gw = realGateway();
    const play = async (dataDir: string) => {
      const env = await makeEnv({
        dataDir,
        channels: ["engine-room"],
        overrides: { engine, chain: new RealChain(), gateway: new AiGateway({ url: "http://gateway.test", deadlineMs: 5000, fetchImpl: gw.fetchImpl as never }), chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
        cfg: { headlineUtc: "", headlineRealStreams: "independent-key" },
      });
      await env.runUntil(T0 + 63_000, 500);
      return JSON.parse(readFileSync(join(dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    };
    const dir1 = mkdtempSync(join(tmpdir(), "fin2-runner-")), dir2 = mkdtempSync(join(tmpdir(), "fin2-runner-"));
    const first = await play(dir1);
    expect(first.attestations!.length).toBeGreaterThan(0);
    expect(first.attestations!.every((a) => a.log!.seq > first.bind!.attestHead!.seq)).toBe(true); // all fresh decisions
    // a second runner (a new game from the start position, the same history) on the same gateway; its witness volume holds what the first one saw
    copyFileSync(join(dir1, "attest-witness.jsonl"), join(dir2, "attest-witness.jsonl"));
    const second = await play(dir2);
    const head2 = second.bind!.attestHead!;
    expect(head2.seq).toBeGreaterThanOrEqual(Math.max(...first.attestations!.map((a) => a.log!.seq)));
    const cached = second.attestations!.filter((a) => a.log!.seq <= head2.seq);
    expect(cached.length).toBeGreaterThan(0);
    expect(cached.some((a) => a.ply === first.attestations![0]!.ply && a.log!.seq === first.attestations![0]!.log!.seq && a.log!.h === first.attestations![0]!.log!.h)).toBe(true);
    const base = { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedGatewayFingerprint: FP, expectedAttestKey: gw.attestor.publicKeyHex };
    const r1 = await verify(first, { ...base, expectedConfigRoot: first.configRoot });
    expect(failed(r1)).toEqual([]);
    const r2 = await verify(second, { ...base, expectedConfigRoot: second.configRoot });
    expect(failed(r2)).toEqual([]);
    expect(r2.ok).toBe(true);
    expect(r2.checks.find((c) => c.name.startsWith("every attestation was decided after"))!.detail).toMatch(/repeated position/);
    // a record above the head must still come after it, in play order, once per ply
    if (first.attestations!.length >= 2) {
      const bad = JSON.parse(JSON.stringify(first)) as ReplayBundle;
      [bad.attestations![0]!.log, bad.attestations![1]!.log] = [bad.attestations![1]!.log, bad.attestations![0]!.log];
      // ZR5 (M2): the record is part of the gateway's signature, so swapping two records is caught as a forged attestation
      expect(failed(await verify(bad, { ...base, expectedConfigRoot: first.configRoot })).some((n) => /signed by the pinned gateway key/.test(n))).toBe(true);
    }
  }, 600_000);
});

describe("ZR5 M2 through the real gateway: the signed record and game hash are what verify() recomputes", () => {
  it("a real attestation verifies in house-sim; its record hash is recomputed from the replayed game; a transposed history is another signed decision", async () => {
    const gw = realGateway();
    const CFG = "ab".repeat(32);
    const HA = ["g1f3", "g8f6", "b1c3", "b8c6"], HB = ["b1c3", "b8c6", "g1f3", "g8f6"];
    const fen = "r1bqkb1r/pppppppp/2n2n2/8/8/2N2N2/PPPPPPPP/R1BQKB1R w KQkq - 4 3";
    const a = await gw.attestor.attest({ configRoot: CFG, windowId: 1, ply: 40, fen, history: HA });
    const b = await gw.attestor.attest({ configRoot: CFG, windowId: 1, ply: 40, fen, history: HB });
    const key = gw.attestor.publicKeyHex;
    for (const [x, h] of [[a, HA], [b, HB]] as const) {
      const att = { ...x, mode: x.mode, sig: x.sig };
      expect(verifyAttestationSig(key, hexToBytes(CFG), att)).toBe(true);
      expect(x.historyHash).toBe(bytesToHex(historyHashOf(h)));
      // the verifier's recomputation from the replayed game gives exactly the gateway's signed record hash
      expect(attestRecordHash({ prev: x.log.prev, seq: x.log.seq, key: attestDecisionKey(x.mode, x.positionHash, bytesToHex(historyHashOf(h))), move: x.move, modelId: x.modelId, illegal: x.illegal, mode: x.mode })).toBe(x.log.h);
      // a record edited after signing (or moved to another seq) no longer verifies
      expect(verifyAttestationSig(key, hexToBytes(CFG), { ...att, log: { ...x.log, seq: x.log.seq + 1 } })).toBe(false);
    }
    expect(a.historyHash).not.toBe(b.historyHash);
    expect(a.log.h).not.toBe(b.log.h);
    // presenting b's signed decision for a's replayed game: the record hash recomputed for a's history does not equal b's signed h
    expect(attestRecordHash({ prev: b.log.prev, seq: b.log.seq, key: attestDecisionKey(b.mode, b.positionHash, bytesToHex(historyHashOf(HA))), move: b.move, modelId: b.modelId, illegal: b.illegal, mode: b.mode })).not.toBe(b.log.h);
  });
});
