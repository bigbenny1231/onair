// Round 2 of the zero-residual fixes for P4 (house-runner): the void cooldown agrees with the program, the Hilo pack id is derived, the open
// anchor binds the call, the witness refuses a rewritten decision log, HEADLINE_REAL_STREAMS.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { base58Decode, bytesToHex, concatBytes, hexToBytes, hiloPackId, OPEN_MS, sha256, utf8ToBytes, verify, type ReplayBundle } from "@onair/house-sim";
import { AttestWitness } from "../src/attest-witness.ts";
import { loadConfig } from "../src/config.ts";
import { LoggingChainAdapter } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("P4-05 the void cooldown is measured from the newest counted void, like the program", () => {
  it("voids at 0, 10 and 20 minutes keep the stream closed until 80 minutes (the program refuses until then), not 60; then the record starts over", async () => {
    const env = await makeEnv({ channels: ["hilo"], cfg: { voidCap: { max: 3, of: 20, cooldownMs: 3_600_000 } } });
    const ch = env.runner.hilo! as unknown as { noteLocked(w: number, at: number, v: boolean): void; voidRate(now: number): { atCap: boolean; postLockVoids: number; locked: number } };
    const min = 60_000;
    ch.noteLocked(1, T0, true);
    ch.noteLocked(2, T0 + 10 * min, true);
    ch.noteLocked(3, T0 + 20 * min, true);
    expect(ch.voidRate(T0 + 21 * min)).toMatchObject({ atCap: true, postLockVoids: 3 });
    // the first void is 60 minutes old: the old per-void ageing would resume here, the program does not
    expect(ch.voidRate(T0 + 61 * min).atCap).toBe(true);
    expect(ch.voidRate(T0 + 79 * min).atCap).toBe(true);
    expect(ch.voidRate(T0 + 80 * min)).toMatchObject({ atCap: false, postLockVoids: 0, locked: 0 });
    // a locked window after the reset starts a fresh record; two voids afterwards do not reach the cap of 3
    ch.noteLocked(4, T0 + 81 * min, false);
    ch.noteLocked(5, T0 + 82 * min, true);
    ch.noteLocked(6, T0 + 83 * min, true);
    expect(ch.voidRate(T0 + 84 * min)).toMatchObject({ atCap: false, postLockVoids: 2, locked: 3 });
    // a third one does
    ch.noteLocked(7, T0 + 85 * min, true);
    expect(ch.voidRate(T0 + 86 * min).atCap).toBe(true);
  });
  it("only the last `of` locked windows count, never individual ages", async () => {
    const env = await makeEnv({ channels: ["hilo"], cfg: { voidCap: { max: 2, of: 3, cooldownMs: 600_000 } } });
    const ch = env.runner.hilo! as unknown as { noteLocked(w: number, at: number, v: boolean): void; voidRate(now: number): { atCap: boolean; postLockVoids: number } };
    ch.noteLocked(1, T0, true);
    ch.noteLocked(2, T0 + 1000, true);
    expect(ch.voidRate(T0 + 2000).atCap).toBe(true);
    ch.noteLocked(3, T0 + 3000, false);
    ch.noteLocked(4, T0 + 4000, false);
    ch.noteLocked(5, T0 + 5000, false); // the two voids fell out of the last three
    expect(ch.voidRate(T0 + 6000)).toMatchObject({ atCap: false, postLockVoids: 0 });
  });
});

describe("P4-03 the Hilo pack id is derived from the seed round", () => {
  it("every pack's id is hilo-<round>, committed on chain under that id, and verify refuses a free-text id", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    (env.runner.hilo as unknown as { packSize: number }).packSize = 2;
    await env.runUntil(T0 + 120_000, 500);
    const b1 = JSON.parse(readFileSync(join(env.dataDir, "bundles", "hilo", "1.json"), "utf8")) as ReplayBundle;
    const seed = (b: ReplayBundle) => (b.question as { seed: { round: number; packId: string } }).seed;
    expect(seed(b1).packId).toBe(hiloPackId(seed(b1).round));
    const commits = env.chain.calls.filter((c) => c.kind === "commitPack");
    expect(commits.length).toBeGreaterThanOrEqual(1);
    expect((commits[0]!.args as { packId: string }).packId).toBe(hiloPackId(seed(b1).round));
    expect(env.runner.hilo!.pack!.packId).toMatch(/^hilo-\d+$/);
    const bad = JSON.parse(JSON.stringify(b1)) as ReplayBundle;
    (bad.question as { seed: { packId: string } }).seed.packId = "hilo-2026-01-01-1-grind";
    const r = await verify(bad, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey) });
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toBe("pack id is derived from the seed round (hilo-<round>)");
    // pinned needs the chain's pack seed round
    const o = { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) };
    expect(failed(await verify(b1, o))).toEqual([]);
  }, 120_000);
});

