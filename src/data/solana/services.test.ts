/** Data-layer unit tests for the Solana services, on a fake ChainPort (no RPC, no validator). */
import { describe, expect, it, vi } from "vitest";
import { frameLeaf, frameMerkleRoot, toHex } from "@onair/sdk";
import { questions, streams } from "../fixtures";
import { winPayout } from "../math";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { CallView, ChainPort, RideView, TxResult } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000; // unix seconds
const flush = () => new Promise((r) => setTimeout(r, 30));
const sha = async (s: string) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const tx = (name?: string, data: Record<string, unknown> = {}): TxResult => ({ signature: `sig${Math.random().toString(36).slice(2, 10)}`, events: name ? [{ name, data }] : [] });

function fakePort() {
  let owner: string | undefined;
  const ownerSubs = new Set<() => void>();
  const accSubs = new Map<string, Set<() => void>>();
  const st = {
    streams: new Map<string, { mode: Mode; nextCall: number; activeRide?: string }>(),
    calls: new Map<string, CallView>(),
    rides: new Map<string, RideView>(),
    balances: { play: 0n, real: 0n } as Record<Mode, bigint>,
    eligible: false,
    verdicts: new Map<string, { outcome: number; status: number; grade: number }>(),
    frames: new Map<string, { root: string; frameCount: number }>(),
    perps: new Map<string, bigint>(),
    positions: new Map<string, { entry: bigint; koYes: bigint; reserve: bigint }>(),
    marketStatus: 0, marketOutcome: 0,
  };
  const touch = (a: string) => accSubs.get(a)?.forEach((cb) => cb());
  const port: ChainPort & { st: typeof st; touch: typeof touch } = {
    st, touch,
    owner: () => owner,
    onOwner: (cb) => { ownerSubs.add(cb); return () => ownerSubs.delete(cb); },
    connect: vi.fn(async () => { owner = "Owner1111111111111111111111111111111111111"; ownerSubs.forEach((cb) => cb()); return owner; }),
    nowSecs: () => T0,
    stream: async (a) => { const s = st.streams.get(a); return s && { address: a, mode: s.mode, isHouse: true, nextCall: s.nextCall, activeRide: s.activeRide, creator: "C" }; },
    call: async (a) => st.calls.get(a),
    callAt: async (s, i) => { const address = `${s}:call:${i}`; return { address, view: st.calls.get(address) }; },
    ride: async (a) => st.rides.get(a),
    callPosition: async () => ({ yes: 0n, no: 100_000_000n, claimed: false, payout: 0n }),
    rider: async () => undefined,
    balances: async () => ({ ...st.balances }),
    eligible: async () => st.eligible,
    perp: async (a) => (st.perps.has(a) ? { address: a, mode: "play", lastMark: st.perps.get(a)!, lastMarkTs: T0, borrowBpsHour: 2, maxLeverage: 10, gainCapK: 3, settled: false } : undefined),
    perpPosition: async (a) => { const p = st.positions.get(a); return p && { address: a, market: "P", side: "LONG", leverage: 4, collateral: 0n, notional: 0n, entry: p.entry, koYes: p.koYes, reserve: p.reserve, openFee: 0n, openedAt: T0 }; },
    market: async (link) => ({ link, mode: "play", reserveYes: 1_000_000_000n, reserveNo: 1_000_000_000n, resolved: false, outcome: st.marketOutcome, status: st.marketStatus, endTs: T0, voidAt: st.marketStatus === 2 ? T0 + 100 : 0 }),
    tokenBalance: async () => 0n,
    appBalances: async () => ({ play: 0n, real: 0n }), coinPool: async () => undefined, feedKey: async () => undefined,
    withdraw: vi.fn(async () => ({ ...tx(), amount: 0n })), endSession: async () => undefined, canSignSilently: () => true,
    proofConfig: async () => undefined, profile: async () => undefined, claimDisputePayout: vi.fn(async () => tx()), claimRideDisputePayout: vi.fn(async () => tx()),
    vaultShares: async () => 0n, vaultRequests: async () => [], vaultRequestWithdraw: vi.fn(async () => tx()), vaultCancelWithdraw: vi.fn(async () => tx()),
    verdict: async (s) => { const v = st.verdicts.get(s); return v && { subject: s, grade: v.grade, status: v.status, outcome: v.outcome, evidenceRoot: "00".repeat(32), drandRound: 0, settledAt: T0, disputeEndsAt: T0 + 600, confidenceBps: 9740, modelsAgree: true, pot: 0n, mode: "play" }; },
    frameRoot: async (s) => { const f = st.frames.get(s); return f && { subject: s, root: f.root, frameCount: f.frameCount, firstTs: T0, lastTs: T0 + 30, committedAt: T0 + 32 }; },
    creator: async () => undefined,
    resolvers: async () => [{ wallet: "Res1111111111111111111111111111111111111111", stake: 10_000_000_000n, votesCorrect: 120, votesWrong: 2, votesMissed: 0 }],
    disputes: async () => [],
    onAccount: (a, cb) => { if (!accSubs.has(a)) accSubs.set(a, new Set()); accSubs.get(a)!.add(cb); return () => accSubs.get(a)!.delete(cb); },
    placeCall: vi.fn(async () => tx("CallPlaced")),
    claim: vi.fn(async () => tx("Claimed")),
    joinRide: vi.fn(async () => tx("RideJoined")),
    cashOut: vi.fn(async () => tx("RideCashedOut", { payout: 198_000_000n })),
    marketBuy: vi.fn(async () => ({ ...tx(), shares: 150_000_000n })),
    marketRefund: vi.fn(async () => ({ ...tx("VoidRefunded"), payout: 75_000_000n, yes: 150_000_000n, no: 0n })),
    marketSell: vi.fn(async () => ({ ...tx(), proceeds: 120_000_000n })),
    perpOpen: vi.fn(async () => { st.positions.set("Pos1", { entry: 512_000n, koYes: 384_000n, reserve: 800_000_000n }); return { ...tx(), position: "Pos1" }; }),
    perpClose: vi.fn(async () => ({ ...tx(), out: 460_000_000n })),
    coinBuy: vi.fn(async () => ({ ...tx(), tokens: 1_000_000_000_000n })),
    coinSell: vi.fn(async () => ({ ...tx(), out: 1_000_000n })),
    vaultDeposit: vi.fn(async () => tx()),
    stakeResolver: vi.fn(async () => tx()),
    openDispute: vi.fn(async () => tx()),
    vote: vi.fn(async () => tx()),
    postBond: vi.fn(async () => tx()),
  };
  return port;
}

