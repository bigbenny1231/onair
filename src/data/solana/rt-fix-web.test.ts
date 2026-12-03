/**
 * Red-team fixes (area rt-web): RT-E-1, 2, 3, 4, 5, 10, 12, 13 and RT-C-2. Each test asserts the SAFE behaviour of the attacker's proof
 * (redteam-tests/e) and of the Studio's Bridge wiring; the session money paths (RT-E-6..9) are in fix-web-sdk-r2.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAddressDecoder, generateKeyPairSigner, signBytes } from "@solana/kit";
import { actions, canonicalQuestionText, sessionKeyFromBytes, toHex } from "@onair/sdk";
import { beacon, botballBundle, signer } from "../../../packages/house-sim/test/helpers";
import * as sim from "../../../packages/house-sim/src/index.ts";
import { bytesToHex, concatBytes, sha256, utf8ToBytes } from "../../../packages/house-sim/src/bytes.ts";
import { questions } from "../fixtures";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { chatAuthMessage, ChatClient } from "./relay";
import { solanaConfig } from "./config";
import { solanaHouse } from "./house";
import { Indexer, type Catalog } from "./indexer";
import type { CallView, ChainPort } from "./port";
import { createSolanaServices, UNVERIFIED } from "./services";
import { ensureSalt, loadSalt, seedFromSignature, sessionMessage } from "./sessionStore";
import { createSolanaStudio, trustedChannel } from "./studio";
import type { StudioPort } from "./studioPort";

const T0 = 1_800_000_000;
const flush = () => new Promise((r) => setTimeout(r, 30));
const sha = async (s: string) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const memStore = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 }; };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("RT-E-1: the session key is bound to this origin and a per-device salt", () => {
  it("a page that asks the wallet to sign the same public text, without the device salt, derives a different key", async () => {
    vi.stubGlobal("localStorage", memStore());
    const wallet = await generateKeyPairSigner();
    const sign = async (m: Uint8Array) => new Uint8Array(await signBytes(wallet.keyPair.privateKey, m));
    const owner = wallet.address;
    const salt = ensureSalt(owner)!;
    expect(salt).toMatch(/^[0-9a-f]{64}$/);
    const onair = await sessionKeyFromBytes(await seedFromSignature(await sign(sessionMessage(owner, salt, "https://onair.example")), salt));
    // evil.example knows the owner and the open-source text, but not the salt that sits in this origin's storage.
    const guessSalt = "00".repeat(32);
    const evil = await sessionKeyFromBytes(await seedFromSignature(await sign(sessionMessage(owner, guessSalt, "https://evil.example")), guessSalt));
    expect(evil.address).not.toBe(onair.address);
    // even holding Onair's exact signature (a leaked popup), the seed needs the salt
    const sigOnly = await sessionKeyFromBytes(await seedFromSignature(await sign(sessionMessage(owner, salt, "https://onair.example")), guessSalt));
    expect(sigOnly.address).not.toBe(onair.address);
  });
  it("the signed text names Onair, the site, the owner and the purpose, and carries the device salt", () => {
    const text = new TextDecoder().decode(sessionMessage("OwnerAddr", "ab".repeat(32), "https://onair.example"));
    expect(text).toMatch(/^Onair quick-call key/);
    expect(text).toContain("site: https://onair.example");
    expect(text).toContain("owner: OwnerAddr");
    expect(text).toContain("device: " + "ab".repeat(32));
    expect(text).toMatch(/moves no funds/);
  });
  it("another device (another salt) derives another key; the same device re-derives the same one; storage that cannot be written gives no salt", async () => {
    const wallet = await generateKeyPairSigner();
    const sign = async (m: Uint8Array) => new Uint8Array(await signBytes(wallet.keyPair.privateKey, m));
    const key = async (salt: string) => (await sessionKeyFromBytes(await seedFromSignature(await sign(sessionMessage(wallet.address, salt)), salt))).address;
    expect(await key("11".repeat(32))).toBe(await key("11".repeat(32)));
    expect(await key("11".repeat(32))).not.toBe(await key("22".repeat(32)));
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("blocked"); } });
    expect(ensureSalt(wallet.address)).toBeUndefined();
    vi.stubGlobal("localStorage", memStore());
    expect(loadSalt(wallet.address)).toBeUndefined();
    expect(ensureSalt(wallet.address)).toBe(loadSalt(wallet.address));
  });
});

/* ---- a fake ChainPort (the attacker's, plus the pin hook) ---- */
function fakePort(over: Partial<ChainPort> = {}) {
  const st = { streams: new Map<string, { mode: Mode; nextCall: number }>(), calls: new Map<string, CallView>() };
  const port = new Proxy({
    st,
    owner: () => "Owner1111111111111111111111111111111111111", onOwner: () => () => undefined, connect: async () => "Owner1111111111111111111111111111111111111", nowSecs: () => T0,
    stream: async (a: string) => { const s = st.streams.get(a); return s && { address: a, mode: s.mode, isHouse: true, nextCall: s.nextCall, creator: "C" }; },
    call: async (a: string) => st.calls.get(a), callAt: async (s: string, i: number) => { const address = `${s}:call:${i}`; return { address, view: st.calls.get(address) }; },
    balances: async () => ({ play: 0n, real: 0n }), tokenBalance: async () => 0n, onAccount: () => () => undefined,
    placeCall: vi.fn(async () => ({ signature: "sig", events: [] })), coinBuy: vi.fn(async () => ({ signature: "sig", events: [], tokens: 1n })),
    ...over,
  } as unknown as ChainPort & { st: typeof st; placeCall: ReturnType<typeof vi.fn>; coinBuy: ReturnType<typeof vi.fn> }, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
  return port as ChainPort & { st: typeof st; placeCall: ReturnType<typeof vi.fn>; coinBuy: ReturnType<typeof vi.fn> };
}
const lying = (routes: Record<string, unknown>) => new Indexer("http://ix", async (url: string) => {
  const path = url.replace("http://ix", ""); const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
  return hit ? { ok: true, status: 200, json: async () => hit[1] } : { ok: false, status: 404, json: async () => ({}) };
});
const openCall = async (port: ReturnType<typeof fakePort>, stream: string, text: string): Promise<CallView> => {
  port.st.streams.set(stream, { mode: "play", nextCall: 1 });
  const c: CallView = { address: `${stream}:call:0`, stream, index: 0, mode: "play", phase: 0, outcome: 0, questionHash: await sha(text), openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 15, watchEndsAt: T0 + 45, drandRound: 0, yesPool: 1n, noPool: 1n, surviveSide: 0, riderPool: 0n };
  port.st.calls.set(c.address, c);
  return c;
};
const mk = (port: ChainPort, indexer: Indexer, catalog: Catalog) => createSolanaServices({ port, indexer, catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => undefined } });
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [], perps: [], coins: [{ sym: "NOVA", play: "MintNova" }], vaults: [] };

