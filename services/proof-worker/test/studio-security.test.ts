import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { address, getAddressDecoder } from "@solana/kit";
import type { ChainReader } from "../src/chain/calls.js";
import { rtmpIngress, STUDIO_DOMAIN, StudioSessions, verifyStudioRequest, ReplayGuard } from "../src/studio.js";
import { FeedKeyDeriver } from "../src/feedkey.js";
import { tmp } from "./helpers.js";

const CORE = address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79");
const A = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { address: getAddressDecoder().decode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url")) as string, privateKey };
}
function signed(w: { address: string; privateKey: KeyObject }, action: string, payload: unknown, o: { aud?: string; ts?: number } = {}) {
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, ...(o.aud ? { aud: o.aud } : {}), authority: w.address, ts: o.ts ?? Math.floor(Date.now() / 1000), payload });
  return { message, signature: sign(null, Buffer.from(message), w.privateKey).toString("hex") };
}

describe("OFF-PROOF-BRIDGE-14 audience and persistent replay guard", () => {
  it("refuses a request signed for another worker and survives a restart", () => {
    const w = wallet(); const now = Math.floor(Date.now() / 1000);
    expect(() => verifyStudioRequest(signed(w, "stop_stream", {}), "stop_stream", now, new ReplayGuard(), 300, "https://a.example")).toThrow(/another worker/);
    expect(() => verifyStudioRequest(signed(w, "stop_stream", {}, { aud: "https://b.example" }), "stop_stream", now, new ReplayGuard(), 300, "https://a.example")).toThrow(/another worker/);
    const file = join(tmp(), "replay.log");
    const req = signed(w, "stop_stream", {}, { aud: "https://a.example" });
    expect(verifyStudioRequest(req, "stop_stream", now, new ReplayGuard(300, file), 300, "https://a.example").authority).toBe(w.address);
    expect(() => verifyStudioRequest(req, "stop_stream", now, new ReplayGuard(300, file), 300, "https://a.example")).toThrow(/already used/);
  });
});

function setup(chain: ChainReader | undefined, extra: Partial<ConstructorParameters<typeof StudioSessions>[0]> = {}) {
  const opened: unknown[] = []; const started: unknown[] = []; let t = Date.now();
  const sessions = new StudioSessions({
    ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40000, ports: 2 }),
    worker: { startStream: (s) => started.push(s), stopStream: async () => true, streamInfo: () => ({ running: true, frames: 0, lastFrameAt: null, error: null }), openCall: (c) => { opened.push(c); return c; } },
    feedKeys: ["Feed"], coreProgram: CORE, chain, now: () => t, ...extra,
  });
  return { sessions, opened, started, advance: (ms: number) => { t += ms; } };
}

describe("OFF-PROOF-BRIDGE-8/9 Studio sessions are bound to the chain", () => {
  const w = wallet(); const other = wallet();
  const STREAM = A(10); const CALL = A(11); const CREATOR = A(12);
  const chain = (over: { authority?: string; callStream?: string; outcome?: number; feedKey?: string; isHouse?: boolean } = {}): ChainReader => ({
    readStream: async (a) => (a === STREAM ? { authority: over.authority ?? w.address, operator: A(0), creator: CREATOR, mode: 0, isHouse: over.isHouse ?? false } : null),
    readCreator: async () => ({ authority: w.address, feedKey: over.feedKey ?? "Feed", bond: { play: 0n, real: 0n } }),
    readCall: async (a) => (a === CALL ? { stream: over.callStream ?? STREAM, openedAt: 1000, lockAt: 1012, watchStartsAt: 1012, watchEndsAt: 1042, outcome: over.outcome ?? 0 } : null),
  });
  const now = () => Math.floor(Date.now() / 1000);
  void now;

  it("takes the call window from the chain for the signer's own stream", async () => {
    const { sessions, opened, started } = setup(chain());
    const s = await sessions.start(signed(w, "start_stream", { stream: STREAM }));
    expect(started[0]).toMatchObject({ creator: CREATOR });
    await sessions.openCall(signed(w, "open_call", { streamKey: s.streamKey, callId: CALL, openAt: 5, lockAt: 6, watchEndsAt: 7 }));
    expect(opened[0]).toMatchObject({ callId: CALL, openAt: 1_000_000, lockAt: 1_012_000, watchEndsAt: 1_042_000, verified: true });
  });
  it("refuses another wallet's stream, a house stream, a foreign feed key and an unknown stream", async () => {
    await expect(setup(chain({ authority: other.address })).sessions.start(signed(w, "start_stream", { stream: STREAM }))).rejects.toThrow(/does not belong/);
    await expect(setup(chain({ isHouse: true })).sessions.start(signed(w, "start_stream", { stream: STREAM }))).rejects.toThrow(/house/);
    await expect(setup(chain({ feedKey: "Other" })).sessions.start(signed(w, "start_stream", { stream: STREAM }))).rejects.toThrow(/feed key/);
    await expect(setup(chain()).sessions.start(signed(w, "start_stream", { stream: A(99) }))).rejects.toThrow(/does not exist/);
  });
  it("accepts the feed key derived for the creator's own authority, not one derived for another wallet", async () => {
    const deriver = new FeedKeyDeriver(Uint8Array.from({ length: 32 }, (_, i) => i + 7));
    const mine = await deriver.addressFor(w.address);
    const theirs = await deriver.addressFor(other.address);
    const s = await setup(chain({ feedKey: mine }), { feedDeriver: deriver }).sessions.start(signed(w, "start_stream", { stream: STREAM }));
    expect(s.streamKey).toBeTruthy();
    await expect(setup(chain({ feedKey: theirs }), { feedDeriver: deriver }).sessions.start(signed(w, "start_stream", { stream: STREAM }))).rejects.toThrow(/feed key/);
  });
  it("refuses a call of another stream, a settled call and an unknown call", async () => {
    for (const [c, re] of [[chain({ callStream: A(50) }), /another stream/], [chain({ outcome: 1 }), /settled/]] as const) {
      const { sessions } = setup(c);
      const s = await sessions.start(signed(w, "start_stream", { stream: STREAM }));
      await expect(sessions.openCall(signed(w, "open_call", { streamKey: s.streamKey, callId: CALL }))).rejects.toThrow(re);
    }
    const { sessions } = setup(chain());
    const s = await sessions.start(signed(w, "start_stream", { stream: STREAM }));
    await expect(sessions.openCall(signed(w, "open_call", { streamKey: s.streamKey, callId: A(77) }))).rejects.toThrow(/does not exist/);
  });
  it("rate limits a wallet and closes idle sessions, freeing the port", async () => {
    const { sessions, advance } = setup(undefined, { limits: { minStartIntervalMs: 10_000, idleMs: 60_000 } });
    const s1 = await sessions.start(signed(w, "start_stream", { stream: STREAM }));
    await expect(sessions.start(signed(w, "start_stream", { stream: STREAM, n: 2 }))).rejects.toThrow(/once every few seconds/);
    advance(120_000);
    expect(await sessions.sweep()).toBe(1);
    expect(sessions.info(s1.streamKey)).toBeUndefined();
    await sessions.start(signed(other, "start_stream", { stream: STREAM }));
    await sessions.start(signed(wallet(), "start_stream", { stream: STREAM }));
  });
});