const catalog: Catalog = {
  streams: [{ id: "botball", play: "SBot" }, { id: "hilo", play: "SHilo" }],
  markets: [{ id: "s8", play: "Link8" }],
  perps: [{ sym: "BOTS-SWEEP", play: "PerpBS" }],
  coins: [{ sym: "NOVA", play: "MintNova" }],
  vaults: [{ id: "tempo", kind: 2 }],
};

function setup(over: { now?: number; fetch?: Parameters<typeof createSolanaServices>[0]["fetch"]; indexer?: Indexer } = {}) {
  const port = fakePort();
  let clock = (over.now ?? T0 + 2) * 1000;
  const mode = { m: "play" as Mode, subs: new Set<() => void>() };
  const api = createSolanaServices({
    port, indexer: over.indexer ?? new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://worker", fetch: over.fetch,
    // house channels take calls only while their live feed flows (P6-22): the fixture's feed is up
    feed: { live: () => true, questions: new Map(), subscribe: () => () => undefined, subscribeCoaches: () => () => undefined, coaches: () => [] } as never,
    now: () => clock, pollMs: 60_000,
    mode: { get: () => mode.m, subscribe: (cb) => { mode.subs.add(cb); return () => mode.subs.delete(cb); } },
  });
  return { port, api, setClock: (s: number) => { clock = s * 1000; } };
}

async function openCall(port: ReturnType<typeof fakePort>, over: Partial<CallView> = {}) {
  const q = questions.botball![0]!;
  port.st.streams.set("SBot", { mode: "play", nextCall: 1 });
  const c: CallView = {
    address: "SBot:call:0", stream: "SBot", index: 0, mode: "play", phase: 0, outcome: 0, questionHash: await sha(q),
    openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 15, watchEndsAt: T0 + 45, drandRound: 0, yesPool: 100_000_000n, noPool: 300_000_000n, surviveSide: 0, riderPool: 0n, ...over,
  };
  port.st.calls.set(c.address, c);
  return c;
}