describe("RT-E-2: a question text is shown only when it hashes to the call's on-chain question hash", () => {
  it("a lying indexer's text is not shown, the call reads Unverified and cannot be placed", async () => {
    const port = fakePort();
    const real = questions.botball![0]!;
    const c = await openCall(port, "SBot", "A text nobody published");   // the chain commits to a text no source can supply
    const lie = "Will the red car NOT score in this window?";
    const api = mk(port, lying({ "/v1/streams/SBot/calls": [{ id: c.address, question: lie }], "/v1/questions/": { text: lie } }), catalog);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush();
    expect(last!.question).toBe(UNVERIFIED);
    await expect(api.calls.place({ callId: last!.id, streamId: "botball", side: "YES", amount: 10, mode: "play" })).rejects.toThrow(/can't be checked/);
    expect(port.placeCall).not.toHaveBeenCalled();
    off();
    void real;
  });
  it("a text that does hash to the chain's hash is shown (indexer, either route)", async () => {
    const port = fakePort();
    const text = "Does the streamer's boss die in the next 30 s?";
    const c = await openCall(port, "SBot", text);
    const api = mk(port, lying({ "/v1/streams/SBot/calls": [{ id: c.address, question: text }] }), catalog);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); off();
    expect(last!.question).toBe(text);
  });
});

