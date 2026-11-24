import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { EventFeeder, sampleFrameIndices, type ChainReader, type Fetch } from "../src/feeder.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { createMetaFetcher, httpsGet, MetadataError, type CoinMetadata } from "../src/screening/metadata.js";
import { isContentAddressed, ScreeningSwarm, type CoinSubmission } from "../src/screening/swarm.js";
import { createAgentsServer } from "../src/server.js";
import { ReplayGuard, STUDIO_DOMAIN, verifyStudioRequest, type MintStatus } from "../src/studio.js";
import { FakeGateway } from "./helpers.js";

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const wallet = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { addr: bs58.encode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")), key: privateKey as KeyObject };
};
type W = ReturnType<typeof wallet>;
const signedBody = (w: W, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action: "screen_coin", ...extra, authority: w.addr, ts: Math.floor(Date.now() / 1000), payload });
  return { message, signature: sign(null, Buffer.from(message), w.key).toString("hex") };
};
const call = async (url: string, w: W, payload: Record<string, unknown>, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
  const r = await fetch(`${url}/studio/screen-coin`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(signedBody(w, payload, extra)) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const pass = { coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } };
const facts = (bonded: Set<string>) => async (a: string) => ({ bonded: bonded.has(a), excluded: false });

describe("RT-C-4 another wallet cannot overwrite a creator's screening or take their mint", () => {
  it("the attacker's re-screen of the victim's mint is refused; only the victim's attestation is written; the victim can re-screen", async () => {
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const victim = wallet(); const attacker = wallet();
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([victim.addr, attacker.addr])), origins: ["*"] });
    const url = await listen(server);
    const mint = wallet().addr;
    expect((await call(url, victim, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" })).body.status).toBe("passed");
    const b = await call(url, attacker, { mint, name: "Onair Fans", symbol: "OFAN", uri: "" });
    expect(b.status).toBe(409);
    expect((await call(url, victim, { mint, name: "Robo Rally", symbol: "RALLY", uri: "", description: "again" })).status).toBe(200);
    server.close();
    const attests = chain.of("attestScreening") as { args: { mint: string; passed: boolean; creator: string } }[];
    expect(attests.map((x) => [x.args.mint, x.args.passed, x.args.creator])).toEqual([[mint, true, victim.addr], [mint, true, victim.addr]]);
  });

  it("an unbonded wallet does not take a mint (cannot lock the real owner out) and is not attested", async () => {
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const victim = wallet(); const free = wallet();
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([victim.addr])), origins: ["*"] });
    const url = await listen(server);
    const mint = wallet().addr;
    expect((await call(url, free, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" })).body.status).toBe("failed");
    expect((await call(url, victim, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" })).body.status).toBe("passed");
    server.close();
    expect((chain.of("attestScreening") as { args: { creator: string } }[]).map((x) => x.args.creator)).toEqual([victim.addr]);
  });

  it("the chain is the record: a live attestation by someone else, a registered coin or an existing token refuse the mint even after a restart", async () => {
    const victim = wallet(); const attacker = wallet();
    const mint = wallet().addr;
    const now = Date.now();
    const cases: [string, MintStatus][] = [
      ["live attestation", { exists: false, coinCreator: null, screening: { creator: victim.addr, expiresAtS: Math.floor(now / 1000) + 3600, used: false } }],
      ["registered coin", { exists: true, coinCreator: victim.addr, screening: { creator: victim.addr, expiresAtS: 1, used: true } }],
      ["existing token", { exists: true, coinCreator: null, screening: null }],
    ];
    for (const [, st] of cases) {
      const chain = new LoggingChainAdapter();
      const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
      const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([victim.addr, attacker.addr])), mintStatus: async () => st, origins: ["*"] });
      const url = await listen(server);
      expect((await call(url, attacker, { mint, name: "Onair Fans", symbol: "OFAN", uri: "" })).status).toBe(409);
      expect(chain.of("attestScreening")).toHaveLength(0);
      server.close();
    }
    // the same wallet's own live attestation, and an expired one by anyone, are fine
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const own: MintStatus = { exists: false, coinCreator: null, screening: { creator: victim.addr, expiresAtS: Math.floor(now / 1000) + 3600, used: false } };
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([victim.addr])), mintStatus: async () => own, origins: ["*"] });
    const url = await listen(server);
    expect((await call(url, victim, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" })).status).toBe(200);
    server.close();
  });

  it("two concurrent requests for one mint from two bonded wallets: exactly one is attested", async () => {
    const chain = new LoggingChainAdapter();
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] }, delayMs: 50 } });
    const runner = new Runner({ gateway: gw, chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const a = wallet(); const b = wallet();
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([a.addr, b.addr])), origins: ["*"] });
    const url = await listen(server);
    const mint = wallet().addr;
    const [ra, rb] = await Promise.all([call(url, a, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" }), call(url, b, { mint, name: "Robo Rally", symbol: "RALLY", uri: "" })]);
    expect([ra.status, rb.status].sort()).toEqual([200, 409]);
    expect(chain.of("attestScreening")).toHaveLength(1);
    server.close();
  });
});

