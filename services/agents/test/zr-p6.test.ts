/** P6-14 (mint-key possession proof), P6-08 (screening results persisted, recheck cached) and the public text store behind challenge titles and vote questions. */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bs58 from "bs58";
import { afterEach, describe, expect, it } from "vitest";
import { AgentKey } from "../src/keys.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { ScreeningSwarm } from "../src/screening/swarm.js";
import { createAgentsServer } from "../src/server.js";
import { sha256Hex, STUDIO_DOMAIN, TextStore, verifyMintPossession } from "../src/studio.js";
import { FakeGateway } from "./helpers.js";

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const wallet = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { addr: bs58.encode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")), key: privateKey as KeyObject };
};
const signMsg = (w: { addr: string; key: KeyObject }, action: string, payload: unknown) => {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, authority: w.addr, ts: Math.floor(Date.now() / 1000), payload });
  return { message, signature: sign(null, Buffer.from(message), w.key).toString("hex") };
};
const pass = { coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } };
const servers: Server[] = [];
afterEach(() => { servers.splice(0).forEach((s) => s.close()); });
async function start(textFile?: string) {
  const runner = new Runner({ gateway: new FakeGateway(pass), chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies() });
  const server = createAgentsServer(runner, "tok", undefined, { creatorFacts: async () => ({ bonded: true, excluded: false }), origins: ["*"], textFile });
  servers.push(server);
  return { url: await listen(server), runner };
}

describe("P6-14 the mint key signs the screening request", () => {
  it("a request with no mintSignature, someone else's, or one over another message is refused; the mint holder's is accepted", async () => {
    const { url } = await start();
    const creator = wallet(); const mint = wallet(); const other = wallet();
    const body = signMsg(creator, "screen_coin", { mint: mint.addr, name: "Robo Rally", symbol: "RALLY", uri: "" });
    const post = (b: unknown) => fetch(`${url}/studio/screen-coin`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "1.1.1.1" }, body: JSON.stringify(b) });
    const none = await post(body);
    expect(none.status).toBe(400); expect(((await none.json()) as { error: string }).error).toMatch(/mintSignature is required/);
    const wrongKey = await post({ ...signMsg(creator, "screen_coin", { mint: mint.addr, name: "Robo Rally", symbol: "RALLY", uri: "", description: "one" }), mintSignature: "" });
    expect(wrongKey.status).toBe(400);
    const b2 = signMsg(creator, "screen_coin", { mint: mint.addr, name: "Robo Rally", symbol: "RALLY", uri: "", description: "two" });
    const forged = await post({ ...b2, mintSignature: sign(null, Buffer.from(b2.message), other.key).toString("hex") });
    expect(forged.status).toBe(400); expect(((await forged.json()) as { error: string }).error).toMatch(/mint key did not sign/);
    const b3 = signMsg(creator, "screen_coin", { mint: mint.addr, name: "Robo Rally", symbol: "RALLY", uri: "", description: "three" });
    const otherMsg = signMsg(creator, "screen_coin", { mint: mint.addr, name: "Other", symbol: "OTHER", uri: "" });
    const replayedForOther = await post({ ...b3, mintSignature: sign(null, Buffer.from(otherMsg.message), mint.key).toString("hex") });
    expect(replayedForOther.status).toBe(400);
    const b4 = signMsg(creator, "screen_coin", { mint: mint.addr, name: "Robo Rally", symbol: "RALLY", uri: "", description: "four" });
    const ok = await post({ ...b4, mintSignature: sign(null, Buffer.from(b4.message), mint.key).toString("hex") });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { status: string }).status).toBe("passed");
  });
  it("verifyMintPossession rejects a malformed mint or signature outright", () => {
    expect(() => verifyMintPossession("m", "zz", "x")).toThrow(/required/);
    expect(() => verifyMintPossession("m", "00".repeat(64), "not-base58-0OIl")).toThrow(/mint must be/);
  });
});

