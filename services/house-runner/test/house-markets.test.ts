// House market resolver: the Botball rule, the signed settle_feed message, once / after end / within the bound / house only, restarts.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { bytesToHex, sha256, signerFromSeed, utf8ToBytes, verifySig } from "@onair/house-sim";
import { DiskStore, ManualClock } from "../src/infra.ts";
import { FeedServer } from "../src/feed-server.ts";
import { loadConfig } from "../src/config.ts";
import { DEFAULT_MARKET_VERDICT_SECS, MARKET_LINK_CREATOR_OFFSET, SolanaHouseChain } from "../src/solana-chain.ts";
import { ED25519_PROGRAM, settleMessage } from "../src/chain/onair-client.ts";
import { base58Decode, base58Encode } from "../src/chain/idl-codec.ts";
import { IDLS } from "../src/chain/idls.ts";
import { UciClient } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { afterAll } from "vitest";
import {
  BLUE_LEADS_AT_END,
  LAST_QUESTION_YES_AT_END,
  WHITE_BETTER_AT_END,
  lastQuestion,
  whiteBetter,
  type EngineObservation,
  type HiloObservation,
  blueLeads,
  HouseMarketResolver,
  MARKET_RULES,
  marketEvidence,
  parseMarketRules,
  type BotballObservation,
  type HouseMarket,
  type MarketChain,
  type MarketOutcome,
} from "../src/market-resolver.ts";
import { makeEnv, T0 } from "./helpers.ts";

const LINK = "6gWD9odJZY7nz3omVfE33R6uAbmigr8KERBDsZotZCu8";
const STREAM = "Fakjbqf1Y79WUwn7XiLxz16DwYfHyxJf8kzwKnmz2h6i";
const OTHER_STREAM = "C6pfEGmN7pbjtAMVzcoobLueruCgG4vgjeVxAmBWCZEt";
const END = 1_796_836_978;

const ck = (tick: number): BotballObservation["checkpoint"] => ({ windowId: 7, tick, stateHash: "ab".repeat(32), prevDigest: "cd".repeat(32), sig: "ef".repeat(64) });

/* ---------------- the rule ---------------- */

describe("rule botball.blue-leads-at-end.v1", () => {
  it("YES when Blue leads, NO when Red leads, VOID on a tie", () => {
    expect(blueLeads({ red: 1, blue: 2 })).toBe("YES");
    expect(blueLeads({ red: 3, blue: 0 })).toBe("NO");
    expect(blueLeads({ red: 2, blue: 2 })).toBe("VOID");
    expect(blueLeads({ red: 0, blue: 0 })).toBe("VOID");
    const rule = MARKET_RULES[BLUE_LEADS_AT_END]!;
    expect(rule.channel).toBe("botball");
    expect(rule.decide({ matchNo: 1, windowsInMatch: 0, score: { red: 0, blue: 1 }, simTick: 1, checkpoint: ck(1) })).toBe("YES");
  });

  it("refuses a score that is not two whole numbers", () => {
    expect(() => blueLeads({ red: -1, blue: 0 })).toThrow();
    expect(() => blueLeads({ red: 1.5, blue: 0 })).toThrow();
    expect(() => blueLeads({ red: Number.NaN, blue: 0 })).toThrow();
  });

  it("is named per market in HOUSE_MARKET_RULES", () => {
    expect(parseMarketRules(undefined)).toEqual({});
    expect(parseMarketRules(` ${LINK}:${BLUE_LEADS_AT_END} `)).toEqual({ [LINK]: BLUE_LEADS_AT_END });
    expect(() => parseMarketRules(`${LINK}:botball.red-wins.v9`)).toThrow(/unknown rule/);
    expect(() => parseMarketRules(`nope:${BLUE_LEADS_AT_END}`)).toThrow(/market link/);
    expect(() => parseMarketRules(LINK)).toThrow();
    expect(loadConfig({ HOUSE_MARKET_RULES: `${LINK}:${BLUE_LEADS_AT_END}` }).marketRules).toEqual({ [LINK]: BLUE_LEADS_AT_END });
    expect(() => loadConfig({ HOUSE_MARKET_RULES: `${LINK}:x` })).toThrow();
  });

  it("the evidence root is the sha256 of the published evidence string", () => {
    const obs: BotballObservation = { matchNo: 4, windowsInMatch: 3, score: { red: 1, blue: 2 }, simTick: 900, checkpoint: ck(900) };
    const { evidence, root } = marketEvidence({ link: LINK, endTs: END, rule: BLUE_LEADS_AT_END, outcome: "YES", obs });
    expect(bytesToHex(root)).toBe(createHash("sha256").update(evidence).digest("hex"));
    expect(JSON.parse(evidence)).toEqual({
      v: 1, kind: "onair.house-market-verdict", link: LINK, endTs: END, rule: BLUE_LEADS_AT_END, channel: "botball", matchNo: 4, score: { red: 1, blue: 2 }, tick: 900,
      checkpoint: { windowId: 7, tick: 900, stateHash: "ab".repeat(32) }, outcome: "YES",
    });
    // same input, same bytes (a retry or a restart signs the same root)
    expect(marketEvidence({ link: LINK, endTs: END, rule: BLUE_LEADS_AT_END, outcome: "YES", obs }).evidence).toBe(evidence);
  });
});