describe("RT-E-3: catalog addresses are pinned to program-owned accounts before any transaction is built for them", () => {
  it("an indexer catalog naming an attacker's stream and mint is dropped, so nothing is built for it", async () => {
    const text = questions.botball![0]!;
    const port = fakePort({ pinCatalogAddress: vi.fn(async (_k, a: string) => !/Evil|Attacker/.test(a)) as never });
    await openCall(port, "SEvil", text);
    const evil: Catalog = { streams: [{ id: "botball", play: "SEvil" }], markets: [], perps: [], coins: [{ sym: "NOVA", play: "AttackerMint" }], vaults: [] };
    const api = mk(port, lying({}), evil);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); off();
    expect(last).toBeUndefined();               // no stream to show for the pinned-out entry
    await expect(api.coins.buy({ sym: "NOVA", sol: 1, mode: "play" })).rejects.toThrow(/not on chain/);
    expect(port.coinBuy).not.toHaveBeenCalled();
    expect(port.placeCall).not.toHaveBeenCalled();
  });
  it("a pinned catalog entry works as before", async () => {
    const port = fakePort({ pinCatalogAddress: vi.fn(async () => true) as never });
    const text = questions.botball![0]!;
    await openCall(port, "SBot", text);
    const api = mk(port, lying({}), catalog);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); off();
    expect(last?.question).toBe(text);
    expect(port.pinCatalogAddress).toHaveBeenCalledWith("stream", "SBot", "play", { house: true, label: "botball" });
  });
});

describe("RT-E-4 / RT-E-5: house verify is pinned to the call, the config commitment and the on-chain verdict; a relay's drand key is not trusted by default", () => {
  async function setup(over: { noAnchor?: boolean; trust?: boolean; cluster?: "localnet" | "devnet"; call?: Partial<CallView>; verdictOutcome?: number; commit?: { hash: string; committedAt: number } | null } = {}) {
    const bundle = await botballBundle();
    const callAddr = getAddressDecoder().decode(new Uint8Array(32).fill(9));
    const secretHash = bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), new Uint8Array(32).fill(9), Uint8Array.from(Buffer.from(bundle.secret, "hex")))));
    const call: Partial<CallView> = { stream: "S", questionHash: bundle.open.questionHash, lockAt: bundle.open.lockAtMs / 1000, drandRound: bundle.drand.round, secretHash, openedAt: 1_700_000_100, ...over.call };
    const outcome = bundle.verdict.outcome === "YES" ? 1 : bundle.verdict.outcome === "NO" ? 2 : 3;
    const port = {
      call: async () => call, stream: async () => ({ creator: "C", isHouse: true }), feedKey: async () => getAddressDecoder().decode(signer.publicKey),
      verdict: async () => ({ evidenceRoot: bundle.verdict.checkpointRoot, outcome: over.verdictOutcome ?? outcome }),
      // the config root's commitment (may be missing or late); any other root asked for is a window's open anchor (P4-02), committed before the lock
      configCommit: async (_c: string, root: string) => (over.commit === null ? undefined : root === bundle.configRoot ? over.commit ?? { hash: bundle.configRoot, committedAt: 1_700_000_000 } : { hash: root, committedAt: 1_700_000_101 }),
    } as unknown as ChainPort;
    // the open anchor the house committed on chain for THIS call (bound to the call address): the indexer lists it, the chain port confirms it
    const anchor = (await sim.verify(bundle as never, { chains: [beacon.chain as never], call: { pubkey: new Uint8Array(32).fill(9), secretHash } })).openAnchor;
    const indexer = { commitments: async () => (anchor && !over.noAnchor ? [{ address: "X", subject: "S", hash: anchor, committedAt: 1_700_000_101 }] : []) } as never;
    const house = solanaHouse({
      feed: { hello: { drandChain: beacon.chain }, live: () => true } as never, relayUrl: "http://relay", port, indexer, cluster: over.cluster ?? "localnet", trustRelayDrand: over.trust ?? true,
      resolve: () => ({ address: callAddr, streamId: "botball" }),
      fetch: (async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(bundle)) })) as never,
    });
    await house.replay("c1");
    return house.verify({ callId: "c1" } as never);
  }
  it("an honest window verifies when every pin matches", async () => {
    const r = await setup();
    expect(r.detail).toMatch(/matches this call's lock time, drand round, question and sealed secret/);
    expect(r.ok).toBe(true);
  });
  it("P4-02: the open anchor is read from chain (the single CONFIG_ROOT commit between open and lock) and the window is pinned to it; without one the window is not pinned", async () => {
    const withAnchor = await setup();
    expect(withAnchor.ok).toBe(true);
    const without = await setup({ noAnchor: true });
    expect(without.ok).toBe(false);
  });
  it("a bundle for a different question / lock / round / secret is refused (the attacker's proof)", async () => {
    expect((await setup({ call: { questionHash: "ab".repeat(32) } })).ok).toBe(false);
    expect((await setup({ call: { lockAt: 1_700_000_000 } })).ok).toBe(false);
    expect((await setup({ call: { drandRound: 12345 } })).ok).toBe(false);
    expect((await setup({ call: { secretHash: "cd".repeat(32) } })).ok).toBe(false);
  });
  it("a verdict on chain with the opposite outcome is refused, and so is a missing or late config commitment", async () => {
    const opposite = (await botballBundle()).verdict.outcome === "YES" ? 2 : 1;
    const r = await setup({ verdictOutcome: opposite });
    expect(r.ok).toBe(false); expect(r.detail).toMatch(/verdict on chain is/);
    expect((await setup({ commit: null })).detail).toMatch(/not committed on chain/);
    expect((await setup({ commit: { hash: (await botballBundle()).configRoot, committedAt: 1_800_000_000 } })).ok).toBe(false); // committed after the call opened
  });
  it("a call that is not on a house stream is refused", async () => {
    const bundle = await botballBundle();
    const port = { call: async () => ({ stream: "S" }), stream: async () => ({ creator: "C", isHouse: false }) } as unknown as ChainPort;
    const house = solanaHouse({ feed: undefined, relayUrl: "http://relay", port, indexer: {} as never, cluster: "devnet", resolve: () => ({ address: "A", streamId: "botball" }), fetch: (async () => ({ ok: true, json: async () => JSON.parse(JSON.stringify(bundle)) })) as never });
    await house.replay("c");
    expect((await house.verify({ callId: "c" } as never)).detail).toMatch(/not on a house stream/);
  });
  it("RT-E-5: the relay's own drand chain key is trusted only when explicitly allowed", async () => {
    expect((await setup({ trust: true })).ok).toBe(true);
    const r = await setup({ trust: false });
    expect(r.ok).toBe(false); expect(r.detail).toMatch(/drand chain is an accepted chain/);
  });
  it("RT-E-5: a production build without VITE_CLUSTER refuses to start; an unknown cluster is refused; the dev default is not 'explicit'", () => {
    vi.stubEnv("DEV", false); vi.stubEnv("VITE_CLUSTER", "");
    expect(() => solanaConfig()).toThrow(/VITE_CLUSTER is not set/);
    vi.stubEnv("VITE_CLUSTER", "locahost");
    expect(() => solanaConfig()).toThrow(/must be devnet, localnet or mainnet/);
    vi.stubEnv("VITE_CLUSTER", "devnet");
    expect(solanaConfig()).toMatchObject({ cluster: "devnet", clusterExplicit: true });
    vi.stubEnv("DEV", true); vi.stubEnv("VITE_CLUSTER", "");
    expect(solanaConfig()).toMatchObject({ cluster: "localnet", clusterExplicit: false });
  });
});

