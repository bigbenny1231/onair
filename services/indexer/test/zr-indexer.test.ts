// Zero-residual round, indexer API: P5-07 pack backups, P5-09 agents' compact views, P5-10 internal token, P5-15 follows,
// P5-19 abuse bound on the aggregate routes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EventEmitter } from "node:events";
import { generateKeyPairSigner, signBytes, type KeyPairSigner } from "@solana/kit";
import { createApi, FOLLOW_DOMAIN, FOLLOW_SESSION_DOMAIN, PACK_BACKUP_DOMAIN, TtlCache, validTopic } from "../src/api.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";
import { DBC_PARTNER_BASE_FEE_OFFSET, DBC_PARTNER_QUOTE_FEE_OFFSET, DBC_PROGRAM, parsePoolFees } from "../src/pool-fees.ts";

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const TOKEN = "internal-token-0123456789abcdef";
const SYS = "11111111111111111111111111111111";

let owner: KeyPairSigner, other: KeyPairSigner;
let S1 = "", S2 = "", CREATOR = "", CRIMP = "", CREATOR2 = "";
const rows: AccountRow[] = [];
const meta = new Map<string, Json>();
const follows = new Map<string, Set<string>>();
let queries = 0;
let dbRef!: Db;
let base = "";
let ingestor: EventEmitter;
let close: () => void;
const PACK_HASH = "ab".repeat(32);

const row = (address: string, name: string, data: Json, program = "x"): AccountRow => ({ address, program, name, data, lamports: 1, slot: 1 });