/* ---------------- the signed message ---------------- */

describe("settle_feed for a market link", () => {
  it("MarketLink.creator sits at byte 88 (the getProgramAccounts filter)", () => {
    const fields = (IDLS.onair_markets as any).types.find((t: any) => t.name === "MarketLink").type.fields as { name: string; type: unknown }[];
    const size: Record<string, number> = { pubkey: 32, u64: 8, i64: 8, u32: 4, u8: 1, bool: 1, u16: 2 };
    let off = 8;
    for (const f of fields) {
      if (f.name === "creator") break;
      off += size[f.type as string]!;
    }
    expect(off).toBe(MARKET_LINK_CREATOR_OFFSET);
  });

  async function mkChain() {
    const keeper = await generateKeyPairSigner();
    const authority = (await generateKeyPairSigner()).address;
    const feed = signerFromSeed(sha256(utf8ToBytes("market verdict feed (test only)")));
    const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: STREAM }, log: () => undefined, pollMs: 1 });
    const c: any = chain.client;
    const tag = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
    const st = { sends: [] as { ixs: any[]; opts: any }[], fail: 0, landed: false, gpa: [] as unknown[] };
    c.clusterTag = async () => tag;
    c.existsOwned = async () => st.landed;
    c.now = async () => END + 60;
    c.account = async (_p: string, _a: string, name?: string) => {
      if (name === "Creator") return { feed_key: base58Encode(feed.publicKey), is_house: true };
      if (name === "Stream") return { creator: "x", mode: 0, is_house: true };
      if (name === "Verdict") return { outcome: 1, status: 1 };
      if (name === "ProofConfig") return { market_verdict_secs: 0n };
      return null;
    };
    c.accounts = async (program: string, name: string, filters: unknown[]) => {
      st.gpa.push({ program, name, filters });
      return [
        { address: LINK, data: { creator: authority, stream: STREAM, end_ts: BigInt(END), mode: 0, status: 0, is_house: true } },
        { address: OTHER_STREAM, data: { creator: "someone else", stream: STREAM, end_ts: 1n, mode: 0, status: 0, is_house: true } },
      ];
    };
    c.send = async (ixs: unknown[], opts: unknown) => {
      st.sends.push({ ixs: ixs as any[], opts });
      if (st.fail > 0) { st.fail -= 1; throw new Error("rpc 503"); }
      return { signature: "SIGMARKET", slot: 1 };
    };
    (chain as any).checkBond = async () => [];
    return { chain, st, feed, tag, authority, c };
  }

  it("signs settle_message (155 bytes: domain, program, grade F, mode, link, outcome, root, round 0, cluster tag) with the house feed key", async () => {
    const t = await mkChain();
    const root = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    for (const [outcome, code] of [["YES", 1], ["NO", 2], ["VOID", 3]] as [MarketOutcome, number][]) {
      t.st.sends = [];
      expect(await t.chain.settleMarket({ link: LINK, mode: 0, outcome, evidenceRoot: root })).toBe("SIGMARKET");
      const [pre, settle] = t.st.sends[0]!.ixs;
      expect(pre.programAddress).toBe(ED25519_PROGRAM);
      const d: Uint8Array = pre.data;
      const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
      expect(d[0]).toBe(1); // one signature
      const sigAt = view.getUint16(2, true), pkAt = view.getUint16(6, true), msgAt = view.getUint16(10, true), msgLen = view.getUint16(12, true);
      const pk = d.slice(pkAt, pkAt + 32), sig = d.slice(sigAt, sigAt + 64), msg = d.slice(msgAt, msgAt + msgLen);
      expect(bytesToHex(pk)).toBe(bytesToHex(t.feed.publicKey));
      expect(verifySig(pk, msg, sig)).toBe(true);
      // onair_proof messages::settle_message, byte by byte
      expect(msg.length).toBe(155);
      expect(new TextDecoder().decode(msg.slice(0, 16))).toBe("ONAIR_SETTLE_V1\0");
      expect(base58Encode(msg.slice(16, 48))).toBe(t.chain.client.ids.onair_proof);
      expect(msg[48]).toBe(0); // grade F (FEED), never R for a market
      expect(msg[49]).toBe(0); // Play
      expect(base58Encode(msg.slice(50, 82))).toBe(LINK);
      expect(msg[82]).toBe(code);
      expect(bytesToHex(msg.slice(83, 115))).toBe(bytesToHex(root));
      expect(new DataView(msg.buffer, msg.byteOffset).getBigUint64(115, true)).toBe(0n);
      expect(bytesToHex(msg.slice(123, 155))).toBe(bytesToHex(t.tag));
      expect(bytesToHex(msg)).toBe(bytesToHex(settleMessage(t.chain.client.ids.onair_proof, 0, 0, LINK, code, root, 0n, t.tag)));
      // settle_feed: the verdict PDA under the house Creator (what onair_markets resolve reads), the link as the only trailing account
      expect(settle.programAddress).toBe(t.chain.client.ids.onair_proof);
      const verdict = await t.chain.client.pdas.proof.verdict(await t.chain.client.pdas.core.creator(t.authority), LINK);
      const accs = (settle.accounts as { address: string }[]).map((a) => a.address);
      expect(accs).toContain(verdict);
      expect(accs.at(-1)).toBe(LINK);
      expect(accs.filter((a) => a === STREAM)).toHaveLength(0);
      expect(t.st.sends[0]!.opts).toMatchObject({ freshRetry: true, priorityFee: 100_000 });
    }
  });

  it("lists only the house creator's links (filtered at the creator offset) and reads the bound from ProofConfig", async () => {
    const t = await mkChain();
    const ms: HouseMarket[] = await t.chain.houseMarkets();
    expect(ms).toEqual([{ link: LINK, stream: STREAM, endTs: END, mode: 0, status: 0, isHouse: true }]);
    expect(t.st.gpa[0]).toEqual({ program: "onair_markets", name: "MarketLink", filters: [{ offset: 88, bytes: t.authority }] });
    expect(await t.chain.marketTiming()).toEqual({ nowSec: END + 60, verdictSecs: DEFAULT_MARKET_VERDICT_SECS });
    expect(await t.chain.marketVerdict(LINK)).toBeNull();
    t.st.landed = true;
    expect(await t.chain.marketVerdict(LINK)).toEqual({ outcome: 1, status: 1 });
  });

  it("a send that errored but landed counts as landed", async () => {
    const t = await mkChain();
    let lands = true;
    t.c.send = async (ixs: unknown[], opts: unknown) => {
      t.st.sends.push({ ixs: ixs as any[], opts });
      t.st.landed = lands;
      throw new Error("confirm timeout");
    };
    await expect(t.chain.settleMarket({ link: LINK, mode: 0, outcome: "NO", evidenceRoot: new Uint8Array(32) })).resolves.toBe("");
    lands = false;
    await expect(t.chain.settleMarket({ link: LINK, mode: 0, outcome: "NO", evidenceRoot: new Uint8Array(32) })).rejects.toThrow(/confirm timeout/);
  });
});