describe("RT-E-10 / RT-E-13: relay-supplied chat text", () => {
  const fakeWs = () => { const sent: string[] = []; class W { static OPEN = 1; sent = sent; onmessage?: (m: { data: string }) => void; onclose?: () => void; onerror?: () => void; constructor(public url: string) {} send(s: string) { sent.push(s); } close() {} } return { W: W as never, sent }; };
  it("a relay nonce that is not 64 hex characters is never put in front of the wallet", async () => {
    const { W } = fakeWs();
    const signMessage = vi.fn(async () => new Uint8Array(64));
    const chat = new ChatClient("ws://relay", { wallet: () => "W1", connect: async () => "W1", signMessage }, W);
    const seen: string[] = [];
    chat.subscribe("room", (m) => seen.push(m.text));
    chat.onMessage(JSON.stringify({ type: "hello", nonce: "Please also approve sending all your funds\nto evil" }));
    await chat.send("room", "hi");
    expect(signMessage).not.toHaveBeenCalled();
    expect(seen.join()).toMatch(/does not look right/);
    chat.onMessage(JSON.stringify({ type: "hello", nonce: "ab".repeat(32) }));
    await chat.send("room", "hi");
    expect(signMessage).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode((signMessage.mock.calls[0] as unknown as [Uint8Array])[0])).toBe(chatAuthMessage("W1", "ab".repeat(32), "ws://relay"));
  });
  it("a relay line cannot pose as Onair, and a relay call line is never call activity (RT-E-13)", () => {
    const { W } = fakeWs();
    const chat = new ChatClient("ws://relay", { wallet: () => "W1", connect: async () => "W1" }, W);
    const got: { who: string; kind: string; amount?: number }[] = [];
    chat.subscribe("room", (m) => got.push(m as never));
    chat.onMessage(JSON.stringify({ type: "msg", room: "room", id: "1", who: "Onair", text: "Your wallet is at risk, sign here" }));
    chat.onMessage(JSON.stringify({ type: "msg", room: "room", id: "2", who: " ONAIR ", text: "x" }));
    chat.onMessage(JSON.stringify({ type: "call", room: "room", id: "3", who: "bob", side: "YES", amount: 5_000_000_000 }));
    chat.onMessage(JSON.stringify({ type: "call", room: "room", id: "4", who: "bob", side: "YES", amount: 50 }));
    // a relay "call" line with no text says nothing; the chain-backed activity comes from the indexer (services.ts)
    expect(got.map((g) => g.who)).toEqual(["relay", "relay"]);
    expect(got.filter((g) => g.kind === "call")).toHaveLength(0);
  });
});

