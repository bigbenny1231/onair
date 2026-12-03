import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { QUICKNET, bytesToHex, scriptedPick, verifyBeacon, type ReplayBundle } from "@onair/house-sim";
import { AiCoach, AiGateway, parseCoachReply } from "../src/ai.ts";
import { HttpBeaconSource } from "../src/infra.ts";
import { Watchdog } from "../src/watchdog.ts";
import { makeEnv, T0 } from "./helpers.ts";

// Real quicknet beacon, round 123 (also the test vector in noislabs/drand-verify).
const SIG_123 = "b75c69d0b72a5d906e854e808ba7e2accb1542ac355ae486d591aa9d43765482e26cd02df835d3546d23c4b13e0dfc92";

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

function serve(handler: (body: string, res: import("node:http").ServerResponse) => void): Promise<string> {
  return new Promise((resolve) => {
    const s = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => handler(body, res));
    });
    servers.push(s);
    s.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
  });
}

describe("drand HTTP beacon source", () => {
  const ok = (sig: string, round = 123) => async () => ({ ok: true, status: 200, json: async () => ({ round, signature: sig }) });

  it("accepts the real quicknet round 123 only after BLS verification", async () => {
    expect(verifyBeacon(QUICKNET, 123, SIG_123)).toBe(true);
    const src = new HttpBeaconSource({ urls: ["https://relay.test"], fetchImpl: ok(SIG_123) });
    expect(await src.get(123)).toBe(SIG_123);
  });

  it("fails over between relays and rejects a signature that does not verify", async () => {
    const seen: string[] = [];
    const flaky = async (url: string) => {
      seen.push(url);
      if (url.startsWith("https://a.test")) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ round: 123, signature: SIG_123 }) };
    };
    const src = new HttpBeaconSource({ urls: ["https://a.test", "https://b.test"], fetchImpl: flaky });
    expect(await src.get(123)).toBe(SIG_123);
    expect(seen).toEqual([`https://a.test/${QUICKNET.hash}/public/123`, `https://b.test/${QUICKNET.hash}/public/123`]);

    const bad = new HttpBeaconSource({ urls: ["https://a.test"], fetchImpl: ok(SIG_123.replace(/^b7/, "b8")) });
    await expect(bad.get(123)).rejects.toThrow(/did not verify|unavailable/);
    const wrongRound = new HttpBeaconSource({ urls: ["https://a.test"], fetchImpl: ok(SIG_123, 124) });
    await expect(wrongRound.get(124)).rejects.toThrow(/unavailable/);
  });

  it("works against a real HTTP server speaking the drand relay API", async () => {
    const url = await serve((_b, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ round: 123, randomness: "00", signature: SIG_123 }));
    });
    const src = new HttpBeaconSource({ urls: [url] });
    expect(await src.get(123)).toBe(SIG_123);
  });
});

describe("AI coach", () => {
  const ctx = { team: 0 as const, windowId: 7, score: [0, 1] as [number, number], cards: ["press", "counter"] as ["press", "counter"], stats: { goals: [0, 1] as [number, number], shots: [2, 3] as [number, number], kicks: [5, 5] as [number, number], possession: [100, 120] as [number, number], half: [90, 130] as [number, number] }, matchSeconds: 120 };

  it("uses the model's card when the gateway answers in time", async () => {
    let got: { job?: string; input?: { team?: string; cards?: string[] }; requestId?: string; path?: string } = {};
    const url = await serve((body, res) => {
      got = JSON.parse(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", job: "coach_pick", output: { card: "long_ball", reason: "Their back line is high, go over it." }, model: "m", provider: null }));
    });
    const coach = new AiCoach(0, new AiGateway({ url, deadlineMs: 2000 }), "claude-haiku-5-5");
    const pick = await coach.pick(ctx);
    expect(pick).toEqual({ card: "long_ball", reason: "Their back line is high, go over it.", source: "ai" });
    // The gateway's own request shape (services/ai-gateway POST /v1/run).
    expect(got.job).toBe("coach_pick");
    expect(got.input?.team).toBe("red");
    expect(got.input?.cards).toContain("long_ball");
  });

  it("falls back to the scripted pick when the gateway misses its deadline or answers nonsense", async () => {
    const slow = await serve((_b, res) => setTimeout(() => res.end(JSON.stringify({ status: "ok", output: { card: "press", reason: "" } })), 600));
    const coach = new AiCoach(0, new AiGateway({ url: slow, deadlineMs: 150 }), "m");
    const t = Date.now();
    const pick = await coach.pick(ctx);
    expect(Date.now() - t).toBeLessThan(500);
    expect(pick).toEqual(scriptedPick(ctx));
    expect(pick.source).toBe("scripted");
    expect(coach.fallbacks).toBe(1);

    const junk = await serve((_b, res) => res.end(JSON.stringify({ status: "ok", output: { card: "teleport", reason: "" } })));
    expect((await new AiCoach(0, new AiGateway({ url: junk }), "m").pick(ctx)).source).toBe("scripted");
    expect((await new AiCoach(0, new AiGateway({ url: "http://127.0.0.1:1" }), "m").pick(ctx)).source).toBe("scripted");
    const held = await serve((_b, res) => res.end(JSON.stringify({ status: "held", output: { card: "press", reason: "" } })));
    expect((await new AiCoach(0, new AiGateway({ url: held }), "m").pick(ctx)).source).toBe("scripted");
    expect(parseCoachReply("no json here")).toBeNull();
  });
});

describe("WebSocket feed and HTTP routes", () => {
  it("sends hello, batched signed events filtered by subscription, and serves bundles", async () => {
    const env = await makeEnv({ channels: ["hilo", "botball"], overrides: { noServer: false }, cfg: { feedWorker: false } });
    const base = `http://127.0.0.1:${env.runner.port}`;
    const ws = new WebSocket(`ws://127.0.0.1:${env.runner.port}/feed`);
    const msgs: { type: string; events?: { type: string; channel: string }[]; [k: string]: unknown }[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    await new Promise((r) => ws.once("open", r));
    await new Promise((r) => setTimeout(r, 50));
    expect(msgs[0]!.type).toBe("hello");
    expect(msgs[0]!.feedKey).toBe(bytesToHex(env.runner.signer.publicKey));
    ws.send(JSON.stringify({ type: "sub", channels: ["hilo"] }));
    await new Promise((r) => setTimeout(r, 50));
    await env.runUntil(T0 + 63_000, 250);
    env.runner.server!.flush();
    await new Promise((r) => setTimeout(r, 100));
    const events = msgs.filter((m) => m.type === "batch").flatMap((m) => m.events!);
    expect(events.length).toBeGreaterThan(10);
    expect(new Set(events.map((e) => e.channel))).toEqual(new Set(["hilo"]));
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["phase", "checkpoint", "verdict", "hilo", "pack"]));

    const health = await (await fetch(`${base}/health`)).json();
    expect(health).toEqual({ ok: true });
    const bundle = (await (await fetch(`${base}/bundles/hilo/1.json`)).json()) as ReplayBundle;
    expect(bundle.windowId).toBe(1);
    expect((await fetch(`${base}/bundles/hilo/999.json`)).status).toBe(404);
    expect((await fetch(`${base}/bundles/../state/hilo.json`)).status).toBe(404);
    const status = (await (await fetch(`${base}/status`)).json()) as { status: { channel: string }[] };
    expect(status.status.map((s) => s.channel).sort()).toEqual(["botball", "hilo"]);
    // Pack secrets never leave the private store.
    const packId = (events.find((e) => e.type === "pack") as unknown as { packId: string }).packId;
    const pack = await (await fetch(`${base}/packs/${packId}.json`)).text();
    expect(pack).toContain('"root"');
    expect(pack).not.toContain("salt");
    ws.close();
    await env.runner.stop();
  });
});