/* ---------------- once, after end, within the bound, house only ---------------- */

class FakeMarkets implements MarketChain {
  list: HouseMarket[] = [{ link: LINK, stream: STREAM, endTs: END, mode: 0, status: 0, isHouse: true }];
  verdicts = new Map<string, number>();
  sends: { link: string; mode: number; outcome: MarketOutcome; evidenceRoot: string }[] = [];
  nowSec = END;
  verdictSecs = 3 * 3600;
  fail = 0;
  block: string | null = null;
  lists = 0;
  async houseMarkets() {
    this.lists += 1;
    return this.list.map((m) => ({ ...m }));
  }
  async marketVerdict(link: string) {
    const o = this.verdicts.get(link);
    return o === undefined ? null : { outcome: o, status: 1 };
  }
  async marketTiming() {
    return { nowSec: this.nowSec, verdictSecs: this.verdictSecs };
  }
  async settleMarket(a: { link: string; mode: number; outcome: MarketOutcome; evidenceRoot: Uint8Array }) {
    this.sends.push({ link: a.link, mode: a.mode, outcome: a.outcome, evidenceRoot: bytesToHex(a.evidenceRoot) });
    if (this.fail > 0) { this.fail -= 1; throw new Error("rpc 503"); }
    this.verdicts.set(a.link, { YES: 1, NO: 2, VOID: 3 }[a.outcome]);
    return `SIG${this.sends.length}`;
  }
  marketBlock() {
    return this.block;
  }
}

function mkResolver(over: { dir?: string; chain?: FakeMarkets; rules?: Record<string, string>; score?: { red: number; blue: number } } = {}) {
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), "house-markets-"));
  const chain = over.chain ?? new FakeMarkets();
  const clock = new ManualClock((END - 60) * 1000);
  const live = { matchNo: 3, windowsInMatch: 5, score: over.score ?? { red: 1, blue: 2 }, simTick: 1000 };
  const logs: string[] = [];
  const r = new HouseMarketResolver({
    chain, store: new DiskStore(dir), clock, rules: over.rules ?? { [LINK]: BLUE_LEADS_AT_END }, houseStreams: { botball: STREAM, hilo: OTHER_STREAM },
    observe: () => ({ ...live, score: { ...live.score } }), log: (m) => logs.push(m), listEveryMs: 300_000,
  });
  return { r, chain, clock, live, dir, logs };
}