describe("solana services: calls", () => {
  it("maps the on-chain call to a LiveCall (question from its hash, SOL-equivalent pools, status by clock)", async () => {
    const { port, api } = setup();
    await openCall(port);
    const seen: import("../types").LiveCall[] = [];
    const off = api.streams.subscribeCall("botball", (c) => seen.push(c));
    await flush();
    off();
    const c = seen.at(-1)!;
    expect(c.id).toBe("#0·SBot");
    expect(c.question).toBe(questions.botball![0]);
    expect(c.status).toBe("open");
    expect(c.yesPool).toBe(1); // 100 pts = 1 SOL-equivalent
    expect(c.noPool).toBe(3);
    expect(c.lockAt).toBe((T0 + 12) * 1000);
  });

  it("places a call in base units and settles the position from the on-chain verdict, then claims", async () => {
    const { port, api, setClock } = setup();
    const c = await openCall(port);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush();
    const r = await api.calls.place({ callId: last!.id, streamId: "botball", side: "NO", amount: 100, mode: "play" });
    expect(port.placeCall).toHaveBeenCalledWith({ stream: "SBot", call: c.address, side: "NO", amount: 100_000_000n, mode: "play" });
    expect(r.position.status).toBe("open");
    expect(api.wallet.get().positions[0]!.status).toBe("open");
    // verdict lands: NO wins
    port.st.calls.set(c.address, { ...c, phase: 2, outcome: 2, noPool: 400_000_000n });
    setClock(T0 + 50);
    port.touch(c.address);
    await flush(); await flush();
    off();
    const p = api.wallet.get().positions.find((x) => x.callId === last!.id)!;
    expect(p.status).toBe("won");
    expect(p.payout).toBe(Math.round(winPayout(100, 1, 4, "NO")));
    expect(port.claim).toHaveBeenCalledWith({ call: c.address, owner: expect.any(String) });
  });

  it("refuses a call after lock and a call that is not on chain in this mode", async () => {
    const { port, api } = setup({ now: T0 + 13 });
    await openCall(port);
    let id = "";
    const off = api.streams.subscribeCall("botball", (x) => { id = x.id; });
    await flush(); off();
    await expect(api.calls.place({ callId: id, streamId: "botball", side: "YES", amount: 10, mode: "play" })).rejects.toThrow(/locked/);
    await expect(api.calls.place({ callId: id, streamId: "botball", side: "YES", amount: 10, mode: "real" })).rejects.toThrow(/not on chain/);
    expect(port.placeCall).not.toHaveBeenCalled();
  });
});

describe("solana services: ride", () => {
  it("joins at the open rung and cashes out at the event's payout", async () => {
    const { port, api } = setup();
    const rung = await openCall(port, { ride: "Ride1", surviveSide: 2, yesPool: 50_000_000n, noPool: 200_000_000n });
    port.st.streams.set("SBot", { mode: "play", nextCall: 1, activeRide: "Ride1" });
    port.st.rides.set("Ride1", { address: "Ride1", stream: "SBot", id: 0, status: 0, surviveSide: 2, questionHash: rung.questionHash, index: 1_500_000_000n, totalShares: 0n, balance: 0n, rungCall: rung.address, rungs: 2, riders: 4 });
    let ride: import("../types").Ride | undefined;
    const off = api.rides.subscribe("botball", (r) => { ride = r; });
    await flush(); off();
    expect(ride!.phase).toBe("boarding");
    expect(ride!.index).toBe(1.5);
    expect(ride!.rung).toBe(3);
    expect(ride!.survivePool).toBe(2);
    expect(ride!.nextStep).toBeCloseTo(1 + (0.98 * 0.5) / 2);
    const j = await api.rides.join({ streamId: "botball", amount: 100, mode: "play" });
    expect(port.joinRide).toHaveBeenCalledWith({ ride: "Ride1", amount: 100_000_000n, mode: "play" });
    const out = await api.rides.cashOut(j.position.id);
    expect(out.payout).toBe(198);
    expect(api.wallet.get().positions.find((p) => p.id === j.position.id)!.status).toBe("won");
  });
});

