import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { address } from "@solana/kit";
import { PayerBudget } from "../src/budget.js";
import { rtmpIngress, STUDIO_DOMAIN, StudioSessions } from "../src/studio.js";
import { tmp } from "./helpers.js";

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { address: getAddressDecoder().decode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")) as string, privateKey };
}
let nonce = 0;
function signed(w: { address: string; privateKey: KeyObject }, action: string, payload: unknown) {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, authority: w.address, ts: Math.floor(Date.now() / 1000), payload, n: nonce++ });
  return { message, signature: sign(null, Buffer.from(message), w.privateKey).toString("hex") };
}

describe("P6-15 payer budget", () => {
  it("refuses past the daily lamport budget, alerts at 50% and at 80%, and starts the next UTC day fresh", () => {
    let t = Date.UTC(2026, 0, 1, 12); const alerts: string[] = [];
    const b = new PayerBudget({ dailyLamports: 10, perWalletCalls: 0, lamportsPerCall: 1, walletShare: 1, now: () => t, alert: (m) => alerts.push(m) });
    for (let i = 0; i < 4; i++) b.charge("w", "bonded");
    expect(alerts).toHaveLength(0);
    b.charge("w", "bonded");
    expect(alerts).toHaveLength(1); // 50%
    for (let i = 0; i < 2; i++) b.charge("w", "bonded");
    expect(alerts).toHaveLength(1);
    b.charge("w", "bonded"); b.charge("x", "bonded");
    expect(alerts).toHaveLength(2); // 80%
    b.charge("y", "bonded");
    expect(() => b.charge("z", "bonded")).toThrow(/spending limit/);
    t += 24 * 3_600_000;
    expect(() => b.charge("z", "bonded")).not.toThrow();
  });
  it("caps calls per wallet and keeps the day's total across a restart", () => {
    const file = join(tmp(), "budget.json");
    const a = new PayerBudget({ dailyLamports: 0, perWalletCalls: 2, lamportsPerCall: 1, file });
    a.charge("w", "bonded"); a.charge("w", "bonded");
    expect(() => a.charge("w", "bonded")).toThrow(/already opened its 2 calls/);
    const b = new PayerBudget({ dailyLamports: 0, perWalletCalls: 2, lamportsPerCall: 1, file });
    expect(() => b.charge("w", "bonded")).toThrow(/already opened/);
    expect(() => b.charge("other", "bonded")).not.toThrow();
  });
  it("exhaustion refuses a Studio open_call", async () => {
    const w = wallet(); const opened: unknown[] = [];
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40100, ports: 2 }),
      worker: { startStream: () => undefined, stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), openCall: (c: unknown) => { opened.push(c); return { ok: true }; } } as never,
      feedKeys: ["Feed"], coreProgram: address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"),
      budget: new PayerBudget({ dailyLamports: 0, perWalletCalls: 1, lamportsPerCall: 1 }),
    });
    const s = await sessions.start(signed(w, "start_stream", { stream: getAddressDecoder().decode(new Uint8Array(32).fill(10)) }));
    const open = () => sessions.openCall(signed(w, "open_call", { streamKey: s.streamKey, callId: getAddressDecoder().decode(new Uint8Array(32).fill(11)), openAt: 1000, lockAt: 2000, watchEndsAt: 3000 }));
    await open();
    expect(opened).toHaveLength(1);
    await expect(Promise.resolve().then(open)).rejects.toThrow(/already opened its 1 calls/);
    expect(opened).toHaveLength(1);
  });
});

describe("P6-21 screen share is opt-in", () => {
  it("the LiveKit source ignores a screen share unless the creator allowed it", async () => {
    const { LiveKitFrameSource } = await import("../src/sources/livekit.js");
    const { TrackSource, TrackType } = await import("@livekit/protocol");
    const rooms = { listParticipants: async () => [{ identity: "encoder", tracks: [{ type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE, sid: "scr", muted: false }] }] };
    const base = { room: "r", identity: "encoder", rooms: rooms as never, egress: {} as never, listenUrl: "u", pushUrl: "p", makeListener: () => ({}) as never, trackWaitMs: 50, pollMs: 10 };
    await expect(new LiveKitFrameSource(base).findVideoTrack()).rejects.toThrow(/screen share is off/);
    expect(await new LiveKitFrameSource({ ...base, allowScreenShare: true }).findVideoTrack()).toBe("scr");
  });
});