describe("RT-C-4 / RT-D-10 a bonded wallet cannot squat tickers with throwaway mints", () => {
  it("a new pass releases the wallet's earlier unregistered reservation", async () => {
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const squatter = wallet().addr; const rival = wallet().addr;
    const sub = (mint: string, symbol: string, creator: string): CoinSubmission => ({ mint, name: `Coin ${symbol}`, symbol, creator, creatorBonded: true, creatorExcluded: false });
    await runner.handle({ type: "coin_created", coin: sub(wallet().addr, "AAAA", squatter) });
    await runner.handle({ type: "coin_created", coin: sub(wallet().addr, "BBBB", squatter) });
    const r = (await runner.handle({ type: "coin_created", coin: sub(wallet().addr, "AAAA", rival) })) as { status: string };
    expect(r.status).toBe("passed");
    const held = (await runner.handle({ type: "coin_created", coin: sub(wallet().addr, "BBBB", rival) })) as { status: string };
    expect(held.status).toBe("failed");
  });
});

describe("RT-D-10 nothing is fetched for a submission that already fails, and a fetch has a total deadline", () => {
  it("an unbonded wallet's URI is never fetched", async () => {
    let fetched = 0;
    const fetchMeta = async (): Promise<CoinMetadata> => { fetched++; throw new Error("must not be called"); };
    const swarm = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, fetchMeta);
    const base = { mint: wallet().addr, name: "Robo Rally", symbol: "RALLY", creator: wallet().addr, creatorExcluded: false, uri: "https://evil.example/m.json" };
    expect((await swarm.screenCoin({ ...base, creatorBonded: false })).status).toBe("failed");
    expect((await swarm.screenCoin({ ...base, creatorBonded: true, symbol: "bad symbol" })).status).toBe("failed");
    expect(fetched).toBe(0);
  });

  it("a server dripping a byte every 400 ms is cut off at the deadline, not after minutes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rtd-cert-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=drip.test"], { stdio: "ignore" });
    const srv = https.createServer({ key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")) }, (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      let n = 0;
      const t = setInterval(() => { res.write(n++ === 0 ? "{" : " "); if (n > 40) { clearInterval(t); res.end("}"); } }, 400);
      res.on("close", () => clearInterval(t));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    const lookup = ((_h: string, o: any, cb: any) => (o?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4))) as never;
    const t0 = Date.now();
    await expect(httpsGet(new URL(`https://drip.test:${port}/`), "application/json", 64 * 1024, 1000, lookup, { rejectUnauthorized: false })).rejects.toThrow(MetadataError);
    expect(Date.now() - t0).toBeLessThan(2500);
    srv.close();
  }, 30_000);

  it("the whole fetch (json, redirects and image) shares one budget", async () => {
    let calls = 0;
    const get = (async (_u: string, _a: string, _m: number, l: { deadline?: number }) => {
      calls++;
      await new Promise((r) => setTimeout(r, 120));
      if (l.deadline !== undefined && Date.now() > l.deadline) throw new MetadataError("timed out (total deadline)");
      return { status: 200, headers: {}, body: Buffer.from(calls === 1 ? JSON.stringify({ name: "A", image: "https://x.example/i.png" }) : "x") };
    }) as never;
    const f = createMetaFetcher({ totalMs: 200 }, get);
    const m = await f("https://x.example/m.json");
    expect(m.imageNote).toMatch(/total deadline|not jpeg/);
    expect(calls).toBe(2);
  });
});

