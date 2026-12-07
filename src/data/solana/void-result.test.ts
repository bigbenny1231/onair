/**
 * A house call voided only because nobody called it (onair_calls void_reason NO_CALLERS 2, NO_WINNERS 3) still had a signed verdict:
 * the room shows that side, labelled as refunded, and fills the result chips with it. A true void shows no side. A finished call
 * hands the panel to the next one as soon as it opens.
 */
import { describe, expect, it, vi } from "vitest";
import { toHex } from "@onair/sdk";
import { questions } from "../fixtures";
import { services as mock } from "../mock";
import type { LiveCall, Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { CallView, ChainPort } from "./port";
import { HouseFeed } from "./relay";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const flush = () => new Promise((r) => setTimeout(r, 30));
const sha = async (s: string) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

function fakePort(over: Partial<ChainPort> = {}) {
  const st = { streams: new Map<string, { mode: Mode; nextCall: number }>(), calls: new Map<string, CallView>(), verdicts: new Map<string, number>() };
  const subs = new Map<string, Set<() => void>>();
  const port = new Proxy({
    st,
    touch: (a: string) => subs.get(a)?.forEach((cb) => cb()),
    owner: () => undefined, onOwner: () => () => undefined, nowSecs: () => T0,
    stream: async (a: string) => { const s = st.streams.get(a); return s && { address: a, mode: s.mode, isHouse: true, nextCall: s.nextCall, creator: "C" }; },
    call: async (a: string) => st.calls.get(a), callAt: async (s: string, i: number) => { const address = `${s}:call:${i}`; return { address, view: st.calls.get(address) }; },
    verdict: vi.fn(async (s: string) => (st.verdicts.has(s) ? { subject: s, grade: 2, status: 2, outcome: st.verdicts.get(s)!, evidenceRoot: "", drandRound: 0, settledAt: T0, disputeEndsAt: T0, confidenceBps: 10_000, modelsAgree: true, pot: 0n, mode: "play" } : undefined)),
    balances: async () => ({ play: 0n, real: 0n }), tokenBalance: async () => 0n,
    onAccount: (a: string, cb: () => void) => { if (!subs.has(a)) subs.set(a, new Set()); subs.get(a)!.add(cb); return () => subs.get(a)!.delete(cb); },
    ...over,
  } as unknown as ChainPort & { st: typeof st; touch: (a: string) => void; verdict: ReturnType<typeof vi.fn> }, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
  return port as ChainPort & { st: typeof st; touch: (a: string) => void; verdict: ReturnType<typeof vi.fn> };
}
const indexerWith = (routes: Record<string, unknown>) => new Indexer("http://ix", async (url: string) => {
  const path = url.replace("http://ix", ""); const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
  return hit ? { ok: true, status: 200, json: async () => hit[1] } : { ok: false, status: 404, json: async () => ({}) };
});
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [], perps: [], coins: [], vaults: [] };
const feedMsg = (feed: HouseFeed, events: Record<string, unknown>[]) => feed.onMessage(JSON.stringify({ type: "batch", events }));

async function putCall(port: ReturnType<typeof fakePort>, index: number, over: Partial<CallView> = {}): Promise<CallView> {
  port.st.streams.set("SBot", { mode: "play", nextCall: index + 1 });
  const c: CallView = {
    address: `SBot:call:${index}`, stream: "SBot", index, mode: "play", phase: 0, outcome: 0, questionHash: await sha(questions.botball![0]!),
    openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 15, watchEndsAt: T0 + 45, drandRound: 0, yesPool: 0n, noPool: 0n, surviveSide: 0, riderPool: 0n, ...over,
  };
  port.st.calls.set(c.address, c);
  return c;
}
function mk(port: ChainPort, o: { indexer?: Indexer; feed?: HouseFeed; now?: number; clock?: { s: number } } = {}) {
  return createSolanaServices({
    port, indexer: o.indexer ?? new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", feed: o.feed,
    now: () => (o.clock?.s ?? o.now ?? T0 + 60) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => undefined },
  });
}
const NO_CALLERS = { phase: 3, outcome: 3, voidReason: 2 } as const;