describe("fin-off2: free payer coverage needs an on-chain creator bond; a farm of wallets costs real stake and cannot lock anyone out", () => {
  const drain = (b: PayerBudget, w: string, tier: "credit" | "bonded" = "bonded") => { let n = 0; for (;;) { try { b.charge(w, tier); n++; } catch { return n; } } };
  it("a bonded wallet may use walletShare of the day; the day's total stays bounded however many bonded wallets there are", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 1, walletShare: 0.2 });
    expect(drain(b, "a")).toBe(200);
    expect(() => b.charge("a", "bonded")).toThrow(/this wallet used its share/);
    for (const w of ["b", "c", "d", "e"]) expect(drain(b, w)).toBe(200);
    expect(() => b.charge("f", "bonded")).toThrow(/spending limit/);
    expect(b.snapshot().lamports).toBe(1000);
  });
  it("an unbonded wallet is never charged to the payer's day: it spends only its own prepaid credit, so unbonded sybils cannot drain or lock out anyone", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 10 });
    for (let i = 0; i < 500; i++) expect(() => b.charge(`farm-${i}`, "credit")).toThrow(/credit_required/); // no credit: nothing covered, nothing spent
    expect(b.snapshot().lamports).toBe(0);
    // a bonded creator is untouched by all of that
    expect(() => b.charge("real-creator", "bonded")).not.toThrow();
    // a creator that prepaid gets exactly what it paid for
    b.addCredit("play-creator", 25, "feeTx1", Math.floor(Date.now() / 1000));
    b.charge("play-creator", "credit"); b.charge("play-creator", "credit");
    expect(() => b.charge("play-creator", "credit")).toThrow(/credit_required/);
    expect(b.creditOf("play-creator")).toBe(5);
    expect(b.snapshot().lamports).toBe(10); // only the bonded call hit the day
  });
  it("a fee transaction counts once, a refund returns the very credit it took, and credits survive a restart and the UTC midnight", () => {
    let t = Date.UTC(2026, 0, 1, 23);
    const file = join(tmp(), "budget.json");
    const a = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    a.addCredit("w", 30, "sigA", Math.floor(t / 1000));
    expect(() => a.addCredit("w", 30, "sigA", Math.floor(t / 1000))).toThrow(/already credited/);
    a.charge("w", "credit");
    a.refund("w", "credit");
    expect(a.creditOf("w")).toBe(30);
    t += 3_600_000 * 2; // next UTC day
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    expect(b.creditOf("w")).toBe(30);
    expect(() => b.addCredit("w", 30, "sigA", Math.floor(t / 1000))).toThrow(/already credited/); // the used transaction list survives too
  });
  it("alerts once at 50% of the day (and once at 80%)", () => {
    const alerts: string[] = [];
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 1, walletShare: 1, alert: (m) => alerts.push(m) });
    for (let i = 0; i < 49; i++) b.charge(`w${i}`, "bonded");
    expect(alerts).toHaveLength(0);
    b.charge("x", "bonded");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/50%/);
  });
  it("a refused or failed bonded call gives its share back", () => {
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 1, walletShare: 0.1 });
    for (let i = 0; i < 10; i++) b.charge("w", "bonded");
    expect(() => b.charge("w", "bonded")).toThrow();
    b.refund("w", "bonded");
    b.charge("w", "bonded");
  });
});