describe("house market resolver", () => {
  it("observes once, at the first checkpoint at or after end_ts, and never rewrites the observation", async () => {
    const t = mkResolver();
    await t.r.refresh(true);
    t.r.onCheckpoint("botball", ck(990));
    expect(t.r.record(LINK)).toBeUndefined(); // before the end: nothing
    t.clock.set(END * 1000);
    t.r.onCheckpoint("hilo", ck(991));
    expect(t.r.record(LINK)).toBeUndefined(); // another channel's checkpoint does not observe Botball
    t.r.onCheckpoint("botball", ck(1000));
    const rec = t.r.record(LINK)!;
    expect(rec).toMatchObject({ state: "observed", outcome: "YES", endTs: END, rule: { id: BLUE_LEADS_AT_END }, observation: { matchNo: 3, score: { red: 1, blue: 2 }, simTick: 1000, checkpoint: { tick: 1000 } } });
    expect(rec.evidenceRoot).toBe(createHash("sha256").update(rec.evidence).digest("hex"));
    // the match goes on: Red scores twice; the record keeps what it saw at the close
    t.live.score = { red: 3, blue: 2 };
    t.clock.set(END * 1000 + 5_000);
    t.r.onCheckpoint("botball", ck(1300));
    expect(t.r.record(LINK)).toEqual(rec);
    expect(JSON.parse(readFileSync(join(t.dir, "markets", `${LINK}.json`), "utf8"))).toEqual(rec);
  });

  it("sends one grade F verdict with the decided outcome once the chain clock reaches end_ts, then never again", async () => {
    const t = mkResolver({ score: { red: 2, blue: 0 } });
    await t.r.refresh(true);
    t.clock.set(END * 1000 + 1_000);
    t.r.onCheckpoint("botball", ck(1000));
    t.chain.nowSec = END - 2; // the chain clock lags ours
    await t.r.tick();
    expect(t.chain.sends).toHaveLength(0);
    t.chain.nowSec = END + 1;
    await t.r.tick();
    expect(t.chain.sends).toEqual([{ link: LINK, mode: 0, outcome: "NO", evidenceRoot: t.r.record(LINK)!.evidenceRoot }]);
    expect(t.r.record(LINK)).toMatchObject({ state: "landed", signature: "SIG1" });
    for (let i = 0; i < 3; i++) {
      t.clock.set(t.clock.now() + 600_000);
      await t.r.tick();
    }
    expect(t.chain.sends).toHaveLength(1);
    expect(t.r.status().markets).toEqual([{ link: LINK, endTs: END, rule: BLUE_LEADS_AT_END, state: "landed", outcome: "NO", signature: "SIG1" }]);
  });

  it("a tie is VOID, which may still be written after the market verdict bound", async () => {
    const t = mkResolver({ score: { red: 1, blue: 1 } });
    await t.r.refresh(true);
    t.clock.set(END * 1000);
    t.r.onCheckpoint("botball", ck(1000));
    t.chain.nowSec = END + 4 * 3600;
    await t.r.tick();
    expect(t.chain.sends.map((s) => s.outcome)).toEqual(["VOID"]);
  });

  it("a YES / NO too late for the market verdict bound is written as VOID at once, and the record says why", async () => {
    const t = mkResolver();
    await t.r.refresh(true);
    t.clock.set(END * 1000);
    t.r.onCheckpoint("botball", ck(1000));
    const observed = t.r.record(LINK)!;
    expect(observed.outcome).toBe("YES");
    t.chain.nowSec = END + 3 * 3600 + 1; // e.g. the runner was down past the bound
    t.chain.fail = 1; // and the first VOID send fails
    await t.r.tick();
    const rec = t.r.record(LINK)!;
    expect(rec).toMatchObject({ state: "observed", outcome: "VOID", lateVoid: { observedOutcome: "YES", verdictBound: END + 3 * 3600, chainNow: END + 3 * 3600 + 1 } });
    expect(rec.lateVoid!.note).toMatch(/voided.*refunded at 0\.5/);
    expect(rec.observation).toEqual(observed.observation);
    expect(rec.evidenceRoot).not.toBe(observed.evidenceRoot);
    expect(rec.evidenceRoot).toBe(createHash("sha256").update(rec.evidence).digest("hex"));
    expect(JSON.parse(rec.evidence)).toMatchObject({ outcome: "VOID", lateVoid: { observedOutcome: "YES", verdictBound: END + 3 * 3600 } });
    expect(JSON.parse(readFileSync(join(t.dir, "markets", `${LINK}.json`), "utf8"))).toMatchObject({ outcome: "VOID", lateVoid: { observedOutcome: "YES" } });
    // a restart retries the same VOID (same evidence root), never the YES
    const b = mkResolver({ dir: t.dir, chain: t.chain });
    b.clock.set(END * 1000 + 4 * 3600_000);
    await b.r.tick();
    expect(t.chain.sends.map((x) => [x.outcome, x.evidenceRoot])).toEqual([["VOID", rec.evidenceRoot], ["VOID", rec.evidenceRoot]]);
    expect(b.r.record(LINK)).toMatchObject({ state: "landed", outcome: "VOID", lateVoid: { observedOutcome: "YES" } });
    b.clock.set(b.clock.now() + 600_000);
    await b.r.tick();
    expect(t.chain.sends).toHaveLength(2);
  });

  it("a send that lands just inside the bound keeps YES; a VOID verdict already on chain after the switch counts as ours", async () => {
    const t = mkResolver();
    await t.r.refresh(true);
    t.clock.set(END * 1000);
    t.r.onCheckpoint("botball", ck(1000));
    t.chain.nowSec = END + 3 * 3600;
    await t.r.tick();
    expect(t.chain.sends.map((x) => x.outcome)).toEqual(["YES"]);
    const u = mkResolver({ score: { red: 4, blue: 0 } });
    await u.r.refresh(true);
    u.clock.set(END * 1000);
    u.r.onCheckpoint("botball", ck(1000));
    u.chain.nowSec = END + 5 * 3600;
    u.chain.block = "house keeper out of SOL";
    await u.r.tick(); // switched to VOID and saved, not sent
    expect(u.r.record(LINK)).toMatchObject({ outcome: "VOID", lateVoid: { observedOutcome: "NO" } });
    u.chain.verdicts.set(LINK, 3); // the VOID landed (another try, before the record said so)
    u.chain.block = null;
    await u.r.tick();
    expect(u.chain.sends).toHaveLength(0);
    expect(u.r.record(LINK)!.state).toBe("landed");
  });

  it("leaves alone a market not on a house stream, not a house market, without a rule, or not OPEN", async () => {
    const other = "7KGbHbcfFmWHa2jDimvVEWfRDDiYWGj1TSAwuqam2vDH";
    const third = "F6HvcCAn1grwBF6YXQKZDQp7ipKZv7fdCJoghbzMsEZn";
    const fourth = "ARfwb2RbEGMVnmA48RfYJePqsvL5g7tsX6gE3NRwwDb8";
    const fifth = "CBgY2rabxwqNLXyxhDBGPEWqMPMrNPuLir18RS56A4gJ";
    const chain = new FakeMarkets();
    chain.list = [
      { link: LINK, stream: "G8rCqdZWu5ScPjJNeiacB5oYEpSnV8Y8dqPFxfgS9fsH", endTs: END, mode: 0, status: 0, isHouse: true }, // not a house stream
      { link: other, stream: STREAM, endTs: END, mode: 0, status: 0, isHouse: false }, // a creator's market
      { link: third, stream: STREAM, endTs: END, mode: 0, status: 0, isHouse: true }, // no rule
      { link: fourth, stream: STREAM, endTs: END, mode: 0, status: 1, isHouse: true }, // already resolved
      { link: fifth, stream: OTHER_STREAM, endTs: END, mode: 0, status: 0, isHouse: true }, // the rule reads Botball, the market is on hilo
    ];
    const rules = { [LINK]: BLUE_LEADS_AT_END, [other]: BLUE_LEADS_AT_END, [fourth]: BLUE_LEADS_AT_END, [fifth]: BLUE_LEADS_AT_END };
    const t = mkResolver({ chain, rules });
    await t.r.refresh(true);
    t.clock.set(END * 1000 + 1);
    t.r.onCheckpoint("botball", ck(1000));
    t.r.onCheckpoint("hilo", ck(1000));
    await t.r.tick();
    for (const l of [LINK, other, third, fourth, fifth]) expect(t.r.record(l)).toBeUndefined();
    expect(chain.sends).toHaveLength(0);
    expect(t.logs.some((l) => l.includes(third) && /no rule/.test(l))).toBe(true);
    expect(t.logs.some((l) => l.includes(fifth) && /reads botball/.test(l))).toBe(true);
  });

  it("lists the house's links at most every listEveryMs", async () => {
    const t = mkResolver();
    await t.r.tick();
    await t.r.tick();
    t.clock.set(t.clock.now() + 299_000);
    await t.r.tick();
    expect(t.chain.lists).toBe(1);
    t.clock.set(t.clock.now() + 2_000);
    await t.r.tick();
    expect(t.chain.lists).toBe(2);
  });

  it("retries a failed send with a backoff, reads the verdict first, and holds while the keeper is out of SOL", async () => {
    const t = mkResolver();
    await t.r.refresh(true);
    t.clock.set(END * 1000);
    t.r.onCheckpoint("botball", ck(1000));
    t.chain.nowSec = END + 5;
    t.chain.block = "house keeper out of SOL";
    await t.r.tick();
    expect(t.chain.sends).toHaveLength(0);
    t.chain.block = null;
    t.chain.fail = 1;
    await t.r.tick();
    expect(t.chain.sends).toHaveLength(1);
    expect(t.r.record(LINK)).toMatchObject({ state: "observed", attempts: 1, lastError: "rpc 503" });
    await t.r.tick(); // inside the backoff: nothing
    expect(t.chain.sends).toHaveLength(1);
    t.clock.set(t.clock.now() + 61_000);
    await t.r.tick();
    expect(t.chain.sends).toHaveLength(2);
    expect(t.chain.sends[0]!.evidenceRoot).toBe(t.chain.sends[1]!.evidenceRoot);
    expect(t.r.record(LINK)!.state).toBe("landed");
  });

  it("is idempotent across a restart: the stored observation is kept and a verdict already on chain is not sent again", async () => {
    const a = mkResolver();
    await a.r.refresh(true);
    a.clock.set(END * 1000);
    a.r.onCheckpoint("botball", ck(1000));
    const rec = a.r.record(LINK)!;
    // the process dies here, after the send landed but before the record said so
    a.chain.verdicts.set(LINK, 1);
    const b = mkResolver({ dir: a.dir, chain: a.chain, score: { red: 5, blue: 0 } });
    expect(b.r.record(LINK)).toEqual(rec);
    b.clock.set(END * 1000 + 30_000);
    await b.r.tick();
    b.r.onCheckpoint("botball", ck(1500));
    expect(a.chain.sends).toHaveLength(0);
    expect(b.r.record(LINK)).toMatchObject({ state: "landed", outcome: "YES", evidenceRoot: rec.evidenceRoot });
    // and with nothing on chain yet, the restarted runner signs the stored outcome, not the new score
    const c = mkResolver();
    await c.r.refresh(true);
    c.clock.set(END * 1000);
    c.r.onCheckpoint("botball", ck(1000));
    const d = mkResolver({ dir: c.dir, chain: c.chain, score: { red: 5, blue: 0 } });
    await d.r.tick();
    expect(c.chain.sends).toEqual([{ link: LINK, mode: 0, outcome: "YES", evidenceRoot: c.r.record(LINK)!.evidenceRoot }]);
  });

  it("does not overwrite another verdict already on chain", async () => {
    const t = mkResolver();
    await t.r.refresh(true);
    t.clock.set(END * 1000);
    t.r.onCheckpoint("botball", ck(1000));
    t.chain.verdicts.set(LINK, 2);
    await t.r.tick();
    expect(t.chain.sends).toHaveLength(0);
    expect(t.r.record(LINK)!.state).toBe("other");
  });
});