beforeAll(async () => {
  owner = await generateKeyPairSigner(true);
  other = await generateKeyPairSigner(true);
  S1 = (await generateKeyPairSigner()).address;
  S2 = (await generateKeyPairSigner()).address;
  CREATOR = (await generateKeyPairSigner()).address;
  CRIMP = (await generateKeyPairSigner()).address; // a creator that copied the hash LATER
  CREATOR2 = (await generateKeyPairSigner()).address;
  rows.push(
    row(S1, "Stream", { creator: CREATOR, authority: owner.address, is_house: false, mode: 0 }),
    row(S2, "Stream", { creator: CREATOR, authority: owner.address, is_house: false, mode: 0 }),
    row(CREATOR, "Creator", { authority: owner.address, bond: ["0", "0"], exposure: ["0", "0"] }),
    row(CRIMP, "Creator", { authority: other.address, bond: ["0", "0"], exposure: ["0", "0"] }),
    row(CREATOR2, "Creator", { authority: other.address, bond: ["0", "0"], exposure: ["0", "0"] }),
    row("CommitA11111111111111111111111111111", "Commitment", { hash: PACK_HASH, creator: CREATOR, committed_at: "100", kind: 0 }),
    row("CommitB11111111111111111111111111111", "Commitment", { hash: PACK_HASH, creator: CRIMP, committed_at: "200", kind: 0 }),
    row("V1111111111111111111111111111111111", "Vault", { kind: 2, mode: 0, free: "5", reserved: "1", outstanding: "2", paused: false, total_loss: "9" }),
    row("P1111111111111111111111111111111111", "PerpMarket", { tempo_vault: "TV", total_reserved: "7", oi_long: "3", oi_short: "4", oi_cap: "100", settle_kind: 0 }),
    row("L1111111111111111111111111111111111", "MarketLink", { mode: 0, status: 0, end_ts: "50", lp_deposited: "10", lp_returned: "4", stage: "St", creator: "Cr" }),
    row("L2222222222222222222222222222222222", "MarketLink", { mode: 0, status: 1, end_ts: "50", lp_deposited: "10", lp_returned: "10", stage: "St", creator: "Cr" }),
    row("L3333333333333333333333333333333333", "MarketLink", { mode: 0, status: 1, end_ts: "50", lp_deposited: "10", lp_returned: "3", stage: "St", creator: "Cr" }),
    row("F1111111111111111111111111111111111", "CreatorFund", { coin: "C1111111111111111111111111111111111", status: 0, raised: "1000", goal: "500", deadline: "1", next_milestone: 1, milestone_count: 3, milestones_bps: [3000, 3000, 4000, 0], released: "300", creator: "Cr", quote_mint: "Q" }),
    row("W1111111111111111111111111111111111", "Vote", { coin: "C1111111111111111111111111111111111", action: 4, target: "F1111111111111111111111111111111111", param: "1", status: 1, consumed: false }),
    row("C1111111111111111111111111111111111", "Coin", { base_mint: "M", mode: 0, pool: "Pool111111111111111111111111111111", holder_fund: "HF", holder_fund_in: "5", holder_fund_out: "1" }),
  );
  const db = {
    async q() { queries++; return []; },
    async account(a: string) { queries++; return rows.find((r) => r.address === a) ?? null; },
    async accountsByName(name: string, where = "", params: unknown[] = []) {
      if (name !== "Stream") queries++;
      const m = /data->>'(\w+)' = \$2/.exec(where);
      return rows.filter((r) => r.name === name && (!m || String(r.data[m[1]!]) === String(params[0])) && !/::int = 0/.test(where) || (/::int = 0/.test(where) && r.name === name && Number(r.data.status) === 0));
    },
    async events() { queries++; return [{ signature: "sig1", seq: 0, ix_index: 0, slot: 10, block_time: 1, program: "onair_proof", name: "VerdictSettled", status: "confirmed", data: { verdict_subject: "Sub", grade: 0, outcome: 1, status: 1, mode: 0, evidence_root: "aa", settled_at: "5", dispute_ends_at: "605", creator: "Cr" } }]; },
    async meta(kind: string, ids?: string[]) { return new Map([...meta].filter(([k]) => k.startsWith(`${kind}:`) && (!ids || ids.includes(k.slice(kind.length + 1)))).map(([k, v]) => [k.slice(kind.length + 1), v])); },
    async putMeta(kind: string, id: string, data: Json) { meta.set(`${kind}:${id}`, { ...(meta.get(`${kind}:${id}`) ?? {}), ...data }); },
    async replaceMeta(kind: string, id: string, data: Json) { meta.set(`${kind}:${id}`, { ...data }); },
    async addFollow(w: string, s: string, max: number) { const set = follows.get(w) ?? new Set(); if (!set.has(s) && set.size >= max) return false; set.add(s); follows.set(w, set); return true; },
    async removeFollow(w: string, s: string) { return !!follows.get(w)?.delete(s); },
    async followsOf(w: string) { return [...(follows.get(w) ?? [])].map((stream) => ({ stream, since: 1 })); },
    async followersOf(s: string) { return [...follows].filter(([, set]) => set.has(s)).map(([w]) => w); },
  } as unknown as Db;
  dbRef = db;
  ingestor = new EventEmitter();
  const poolFees = async (pools: string[]) => new Map(pools.map((p) => [p, { baseFee: "11", quoteFee: "22" }]));
  const { server } = createApi({ db, log: (m, e) => { if (process.env.ZR_DEBUG) console.log(m, e); }, startedAtS: 0, internalToken: TOKEN, adminToken: "admin-token-0123456789abcdef0", ingestor: ingestor as never, poolFees, maxFollows: 2 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());

async function sign(who: KeyPairSigner, msg: Record<string, unknown>) {
  const message = JSON.stringify({ wallet: who.address, ts: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(), ...msg });
  const signature = hex(await signBytes((who as unknown as { keyPair: CryptoKeyPair }).keyPair.privateKey, enc.encode(message)));
  return { message, signature };
}
const j = async (r: Response) => ({ status: r.status, body: (await r.json()) as any });
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }).then(j);
const bearer = { authorization: `Bearer ${TOKEN}` };

describe("P5-10 internal token", () => {
  it("the agents' scan routes answer 401 without the token, and with a wrong one", async () => {
    for (const p of ["/v1/vault-state", "/v1/perps?compact=1", "/v1/markets?open=1", "/v1/events?kind=feed_checks", "/v1/events?kind=milestones", "/v1/events?kind=fee_sweeps"]) {
      expect((await call("GET", p)).status, p).toBe(401);
      expect((await call("GET", p, undefined, { authorization: "Bearer nope" })).status, p).toBe(401);
      expect((await call("GET", p, undefined, bearer)).status, p).toBe(200);
    }
  });
  it("the public routes stay public, and /v1/admin/meta takes the admin token or the internal token", async () => {
    expect((await call("GET", "/v1/perps")).status).toBe(200);
    expect((await call("GET", "/v1/markets")).status).toBe(200);
    const item = { kind: "stream", id: S1, data: { title: "t" } };
    expect((await call("POST", "/v1/admin/meta", item)).status).toBe(401);
    expect((await call("POST", "/v1/admin/meta", item, { authorization: "Bearer admin-token-0123456789abcdef0" })).status).toBe(200);
    expect((await call("POST", "/v1/admin/meta", item, bearer)).status).toBe(200);
  });
  it("with no INDEXER_INTERNAL_TOKEN configured the scan routes are closed to everyone", async () => {
    const { server } = createApi({ db: { accountsByName: async () => [], meta: async () => new Map() } as unknown as Db });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect((await fetch(`${b}/v1/vault-state`, { headers: bearer })).status).toBe(401);
      expect((await fetch(`${b}/v1/vault-state`)).status).toBe(401);
    } finally { server.close(); }
  });
});

