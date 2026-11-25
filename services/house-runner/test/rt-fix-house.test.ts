// Red-team fixes: RT-C-1 (runner side), RT-C-5, RT-C-13, RT-D-1 (house part).
import { createConnection } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex, concatBytes, hexToBytes, lockRound, OPEN_MS, secretHash, sha256, UciClient, utf8ToBytes, verify, type ReplayBundle } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiGateway } from "../src/ai.ts";
import { FeedServer, installProcessGuards, isPrivatePeer, limitKey, parseTarget } from "../src/feed-server.ts";
import { LoggingChainAdapter, type OpenCallArgs } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());

describe("RT-C-1: the played window's secret is derived from the pre-beacon live world", () => {
  it("a Botball window verifies pinned to its call, with bind present; the bind does not match any other world", async () => {
    const env = await makeEnv({ channels: ["botball"] });
    await env.runUntil(T0 + 60_000);
    const b = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    expect(b.bind).toBeTruthy();
    expect(b.bind!.tick).toBeLessThanOrEqual(b.open.openTick);
    const call = sha256(utf8ToBytes("a call"));
    const opts = {
      chains: [testBeacon.chain],
      expectedFeedKey: bytesToHex(testSigner.publicKey),
      expectedConfigRoot: bytesToHex(env.runner.configRoot),
      expectedLockAtMs: b.open.lockAtMs,
      expectedDrandRound: lockRound(testBeacon.chain, b.open.lockAtMs),
      expectedQuestionHash: b.open.questionHash,
      call: { pubkey: call, secretHash: bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), call, hexToBytes(b.secret)))) },
    };
    const r = await verify(b, opts);
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    // P4-02: pinned needs the open anchor read from chain
    expect(r.pinned).toBe(false);
    expect((await verify(b, { ...opts, expectedOpenAnchor: r.openAnchor! })).pinned).toBe(true);
    // Move the bound world: the secret no longer derives from it.
    const moved = { ...b, bind: { ...b.bind!, nonce: bytesToHex(sha256(utf8ToBytes("other nonce"))) } };
    const r2 = await verify(moved, opts);
    expect(r2.ok).toBe(false);
  }, 120_000);
});

class SlowOpenChain extends LoggingChainAdapter {
  calls_: Record<string, string> = {};
  release: (() => void) | null = null;
  override openCall(a: OpenCallArgs): Promise<void | { lockAtMs: number }> {
    return new Promise((res) => {
      this.release = () => { this.calls_[`${a.windowId}`] = `call-${a.windowId}`; res({ lockAtMs: a.openAtMs + 12_000 }); };
    });
  }
  callFor(_c: string, id: number): string | undefined { return this.calls_[String(id)]; }
  override modeFor(): "play" { return "real" as never; }
}

describe("RT-C-5: no LLM headline pairing while a Real-mode window is in flight (including open_call in flight)", () => {
  it("the pairing is not queued while opening, and the window never plays with input players", async () => {
    const chain = new SlowOpenChain();
    const fetchImpl = async (_u: string, init: { body?: string }) => {
      if (!init.body) return { ok: false, status: 503, json: async () => ({}) };
      const b = JSON.parse(init.body) as { input: { legalMoves: string[] } };
      return { ok: true, status: 200, json: async () => ({ status: "ok", output: { move: b.input.legalMoves[b.input.legalMoves.length - 1] } }) };
    };
    const gateway = new AiGateway({ url: "http://gateway.test", deadlineMs: 2000, fetchImpl });
    // The headline hour starts well after this window (a schedule that overlaps a window keeps Real-mode windows from opening at all: see zr-p4).
    const env = await makeEnv({ channels: ["engine-room"], overrides: { engine, chain, gateway }, cfg: { headlineUtc: "16:03" } });
    const ch = env.runner.engineRoom!;
    await env.runUntil(T0 + 2_500, 250);
    expect((ch as unknown as { phase: string }).phase).toBe("opening");
    expect(ch.sim.state.next?.some((p) => p.kind === "input") ?? false).toBe(false);
    expect(ch.sim.state.players.some((p) => p.kind === "input")).toBe(false);
    chain.release!();
    await env.runUntil(T0 + 60_000, 250);
    const v = env.of("verdict", "engine-room")[0]!;
    expect(v.outcome === "YES" || v.outcome === "NO").toBe(true);
    expect(v.trust).toBeUndefined();
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    expect(bundle.inputs.every((i) => !i.payload.startsWith("move:"))).toBe(true);
  }, 120_000);
});

