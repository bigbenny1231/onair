/** Relay clients (house feed → UI ticks, chat sign-in) and the Solana HouseService fallback and replay check. */
import { describe, expect, it, vi } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { encodeCheckpoint, merkleRoot, digest, signerFromSeed, bytesToHex, sha256 } from "../../../packages/house-sim/src/index.ts";
import type { HouseService } from "../services/contracts";
import type { BotballTick, ChessTick, CoachCard, HouseTick, ShowTick } from "../types";
import { solanaHouse } from "./house";
import { Indexer } from "./indexer";
import type { ChainPort } from "./port";
import { botballTick, ChatClient, chatAuthMessage, coachCards, fenBoard, HouseFeed, sha256Hex } from "./relay";

const flush = () => new Promise((r) => setTimeout(r, 20));

describe("house feed: only rooms on screen count as watched", () => {
  class FakeWs {
    static last: FakeWs | undefined;
    readyState = 0; sent: string[] = [];
    onopen?: () => void; onmessage?: (m: { data: string }) => void; onclose?: () => void; onerror?: () => void;
    constructor(readonly url: string) { FakeWs.last = this; }
    send(s: string) { this.sent.push(s); }
    close() { this.readyState = 3; }
    openNow() { this.readyState = 1; this.onopen?.(); }
  }
  const subs = (ws: FakeWs) => ws.sent.map((s) => JSON.parse(s) as { type: string; channels: string[] }).filter((m) => m.type === "sub").map((m) => m.channels);

  it("asks the relay for the watched channels on open and as rooms come and go, and for none once every room is left", () => {
    let t = 0;
    const feed = new HouseFeed("https://relay.test", FakeWs as unknown as typeof WebSocket, () => t);
    const offTick = feed.subscribeTicks("botball", () => undefined);
    const offCoach = feed.subscribeCoaches("botball", () => undefined);
    const ws = FakeWs.last!;
    expect(ws.url).toBe("wss://relay.test/house");
    ws.openNow();
    expect(subs(ws)).toEqual([["botball"]]);
    const offChess = feed.subscribeTicks("engine-room", () => undefined);
    expect(subs(ws).at(-1)).toEqual(["botball", "engine-room"]);
    offTick();
    expect(subs(ws).length).toBe(2); // botball still has its coach subscriber
    offCoach(); offCoach(); // a second call changes nothing
    expect(subs(ws).at(-1)).toEqual(["engine-room"]);
    offChess();
    expect(subs(ws).at(-1)).toEqual([]);
    expect(feed.wanted()).toEqual([]);
  });

  it("counts as live for 6 s while connecting, then offline until a message arrives", () => {
    let t = 1000;
    const feed = new HouseFeed("https://relay.test", FakeWs as unknown as typeof WebSocket, () => t);
    feed.subscribeTicks("hilo", () => undefined);
    expect(feed.live()).toBe(true);
    t += 5_900; expect(feed.live()).toBe(true);
    t += 200; expect(feed.live()).toBe(false);
    feed.onMessage(JSON.stringify({ type: "batch", events: [] }));
    expect(feed.live()).toBe(true);
    t += 4_100; expect(feed.live()).toBe(false);
  });
});