describe("a call voided for want of callers shows its real result", () => {
  it("takes the side from the indexer's `result` and keeps the refund", async () => {
    const port = fakePort();
    const c = await putCall(port, 0, NO_CALLERS);
    const ix = indexerWith({ "/v1/streams/SBot/calls": [{ id: c.address, question: questions.botball![0], status: "resolved", voided: true, result: "NO", voidReason: "no_callers" }] });
    let last: LiveCall | undefined;
    const off = mk(port, { indexer: ix }).streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); await flush(); off();
    expect(last).toMatchObject({ status: "resolved", voided: true, result: "NO", voidReason: "no_callers" });
    expect(port.verdict).not.toHaveBeenCalled(); // the indexer had it: no chain read
  });

  it("falls back to the house feed's verdict, then to the Verdict account on chain", async () => {
    const feed = new HouseFeed("ws://relay.invalid");
    const port = fakePort();
    const c = await putCall(port, 0, { ...NO_CALLERS, voidReason: 3 });
    feedMsg(feed, [{ type: "verdict", channel: "botball", windowId: 7, call: c.address, outcome: "YES", at: T0 * 1000 }]);
    let last: LiveCall | undefined;
    const off = mk(port, { feed }).streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); off();
    expect(last).toMatchObject({ voided: true, result: "YES", voidReason: "no_winners" });

    const port2 = fakePort();
    const c2 = await putCall(port2, 0, NO_CALLERS);
    port2.st.verdicts.set(c2.address, 2);
    let last2: LiveCall | undefined;
    const off2 = mk(port2).streams.subscribeCall("botball", (x) => { last2 = x; });
    await flush(); await flush(); off2();
    expect(last2).toMatchObject({ voided: true, result: "NO", voidReason: "no_callers" });
  });

  it("a true void (operator, stale, no reveal) or a VOID verdict shows no side", async () => {
    const feed = new HouseFeed("ws://relay.invalid");
    const port = fakePort();
    const c = await putCall(port, 0, { phase: 3, outcome: 3, voidReason: 4 });
    feedMsg(feed, [{ type: "verdict", channel: "botball", windowId: 7, call: c.address, outcome: "YES" }]);
    port.st.verdicts.set(c.address, 1);
    let last: LiveCall | undefined;
    const off = mk(port, { feed }).streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); await flush(); off();
    expect(last!.voided).toBe(true);
    expect(last!.result).toBeUndefined();
    expect(last!.voidReason).toBeUndefined();

    const port2 = fakePort();
    const c2 = await putCall(port2, 0, NO_CALLERS);
    port2.st.verdicts.set(c2.address, 3); // VOID verdict
    let last2: LiveCall | undefined;
    const off2 = mk(port2).streams.subscribeCall("botball", (x) => { last2 = x; });
    await flush(); await flush(); off2();
    expect(last2!.result).toBeUndefined();
  });

  it("fills the last-10 chips with the results of rounds nobody called", async () => {
    const port = fakePort();
    const c = await putCall(port, 3);
    const ix = indexerWith({
      "/v1/streams/SBot/calls": [
        { id: c.address, status: "open", history: [] },
        { id: "SBot:call:2", status: "resolved", voided: true, result: "NO", voidReason: "no_callers" },
        { id: "SBot:call:1", status: "resolved", voided: true }, // a true void: no chip
        { id: "SBot:call:0", status: "resolved", outcome: "YES" },
      ],
    });
    let last: LiveCall | undefined;
    const off = mk(port, { indexer: ix, now: T0 + 2 }).streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); await flush(); off();
    expect(last!.history).toEqual(["YES", "NO"]);
  });

  it("carries the result into the home page's recently settled list", async () => {
    const port = fakePort();
    await putCall(port, 1);
    const ix = indexerWith({ "/v1/streams/SBot/calls": [
      { id: "CallA", question: "Q a", status: "resolved", voided: true, result: "YES", voidReason: "no_callers", watchEndsAt: 2 },
      { id: "CallB", question: "Q b", status: "resolved", voided: true, watchEndsAt: 1 },
    ] });
    const rows = await mk(port, { indexer: ix }).proof.recent!(5);
    expect(rows).toEqual([
      { id: "CallA", question: "Q a", outcome: undefined, voided: true, result: "YES", voidReason: "no_callers" },
      { id: "CallB", question: "Q b", outcome: undefined, voided: true },
    ]);
  });
});

describe("a finished call hands the panel to the next one at once", () => {
  it("the feed's window-open loads the new call without waiting for an account notification or the poll", async () => {
    const feed = new HouseFeed("ws://relay.invalid");
    const port = fakePort();
    await putCall(port, 0, NO_CALLERS);
    const seen: LiveCall[] = [];
    const off = mk(port, { feed, now: T0 + 50 }).streams.subscribeCall("botball", (x) => seen.push(x));
    await flush();
    expect(seen.at(-1)!.status).toBe("resolved");
    await putCall(port, 1, { openedAt: T0 + 48, lockAt: T0 + 68, watchStartsAt: T0 + 71, watchEndsAt: T0 + 101 }); // on chain; no notification sent
    feedMsg(feed, [{ type: "phase", channel: "botball", phase: "open" }]);
    await flush(); off();
    expect(seen.at(-1)).toMatchObject({ id: "#1·SBot", status: "open" });
  });

  it("with no feed and no notification, a resolved call looks for the next one every 2 s", async () => {
    const port = fakePort();
    await putCall(port, 0, NO_CALLERS);
    const clock = { s: T0 + 50 };
    const seen: LiveCall[] = [];
    const off = mk(port, { clock }).streams.subscribeCall("botball", (x) => seen.push(x));
    await flush();
    await putCall(port, 1, { openedAt: T0 + 50, lockAt: T0 + 70, watchStartsAt: T0 + 73, watchEndsAt: T0 + 103 });
    await new Promise((r) => setTimeout(r, 1100));
    expect(seen.at(-1)!.id).toBe("#0·SBot"); // under 2 s since the last look: not yet
    clock.s += 3;
    await new Promise((r) => setTimeout(r, 1100));
    off();
    expect(seen.at(-1)).toMatchObject({ id: "#1·SBot", status: "open" });
  });
});