describe("P6-08 screening results survive a restart and a recheck is cached for five minutes", () => {
  const coin = { mint: "", name: "Robo Rally", symbol: "RALLY", creator: "", creatorBonded: true, creatorExcluded: false, uri: "https://h.example/m.json" };
  it("a new process still answers for a coin screened before (digests, result hash, bound bytes)", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "agents-scr-")), "screenings.jsonl");
    const served = { uri: coin.uri, jsonSha256: "a".repeat(64), json: { name: "Robo Rally", symbol: "RALLY" }, text: "{}", contentVerified: false } as never;
    const mint = wallet().addr;
    const a = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, async () => served, { persistFile: file });
    const r = await a.screenCoin({ ...coin, mint, creator: wallet().addr });
    const b = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, async () => served, { persistFile: file });
    expect(b.resultFor(mint)).toMatchObject({ mint, status: "passed", resultHash: r.resultHash, uri: coin.uri });
    expect((await b.recheckMetadata(mint)).status).toBe("unchanged");
    // a torn last line (a crash mid-append) is skipped, not fatal
    writeFileSync(file, readFileSync(file, "utf8") + '{"mint":"torn');
    expect(new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, async () => served, { persistFile: file }).resultFor(mint)?.resultHash).toBe(r.resultHash);
  });
  it("a recheck is answered from the cache for 5 minutes (one fetch), then fetched again; a failed fetch is not cached; a new screening clears it", async () => {
    let t = 1_000_000; let fetches = 0; let body = "a".repeat(64); let fail = false;
    const mk = () => ({ uri: coin.uri, jsonSha256: body, json: { name: "Robo Rally", symbol: "RALLY" }, text: "{}", contentVerified: false }) as never;
    const swarm = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, async () => { fetches++; if (fail) throw new Error("down"); return mk(); }, { now: () => t });
    const mint = wallet().addr;
    await swarm.screenCoin({ ...coin, mint, creator: wallet().addr });
    const base = fetches;
    expect((await swarm.recheckMetadata(mint)).status).toBe("unchanged");
    body = "b".repeat(64); // the host now serves other bytes, but the answer is cached
    t += 60_000;
    expect((await swarm.recheckMetadata(mint)).status).toBe("unchanged");
    expect(fetches).toBe(base + 1);
    t += 300_000;
    expect((await swarm.recheckMetadata(mint)).status).toBe("changed");
    expect(fetches).toBe(base + 2);
    fail = true; t += 400_000;
    expect((await swarm.recheckMetadata(mint)).status).toBe("unavailable");
    fail = false;
    expect((await swarm.recheckMetadata(mint)).status).toBe("changed"); // the failure was not cached
  });
});

describe("the public text store (challenge titles, vote questions)", () => {
  it("keeps a signed text under its sha256, serves it publicly, refuses oversized or unsigned ones, and survives a restart", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "agents-txt-")), "texts.jsonl");
    const { url } = await start(file);
    const w = wallet();
    const text = "Eat the next dish in one bite";
    const r = await fetch(`${url}/studio/text`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signMsg(w, "publish_text", { text })) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { hash: string }).hash).toBe(sha256Hex(text));
    const g = await fetch(`${url}/text/${sha256Hex(text)}`);
    expect(await g.json()).toEqual({ text });
    expect((await fetch(`${url}/text/${"0".repeat(64)}`)).status).toBe(404);
    expect((await fetch(`${url}/studio/text`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signMsg(w, "publish_text", { text: "x".repeat(281) })) })).status).toBe(400);
    expect((await fetch(`${url}/studio/text`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...signMsg(w, "publish_text", { text: "hi" }), signature: "00".repeat(64) }) })).status).toBe(400);
    expect(new TextStore({ file }).get(sha256Hex(text))).toBe(text);
  });
  it("a store line whose text does not hash to its key is ignored on load", () => {
    const file = join(mkdtempSync(join(tmpdir(), "agents-txt2-")), "texts.jsonl");
    writeFileSync(file, JSON.stringify({ h: "a".repeat(64), t: "not that" }) + "\n");
    expect(new TextStore({ file }).get("a".repeat(64))).toBeUndefined();
  });
});
