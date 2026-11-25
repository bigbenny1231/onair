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

function build(o: { silent?: boolean; sessionExpired?: { v: boolean }; store?: Map<string, string> } = {}) {
  const sent: { url: string; init?: RequestInit }[] = [];
  const signs: string[] = [];
  const store = o.store ?? new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  let issued = 0;
  const ix = new Indexer("http://ix.test", async (url, init) => {
    sent.push({ url, init });
    const session = () => ({ token: `tok${++issued}`.padEnd(64, "0"), expiresAt: T0 + 3600 });
    if (url.endsWith("/v1/follows/session")) return { ok: true, status: 200, json: async () => session() };
    if (url.endsWith("/v1/follows/me")) {
      const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? "");
      return o.sessionExpired?.v || !auth ? { ok: false, status: 401, json: async () => ({ error: "sign in" }) } : { ok: true, status: 200, json: async () => [{ stream: STREAM, since: 1 }] };
    }
    if (url.endsWith("/v1/follows")) return { ok: true, status: 200, json: async () => ({ ok: true, session: session() }) };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
  const port = {
    owner: () => OWNER, onOwner: () => () => {}, connect: async () => OWNER, nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => o.silent ?? true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    signMessage: async (m: Uint8Array) => { signs.push(new TextDecoder().decode(m)); return new Uint8Array(64).fill(1); },
  } as unknown as ChainPort;
  const api = createSolanaServices({ port, indexer: ix, catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
  return { api, sent, signs, store };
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
  it("one signature per session: the follow's own signature starts it, every read after it is a cheap token read, nothing else is signed", async () => {
    const { api, sent, signs } = build({ silent: false });
    await api.streams.follow!("botball");
    expect(signs).toHaveLength(1); // the follow itself
    for (let i = 0; i < 4; i++) expect(await api.streams.follows!()).toEqual(["botball"]);
    expect(signs).toHaveLength(1);
    const reads = sent.filter((s) => s.url.endsWith("/v1/follows/me"));
    expect(reads).toHaveLength(4);
    expect((reads[0]!.init!.headers as Record<string, string>).authorization).toMatch(/^Bearer tok1/);
    expect(sent.some((s) => /\/v1\/follows\/[A-Za-z1-9]{20,}/.test(s.url) && !s.url.endsWith("/me"))).toBe(false); // the public per-wallet list is never used
  });
  it("a wallet that would pop up is not asked just to read: it gets this device's copy, and a silent wallet starts its own session", async () => {
    const store = new Map<string, string>([[`onair.follows.${OWNER}`, JSON.stringify(["botball"])]]);
    const popup = build({ silent: false, store });
    expect(await popup.api.streams.follows!()).toEqual(["botball"]);
    expect(popup.signs).toHaveLength(0);
    expect(popup.sent.filter((s) => s.url.includes("/v1/follows"))).toHaveLength(0);
    const quiet = build({ silent: true, store: new Map() });
    expect(await quiet.api.streams.follows!()).toEqual(["botball"]);
    expect(quiet.signs).toHaveLength(1);
    expect(JSON.parse(quiet.signs[0]!)).toMatchObject({ domain: "onair-follows-session-v1", wallet: OWNER });
    await quiet.api.streams.follows!();
    expect(quiet.signs).toHaveLength(1);
    // the read was kept on the device for the next visit
    expect(JSON.parse(quiet.store.get(`onair.follows.${OWNER}`)!)).toEqual(["botball"]);
  });
  it("a session the indexer no longer knows (it restarted) is dropped and renewed once; a failing indexer falls back to the device copy", async () => {
    const expired = { v: true };
    const { api, signs } = build({ silent: true, sessionExpired: expired });
    expect(await api.streams.follows!()).toEqual([]); // 401 twice: nothing on the device either
    expect(signs).toHaveLength(2);
    expired.v = false;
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
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ subscribe: [`follows:${OWNER}`], token: expect.stringMatching(/^tok1/) });
    ws.onmessage!({ data: JSON.stringify({ topic: `follows:${OWNER}`, data: { type: "live", stream: STREAM } }) });
    ws.onmessage!({ data: JSON.stringify({ topic: `follows:Other`, data: { type: "live", stream: STREAM } }) });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(["botball"]);
    off();
  });
});