describe("RT-C-11 the screened bytes are bound and re-checkable", () => {
  const mkMeta = (jsonHash: string, img: string | null): CoinMetadata => ({ uri: "https://h.example/m.json", jsonSha256: jsonHash, json: { name: "Robo Rally", symbol: "RALLY" }, text: "{}", ...(img ? { image: { mime: "image/png" as const, data: "AA==", sha256: img } } : {}) });
  it("exposes the digests, flags mutable hosts and detects a swap after the pass", async () => {
    let served = mkMeta("aa".repeat(32), "bb".repeat(32));
    const chain = new LoggingChainAdapter();
    const swarm = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), chain, () => new Set(), [], undefined, async () => served);
    const r = await swarm.screenCoin({ mint: wallet().addr, name: "Robo Rally", symbol: "RALLY", creator: wallet().addr, creatorBonded: true, creatorExcluded: false, uri: "https://h.example/m.json" });
    expect(r.status).toBe("passed");
    expect(r.bound).toMatchObject({ metadataSha256: "aa".repeat(32), imageSha256: "bb".repeat(32), uri: "https://h.example/m.json", contentAddressed: false });
    expect((await swarm.recheckMetadata(r.mint)).status).toBe("unchanged");
    served = mkMeta("cc".repeat(32), "bb".repeat(32));
    expect((await swarm.recheckMetadata(r.mint)).status).toBe("changed");
    served = mkMeta("aa".repeat(32), "dd".repeat(32));
    expect((await swarm.recheckMetadata(r.mint)).status).toBe("changed");
    expect((await swarm.recheckMetadata(wallet().addr)).status).toBe("unknown");
  });
  it("recognises content-addressed URIs", () => {
    expect(isContentAddressed("ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/m.json")).toBe(true);
    expect(isContentAddressed("ar://abc")).toBe(true);
    expect(isContentAddressed("https://arweave.net/" + "a".repeat(43))).toBe(true);
    expect(isContentAddressed("https://ipfs.io/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG")).toBe(true);
    expect(isContentAddressed("https://evil.example/m.json")).toBe(false);
    expect(isContentAddressed("https://evil.example/ipfs/notacid")).toBe(false);
    expect(isContentAddressed(undefined)).toBe(false);
  });
  it("GET /studio/screening/:mint serves the bound digests and the recheck", async () => {
    const served = mkMeta("aa".repeat(32), null);
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies(), metaFetcher: async () => served });
    const w = wallet();
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([w.addr])), origins: ["*"] });
    const url = await listen(server);
    const mint = wallet().addr;
    expect((await call(url, w, { mint, name: "Robo Rally", symbol: "RALLY", uri: "https://h.example/m.json" })).body.status).toBe("passed");
    const g = (await (await fetch(`${url}/studio/screening/${mint}?recheck=1`)).json()) as { bound: { metadataSha256: string }; recheck: { status: string } };
    expect(g.bound.metadataSha256).toBe("aa".repeat(32));
    expect(g.recheck.status).toBe("unchanged");
    expect((await fetch(`${url}/studio/screening/${wallet().addr}`)).status).toBe(404);
    server.close();
  });
});

describe("RT-C-12 the frames the models see cannot be predicted from public data", () => {
  it("takes one frame from each part of the window, differently for different seeds, the same for the same seed", () => {
    const n = 21;
    const a = sampleFrameIndices(n, 4, Buffer.from("seed-a"));
    expect(sampleFrameIndices(n, 4, Buffer.from("seed-a"))).toEqual(a);
    a.forEach((i, k) => { expect(i).toBeGreaterThanOrEqual(Math.floor((k * n) / 4)); expect(i).toBeLessThan(Math.floor(((k + 1) * n) / 4)); });
    const seen = new Set<string>();
    for (let s = 0; s < 60; s++) seen.add(sampleFrameIndices(n, 4, Buffer.from(`seed-${s}`)).join(","));
    expect(seen.size).toBeGreaterThan(20);
  });

  it("the feeder no longer picks the fixed first/third/two-thirds/last frames", async () => {
    const N = 21;
    const root = "ab".repeat(32);
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const picks: number[][] = [];
    const run = async (seedFn?: (s: string, r: string) => Uint8Array) => {
      const hashes = Array.from({ length: N }, (_, i) => sha(`f${i}`));
      const fetch: Fetch = async (u) => {
        const path = u.replace(/^https?:\/\/[^/]+/, "");
        const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, arrayBuffer: async () => new ArrayBuffer(4) });
        if (path.startsWith("/v1/events")) return ok([{ signature: "s", seq: 1, slot: 10, data: { subject: "S", root, frame_count: N } }]);
        if (path.startsWith("/v1/calls/")) return ok({ streamId: "St", question: "Q?", status: "x" });
        if (path === "/v1/streams/St") return ok({ grade: "M", kind: "creator" });
        if (path.endsWith("/frames")) return ok({ frameCount: N, root: { hash: root }, frames: hashes.map((h, index) => ({ index, hash: h })) });
        if (path.startsWith("/frames/")) return ok({});
        const m = /\/proof\/([0-9a-f]{64})$/.exec(path);
        if (m) return ok({ index: hashes.indexOf(m[1]!), frameCount: N, path: [] });
        return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      };
      const chain = { slot: async () => 100_000, callFacts: async () => ({ questionHash: sha("Q?"), isHouse: false, watchEndsAtMs: 0 }), verdictExists: async () => false } as unknown as ChainReader;
      const f = new EventFeeder({ indexerUrl: "http://idx", proofUrl: "http://proof", requireWatchEnded: false, bootWindowSlots: -1 }, { handle: async (e: any) => void picks.push(e.inclusion.map((x: { index: number }) => x.index)), fetch, chain, sampleSeed: seedFn });
      await f.tickVerdicts();
    };
    for (let i = 0; i < 12; i++) await run();
    expect(new Set(picks.map((p) => p.join(","))).size).toBeGreaterThan(6);
    expect(picks.every((p) => p.length === 4)).toBe(true);
    // a fixed secret seed reproduces the same sample
    const before = picks.length;
    await run(() => Buffer.from("k")); await run(() => Buffer.from("k"));
    expect(picks[before]).toEqual(picks[before + 1]);
  });
});