describe("solana services: trading", () => {
  it("opens and closes a perp with chain entry, knock-out and payout", async () => {
    const { port, api } = setup();
    port.st.perps.set("PerpBS", 512_000n);
    const r = await api.perps.open({ sym: "BOTS-SWEEP", side: "LONG", collateral: 400, lev: 4, mode: "play" });
    expect(port.perpOpen).toHaveBeenCalledWith(expect.objectContaining({ perp: "PerpBS", collateral: 400_000_000n, side: "LONG" }));
    expect(r.position.entry).toBeCloseTo(51.2);
    expect(r.position.knockOut).toBeCloseTo(38.4);
    expect(api.perps.mark("BOTS-SWEEP")).toBeCloseTo(51.2);
    const c = await api.perps.close(r.position.id);
    expect(c.pnl).toBe(60);
  });
  it("buys and sells market shares through pm-AMM", async () => {
    const { port, api } = setup();
    expect((await api.markets.list("botball")).map((m) => m.id)).toEqual(["s8"]);
    const b = await api.markets.buy({ id: "s8", side: "YES", amount: 100, mode: "play" });
    expect(port.marketBuy).toHaveBeenCalledWith({ link: "Link8", side: "YES", amount: 100_000_000n, mode: "play" });
    expect(b.position.shares).toBe(1.5);
    expect((await api.markets.sell(b.position.id)).proceeds).toBe(120);
  });
  it("shows a voided market at 50¢ with its refund window and refunds held shares at 0.5 (wave 1g)", async () => {
    const { port, api } = setup();
    const b = await api.markets.buy({ id: "s8", side: "YES", amount: 100, mode: "play" });
    port.st.marketStatus = 2; port.st.marketOutcome = 3;
    const [m] = await api.markets.list("botball");
    expect(m).toMatchObject({ id: "s8", voided: true, yes: 50, refundEndsAt: (T0 + 100 + 7 * 86_400) * 1000 });
    const r = await api.markets.refund({ id: "s8", mode: "play" });
    expect(port.marketRefund).toHaveBeenCalledWith({ link: "Link8", mode: "play" });
    expect(r.refunded).toBe(75);
    expect(api.wallet.get().positions.find((p) => p.id === b.position.id)).toMatchObject({ status: "closed", payout: 75 });
  });
});

describe("solana services: proof", () => {
  const frames = [1, 2, 3].map((n) => new Uint8Array(200).fill(n));
  const leaves = frames.map((f) => frameLeaf(f));
  const root = toHex(frameMerkleRoot(leaves));
  const proofFor = (i: number) => {
    // 3 leaves: [h0,h1] -> p01; h2 carried up. root = H(p01, h2)
    const p01 = toHex(frameMerkleRoot(leaves.slice(0, 2)));
    const path = i === 0 ? [{ sibling: toHex(leaves[1]!), position: "right" }, { sibling: toHex(leaves[2]!), position: "right" }]
      : i === 1 ? [{ sibling: toHex(leaves[0]!), position: "left" }, { sibling: toHex(leaves[2]!), position: "right" }]
      : [{ sibling: p01, position: "left" }];
    return { index: i, frameCount: 3, leaf: toHex(leaves[i]!), root, path };
  };
  const worker = (tamper = false) => async (url: string) => {
    const u = new URL(url);
    const m = u.pathname;
    const body = m.endsWith("/frames") ? { root: { kind: "frame", hash: root }, frames: leaves.map((l, index) => ({ index, hash: toHex(l) })) }
      : m.includes("/proof/") ? proofFor(leaves.findIndex((l) => m.endsWith(toHex(l)))) : undefined;
    const frame = m.startsWith("/frames/") ? frames[leaves.findIndex((l) => m.endsWith(toHex(l)))]! : undefined;
    return { ok: true, status: 200, json: async () => body, arrayBuffer: async () => { const b = new Uint8Array(frame!); if (tamper && b[0] === 2) b[5] = 9; return b.buffer; } };
  };
  const mGrade = streams.find((s) => s.grade === "M")!;

  async function registered(api: ReturnType<typeof setup>["api"], port: ReturnType<typeof fakePort>) {
    catalog.streams.push({ id: mGrade.id, play: "SM" });
    port.st.streams.set("SM", { mode: "play", nextCall: 1 });
    port.st.calls.set("SM:call:0", { address: "SM:call:0", stream: "SM", index: 0, mode: "play", phase: 2, outcome: 1, questionHash: "00", openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 13, watchEndsAt: T0 + 43, drandRound: 0, yesPool: 1n, noPool: 1n, surviveSide: 0, riderPool: 0n });
    let id = "";
    const off = api.streams.subscribeCall(mGrade.id, (c) => { id = c.id; });
    await flush(); off();
    catalog.streams.pop();
    return id;
  }

  it("re-hashes worker frames and checks them against the on-chain frame root", async () => {
    const { port, api } = setup({ fetch: worker() as never });
    const id = await registered(api, port);
    port.st.frames.set("SM:call:0", { root, frameCount: 3 });
    const r = (await api.proof.verifyClip(id))!;
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(3);
    expect(r.detail).toMatch(/3\/3 frames/);
  });
  it("fails when a frame's bytes differ, or when the chain has no frame root", async () => {
    const s = setup({ fetch: worker(true) as never });
    const id = await registered(s.api, s.port);
    expect((await s.api.proof.verifyClip(id))!.ok).toBe(false); // no root yet
    s.port.st.frames.set("SM:call:0", { root, frameCount: 3 });
    const r = (await s.api.proof.verifyClip(id))!;
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/Frame 1/);
  });
  it("mock data runs no clip check", async () => {
    expect(await mock.proof.verifyClip("#48213")).toBeUndefined();
  });
  it("builds the proof from the verdict on chain", async () => {
    const { port, api } = setup();
    const id = await registered(api, port);
    port.st.verdicts.set("SM:call:0", { outcome: 1, status: 2, grade: 3 });
    const p = (await api.proof.get(id))!;
    expect(p.grade).toBe("M");
    expect(p.outcome).toBe("YES");
    expect(p.confidence).toBeCloseTo(97.4);
    expect(p.steps.find((s) => s.key === "paid")!.state).toBe("done");
    expect(p.voided).toBeUndefined();
  });
  it("shows a VOID verdict still PROVISIONAL (no seat majority) as void and disputable", async () => {
    const { port, api } = setup();
    const id = await registered(api, port);
    port.st.verdicts.set("SM:call:0", { outcome: 3, status: 1, grade: 3 });
    const p = (await api.proof.get(id))!;
    expect(p).toMatchObject({ voided: true, provisional: true });
    expect(p.steps.find((s) => s.key === "panel")!.detail).toMatch(/No seat majority/);
  });
});

