// Final off-chain round, indexer side: the creator's signed scoreboard (Grade F cross-check feed) and the keeper's DAMM vault binding.
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { createApi } from "../src/api.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";
import { parseFeedEvent, verifyFeedSig } from "../src/feed-score.ts";
import { FEED_VALUE_KIND, Views, verifiedFeed } from "../src/views.ts";

// Messages built by apps/bridge/src/protocol.ts eventMessage (sessionId 07*16, prevDigest 09*32, atMs 1700000000000+seq).
const GOLD = {
  rl: "4f4e4149522f4252494447452f4556454e542f76310707070707070707070707070707070705000000000000000568e5cf8b010000011809090909090909090909090909090909090909090909090909090909090909095b007b226162616e646f6e6564223a66616c73652c226d6174636847756964223a2267222c2273636f7265223a5b332c315d2c2273696465223a2273747265616d6572222c227465616d223a302c2277696e6e65725465616d223a307d",
  cs2: "4f4e4149522f4252494447452f4556454e542f76310707070707070707070707070707070706000000000000000668e5cf8b010000021f090909090909090909090909090909090909090909090909090909090909090933007b226374223a342c22726f756e64223a372c2273696465223a226374222c2274223a332c2277696e5465616d223a224354227d",
  goal: "4f4e4149522f4252494447452f4556454e542f76310707070707070707070707070707070704000000000000000468e5cf8b010000011409090909090909090909090909090909090909090909090909090909090909090a007b227465616d223a307d",
  chess: "4f4e4149522f4252494447452f4556454e542f76310707070707070707070707070707070703000000000000000368e5cf8b010000000e09090909090909090909090909090909090909090909090909090909090909090e007b2267616d654964223a2267227d",
};

const kp = generateKeyPairSync("ed25519");
const feedKey = base58Encode(Uint8Array.from((kp.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12)));
const sigOf = (msgHex: string) => edSign(null, Buffer.from(msgHex, "hex"), kp.privateKey).toString("hex");
const TOKEN = "internal-token-0123456789abcdef";

describe("parseFeedEvent / verifyFeedSig", () => {
  it("reads the scoreboard out of the signed Bridge message (Rocket League match_end, CS2 round_end)", () => {
    expect(parseFeedEvent(GOLD.rl)).toEqual({ home: 3, away: 1, label: "blue-orange", game: "rocket-league", kind: "match_end", seq: 5, atMs: 1700000000005, abandoned: false });
    expect(parseFeedEvent(GOLD.cs2)).toMatchObject({ home: 4, away: 3, label: "ct-t", game: "cs2", kind: "round_end", seq: 6 });
  });
  it("events with no scoreboard, a broken length or non-hex are not feed values", () => {
    expect(parseFeedEvent(GOLD.goal)).toBeNull();
    expect(parseFeedEvent(GOLD.chess)).toBeNull();
    expect(parseFeedEvent(GOLD.rl.slice(0, -2))).toBeNull();
    expect(parseFeedEvent(GOLD.rl + "00")).toBeNull();
    expect(parseFeedEvent("zz")).toBeNull();
    expect(parseFeedEvent("")).toBeNull();
  });
  it("verifies an Ed25519 signature under the base58 key and refuses another key or message", () => {
    const sig = sigOf(GOLD.rl);
    expect(verifyFeedSig(feedKey, GOLD.rl, sig)).toBe(true);
    expect(verifyFeedSig(feedKey, GOLD.cs2, sig)).toBe(false);
    const other = generateKeyPairSync("ed25519");
    const otherKey = base58Encode(Uint8Array.from((other.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12)));
    expect(verifyFeedSig(otherKey, GOLD.rl, sig)).toBe(false);
    expect(verifyFeedSig(feedKey, GOLD.rl, "00".repeat(64))).toBe(false);
    expect(verifyFeedSig("not-a-key", GOLD.rl, sig)).toBe(false);
  });
  it("verifiedFeed keeps a value only when the signature verifies and the event is not after the settle", () => {
    const v = { message: GOLD.rl, signature: sigOf(GOLD.rl) };
    expect(verifiedFeed(v, feedKey, 0)).toMatchObject({ home: 3, away: 1, label: "blue-orange", feedKey });
    expect(verifiedFeed(v, feedKey, 1700000100)).toMatchObject({ home: 3 });
    expect(verifiedFeed(v, feedKey, 1600000000)).toBeNull(); // the event is years after this settle
    expect(verifiedFeed({ ...v, signature: "00".repeat(64) }, feedKey, 0)).toBeNull();
    expect(verifiedFeed(v, undefined, 0)).toBeNull();
    expect(verifiedFeed(undefined, feedKey, 0)).toBeNull();
  });
  it("verifiedFeed drops an event from before the call opened (the previous match's final), with 5 s of clock slack (fin-off2)", () => {
    const v = { message: GOLD.rl, signature: sigOf(GOLD.rl) }; // atMs 1700000000005
    expect(verifiedFeed(v, feedKey, 1700000100, 1700000000)).toMatchObject({ home: 3 }); // opened just before the event: kept
    expect(verifiedFeed(v, feedKey, 1700000100, 1700000004)).toMatchObject({ home: 3 }); // inside the slack
    expect(verifiedFeed(v, feedKey, 1700000100, 1700000030)).toBeNull(); // the call opened 30 s AFTER the event: it is the previous match's
    expect(verifiedFeed(v, feedKey, 0, 0)).toMatchObject({ home: 3 }); // unknown opening: no lower bound
  });
});