describe("RT-C-13: a void after lock is a public, logged fault with a record anyone can replay", () => {
  it("writes the void record (secret, bind, beacon) and emits a fault event; the secret opens the sealed hash", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    // The beacon cannot be fetched: the window voids at the start tick (the operator-visible "declined to play" path).
    env.beacon.failRounds.add(lockRound(testBeacon.chain, T0 + OPEN_MS));
    await env.runUntil(T0 + 40_000);
    const f = env.of("fault", "hilo")[0]!;
    expect(f.kind).toBe("post_lock_void");
    expect(f.windowId).toBe(1);
    const p = join(env.dataDir, "voids", "hilo", "1.json");
    expect(existsSync(p)).toBe(true);
    const rec = JSON.parse(readFileSync(p, "utf8")) as { kind: string; secret: string; bind: { nonce: string }; open: { secretHash: string }; reason: string };
    expect(rec.kind).toBe("post_lock");
    expect(bytesToHex(secretHash(hexToBytes(rec.secret)))).toBe(rec.open.secretHash);
    expect(rec.bind.nonce).toMatch(/^[0-9a-f]{64}$/);
    const st = env.runner.channels[0]!.status() as { postLockVoids: number; faults: unknown[] };
    expect(st.postLockVoids).toBe(1);
    expect(st.faults).toHaveLength(1);
  }, 60_000);
});

describe("RT-D-1 (house runner): request targets, process guards, rate-limit keys", () => {
  it("parseTarget never throws and refuses protocol-relative and malformed targets", () => {
    for (const t of ["///", "//[", "//%", "//:80", "//host:99999", "", "x", undefined]) expect(parseTarget(t)).toBeNull();
    expect(parseTarget("/status?x=1")?.pathname).toBe("/status");
  });

  it("a raw `GET ///` gets a 400 and the server keeps answering", async () => {
    const fs = new FeedServer({ store: {} as never, hello: () => ({}), status: () => ({ ok: 1 }), log: () => undefined });
    const port = await fs.listen(0, "127.0.0.1");
    const raw = (target: string) =>
      new Promise<string>((resolve) => {
        const s = createConnection(port, "127.0.0.1");
        let out = "";
        s.on("data", (d) => (out += d));
        s.on("close", () => resolve(out));
        s.on("error", () => resolve(out));
        s.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      });
    for (const t of ["///", "//[", "//%", "//:80"]) expect(await raw(t)).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw("/status")).toMatch(/^HTTP\/1\.1 200/);
    await fs.close();
  });

  it("process guards log and keep serving", () => {
    const handlers: Record<string, (e: unknown) => void> = {};
    const logs: string[] = [];
    installProcessGuards((m) => logs.push(m), { on: (ev: string, fn: (e: unknown) => void) => { handlers[ev] = fn; return process; } } as never);
    handlers.uncaughtException!(new Error("boom"));
    handlers.unhandledRejection!("nope");
    expect(logs).toHaveLength(2);
  });

  it("IPv6 clients share one /64 key; X-Forwarded-For counts only from a private peer", () => {
    expect(limitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(limitKey("2001:db8:1:2::1"));
    expect(limitKey("2001:db8:1:3::1")).not.toBe(limitKey("2001:db8:1:2::1"));
    expect(limitKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(isPrivatePeer("172.18.0.4")).toBe(true);
    expect(isPrivatePeer("::ffff:10.0.0.2")).toBe(true);
    expect(isPrivatePeer("::1")).toBe(true);
    expect(isPrivatePeer("203.0.113.9")).toBe(false);
    expect(isPrivatePeer("2001:db8::1")).toBe(false);
  });
});