describe("watchdog", () => {
  it("restarts the runner when it exits and when its heartbeat goes stale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "house-dog-"));
    const hb = join(dir, "heartbeat");
    let n = 0;
    const logs: string[] = [];
    // Child 1 exits at once; child 2 hangs without a heartbeat (killed); child 3 beats.
    const dog = new Watchdog({
      script: "unused",
      heartbeatFile: hb,
      staleMs: 400,
      restartDelayMs: 20,
      log: (m) => logs.push(m),
      spawnChild: () => {
        n += 1;
        const code = n === 1 ? "process.exit(3)" : n === 2 ? "setInterval(() => {}, 1000)" : `setInterval(() => require("fs").writeFileSync(${JSON.stringify(hb)}, String(Date.now())), 100)`;
        return spawn(process.execPath, ["-e", code], { stdio: "ignore" });
      },
    });
    writeFileSync(hb, "0");
    dog.start();
    const until = Date.now() + 8000;
    while (dog.starts < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1500));
    expect(dog.starts).toBe(3);
    expect(logs.some((l) => l.includes("exited"))).toBe(true);
    expect(logs.some((l) => l.includes("heartbeat stale"))).toBe(true);
    await dog.stop();
  });
});

describe("house bond (wave 1g)", () => {
  it("parses HOUSE_MARKET_LIQUIDITY and reports a short house bond in plain words", async () => {
    const { parseModeAmounts, SolanaHouseChain } = await import("../src/solana-chain.ts");
    const { bondFor, bondCheck } = await import("../src/chain/onair-ix.ts");
    expect(parseModeAmounts("play:1000000000, real:5")).toEqual({ play: 1_000_000_000n, real: 5n });
    expect(parseModeAmounts(undefined)).toEqual({});
    expect(() => parseModeAmounts("sol:1")).toThrow(/HOUSE_MARKET_LIQUIDITY/);
    expect(bondFor(1_000n)).toBe(1_250n);
    const feed = { publicKey: new Uint8Array(32).fill(7), sign: async () => new Uint8Array(64) };
    const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper: null as never, feed: feed as never, houseAuthority: "11111111111111111111111111111111", streams: {}, marketLiquidity: { play: 1_000_000_000n } });
    const bonds: Record<number, { bond: bigint[]; exposure: bigint[] }> = { 0: { bond: [1_000_000_000n, 0n], exposure: [0n, 0n] } };
    chain.ixs.creatorBond = async (_a: string, mode: number, amount: bigint) => bondCheck(bonds[0]!, mode, amount);
    const out = await chain.checkBond();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ mode: "play", ok: false, room: "800000000", planned: "1000000000" });
    expect(out[0]!.message).toMatch(/^The house's bond covers 800 pts more market liquidity; adding 1000 pts needs a bond of 1250 pts \(125% of the liquidity at stake\)\. Post 250 pts more bond first\.$/);
    bonds[0] = { bond: [1_250_000_000n, 0n], exposure: [0n, 0n] };
    expect((await chain.checkBond())[0]).toMatchObject({ ok: true, message: "" });
  });
});
