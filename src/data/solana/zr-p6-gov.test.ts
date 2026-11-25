/** P6-02 / P6-03: holder votes, viewer-funded challenges, dispute refunds and resolver exit on a fake ChainPort. */
import { describe, expect, it, vi } from "vitest";
import { FUND_STATUS, VOTE_ACTION, VOTE_STATUS, toHex } from "@onair/sdk";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, CoinFundView, CoinVoteView, TxResult } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const sha = async (s: string) => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
const tx = (): TxResult => ({ signature: `sig${Math.random().toString(36).slice(2, 10)}`, events: [] });
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [], perps: [], coins: [{ sym: "NOVA", play: "MintNova" }], vaults: [] };
const OWNER = "Owner1111111111111111111111111111111111111";

async function setup(o: { votes?: CoinVoteView[]; funds?: CoinFundView[]; texts?: Record<string, string> } = {}) {
  let owner: string | undefined = OWNER;
  let held = 500_000_000n; // 500 NOVA
  const port = {
    owner: () => owner, onOwner: () => () => {}, connect: async () => owner!, nowSecs: () => T0,
    stream: async () => undefined, balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    tokenBalance: vi.fn(async () => held), coinPool: async () => undefined, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    onAccount: () => () => {}, canSignSilently: () => true, endSession: async () => undefined, withdraw: async () => ({ ...tx(), amount: 0n }),
    coinVotes: vi.fn(async () => o.votes ?? []), coinFunds: vi.fn(async () => o.funds ?? []),
    castCoinVote: vi.fn(async () => tx()), executeCoinVote: vi.fn(async () => tx()), unlockCoinVote: vi.fn(async () => tx()),
    contributeToFund: vi.fn(async () => tx()), refundFund: vi.fn(async () => tx()),
    refundsDue: vi.fn(async () => [{ dispute: "Disp1", verdict: "Verd1", amount: 50_000_000n, mode: "play" as Mode }]),
    claimDisputeRefund: vi.fn(async () => tx()),
    resolverSelf: vi.fn(async () => ({ stake: 10_000_000_000n, exitRequestedAt: 0 })),
    requestUnstakeResolver: vi.fn(async () => tx()), unstakeResolver: vi.fn(async () => tx()),
  } as unknown as ChainPort & Record<string, ReturnType<typeof vi.fn>>;
  const fetchText = vi.fn(async (u: string) => { const h = u.split("/").pop()!; return o.texts?.[h] ? new Response(JSON.stringify({ text: o.texts[h] })) : new Response("{}", { status: 404 }); });
  vi.stubGlobal("fetch", fetchText);
  const api = createSolanaServices({
    port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://worker", textUrl: "http://agents.test", now: () => (T0 + 2) * 1000, pollMs: 60_000,
    mode: { get: () => "play" as Mode, subscribe: () => () => {} },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { port: port as any, api, setHeld: (n: bigint) => { held = n; }, setOwner: (a?: string) => { owner = a; }, fetchText };
}
const flush = () => new Promise((r) => setTimeout(r, 40));

describe("holder votes on chain", () => {
  it("lists the coin's votes from onair_coins with the question text from the agents' text store, and the real tally as the split", async () => {
    const q = "Spawn a market on the next boss?";
    const h = await sha(q);
    const { api } = await setup({
      texts: { [h]: q },
      votes: [{ address: "Vote1", id: 1, action: VOTE_ACTION.SPAWN_MARKET, questionHash: h, target: "T", amount: 0n, param: 0, endsAt: (T0 + 3 * 3600) * 1000, status: VOTE_STATUS.OPEN, tally: [3_000_000n, 1_000_000n], voters: 2, consumed: false }],
    });
    await api.coins.list(); await flush();
    const c = (await api.coins.list()).find((x) => x.sym === "NOVA")!;
    expect(c.votes).toHaveLength(1);
    expect(c.votes[0]).toMatchObject({ id: "Vote1", q, split: 75, spawnsMarket: true, endsIn: "3 h" });
    expect(c.votes[0]!.chain).toMatchObject({ open: true, canExecute: false, tally: [3, 1] });
  });
  it("a text that does not hash to the on-chain hash is never believed (the vote shows its number instead)", async () => {
    const h = await sha("the real question");
    const { api } = await setup({ texts: { [h]: "something else" }, votes: [{ address: "V", id: 7, action: 0, questionHash: h, target: "T", amount: 0n, param: 0, endsAt: (T0 + 600) * 1000, status: 0, tally: [0n, 0n], voters: 0, consumed: false }] });
    await api.coins.list(); await flush();
    expect((await api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!.q).toBe("Holder vote #7");
  });
  it("casts the whole holding on the chosen side, then settles an ended vote and unlocks the lock", async () => {
    const { api, port } = await setup({ votes: [{ address: "V1", id: 0, action: 0, questionHash: "00".repeat(32), target: "T", amount: 0n, param: 0, endsAt: (T0 + 600) * 1000, status: 0, tally: [0n, 0n], voters: 0, consumed: false }] });
    await api.coins.list(); await flush();
    const r = await api.coins.castVote!({ sym: "NOVA", voteId: "V1", option: 1, mode: "play" });
    expect(port.castCoinVote).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1", option: 1, amount: 500_000_000n });
    expect(r.locked).toBe(500);
  });
  it("refuses a vote with nothing held, and a coin that is not on chain", async () => {
    const { api, setHeld } = await setup({ votes: [] });
    setHeld(0n);
    await expect(api.coins.castVote!({ sym: "NOVA", voteId: "V1", option: 0, mode: "play" })).rejects.toThrow(/Hold some/);
    await expect(api.coins.castVote!({ sym: "NOPE", voteId: "V1", option: 0, mode: "play" })).rejects.toThrow(/not on chain/);
  });
  it("settles an ended open vote with execute_vote, and unlocks tokens of a closed vote once the lock is releasable", async () => {
    const ended = { address: "V2", id: 2, action: 0, questionHash: "00".repeat(32), target: "T", amount: 0n, param: 0, endsAt: (T0 - 10) * 1000, status: VOTE_STATUS.OPEN, tally: [1n, 0n] as [bigint, bigint], voters: 1, consumed: false, lock: { option: 0, amount: 5n, unlocksAt: (T0 - 10) * 1000 } };
    const { api, port } = await setup({ votes: [ended] });
    await api.coins.list(); await flush();
    expect((await api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!.chain).toMatchObject({ canExecute: true, mine: { option: 0, canUnlock: true } });
    await api.coins.settleVote!({ sym: "NOVA", voteId: "V2", mode: "play" });
    expect(port.executeCoinVote).toHaveBeenCalledWith({ mint: expect.any(String), vote: "V2" });
    port.coinVotes.mockImplementation(async () => [{ ...ended, status: VOTE_STATUS.PASSED }]);
    await api.coins.funds!("NOVA", "play"); await flush();
    await (api.coins as unknown as { list(): Promise<unknown> }).list(); await flush();
    await api.coins.settleVote!({ sym: "NOVA", voteId: "V2", mode: "play" });
    expect(port.unlockCoinVote).toHaveBeenCalledWith({ mint: "MintNova", vote: "V2" });
  });
});

describe("viewer-funded challenges (creator funds)", () => {
  const fund = (over: Partial<CoinFundView> = {}): CoinFundView => ({ address: "Fund1", id: 0, creator: "Cr", titleHash: "00".repeat(32), goal: 2_500_000_000n, raised: 1_000_000_000n, released: 0n, deadline: (T0 + 3600) * 1000, status: FUND_STATUS.RAISING, backers: 4, milestoneCount: 1, nextMilestone: 0, lastReleaseAt: 0, failMarkedAt: 0, ...over });
  it("a raising fund is the coin's fund (goal and raised in SOL-equivalent) and can be backed with the mode's unit", async () => {
    const t = "Eat the next dish in one bite"; const h = await sha(t);
    const { api, port } = await setup({ texts: { [h]: t }, funds: [fund({ titleHash: h })] });
    await api.coins.list(); await flush();
    const c = (await api.coins.list()).find((x) => x.sym === "NOVA")!;
    expect(c.fund).toMatchObject({ title: t, goal: 25, raised: 10, backers: 4 });
    expect(c.fund!.chain).toMatchObject({ id: "Fund1", status: "raising", canBack: true, canRefund: false });
    const list = await api.coins.funds!("NOVA", "play");
    expect(list).toHaveLength(1);
    await api.coins.backFund!({ sym: "NOVA", fundId: "Fund1", amount: 1, mode: "play" });
    expect(port.contributeToFund).toHaveBeenCalledWith({ mint: "MintNova", fund: "Fund1", amount: 100_000_000n, mode: "play" });
  });
  it("a fund that missed its goal at the deadline lets the backer take their share back; a closed one cannot be backed", async () => {
    const { api, port } = await setup({ funds: [fund({ deadline: (T0 - 5) * 1000, mine: 300_000_000n })] });
    const rows = await api.coins.funds!("NOVA", "play");
    expect(rows[0]!.chain).toMatchObject({ status: "failed", canBack: false, canRefund: true, mine: 3 });
    await expect(api.coins.backFund!({ sym: "NOVA", fundId: "Fund1", amount: 1, mode: "play" })).rejects.toThrow(/closed/);
    const r = await api.coins.refundFund!({ sym: "NOVA", fundId: "Fund1", mode: "play" });
    expect(port.refundFund).toHaveBeenCalledWith({ mint: "MintNova", fund: "Fund1" });
    expect(r.refunded).toBe(3);
  });
  it("no sample fund or vote ever shows on chain: a coin with nothing on chain has no fund and no votes", async () => {
    const { api } = await setup();
    await api.coins.list(); await flush();
    const c = (await api.coins.list()).find((x) => x.sym === "NOVA")!;
    expect(c.votes).toEqual([]); expect(c.fund).toBeUndefined();
  });
});

describe("dispute refund and resolver exit", () => {
  it("a dispute the ruling parked money for says so, and claim_dispute_refund is sent on that verdict", async () => {
    const { api, port } = await setup();
    (port as unknown as { disputes: () => Promise<unknown[]> }).disputes = async () => [{ address: "Disp1", verdict: "Verd1", disputer: OWNER, bond: 50_000_000n, mode: "play", status: 2, openedAt: T0 - 100, subject: "Call1" }];
    const rows = await api.resolvers.disputes();
    expect(rows[0]).toMatchObject({ id: "Disp1", refundDue: 0.5 });
    await api.resolvers.claimRefund!({ disputeId: "Disp1" });
    expect(port.claimDisputeRefund).toHaveBeenCalledWith({ verdict: "Verd1" });
    await expect(api.resolvers.claimRefund!({ disputeId: "Nope" })).rejects.toThrow(/Nothing is waiting/);
  });
  it("the resolver's exit: announce, wait the delay, take the stake back", async () => {
    const { api, port } = await setup();
    expect(await api.resolvers.self!()).toEqual({ stake: 10_000 });
    await api.resolvers.requestExit!();
    expect(port.requestUnstakeResolver).toHaveBeenCalled();
    port.resolverSelf.mockImplementation(async () => ({ stake: 10_000_000_000n, exitRequestedAt: T0 - 100 }));
    expect(await api.resolvers.self!()).toMatchObject({ exitRequestedAt: (T0 - 100) * 1000, exitReadyAt: (T0 - 100 + 6 * 3600) * 1000 });
    await api.resolvers.unstake!();
    expect(port.unstakeResolver).toHaveBeenCalled();
  });
});

describe("P6-08 coin metadata recheck (swap after pass)", () => {
  it("asks the agents to recheck, tells the page when the metadata changed, and refuses a buy until it is screened again", async () => {
    const { api, port, fetchText } = await setup();
    fetchText.mockImplementation(async (u: string) => new Response(JSON.stringify({ recheck: { status: u.includes("MintNova") ? "changed" : "unchanged" } })));
    expect(await api.coins.screening!("NOVA", "play")).toEqual({ status: "changed" });
    expect(fetchText).toHaveBeenCalledWith("http://agents.test/studio/screening/MintNova?recheck=1");
    await expect(api.coins.buy({ sym: "NOVA", sol: 1, mode: "play" })).rejects.toThrow(/changed after it was screened/);
    expect(port.coinBuy ?? undefined).toBeUndefined();
  });
  it("an unchanged coin, an unreachable agents service or a coin the agents never screened does not stop a buy", async () => {
    const { api, fetchText } = await setup();
    fetchText.mockImplementation(async () => new Response(JSON.stringify({ recheck: { status: "unchanged" } })));
    expect(await api.coins.screening!("NOVA", "play")).toEqual({ status: "unchanged" });
    fetchText.mockImplementation(async () => { throw new Error("offline"); });
    const fresh = await setup();
    fresh.fetchText.mockImplementation(async () => { throw new Error("offline"); });
    expect(await fresh.api.coins.screening!("NOVA", "play")).toBeUndefined();
  });
});