/* ---------------- in the runner ---------------- */

describe("runner: house market verdict from the live Botball match", () => {
  it("observes at the first signed Botball checkpoint after the end, writes the verdict, serves the record and survives a restart", async () => {
    const endTs = Math.floor(T0 / 1000) + 30;
    const chain = new FakeMarkets();
    chain.list = [{ link: LINK, stream: STREAM, endTs, mode: 0, status: 0, isHouse: true }];
    chain.nowSec = endTs + 1;
    const markets = { chain, houseStreams: { botball: STREAM } };
    const env = await makeEnv({ channels: ["botball"], cfg: { marketRules: { [LINK]: BLUE_LEADS_AT_END } }, overrides: { markets } });
    const resolver = env.runner.markets!;
    expect(resolver).toBeTruthy();
    await resolver.tick(); // lists the market
    await env.runUntil(T0 + 29_000, 200);
    expect(resolver.record(LINK)).toBeUndefined();
    let atClose: ReturnType<NonNullable<typeof env.runner.botball>["marketObservation"]> | null = null;
    env.runner.onEvent((e) => {
      if (e.type === "checkpoint" && e.channel === "botball" && !atClose && env.clock.now() >= endTs * 1000) atClose = env.runner.botball!.marketObservation();
    });
    await env.runUntil(T0 + 40_000, 200);
    const rec = resolver.record(LINK)!;
    expect(rec).toBeTruthy();
    const first = env.of("checkpoint", "botball").find((e) => Number(e.tick) === rec.observation.checkpoint.tick)!;
    expect(first).toBeTruthy();
    expect(rec.observation.checkpoint).toEqual({ windowId: first.windowId, tick: first.tick, stateHash: first.stateHash, prevDigest: first.prevDigest, sig: first.sig });
    expect(rec.observedAt).toBeGreaterThanOrEqual(endTs * 1000);
    expect(rec.observedAt).toBeLessThan(endTs * 1000 + 3_000); // within one checkpoint period of the close
    expect(rec.observation).toMatchObject(atClose!);
    expect(rec.outcome).toBe(blueLeads((rec.observation as BotballObservation).score));
    await resolver.tick();
    expect(chain.sends).toEqual([{ link: LINK, mode: 0, outcome: rec.outcome, evidenceRoot: rec.evidenceRoot }]);
    expect((env.runner.hello().markets as { markets: { state: string }[] }).markets[0]!.state).toBe("landed");

    // publicly readable like the bundles
    const srv = new FeedServer({ store: new DiskStore(env.dataDir), hello: () => ({}), status: () => ({}), log: () => undefined });
    const port = await srv.listen(0, "127.0.0.1");
    const got = (await (await fetch(`http://127.0.0.1:${port}/markets/${LINK}.json`)).json()) as { evidence: string; evidenceRoot: string; rule: { id: string } };
    expect(got.evidenceRoot).toBe(createHash("sha256").update(got.evidence).digest("hex"));
    expect(got.rule.id).toBe(BLUE_LEADS_AT_END);
    expect(await (await fetch(`http://127.0.0.1:${port}/markets`)).json()).toEqual({ markets: [{ link: LINK, endTs, rule: BLUE_LEADS_AT_END, outcome: rec.outcome, state: "landed", signature: "SIG1" }] });
    expect((await fetch(`http://127.0.0.1:${port}/markets/nope.json`)).status).toBe(404);
    await srv.close();

    // a restart on the same data dir keeps the record and sends nothing more
    const again = await makeEnv({ channels: ["botball"], dataDir: env.dataDir, clockAt: T0 + 45_000, cfg: { marketRules: { [LINK]: BLUE_LEADS_AT_END } }, overrides: { markets } });
    await again.runner.markets!.tick();
    await again.runUntil(T0 + 60_000, 500);
    await again.runner.markets!.tick();
    expect(again.runner.markets!.record(LINK)).toMatchObject({ evidenceRoot: rec.evidenceRoot, state: "landed" });
    expect(chain.sends).toHaveLength(1);
  }, 120_000);

  it("without HOUSE_MARKET_RULES there is no resolver", async () => {
    const env = await makeEnv({ channels: ["hilo"], overrides: { markets: { chain: new FakeMarkets(), houseStreams: { botball: STREAM } } } });
    expect(env.runner.markets).toBeNull();
    expect(env.runner.hello().markets).toBeUndefined();
  });
});