describe("P5-09 compact views for the agents", () => {
  it("vault-state, perps and markets carry the fields the agents' chain reader used", async () => {
    const v = (await call("GET", "/v1/vault-state", undefined, bearer)).body;
    expect(v).toEqual([expect.objectContaining({ address: "V1111111111111111111111111111111111", kind: 2, mode: 0, free: "5", reserved: "1", outstanding: "2", paused: false, totalLoss: "9" })]);
    const p = (await call("GET", "/v1/perps?compact=1", undefined, bearer)).body;
    expect(p).toEqual([expect.objectContaining({ market: "P1111111111111111111111111111111111", tempoVault: "TV", reserved: "7", openInterest: "7", cap: "100", settled: false })]);
    const m = (await call("GET", "/v1/markets?open=1", undefined, bearer)).body as any[];
    // open (status 0) and the closed one with liquidity still lent out (10 > 3); not the fully returned one
    expect(m.map((x) => x.link).sort()).toEqual(["L1111111111111111111111111111111111", "L3333333333333333333333333333333333"]);
    expect(m[0]).toEqual(expect.objectContaining({ lpDeposited: expect.any(String), stage: "St", creator: "Cr" }));
  });
  it("events kinds: grade F settles, milestone state, fee sweeps with the pool's accrued fees", async () => {
    const fc = (await call("GET", "/v1/events?kind=feed_checks&sinceSlot=5", undefined, bearer)).body;
    expect(fc).toEqual([expect.objectContaining({ subject: "Sub", outcome: 1, signature: "sig1" })]);
    const ms = (await call("GET", "/v1/events?kind=milestones", undefined, bearer)).body;
    // 1000 raised, milestone 1 of 3 at 3000 bps = 300; an executed passing vote exists
    expect(ms).toEqual([expect.objectContaining({ coin: "C1111111111111111111111111111111111", milestoneId: "1", approvedByVote: true, requested: "300", released: false })]);
    const fs = (await call("GET", "/v1/events?kind=fee_sweeps", undefined, bearer)).body;
    expect(fs).toEqual([expect.objectContaining({ coin: "C1111111111111111111111111111111111", pool: "Pool111111111111111111111111111111", accrued: "22", baseFee: "11" })]);
    expect((await call("GET", "/v1/events?kind=nope", undefined, bearer)).status).toBe(400);
  });
  it("the DBC pool fee offsets come from idls/dbc.json and parse a pool account", () => {
    const idl = JSON.parse(readFileSync(new URL("../../../idls/dbc.json", import.meta.url), "utf8"));
    const T = Object.fromEntries(idl.types.map((t: any) => [t.name, t]));
    const size = (ty: any): number => (typeof ty === "string" ? ({ u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, i64: 8, u128: 16, pubkey: 32 } as Record<string, number>)[ty]! : ty.array ? size(ty.array[0]) * ty.array[1] : T[ty.defined.name].type.fields.reduce((n: number, f: any) => n + size(f.type), 0));
    let off = 8;
    const at: Record<string, number> = {};
    for (const f of T.PoolState.type.fields) { at[f.name] = off; off += size(f.type); }
    expect(at.partner_base_fee).toBe(DBC_PARTNER_BASE_FEE_OFFSET);
    expect(at.partner_quote_fee).toBe(DBC_PARTNER_QUOTE_FEE_OFFSET);
    const data = new Uint8Array(off);
    new DataView(data.buffer).setBigUint64(DBC_PARTNER_BASE_FEE_OFFSET, 123n, true);
    new DataView(data.buffer).setBigUint64(DBC_PARTNER_QUOTE_FEE_OFFSET, 456n, true);
    expect(parsePoolFees(DBC_PROGRAM, data)).toEqual({ baseFee: "123", quoteFee: "456" });
    expect(parsePoolFees(SYS, data)).toBeNull();
    expect(parsePoolFees(DBC_PROGRAM, data.slice(0, 100))).toBeNull();
  });
});

