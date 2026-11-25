/** P6-06 (chat sign-in names the relay) and P6-24 (call activity in chat is what the chain says). */
import { describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { ChatMsg } from "../services/contracts";
import type { Mode } from "../types";
import { Indexer, type Catalog, type IxEvent } from "./indexer";
import type { CallView, ChainPort } from "./port";
import { ChatClient, chatAuthMessage, relayOrigin } from "./relay";
import { createSolanaServices } from "./services";

class FakeWS {
  static last: FakeWS;
  sent: Record<string, unknown>[] = [];
  onmessage?: (m: { data: string }) => void; onclose?: () => void; onerror?: () => void;
  constructor(readonly url: string) { FakeWS.last = this; }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.onclose?.(); }
  push(m: unknown) { this.onmessage?.({ data: JSON.stringify(m) }); }
}
const W = "Wa11et1111111111111111111111111111111111111";

describe("P6-06 the chat sign-in names the relay", () => {
  it("relayOrigin is the WebSocket origin of the relay URL: http becomes ws, https wss, path and slash dropped", () => {
    expect(relayOrigin("https://onair.example.com/relay/")).toBe("wss://onair.example.com");
    expect(relayOrigin("wss://onair.example.com:8443/x?y=1")).toBe("wss://onair.example.com:8443");
    expect(relayOrigin("http://127.0.0.1:8790")).toBe("ws://127.0.0.1:8790");
    expect(relayOrigin("not a url")).toBe("");
  });
  it("the signed text is the four lines of docs/build/SIGNED_MESSAGES.md section 8, with the origin of the relay URL it dialled", async () => {
    const signMessage = vi.fn(async () => new Uint8Array(64));
    const chat = new ChatClient("https://onair.example.com", { wallet: () => W, connect: async () => W, signMessage }, FakeWS as unknown as typeof WebSocket);
    chat.subscribe("room", () => undefined);
    FakeWS.last.push({ type: "hello", nonce: "ab".repeat(32), auth: "ONAIR/CHAT/AUTH/v1", origin: "wss://onair.example.com", maxLen: 280 });
    await chat.send("room", "hi");
    const signed = new TextDecoder().decode((signMessage.mock.calls[0] as unknown as [Uint8Array])[0]);
    expect(signed).toBe(`ONAIR/CHAT/AUTH/v1\nwallet: ${W}\nnonce: ${"ab".repeat(32)}\nrelay: wss://onair.example.com`);
    expect(signed).toBe(chatAuthMessage(W, "ab".repeat(32), "wss://onair.example.com"));
    expect(signed.split("\n")).toHaveLength(4);
  });
  it("a server that announces another origin than the one dialled is never signed for (a look-alike relay collects nothing)", async () => {
    const signMessage = vi.fn(async () => new Uint8Array(64));
    const chat = new ChatClient("wss://onair.example.com", { wallet: () => W, connect: async () => W, signMessage }, FakeWS as unknown as typeof WebSocket);
    const got: ChatMsg[] = [];
    chat.subscribe("room", (m) => got.push(m));
    FakeWS.last.push({ type: "hello", nonce: "ab".repeat(32), origin: "wss://evil.example" });
    await chat.send("room", "hi");
    expect(signMessage).not.toHaveBeenCalled();
    expect(got.at(-1)!.text).toMatch(/not the one this page is set up for/);
  });
});

