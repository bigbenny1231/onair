/**
 * Settler (OFF-INDEX-RELAY-1): a mocked connection stands in for the chain. Checks what is built, who signs, when the
 * relay is told, and that a repeat or a crash cannot settle twice.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, type Instruction } from "@solana/kit";
import { base58Encode, ChainError, ED25519_PROGRAM, OnairClient, settleMessage } from "../src/chain/onair-client.ts";
import { CALL_PHASE_OFFSET } from "../src/keeper/keeper.ts";
import { IDLS } from "../src/chain/idls.ts";
import { Settler, type Report, type SettleMsg } from "../src/settler/settler.ts";

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

class Chain extends OnairClient {
  calls = new Map<string, any>();
  streams = new Map<string, any>();
  creators = new Map<string, any>();
  verdicts = new Set<string>();
  sent: Instruction[][] = [];
  sendErrors: Error[] = [];
  clock = 1_000;
  constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
  async account(_p: any, addr: string, name?: string): Promise<any> {
    if (name === "Call") return this.calls.get(addr) ?? null;
    if (name === "Stream") return this.streams.get(addr) ?? null;
    if (name === "Creator") return this.creators.get(addr) ?? null;
    return null;
  }
  async fetchRaw(addr: string): Promise<any> {
    return this.verdicts.has(addr) ? { owner: this.ids.onair_proof, data: new Uint8Array(300), lamports: 1n } : null;
  }
  async now() { return this.clock; }
  tag = new Uint8Array(32);
  async clusterTag() { return this.tag; }
  async send(ixs: Instruction[]): Promise<any> {
    const err = this.sendErrors.shift();
    if (err) throw err;
    this.sent.push(ixs);
    return { signature: "SIG" + this.sent.length, slot: 1, events: [], logs: [] };
  }
}

const wall = { t: 0 };
async function setup(over: { house?: boolean; streamMode?: number; feedKeyOnChain?: string; notBefore?: number | null; phase?: number; settler?: Record<string, unknown> } = {}) {
  const c = new Chain();
  const payer = await generateKeyPairSigner();
  const subject = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  const creator = (await generateKeyPairSigner()).address;
  const feedPub = bytes(32, 7);
  const feedKey = base58Encode(feedPub);
  const root = bytes(32, 9);
  const msg = settleMessage(c.ids.onair_proof, 0, 0, subject, 1, root, 0n);
  const sig = bytes(64, 5);
  c.calls.set(subject, { stream, phase: over.phase ?? 1 });
  c.streams.set(stream, { creator, mode: over.streamMode ?? 0, is_house: over.house ?? false });
  c.creators.set(creator, { feed_key: over.feedKeyOnChain ?? feedKey });
  const reports: Report[] = [];
  const settler = new Settler({ client: c, payer, report: (r) => void reports.push(r), retryMs: 1, maxBackoffMs: 2, now: () => wall.t, balance: async () => 10n ** 9n, ...(over.settler ?? {}) });
  (settler as any).ixs.subjectNotBefore = async () => over.notBefore ?? null;
  const delivery: SettleMsg = { type: "settle", creator, feedKey, sessionId: "aa".repeat(16), at: 1, frame: { subject, mode: 0, outcome: 1, evidenceRoot: hex(root), settleMsg: hex(msg), settleSig: hex(sig), ed25519Ix: "" } };
  return { c, payer, subject, creator, settler, reports, delivery, sig, feedPub };
}
const pass = async (s: Settler, n = 1) => { for (let i = 0; i < n; i++) { await s.tick(); await new Promise((r) => setTimeout(r, 5)); } };

describe("the call account layout the keeper filters on", () => {
  it("has phase right after stream, index and question_hash (byte 80)", () => {
    const call = (IDLS.onair_calls as any).types.find((t: any) => t.name === "Call").type.fields as { name: string; type: unknown }[];
    expect(call.slice(0, 4).map((f) => f.name)).toEqual(["stream", "index", "question_hash", "phase"]);
    expect(CALL_PHASE_OFFSET).toBe(8 + 32 + 8 + 32);
  });
});

describe("Settler", () => {
  it("sends [Ed25519 precompile, settle_feed] signed only by the fee payer, then reports settled with the signature", async () => {
    const t = await setup();
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(1);
    const ixs = t.c.sent[0]!;
    expect(ixs[0]!.programAddress).toBe(ED25519_PROGRAM);
    // the precompile carries the Bridge's own signature, public key and the 123-byte settle message
    const data = ixs[0]!.data as Uint8Array;
    expect(Buffer.from(data.slice(16, 48))).toEqual(Buffer.from(t.feedPub));
    expect(Buffer.from(data.slice(48, 112))).toEqual(Buffer.from(t.sig));
    expect(data.length).toBe(112 + 155);
    expect(ixs[1]!.programAddress).toBe(t.c.ids.onair_proof);
    const signers = ixs.flatMap((i) => (i.accounts ?? []) as any[]).filter((a) => a.signer).map((a) => a.address);
    expect([...new Set(signers)]).toEqual([t.payer.address]);
    expect(t.reports).toEqual([{ type: "settled", subject: t.subject, feedKey: t.delivery.feedKey, signature: "SIG1" }]);
    expect(t.settler.pending).toBe(0);
  });

  it("does not send when the verdict already exists, and answers a repeat delivery without sending", async () => {
    const t = await setup();
    t.c.verdicts.add(await t.c.verdictAddress(t.subject, t.creator));
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(0);
    expect(t.reports).toEqual([{ type: "settled", subject: t.subject, feedKey: t.delivery.feedKey }]);
    t.settler.accept(t.delivery); // the relay resends after a reconnect
    expect(t.reports).toHaveLength(2);
    expect(t.c.sent).toHaveLength(0);
  });

  it("does not take a System-owned account at the verdict address for a verdict", async () => {
    const t = await setup();
    const addr = await t.c.verdictAddress(t.subject, t.creator);
    t.c.fetchRaw = async (a: string) => (a === addr && t.c.sent.length === 0 ? { owner: "11111111111111111111111111111111", data: new Uint8Array(0), lamports: 890_880n } : null);
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(1);
    expect(t.reports[0]).toMatchObject({ type: "settled", signature: "SIG1" });
  });

  it("waits for the watch window to end (nothing sent, nothing reported), then settles", async () => {
    const t = await setup({ notBefore: 1_050 });
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(0);
    expect(t.reports).toEqual([]);
    expect(t.settler.pending).toBe(1);
    t.c.clock = 1_060;
    wall.t += 6_000; // past the settler's next look
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(1);
    expect(t.reports).toHaveLength(1);
  });

  it("retries a transient send failure and reports nothing until it is confirmed", async () => {
    const t = await setup();
    t.c.sendErrors.push(new ChainError("blockhash expired", { permanent: false }), new Error("rpc down"));
    t.settler.accept(t.delivery);
    for (let i = 0; i < 6 && !t.reports.length; i++) { wall.t += 100_000; await pass(t.settler); }
    expect(t.reports).toEqual([{ type: "settled", subject: t.subject, feedKey: t.delivery.feedKey, signature: "SIG1" }]);
  });

  it("reports a settle the chain refuses for good as rejected (so the Bridge stops resending)", async () => {
    const t = await setup();
    t.c.sendErrors.push(new ChainError("refused (BadMode)", { permanent: true, program: t.c.ids.onair_proof, code: 6001, errorName: "BadMode" }));
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.reports).toEqual([{ type: "rejected", subject: t.subject, feedKey: t.delivery.feedKey, reason: expect.stringContaining("BadMode") }]);
  });

  it.each([
    ["a house stream", { house: true }, /house/],
    ["a mode that is not the stream's", { streamMode: 1 }, /BadMode/],
    ["a key that is not the creator's feed key", { feedKeyOnChain: "SomeoneElse1111111111111111111111111111111" }, /feed key/],
    ["a call that is already closed with no verdict", { phase: 3 }, /closed/],
  ] as const)("rejects %s without sending", async (_n, over, re) => {
    const t = await setup(over as any);
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(0);
    expect(t.reports).toEqual([{ type: "rejected", subject: t.subject, feedKey: t.delivery.feedKey, reason: expect.stringMatching(re) }]);
  });

  it("rejects a frame whose fields differ from the signed message, and malformed hex", async () => {
    const t = await setup();
    t.settler.accept({ ...t.delivery, frame: { ...t.delivery.frame, outcome: 2 } });
    await pass(t.settler);
    expect(t.reports[0]).toMatchObject({ type: "rejected", reason: expect.stringMatching(/differ/) });
    const u = await setup();
    u.settler.accept({ ...u.delivery, frame: { ...u.delivery.frame, settleSig: "zz" } });
    await pass(u.settler);
    expect(u.reports[0]).toMatchObject({ type: "rejected", reason: "malformed settle frame" });
  });

  it("rejects a subject that never appears on chain, but only after several tries", async () => {
    const t = await setup();
    t.c.calls.clear();
    t.settler.accept(t.delivery);
    for (let i = 0; i < 12 && !t.reports.length; i++) { wall.t += 100_000; await pass(t.settler); }
    expect(t.reports).toEqual([{ type: "rejected", subject: t.subject, feedKey: t.delivery.feedKey, reason: "no such call on chain" }]);
  });
});

describe("Settler round 2 (judge-off-a)", () => {
  it("a System-program / insufficient-funds refusal is transient: retried, never rejected, never reported", async () => {
    const t = await setup();
    t.c.sendErrors.push(new ChainError("Transfer: insufficient lamports (custom program error 0x1)", { permanent: true, program: "11111111111111111111111111111111", code: 1 }));
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.reports).toHaveLength(0); // not rejected, not acked
    wall.t += 10_000;
    await pass(t.settler);
    expect(t.reports).toEqual([{ type: "settled", subject: t.subject, feedKey: t.delivery.feedKey, signature: "SIG1" }]); // landed on the retry
  });

  it("an error with no program (raw RPC error) is transient too", async () => {
    const t = await setup();
    t.c.sendErrors.push(new ChainError("InsufficientFundsForRent", { permanent: true }));
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.reports).toHaveLength(0);
    expect(t.settler.pending).toBe(1);
  });

  it("waits (nothing sent, nothing rejected) while the payer is below the floor, and settles once funded", async () => {
    let lamports = 1_000n;
    const t = await setup({ settler: { balance: async () => lamports, minBalanceLamports: 20_000_000n } });
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(0);
    expect(t.reports).toHaveLength(0);
    lamports = 1_000_000_000n;
    wall.t += 60_000;
    await pass(t.settler);
    expect(t.reports).toMatchObject([{ type: "settled" }]);
  });

  it("a creator's daily budget makes the next settle wait until the next UTC day, without rejecting it", async () => {
    wall.t = 5 * 86_400_000 + 1000;
    const t = await setup({ settler: { dailyPerCreator: 1 } });
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.reports).toHaveLength(1);
    // a second call of the same creator
    const subject2 = (await generateKeyPairSigner()).address;
    const root = bytes(32, 9);
    t.c.calls.set(subject2, { stream: [...t.c.streams.keys()][0], phase: 1 });
    const d2: SettleMsg = { ...t.delivery, frame: { ...t.delivery.frame, subject: subject2, settleMsg: hex(settleMessage(t.c.ids.onair_proof, 0, 0, subject2, 1, root, 0n)) } };
    t.settler.accept(d2);
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(1);
    expect(t.reports).toHaveLength(1);
    wall.t += 86_400_000;
    await pass(t.settler);
    expect(t.c.sent).toHaveLength(2);
    wall.t = 0;
  });

  it("P5-03: the daily counters survive a restart (budget.json, atomic, UTC-day keyed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "settler-budget-"));
    try {
      wall.t = 7 * 86_400_000 + 5000;
      const t = await setup({ settler: { dailyPerCreator: 1, dataDir: dir } });
      t.settler.accept(t.delivery);
      await pass(t.settler);
      expect(t.c.sent).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(dir, "budget.json"), "utf8"))).toEqual({ day: 7, counts: { [t.creator]: 1 } });
      // "restart": a fresh Settler over the same dir and the same creator; its second call must still wait
      const c2 = t.c;
      const payer = await generateKeyPairSigner();
      const again = new Settler({ client: c2, payer, report: () => undefined, retryMs: 1, maxBackoffMs: 2, now: () => wall.t, balance: async () => 10n ** 9n, dailyPerCreator: 1, dataDir: dir });
      (again as any).ixs.subjectNotBefore = async () => null;
      const subject2 = (await generateKeyPairSigner()).address;
      c2.calls.set(subject2, { stream: [...c2.streams.keys()][0], phase: 1 });
      const root = bytes(32, 9);
      again.accept({ ...t.delivery, frame: { ...t.delivery.frame, subject: subject2, settleMsg: hex(settleMessage(c2.ids.onair_proof, 0, 0, subject2, 1, root, 0n)) } });
      await pass(again);
      expect(c2.sent).toHaveLength(1); // still just the first: the budget of 1 was remembered
      // next UTC day: the counters are not carried over
      wall.t += 86_400_000;
      const nextDay = new Settler({ client: c2, payer, report: () => undefined, retryMs: 1, maxBackoffMs: 2, now: () => wall.t, balance: async () => 10n ** 9n, dailyPerCreator: 1, dataDir: dir });
      expect((nextDay as any).spent.size).toBe(0);
      // a corrupt file starts from zero instead of crashing
      writeFileSync(join(dir, "budget.json"), "{not json");
      expect(() => new Settler({ client: c2, payer, report: () => undefined, now: () => wall.t, dataDir: dir })).not.toThrow();
    } finally {
      wall.t = 0;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("settles of different feed keys for the same subject are separate: one's refusal does not answer the other", async () => {
    const t = await setup();
    const other = { ...t.delivery, feedKey: base58Encode(bytes(32, 8)) };
    t.settler.accept(other); // wrong key for this creator on chain: rejected
    await pass(t.settler);
    expect(t.reports).toMatchObject([{ type: "rejected", feedKey: other.feedKey }]);
    t.settler.accept(t.delivery); // the real one is not answered from the cache
    await pass(t.settler);
    expect(t.reports.at(-1)).toMatchObject({ type: "settled", feedKey: t.delivery.feedKey });
  });
});

describe("Settler cluster tag (P1-14)", () => {
  it("signs for the message's own tag, and rejects a message bound to another cluster", async () => {
    const t = await setup();
    const tag = bytes(32, 3);
    t.c.tag = tag; // the chain config has a tag; the delivered message was signed for the zero tag
    t.settler.accept(t.delivery);
    await pass(t.settler);
    expect(t.reports).toMatchObject([{ type: "rejected", reason: expect.stringContaining("cluster tag") }]);
    expect(t.c.sent).toHaveLength(0);
    const ok = await setup();
    ok.c.tag = tag;
    const msg = settleMessage(ok.c.ids.onair_proof, 0, 0, ok.subject, 1, bytes(32, 9), 0n, tag);
    expect(msg.length).toBe(155);
    ok.settler.accept({ ...ok.delivery, frame: { ...ok.delivery.frame, settleMsg: hex(msg) } });
    await pass(ok.settler);
    expect(ok.reports).toMatchObject([{ type: "settled" }]);
    expect(ok.c.sent).toHaveLength(1);
  });
});

describe("Settler fairness (RT-D-11)", () => {
  it("parked settles cost one shared clock read per pass and never delay a settle that is ready", async () => {
    const t = await setup({ notBefore: 5_000 }); // parked on a watch window that has not ended (chain clock 1000)
    let reads = 0;
    const base = t.c.account.bind(t.c);
    t.c.account = async (p: any, a: string, n?: string) => (reads++, base(p, a, n));
    let nowReads = 0;
    t.c.now = async () => (nowReads++, t.c.clock);
    // 200 parked settles for distinct subjects on the same call/stream/creator
    for (let i = 0; i < 200; i++) {
      const subject = (await generateKeyPairSigner()).address;
      const msg = settleMessage(t.c.ids.onair_proof, 0, 0, subject, 1, bytes(32, 9), 0n);
      t.c.calls.set(subject, { ...t.c.calls.get(t.subject), });
      t.settler.accept({ ...t.delivery, frame: { ...t.delivery.frame, subject, settleMsg: hex(msg) } });
    }
    await t.settler.tick(); // first pass reads each once and parks them
    expect(t.settler.pending).toBe(200);
    reads = 0; nowReads = 0;
    wall.t += 6_000; // past every nextAt
    // a fresh settle that is ready (no parking) arrives
    const ready = await setup({ notBefore: null });
    for (const [k, v] of ready.c.calls) t.c.calls.set(k, v);
    for (const [k, v] of ready.c.streams) t.c.streams.set(k, v);
    for (const [k, v] of ready.c.creators) t.c.creators.set(k, v);
    (t.settler as any).ixs.subjectNotBefore = async (s: string) => (s === ready.subject ? null : 5_000);
    t.settler.accept({ ...ready.delivery, feedKey: t.delivery.feedKey });
    t.c.creators.set(ready.creator, { feed_key: t.delivery.feedKey });
    await t.settler.tick();
    expect(t.c.sent.length).toBe(1); // the ready one went out in this pass
    expect(nowReads).toBeLessThanOrEqual(1); // the 200 parked ones shared one clock read
    expect(reads).toBeLessThan(10); // and fetched no accounts at all
  }, 30_000);
});

import { chmodSync, writeFileSync as wf } from "node:fs";
import { tmpdir as td } from "node:os";
import { join as jn } from "node:path";
import { dataDirProblem } from "../src/settler/settler.ts";
describe("P5-03 settler data directory", () => {
  it("a writable directory (even one that has to be created) is fine; a file in its place or a read-only directory is refused", () => {
    const base = mkdtempSync(jn(td(), "settler-data-"));
    expect(dataDirProblem(jn(base, "new", "dir"))).toBeNull();
    wf(jn(base, "file"), "x");
    expect(dataDirProblem(jn(base, "file"))).toMatch(/./);
    if (process.getuid?.() !== 0) {
      const ro = jn(base, "ro");
      expect(dataDirProblem(ro)).toBeNull();
      chmodSync(ro, 0o500);
      expect(dataDirProblem(ro)).toMatch(/./);
    }
  });
});