describe("solana services: wallet", () => {
  it("connects on demand and shows balances in UI units", async () => {
    const { port, api } = setup();
    port.st.balances = { play: 26_840_000_000n, real: 12_460_000_000n };
    await api.wallet.connect!();
    await flush();
    expect(api.wallet.get().balance).toEqual({ play: 26840, real: 12.46 });
    expect(api.wallet.get().address).toMatch(/^Owne…/);
  });
  it("eligibility ends false without a pass, true with one", async () => {
    const { port, api } = setup();
    const run = async () => { const it = api.wallet.checkEligibility(); const steps: string[] = []; for (;;) { const r = await it.next(); if (r.done) return { ok: r.value, steps }; steps.push(r.value.step); } };
    expect((await run()).ok).toBe(false);
    port.st.eligible = true;
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.steps).toHaveLength(4);
  });
});

/** An indexer that answers from a table of path → JSON (the served shapes of docs/build/INDEXER_API.md). */
const served = (routes: Record<string, unknown>) => new Indexer("http://ix", async (u) => {
  const path = u.replace("http://ix", "").split("?")[0]!;
  return path in routes ? { ok: true, status: 200, json: async () => routes[path] } : { ok: false, status: 404, json: async () => ({}) };
});

describe("solana services: indexer shapes", () => {
  it("takes the indexed wallet record (SOL-equivalent) in UI units, replaces the local call position and reads the rank", async () => {
    const owner = "Owner1111111111111111111111111111111111111";
    const indexer = served({
      [`/v1/wallets/${owner}`]: { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 2.5, real: 0.1 }, positions: [
        { id: "PosPda", kind: "call", label: "Call #0", side: "NO", size: 1, entry: 1, callId: "SBot:call:0", streamId: "SBot", status: "won", payout: 1.25, mode: "play", at: T0 * 1000 },
      ] },
      "/v1/leaderboard": [{ rank: 7, wallet: owner, name: "Owne…1111", pnl: 2.5, wins: 1, calls: 1, staked: 1, winRate: 1 }],
    });
    const { port, api } = setup({ indexer });
    await openCall(port);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush();
    await api.calls.place({ callId: last!.id, streamId: "botball", side: "NO", amount: 100, mode: "play" });
    await flush(); await flush();
    off();
    const w = api.wallet.get();
    const calls = w.positions.filter((p) => p.kind === "call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: "PosPda", status: "won", size: 100, payout: 125, callId: last!.id, streamId: "botball", label: questions.botball![0] });
    expect(w.pnl30).toEqual({ play: 250, real: 0.1 });
    expect(w.rank).toBe(7);
  });

  it("shows an indexed call that has locked as open, and claims it once the indexer has it settled", async () => {
    const owner = "Owner1111111111111111111111111111111111111";
    const row = { id: "PosPda", kind: "call", label: "Call #0", side: "YES", size: 0.5, entry: 1, callId: "SBot:call:0", streamId: "SBot", status: "pending", mode: "play", at: T0 * 1000 };
    const routes: Record<string, unknown> = { [`/v1/wallets/${owner}`]: { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [row] } };
    const { port, api } = setup({ indexer: served(routes) });
    await openCall(port);
    let last: import("../types").LiveCall | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush();
    await api.calls.place({ callId: last!.id, streamId: "botball", side: "YES", amount: 50, mode: "play" });
    off(); // the viewer leaves the room before the result
    await flush(); await flush();
    expect(api.wallet.get().positions.find((p) => p.kind === "call")!.status).toBe("open");
    expect(port.claim).not.toHaveBeenCalled();
    routes[`/v1/wallets/${owner}`] = { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [{ ...row, status: "won", payout: 2 }] };
    await port.connect(); // any wallet refresh
    await flush(); await flush(); await flush();
    expect(api.wallet.get().positions.find((p) => p.kind === "call")).toMatchObject({ status: "won", payout: 200 });
    expect(port.claim).toHaveBeenCalledTimes(1);
    expect(port.claim).toHaveBeenCalledWith({ call: "SBot:call:0", owner });
  });

  it("keeps a perp this session closed as closed while the indexer still lists it open", async () => {
    const owner = "Owner1111111111111111111111111111111111111";
    const routes: Record<string, unknown> = { [`/v1/wallets/${owner}`]: { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [] } };
    const { port, api } = setup({ indexer: served(routes) });
    port.st.perps.set("PerpBS", 512_000n);
    const r = await api.perps.open({ sym: "BOTS-SWEEP", side: "LONG", collateral: 400, lev: 4, mode: "play" });
    const open = { id: r.position.id, kind: "perp", label: "BOTS-SWEEP", side: "LONG", size: 0.4, entry: 51.2, lev: 4, sym: "BOTS-SWEEP", status: "open", knockOut: 38.4, maxGain: 1.2, mode: "play", at: T0 * 1000 };
    routes[`/v1/wallets/${owner}`] = { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [open] };
    await port.connect(); await flush(); await flush();
    expect(api.wallet.get().positions.find((p) => p.id === r.position.id)!.status).toBe("open");
    await api.perps.close(r.position.id);
    await port.connect(); await flush(); await flush(); // the indexer has not seen the close yet
    expect(api.wallet.get().positions.find((p) => p.id === r.position.id)!.status).toBe("closed");
    routes[`/v1/wallets/${owner}`] = { address: owner, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [{ id: r.position.id, kind: "perp", label: "Perp", size: 0, entry: 0, status: "closed", payout: 4.6, pnl: 0.6, mode: "play", at: T0 * 1000 }] };
    await port.connect(); await flush(); await flush();
    expect(api.wallet.get().positions.find((p) => p.id === r.position.id)).toMatchObject({ status: "closed", payout: 460 });
  });

  it("maps resolvers, disputes, vaults and the vault log from served shapes", async () => {
    const indexer = served({
      "/v1/resolvers": [{ name: "Res1…1111", wallet: "Res1111111111111111111111111111111111111111", tier: "Silver", stake: 100, accuracy: 0.9, votes: 20, status: "active" }],
      "/v1/disputes": [{ id: "D1", callId: "CallX", question: "Q?", bond: 5, opener: "Abcd…wxyz", status: "open", endsAt: 1, votes: { uphold: 1, reject: 0 }, panel: 11 }],
      "/v1/vaults": [{ id: "VaultTempo", name: "Tempo (Play)", tagline: "", navChange30d: 0.05, tvl: 120, agents: 5, quorum: [3, 5], risk: "High", drawdown: 0.01, alloc: [["Free", 120]], series: [100, 120], log: [], mode: "play", paused: false, kind: 2 }],
      "/v1/vaults/log": [{ id: "s:0", vault: "VaultTempo", agent: "Ag…nt", text: "executed #1", signed: [3, 5], tx: "s", at: 1 }],
    });
    const { api } = setup({ indexer });
    const r = (await api.resolvers.list())[0]!;
    expect(r).toMatchObject({ accuracy: 90, tier: "Silver", stake: 100 });
    expect((await api.resolvers.disputes())[0]).toMatchObject({ id: "D1", callId: "CallX", status: "open" });
    const v = (await api.vaults.list()).find((x) => x.id === "tempo")!;
    expect(v).toMatchObject({ tvl: 120, navChange30d: 5, drawdown: 1, quorum: [3, 5] });
    const got: string[] = [];
    const off = api.vaults.subscribeLog((e) => got.push(e.vault));
    await flush();
    off();
    expect(got).toEqual(["tempo"]);
  });
});
