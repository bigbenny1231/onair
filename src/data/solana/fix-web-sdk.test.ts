/**
 * Fixes from the web / SDK audit that the audit-* tests do not pin: pending proofs, claims that never pop a wallet unasked,
 * withdraw and the vault exit queue, the program-exact numbers in the sheets, and a Grade F check that passes only for the real thing.
 */
import { GRADE, VERDICT_STATUS } from "@onair/sdk";
import { describe, expect, it, vi } from "vitest";
import { disputeBond, maxLeverage, perpQuote, previewPayout } from "../math";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { CallView, ChainPort } from "./port";
import { verifyClip } from "./proofCheck";
import { createSolanaServices } from "./services";
import { staticBase } from "./staticBase";

const T0 = 1_800_000_000;
const OWNER = "Owner1111111111111111111111111111111111111";
const flush = () => new Promise((r) => setTimeout(r, 150));
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot", real: "SBotR" }], markets: [], perps: [], coins: [], vaults: [{ id: "sentinel", kind: 0 }] };
const call: CallView = { address: "SBot:call:0", stream: "SBot", index: 0, mode: "play", phase: 1, outcome: 0, questionHash: "ab".repeat(32), openedAt: T0 - 20, lockAt: T0 - 8, watchStartsAt: T0 - 5, watchEndsAt: T0 + 25, drandRound: 0, yesPool: 1_000_000n, noPool: 1_000_000n, surviveSide: 0, riderPool: 0n };

function build(over: Partial<ChainPort> = {}, ix?: Indexer) {
  const port = new Proxy({
    owner: () => OWNER, onOwner: () => () => undefined, connect: async () => OWNER, nowSecs: () => T0, canSignSilently: () => false,
    stream: async (a: string) => (a === "SBot" ? { address: a, mode: "play", isHouse: false, nextCall: 1, creator: "C" } : undefined),
    call: async (a: string) => (a === call.address ? call : undefined), callAt: async (s: string, i: number) => ({ address: `${s}:call:${i}`, view: i === 0 ? call : undefined }),
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 3_000_000_000n }), tokenBalance: async () => 0n, onAccount: () => () => undefined, eligible: async () => false,
    verdict: async () => undefined, frameRoot: async () => undefined, callPosition: async () => ({ yes: 1n, no: 0n, claimed: false, payout: 0n, disputeClaimed: false }),
    ...over,
  } as unknown as ChainPort, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
  const api = createSolanaServices({ port, indexer: ix ?? new Indexer(undefined), catalog: Promise.resolve(catalog), base: staticBase, proofUrl: "http://worker", pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => undefined } });
  return { api, port };
}

describe("a proof with no verdict yet", () => {
  it("has no outcome, no confidence and no done verdict step: never a default YES", async () => {
    const { api } = build();
    const off = api.streams.subscribeCall("botball", () => undefined); await flush();
    const p = (await api.proof.get("#0·SBot"))!;
    off();
    expect(p.outcome).toBeUndefined();
    expect(p.confidence).toBe(0);
    expect(p.verdictIn).toBe(false);
    expect(p.steps.find((s) => s.key === "ai")!.state).not.toBe("done");
  });
  it("shows the verdict once one is posted, with its confidence only for Grade M", async () => {
    const { api } = build({ verdict: async () => ({ subject: "x", grade: GRADE.MOMENT, status: VERDICT_STATUS.PROVISIONAL, outcome: 2, evidenceRoot: "00".repeat(32), drandRound: 0, settledAt: T0, disputeEndsAt: T0 + 600, confidenceBps: 9400, modelsAgree: true, pot: 0n, mode: "play" }) as never });
    const off = api.streams.subscribeCall("botball", () => undefined); await flush();
    const p = (await api.proof.get("#0·SBot"))!; off();
    expect(p).toMatchObject({ outcome: "NO", confidence: 94, verdictIn: true });
  });
});

describe("claims", () => {
  const ix = new Indexer("http://ix", async (u) => ({ ok: u.includes("/v1/wallets/"), status: 200, json: async () => ({ address: OWNER, balance: { play: 0, real: 0 }, pnl30: { play: 0, real: 0 }, positions: [{ id: "p1", kind: "call", label: "q", size: 1, entry: 0, status: "won", mode: "play", at: 1, callId: "SBot:call:0", streamId: "SBot", payout: 2 }] }) }));
  it("does not open a wallet popup on its own: the user claims on purpose, and one claim goes out", async () => {
    const claim = vi.fn(async () => ({ signature: "sig", events: [] }));
    const { api } = build({ claim }, ix);
    await api.wallet.connect!(); await flush(); await flush();
    expect(claim).not.toHaveBeenCalled();
    expect(api.wallet.get().claimable).toEqual({ wins: 1, disputes: 0 });
    expect(await api.wallet.claimDue!()).toEqual({ claimed: 1 });
    expect(claim).toHaveBeenCalledTimes(1);
  });
  it("claims silently when the signer needs no approval (burner or live session key)", async () => {
    const claim = vi.fn(async () => ({ signature: "sig", events: [] }));
    const { api } = build({ claim, canSignSilently: () => true }, ix);
    await api.wallet.connect!(); await flush(); await flush();
    expect(claim).toHaveBeenCalledTimes(1);
  });
  it("offers the dispute payout of an overturned verdict once, and claims it", async () => {
    const claimDisputePayout = vi.fn(async () => ({ signature: "sig", events: [] }));
    const verdict = { subject: "x", grade: 3, status: VERDICT_STATUS.OVERTURNED, outcome: 1, originalOutcome: 2, evidenceRoot: "00".repeat(32), drandRound: 0, settledAt: T0, disputeEndsAt: T0, confidenceBps: 0, modelsAgree: true, pot: 0n, mode: "play" };
    const { api } = build({ claimDisputePayout, verdict: async () => verdict as never, callPosition: async () => ({ yes: 1n, no: 0n, claimed: true, payout: 1n, disputeClaimed: false }) }, ix);
    await api.wallet.connect!(); await flush(); await flush();
    expect(api.wallet.get().claimable).toEqual({ wins: 0, disputes: 1 });
    await api.wallet.claimDue!();
    expect(claimDisputePayout).toHaveBeenCalledWith({ call: "SBot:call:0", owner: OWNER });
  });
});

