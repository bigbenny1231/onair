/**
 * POST /v1/creator-meta: a wallet-signed name for the creator's own stream, Show Coin and profile. Runs the real API over a small
 * in-memory stand-in for the database (accounts, offchain_meta and the first-claim-wins rule of Db.claimMeta).
 */
import { createHash, generateKeyPairSync, sign as edSign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { getAddressDecoder, getBase58Decoder } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { canonicalJson, creatorMetaMessage, normalizeMeta } from "../src/creator-meta.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

interface Wallet { key: KeyObject; address: string }
function wallet(): Wallet {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { key: privateKey, address: getAddressDecoder().decode(Uint8Array.from(raw)) };
}
const A = wallet(); // a creator
const B = wallet(); // another creator
const C = wallet(); // a stranger
const PDA_A = wallet().address;
const PDA_B = wallet().address;
const STREAM_A = wallet().address;
const STREAM_A_REAL = wallet().address;
const STREAM_B = wallet().address;
const HOUSE = wallet().address;
const MINT_A = wallet().address;
const COIN_A = wallet().address;

const rows: AccountRow[] = [
  { address: PDA_A, program: "onair_core", name: "Creator", lamports: 1, slot: 1, data: { authority: A.address } },
  { address: PDA_B, program: "onair_core", name: "Creator", lamports: 1, slot: 1, data: { authority: B.address } },
  { address: STREAM_A, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: A.address, operator: C.address, creator: PDA_A, mode: 0, is_house: false } },
  { address: STREAM_A_REAL, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: A.address, operator: "11111111111111111111111111111111", creator: PDA_A, mode: 1, is_house: false } },
  { address: STREAM_B, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: B.address, operator: "11111111111111111111111111111111", creator: PDA_B, mode: 0, is_house: false } },
  { address: HOUSE, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: A.address, operator: A.address, creator: PDA_A, mode: 0, is_house: true } },
  { address: COIN_A, program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: MINT_A, creator: A.address, mode: 0 } },
];
const store = new Map<string, Json>(); // `${kind}:${id}` -> data
const db = {
  async account(a: string) { return rows.find((r) => r.address === a) ?? null; },
  async accountsByName(name: string, where = "", params: unknown[] = []) {
    const m = /data->>'(\w+)' = \$2/.exec(where);
    return rows.filter((r) => r.name === name && (!m || String(r.data[m[1]!]) === String(params[0])));
  },
  async meta(kind: string, ids?: string[]) {
    return new Map([...store].filter(([k]) => k.startsWith(`${kind}:`) && (!ids || ids.includes(k.slice(kind.length + 1)))).map(([k, v]) => [k.slice(kind.length + 1), v]));
  },
  async claimMeta(kind: string, id: string, data: Json, unique: string[], exempt?: (h: string) => Promise<boolean>) {
    for (const f of unique) {
      for (const [k, v] of store) {
        const [kk, holder] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
        if (kk !== kind || holder === id) continue;
        if (typeof v[f] === "string" && String(v[f]).toLowerCase() === String(data[f]).toLowerCase() && !(exempt && (await exempt(holder)))) return { ok: false as const, field: f, holder };
      }
    }
    store.set(`${kind}:${id}`, { ...(store.get(`${kind}:${id}`) ?? {}), ...data });
    return { ok: true as const };
  },
} as unknown as Db;