describe("P6-24 call activity lines come from the chain", () => {
  const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [], perps: [], coins: [], vaults: [] };
  const T0 = 1_800_000_000;
  const ev = (sig: string, slot: number, call: string, owner: string, side: number, amount: string): IxEvent => ({ signature: sig, seq: 0, slot, block_time: T0, program: "onair_calls", name: "CallPlaced", data: { call, owner, side, amount } });
  async function setup(rowsAt: () => IxEvent[]) {
    const asked: string[] = [];
    const ix = new Indexer("http://ix", async (u) => { asked.push(u); return { ok: true, status: 200, json: async () => (u.includes("/v1/events") ? rowsAt() : []) }; });
    const call: CallView = { address: "Call0", stream: "SBot", index: 0, mode: "play", phase: 0, outcome: 0, questionHash: "00".repeat(32), openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 15, watchEndsAt: T0 + 45, drandRound: 0, yesPool: 0n, noPool: 0n, surviveSide: 0, riderPool: 0n };
    const port = {
      owner: () => "Me", onOwner: () => () => {}, nowSecs: () => T0, connect: async () => "Me",
      stream: async () => ({ address: "SBot", mode: "play" as Mode, isHouse: true, nextCall: 1, creator: "C" }), callAt: async () => ({ address: "Call0", view: call }), call: async () => call,
      balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true, onAccount: () => () => {}, canSignSilently: () => true,
    } as unknown as ChainPort;
    const chatSubs: ((m: ChatMsg) => void)[] = [];
    const chat = { subscribe: (_r: string, cb: (m: ChatMsg) => void) => { chatSubs.push(cb); return () => undefined; }, send: async () => undefined } as never;
    const api = createSolanaServices({ port, indexer: ix, catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", chat, now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
    // the stream's call is known to the app once it has been read
    await api.streams.list(); const unsub0 = api.streams.subscribeCall("botball", () => undefined); await new Promise((r) => setTimeout(r, 60)); unsub0();
    return { api, asked, chatSubs };
  }
  it("a CallPlaced event on this stream's call becomes one activity line; the first poll only marks the chain's place, and nothing is shown twice", async () => {
    let rows: IxEvent[] = [ev("s0", 10, "Call0", "Old", 1, "5000000")];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { api } = await setup(() => rows);
      const got: ChatMsg[] = [];
      const off = api.streams.subscribeChat("botball", (m) => got.push(m));
      await vi.advanceTimersByTimeAsync(10); await new Promise((r) => setTimeout(r, 20));
      expect(got.filter((m) => m.kind === "call")).toHaveLength(0); // history is not replayed
      rows = [ev("s2", 12, "Call0", "Other1111111111111111111111111111111111111", 2, "250000000"), ev("s1", 11, "Call0", "Me", 1, "100000000"), ev("s0", 10, "Call0", "Old", 1, "5000000"), ev("s3", 12, "SomeoneElsesCall", "X", 1, "9")];
      await vi.advanceTimersByTimeAsync(4000); await new Promise((r) => setTimeout(r, 20));
      const lines = got.filter((m) => m.kind === "call");
      expect(lines.map((m) => [m.who, m.side, m.amount, m.mode])).toEqual([["you", "YES", 100, "play"], ["Othe…111", "NO", 250, "play"]]);
      await vi.advanceTimersByTimeAsync(4000); await new Promise((r) => setTimeout(r, 20));
      expect(got.filter((m) => m.kind === "call")).toHaveLength(2);
      off();
    } finally { vi.useRealTimers(); }
  });
  it("with no indexer there is no call activity at all (the relay never supplies it)", async () => {
    const port = { owner: () => undefined, onOwner: () => () => {}, nowSecs: () => T0 } as unknown as ChainPort;
    const chat = { subscribe: () => () => undefined, send: async () => undefined } as never;
    const api = createSolanaServices({ port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", chat, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
    const off = api.streams.subscribeChat("botball", () => { throw new Error("no line expected"); });
    off();
  });
});

describe("P6-22 calls.place on a house channel with the feed down", () => {
  it("is refused at the service (not only by the closed call panel) and goes through once the feed is flowing; a creator stream is unaffected", async () => {
    const T = 1_800_000_000;
    const sha = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))), (b) => b.toString(16).padStart(2, "0")).join("");
    const { questions } = await import("../fixtures");
    const qh = await sha(questions.botball![0]!);
    const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [], perps: [], coins: [], vaults: [] };
    const call: CallView = { address: "SBot:c0", stream: "SBot", index: 0, mode: "play", phase: 0, outcome: 0, questionHash: qh, openedAt: T, lockAt: T + 12, watchStartsAt: T + 15, watchEndsAt: T + 45, drandRound: 0, yesPool: 0n, noPool: 0n, surviveSide: 0, riderPool: 0n };
    const placeCall = vi.fn(async () => ({ signature: "sig", events: [] }));
    const port = {
      owner: () => "Me", onOwner: () => () => {}, nowSecs: () => T, connect: async () => "Me", placeCall,
      stream: async (a: string) => ({ address: a, mode: "play" as Mode, isHouse: true, nextCall: 1, creator: "C" }),
      callAt: async () => ({ address: call.address, view: call }), call: async () => call,
      balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true, onAccount: () => () => {}, canSignSilently: () => true,
      feedKey: async () => undefined, creator: async () => undefined, callPosition: async () => undefined,
    } as unknown as ChainPort;
    let live = false;
    const feed = { live: () => live, questions: new Map(), subscribe: () => () => undefined, subscribeCoaches: () => () => undefined, coaches: () => [] } as never;
    const api = createSolanaServices({ port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", feed, now: () => (T + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
    let seen: { id: string } | undefined;
    const off = api.streams.subscribeCall("botball", (c) => { seen = c; });
    await new Promise((r) => setTimeout(r, 100)); off();
    expect(seen).toBeTruthy();
    expect(api.house.online?.("botball")).toBe(false);
    await expect(api.calls.place({ callId: seen!.id, streamId: "botball", side: "YES", amount: 10, mode: "play" })).rejects.toThrow(/live feed is offline/);
    expect(placeCall).not.toHaveBeenCalled();
    live = true;
    await api.calls.place({ callId: seen!.id, streamId: "botball", side: "YES", amount: 10, mode: "play" });
    expect(placeCall).toHaveBeenCalledTimes(1);
  });
});