/* ---------------- the deployed rule ---------------- */

describe("devnet/bootstrap.json", () => {
  it("names the s8 market's rule and question, and the rule is one the runner knows", () => {
    const b = JSON.parse(readFileSync(new URL("../../../devnet/bootstrap.json", import.meta.url), "utf8"));
    const m = b.seeded.market;
    expect(m.slug).toBe("s8");
    expect(m.rule.id).toBe(BLUE_LEADS_AT_END);
    expect(m.rule.text).toBe(MARKET_RULES[BLUE_LEADS_AT_END]!.text);
    expect(m.question).toMatch(/^Blue leads the Botball match when this market closes/);
    expect(parseMarketRules(`${m.link}:${m.rule.id}`)).toEqual({ [m.link]: BLUE_LEADS_AT_END });
    expect(base58Decode(m.link)).toHaveLength(32);
    // every seeded market (seeded.markets, once the bootstrap writes it) carries a rule the runner knows, word for word
    for (const x of b.seeded.markets ?? [m]) expect(x.rule.text).toBe(MARKET_RULES[x.rule.id]!.text);
  });

  it("the bootstrap's room rules (services/indexer/src/dev/seed.ts HOUSE_RULES) are the runner's, word for word and on the same channel", () => {
    const src = readFileSync(new URL("../../indexer/src/dev/seed.ts", import.meta.url), "utf8");
    for (const [room, id] of [["engine-room", WHITE_BETTER_AT_END], ["hilo", LAST_QUESTION_YES_AT_END]] as const) {
      expect(MARKET_RULES[id]!.channel).toBe(room);
      expect(src).toContain(`id: "${id}"`);
      expect(src).toContain(`text: ${JSON.stringify(MARKET_RULES[id]!.text)}`);
    }
  });
});