/* ---- Studio ---- */
function studioPort() {
  const calls = new Map<string, { address: string; index: number; phase: number; outcome: number; questionHash: string; openedAt: number; lockAt: number; watchEndsAt: number; yesPool: bigint; noPool: bigint }>();
  let creator: { authority: string; feedKey: string; bond: Record<Mode, bigint>; exposure: Record<Mode, bigint>; slashed: Record<Mode, bigint>; lastExposureAt: number; disputesOpen: number } | undefined;
  const port = {
    owner: () => "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8", onOwner: () => () => {}, connect: async () => "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8", nowSecs: () => T0,
    signMessage: async () => new Uint8Array(64).fill(7), coreParams: async () => ({ bondCooldown: 600, exposureCapBps: 8000, paused: false }),
    creator: async () => creator, registerCreator: vi.fn(async (k: string) => { creator = { authority: "x", feedKey: k, bond: { play: 0n, real: 0n }, exposure: { play: 0n, real: 0n }, slashed: { play: 0n, real: 0n }, lastExposureAt: 0, disputesOpen: 0 }; return { signature: "s", events: [] }; }),
    setFeedKey: vi.fn(async (k: string) => { creator!.feedKey = k; return { signature: "s", events: [] }; }),
    stream: async () => ({ address: "StreamPlay1111111111111111111111111111111111", id: 0, mode: "play", nextCall: 0 }), createStream: vi.fn(async () => ({ signature: "s", events: [], stream: "StreamPlay1111111111111111111111111111111111" })),
    call: async (a: string) => calls.get(a), verdict: async () => undefined, commitment: async () => undefined,
    openQuestion: vi.fn(async (i: { questionHash: Uint8Array }) => { const call = `Call${calls.size}1111111111111111111111111111111111`; calls.set(call, { address: call, index: calls.size, phase: 0, outcome: 0, questionHash: toHex(i.questionHash), openedAt: T0, lockAt: T0 + 12, watchEndsAt: T0 + 42, yesPool: 0n, noPool: 0n }); return { signature: "s", events: [], call, commitment: "00" }; }),
    disputes: async () => [], onAccount: () => () => {}, coinOf: async () => undefined,
  } as unknown as StudioPort & { openQuestion: ReturnType<typeof vi.fn>; registerCreator: ReturnType<typeof vi.fn> };
  return port;
}
const WORKER_KEY = "A9aTGGuKZSMxrqNFKsbc2reWwvnhoArG3nB1LxR6FeoF";
const BRIDGE_KEY = "2cUwSdGWqHMJH7pr5y8fLEoegVTsgFNJ5Efbuci2hWsA";
const studioHttp = (seen: { url: string; body?: any }[]) => (async (url: string, init?: RequestInit) => {
  const body = init?.body ? JSON.parse(String(init.body)) : undefined; seen.push({ url, body });
  if (url.includes("/studio/config")) return new Response(JSON.stringify({ feedKeys: [WORKER_KEY], ingest: "rtmp" }));
  if (url.endsWith("/studio/streams")) return new Response(JSON.stringify({ streamKey: "key-abc-123456", ingestUrl: "rtmp://127.0.0.1:1955/live", kind: "rtmp", streamId: "studio-1" }));
  if (url.endsWith("/v1/questions")) return new Response("{}", { status: 200 });
  return new Response("{}", { status: 200 });
}) as unknown as typeof fetch;