describe("fin-off2: the Studio gates coverage on the creator's real bond (end to end through StudioSessions)", () => {
  const A = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
  const STREAM = A(10), CALL = A(11), CREATOR = A(12), PAYER = A(13);
  function rig(real: bigint, transfers: Record<string, { from: string; to: string; lamports: number }[] | null> = {}) {
    const w = wallet(); const opened: unknown[] = [];
    const budget = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 10 });
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40200, ports: 2 }),
      worker: { startStream: () => undefined, stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), openCall: (c: unknown) => { opened.push(c); return { ok: true }; } } as never,
      feedKeys: ["Feed"], coreProgram: address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"),
      budget, minBondLamports: 100, payerAddress: PAYER, callFeeLamports: 10,
      chain: {
        readStream: async () => ({ authority: w.address, operator: A(0), creator: CREATOR, mode: 0, isHouse: false }),
        readCreator: async () => ({ authority: w.address, feedKey: "Feed", bond: { play: 10n ** 12n, real } }), // a huge PLAY bond is free points and never counts
        readCall: async () => ({ stream: STREAM, openedAt: 1000, lockAt: 1012, watchStartsAt: 1012, watchEndsAt: 1042, outcome: 0 }),
        readTransfers: async (sig: string) => (transfers[sig] ?? null)?.map((t) => ({ ok: true, ...t, blockTime: Math.floor(Date.now() / 1000) })) ?? null,
      },
    });
    return { w, sessions, opened, budget };
  }
  const open = (r: ReturnType<typeof rig>, key: string) => r.sessions.openCall(signed(r.w, "open_call", { streamKey: key, callId: CALL }));
  it("publishes the payer, the per-call fee and the minimum bond", () => {
    expect(rig(0n).sessions.config()).toMatchObject({ payer: PAYER, callFeeLamports: 10, minBondLamports: 100 });
  });
  it("a creator with a real bond at the minimum is covered by the payer", async () => {
    const r = rig(100n);
    const s = await r.sessions.start(signed(r.w, "start_stream", { stream: STREAM }));
    await open(r, s.streamKey);
    expect(r.opened).toHaveLength(1);
    expect(r.budget.snapshot().lamports).toBe(10);
  });
  it("an unbonded creator (even with a huge Play bond) is refused until it prepays; then it is served from its own credit and the payer's day is untouched", async () => {
    const r = rig(99n, { feeTx1: [{ from: "someone-else", to: PAYER, lamports: 999 }] });
    const s = await r.sessions.start(signed(r.w, "start_stream", { stream: STREAM }));
    await expect(Promise.resolve().then(() => open(r, s.streamKey))).rejects.toThrow(/credit_required.*no bond/);
    expect(r.opened).toHaveLength(0);
    // a transfer that is not from this wallet to the payer, an unknown transaction, and a made-up signature credit nothing
    const sigA = "1".repeat(64), sigB = "2".repeat(64), sigC = "3".repeat(64);
    const rr = rig(0n, { [sigA]: [{ from: "someone-else", to: PAYER, lamports: 999 }], [sigC]: [] });
    const rs = await rr.sessions.start(signed(rr.w, "start_stream", { stream: STREAM }));
    await expect(rr.sessions.addCredit(signed(rr.w, "add_credit", { feeTx: sigA }))).rejects.toThrow(/did not send lamports from your wallet/);
    await expect(rr.sessions.addCredit(signed(rr.w, "add_credit", { feeTx: sigB }))).rejects.toThrow(/not found/);
    await expect(rr.sessions.addCredit(signed(rr.w, "add_credit", { feeTx: sigC }))).rejects.toThrow(/did not send lamports/);
    // the real prepayment (the transfers fixture is keyed by signature; build it with this wallet's address)
    const good = "4".repeat(64);
    const r2 = rig(0n); const t2 = { [good]: [{ from: r2.w.address, to: PAYER, lamports: 25 }] };
    const r3 = rig(0n, t2);
    const s3 = await r3.sessions.start(signed(r3.w, "start_stream", { stream: STREAM }));
    // transfers are keyed to r3's wallet only after r3 exists: rebuild the fixture with r3's address
    (r3.sessions as unknown as { o: { chain: { readTransfers: (s: string) => Promise<unknown> } } }).o.chain.readTransfers = async (sig) => (sig === good ? [{ ok: true, from: r3.w.address, to: PAYER, lamports: 25, blockTime: Math.floor(Date.now() / 1000) }] : null);
    expect(await r3.sessions.addCredit(signed(r3.w, "add_credit", { feeTx: good }))).toMatchObject({ credit: 25 });
    await expect(r3.sessions.addCredit(signed(r3.w, "add_credit", { feeTx: good }))).rejects.toThrow(/already credited/);
    await open(r3, s3.streamKey); await Promise.resolve().then(() => open(r3, s3.streamKey));
    expect(r3.opened).toHaveLength(2);
    await expect(Promise.resolve().then(() => open(r3, s3.streamKey))).rejects.toThrow(/credit_required/);
    expect(r3.budget.snapshot().lamports).toBe(0); // the payer's day was never touched
    void rs;
  });
});