/* ---------------- Engine Room and Higher or Lower markets ---------------- */

describe("house market rules for the Engine Room and Higher or Lower", () => {
  it("White better: the result when the game is over, else the judge's evaluation; a draw or a level board voids", () => {
    expect(whiteBetter({ result: "1-0", evalCp: -300 })).toBe("YES");
    expect(whiteBetter({ result: "0-1", evalCp: 300 })).toBe("NO");
    expect(whiteBetter({ result: "1/2-1/2", evalCp: 50 })).toBe("VOID");
    expect(whiteBetter({ result: "", evalCp: 12 })).toBe("YES");
    expect(whiteBetter({ result: "", evalCp: -1 })).toBe("NO");
    expect(whiteBetter({ result: "", evalCp: 0 })).toBe("VOID");
    expect(() => whiteBetter({ result: "", evalCp: Number.NaN })).toThrow();
  });

  it("last question: the outcome of the last question played to a verdict, VOID with none", () => {
    expect(lastQuestion({ lastPlayed: { outcome: "YES" } })).toBe("YES");
    expect(lastQuestion({ lastPlayed: { outcome: "NO" } })).toBe("NO");
    expect(lastQuestion({ lastPlayed: null })).toBe("VOID");
  });

  it("each rule reads its own channel, parses in HOUSE_MARKET_RULES and signs evidence that names that channel", () => {
    expect(MARKET_RULES[WHITE_BETTER_AT_END]!.channel).toBe("engine-room");
    expect(MARKET_RULES[LAST_QUESTION_YES_AT_END]!.channel).toBe("hilo");
    expect(parseMarketRules(`${LINK}:${WHITE_BETTER_AT_END}`)).toEqual({ [LINK]: WHITE_BETTER_AT_END });
    const checkpoint = { windowId: 3, tick: 900, stateHash: "ab".repeat(32), prevDigest: "cd".repeat(32), sig: "ef".repeat(64) };
    const eng: EngineObservation = { gameNo: 4, plies: 37, result: "", evalCp: 41, simTick: 900, checkpoint };
    const e = JSON.parse(marketEvidence({ link: LINK, endTs: 1000, rule: WHITE_BETTER_AT_END, outcome: "YES", obs: eng }).evidence);
    expect(e).toMatchObject({ channel: "engine-room", gameNo: 4, plies: 37, result: "", evalCp: 41, tick: 900, outcome: "YES", checkpoint: { windowId: 3, tick: 900 } });
    const hi: HiloObservation = { packNo: 2, cursor: 9, lastPlayed: { windowId: 17, question: 8, outcome: "NO" }, simTick: 900, checkpoint };
    const h = JSON.parse(marketEvidence({ link: LINK, endTs: 1000, rule: LAST_QUESTION_YES_AT_END, outcome: "NO", obs: hi }).evidence);
    expect(h).toMatchObject({ channel: "hilo", packNo: 2, cursor: 9, lastPlayed: { windowId: 17, question: 8, outcome: "NO" }, outcome: "NO" });
  });
});

