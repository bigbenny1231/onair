/** Studio and host console on a fake StudioPort and fake HTTP services (no RPC, no validator). */
import { describe, expect, it, vi } from "vitest";
import { actions, CALL_PHASE, DISPUTE_STATUS, OUTCOME, VERDICT_STATUS, toBase, toHex } from "@onair/sdk";
import { getAddressDecoder } from "@solana/kit";
import { services as mock } from "../mock";
import type { LaunchInput, LaunchTemplate } from "../services/contracts";
import type { Mode } from "../types";
import type { TxResult } from "./port";
import { createSolanaStudio, packLeaf, packRoot, QUESTION_META_DOMAIN, STUDIO_DOMAIN } from "./studio";
import type { CreatorAccount, CreatorDispute, StudioCall, StudioPort } from "./studioPort";
import { legacyPackKeyMessage, masterKey, packKeyMessage, packKeyMessageV3, seal, unseal } from "./packVault";

const T0 = 1_800_000_000;
const OWNER = "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8";
const WORKER_KEY = "A9aTGGuKZSMxrqNFKsbc2reWwvnhoArG3nB1LxR6FeoF";
const BRIDGE_KEY = "2cUwSdGWqHMJH7pr5y8fLEoegVTsgFNJ5Efbuci2hWsA";
const STREAM_PLAY = "3aDoXVVpFcmS5ApSEPZNnai4Q3d6RuRKxSghs78Q8Pn7";
const addr = async (label: string) => getAddressDecoder().decode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(label))));
const tx = (): TxResult => ({ signature: `sig${Math.random().toString(36).slice(2, 10)}`, events: [] });
/** A funds read in points: `wallet` is what a bond can spend, `app` the part parked in the app wallet (the balance counts both). */
const fundsOf = (wallet: number, app: number) => ({ total: { play: toBase("play", wallet + app), real: 0n }, app: { play: toBase("play", app), real: 0n } });

function fakePort() {
  let owner: string | undefined;
  let t = T0;
  const st = {
    creator: undefined as CreatorAccount | undefined,
    streams: new Map<Mode, string>(),
    calls: new Map<string, StudioCall>(),
    commits: new Map<string, { hash: string }>(),
    verdicts: new Map<string, { status: number; outcome: number; grade: number; disputeEndsAt: number; pot: bigint }>(),
    disputes: [] as CreatorDispute[],
    packs: [] as { subject: string; root: Uint8Array }[],
    coins: [] as { mint: string; symbol: string }[],
    signed: [] as string[],
    revealAnswer: undefined as number | undefined,
  };
  let n = 0;
  const port: StudioPort & { st: typeof st; advance(s: number): void } = {
    st,
    advance: (s) => { t += s; },
    owner: () => owner,
    onOwner: () => () => {},
    connect: vi.fn(async () => { owner = OWNER; return owner; }),
    nowSecs: () => t,
    signMessage: async (m) => { st.signed.push(new TextDecoder().decode(m)); return new Uint8Array(64).fill(7); },
    coreParams: async () => ({ bondCooldown: 600, exposureCapBps: 8000, paused: false }),
    creator: async () => st.creator,
    registerCreator: vi.fn(async (feedKey: string) => {
      st.creator = { authority: OWNER, feedKey, bond: { play: 0n, real: 0n }, exposure: { play: 0n, real: 0n }, slashed: { play: 0n, real: 0n }, lastExposureAt: 0, disputesOpen: 0 };
      return tx();
    }),
    setFeedKey: vi.fn(async (k: string) => { st.creator!.feedKey = k; return tx(); }),
    postBond: vi.fn(async ({ amount, mode }: { amount: bigint; mode: Mode }) => { st.creator!.bond[mode] += amount; return tx(); }),
    withdrawBond: vi.fn(async ({ amount, mode }: { amount: bigint; mode: Mode }) => { st.creator!.bond[mode] -= amount; return tx(); }),
    stream: async (_a, mode) => { const a = st.streams.get(mode); return a ? { address: a, id: 0, mode, nextCall: st.calls.size } : undefined; },
    createStream: vi.fn(async (mode: Mode) => { const a = mode === "play" ? STREAM_PLAY : "HWKfzrroe2wRnkqyf6tDMfK7QwnD6f7zgw2NCxea9zgu"; st.streams.set(mode, a); return { ...tx(), stream: a }; }),
    call: async (a) => st.calls.get(a),
    verdict: async (a) => st.verdicts.get(a),
    commitment: async (s) => st.commits.get(s) && { hash: st.commits.get(s)!.hash, committedAt: t, revealed: false, answer: 0 },
    commitPack: vi.fn(async (i) => { st.packs.push(i); return tx(); }),
    openQuestion: vi.fn(async (i) => {
      const call = await addr(`call-${++n}`);
      const commitment = toHex(await actions.proof.questionCommitment(call as never, i.questionHash, i.answer, i.salt));
      st.commits.set(call, { hash: commitment });
      st.calls.set(call, { address: call, index: n, phase: CALL_PHASE.OPEN, outcome: 0, questionHash: toHex(i.questionHash), openedAt: t, lockAt: t + 12, watchEndsAt: t + 42, yesPool: 0n, noPool: 0n });
      return { ...tx(), call, commitment };
    }),
    revealAndSettle: vi.fn(async (i) => {
      const c = st.calls.get(i.call)!;
      const want = st.commits.get(i.call)!.hash;
      const got = toHex(await actions.proof.questionCommitment(i.call as never, i.questionHash, i.answer, i.salt));
      if (got !== want) throw new Error("custom program error: CommitmentMismatch");
      st.verdicts.set(i.call, { status: VERDICT_STATUS.PROVISIONAL, outcome: i.answer, grade: 3, disputeEndsAt: t + 3600, pot: 0n });
      const settled = t >= c.watchEndsAt;
      c.phase = settled ? CALL_PHASE.SETTLED : CALL_PHASE.LOCKED;
      return { ...tx(), settled };
    }),
    settle: vi.fn(async (call) => { st.calls.get(call)!.phase = CALL_PHASE.SETTLED; return tx(); }),
    finalize: vi.fn(async () => tx()),
    disputes: async () => st.disputes,
    drawPanel: vi.fn(async (v) => { const d = st.disputes.find((x) => x.verdict === v)!; d.panel = { closesAt: t + 600, tallied: false, votes: 0, seats: 5 }; return tx(); }),
    ruleDispute: vi.fn(async (v) => { const d = st.disputes.find((x) => x.verdict === v)!; d.status = DISPUTE_STATUS.UPHELD; d.panel!.tallied = true; return tx(); }),
    lapseDispute: vi.fn(async (v) => { st.disputes.find((x) => x.verdict === v)!.status = 3; return tx(); }),
    newMint: async () => ({ address: "FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq", signer: {} }),
    signWithMint: vi.fn(async () => new Uint8Array(64).fill(9)),
    registerCoin: vi.fn(async (i) => { st.coins.push({ mint: i.mint.address, symbol: i.symbol }); return { ...tx(), coin: "Coin1", pool: "Pool1" }; }),
    coinOf: async () => st.coins[0],
    onAccount: () => () => {},
    // Launch tab (P6-01): exercised in launch.test.ts
    openCall: vi.fn(async () => { throw new Error("not used here"); }),
    launchMarket: vi.fn(async () => { throw new Error("not used here"); }),
    createFund: vi.fn(async () => { throw new Error("not used here"); }),
    createVote: vi.fn(async () => { throw new Error("not used here"); }),
    voteLimits: async () => undefined,
  };
  return port;
}

type Route = (body: any, url: string) => { status?: number; body: unknown };
function fakeHttp(routes: Record<string, Route>) {
  const calls: { url: string; body: any }[] = [];
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    const key = Object.keys(routes).find((k) => url.endsWith(k) || new RegExp(k).test(url));
    if (!key) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const r = routes[key]!(body, url);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
  return { f: f as unknown as typeof fetch, calls };
}

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