describe("ZR5 L3: the fee-transaction ledger never forgets a signature that could still be credited", () => {
  it("keeps every signature across a restart (no 5000 cut), and refuses a transfer older than the horizon by its on-chain time", () => {
    let t = Date.UTC(2026, 0, 1, 12);
    const file = join(tmp(), "budget.json");
    const nowS = () => Math.floor(t / 1000);
    const a = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    a.addCredit("w", 7, "FIRST", nowS());
    for (let i = 0; i < 5200; i++) a.addCredit(`w${i % 10}`, 1, `sig-${i}`, nowS()); // far more than the old 5000-entry cut
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    expect(() => b.addCredit("w", 7, "FIRST", nowS())).toThrow(/already credited/); // the oldest is still remembered after the restart
    // a transfer older than the horizon (30 days) cannot be credited at all, whether or not it is in the list
    expect(() => b.addCredit("w", 7, "OLD", nowS() - 31 * 86_400)).toThrow(/older than 30 days/);
    expect(() => b.addCredit("w", 7, "NOTIME", null)).toThrow(/no block time/);
    // entries leave the list by AGE only: once FIRST is older than the horizon it is refused by age instead
    t += 31 * 86_400_000;
    const c = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    expect(() => c.addCredit("w", 7, "FIRST", nowS() - 31 * 86_400)).toThrow(/older than 30 days/);
    c.addCredit("w", 1, "FRESH", nowS()); // any save rewrites the list
    expect(JSON.parse(readFileSync(file, "utf8")).usedFeeTxs.FIRST).toBeUndefined(); // pruned, safely: its transfer can no longer be credited
  });
  it("a ledger written by the first format (a bare list) is read and its signatures stay remembered", () => {
    const file = join(tmp(), "budget.json");
    writeFileSync(file, JSON.stringify({ day: new Date().toISOString().slice(0, 10), lamports: 0, wallets: {}, alerted: false, credits: { w: 5 }, usedFeeTxs: ["LEGACY"] }));
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file });
    expect(b.creditOf("w")).toBe(5);
    expect(() => b.addCredit("w", 1, "LEGACY", Math.floor(Date.now() / 1000))).toThrow(/already credited/);
  });
});

describe("ZR5 L4: bonded sybils cannot exhaust the day: the allowance follows the bond, and an honest creator falls back to prepaid credit", () => {
  it("a bonded wallet spends at most bondMultiple x its bond a day, so burning the payer's day takes locked stake of twice its size", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 10, walletShare: 0.2, bondMultiple: 0.5 });
    let n = 0; for (;;) { try { b.charge("sybil-0", "bonded", 100); n++; } catch { break; } }
    expect(n).toBe(5); // 100 lamports of bond buys 50 lamports of the day = 5 calls (the plain share would have allowed 20)
    // five bonded sybils at the minimum bond burn 250 of the 1000-lamport day, not all of it
    for (let i = 1; i < 5; i++) for (let k = 0; k < 20; k++) { try { b.charge(`sybil-${i}`, "bonded", 100); } catch { break; } }
    expect(b.snapshot().lamports).toBe(250);
    // a creator that staked more gets a proportionally larger allowance, still bounded by walletShare
    let big = 0; for (;;) { try { b.charge("whale", "bonded", 10_000); big++; } catch { break; } }
    expect(big).toBe(20); // 0.2 x 1000 / 10
  });
  it("a bonded creator whose allowance or whose day is used up is not locked out: it spends its own prepaid credit, else is told to prepay (credit_required)", () => {
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, walletShare: 1 });
    for (let i = 0; i < 10; i++) expect(b.charge(`w${i}`, "bonded")).toBe("bonded"); // the whole day is spent
    expect(() => b.charge("honest", "bonded")).toThrow(/credit_required.*spending limit/);
    try { b.charge("honest", "bonded"); } catch (e) { expect((e as { code?: string }).code).toBe("credit_required"); }
    b.addCredit("honest", 25, "tx-honest", Math.floor(Date.now() / 1000));
    expect(b.charge("honest", "bonded")).toBe("credit"); // fell back
    expect(b.snapshot().lamports).toBe(100); // the payer's day did not move
    b.refund("honest", "credit");
    expect(b.creditOf("honest")).toBe(25);
  });
});

