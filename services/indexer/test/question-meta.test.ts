/**
 * POST /v1/questions: a creator publishes a call's question text, template and params, signed by their wallet.
 * The signature, the question hash, the stream's authority / operator and the call on that stream are all checked.
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner, signBytes, type KeyPairSigner } from "@solana/kit";
import { createApi, QUESTION_META_DOMAIN } from "../src/api.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

const text = "Does the speedrunner clear the boss in under 30 seconds?";
const hash = createHash("sha256").update(text).digest("hex");
const enc = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

let authority: KeyPairSigner, operator: KeyPairSigner, stranger: KeyPairSigner;
let STREAM = "", HOUSE_STREAM = "", STREAM_B = "";
const rows: AccountRow[] = [];
const stored = new Map<string, Json>();
let base = "";
let close: () => void;

beforeAll(async () => {
  authority = await generateKeyPairSigner(true); operator = await generateKeyPairSigner(true); stranger = await generateKeyPairSigner(true);
  STREAM = (await generateKeyPairSigner()).address; HOUSE_STREAM = (await generateKeyPairSigner()).address;
  const CALL = (await generateKeyPairSigner()).address;
  STREAM_B = (await generateKeyPairSigner()).address;
  rows.push(
    { address: STREAM_B, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: stranger.address, operator: "11111111111111111111111111111111", is_house: false } },
    { address: (await generateKeyPairSigner()).address, program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: STREAM_B, question_hash: hash, index: "0" } },
  );
  rows.push(
    { address: STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: authority.address, operator: operator.address, is_house: false } },
    { address: HOUSE_STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: authority.address, operator: "11111111111111111111111111111111", is_house: true } },
    { address: CALL, program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: STREAM, question_hash: hash, index: "0" } },
  );
  const db = {
    async account(a: string) { return rows.find((r) => r.address === a) ?? null; },
    async accountsByName(name: string, _where: string, params: unknown[] = []) {
      return rows.filter((r) => r.name === name && String(r.data.stream) === String(params[0]) && String(r.data.question_hash) === String(params[1]));
    },
    async putMeta(kind: string, id: string, data: Json) { stored.set(`${kind}:${id}`, { ...(stored.get(`${kind}:${id}`) ?? {}), ...data }); },
    async replaceMeta(kind: string, id: string, data: Json) { stored.set(`${kind}:${id}`, { ...data }); },
  } as unknown as Db;
  const { server } = createApi({ db, startedAtS: 0 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // the same service after a restart 5 s from now: messages signed before it started must be refused (RT-D-15)
  const restarted = createApi({ db, startedAtS: Math.floor(Date.now() / 1000) + 5 });
  await new Promise<void>((r) => restarted.server.listen(0, "127.0.0.1", r));
  baseRestarted = `http://127.0.0.1:${(restarted.server.address() as AddressInfo).port}`;
  close = () => (server.close(), restarted.server.close());
});
afterAll(() => close?.());

async function signed(who: KeyPairSigner, over: Record<string, unknown> = {}, o: { sigFrom?: KeyPairSigner } = {}) {
  const message = JSON.stringify({ domain: QUESTION_META_DOMAIN, authority: who.address, stream: STREAM, questionHash: hash, text, template: "game.boss_clear", params: { seconds: 30 }, ts: Math.floor(Date.now() / 1000), ...over });
  const signer = o.sigFrom ?? who;
  const signature = hex(await signBytes((signer as unknown as { keyPair: CryptoKeyPair }).keyPair.privateKey, enc.encode(message)));
  return { message, signature };
}
const post = async (b: unknown, ip?: string) => { const r = await fetch(`${base}/v1/questions`, { method: "POST", headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}) }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json()) as { error?: string; ok?: boolean } }; };

let baseRestarted = "";
describe("POST /v1/questions replay across a restart (RT-D-15)", () => {
  it("a message signed before the service started cannot be replayed after it", async () => {
    const msg = await signed(authority, { ts: Math.floor(Date.now() / 1000) - 2 });
    const r = await fetch(`${baseRestarted}/v1/questions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(msg) });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error?: string }).error).toMatch(/signed before this service started/);
  });
});

describe("POST /v1/questions", () => {
  it("stores text, template and params for the stream authority's call", async () => {
    const r = await post(await signed(authority));
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(stored.get(`question:${hash}`)).toEqual({ text });
    expect(stored.get(`qmeta:${STREAM}:${hash}`)).toEqual({ template: "game.boss_clear", params: { seconds: 30 } });
  });
  it("accepts the stream's operator, and text alone with no template", async () => {
    stored.clear();
    expect((await post(await signed(operator, { template: undefined, params: undefined }))).status).toBe(200);
    expect(stored.get(`question:${hash}`)).toEqual({ text });
  });
  it("another creator's call with the same question hash on their own stream cannot overwrite this stream's template and params (judge-off-a)", async () => {
    stored.clear();
    expect((await post(await signed(authority, { ts: Math.floor(Date.now() / 1000) - 20 }))).status).toBe(200);
    expect((await post(await signed(stranger, { ts: Math.floor(Date.now() / 1000) - 21, stream: STREAM_B, template: "evil.template", params: { seconds: 1 } }))).status).toBe(200);
    expect(stored.get(`qmeta:${STREAM}:${hash}`)).toEqual({ template: "game.boss_clear", params: { seconds: 30 } });
    expect(stored.get(`qmeta:${STREAM_B}:${hash}`)).toEqual({ template: "evil.template", params: { seconds: 1 } });
    expect(stored.get(`question:${hash}`)).toEqual({ text }); // text is hash-bound: the same for everyone
  });
  it("a creator can unset a field by republishing without it, and a captured message cannot be replayed", async () => {
    stored.clear();
    const first = await signed(authority, { ts: Math.floor(Date.now() / 1000) - 7 });
    expect((await post(first)).status).toBe(200);
    expect((await post(first)).status).toBe(409);
    expect((await post(await signed(authority, { params: undefined, ts: Math.floor(Date.now() / 1000) - 8 }))).status).toBe(200);
    expect(stored.get(`qmeta:${STREAM}:${hash}`)).toEqual({ template: "game.boss_clear" });
  });
  it("limits per real client address (X-Forwarded-For from the proxy), so junk from one address cannot lock everyone out, and before any signature work", async () => {
    let status = 0;
    for (let i = 0; i < 31; i++) status = (await post({ message: "x", signature: "y" }, "9.9.9.9")).status;
    expect(status).toBe(429);
    expect((await post({ message: "x", signature: "y" }, "8.8.8.8")).status).toBe(400); // another client is unaffected
  });
  it("refuses a wallet that does not run the stream", async () => {
    const r = await post(await signed(stranger));
    expect(r.status).toBe(403);
  });
  it("refuses a signature from another key, a tampered message and a stale timestamp", async () => {
    expect((await post(await signed(authority, {}, { sigFrom: stranger }))).status).toBe(401);
    const ok = await signed(authority);
    expect((await post({ ...ok, message: ok.message.replace('"seconds":30', '"seconds":31') })).status).toBe(401);
    expect((await post(await signed(authority, { ts: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(400);
  });
  it("refuses a hash that is not the sha256 of the text, and a wrong domain", async () => {
    const bad = await post(await signed(authority, { questionHash: "0".repeat(64) }));
    expect(bad.status).toBe(400); expect(bad.body.error).toMatch(/sha256/);
    expect((await post(await signed(authority, { domain: "something-else" }))).status).toBe(400);
  });
  it("refuses a question no call on that stream asks, a house channel, and a bad template", async () => {
    const other = "Will they die twice?";
    expect((await post(await signed(authority, { text: other, questionHash: createHash("sha256").update(other).digest("hex") }))).status).toBe(409);
    expect((await post(await signed(authority, { stream: HOUSE_STREAM }))).status).toBe(403);
    expect((await post(await signed(authority, { template: "has spaces" }))).status).toBe(400);
  });
  it("rate limits one wallet", async () => {
    let last = 0;
    for (let i = 0; i < 14; i++) last = (await post(await signed(authority, { ts: Math.floor(Date.now() / 1000) - (i % 5) }))).status;
    expect(last).toBe(429);
  });
});