function fakeDb(opts: { calls: string[]; openedAt?: number; settled: { subject: string; grade: number }[] }) {
  const meta = new Map<string, Json>();
  const feedSigs = new Map<string, { feed_key: string }>();
  const db = {
    async account(a: string): Promise<AccountRow | null> { return opts.calls.includes(a) ? { address: a, program: "x", name: "Call", data: opts.openedAt ? { opened_at: String(opts.openedAt) } : {}, lamports: 1, slot: 1 } : null; },
    async accountsByName() { return []; },
    async events() {
      return opts.settled.map((s, i) => ({ signature: `sig${i}`, seq: 0, ix_index: 0, slot: 10 + i, block_time: 1, program: "onair_proof", name: "VerdictSettled", status: "confirmed", data: { verdict_subject: s.subject, grade: s.grade, outcome: 1, status: 1, mode: 0, evidence_root: "aa", settled_at: "1700000001", dispute_ends_at: "1700000601", creator: "Cr" } }));
    },
    async meta(kind: string, ids?: string[]) { return new Map([...meta].filter(([k]) => k.startsWith(`${kind}:`) && (!ids || ids.includes(k.slice(kind.length + 1)))).map(([k, v]) => [k.slice(kind.length + 1), v])); },
    async putMeta(kind: string, id: string, data: Json) { meta.set(`${kind}:${id}`, { ...(meta.get(`${kind}:${id}`) ?? {}), ...data }); },
    async feedSig(subject: string) { const f = feedSigs.get(subject); return f ? { subject, signature: "s", feed_key: f.feed_key, feed_sig: "x", message: "" } : null; },
  } as unknown as Db;
  return { db, meta, feedSigs };
}