describe("RT-D-15 the replay guard survives a restart and carries an audience", () => {
  it("a used signature is refused by a new process reading the same file; torn tail is cut", () => {
    const file = join(mkdtempSync(join(tmpdir(), "agents-replay-")), "r.log");
    const w = wallet();
    const body = signedBody(w, { a: 1 }, { aud: "https://agents.example" });
    const nowS = Math.floor(Date.now() / 1000);
    expect(verifyStudioRequest(body, "screen_coin", nowS, new ReplayGuard(300, 100_000, file), 300, "https://agents.example").authority).toBe(w.addr);
    expect(() => verifyStudioRequest(body, "screen_coin", nowS, new ReplayGuard(300, 100_000, file), 300, "https://agents.example")).toThrow(/already used/);
    appendFileSync(file, "deadbeef"); // a crash mid-append
    expect(() => new ReplayGuard(300, 100_000, file)).not.toThrow();
  });
  it("refuses a request signed for another deployment (or without an audience) when one is configured", async () => {
    const w = wallet();
    const nowS = Math.floor(Date.now() / 1000);
    expect(() => verifyStudioRequest(signedBody(w, {}), "screen_coin", nowS, new ReplayGuard(), 300, "https://a.example")).toThrow(/another service/);
    expect(() => verifyStudioRequest(signedBody(w, {}, { aud: "https://b.example" }), "screen_coin", nowS, new ReplayGuard(), 300, "https://a.example")).toThrow(/another service/);
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set([w.addr])), audience: "https://a.example", origins: ["*"] });
    const url = await listen(server);
    const p = { mint: wallet().addr, name: "Robo Rally", symbol: "RALLY", uri: "" };
    expect((await call(url, w, p)).status).toBe(400);
    expect((await call(url, w, p, { aud: "https://a.example" })).status).toBe(200);
    server.close();
  });
});

describe("client address rule and concurrency in the agents", () => {
  it("keys the per-IP bucket on the last X-Forwarded-For element from a private peer, and IPv6 by /64", async () => {
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: new FakeGateway(pass), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set()), trustProxy: true, ipLimit: { burst: 2, refillS: 1000 }, origins: ["*"] });
    const url = await listen(server);
    const hit = async (xff: string) => (await fetch(`${url}/studio/screen-coin`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": xff }, body: "{}" })).status;
    expect(await hit("203.0.113.9")).toBe(400);
    expect(await hit("1.1.1.1, 203.0.113.9")).toBe(400);
    expect(await hit("2.2.2.2, 203.0.113.9")).toBe(429); // a made-up first element buys nothing
    expect(await hit("203.0.113.10")).toBe(400);
    expect(await hit("2001:db8:7:7::1")).toBe(400);
    expect(await hit("2001:db8:7:7:abcd::2")).toBe(400);
    expect(await hit("2001:db8:7:7:ffff::3")).toBe(429);
    server.close();
  });
  it("answers 503 when too many screenings are in flight", async () => {
    const chain = new LoggingChainAdapter();
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] }, delayMs: 300 } });
    const runner = new Runner({ gateway: gw, chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const ws = [wallet(), wallet(), wallet()];
    const server = createAgentsServer(runner, "t", undefined, { creatorFacts: facts(new Set(ws.map((w) => w.addr))), maxConcurrent: 2, origins: ["*"] });
    const url = await listen(server);
    const rs = await Promise.all(ws.map((w, i) => call(url, w, { mint: wallet().addr, name: "Robo Rally", symbol: `R${i}ALLY`, uri: "" })));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 503]);
    server.close();
  });
});