describe("house feed mapping", () => {
  it("maps Botball frames from arena metres to the pitch (red attacks +x, y flipped)", () => {
    const t = botballTick({ tick: 9, ball: { x: 20, y: 12, a: 0 }, cars: [{ x: -20, y: -12, a: 1 }, { x: 0, y: 0, a: 0 }, { x: 10, y: 6, a: -1 }, { x: 0, y: 0, a: 0 }], score: [2, 1] });
    expect(t.ball).toEqual([1, 0]);
    expect(t.cars[0]).toEqual({ team: "red", x: 0, y: 1, a: -1 });
    expect(t.cars[2]).toMatchObject({ team: "blue", x: 0.75, y: 0.25, a: 1 });
    expect(t.score).toEqual({ red: 2, blue: 1 });
  });
  it("reads a FEN board a8 first and names coach cards", () => {
    const b = fenBoard("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1");
    expect(b[0]).toBe("r"); expect(b[36]).toBe("P"); expect(b[52]).toBe(""); expect(b[63]).toBe("R");
    expect(coachCards([{ team: 0, card: "park_the_bus", reason: "lead" }])).toEqual([{ team: "red", coach: "Coach Ember", card: "Park the bus", reason: "lead" }]);
  });

  it("turns relay batches into ticks, coach cards, question texts and verdicts", async () => {
    let t = 1000;
    const feed = new HouseFeed("", WebSocket, () => t);
    const ticks: HouseTick[] = []; const cards: CoachCard[][] = [];
    feed.subscribeTicks("botball", (x) => ticks.push(x));
    feed.subscribeTicks("engine-room", (x) => ticks.push(x));
    feed.subscribeTicks("hilo", (x) => ticks.push(x));
    feed.subscribeCoaches("botball", (c) => cards.push(c));
    const verdicts = vi.fn(); feed.verdicts.on(verdicts);
    expect(feed.live()).toBe(false);
    const q = "Does Red score in this window?";
    feed.onMessage(JSON.stringify({ type: "batch", t: 1, events: [
      { type: "phase", channel: "botball", phase: "open", windowId: 1, question: { id: 3, text: q } },
      { type: "coach", channel: "botball", windowId: 1, picks: [{ team: 0, card: "press", reason: "r", source: "ai" }, { team: 1, card: "counter", reason: "b", source: "ai" }] },
      { type: "frames", channel: "botball", frames: [{ tick: 1, ball: { x: 0, y: 0, a: 0 }, cars: [{ x: 0, y: 0, a: 0 }, { x: 0, y: 0, a: 0 }, { x: 0, y: 0, a: 0 }, { x: 0, y: 0, a: 0 }], score: [0, 0] }] },
      { type: "game", channel: "engine-room", kind: "game_start", white: "Claude", black: "Gemini", gameNo: 4 },
      { type: "ply", channel: "engine-room", ply: { uci: "e2e4", evalAfter: 31, color: "w" }, fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1" },
      { type: "hilo", channel: "hilo", windowId: 2, question: { kind: "higher", text: "Is Denver bigger than 700,000?", item: "Denver", reference: { name: "x", value: 700000, unit: "people" } } },
      { type: "verdict", channel: "hilo", windowId: 2, outcome: "YES", call: "CallHilo" },
    ] }));
    expect(feed.live()).toBe(true);
    expect((ticks.find((x) => x.kind === "botball") as BotballTick).ball).toEqual([0.5, 0.5]);
    const chess = ticks.filter((x) => x.kind === "chess").at(-1) as ChessTick;
    expect(chess).toMatchObject({ white: "Claude", black: "Gemini", evalCp: 31, moveNo: 1, lastMove: [52, 36] });
    const show = ticks.filter((x) => x.kind === "show").at(-1) as ShowTick;
    expect(show).toMatchObject({ prompt: "Is Denver bigger than 700,000?", value: "700,000 people", revealed: "YES", chain: 1 });
    expect(cards.at(-1)!.map((c) => c.card)).toEqual(["Press", "Counter"]);
    expect(verdicts).toHaveBeenCalledWith(expect.objectContaining({ channel: "hilo", call: "CallHilo", outcome: "YES" }));
    await flush();
    expect(feed.questions.get(await sha256Hex(q))).toBe(q);
    t += 5000;
    expect(feed.live()).toBe(false);
  });
});

class FakeWS {
  static last: FakeWS;
  sent: Record<string, unknown>[] = [];
  onopen?: () => void; onmessage?: (m: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  constructor(readonly url: string) { FakeWS.last = this; }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.onclose?.(); }
  push(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
}

describe("chat client", () => {
  it("joins on subscribe, signs the relay nonce once, then posts; maps lines, badges and errors", async () => {
    const wallet = "Wa11et1111111111111111111111111111111111111";
    const signMessage = vi.fn(async (m: Uint8Array) => new Uint8Array(64).fill(m.length % 251));
    const chat = new ChatClient("http://relay", { wallet: () => wallet, connect: async () => wallet, signMessage }, FakeWS as unknown as typeof WebSocket);
    const got: import("../services/contracts").ChatMsg[] = [];
    const off = chat.subscribe("botball", (m) => got.push(m));
    const ws = FakeWS.last;
    expect(ws.url).toBe("ws://relay/chat");
    ws.push({ type: "hello", nonce: "ab".repeat(32), auth: "ONAIR/CHAT/AUTH/v1", maxLen: 280 });
    expect(ws.sent[0]).toEqual({ type: "join", room: "botball" });
    await chat.send("botball", "go red");
    expect(signMessage).toHaveBeenCalledWith(new TextEncoder().encode(chatAuthMessage(wallet, "ab".repeat(32), "ws://relay")));
    expect(ws.sent[1]).toMatchObject({ type: "auth", wallet });
    expect(ws.sent[2]).toMatchObject({ type: "msg", room: "botball", text: "go red" });
    ws.push({ type: "authed", wallet, nonce: "cd".repeat(32) });
    await chat.send("botball", "again");
    expect(signMessage).toHaveBeenCalledTimes(1);
    ws.push({ type: "msg", room: "botball", id: "m1", wallet, who: "Wa11…1111", text: "go red", badges: { holder: true } });
    ws.push({ type: "msg", room: "botball", id: "m2", wallet: "Other", who: "Othe…ther", text: "hi", badges: null });
    ws.push({ type: "call", room: "botball", id: "c1", wallet: "Other", who: "Othe…ther", side: "YES", amount: 2.5, mode: "real", text: "YES 2.5 SOL" });
    ws.push({ type: "error", message: "slow down", code: "rate" });
    expect(got.map((m) => [m.who, m.kind, m.holder])).toEqual([["you", "msg", true], ["Othe…ther", "msg", false], ["Othe…ther", "msg", undefined], ["Onair", "system", undefined]]);
    // RT-E-13: the relay's "call" line is chat text only: no side, no amount, no call activity
    expect(got[2]).toMatchObject({ kind: "msg", text: "YES 2.5 SOL" });
    expect(got[2]).not.toHaveProperty("side");
    off();
  });
});

/* ---------------- HouseService on Solana ---------------- */

function baseHouse(): HouseService & { emit(t: HouseTick): void } {
  const subs = new Set<(t: HouseTick) => void>();
  return {
    emit: (t) => subs.forEach((cb) => cb(t)),
    subscribeTicks: (_s, cb) => { subs.add(cb); return () => subs.delete(cb); },
    coaches: () => [{ team: "red", coach: "Coach Ember", card: "Sim", reason: "local" }],
    subscribeCoaches: () => () => {},
    replay: async () => undefined,
    verify: async () => ({ ok: false, hash: "" }),
  };
}

describe("solana house service", () => {
  it("draws the relay feed while it is live; nothing (no local sim) while it is not", () => {
    let t = 0;
    const feed = new HouseFeed("", WebSocket, () => t);
    const base = baseHouse();
    const house = solanaHouse({ feed, base, port: {} as ChainPort, indexer: new Indexer(undefined), cluster: "localnet", resolve: () => undefined });
    const seen: string[] = [];
    house.subscribeTicks("botball", (x) => seen.push(x.kind === "botball" ? `t${x.t}` : x.kind));
    base.emit({ kind: "botball", t: -1, ball: [0, 0], cars: [], score: { red: 0, blue: 0 } });
    expect(seen).toEqual([]); // the simulated feed never stands in for the real one
    expect(house.coaches("botball")).toEqual([]);
    expect(house.online?.("botball")).toBe(false);
    feed.onMessage(JSON.stringify({ type: "batch", t: 1, events: [{ type: "frames", channel: "botball", frames: [{ tick: 7, ball: { x: 0, y: 0, a: 0 }, cars: [], score: [0, 0] }] }] }));
    base.emit({ kind: "botball", t: -2, ball: [0, 0], cars: [], score: { red: 0, blue: 0 } });
    expect(seen).toEqual(["t7"]);
    expect(house.online?.("botball")).toBe(true);
  });

  it("fetches the window's bundle and checks Engine Room checkpoints against the house key and the on-chain root", async () => {
    const signer = signerFromSeed(sha256(new TextEncoder().encode("relay-test-house-key")));
    const feedKeyHex = bytesToHex(signer.publicKey);
    const feedKeyB58 = getAddressDecoder().decode(signer.publicKey);
    let prev: Uint8Array = new Uint8Array(32);
    const checkpoints = [] as { tick: number; stateHash: string; prevDigest: string; sig: string }[];
    const digests: Uint8Array[] = [];
    for (let i = 1; i <= 3; i++) {
      const stateHash = sha256(new Uint8Array([i]));
      const msg = encodeCheckpoint({ channel: "engine-room", windowId: 5, tick: i * 20, stateHash, prevDigest: prev });
      checkpoints.push({ tick: i * 20, stateHash: bytesToHex(stateHash), prevDigest: bytesToHex(prev), sig: bytesToHex(signer.sign(msg)) });
      prev = digest(msg); digests.push(prev);
    }
    const root = bytesToHex(merkleRoot(digests));
    const bundle = { v: 1, channel: "engine-room", windowId: 5, feedKey: feedKeyHex, configRoot: "cc".repeat(32), open: { questionHash: "ab".repeat(32), lockAtMs: 1_800_000_012_000 }, drandChain: {}, drand: { round: 9, signature: "" }, checkpoints, verdict: { outcome: "YES", initialStateHash: "", finalStateHash: checkpoints[2]!.stateHash, checkpointRoot: root, sig: "" }, display: { pbp: [{ tick: 20, line: "e4" }], trust: "operator-trusted" } };
    const fetchFn = vi.fn(async (u: string) => (u === "http://relay/house/bundle/CallEng" ? new Response(JSON.stringify(bundle)) : new Response("{}", { status: 404 })));
    const port = { call: async () => ({ stream: "SEng", questionHash: "ab".repeat(32), lockAt: 1_800_000_012, openedAt: 1_800_000_000 }), stream: async () => ({ creator: "HouseCreator", isHouse: true }), feedKey: async (c: string) => (c === "HouseCreator" ? feedKeyB58 : undefined), verdict: async () => ({ evidenceRoot: root, outcome: 1 }), configCommit: async () => ({ hash: "cc".repeat(32), committedAt: 1_700_000_000 }) } as unknown as ChainPort;
    const indexer = new Indexer("http://ix", async (u) => (u.endsWith("/v1/creators/HouseCreator") ? { ok: true, status: 200, json: async () => ({ id: "HouseCreator", authority: "A", feedKey: feedKeyB58 }) } : { ok: false, status: 404, json: async () => ({}) }));
    const house = solanaHouse({ base: baseHouse(), relayUrl: "http://relay", port, indexer, cluster: "localnet", resolve: (id) => (id === "#5·SEng" ? { address: "CallEng", streamId: "engine-room" } : undefined), fetch: fetchFn as unknown as typeof fetch });
    const b = (await house.replay("#5·SEng"))!;
    expect(b).toMatchObject({ callId: "#5·SEng", streamId: "engine-room", drandRound: 9, checkpoints: checkpoints.map((c) => c.stateHash), events: [{ t: 20, what: "e4" }] });
    const r = await house.verify(b);
    expect(r.ok).toBe(true);
    expect(r.detail).toMatch(/Checked 3 signed checkpoints/);
    // P6-04 / P6-10: no engine here, so the label says signature chain; the bundle's trust label is passed on
    expect(r.method).toBe("signature chain");
    expect(b.trust).toBe("operator-trusted");
    // with a judge engine the window is re-played (here the fake bundle cannot pass the replay, but the method is the re-run)
    const withEngine = solanaHouse({ base: baseHouse(), relayUrl: "http://relay", port, indexer, cluster: "localnet", resolve: (id) => (id === "#5·SEng" ? { address: "CallEng", streamId: "engine-room" } : undefined), fetch: fetchFn as unknown as typeof fetch, engine: async () => ({} as never) });
    const b0 = (await withEngine.replay("#5·SEng"))!;
    const rr = await withEngine.verify(b0).catch(() => ({ ok: false, method: "re-run" as const }));
    expect(rr.ok).toBe(false);
    // a tampered checkpoint fails
    checkpoints[1]!.stateHash = "11".repeat(32);
    const b2 = (await house.replay("#5·SEng"))!;
    expect((await house.verify(b2)).ok).toBe(false);
    expect(await house.replay("#9·None")).toBeUndefined();
  });
});