describe("runner: house market verdicts from the Higher or Lower and Engine Room channels", () => {
  const engine = new UciClient(nodeStockfishTransport());
  afterAll(() => engine.terminate());

  it("Higher or Lower: the verdict is the outcome of the last question played before the close; it survives a restart", async () => {
    const endTs = Math.floor(T0 / 1000) + 150;
    const chain = new FakeMarkets();
    chain.list = [{ link: LINK, stream: STREAM, endTs, mode: 0, status: 0, isHouse: true }];
    chain.nowSec = endTs + 1;
    const env = await makeEnv({ channels: ["hilo"], cfg: { marketRules: { [LINK]: LAST_QUESTION_YES_AT_END } }, overrides: { markets: { chain, houseStreams: { hilo: STREAM } } } });
    const resolver = env.runner.markets!;
    await resolver.tick();
    await env.runUntil(T0 + 160_000, 200);
    const rec = resolver.record(LINK)!;
    expect(rec).toBeTruthy();
    const played = env.of("verdict", "hilo").filter((v) => v.outcome !== "VOID" && Number(v.at) <= rec.observedAt);
    expect(played.length).toBeGreaterThan(0);
    const last = played.at(-1)!;
    expect((rec.observation as HiloObservation).lastPlayed).toMatchObject({ windowId: Number(last.windowId), outcome: last.outcome });
    expect(rec.outcome).toBe(last.outcome);
    await resolver.tick();
    expect(chain.sends).toEqual([{ link: LINK, mode: 0, outcome: rec.outcome, evidenceRoot: rec.evidenceRoot }]);
    // the last question played is kept with the channel's saved state
    expect(env.runner.hilo!.saveSim().lastPlayed).toEqual(env.runner.hilo!.lastPlayed);
  });

  it("Engine Room: the verdict follows the game at the first checkpoint after the close", async () => {
    const endTs = Math.floor(T0 / 1000) + 30;
    const chain = new FakeMarkets();
    chain.list = [{ link: LINK, stream: STREAM, endTs, mode: 0, status: 0, isHouse: true }];
    chain.nowSec = endTs + 1;
    const env = await makeEnv({ channels: ["engine-room"], cfg: { marketRules: { [LINK]: WHITE_BETTER_AT_END } }, overrides: { engine, markets: { chain, houseStreams: { "engine-room": STREAM } } } });
    const resolver = env.runner.markets!;
    await resolver.tick();
    let atClose: ReturnType<NonNullable<typeof env.runner.engineRoom>["marketObservation"]> | null = null;
    env.runner.onEvent((e) => {
      if (e.type === "checkpoint" && e.channel === "engine-room" && !atClose && env.clock.now() >= endTs * 1000) atClose = env.runner.engineRoom!.marketObservation();
    });
    await env.runUntil(T0 + 45_000, 500);
    const rec = resolver.record(LINK)!;
    expect(rec).toBeTruthy();
    expect(rec.observation).toMatchObject(atClose!);
    expect(rec.outcome).toBe(whiteBetter(rec.observation as EngineObservation));
    await resolver.tick();
    expect(chain.sends).toEqual([{ link: LINK, mode: 0, outcome: rec.outcome, evidenceRoot: rec.evidenceRoot }]);
  }, 60_000);
});
