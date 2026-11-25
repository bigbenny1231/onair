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
  it("refuses past the daily lamport budget, alerts at 80%, and starts the next UTC day fresh", () => {
    let t = Date.UTC(2026, 0, 1, 12); const alerts: string[] = [];
    const b = new PayerBudget({ dailyLamports: 10, perWalletCalls: 0, lamportsPerCall: 1, now: () => t, alert: (m) => alerts.push(m) });
    for (let i = 0; i < 7; i++) b.charge("w", "bonded");
    expect(alerts).toHaveLength(0);
    b.charge("w", "bonded"); b.charge("x", "bonded");
    expect(alerts).toHaveLength(1);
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

describe("P6-15 judge: throwaway creator wallets cannot exhaust the payer's day", () => {
  it("free-to-make (open) wallets share 60% of the day and one of them 40%; bonded creators keep the rest", () => {
    const b = new PayerBudget({ dailyLamports: 100, perWalletCalls: 0, lamportsPerCall: 1 });
    for (let i = 0; i < 40; i++) b.charge("wallet-a");
    expect(() => b.charge("wallet-a")).toThrow(/this wallet used its share/);
    for (let i = 0; i < 20; i++) b.charge(`sybil-${i}`);        // 60 open calls in total
    expect(() => b.charge("sybil-new")).toThrow(/new creators is used up/);
    for (let i = 0; i < 40; i++) b.charge("real-creator", "bonded"); // the reserved 40% is still there
    expect(() => b.charge("real-creator", "bonded")).toThrow(/spending limit/);
  });
  it("a refused or failed call gives its share back", () => {
    const b = new PayerBudget({ dailyLamports: 10, perWalletCalls: 0, lamportsPerCall: 1 });
    for (let i = 0; i < 4; i++) b.charge("w");
    expect(() => b.charge("w")).toThrow();
    b.refund("w");
    b.charge("w");
  });
});