describe("feed_checks carries the creator's verified scoreboard", () => {
  it("returns feed for a call with a recorded, verifying value and null for the others", async () => {
    const a = (await generateKeyPairSigner()).address, b = (await generateKeyPairSigner()).address, c = (await generateKeyPairSigner()).address, d = (await generateKeyPairSigner()).address;
    const { db, meta, feedSigs } = fakeDb({ calls: [], settled: [a, b, c, d].map((subject) => ({ subject, grade: 0 })) });
    meta.set(`${FEED_VALUE_KIND}:${a}`, { message: GOLD.rl, signature: sigOf(GOLD.rl) });
    meta.set(`${FEED_VALUE_KIND}:${b}`, { message: GOLD.cs2, signature: "00".repeat(64) }); // forged
    // c has no recorded value; d has one but the settle was signed by another key
    meta.set(`${FEED_VALUE_KIND}:${d}`, { message: GOLD.cs2, signature: sigOf(GOLD.cs2) });
    for (const s of [a, b, c]) feedSigs.set(s, { feed_key: feedKey });
    feedSigs.set(d, { feed_key: base58Encode(new Uint8Array(32).fill(1)) });
    const rows = await new Views(db).feedChecks(0, 10);
    const by = Object.fromEntries(rows.map((r) => [r.subject as string, r.feed]));
    expect(by[a]).toMatchObject({ home: 3, away: 1, label: "blue-orange", game: "rocket-league", kind: "match_end", feedKey });
    expect(by[b]).toBeNull();
    expect(by[c]).toBeNull();
    expect(by[d]).toBeNull();
  });
});

describe("feed_checks and call proof use only an event from after the call opened (fin-off2)", () => {
  it("a scoreboard recorded before the call's opening is not served for it", async () => {
    const a = (await generateKeyPairSigner()).address, b = (await generateKeyPairSigner()).address;
    for (const [openedAt, expected] of [[1700000000, true], [1700000050, false]] as const) {
      const { db, meta, feedSigs } = fakeDb({ calls: [a, b], openedAt, settled: [a].map((subject) => ({ subject, grade: 0 })) });
      meta.set(`${FEED_VALUE_KIND}:${a}`, { message: GOLD.rl, signature: sigOf(GOLD.rl) });
      feedSigs.set(a, { feed_key: feedKey });
      const rows = await new Views(db).feedChecks(0, 10);
      expect(!!rows[0]!.feed).toBe(expected);
    }
  });
});

describe("POST /v1/feed-values", () => {
  async function serve() {
    const call = (await generateKeyPairSigner()).address;
    const f = fakeDb({ calls: [call], settled: [] });
    const { server } = createApi({ db: f.db, internalToken: TOKEN, adminToken: "admin-token-0123456789abcdef0", startedAtS: 0 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (body: unknown, token: string | null = TOKEN) => {
      const r = await fetch(`${base}/v1/feed-values`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    return { call, f, post, close: () => server.close() };
  }
  it("needs the internal token (the admin token is not enough), a known call and a score-bearing message", async () => {
    const s = await serve();
    try {
      const ok = { subject: s.call, message: GOLD.rl, signature: sigOf(GOLD.rl) };
      expect((await s.post(ok, null)).status).toBe(401);
      expect((await s.post(ok, "admin-token-0123456789abcdef0")).status).toBe(401);
      expect((await s.post({ ...ok, message: GOLD.goal })).status).toBe(400);
      expect((await s.post({ ...ok, signature: "zz" })).status).toBe(400);
      expect((await s.post({ ...ok, subject: (await generateKeyPairSigner()).address })).status).toBe(404);
      expect((await s.post(ok)).body).toEqual({ ok: true, stored: true, same: true });
      expect(s.f.meta.get(`${FEED_VALUE_KIND}:${s.call}`)).toMatchObject({ message: GOLD.rl });
    } finally { s.close(); }
  });
  it("first write wins: the value at verdict time is not replaced by a later event", async () => {
    const s = await serve();
    try {
      await s.post({ subject: s.call, message: GOLD.rl, signature: sigOf(GOLD.rl) });
      const again = await s.post({ subject: s.call, message: GOLD.cs2, signature: sigOf(GOLD.cs2) });
      expect(again.body).toEqual({ ok: true, stored: false, same: false });
      expect(s.f.meta.get(`${FEED_VALUE_KIND}:${s.call}`)?.message).toBe(GOLD.rl);
      expect((await s.post({ subject: s.call, message: GOLD.rl, signature: sigOf(GOLD.rl) })).body.same).toBe(true);
    } finally { s.close(); }
  });
});
