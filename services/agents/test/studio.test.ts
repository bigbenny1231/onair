import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import bs58 from "bs58";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { metaHashHex } from "../src/screening/swarm.js";
import { createAgentsServer } from "../src/server.js";
import { ReplayGuard, STUDIO_DOMAIN, verifyStudioRequest } from "../src/studio.js";
import { FakeGateway } from "./helpers.js";

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

const KEYS = new Map<string, KeyObject>();
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const address = bs58.encode(raw);
  KEYS.set(address, privateKey);
  return { address, privateKey };
}
/** A screen_coin request carries the mint key's own signature over the same message (RT-C-4 mintSignature) when the payload's mint is a wallet made here. */
function signed(w: { address: string; privateKey: KeyObject }, action: string, payload: unknown, ts = Math.floor(Date.now() / 1000)) {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, authority: w.address, ts, payload });
  const mint = (payload as { mint?: string } | undefined)?.mint;
  const mk = typeof mint === "string" ? KEYS.get(mint) : undefined;
  return { message, signature: sign(null, Buffer.from(message), w.privateKey).toString("hex"), ...(mk ? { mintSignature: sign(null, Buffer.from(message), mk).toString("hex") } : {}) };
}

describe("verifyStudioRequest", () => {
  const w = wallet();
  const now = Math.floor(Date.now() / 1000);
  it("accepts a fresh signed message once", () => {
    const g = new ReplayGuard();
    const b = signed(w, "screen_coin", { a: 1 });
    expect(verifyStudioRequest(b, "screen_coin", now, g)).toMatchObject({ authority: w.address, payload: { a: 1 } });
    expect(() => verifyStudioRequest(b, "screen_coin", now, g)).toThrow(/already used/);
  });
  it("refuses a wrong action, an old message, a tampered message and a foreign signature", () => {
    const g = new ReplayGuard();
    expect(() => verifyStudioRequest(signed(w, "start_stream", {}), "screen_coin", now, g)).toThrow(/not screen_coin/);
    expect(() => verifyStudioRequest(signed(w, "screen_coin", {}, now - 900), "screen_coin", now, g)).toThrow(/too old/);
    const b = signed(w, "screen_coin", { name: "A" });
    expect(() => verifyStudioRequest({ ...b, message: b.message.replace('"A"', '"B"') }, "screen_coin", now, g)).toThrow(/bad signature/);
    const other = wallet();
    const forged = signed(other, "screen_coin", {});
    const claimed = forged.message.replace(other.address, w.address);
    expect(() => verifyStudioRequest({ message: claimed, signature: forged.signature }, "screen_coin", now, g)).toThrow(/bad signature/);
  });
});

describe("POST /studio/screen-coin", () => {
  const chain = new LoggingChainAdapter();
  const facts = new Map<string, { bonded: boolean; excluded: boolean }>();
  let server: Server;
  let url = "";
  let noChain: Server;
  let noChainUrl = "";
  beforeAll(async () => {
    const gateway = new FakeGateway({ coin_screening: { output: { pass: true, reasons: ["original name"], riskFlags: [] } } });
    const runner = new Runner({ gateway, chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
    server = createAgentsServer(runner, "secret-token-for-internal-routes", undefined, { creatorFacts: async (a) => facts.get(a) ?? { bonded: false, excluded: false }, origins: ["http://studio.test"] });
    url = await listen(server);
    noChain = createAgentsServer(runner, "secret-token-for-internal-routes");
    noChainUrl = await listen(noChain);
  });
  afterAll(() => { server?.close(); noChain?.close(); });
  const call = (base: string, body: unknown, origin = "http://studio.test") => fetch(`${base}/studio/screen-coin`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });

  it("screens a bonded creator's coin, attests with meta_hash and allows the Studio origin", async () => {
    const w = wallet(); facts.set(w.address, { bonded: true, excluded: false });
    const mint = wallet().address;
    const res = await call(url, signed(w, "screen_coin", { mint, name: "Kettle Club", symbol: "KETTLE", uri: "https://meta.test/KETTLE", description: "Vote on the next stall." }));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://studio.test");
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ status: "passed", mint, reasons: ["original name"] });
    expect(body.signer).toBeTruthy();
    expect(body.tx).toBeTruthy();
    const rec = chain.records.at(-1)!;
    expect(rec.method).toBe("attestScreening");
    const want = createHash("sha256").update(Buffer.from("Kettle Club\0KETTLE\0https://meta.test/KETTLE")).digest("hex");
    expect(rec.args).toMatchObject({ mint, passed: true, creator: w.address, metaHash: want });
    expect(metaHashHex("Kettle Club", "KETTLE", "https://meta.test/KETTLE")).toBe(want);
  });

  it("takes bond from the chain, not from the request", async () => {
    const w = wallet();
    const res = await call(url, signed(w, "screen_coin", { mint: wallet().address, name: "Noodle Run", symbol: "NOODL", uri: "", creatorBonded: true }));
    const body = (await res.json()) as any;
    expect(body.status).toBe("failed");
    expect(body.checks.find((c: any) => c.id === "creator_bonded").pass).toBe(false);
  });

  it("answers preflight, refuses bad signatures and runs only with chain reads", async () => {
    const pre = await fetch(`${url}/studio/screen-coin`, { method: "OPTIONS", headers: { origin: "http://studio.test" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    const w = wallet();
    const b = signed(w, "screen_coin", { mint: "x", name: "A", symbol: "AAA", uri: "" });
    expect((await call(url, { ...b, signature: "00".repeat(64) })).status).toBe(400);
    expect((await call(noChainUrl, b)).status).toBe(503);
    const other = await call(url, signed(w, "screen_coin", { mint: "x", name: "A", symbol: "AAA", uri: "" }), "http://elsewhere.test");
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });
});