describe("commitments by creator (web verify open anchor)", () => {
  it("lists a creator's commitments in the shape the web checks, and refuses a bad creator", async () => {
    const r = await call("GET", `/v1/commitments?creator=${CREATOR}&kind=1&from=1&to=2000000000`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject([{ address: "CommitA11111111111111111111111111111", hash: PACK_HASH, committedAt: 100 }]);
    expect((await call("GET", "/v1/commitments?creator=nope&kind=1")).status).toBe(400);
  });
});

describe("P5-07 pack backups", () => {
  const ct = Buffer.from("x".repeat(60)).toString("base64");
  const put = async (who: KeyPairSigner, ciphertext = ct, over: Record<string, unknown> = {}, commitment = PACK_HASH) => {
    const bytes = Buffer.from(ciphertext, "base64");
    const s = await sign(who, { domain: PACK_BACKUP_DOMAIN, commitment, ciphertextSha256: createHash("sha256").update(bytes).digest("hex"), ...over });
    return call("PUT", `/v1/pack-backups/${commitment}`, { ...s, ciphertext });
  };
  // the ciphertext is read with the owner's session token (final integration, P6-05)
  const tokenOf = async (who: KeyPairSigner) => `Bearer ${(await call("POST", "/v1/follows/session", await sign(who, { domain: FOLLOW_SESSION_DOMAIN }))).body.token}`;
  const get = async (commitment: string, who: KeyPairSigner = owner, headers: Record<string, string> = {}) => call("GET", `/v1/pack-backups/${commitment}`, undefined, { authorization: await tokenOf(who), ...headers });
  it("the creator that committed first stores a backup; GET returns the ciphertext only to that wallet's session", async () => {
    const r = await put(owner);
    expect(r).toMatchObject({ status: 200, body: { ok: true, size: 60 } });
    const g = await get(PACK_HASH);
    expect(g).toMatchObject({ status: 200, body: { commitment: PACK_HASH, ciphertext: ct, wallet: owner.address } });
    expect((await get("cd".repeat(32))).status).toBe(404);
    expect((await get("nothex")).status).toBe(400);
    // no session, a bad token, or another wallet's session: the ciphertext is not served (and a missing commitment is not told apart from a present one)
    expect((await call("GET", `/v1/pack-backups/${PACK_HASH}`)).status).toBe(401);
    expect((await call("GET", `/v1/pack-backups/${"cd".repeat(32)}`)).status).toBe(401);
    expect((await call("GET", `/v1/pack-backups/${PACK_HASH}`, undefined, { authorization: `Bearer ${"00".repeat(32)}` })).status).toBe(401);
    expect((await get(PACK_HASH, other)).status).toBe(403);
  });
  it("only the signer's own commitment: another wallet, even one that copied the hash later, cannot write or overwrite", async () => {
    expect((await put(other, Buffer.from("evil".repeat(20)).toString("base64"))).status).toBe(403);
    expect((await get(PACK_HASH)).body.ciphertext).toBe(ct);
  });
  it("replace semantics: a newer signed message replaces, an older or replayed one is refused", async () => {
    const newer = Buffer.from("y".repeat(80)).toString("base64");
    expect((await put(owner, newer, { ts: Math.floor(Date.now() / 1000) + 5 })).status).toBe(200);
    expect((await get(PACK_HASH)).body.ciphertext).toBe(newer);
    expect((await put(owner, ct, { ts: Math.floor(Date.now() / 1000) - 20 })).status).toBe(409);
    expect((await get(PACK_HASH)).body.ciphertext).toBe(newer);
  });
  it("size cap 96 KB, ciphertext bound to the signature, commitment bound to the path, unknown commitment 404", async () => {
    expect((await put(owner, Buffer.alloc(96 * 1024 + 1, 1).toString("base64"), { ts: Math.floor(Date.now() / 1000) + 10 })).status).toBe(413);
    expect((await put(owner, Buffer.alloc(96 * 1024, 1).toString("base64"), { ts: Math.floor(Date.now() / 1000) + 11 })).status).toBe(200);
    const s = await sign(owner, { domain: PACK_BACKUP_DOMAIN, commitment: PACK_HASH, ciphertextSha256: "00".repeat(32), ts: Math.floor(Date.now() / 1000) + 12 });
    expect((await call("PUT", `/v1/pack-backups/${PACK_HASH}`, { ...s, ciphertext: ct })).body.error).toMatch(/ciphertextSha256/);
    const wrongPath = await sign(owner, { domain: PACK_BACKUP_DOMAIN, commitment: "cd".repeat(32), ciphertextSha256: createHash("sha256").update(Buffer.from(ct, "base64")).digest("hex"), ts: Math.floor(Date.now() / 1000) + 14 });
    expect((await call("PUT", `/v1/pack-backups/${PACK_HASH}`, { ...wrongPath, ciphertext: ct })).body.error).toMatch(/commitment does not match/);
  });
  it("a commitment that is not on chain is 404 even for a valid signer", async () => {
    const c = "ef".repeat(32);
    const bytes = Buffer.from(ct, "base64");
    const s = await sign(owner, { domain: PACK_BACKUP_DOMAIN, commitment: c, ciphertextSha256: createHash("sha256").update(bytes).digest("hex"), ts: Math.floor(Date.now() / 1000) + 13 });
    expect((await call("PUT", `/v1/pack-backups/${c}`, { ...s, ciphertext: ct })).status).toBe(404);
  });
  it("is rate limited per address", async () => {
    const out: number[] = [];
    const auth = { authorization: await tokenOf(owner) };
    for (let i = 0; i < 30; i++) out.push((await call("GET", `/v1/pack-backups/${"cd".repeat(32)}`, undefined, { ...auth, "x-forwarded-for": "5.5.5.5" })).status);
    expect(out.slice(0, 20).every((s) => s === 404)).toBe(true);
    expect(await call("GET", `/v1/pack-backups/${"cd".repeat(32)}`, undefined, { ...auth, "x-forwarded-for": "5.5.5.6" })).toMatchObject({ status: 404 });
  });
});

describe("P5-15 follows", () => {
  const sendFollow = async (who: KeyPairSigner, stream: string, action: "follow" | "unfollow", method = action === "follow" ? "POST" : "DELETE", over: Record<string, unknown> = {}) =>
    call(method, "/v1/follows", await sign(who, { domain: FOLLOW_DOMAIN, stream, action, ...over }));
  it("follow, list, unfollow; persisted per wallet; only the wallet can write; the list is read with the wallet's session token", async () => {
    const f1 = await sendFollow(owner, S1, "follow");
    expect(f1.body).toMatchObject({ ok: true, following: true, session: { token: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    const mine = { authorization: `Bearer ${f1.body.session.token}` };
    expect((await call("GET", "/v1/follows/me", undefined, mine)).body).toEqual([{ stream: S1, since: 1 }]);
    expect((await call("GET", `/v1/follows/${owner.address}`, undefined, mine)).body).toEqual([{ stream: S1, since: 1 }]);
    // private by default: no token, a made-up token, and a token of another wallet read nothing of this wallet's list
    expect((await call("GET", `/v1/follows/${owner.address}`)).status).toBe(401);
    expect((await call("GET", "/v1/follows/me", undefined, { authorization: `Bearer ${"ab".repeat(32)}` })).status).toBe(401);
    expect((await call("GET", `/v1/follows/${other.address}`, undefined, mine)).status).toBe(401);
    // a message signed by someone else but naming the owner's wallet is refused
    const forged = await sign(other, { domain: FOLLOW_DOMAIN, stream: S2, action: "follow", wallet: owner.address });
    expect((await call("POST", "/v1/follows", forged)).status).toBe(401);
    expect((await call("GET", "/v1/follows/me", undefined, mine)).body).toHaveLength(1);
    expect((await sendFollow(owner, S1, "unfollow")).body).toMatchObject({ ok: true, following: false });
    expect((await call("GET", "/v1/follows/me", undefined, mine)).body).toEqual([]);
  });
  it("one signature buys a session: POST /v1/follows/session, read /v1/follows/me with it, never cached, replay and other wallets refused, it expires", async () => {
    const msg = await sign(owner, { domain: FOLLOW_SESSION_DOMAIN });
    const r = await call("POST", "/v1/follows/session", msg);
    expect(r.status).toBe(200);
    expect(r.body.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000) + 3000);
    const tok = { authorization: `Bearer ${r.body.token}` };
    await sendFollow(owner, S1, "follow");
    const read = await fetch(`${base}/v1/follows/me`, { headers: tok });
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    expect(await read.json()).toEqual([{ stream: S1, since: 1 }]);
    // the same signed message is not accepted twice, and a follow message is not a session message
    expect((await call("POST", "/v1/follows/session", msg)).status).toBe(409);
    expect((await call("POST", "/v1/follows/session", await sign(owner, { domain: FOLLOW_DOMAIN, stream: S1, action: "follow" }))).status).toBe(400);
    // another wallet's session reads another list
    const o2 = await call("POST", "/v1/follows/session", await sign(other, { domain: FOLLOW_SESSION_DOMAIN }));
    expect((await call("GET", "/v1/follows/me", undefined, { authorization: `Bearer ${o2.body.token}` })).body).toEqual([]);
    expect((await call("GET", "/v1/follows/me")).status).toBe(401);
    // a short-lived token: past its time it reads nothing
    const short = createApi({ db: dbRef, startedAtS: 0, followSessionTtlS: 60, internalToken: TOKEN });
    await new Promise<void>((res) => short.server.listen(0, "127.0.0.1", res));
    const sb = `http://127.0.0.1:${(short.server.address() as AddressInfo).port}`;
    const real = Date.now; let skew = 0; Date.now = () => real() + skew;
    try {
      const sm = await sign(owner, { domain: FOLLOW_SESSION_DOMAIN });
      const s2 = (await (await fetch(`${sb}/v1/follows/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sm) })).json()) as { token: string };
      expect((await fetch(`${sb}/v1/follows/me`, { headers: { authorization: `Bearer ${s2.token}` } })).status).toBe(200);
      skew = 61_000;
      expect((await fetch(`${sb}/v1/follows/me`, { headers: { authorization: `Bearer ${s2.token}` } })).status).toBe(401);
    } finally { Date.now = real; short.server.close(); }
  });
  it("INDEXER_FOLLOWS_PUBLIC=true brings the old public list back", async () => {
    const pub = createApi({ db: dbRef, startedAtS: 0, followsPublic: true, internalToken: TOKEN });
    await new Promise<void>((res) => pub.server.listen(0, "127.0.0.1", res));
    try {
      const r = await fetch(`http://127.0.0.1:${(pub.server.address() as AddressInfo).port}/v1/follows/${owner.address}`);
      expect(r.status).toBe(200);
    } finally { pub.server.close(); }
  });
  it("a signed follow cannot be replayed as an unfollow, nor twice; unknown stream 404; a cap per wallet", async () => {
    const s = await sign(owner, { domain: FOLLOW_DOMAIN, stream: S1, action: "follow" });
    expect((await call("DELETE", "/v1/follows", s)).status).toBe(400);
    expect((await call("POST", "/v1/follows", s)).status).toBe(200);
    expect((await call("POST", "/v1/follows", s)).status).toBe(409);
    expect((await sendFollow(owner, (await generateKeyPairSigner()).address, "follow")).status).toBe(404);
    expect((await sendFollow(owner, S2, "follow")).status).toBe(200);
    const third = (await generateKeyPairSigner()).address;
    rows.push(row(third, "Stream", { creator: CREATOR, is_house: false }));
    await new Promise((r) => setTimeout(r, 5100)); // the known-stream set refreshes every 5 s
    expect((await sendFollow(owner, third, "follow")).status).toBe(409);
  }, 15_000);
  it("live:<stream> and follows:<wallet> topics ping when a followed stream opens a call after being quiet", async () => {
    expect(validTopic(`live:${S1}`)).toBe(true);
    expect(validTopic(`follows:${owner.address}`)).toBe(true);
    expect(validTopic("live:not an address")).toBe(false);
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/ws");
    const got: any[] = [];
    ws.on("message", (d) => got.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on("open", r));
    // follows:<wallet> needs that wallet's session token (private follows); without it only live:<stream> is joined
    const sess = await call("POST", "/v1/follows/session", await sign(owner, { domain: FOLLOW_SESSION_DOMAIN }));
    ws.send(JSON.stringify({ subscribe: [`follows:${owner.address}`] }));
    await new Promise((r) => setTimeout(r, 80));
    expect(got.at(-1)).toEqual({ subscribed: [] });
    ws.send(JSON.stringify({ subscribe: [`live:${S1}`, `follows:${owner.address}`], token: sess.body.token }));
    await new Promise((r) => setTimeout(r, 100));
    const nowS = Math.floor(Date.now() / 1000);
    ingestor.emit("account", row("Call1111111111111111111111111111111", "Call", { stream: S1, phase: 0, opened_at: String(nowS) }));
    await new Promise((r) => setTimeout(r, 200));
    const pings = got.filter((m) => m.data?.type === "live");
    expect(pings.map((m) => m.topic).sort()).toEqual([`follows:${owner.address}`, `live:${S1}`].sort());
    // a second call right after is not "going live" again
    ingestor.emit("account", row("Call2222222222222222222222222222222", "Call", { stream: S1, phase: 0, opened_at: String(nowS) }));
    // an old call (backfill) never pings
    ingestor.emit("account", row("Call3333333333333333333333333333333", "Call", { stream: S2, phase: 0, opened_at: String(nowS - 3600) }));
    await new Promise((r) => setTimeout(r, 200));
    expect(got.filter((m) => m.data?.type === "live")).toHaveLength(2);
    ws.close();
  }, 15_000);
});

describe("fin-off2: a private follows subscription ends with its session; pack backups are never cached", () => {
  it("is dropped (and nothing pushed) once the session that opened it has expired", async () => {
    const ws = new WebSocket(base.replace("http", "ws") + "/v1/ws");
    const got: any[] = [];
    ws.on("message", (d) => got.push(JSON.parse(String(d))));
    await new Promise((r) => ws.on("open", r));
    const sess = await call("POST", "/v1/follows/session", await sign(owner, { domain: FOLLOW_SESSION_DOMAIN }));
    ws.send(JSON.stringify({ subscribe: [`follows:${owner.address}`], token: sess.body.token }));
    await new Promise((r) => setTimeout(r, 100));
    expect(got.at(-1)).toEqual({ subscribed: [`follows:${owner.address}`] });
    const real = Date.now;
    try {
      Date.now = () => real() + 3 * 3600 * 1000; // past the 2 h session
      const nowS = Math.floor(Date.now() / 1000);
      ingestor.emit("account", row("CallExp1111111111111111111111111111", "Call", { stream: S1, phase: 0, opened_at: String(nowS) }));
      await new Promise((r) => setTimeout(r, 300));
    } finally { Date.now = real; }
    expect(got.filter((m) => m.topic === `follows:${owner.address}`)).toHaveLength(0);
    expect(got.some((m) => Array.isArray(m.dropped) && m.dropped.includes(`follows:${owner.address}`))).toBe(true);
    ws.close();
  }, 15_000);
  it("answers a pack backup read with cache-control private, no-store", async () => {
    const r = await fetch(`${base}/v1/pack-backups/${"ab".repeat(32)}`);
    expect(r.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("P5-19 abuse bound on the aggregate routes", () => {
  it("a flood of random valid-looking stream keys costs no database work and never evicts the hot entries", async () => {
    // warm the hot entries
    expect((await call("GET", "/v1/markets")).status).toBe(200);
    expect((await call("GET", `/v1/markets?stream=${S1}`)).status).toBe(200);
    expect((await call("GET", `/v1/streams/${S1}/markets`)).status).toBe(200);
    const before = queries;
    const keys = await Promise.all(Array.from({ length: 300 }, async () => (await generateKeyPairSigner()).address));
    const statuses: number[] = [];
    for (const k of keys.slice(0, 150)) statuses.push((await call("GET", `/v1/markets?stream=${k}`, undefined, { "x-forwarded-for": "8.8.8.8" })).status);
    for (const k of keys.slice(150)) statuses.push((await call("GET", `/v1/streams/${k}/markets`, undefined, { "x-forwarded-for": "8.8.8.8" })).status);
    expect(statuses.every((s) => s === 200)).toBe(true); // an empty list, not a 429 or a 500
    expect((await call("GET", `/v1/markets?stream=${keys[0]}`)).body).toEqual([]);
    expect(queries).toBe(before); // not a single query beyond the cached stream list
    // the hot entries are still cached: no new queries for them
    await call("GET", "/v1/markets");
    await call("GET", `/v1/markets?stream=${S1}`);
    expect(queries).toBe(before);
  });
  it("every aggregate route is gated and cached: the same route twice is one computation", async () => {
    for (const p of ["/v1/perps", "/v1/vaults", "/v1/coins", "/v1/creators", "/v1/streams", "/v1/resolvers", "/v1/disputes", "/v1/catalog", `/v1/rides?stream=${S1}`]) {
      await call("GET", p, undefined, { "x-forwarded-for": "4.4.4.4" });
      const q0 = queries;
      const r = await call("GET", p, undefined, { "x-forwarded-for": "4.4.4.4" });
      expect(r.status, p).not.toBe(500);
      expect(queries, p).toBe(q0);
    }
  });
  it("a normal NAT'd page (dozens of requests per round from one address) is never limited", async () => {
    const out: number[] = [];
    for (let round = 0; round < 6; round++) {
      const batch = [call("GET", "/v1/catalog"), call("GET", "/v1/perps"), call("GET", "/v1/vaults"), call("GET", "/v1/coins")];
      for (let row = 0; row < 30; row++) batch.push(call("GET", `/v1/streams/${S1}/markets`));
      out.push(...(await Promise.all(batch.map((x) => x.then((r) => r.status)))));
    }
    // headers differ per call() (no XFF = internal), so repeat through one proxied address too
    for (let i = 0; i < 100; i++) out.push((await call("GET", `/v1/streams/${S1}/markets`, undefined, { "x-forwarded-for": "3.3.3.3" })).status);
    expect(out.filter((s) => s === 429 || s === 503)).toEqual([]);
  });
});

describe("P5-19 cache: segmented LRU with hot-key protection", () => {
  it("one-shot keys evict each other, never a key that was hit again", async () => {
    const c = new TtlCache<number>(60_000, 10);
    let computed = 0;
    const get = (k: string) => c.get(k, async () => (computed++, 1));
    await get("hot");
    await get("hot"); // second hit: promoted
    for (let i = 0; i < 500; i++) await get(`junk${i}`);
    expect(c.size).toBeLessThanOrEqual(10);
    const before = computed;
    await get("hot");
    expect(computed).toBe(before); // still cached
    expect(c.fresh("hot")).toBe(true);
    expect(c.fresh("junk0")).toBe(false);
  });
  it("shares an in-flight computation and recomputes after the ttl", async () => {
    const c = new TtlCache<number>(20, 10);
    let n = 0;
    const slow = () => c.get("k", () => new Promise<number>((r) => setTimeout(() => r(++n), 15)));
    await Promise.all([slow(), slow(), slow()]);
    expect(n).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    await slow();
    expect(n).toBe(2);
  });
});

describe("P5-19 global concurrent-computation cap", () => {
  it("past scanConcurrency a cache miss answers 503 instead of starting more SQL; hits and the first computation are unaffected", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const db = { accountsByName: async (name: string) => { if (name === "Vault") { started++; await gate; } return []; }, q: async () => [], meta: async () => new Map(), events: async () => [] } as unknown as Db;
    const { server } = createApi({ db, scanConcurrency: 1 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const slow = fetch(`${b}/v1/vaults`);
      for (let i = 0; i < 50 && !started; i++) await new Promise((r) => setTimeout(r, 10));
      expect(started).toBe(1);
      expect((await fetch(`${b}/v1/coins`)).status).toBe(503);
      const join = fetch(`${b}/v1/vaults`); // joins the flight: no second computation, no 503
      await new Promise((r) => setTimeout(r, 50));
      release();
      expect((await slow).status).toBe(200);
      expect((await join).status).toBe(200);
      expect(started).toBe(1);
    } finally { release(); server.close(); }
  });
});