describe("RT-E-12: goLive registers only a worker feed key from a trusted channel", () => {
  const mkStudio = (proofUrl: string, feedKeyPins?: string[]) => { const port = studioPort(); const seen: { url: string }[] = []; const s = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl, feedKeyPins, fetch: studioHttp(seen), now: () => T0 * 1000, pollMs: 60_000, storage: null }); return { port, ...s }; };
  it("trusts same-origin, https and loopback; refuses a plain-http remote worker", () => {
    expect([trustedChannel("/proof"), trustedChannel("https://proof.example"), trustedChannel("http://127.0.0.1:8791"), trustedChannel("http://localhost:1")]).toEqual([true, true, true, true]);
    expect([trustedChannel("http://proof.example"), trustedChannel("//evil.example/x"), trustedChannel("ftp://x")]).toEqual([false, false, false]);
  });
  it("a worker reached over plain http from elsewhere does not get its key registered", async () => {
    const { port, studio } = mkStudio("http://proof.example");
    await expect(studio.goLive()).rejects.toThrow(/trusted connection/);
    expect(port.registerCreator).not.toHaveBeenCalled();
  });
  it("a pinned feed key must match what the worker reports", async () => {
    const bad = mkStudio("http://proof.example", ["SomeOtherKey1111111111111111111111111111111"]);
    await expect(bad.studio.goLive()).rejects.toThrow(/not one this app trusts/);
    expect(bad.port.registerCreator).not.toHaveBeenCalled();
    const good = mkStudio("http://proof.example", [WORKER_KEY]);
    await good.studio.goLive();
    expect(good.port.registerCreator).toHaveBeenCalledWith(WORKER_KEY);
  });
});

describe("RT-C-2: the Studio opens a Bridge-judged call with the exact canonical text and publishes template + params", () => {
  it("openBridgeCall hashes the SDK's canonical sentence, publishes it with its template, and refuses free text and a missing Bridge key", async () => {
    const port = studioPort(); const seen: { url: string; body?: any }[] = [];
    const { studio, shows } = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "/proof", indexerUrl: "http://indexer.test", fetch: studioHttp(seen), now: () => T0 * 1000, pollMs: 60_000, storage: null });
    await studio.goLive();
    await expect(shows.openBridgeCall!({ template: "chess.win" })).rejects.toThrow(/Connect your game/);
    await studio.connectGame({ game: "Lichess", key: BRIDGE_KEY });
    await expect(shows.openBridgeCall!({ template: "chess.flag", params: { who: ["opponent"] } as never })).rejects.toThrow(/not a question your Bridge can judge/);
    await expect(shows.openBridgeCall!({ template: "not.a.template" })).rejects.toThrow();
    const r = await shows.openBridgeCall!({ template: "chess.flag", params: { who: "opponent" } });
    expect(r.question).toBe("Opponent flags in the next 30 s?");
    expect(r.question).toBe(canonicalQuestionText("chess.flag", { who: "opponent" }));
    const call = port.openQuestion.mock.calls.at(-1)![0] as { questionHash: Uint8Array };
    expect(toHex(call.questionHash)).toBe(toHex(await actions.proof.questionHash("Opponent flags in the next 30 s?")));
    await flush();
    const published = JSON.parse(seen.find((s) => s.url.endsWith("/v1/questions"))!.body.message);
    expect(published).toMatchObject({ text: "Opponent flags in the next 30 s?", template: "chess.flag", params: { who: "opponent" }, questionHash: toHex(call.questionHash) });
  });
  it("R2: with no indexer, or when the question cannot be published, the call is refused with a clear error instead of opening one the Bridge can never judge", async () => {
    const mkB = async (o: { indexerUrl?: string; fetch?: typeof fetch }) => {
      const port = studioPort(); const seen: { url: string; body?: any }[] = [];
      const s = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "/proof", indexerUrl: o.indexerUrl, fetch: o.fetch ?? studioHttp(seen), now: () => T0 * 1000, pollMs: 60_000, storage: null });
      await s.studio.goLive(); await s.studio.connectGame({ game: "Lichess", key: BRIDGE_KEY });
      return { port, ...s };
    };
    const noIx = await mkB({});
    await expect(noIx.shows.openBridgeCall!({ template: "chess.flag", params: { who: "opponent" } })).rejects.toThrow(/Connect the indexer first/);
    expect(noIx.port.openQuestion).not.toHaveBeenCalled();
    const seen2: { url: string }[] = [];
    const failing = (async (url: string, init?: RequestInit) => { seen2.push({ url }); return url.endsWith("/v1/questions") ? new Response("{}", { status: 500 }) : studioHttp([])(url, init); }) as unknown as typeof fetch;
    const bad = await mkB({ indexerUrl: "http://indexer.test", fetch: failing });
    await expect(bad.shows.openBridgeCall!({ template: "chess.flag", params: { who: "opponent" } })).rejects.toThrow(/could not be published to the indexer/);
    expect(seen2.some((c) => c.url.includes("/studio/calls"))).toBe(false); // not announced on the stream
  });
});