describe("P4-02 the open anchor binds the call address", () => {
  it("with a chain adapter that knows the call (a base58 address) the posted anchor is the call-bound one, and verify recomputes it with the call", async () => {
    const CALL = "11111111111111111111111111111112";
    class KnownCallChain extends LoggingChainAdapter {
      callFor(): string {
        return CALL;
      }
      override async openCall(a: Parameters<LoggingChainAdapter["openCall"]>[0]) {
        await super.openCall(a);
        return { lockAtMs: a.openAtMs + OPEN_MS };
      }
    }
    const chain = new KnownCallChain();
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    await env.runUntil(T0 + 60_000);
    const posted = (chain.calls.find((c) => c.kind === "commitOpenAnchor")!.args as { hash: string }).hash;
    const b = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    const callBytes = base58Decode(CALL)!;
    const o = { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) };
    // with the call's address verify recomputes the same anchor the runner posted; without it (a different call) the anchor differs
    const withCall = await verify(b, { ...o, call: { pubkey: callBytes, secretHash: bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), callBytes, hexToBytes(b.secret)))) }, expectedOpenAnchor: posted });
    expect(withCall.openAnchor).toBe(posted);
    const other = await verify(b, { ...o, expectedOpenAnchor: posted });
    expect(other.openAnchor).not.toBe(posted);
    expect(failed(other)).toContain("open message and bind checkpoint match the commitment posted on chain at open");
  }, 120_000);
});

describe("P4-01 the runner's witness of the gateway's decision log", () => {
  const H = (c: string) => c.repeat(64);
  const rec = (seq: number, prev: string, h: string) => ({ seq, prev, h });
  it("accepts a consistent chain and refuses a rewritten line, a broken link, a head behind what it saw, and a missing proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "witness-"));
    const path = join(dir, "w.jsonl");
    const w = new AttestWitness(path);
    w.check({ record: rec(1, "0".repeat(64), H("a")), head: { seq: 1, h: H("a") } });
    w.check({ record: rec(2, H("a"), H("b")), head: { seq: 2, h: H("b") } });
    w.check({ record: rec(1, "0".repeat(64), H("a")), head: { seq: 2, h: H("b") } }); // an older decision served again
    expect(() => w.check({ record: rec(2, H("a"), H("c")), head: { seq: 2, h: H("c") } })).toThrow(/differs from what this runner saw/);
    expect(() => w.check({ record: rec(3, H("d"), H("e")), head: { seq: 3, h: H("e") } })).toThrow(/does not follow/);
    expect(() => w.check({ record: rec(1, "0".repeat(64), H("a")), head: { seq: 1, h: H("a") } })).toThrow(/behind what this runner saw/);
    expect(() => w.check(undefined)).toThrow(/no decision-log proof/);
    expect(() => w.check({ record: rec(3, H("b"), H("e")), head: { seq: 2, h: H("b") } })).toThrow(/does not cover its own record/);
    expect(() => w.checkStartHead({ seq: 1, h: H("a") })).toThrow(/behind/);
    expect(() => w.checkStartHead(null)).toThrow(/no decision log head/);
    w.checkStartHead({ seq: 2, h: H("b") });
    // a restart keeps what was seen (it is on the runner's own volume)
    const again = new AttestWitness(path);
    expect(again.highest).toBe(2);
    expect(() => again.check({ record: rec(2, H("a"), H("x")), head: { seq: 2, h: H("x") } })).toThrow();
    // a torn last line of the witness file does not lose the rest
    writeFileSync(path, readFileSync(path, "utf8") + '{"seq":3,"prev":"');
    expect(new AttestWitness(path).highest).toBe(2);
  });
});

describe("HEADLINE_REAL_STREAMS", () => {
  it("defaults to off and accepts only the three modes", () => {
    expect(loadConfig({ DATA_DIR: "x" }).headlineRealStreams).toBe("off");
    expect(loadConfig({ DATA_DIR: "x", HEADLINE_REAL_STREAMS: "rederivable" }).headlineRealStreams).toBe("rederivable");
    expect(loadConfig({ DATA_DIR: "x", HEADLINE_REAL_STREAMS: "independent-key" }).headlineRealStreams).toBe("independent-key");
    expect(() => loadConfig({ DATA_DIR: "x", HEADLINE_REAL_STREAMS: "yes" })).toThrow(/HEADLINE_REAL_STREAMS/);
  });
});