function setup(o: { start?: Route; stop?: Route; calls?: Route; credit?: Route; config?: Route; text?: Route; relay?: Route; screen?: Route; mode?: Mode; audience?: string; agentsAudience?: string; indexer?: Route; storage?: ReturnType<typeof memStorage>; routes?: Record<string, Route> } = {}) {
  const port = fakePort();
  let md: Mode = o.mode ?? "play";
  const http = fakeHttp({
    "/studio/config": o.config ?? (() => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp" } })),
    "/studio/streams/stop": o.stop ?? (() => ({ body: { stopped: true } })),
    "/studio/streams$": o.start ?? (() => ({ body: { streamKey: "key-abc-123456", ingestUrl: "rtmp://127.0.0.1:1955/live", kind: "rtmp", streamId: "studio-1" } })),
    "/studio/streams/key-abc-123456": () => ({ body: { running: true, frames: 4, lastFrameAt: T0 * 1000 } }),
    "/studio/calls": o.calls ?? ((b) => ({ body: { callId: JSON.parse(b.message).payload.callId } })),
    ...(o.credit ? { "/studio/credit": o.credit } : {}),
    ...(o.screen ? { "/studio/screen-coin": o.screen } : {}),
    ...(o.text ? { "/studio/text": o.text } : {}),
    ...(o.relay ? { "/bridges/": o.relay } : {}),
    ...(o.indexer ? { "/v1/questions$": o.indexer } : {}),
    ...(o.routes ?? {}),
  });
  const s = createSolanaStudio({
    port, mode: { get: () => md, subscribe: () => () => {} }, proofUrl: "http://proof.test", feedKeyPins: [WORKER_KEY], agentsUrl: o.screen || o.text ? "http://agents.test" : undefined,
    relayUrl: o.relay ? "http://relay.test" : undefined, audience: o.audience, agentsAudience: o.agentsAudience, indexerUrl: o.indexer ? "http://indexer.test" : undefined, coinUriBase: "https://meta.test/", fetch: http.f, now: () => port.nowSecs() * 1000, pollMs: 60_000, storage: o.storage ?? memStorage(),
  });
  return { port, http, ...s, setMode: (m: Mode) => { md = m; } };
}

describe("creator earnings from the indexer", () => {
  const feesRoute = (body: (stream: string, since: number) => unknown, status = 200) => (_b: unknown, url: string) => {
    const m = /\/v1\/streams\/([^/]+)\/creator-fees\?since=(\d+)/.exec(url)!;
    return { body: body(m[1]!, Number(m[2])), status };
  };
  it("reads the stream's 30-day creator fees from the indexer's creator-fees route; markets and coin stay unknown", async () => {
    const asked: number[] = [];
    const { port, http, studio } = setup({
      indexer: () => ({ body: { ok: true } }),
      routes: { "/v1/streams/[^/]+/creator-fees": feesRoute((stream, since) => (asked.push(since), { stream, since, mode: "play", fee: 0.025, feeBase: "2500000", calls: 2 })) },
    });
    expect(studio.state().fees30dKnown).toEqual({ calls: false, markets: false, coin: false });
    await studio.goLive();
    await port.connect();
    studio.subscribe(() => {});
    await vi.waitFor(() => expect(studio.state().fees30dKnown?.calls).toBe(true));
    expect(studio.state().fees30d).toEqual({ calls: 0.025, markets: 0, coin: 0 });
    // since = 30 days before the chain clock, and no global capped event list is read any more
    expect(asked[0]).toBe(T0 * 1000 - 30 * 86_400_000);
    expect(http.calls.some((c) => c.url.includes("/v1/events"))).toBe(false);
  });
  it("a failed route leaves the call fees unknown (shown as \u2014), never a zero that reads as known", async () => {
    const { port, studio, http } = setup({
      indexer: () => ({ body: { ok: true } }),
      routes: { "/v1/streams/[^/]+/creator-fees": feesRoute(() => ({ error: "busy" }), 503) },
    });
    await studio.goLive();
    await port.connect();
    studio.subscribe(() => {});
    await vi.waitFor(() => expect(http.calls.some((c) => c.url.includes("/creator-fees"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(studio.state().fees30dKnown).toEqual({ calls: false, markets: false, coin: false });
  });
  it("an answer for another mode than the one on screen is not shown", async () => {
    const { port, studio, http } = setup({
      indexer: () => ({ body: { ok: true } }),
      routes: { "/v1/streams/[^/]+/creator-fees": feesRoute((stream) => ({ stream, mode: "real", fee: 4 })) },
    });
    await studio.goLive();
    await port.connect();
    studio.subscribe(() => {});
    await vi.waitFor(() => expect(http.calls.some((c) => c.url.includes("/creator-fees"))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(studio.state().fees30dKnown?.calls).toBe(false);
  });
});

describe("audience binding", () => {
  it("signs the worker's audience into every request to it, and into none for the agents", async () => {
    const { port, http, studio, shows } = setup({ audience: "https://proof.example", screen: () => ({ body: { status: "passed", checks: [] } }) });
    await studio.goLive();
    await shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    await shows.open(0);
    await studio.endLive();
    const aud = (path: string) => http.calls.filter((c) => c.url.endsWith(path)).map((c) => JSON.parse(c.body.message).aud);
    expect(aud("/studio/streams")).toEqual(["https://proof.example"]);
    expect(aud("/studio/calls")).toEqual(["https://proof.example"]);
    expect(aud("/studio/streams/stop")).toEqual(["https://proof.example"]);
    expect(port.st.signed.filter((m) => m.startsWith("{")).every((m) => JSON.parse(m).domain !== STUDIO_DOMAIN || JSON.parse(m).aud === "https://proof.example")).toBe(true);
  });
  it("omits aud when the worker has no audience configured", async () => {
    const { http, studio } = setup();
    await studio.goLive();
    expect(JSON.parse(http.calls.find((c) => c.url === "http://proof.test/studio/streams")!.body.message)).not.toHaveProperty("aud");
  });
});

describe("question metadata", () => {
  it("publishes the opened question's text and template, signed by the wallet, to the indexer", async () => {
    const seen: any[] = [];
    const { port, http, studio, shows } = setup({ indexer: (b) => { seen.push(b); return { body: { ok: true } }; } });
    await studio.goLive();
    await shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES", template: "game.boss_dies", params: { within: 30 } }] });
    await shows.open(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toHaveLength(1);
    const m = JSON.parse(seen[0].message);
    expect(m).toMatchObject({ domain: QUESTION_META_DOMAIN, authority: OWNER, stream: STREAM_PLAY, text: "Does the boss die?", template: "game.boss_dies", params: { within: 30 } });
    expect(m.questionHash).toBe(toHex(await actions.proof.questionHash("Does the boss die?")));
    expect(seen[0].signature).toBe("07".repeat(64));
    expect(port.st.signed).toContain(seen[0].message);
    void http;
  });
  it("retries while the indexer has not indexed the call yet (409), then stops", async () => {
    let n = 0;
    const { studio, shows } = setup({ indexer: () => ({ status: ++n < 2 ? 409 : 200, body: { error: "later", ok: true } }) });
    await studio.goLive();
    await shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "NO" }] });
    await shows.open(0);
    await new Promise((r) => setTimeout(r, 1700));
    expect(n).toBe(2);
  });
});

describe("Go live", () => {
  it("registers with the worker's feed key, creates the stream and starts signed ingest", async () => {
    const { port, http, studio } = setup();
    const r = await studio.goLive();
    expect(r).toEqual({ ingestUrl: "rtmp://127.0.0.1:1955/live", streamKey: "key-abc-123456" });
    expect(port.registerCreator).toHaveBeenCalledWith(WORKER_KEY);
    expect(port.createStream).toHaveBeenCalledWith("play");
    const start = http.calls.find((c) => c.url === "http://proof.test/studio/streams")!;
    const msg = JSON.parse(start.body.message);
    expect(msg).toMatchObject({ domain: STUDIO_DOMAIN, action: "start_stream", authority: OWNER, payload: { stream: STREAM_PLAY, mode: "play" } });
    expect(start.body.signature).toBe("07".repeat(64));
    expect(studio.state()).toMatchObject({ streamKey: "key-abc-123456", registered: true, ingest: { kind: "rtmp", proof: "running", frameRoots: true }, bridgeStatus: { state: "no-key" } });
    // Going live twice reuses the stream.
    await studio.goLive();
    expect(port.createStream).toHaveBeenCalledTimes(1);
    await studio.endLive();
    expect(http.calls.some((c) => c.url.endsWith("/studio/streams/stop") && JSON.parse(c.body.message).payload.streamKey === "key-abc-123456")).toBe(true);
    expect(studio.state()).toMatchObject({ live: false, streamKey: undefined, ingest: { proof: "off" } });
  });

  it("ends the session here even when the worker answers 502 (restarting): the key and on-air state are cleared, the error is clear", async () => {
    const { http, studio } = setup({ stop: () => ({ status: 502, body: { error: "bad gateway" } }) });
    await studio.goLive();
    expect(studio.state().streamKey).toBe("key-abc-123456");
    await expect(studio.endLive()).rejects.toThrow(/off air here, but the proof worker didn't confirm the stop/);
    expect(studio.state()).toMatchObject({ live: false, streamKey: undefined, ingest: { proof: "off" } });
    // nothing is left to stop: a second End sends no request with the old key
    const stops = http.calls.filter((c) => c.url.endsWith("/studio/streams/stop")).length;
    await studio.endLive();
    expect(http.calls.filter((c) => c.url.endsWith("/studio/streams/stop")).length).toBe(stops);
  });

  it("MediaMTX: knows WHIP before going live, then keeps the WHIP token, the HLS URL and the OBS fields of the session", async () => {
    const server = `rtmp://203.0.113.5:1955/${STREAM_PLAY}?user=publisher&pass=k3yk3yk3yk3yk3yk3yk3yk3y`;
    const { port, studio } = setup({
      config: () => ({ body: { feedKeys: [WORKER_KEY], ingest: "mediamtx", whip: true } }),
      start: () => ({ body: { streamKey: "k3yk3yk3yk3yk3yk3yk3yk3y", ingestUrl: server, obs: { server, streamKey: "" }, whipUrl: `https://box.test/whip/src/${STREAM_PLAY}/whip`, whipToken: "publisher:k3yk3yk3yk3yk3yk3yk3yk3y", hlsUrl: `https://box.test/hls/${STREAM_PLAY}/index.m3u8`, kind: "mediamtx", streamId: "studio-2" } }),
    });
    await port.connect();
    studio.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(studio.state().ingest).toMatchObject({ kind: "mediamtx", whip: true, proof: "off" });
    await studio.goLive();
    expect(studio.state()).toMatchObject({
      streamKey: "k3yk3yk3yk3yk3yk3yk3yk3y", ingestUrl: server,
      ingest: { kind: "mediamtx", whip: true, whipUrl: `https://box.test/whip/src/${STREAM_PLAY}/whip`, whipToken: "publisher:k3yk3yk3yk3yk3yk3yk3yk3y", hlsUrl: `https://box.test/hls/${STREAM_PLAY}/index.m3u8`, obs: { server, streamKey: "" }, proof: "running" },
    });
    await studio.endLive();
    expect(studio.state().ingest).toMatchObject({ kind: "mediamtx", proof: "off" });
    expect(studio.state().ingest?.whipToken).toBeUndefined();
  });

  it("says plainly when the proof worker is down", async () => {
    const port = fakePort();
    const s = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "http://proof.test", fetch: (async () => { throw new Error("ECONNREFUSED"); }) as never, storage: null });
    await expect(s.studio.goLive()).rejects.toThrow(/proof worker is not reachable/);
  });
});

describe("Connect your game", () => {
  it("sets the pasted Bridge key as the feed key; frame roots then stop and status comes from the chain", async () => {
    const { port, studio } = setup();
    await studio.goLive();
    await expect(studio.connectGame({ game: "Lichess", key: "not a key" })).rejects.toThrow(/npm run bridge -- pubkey/);
    await studio.connectGame({ game: "Lichess", key: ` ${BRIDGE_KEY} ` });
    expect(port.setFeedKey).toHaveBeenCalledWith(BRIDGE_KEY);
    expect(studio.state()).toMatchObject({ feedKey: BRIDGE_KEY, bridge: { game: "Lichess", key: BRIDGE_KEY }, bridgeStatus: { state: "key-on-chain", via: "chain" }, ingest: { frameRoots: false } });
  });

  it("registers with the Bridge key when the creator is new, and reads live status from the relay", async () => {
    const { port, studio } = setup({ relay: () => ({ body: { connected: true, game: "lichess", lastEventAt: T0 * 1000 } }) });
    await studio.connectGame({ game: "Lichess", key: BRIDGE_KEY });
    expect(port.registerCreator).toHaveBeenCalledWith(BRIDGE_KEY);
    expect(studio.state().bridgeStatus).toEqual({ state: "connected", via: "relay", game: "lichess", lastEventAt: T0 * 1000 });
  });
});

describe("Bond", () => {
  it("posts in the mode's unit, shows SOL-equivalent numbers and the 80% cap", async () => {
    const { port, studio } = setup();
    // a fresh wallet posts its bond before going live: the bond registers the creator first
    await studio.postBond({ amount: 1000, mode: "play" });
    expect(port.registerCreator).toHaveBeenCalledTimes(1);
    await studio.goLive();
    expect(port.registerCreator).toHaveBeenCalledTimes(1);
    expect(port.postBond).toHaveBeenCalledWith({ amount: toBase("play", 1000), mode: "play" });
    expect(studio.state()).toMatchObject({ bond: 10, exposureCap: 8, bondMode: "play" });
  });

  it("checks the Wallet part of the balance before sending, and names the app wallet when moving funds would cover it", async () => {
    const { port, studio } = setup();
    port.funds = vi.fn(async () => fundsOf(0, 1500));
    await expect(studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow("You have 0 pts in your wallet and 1,500 pts in the app wallet. Move them to your wallet in Portfolio (Withdraw to wallet), then post the bond.");
    port.funds = vi.fn(async () => fundsOf(300, 0));
    await expect(studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow("The bond needs 1,000 pts; your wallet has 300 pts.");
    expect(port.registerCreator).not.toHaveBeenCalled();
    expect(port.postBond).not.toHaveBeenCalled();
  });

  it("skips the pre-check when the balance cannot be read, and turns a chain 'insufficient funds' refusal into the same message", async () => {
    const unreadable = setup();
    unreadable.port.funds = vi.fn(async () => { throw new Error("indexer down"); });
    await unreadable.studio.postBond({ amount: 1000, mode: "play" });
    expect(unreadable.port.postBond).toHaveBeenCalledTimes(1);

    const { port, studio } = setup();
    port.funds = vi.fn().mockResolvedValueOnce(fundsOf(2000, 0)).mockResolvedValue(fundsOf(800, 0));
    port.postBond = vi.fn(async () => { throw new Error("Transfer: insufficient funds for instruction"); });
    await expect(studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow("The bond needs 1,000 pts; your wallet has 800 pts.");
  });

  it("refuses withdrawals during exposure, disputes and cooldown, then lets them through", async () => {
    const { port, studio } = setup({ mode: "real" });
    await studio.goLive();
    await studio.postBond({ amount: 2, mode: "real" });
    const c = port.st.creator!;
    c.exposure.real = 5n;
    await expect(studio.withdrawBond!({ amount: 1, mode: "real" })).rejects.toThrow(/still count against/);
    c.exposure.real = 0n; c.disputesOpen = 1;
    await expect(studio.withdrawBond!({ amount: 1, mode: "real" })).rejects.toThrow(/dispute is open/);
    c.disputesOpen = 0; c.lastExposureAt = T0 - 60;
    await expect(studio.withdrawBond!({ amount: 1, mode: "real" })).rejects.toThrow(/Cooldown: withdrawals open in 9 min/);
    port.advance(600);
    await expect(studio.withdrawBond!({ amount: 3, mode: "real" })).rejects.toThrow(/more than your bond/);
    await studio.withdrawBond!({ amount: 1, mode: "real" });
    expect(port.withdrawBond).toHaveBeenCalledWith({ amount: toBase("real", 1), mode: "real" });
    expect(studio.state()).toMatchObject({ bond: 1, withdrawable: 1 });
  });
});

describe("Launch coin", () => {
  const passed = (b: any) => ({ body: { status: "passed", checks: [{ id: "creator_bonded", pass: true }], signer: "Screen1111", tx: "attest-sig", contentHash: "ab".repeat(32), reasons: [], echo: JSON.parse(b.message) } });

  it("signs the agents audience into screen_coin when configured (409 and 503 answers reach the error toast as thrown messages)", async () => {
    let seen: any;
    const { studio } = setup({ agentsAudience: "https://agents.example", screen: (b) => { seen = JSON.parse(b.message); return passed(b); } });
    await studio.goLive(); await studio.postBond({ amount: 1000, mode: "play" });
    const it = studio.launchCoin({ sym: "KETTLE", name: "Kettle Club", pitch: "Vote.", mode: "play" });
    for (;;) { const r = await it.next(); if (r.done) break; }
    expect(seen.aud).toBe("https://agents.example");
    const busy = setup({ screen: () => ({ status: 503, body: { error: "The screening service is busy; try again in a minute" } }) });
    await busy.studio.goLive(); await busy.studio.postBond({ amount: 1000, mode: "play" });
    await expect((async () => { const g = busy.studio.launchCoin({ sym: "KETTLE", name: "Kettle Club", pitch: "Vote.", mode: "play" }); for (;;) { const r = await g.next(); if (r.done) break; } })()).rejects.toThrow(/busy/);
  });
  it("the mint key signs the very same message and the signature rides along (P6-14)", async () => {
    let body: any;
    const { port, studio } = setup({ screen: (b) => { body = b; return passed(b); } });
    await studio.goLive(); await studio.postBond({ amount: 1000, mode: "play" });
    const it = studio.launchCoin({ sym: "KETTLE", name: "Kettle Club", pitch: "Vote.", mode: "play" });
    for (;;) { const r = await it.next(); if (r.done) break; }
    expect(body.mintSignature).toBe("09".repeat(64));
    expect(port.signWithMint).toHaveBeenCalledWith(expect.objectContaining({ address: "FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq" }), new TextEncoder().encode(body.message));
  });
  it("screens with a signed request, then registers the coin with the screened uri", async () => {
    let seen: any;
    const { port, studio } = setup({ screen: (b) => { seen = JSON.parse(b.message); return passed(b); } });
    await studio.goLive();
    await studio.postBond({ amount: 1000, mode: "play" });
    const steps: string[] = [];
    const it = studio.launchCoin({ sym: "KETTLE", name: "Kettle Club", pitch: "Vote on the next stall.", mode: "play" });
    for (;;) { const r = await it.next(); if (r.done) break; steps.push(r.value.step); }
    expect(steps).toHaveLength(5);
    expect(seen).toMatchObject({ action: "screen_coin", authority: OWNER, payload: { mint: "FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq", name: "Kettle Club", symbol: "KETTLE", uri: "https://meta.test/FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq.json" } });
    expect(port.registerCoin).toHaveBeenCalledWith(expect.objectContaining({ name: "Kettle Club", symbol: "KETTLE", uri: "https://meta.test/FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq.json", mode: "play" }));
    expect(studio.state()).toMatchObject({ coinLaunched: "KETTLE", screening: { status: "passed", signer: "Screen1111", tx: "attest-sig" } });
    await expect(studio.launchCoin({ sym: "TWO", name: "Two", pitch: "", mode: "play" }).next()).rejects.toThrow(/one per creator/);
  });

  it("stops on a failed or held screening and never registers", async () => {
    const failed = setup({ screen: () => ({ body: { status: "failed", checks: [{ id: "symbol_unique", pass: false, detail: "ticker already used" }] } }) });
    await failed.studio.goLive(); await failed.studio.postBond({ amount: 1000, mode: "play" });
    const a = failed.studio.launchCoin({ sym: "BOTS", name: "Bots", pitch: "", mode: "play" });
    await a.next();
    await expect(a.next()).rejects.toThrow(/That ticker is already taken/);
    expect(failed.port.registerCoin).not.toHaveBeenCalled();
    expect(failed.studio.state().screening).toMatchObject({ status: "failed" });

    const held = setup({ screen: () => ({ body: { status: "held", checks: [] } }) });
    await held.studio.goLive(); await held.studio.postBond({ amount: 1000, mode: "play" });
    const b = held.studio.launchCoin({ sym: "HELD", name: "Held", pitch: "", mode: "play" });
    await b.next();
    await expect(b.next()).rejects.toThrow(/holding this coin/);
    expect(held.port.registerCoin).not.toHaveBeenCalled();
  });

  it("says why a held screening stopped, and what a passed screening without its on-chain record means", async () => {
    const held = setup({ screen: () => ({ body: { status: "held", checks: [], heldReason: "the name check timed out" } }) });
    await held.studio.goLive(); await held.studio.postBond({ amount: 1000, mode: "play" });
    const a = held.studio.launchCoin({ sym: "SLOW", name: "Slow", pitch: "", mode: "play" });
    await a.next();
    await expect(a.next()).rejects.toThrow("Screening couldn't finish: the name check timed out. Nothing was launched; try again in a minute.");
    expect(held.studio.state().screening).toMatchObject({ status: "held", heldReason: "the name check timed out" });
    expect(held.port.registerCoin).not.toHaveBeenCalled();

    const noRecord = setup({ screen: () => ({ body: { status: "passed", checks: [{ id: "symbol_unique", pass: true }], signer: "Screen1111", reasons: [] } }) });
    await noRecord.studio.goLive(); await noRecord.studio.postBond({ amount: 1000, mode: "play" });
    const b = noRecord.studio.launchCoin({ sym: "NOREC", name: "Norec", pitch: "", mode: "play" });
    await b.next();
    await expect(b.next()).rejects.toThrow("Screening passed, but its on-chain record didn't save. Nothing was launched; try again in a minute.");
    expect(noRecord.port.registerCoin).not.toHaveBeenCalled();
  });

  it("keeps the plain hold message when a held screening gives no reason", async () => {
    const held = setup({ screen: () => ({ body: { status: "held", checks: [], heldReason: null } }) });
    await held.studio.goLive(); await held.studio.postBond({ amount: 1000, mode: "play" });
    const a = held.studio.launchCoin({ sym: "PLAIN", name: "Plain", pitch: "", mode: "play" });
    await a.next();
    await expect(a.next()).rejects.toThrow("Screening is holding this coin for review; nothing was launched");
    expect(held.studio.state().screening?.heldReason).toBeUndefined();
  });

  it("needs a bond and the screening service", async () => {
    const noAgents = setup();
    await expect(noAgents.studio.launchCoin({ sym: "AAA", name: "A", pitch: "", mode: "play" }).next()).rejects.toThrow(/VITE_AGENTS_URL/);
    const noBond = setup({ screen: passed });
    await noBond.studio.goLive();
    await expect(noBond.studio.launchCoin({ sym: "AAA", name: "A", pitch: "", mode: "play" }).next()).rejects.toThrow(/Post a bond first/);
  });
});

describe("Show pack and host console", () => {
  const QS = [{ q: "Is the line over 20 people?", answer: "YES" as const }, { q: "Is the skewer squid?", answer: "NO" as const }];

  it("commits a salted pack root, opens a question as a call, reveals and settles", async () => {
    const { port, http, studio, shows } = setup();
    await expect(shows.commitPack({ title: "t", questions: QS })).rejects.toThrow(/registers you/);
    await studio.goLive();
    const pack = await shows.commitPack({ title: "Night market", questions: QS });
    // Root = sha256 of the leaves; each leaf = sha256(question_hash | answer | salt).
    const leaves = await Promise.all(pack.questions.map(async (q: any) => packLeaf(await actions.proof.questionHash(q.q), q.answer === "YES" ? OUTCOME.YES : OUTCOME.NO, Uint8Array.from(q.salt.match(/../g).map((h: string) => parseInt(h, 16))))));
    expect(toHex(await packRoot(leaves))).toBe(pack.root);
    expect(toHex(port.st.packs[0]!.root)).toBe(pack.root);
    expect(port.st.packs[0]!.subject).toBe(await actions.proof.packSubject(OWNER as never, pack.id));

    const o = await shows.open(0);
    expect(port.openQuestion).toHaveBeenCalledWith(expect.objectContaining({ stream: STREAM_PLAY, answer: OUTCOME.YES }));
    expect(http.calls.some((c) => c.url.endsWith("/studio/calls") && JSON.parse(c.body.message).payload.callId === o.callId)).toBe(true);
    await expect(shows.open(0)).rejects.toThrow(/already open/);
    expect(shows.calls!()[0]).toMatchObject({ callId: o.callId, status: "open", yes: 0, no: 0 });

    // Before the watch window ends: reveal locks and posts the verdict, settle waits.
    port.advance(13);
    const r = await shows.reveal(0);
    expect(r.ok).toBe(true);
    expect(shows.calls!()[0]).toMatchObject({ status: "locked", revealed: true, answer: "YES", verdict: "provisional" });
    port.advance(40);
    await shows.settle!(0);
    expect(shows.calls!()[0]!.status).toBe("settled");
  });

  it("a commit that fails keeps the previous pack on this device (its answers are not wiped)", async () => {
    const storage = memStorage();
    const { port, studio, shows } = setup({ storage });
    await studio.goLive();
    const first = await shows.commitPack({ title: "first", questions: QS });
    const keyOf = () => `onair.studio.pack.${OWNER}`;
    const storedBefore = storage.getItem(keyOf());
    (port.commitPack as any).mockRejectedValueOnce(new Error("rpc down"));
    await expect(shows.commitPack({ title: "second", questions: QS })).rejects.toThrow(/rpc down/);
    expect(storage.getItem(keyOf())).toBe(storedBefore); // the device copy is the first pack, untouched (not the draft, not blank)
    expect(shows.pack()!.id).toBe(first.id);
    expect(shows.pack()!.questions.map((q: any) => q.answer)).toEqual(["YES", "NO"]);
    // and a later session still finds it in storage (the draft did not replace it)
    const open = await shows.open(0);
    expect(open.callId).toBeTruthy();
  });

  it("reports a hash mismatch instead of paying", async () => {
    const { port, studio, shows } = setup();
    await studio.goLive();
    await shows.commitPack({ title: "x", questions: QS });
    await shows.open(1);
    const callId = shows.calls!()[1]!.callId;
    port.st.commits.set(callId, { hash: "00".repeat(32) });
    const r = await shows.reveal(1);
    expect(r.ok).toBe(false);
  });

  it("lists disputes on the creator's calls and cranks draw, rule and lapse", async () => {
    const { port, studio, shows } = setup();
    await studio.goLive();
    await shows.commitPack({ title: "x", questions: QS });
    const { callId } = await shows.open(0);
    port.st.disputes.push(
      { verdict: "V1", subject: callId, disputer: "Disputer111111111111111111111111111111111", claimedOutcome: 2, bond: toBase("play", 100), mode: "play", status: DISPUTE_STATUS.OPEN, openedAt: T0 },
      { verdict: "V2", subject: "Other", disputer: "D2", claimedOutcome: 1, bond: toBase("play", 100), mode: "play", status: DISPUTE_STATUS.OPEN, openedAt: T0 - 7 * 3600 },
    );
    const sub = shows.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    let ds = shows.disputes!();
    expect(ds[0]).toMatchObject({ id: "V1", question: QS[0]!.q, status: "open", next: "draw", bond: 1, lapseAt: (T0 + 6 * 3600) * 1000 });
    expect(ds[1]).toMatchObject({ id: "V2", next: "lapse" });
    await shows.advanceDispute!("V1");
    expect(port.drawPanel).toHaveBeenCalledWith("V1");
    expect(shows.disputes!()[0]!.next).toBeUndefined(); // panel voting
    port.advance(601);
    await shows.advanceDispute!("V2");
    expect(port.lapseDispute).toHaveBeenCalledWith("V2");
    ds = shows.disputes!();
    expect(ds[1]!.status).toBe("lapsed");
    expect(ds[0]!.next).toBe("rule");
    await shows.advanceDispute!("V1");
    expect(shows.disputes!()[0]!.status).toBe("upheld");
    sub();
  });

  it("keeps the pack (salts included) on this device across reloads, per wallet", async () => {
    const storage = memStorage();
    const port = fakePort();
    const mk = () => createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "http://proof.test", feedKeyPins: [WORKER_KEY], fetch: fakeHttp({ "/studio/config": () => ({ body: { feedKeys: [WORKER_KEY] } }), "/studio/streams$": () => ({ body: { streamKey: "k1234567", ingestUrl: "u", kind: "rtmp" } }) }).f, storage, now: () => port.nowSecs() * 1000 });
    const a = mk();
    await a.studio.goLive();
    const pack = await a.shows.commitPack({ title: "kept", questions: QS });
    const b = mk();
    expect(b.shows.pack()).toMatchObject({ id: pack.id, root: pack.root });
  });
});

describe("fin-off2: a creator without a real bond prepays its frame-proof fee from its own wallet", () => {
  const PAYER = "3aDoXVVpFcmS5ApSEPZNnai4Q3d6RuRKxSghs78Q8Pn7";
  const QS = [{ q: "Is the line over 20 people?", answer: "YES" as const }, { q: "Is the skewer squid?", answer: "NO" as const }];
  it("the worker's credit_required refusal is kept (not silently dropped), payFrameFees sends one transfer to the payer, posts its signature and registers the waiting calls", async () => {
    let credited = 0; const registered: string[] = []; let refuse = true;
    const { port, studio, shows, http } = setup({
      config: () => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp", payer: PAYER, callFeeLamports: 2_500_000, minBondLamports: 100_000_000 } }),
      calls: (b) => { const id = JSON.parse(b.message).payload.callId; if (refuse) return { status: 400, body: { error: "credit_required: this creator has no bond" } }; registered.push(id); return { body: { callId: id } }; },
      credit: (b) => { credited += 1; expect(JSON.parse(b.message).payload.feeTx).toBe("sig-transfer"); refuse = false; return { body: { credit: 50_000_000 } }; },
    });
    const sent: { to: string; lamports: bigint }[] = [];
    port.sendLamports = async (to, lamports) => { sent.push({ to, lamports }); return "sig-transfer"; };
    await studio.goLive();
    await shows.commitPack({ title: "t", questions: QS });
    const o = await shows.open(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(shows.frameFees!()).toMatchObject({ unfunded: 1, perCallLamports: 2_500_000, payer: PAYER, minBondLamports: 100_000_000 });
    const r = await shows.payFrameFees!();
    expect(sent).toEqual([{ to: PAYER, lamports: 2_500_000n * 20n }]); // one transfer, to the payer, never more than asked
    expect(credited).toBe(1);
    expect(registered).toEqual([o.callId]); // the waiting call was registered after the payment
    expect(r).toMatchObject({ remaining: 0 });
    expect(shows.frameFees!()).toBeUndefined();
    expect(http.calls.some((c) => c.url.endsWith("/studio/credit"))).toBe(true);
  });
  it("ZR5 M4: a payment whose credit failed is remembered per wallet and credited FIRST on the next try (also after a reload): no second transfer, no stranded payment", async () => {
    const storage = memStorage();
    let down = true; const posted: string[] = []; const registered: string[] = [];
    const mk = () => {
      const x = setup({
        storage,
        config: () => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp", payer: PAYER, callFeeLamports: 2_500_000, minBondLamports: 100_000_000 } }),
        calls: (b) => { const id = JSON.parse(b.message).payload.callId; if (!posted.length) return { status: 400, body: { error: "credit_required: this creator has no bond" } }; registered.push(id); return { body: { callId: id } }; },
        credit: (b) => { posted.push(JSON.parse(b.message).payload.feeTx); return down ? { status: 503, body: { error: "worker is restarting" } } : { body: { credit: 50_000_000 } }; },
      });
      return x;
    };
    const a = mk();
    const sent: bigint[] = [];
    a.port.sendLamports = async (_to, lamports) => { sent.push(lamports); return `sig-${sent.length}`; };
    await a.studio.goLive();
    await a.shows.commitPack({ title: "t", questions: QS });
    await a.shows.open(0);
    await new Promise((r) => setTimeout(r, 30));
    await expect(a.shows.payFrameFees!()).rejects.toThrow(/sig-1.*will not be paid twice/);
    expect(sent).toHaveLength(1);
    // a retry in the same page: the SAME signature is posted again, no new transfer
    await expect(a.shows.payFrameFees!()).rejects.toThrow(/sig-1/);
    expect(sent).toHaveLength(1);
    expect(posted).toEqual(["sig-1", "sig-1"]);
    // after a reload (a new page object over the same storage) with the worker back: credited, the waiting call registered, the memory cleared
    down = false;
    const b = mk();
    b.port.sendLamports = async (_to, lamports) => { sent.push(lamports); return `sig-${sent.length}`; };
    await b.studio.goLive();
    await b.shows.commitPack({ title: "t2", questions: QS }).catch(() => undefined);
    const r = await b.shows.payFrameFees!();
    expect(sent).toHaveLength(1); // still the one transfer
    expect(posted.at(-1)).toBe("sig-1");
    expect(r).toMatchObject({ credit: 50_000_000, calls: 20 });
    // paid and credited: the next payment is a new transfer
    await b.shows.payFrameFees!();
    expect(sent).toHaveLength(2);
  });
  it("ZR5 M4: 'already credited' on the retry (the first attempt landed, its answer was lost) finishes that payment without a second transfer", async () => {
    const storage = memStorage(); let n = 0; const registered: string[] = [];
    const { port, studio, shows } = setup({
      storage,
      config: () => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp", payer: PAYER, callFeeLamports: 2_500_000, minBondLamports: 100_000_000 } }),
      calls: (b) => { const id = JSON.parse(b.message).payload.callId; if (!n) return { status: 400, body: { error: "credit_required: this creator has no bond" } }; registered.push(id); return { body: { callId: id } }; },
      credit: () => { n += 1; return n === 1 ? { status: 503, body: { error: "worker is restarting" } } : { status: 400, body: { error: "that fee transaction was already credited" } }; },
    });
    const sent: bigint[] = [];
    port.sendLamports = async (_to, l) => { sent.push(l); return "sig-1"; };
    await studio.goLive();
    await shows.commitPack({ title: "t", questions: QS });
    const o = await shows.open(0);
    await new Promise((r) => setTimeout(r, 30));
    await expect(shows.payFrameFees!()).rejects.toThrow(/sig-1/);
    await expect(shows.payFrameFees!()).resolves.toMatchObject({ remaining: 0 });
    expect(sent).toHaveLength(1);
    expect(registered).toEqual([o.callId]);
  });
  it("a wallet that cannot send, or a worker that does not take prepaid fees, says so in plain words", async () => {
    const { studio, shows } = setup();
    await studio.goLive();
    await expect(shows.payFrameFees!()).rejects.toThrow(/does not take prepaid frame fees/);
  });
});

describe("mock mode stays a labelled sample", () => {
  it("marks studio state and screening as sample data", async () => {
    expect(mock.studio.state()).toMatchObject({ source: "sample", ingest: { kind: "sample" } });
    await mock.studio.connectGame({ game: "Lichess", key: BRIDGE_KEY });
    expect(mock.studio.state()).toMatchObject({ feedKey: BRIDGE_KEY, bridgeStatus: { via: "sample" } });
    await expect(mock.studio.withdrawBond!({ amount: 1, mode: "play" })).rejects.toThrow();
  });
});

describe("P6-01 Launch a market: every template opens something real on chain", () => {
  const input = (template: LaunchTemplate, extra: Partial<LaunchInput> = {}): LaunchInput => ({ template, question: "Does Nova finish the noodles?", dur: "5m", exposure: 1.5, mode: "play", ...extra });
  it("30-second call: open_call alone, the question published to the indexer and the call registered with the worker", async () => {
    const seen: any[] = [];
    const { port, http, studio, shows } = setup({ indexer: (b) => { seen.push(b); return { body: { ok: true } }; } });
    await studio.goLive();
    const call = "CallAddr1111111111111111111111111111111111111";
    port.openCall = vi.fn(async () => ({ ...tx(), call }));
    port.call = async () => ({ address: call, index: 1, phase: CALL_PHASE.OPEN, outcome: 0, questionHash: "", openedAt: T0, lockAt: T0 + 12, watchEndsAt: T0 + 42, yesPool: 0n, noPool: 0n });
    const r = await shows.launch!(input("call"));
    expect(r).toMatchObject({ kind: "call", id: call });
    expect(port.openCall).toHaveBeenCalledWith({ stream: STREAM_PLAY, questionHash: await actions.proof.questionHash("Does Nova finish the noodles?") });
    await new Promise((res) => setTimeout(res, 20));
    expect(seen).toHaveLength(1);
    expect(http.calls.some((c) => c.url.endsWith("/studio/calls") && JSON.parse(c.body.message).payload.callId === call)).toBe(true);
  });
  it.each([["seg", 0], ["ou", 0], ["h2h", 0]] as const)("%s: a funded market sized by the max exposure (points in Play), 50%% seed, 10-minute duration at 30s", async (t, kind) => {
    const { port, studio, shows } = setup();
    await studio.goLive();
    port.launchMarket = vi.fn(async () => ({ ...tx(), market: "MarketLink111", marketId: "1" }));
    const r = await shows.launch!(input(t, { dur: "30s" }));
    expect(r).toMatchObject({ kind: "market", id: "MarketLink111", title: "Market is on air" });
    const a = (port.launchMarket as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(a).toMatchObject({ stream: STREAM_PLAY, mode: "play", kind, initialPriceBps: 5000, liquidity: toBase("play", 150), name: "Does Nova finish the noodles?".slice(0, 32) });
    expect(a.endTs - Math.floor(port.nowSecs())).toBe(600);
    expect(a.perp).toBeUndefined();
  });
  it("season perp: a SEASON-kind market and its perp, the perp's address is what is reported", async () => {
    const { port, studio, shows } = setup();
    await studio.goLive();
    port.launchMarket = vi.fn(async () => ({ ...tx(), market: "ML", marketId: "9", perp: "PerpMkt1", perpTx: "perpsig" }));
    const r = await shows.launch!(input("perp", { question: "Nova season wins" }));
    expect(r).toMatchObject({ kind: "perp", id: "PerpMkt1", tx: "perpsig" });
    expect((port.launchMarket as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ kind: 2, perp: { sym: "NOVASEASON" } });
  });
  it("a refused market (bond short, no co-signer) is an error, never a success", async () => {
    const { port, studio, shows } = setup();
    await studio.goLive();
    port.launchMarket = vi.fn(async () => { throw new Error("Your bond covers 0 pts more market liquidity"); });
    await expect(shows.launch!(input("seg"))).rejects.toThrow(/bond/);
  });
  it("game show: opens the next unopened question of the committed pack, and refuses without a pack", async () => {
    const { studio, shows } = setup();
    await studio.goLive();
    await expect(shows.launch!(input("show"))).rejects.toThrow(/Commit a pack/);
    await shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }, { q: "Does the cook win?", answer: "NO" }] });
    const a = await shows.launch!(input("show"));
    const b = await shows.launch!(input("show"));
    expect(a.title).toBe("Game show is on air"); expect(a.body).toMatch(/Question 1 of 2/); expect(b.body).toMatch(/Question 2 of 2/);
    await expect(shows.launch!(input("show"))).rejects.toThrow(/already open/);
  });
  it("viewer challenge: a one-milestone fund on the creator's coin, the goal from the exposure, 24 h to raise", async () => {
    const texts: string[] = [];
    const { port, studio, shows } = setup({ text: (b) => { texts.push(JSON.parse(b.message).payload.text); return { body: { hash: "x" } }; } });
    await studio.goLive();
    await expect(shows.launch!(input("chal"))).rejects.toThrow(/Show Coin first/);
    port.st.coins.push({ mint: "Mint1", symbol: "KETTLE" });
    port.coinOf = async () => ({ mint: "Mint1", symbol: "KETTLE", mode: "play" as const });
    port.createFund = vi.fn(async () => ({ ...tx(), fund: "Fund1" }));
    const r = await shows.launch!(input("chal"));
    expect(r).toMatchObject({ kind: "fund", id: "Fund1" });
    const a = (port.createFund as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(a).toMatchObject({ mint: "Mint1", goal: toBase("play", 150) });
    expect(a.deadline - Math.floor(port.nowSecs())).toBe(86_400);
    expect(Buffer.from(a.titleHash).toString("hex")).toBe(toHex(await actions.proof.questionHash("Does Nova finish the noodles?")));
    expect(texts).toContain("Does Nova finish the noodles?"); // the wording is published to the text store before the fund opens
    port.coinOf = async () => ({ mint: "Mint1", mode: "real" as const });
    await expect(shows.launch!(input("chal"))).rejects.toThrow(/Real mode/);
  });
  it("a challenge or vote whose wording cannot be published opens nothing (P6-03)", async () => {
    const { port, studio, shows } = setup({ text: () => ({ status: 503, body: { error: "text store is full" } }) });
    await studio.goLive();
    port.coinOf = async () => ({ mint: "Mint1", mode: "play" as const });
    port.createFund = vi.fn(async () => ({ ...tx(), fund: "Fund1" }));
    port.createVote = vi.fn(async () => ({ ...tx(), vote: "Vote1" }));
    await expect(shows.launch!(input("chal"))).rejects.toThrow(/text store is full.*Nothing was opened/);
    await expect(shows.launch!(input("vote"))).rejects.toThrow(/Nothing was opened/);
    expect(port.createFund).not.toHaveBeenCalled(); expect(port.createVote).not.toHaveBeenCalled();
  });
  it("holder vote: a SIGNAL vote on the coin, its length clamped to the program's limits", async () => {
    const { port, studio, shows } = setup({ text: () => ({ body: { hash: "x" } }) });
    await studio.goLive();
    port.coinOf = async () => ({ mint: "Mint1", mode: "play" as const });
    port.voteLimits = async () => ({ min: 120, max: 3600 });
    port.createVote = vi.fn(async () => ({ ...tx(), vote: "Vote1" }));
    expect(await shows.launch!(input("vote", { dur: "30s" }))).toMatchObject({ kind: "vote", id: "Vote1" });
    expect(await shows.launch!(input("vote", { dur: "Stream" }))).toMatchObject({ kind: "vote" });
    const calls = (port.createVote as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(calls.map((c) => c.durationSecs)).toEqual([120, 3600]);
    expect(calls[0]).toMatchObject({ mint: "Mint1", action: 0 });
  });
  it("needs a registered creator, a stream and a written question", async () => {
    const { studio, shows } = setup();
    await expect(shows.launch!(input("call"))).rejects.toThrow(/register as a creator|registers you as a creator/);
    await studio.goLive();
    await expect(shows.launch!(input("call", { question: "x" }))).rejects.toThrow(/Write the question/);
  });
  it("mock mode has a sample launch (the preview's Launch tab puts calls on air)", () => {
    expect(typeof (mock.shows as { launch?: unknown }).launch).toBe("function");
  });
});

describe("pack secrets (P6-05)", () => {
  const mk = (storage: ReturnType<typeof memStorage>, backups: Map<string, any>, port = fakePort(), extra: Partial<Parameters<typeof createSolanaStudio>[0]> = {}) => {
    const http = fakeHttp({
      "/studio/config": () => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp" } }),
      "/studio/streams$": () => ({ body: { streamKey: "key-abc-123456", ingestUrl: "rtmp://127.0.0.1:1955/live", kind: "rtmp", streamId: "studio-1" } }),
      "/v1/follows/session": () => ({ body: { token: "ab".repeat(32), expiresAt: Math.floor(Date.now() / 1000) + 3600 } }),
      "/v1/pack-backups/": (b, url) => {
        const hash = url.split("/").pop()!;
        if (b) { backups.set(hash, b); return { body: { ok: true } }; }
        return backups.has(hash) ? { body: { ciphertext: backups.get(hash).ciphertext } } : { status: 404, body: { error: "none" } };
      },
    });
    const calls = http.calls;
    const f = (async (url: string, init?: RequestInit) => (init?.method === "PUT" || init?.method === undefined) ? http.f(url, init) : http.f(url, init)) as typeof fetch;
    const s = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "http://proof.test", feedKeyPins: [WORKER_KEY], indexerUrl: "http://indexer.test", fetch: f, storage, now: () => port.nowSecs() * 1000, pollMs: 60_000, ...extra });
    return { port, calls, ...s };
  };
  const settle = () => new Promise((r) => setTimeout(r, 50));
  it("keeps no answer or salt in plain storage, yet reopens after a reload", async () => {
    const storage = memStorage(); const backups = new Map();
    const a = mk(storage, backups);
    await a.studio.goLive();
    await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }, { q: "Second?", answer: "NO" }] });
    await settle();
    const raw = storage.getItem(`onair.studio.pack.${a.port.owner()}`)!;
    const plain = JSON.parse(raw);
    expect(plain.questions[0].answer).toBeUndefined();
    expect(plain.questions[0].salt).toBeUndefined();
    expect(plain.sealed).toBeTruthy();
    expect(backups.size).toBe(1);
    // a fresh page: only the stored copy remains
    const b = mk(storage, backups, a.port);
    expect(b.shows.pack()?.questions[0]?.salt).toBeUndefined();
    await b.shows.open(0);
    expect(b.port.openQuestion).toHaveBeenCalledOnce();
  });
  it("seals the pack on the device BEFORE the commit transaction, and sends nothing when the wallet refuses (P6-05)", async () => {
    const storage = memStorage(); const backups = new Map();
    const a = mk(storage, backups);
    await a.studio.goLive();
    const order: string[] = [];
    const real = a.port.signMessage;
    a.port.signMessage = async (m) => { order.push("sign"); return real(m); };
    a.port.commitPack = vi.fn(async () => { order.push("commit"); expect(JSON.parse(storage.getItem(`onair.studio.pack.${a.port.owner()}`)!).sealed).toBeTruthy(); return tx(); });
    await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    expect(order.slice(0, 3)).toEqual(["sign", "sign", "commit"]); // the key signature (signed twice: a wallet must sign it the same way again) comes first
    // a wallet that refuses the key signature: nothing is committed, nothing is kept
    const b = mk(memStorage(), new Map());
    await b.studio.goLive();
    b.port.signMessage = async () => { throw new Error("User rejected the request"); };
    b.port.commitPack = vi.fn(async () => tx());
    await expect(b.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] })).rejects.toThrow(/could not be sealed.*Nothing was committed/);
    expect(b.port.commitPack).not.toHaveBeenCalled();
    expect(b.shows.pack()).toBeUndefined();
  });
  it("tells the user when the backup did not go through, and a retry saves it (P6-05)", async () => {
    let refuse = true;
    const storage = memStorage();
    const port = fakePort();
    const http = fakeHttp({
      "/studio/config": () => ({ body: { feedKeys: [WORKER_KEY], ingest: "rtmp" } }),
      "/studio/streams$": () => ({ body: { streamKey: "key-abc-123456", ingestUrl: "rtmp://127.0.0.1:1955/live", kind: "rtmp", streamId: "studio-1" } }),
      "/v1/pack-backups/": () => (refuse ? { status: 413, body: { error: "ciphertext must be 1 to 98304 bytes" } } : { body: { ok: true } }),
    });
    const s = createSolanaStudio({ port, mode: { get: () => "play", subscribe: () => () => {} }, proofUrl: "http://proof.test", feedKeyPins: [WORKER_KEY], indexerUrl: "http://indexer.test", fetch: http.f, storage, now: () => port.nowSecs() * 1000, pollMs: 60_000 });
    await s.studio.goLive();
    const p = await s.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    expect(p.backup).toMatchObject({ state: "failed", reason: expect.stringMatching(/98304/) });
    expect(JSON.parse(storage.getItem(`onair.studio.pack.${port.owner()}`)!).sealed).toBeTruthy(); // still kept on the device
    refuse = false;
    expect(await s.shows.backupPack!()).toMatchObject({ state: "saved" });
  });
  it("a pack committed before the sealed format still opens: its plain answers are used, not refused (P6-05)", async () => {
    const storage = memStorage(); const port = fakePort();
    const a = mk(storage, new Map(), port);
    await a.studio.goLive();
    const salt = "11".repeat(32);
    const q = { q: "Does the boss die?", answer: "YES", salt, hash: toHex(await actions.proof.questionHash("x")) };
    storage.setItem(`onair.studio.pack.${port.owner()}`, JSON.stringify({ id: "old", title: "old", root: "ab".repeat(32), questions: [q], committedAt: 1, subject: "S", tx: "t", calls: {} }));
    const b = mk(storage, new Map(), port);
    await b.shows.open(0);
    expect(b.port.openQuestion).toHaveBeenCalledOnce();
    expect(Buffer.from((b.port.openQuestion as unknown as { mock: { calls: { salt: Uint8Array }[][] } }).mock.calls[0]![0]!.salt).toString("hex")).toBe(salt);
  });
  it("the pack key message is domain separated (v3): it names the app (a stable id, not the origin) and the pack and warns, and is never the old bare text (P6-05 low)", async () => {
    const a = mk(memStorage(), new Map());
    await a.studio.goLive();
    const seen: string[] = [];
    a.port.signMessage = async (m) => { seen.push(new TextDecoder().decode(m)); return new Uint8Array(64).fill(7); };
    const p = await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    const m = seen.find((x) => x.startsWith("Onair pack key"))!;
    expect(m.startsWith("Onair pack key v3\n")).toBe(true);
    expect(m).toMatch(/Never sign it for another site/);
    expect(m).toContain("app: onair\n");
    expect(m).not.toMatch(/https?:|localhost/);
    expect(m).toContain(`pack: ${p.root}`);
    expect(seen.some((x) => x.startsWith("Onair pack key v1:"))).toBe(false);
  });
  it("a wallet that signs the same message differently each time is refused before anything is committed (P6-05 low)", async () => {
    const a = mk(memStorage(), new Map());
    await a.studio.goLive();
    a.port.signMessage = async () => crypto.getRandomValues(new Uint8Array(64));
    a.port.commitPack = vi.fn(async () => tx());
    await expect(a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] })).rejects.toThrow(/differently every time.*Nothing was committed/);
    expect(a.port.commitPack).not.toHaveBeenCalled();
  });
  it("a pack sealed under the v1 key message still opens (one extra signature), and recovery reads the backup with the owner's indexer session (P6-05 low)", async () => {
    const sigOf = async (m: Uint8Array) => Uint8Array.from({ length: 64 }, (_, i) => (m[i % m.length]! * 3 + i) & 255);
    const storage = memStorage(); const backups = new Map();
    const a = mk(storage, backups);
    await a.studio.goLive();
    a.port.signMessage = sigOf;
    const p = await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    await settle();
    // re-seal the stored blob the way the first version did
    const key = `onair.studio.pack.${a.port.owner()}`;
    const stored = JSON.parse(storage.getItem(key)!);
    const blob = await unseal<unknown>(await masterKey(await sigOf(packKeyMessageV3(p.root))), stored.sealed, true);
    stored.sealed = await seal(await masterKey(await sigOf(legacyPackKeyMessage(p.root))), blob);
    storage.setItem(key, JSON.stringify(stored));
    const b = mk(storage, backups, a.port);
    b.port.signMessage = sigOf;
    await b.shows.open(0);
    expect(b.port.openQuestion).toHaveBeenCalledOnce();
    // recovery asks the indexer for a session first and sends it with the read
    a.port.commitmentsOf = async () => [{ subject: "S", hash: p.root, committedAt: 1 }];
    const f = mk(memStorage(), backups, a.port);
    f.port.signMessage = sigOf;
    await f.shows.recoverPack!();
    const read = f.calls.find((c) => c.url.includes(`/v1/pack-backups/${p.root}`));
    expect(read).toBeDefined();
    expect(f.calls.some((c) => c.url.endsWith("/v1/follows/session"))).toBe(true);
  });
  const sigOf = async (m: Uint8Array) => Uint8Array.from({ length: 64 }, (_, i) => (m[i % m.length]! * 3 + i + m.length) & 255);
  const atOrigin = async (origin: string, f: () => Promise<void>) => {
    const had = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", { value: { origin }, configurable: true, writable: true });
    try { await f(); } finally { if (had) Object.defineProperty(globalThis, "location", had); else delete (globalThis as { location?: unknown }).location; }
  };
  it("a pack sealed on one origin opens on another (the key does not depend on the origin), also after a preview -> production move (fin-off2)", async () => {
    const storage = memStorage(); const backups = new Map();
    let root = "";
    const port1 = fakePort();
    await atOrigin("https://preview-abc.vercel.app", async () => {
      const a = mk(storage, backups, port1);
      await a.studio.goLive(); a.port.signMessage = sigOf;
      root = (await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] })).root;
      await settle();
    });
    await atOrigin("https://onair.fun", async () => {
      const b = mk(storage, backups, port1);
      b.port.signMessage = sigOf;
      await b.shows.open(0);
      expect(b.port.openQuestion).toHaveBeenCalledOnce();
      expect(root).not.toBe("");
    });
  });
  it("a pack sealed by the v2 build on a preview origin opens on the production origin when that origin is configured, and says so when it is not (fin-off2)", async () => {
    const storage = memStorage(); const backups = new Map();
    let root = "";
    const a = mk(storage, backups);
    await a.studio.goLive(); a.port.signMessage = sigOf;
    const p = await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    root = p.root; await settle();
    // re-seal the stored blob the way the v2 build did, on another origin
    const key = `onair.studio.pack.${a.port.owner()}`;
    const stored = JSON.parse(storage.getItem(key)!);
    const blob = await unseal<unknown>(await masterKey(await sigOf(packKeyMessageV3(root))), stored.sealed, true);
    stored.sealed = await seal(await masterKey(await sigOf(packKeyMessage(root, "https://preview-xyz.vercel.app"))), blob);
    storage.setItem(key, JSON.stringify(stored));
    await atOrigin("https://onair.fun", async () => {
      const unconfigured = mk(storage, backups, a.port);
      unconfigured.port.signMessage = sigOf;
      await expect(unconfigured.shows.open(0)).rejects.toThrow();
      const configured = mk(storage, backups, a.port, { packOrigins: ["https://preview-xyz.vercel.app"] });
      configured.port.signMessage = sigOf;
      await configured.shows.open(0);
      expect(configured.port.openQuestion).toHaveBeenCalledOnce();
    });
  });
  it("Recover reports the backups it could not open instead of skipping them, and asks the wallet for each key once per pack (fin-off2)", async () => {
    const backups = new Map();
    const a = mk(memStorage(), backups);
    await a.studio.goLive(); a.port.signMessage = sigOf;
    const p = await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    await settle();
    const good = p.root;
    const lost = "cd".repeat(32), v1 = "ef".repeat(32);
    // a backup sealed under a key this wallet cannot reproduce, and one sealed by a v1 build
    backups.set(lost, { ciphertext: await seal(await masterKey(Uint8Array.from({ length: 64 }, (_, i) => i + 9)), { x: 1 }) });
    backups.set(v1, { ciphertext: await seal(await masterKey(await sigOf(legacyPackKeyMessage(v1))), { x: 1 }) });
    a.port.commitmentsOf = async () => [{ subject: "S1", hash: lost, committedAt: 3 }, { subject: "S2", hash: v1, committedAt: 2 }, { subject: "S", hash: good, committedAt: 1 }];
    const f = mk(memStorage(), backups, a.port);
    const prompts: string[] = [];
    f.port.signMessage = async (m) => { prompts.push(new TextDecoder().decode(m)); return sigOf(m); };
    const r = await f.shows.recoverPack!();
    expect(r?.root).toBe(good);
    const issues = f.shows.recoverIssues!();
    expect(issues.map((i) => i.root).sort()).toEqual([lost, v1].sort());
    expect(issues.every((i) => /could not be opened|rebuild|not a question pack/.test(i.reason))).toBe(true);
    // each pack's older keys are signed once (v2 for this origin, then v1), never repeated within the run
    expect(new Set(prompts).size).toBe(prompts.length);
  });
  it("recovers the pack from the indexer backup when the browser copy is gone, and refuses a backup that does not match the chain", async () => {
    const backups = new Map();
    const a = mk(memStorage(), backups);
    await a.studio.goLive();
    const p = await a.shows.commitPack({ title: "t", questions: [{ q: "Does the boss die?", answer: "YES" }] });
    await settle();
    a.port.commitmentsOf = async () => [{ subject: "S", hash: p.root, committedAt: 1 }];
    const fresh = mk(memStorage(), backups, a.port);
    const r = await fresh.shows.recoverPack!();
    expect(r?.root).toBe(p.root);
    expect(r?.questions[0]?.answer).toBe("YES");
    // the same blob under another root is not trusted
    const other = new Map([["f".repeat(64), backups.get(p.root)]]);
    a.port.commitmentsOf = async () => [{ subject: "S", hash: "f".repeat(64), committedAt: 1 }];
    expect(await mk(memStorage(), other, a.port).shows.recoverPack!()).toBeUndefined();
  });
});

describe("screen share opt-in (P6-21)", () => {
  it("sends allowScreenShare only when the creator ticked it", async () => {
    const a = setup(); await a.studio.goLive();
    const b = setup(); await b.studio.goLive({ allowScreenShare: true });
    const payload = (h: ReturnType<typeof setup>) => JSON.parse(h.http.calls.find((c) => c.url.endsWith("/studio/streams"))!.body.message).payload;
    expect(payload(a).allowScreenShare).toBeUndefined();
    expect(payload(b).allowScreenShare).toBe(true);
  });
});
