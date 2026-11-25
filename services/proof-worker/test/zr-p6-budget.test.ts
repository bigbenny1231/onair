import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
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
    b.addCredit("play-creator", 25, "feeTx1");
    b.charge("play-creator", "credit"); b.charge("play-creator", "credit");
    expect(() => b.charge("play-creator", "credit")).toThrow(/credit_required/);
    expect(b.creditOf("play-creator")).toBe(5);
    expect(b.snapshot().lamports).toBe(10); // only the bonded call hit the day
  });
  it("a fee transaction counts once, a refund returns the very credit it took, and credits survive a restart and the UTC midnight", () => {
    let t = Date.UTC(2026, 0, 1, 23);
    const file = join(tmp(), "budget.json");
    const a = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    a.addCredit("w", 30, "sigA");
    expect(() => a.addCredit("w", 30, "sigA")).toThrow(/already credited/);
    a.charge("w", "credit");
    a.refund("w", "credit");
    expect(a.creditOf("w")).toBe(30);
    t += 3_600_000 * 2; // next UTC day
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 10, file, now: () => t });
    expect(b.creditOf("w")).toBe(30);
    expect(() => b.addCredit("w", 30, "sigA")).toThrow(/already credited/); // the used transaction list survives too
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
        readTransfers: async (sig: string) => (transfers[sig] ?? null)?.map((t) => ({ ok: true, ...t, blockTime: 1 })) ?? null,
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
    (r3.sessions as unknown as { o: { chain: { readTransfers: (s: string) => Promise<unknown> } } }).o.chain.readTransfers = async (sig) => (sig === good ? [{ ok: true, from: r3.w.address, to: PAYER, lamports: 25, blockTime: 1 }] : null);
    expect(await r3.sessions.addCredit(signed(r3.w, "add_credit", { feeTx: good }))).toMatchObject({ credit: 25 });
    await expect(r3.sessions.addCredit(signed(r3.w, "add_credit", { feeTx: good }))).rejects.toThrow(/already credited/);
    await open(r3, s3.streamKey); await Promise.resolve().then(() => open(r3, s3.streamKey));
    expect(r3.opened).toHaveLength(2);
    await expect(Promise.resolve().then(() => open(r3, s3.streamKey))).rejects.toThrow(/credit_required/);
    expect(r3.budget.snapshot().lamports).toBe(0); // the payer's day was never touched
    void rs;
  });
});