describe("ZR5 L9: a repeated open_call of a registered call burns no further credit", () => {
  const A = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
  const STREAM = A(10), CALL = A(11), CREATOR = A(12), PAYER = A(13);
  it("the first open debits one call; a retry (even racing) is answered without a debit, and a failed registration is refunded", async () => {
    const w = wallet(); const registered = new Set<string>(); let opens = 0;
    const budget = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 10 });
    budget.addCredit(w.address, 100, "pre", Math.floor(Date.now() / 1000));
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40300, ports: 2 }),
      worker: { startStream: () => undefined, stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), hasCall: (id: string) => registered.has(id), openCall: (c: { callId: string }) => { if (!registered.has(c.callId)) opens++; registered.add(c.callId); return { ok: true }; } } as never,
      feedKeys: ["Feed"], coreProgram: address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"),
      budget, minBondLamports: 1000, payerAddress: PAYER, callFeeLamports: 10,
      chain: {
        readStream: async () => ({ authority: w.address, operator: A(0), creator: CREATOR, mode: 0, isHouse: false }),
        readCreator: async () => ({ authority: w.address, feedKey: "Feed", bond: { play: 0n, real: 0n } }), // unbonded: pays from its credit
        readCall: async (id: string) => (id === A(99) ? null : { stream: STREAM, openedAt: 1000, lockAt: 1012, watchStartsAt: 1012, watchEndsAt: 1042, outcome: 0 }),
      },
    });
    const s = await sessions.start(signed(w, "start_stream", { stream: STREAM }));
    const open = (id = CALL) => sessions.openCall(signed(w, "open_call", { streamKey: s.streamKey, callId: id }));
    await Promise.all([open(), open()]); // two requests racing for one new call: one registration, one debit
    expect(opens).toBe(1);
    expect(budget.creditOf(w.address)).toBe(90);
    await open(); await open(); // client retries of a registered call
    expect(budget.creditOf(w.address)).toBe(90);
    expect(opens).toBe(1);
    // a call that cannot be registered (not on chain) is refunded
    await expect(open(A(99))).rejects.toThrow(/does not exist on chain/);
    expect(budget.creditOf(w.address)).toBe(90);
    // another call debits once more
    await open(A(14));
    expect(budget.creditOf(w.address)).toBe(80);
  });
});

describe("creator path: Play creators and idle sessions", () => {
  const A = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
  const STREAM = A(10), CALL = A(11), CREATOR = A(12), PAYER = A(13);
  function rig(o: { minBond: number; coverPlay?: boolean; play?: bigint }) {
    const w = wallet(); const opened: unknown[] = [];
    let t = Date.now();
    const budget = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 10 });
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40300, ports: 2 }),
      worker: { startStream: () => undefined, stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), openCall: (c: unknown) => { opened.push(c); return { ok: true }; } } as never,
      feedKeys: ["Feed"], coreProgram: address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"), now: () => t,
      budget, minBondLamports: o.minBond, coverPlayBonds: o.coverPlay, payerAddress: PAYER, callFeeLamports: 10,
      chain: {
        readStream: async () => ({ authority: w.address, operator: A(0), creator: CREATOR, mode: 0, isHouse: false }),
        readCreator: async () => ({ authority: w.address, feedKey: "Feed", bond: { play: o.play ?? 0n, real: 0n } }),
        readCall: async () => ({ stream: STREAM, openedAt: 1000, lockAt: 1012, watchStartsAt: 1012, watchEndsAt: 1042, outcome: 0 }),
      },
    });
    return { w, sessions, opened, advance: (ms: number) => { t += ms; } };
  }
  const open = (r: ReturnType<typeof rig>, key: string) => r.sessions.openCall(signed(r.w, "open_call", { streamKey: key, callId: CALL }));
  it("with no minimum bond the payer covers a Play creator (real bond 0) despite the bond-weighted allowance", async () => {
    const r = rig({ minBond: 0 });
    const s = await r.sessions.start(signed(r.w, "start_stream", { stream: STREAM }));
    await open(r, s.streamKey);
    expect(r.opened).toHaveLength(1);
  });
  it("with coverPlayBonds a posted Play bond counts as stake", async () => {
    const r = rig({ minBond: 100, coverPlay: true, play: 5n });
    const s = await r.sessions.start(signed(r.w, "start_stream", { stream: STREAM }));
    await open(r, s.streamKey);
    expect(r.opened).toHaveLength(1);
  });
  it("a session that never got a frame is closed after 3 minutes", async () => {
    const r = rig({ minBond: 0 });
    await r.sessions.start(signed(r.w, "start_stream", { stream: STREAM }));
    r.advance(2 * 60_000);
    expect(await r.sessions.sweep()).toBe(0);
    r.advance(90_000);
    expect(await r.sessions.sweep()).toBe(1);
  });
});
