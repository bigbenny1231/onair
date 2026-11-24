/** P6-17: signed follow / unfollow to the indexer, and the live ping from the follows topic. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const OWNER = "Owner1111111111111111111111111111111111111";
const STREAM = "SBot11111111111111111111111111111111111111";
const catalog: Catalog = { streams: [{ id: "botball", play: STREAM }], markets: [], perps: [], coins: [], vaults: [] };
afterEach(() => vi.unstubAllGlobals());

function build() {
  const sent: { url: string; init?: RequestInit }[] = [];
  const ix = new Indexer("http://ix.test", async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200, json: async () => (url.includes("/v1/follows/") ? [{ stream: STREAM, since: 1 }] : { ok: true }) }; });
  const port = {
    owner: () => OWNER, onOwner: () => () => {}, connect: async () => OWNER, nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    signMessage: async () => new Uint8Array(64).fill(1),
  } as unknown as ChainPort;
  const api = createSolanaServices({ port, indexer: ix, catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
  return { api, sent };
}

describe("follows", () => {
  it("follow posts a signed onair-follow-v1 message, unfollow sends DELETE, and the list maps back to app ids", async () => {
    const { api, sent } = build();
    await api.streams.follow!("botball");
    const post = sent.find((s) => s.init?.method === "POST")!;
    const body = JSON.parse(String(post.init!.body));
    expect(post.url).toBe("http://ix.test/v1/follows");
    expect(JSON.parse(body.message)).toMatchObject({ domain: "onair-follow-v1", action: "follow", wallet: OWNER, stream: STREAM });
    expect(body.signature).toMatch(/^(01){64}$/);
    await api.streams.unfollow!("botball");
    expect(JSON.parse(JSON.parse(String(sent.find((s) => s.init?.method === "DELETE")!.init!.body)).message).action).toBe("unfollow");
    expect(await api.streams.follows!()).toEqual(["botball"]);
  });
  it("calls back with the app stream id when the follows topic pushes a live ping", async () => {
    const sockets: { onopen?: () => void; onmessage?: (e: { data: string }) => void; sent: string[]; close(): void }[] = [];
    vi.stubGlobal("WebSocket", class { sent: string[] = []; onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; constructor(public url: string) { sockets.push(this); } send(m: string) { this.sent.push(m); } close() {} });
    const { api } = build();
    const seen: string[] = [];
    const off = api.streams.subscribeLive!((id) => seen.push(id));
    const ws = sockets[0]!;
    expect((ws as unknown as { url: string }).url).toBe("ws://ix.test/ws");
    ws.onopen!();
    expect(JSON.parse(ws.sent[0]!)).toEqual({ subscribe: [`follows:${OWNER}`] });
    ws.onmessage!({ data: JSON.stringify({ topic: `follows:${OWNER}`, data: { type: "live", stream: STREAM } }) });
    ws.onmessage!({ data: JSON.stringify({ topic: `follows:Other`, data: { type: "live", stream: STREAM } }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(["botball"]);
    off();
  });
});