let base = "";
let close: () => void;
beforeAll(async () => {
  const { server } = createApi({ db, creatorMetaPerMin: 1000 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

const now = () => Math.floor(Date.now() / 1000);
function signed(w: Wallet, kind: string, address: string, meta: unknown, ts = now(), authority = w.address) {
  const sig = getBase58Decoder().decode(Uint8Array.from(edSign(null, Buffer.from(creatorMetaMessage(kind, address, meta, ts), "utf8"), w.key)));
  return { kind, address, authority, meta, ts, sig };
}
async function post(body: unknown) {
  const r = await fetch(`${base}/v1/creator-meta`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "9.9.9.9" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

describe("canonical JSON and the signed message", () => {
  it("sorts keys recursively, with no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: "é" } })).toBe('{"a":{"c":"é","d":[3,{"x":2,"y":1}]},"b":1}');
    const digest = createHash("sha256").update('{"a":2,"b":1}', "utf8").digest("hex");
    expect(creatorMetaMessage("stream", "ADDR", { b: 1, a: 2 }, 7)).toBe(`onair-creator-meta-v1\nstream\nADDR\n${digest}\n7`);
  });
});

describe("normalizeMeta", () => {
  it("keeps allowed keys only, trims, and enforces the caps", () => {
    expect(normalizeMeta("stream", { slug: "me-ana", title: "  Ana   live ", category: "IRL" })).toEqual({ slug: "me-ana", title: "Ana live", category: "IRL" });
    expect(normalizeMeta("coin", { sym: "ANA", name: "Ana", pitch: "x".repeat(140), hue: 359 })).toMatchObject({ sym: "ANA", hue: "359" });
    expect(normalizeMeta("creator", { name: "Ana", handle: "ana_1", avatar: 4 })).toEqual({ name: "Ana", handle: "ana_1", avatar: "4" });
    for (const [kind, meta] of [
      ["stream", { slug: "me-ana", renderer: "livekit" }], // not an allowed key
      ["stream", { slug: "AB" }], ["stream", { slug: "botball" }], ["stream", { title: "x".repeat(61) }],
      ["coin", { sym: "ana" }], ["coin", { sym: "A" }], ["coin", { sym: "TOOLONGSYMBOL" }], ["coin", { pitch: "x".repeat(141) }], ["coin", { hue: 360 }], ["coin", { hue: 1.5 }], ["coin", { hue: "20" }],
      ["creator", { handle: "ab" }], ["creator", { handle: "Ana" }], ["creator", { handle: "a".repeat(21) }], ["creator", { name: "<b>x</b>" }],
      ["creator", { avatar: "https://evil.example/a.png" }], ["creator", { avatar: "data:image/png;base64,AAAA" }], ["creator", {}],
    ] as const) expect(() => normalizeMeta(kind, meta), JSON.stringify(meta)).toThrow();
  });
});

describe("POST /v1/creator-meta", () => {
  it("accepts a valid signature from the stream's authority (and its operator) and stores the meta", async () => {
    expect((await post(signed(A, "creator", PDA_A, { handle: "ana", name: "Ana" }))).status).toBe(200); // the profile comes first
    expect((await post(signed(B, "creator", PDA_B, { handle: "ben_1", name: "Ben" }))).status).toBe(200);
    const meta = { slug: "me-ana", title: "Ana plays", category: "Gaming" };
    const r = await post(signed(A, "stream", STREAM_A, meta));
    expect(r.status).toBe(200);
    expect(store.get(`stream:${STREAM_A}`)).toEqual(meta);
    // the operator key may name the stream too (it signs as itself)
    expect((await post(signed(C, "stream", STREAM_A, { title: "Ana plays more" }))).status).toBe(200);
    expect(store.get(`stream:${STREAM_A}`)).toEqual({ ...meta, title: "Ana plays more" });
  });

  it("refuses a bad signature, a signature over other content, an old or future timestamp, and a non-owner", async () => {
    const ok = signed(A, "stream", STREAM_A, { title: "Hello" });
    expect((await post({ ...ok, sig: signed(A, "stream", STREAM_A, { title: "Other" }).sig })).status).toBe(401); // signed for other meta
    expect((await post({ ...ok, meta: { title: "Tampered" } })).status).toBe(401);
    expect((await post({ ...ok, authority: B.address })).status).toBe(401); // not signed by that key
    expect((await post({ ...ok, sig: signed(C, "stream", STREAM_A, { title: "Hello" }).sig })).status).toBe(401); // right length, wrong key
    expect((await post({ ...ok, sig: "1".repeat(88) })).status).toBe(400); // not 64 bytes
    expect((await post({ ...ok, sig: "not base58 !!" })).status).toBe(400);
    expect((await post(signed(A, "stream", STREAM_A, { title: "Old" }, now() - 301))).status).toBe(400);
    expect((await post(signed(A, "stream", STREAM_A, { title: "Future" }, now() + 301))).status).toBe(400);
    expect((await post(signed(A, "stream", STREAM_A, { title: "Edge" }, now() - 250))).status).toBe(200);
    // a valid signature by a wallet that does not own the account
    expect((await post(signed(B, "stream", STREAM_A, { title: "Mine now" }))).status).toBe(403);
    expect((await post(signed(B, "coin", MINT_A, { name: "Mine" }))).status).toBe(403);
    expect((await post(signed(B, "creator", PDA_A, { name: "Mine" }))).status).toBe(403);
    // a house channel is never named by a creator, an unknown account is a 404, an unknown kind a 400
    expect((await post(signed(A, "stream", HOUSE, { title: "House" }))).status).toBe(403);
    expect((await post(signed(A, "stream", PDA_A, { title: "Not a stream" }))).status).toBe(404);
    expect((await post(signed(A, "wat", STREAM_A, { title: "x" }))).status).toBe(400);
    expect(store.get(`stream:${STREAM_A}`)?.title).toBe("Edge");
  });

  it("first claim wins for a slug, a symbol and a handle (409), the same address may update its own", async () => {
    expect((await post(signed(A, "stream", STREAM_A, { slug: "me-ana" }))).status).toBe(200);
    expect((await post(signed(B, "stream", STREAM_B, { slug: "me-ana" }))).status).toBe(403); // not Ben's handle: no squatting
    expect((await post(signed(B, "stream", STREAM_B, { slug: "ME-ANA" })).then((x) => x.status))).toBe(400); // slugs are lower case
    expect((await post(signed(A, "stream", STREAM_A, { slug: "me-ana", title: "again" }))).status).toBe(200); // own claim, updated
    // one creator's play and real streams share a slug (the catalog pairs them)
    expect((await post(signed(A, "stream", STREAM_A_REAL, { slug: "me-ana" }))).status).toBe(200);
    // a plain slug that someone holds is a 409
    expect((await post(signed(A, "stream", STREAM_A, { slug: "plainslug" }))).status).toBe(200);
    expect((await post(signed(B, "stream", STREAM_B, { slug: "plainslug" }))).status).toBe(409);
    // the house slugs are reserved
    expect((await post(signed(A, "stream", STREAM_A, { slug: "botball" }))).status).toBe(400);

    expect((await post(signed(A, "coin", MINT_A, { sym: "ANA", name: "Ana Coin", pitch: "Hi", hue: 120 }))).status).toBe(200);
    expect(store.get(`coin:${MINT_A}`)).toEqual({ sym: "ANA", name: "Ana Coin", pitch: "Hi", hue: "120" });
    expect((await post(signed(A, "coin", COIN_A, { pitch: "By coin account address too" }))).status).toBe(200); // the Coin account resolves to its mint

    expect((await post(signed(A, "creator", PDA_A, { handle: "ana", name: "Ana", avatar: "p3" }))).status).toBe(200);
    expect((await post(signed(B, "creator", PDA_B, { handle: "ana" }))).status).toBe(409);
    expect((await post(signed(B, "creator", PDA_B, { handle: "onair" }))).status).toBe(400); // house names are reserved as handles
    expect((await post(signed(B, "creator", PDA_B, { handle: "hilo" }))).status).toBe(400);
  });

  it("answers a repeated signed message with a no-op, and refuses unknown keys and over-long values", async () => {
    const m = signed(B, "creator", PDA_B, { name: "Ben Two" });
    expect((await post(m)).body).toMatchObject({ stored: true });
    expect((await post(m)).body).toEqual({ ok: true, stored: false });
    expect((await post(signed(A, "stream", STREAM_A, { title: "x".repeat(61) }))).status).toBe(400);
    expect((await post(signed(A, "stream", STREAM_A, { title: "ok", renderer: "livekit" }))).status).toBe(400);
    expect((await post(signed(A, "creator", PDA_A, { avatar: "https://x.example/a.png" }))).status).toBe(400);
    expect(store.get(`stream:${STREAM_A}`)).not.toHaveProperty("renderer");
  });
});
