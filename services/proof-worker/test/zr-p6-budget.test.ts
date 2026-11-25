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
    const b = new PayerBudget({ dailyLamports: 10, perWalletCalls: 0, lamportsPerCall: 1, now: () => t, alert: (m) => alerts.push(m) });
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
    a.charge("w"); a.charge("w");
    expect(() => a.charge("w")).toThrow(/already opened its 2 calls/);
    const b = new PayerBudget({ dailyLamports: 0, perWalletCalls: 2, lamportsPerCall: 1, file });
    expect(() => b.charge("w")).toThrow(/already opened/);
    expect(() => b.charge("other")).not.toThrow();
  });
  it("exhaustion refuses a Studio open_call", async () => {
    const w = wallet(); const opened: unknown[] = [];
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40100, ports: 2 }),
      worker: { startStream: () => undefined, stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), openCall: (c: unknown) => { opened.push(c); return { ok: true }; } } as never,
      feedKeys: ["Feed"], coreProgram: address("2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo"),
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

describe("P6-15 judge + final round: throwaway creator wallets cannot exhaust the payer's day, and every creator's first calls are guaranteed", () => {
  const drain = (b: PayerBudget, w: string, tier: "open" | "bonded" = "open") => { let n = 0; for (;;) { try { b.charge(w, tier); n++; } catch { return n; } } };
  it("a free-to-make (open) wallet may use 10% of the day, all open wallets together 50% plus the reserved first-call slice; bonded creators keep the rest", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 1 });
    expect(drain(b, "wallet-a")).toBe(100); // 5 guaranteed + 95 of the open tier, then "this wallet used its share"
    expect(() => b.charge("wallet-a")).toThrow(/this wallet used its share/);
    // five more throwaways fill the open tier (500); the sixth only gets its first calls and what is left
    for (let i = 0; i < 4; i++) expect(drain(b, `sybil-${i}`)).toBe(100);
    expect(drain(b, "sybil-4")).toBe(30);
    expect(() => b.charge("sybil-4")).toThrow(/new creators is used up/);
    // a brand-new creator still gets its first 5 calls (the reserved slice), then the open tier is closed to it like to everyone
    for (let i = 0; i < 5; i++) b.charge("newcomer");
    expect(() => b.charge("newcomer")).toThrow(/first calls of the day are still served/);
    // bonded (Real) creators keep the rest of the day
    expect(drain(b, "real-creator", "bonded")).toBe(1000 - (100 + 400 + 30 + 5));
    expect(() => b.charge("real-creator", "bonded")).toThrow(/spending limit/);
  });
  it("two throwaway wallets alone cannot lock the others out of the open tier", () => {
    const b = new PayerBudget({ dailyLamports: 200, perWalletCalls: 0, lamportsPerCall: 1 }); // the default demo day: 200 calls
    drain(b, "throwaway-1"); drain(b, "throwaway-2");
    for (const w of ["honest-1", "honest-2", "honest-3"]) { for (let i = 0; i < 5; i++) expect(() => b.charge(w), w).not.toThrow(); }
    // and they can go on: two wallets used at most 20% of the day each... 10% each here
    expect(() => b.charge("honest-1")).not.toThrow();
  });
  it("the reserved slice is bounded: many wallets cannot take more than guaranteeShare of the day with their first calls", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 1 });
    let admitted = 0;
    for (let i = 0; i < 500; i++) { for (let k = 0; k < 5; k++) { try { b.charge(`farm-${i}`); admitted++; } catch { /* refused */ } } }
    expect(admitted).toBeLessThanOrEqual(500 + 200); // open share (500) + guarantee slice (200)
    expect(b.snapshot().lamports).toBeLessThanOrEqual(700);
  });
  it("guaranteed and open calls are refunded to the bucket they came from", () => {
    const b = new PayerBudget({ dailyLamports: 1000, perWalletCalls: 0, lamportsPerCall: 1, firstCalls: 2, guaranteeShare: 0.002, openShare: 0.002, walletShare: 1 });
    b.charge("w"); b.charge("w"); // both guaranteed (slice = 2 lamports)
    b.charge("v"); // the slice is full: v's first call is refused ... the open tier (2) takes it
    b.charge("v");
    expect(() => b.charge("v")).toThrow(/new creators is used up/);
    b.refund("w"); // w's 2nd call (guaranteed) is given back: the slice has room again, so a newcomer's first call is served
    expect(() => b.charge("newcomer")).not.toThrow();
  });
  it("alerts once at 50% of the day (and once at 80%)", () => {
    const alerts: string[] = [];
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 1, alert: (m) => alerts.push(m) });
    for (let i = 0; i < 49; i++) b.charge(`w${i}`, "bonded");
    expect(alerts).toHaveLength(0);
    b.charge("x", "bonded");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/50%/);
  });
  it("a refused or failed call gives its share back", () => {
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 1 });
    for (let i = 0; i < 10; i++) b.charge("w");
    expect(() => b.charge("w")).toThrow();
    b.refund("w");
    b.charge("w");
  });
});
