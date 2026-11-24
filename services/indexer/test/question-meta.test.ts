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
let STREAM = "", HOUSE_STREAM = "";
const rows: AccountRow[] = [];
const stored = new Map<string, Json>();
let base = "";
let close: () => void;

beforeAll(async () => {
  authority = await generateKeyPairSigner(true); operator = await generateKeyPairSigner(true); stranger = await generateKeyPairSigner(true);
  STREAM = (await generateKeyPairSigner()).address; HOUSE_STREAM = (await generateKeyPairSigner()).address;
  const CALL = (await generateKeyPairSigner()).address;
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
  } as unknown as Db;
  const { server } = createApi({ db });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());

async function signed(who: KeyPairSigner, over: Record<string, unknown> = {}, o: { sigFrom?: KeyPairSigner } = {}) {
  const message = JSON.stringify({ domain: QUESTION_META_DOMAIN, authority: who.address, stream: STREAM, questionHash: hash, text, template: "game.boss_clear", params: { seconds: 30 }, ts: Math.floor(Date.now() / 1000), ...over });
  const signer = o.sigFrom ?? who;
  const signature = hex(await signBytes((signer as unknown as { keyPair: CryptoKeyPair }).keyPair.privateKey, enc.encode(message)));
  return { message, signature };
}
const post = async (b: unknown) => { const r = await fetch(`${base}/v1/questions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }); return { status: r.status, body: (await r.json()) as { error?: string; ok?: boolean } }; };

describe("POST /v1/questions", () => {
  it("stores text, template and params for the stream authority's call", async () => {
    const r = await post(await signed(authority));
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(stored.get(`question:${hash}`)).toEqual({ text, template: "game.boss_clear", params: { seconds: 30 } });
  });
  it("accepts the stream's operator, and text alone with no template", async () => {
    stored.clear();
    expect((await post(await signed(operator, { template: undefined, params: undefined }))).status).toBe(200);
    expect(stored.get(`question:${hash}`)).toEqual({ text });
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