describe("withdraw and the vault exit queue", () => {
  it("withdraw sends the app wallet back through the port and reports the amount in the mode's unit", async () => {
    const withdraw = vi.fn(async () => ({ signature: "sigW", events: [], amount: 3_000_000_000n }));
    const { api } = build({ withdraw });
    expect(await api.wallet.withdraw!({ mode: "real" })).toEqual({ tx: "sigW", amount: 3 });
    expect(withdraw).toHaveBeenCalledWith({ mode: "real" });
  });
  it("requests a vault withdraw of all shares and cancels a queued request", async () => {
    const vaultRequestWithdraw = vi.fn(async () => ({ signature: "sigR", events: [] })), vaultCancelWithdraw = vi.fn(async () => ({ signature: "sigC", events: [] }));
    const { api } = build({ vaultShares: async () => 5_000_000n, vaultRequests: async () => [{ address: "Req1", vault: "V", kind: 0, mode: "play", seq: 0, shares: 2_000_000n, requestedAt: T0, readyAt: T0 + 3600 }], vaultRequestWithdraw, vaultCancelWithdraw });
    const mine = await api.vaults.mine!("sentinel", "play");
    expect(mine).toEqual({ shares: 5, requests: [{ id: "Req1", shares: 2, readyAt: (T0 + 3600) * 1000 }] });
    await api.vaults.requestWithdraw!({ id: "sentinel", mode: "play", fraction: 1 });
    expect(vaultRequestWithdraw).toHaveBeenCalledWith({ kind: 0, mode: "play", shares: 5_000_000n });
    await api.vaults.cancelWithdraw!({ id: "sentinel", mode: "play", request: "Req1" });
    expect(vaultCancelWithdraw).toHaveBeenCalledWith({ kind: 0, mode: "play", request: "Req1" });
  });
});

describe("numbers match the program", () => {
  it("the call sheet's preview puts the stake inside the winning pool", () => {
    expect(previewPayout(100, 100, 100, "YES")).toBeCloseTo(100 + (100 * 0.98 * 100) / 200, 6);
    expect(previewPayout(0, 5, 5, "NO")).toBe(0);
  });
  it("a perp too close to the edge has no leverage and no quote; the cap is the lower of K x collateral and the gain at 100", () => {
    expect(maxLeverage(1.5, false)).toBe(0);
    expect(perpQuote({ yesMark: 1.5, side: "LONG", collateral: 1, lev: 5, moment: false, borrowPerHour: 0.0002 })).toMatchObject({ lev: 0, notional: 0, maxGain: 0 });
    expect(perpQuote({ yesMark: 50, side: "LONG", collateral: 1, lev: 2, moment: false, borrowPerHour: 0 }).maxGain).toBe(2); // 1 x 2 x 0.5 / 0.5 = 2 < 3
  });
  it("dispute bond is 0.05 .. 0.5 SOL-equivalent", () => { expect([disputeBond(0), disputeBond(2), disputeBond(40)]).toEqual([0.05, 0.2, 0.5]); });
});

describe("Verify clip, Grade F", () => {
  const KEY = "FeedKey11111111111111111111111111111111111";
  const v = (o: Record<string, unknown> = {}) => ({ verdict: async () => ({ grade: GRADE.FEED, status: VERDICT_STATUS.FINAL, outcome: 1, settledBy: KEY, ...o }) as never, frameRoot: async () => undefined });
  it("passes for a posted Grade F verdict settled by the creator's feed key", async () => {
    expect(await verifyClip({ subject: "S", grade: "F", port: v(), proofUrl: "/p", feedKey: KEY })).toMatchObject({ ok: true, title: "Feed verdict checked" });
  });
  it("fails when another key settled it, when the feed key is unknown, or when the verdict is disputed", async () => {
    expect((await verifyClip({ subject: "S", grade: "F", port: v({ settledBy: "Other" }), proofUrl: "/p", feedKey: KEY })).ok).toBe(false);
    expect((await verifyClip({ subject: "S", grade: "F", port: v(), proofUrl: "/p" })).ok).toBe(false);
    expect((await verifyClip({ subject: "S", grade: "F", port: v({ status: VERDICT_STATUS.DISPUTED }), proofUrl: "/p", feedKey: KEY })).ok).toBe(false);
  });
});