describe("P4-01 a separate attestation signer", () => {
  it("reads the fingerprint hash from the gateway and the key, the headline model and the log head from the signer; asks the signer for moves", async () => {
    const { AiGateway } = await import("../src/ai.ts");
    const seen: string[] = [];
    const fetchImpl = async (url: string, init: { headers?: Record<string, string>; body?: string }) => {
      seen.push(`${url} ${init.headers?.authorization ?? ""}`);
      if (url === "http://gw/v1/fingerprint") return { ok: true, status: 200, json: async () => ({ hash: "ab".repeat(32), attestKey: null }) };
      if (url === "http://signer/v1/fingerprint") return { ok: true, status: 200, json: async () => ({ hash: "cd".repeat(32), attestKey: "ee".repeat(32), headline: { cloudModelIds: ["m"], local: null }, attestLogHead: { seq: 0, h: "0".repeat(64) } }) };
      if (url === "http://signer/v1/attest/headline_move") return { ok: true, status: 200, json: async () => { const log = { seq: 1, prev: "0".repeat(64), h: "aa".repeat(32) }; return { attestation: { windowId: 1, ply: 2, positionHash: "00".repeat(32), historyHash: "11".repeat(32), mode: "cloud", log, illegal: 0, modelId: "m", move: "e2e4", sig: "00" }, key: "EE".repeat(32), proof: { record: log, head: { seq: 1, h: log.h } } }; } };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const g = new AiGateway({ url: "http://gw/", token: "main-token", fetchImpl: fetchImpl as never, attestUrl: "http://signer/", attestToken: "signer-token" });
    expect(await g.loadFingerprint()).toBe(true);
    expect(g.fingerprintHash).toBe("ab".repeat(32));
    expect(g.attestKey).toBe("ee".repeat(32));
    expect(g.headlineCloudIds).toEqual(["m"]);
    const got = await g.attestMove({ configRoot: "00".repeat(32), windowId: 1, ply: 2, fen: "x", history: [] });
    expect(got.key).toBe("ee".repeat(32));
    expect(seen).toContain("http://gw/v1/fingerprint Bearer main-token");
    expect(seen).toContain("http://signer/v1/fingerprint Bearer signer-token");
    expect(seen).toContain("http://signer/v1/attest/headline_move Bearer signer-token");
    expect(loadConfig({ DATA_DIR: "x", AI_ATTEST_URL: "http://attest-signer:8787", AI_ATTEST_TOKEN: "t" })).toMatchObject({ aiAttestUrl: "http://attest-signer:8787", aiAttestToken: "t" });
  });
});

describe("P4-06 a feed worker that dies takes the process down (the watchdog or container restarts it)", () => {
  it("reports the worker's death to the runner's fatal handler; a normal close does not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feed-worker-died-"));
    const { FeedWorkerHost } = await import("../src/feed-host.ts");
    const host = new FeedWorkerHost({ dataDir: dir, host: "127.0.0.1", port: 0, heartbeatFile: join(dir, "hb"), staleMs: 1500 }, () => undefined);
    await host.listen();
    const died: string[] = [];
    host.onDied = (r) => died.push(r);
    // kill the worker thread behind the host's back (as an out-of-memory or an uncaught error would)
    await (host as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    await new Promise((r) => setTimeout(r, 200));
    expect(died).toHaveLength(1);
    expect(died[0]).toMatch(/feed worker exited/);
    const ok = new FeedWorkerHost({ dataDir: dir, host: "127.0.0.1", port: 0, heartbeatFile: join(dir, "hb2"), staleMs: 1500 }, () => undefined);
    await ok.listen();
    const calm: string[] = [];
    ok.onDied = (r) => calm.push(r);
    await ok.close();
    expect(calm).toEqual([]);
    // the runner wires it to onFatal (run() installs it when the feed is on its own thread)
    const env = await makeEnv({ channels: ["hilo"], overrides: { noServer: false }, cfg: { feedWorker: true } });
    const fatal: Error[] = [];
    env.runner.run((e) => fatal.push(e));
    await (env.runner.host as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    await new Promise((r) => setTimeout(r, 300));
    expect(fatal.length).toBeGreaterThan(0);
    expect(fatal[0]!.message).toMatch(/feed worker/);
    env.runner.stopped = true;
  }, 60_000);
});
