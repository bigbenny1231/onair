/** Integration round: refund stall and grace paths, release votes, backer votes, spend payout and veto, content-hash recheck, Real resolver pool. */
import { describe, expect, it, vi } from "vitest";
import { FUND_STATUS, VOTE_ACTION, VOTE_STATUS } from "@onair/sdk";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, CoinFundView, CoinVoteView, TxResult } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const DAY = 86_400;
const tx = (): TxResult => ({ signature: `sig${Math.random().toString(36).slice(2, 10)}`, events: [] });
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot", real: "SBotR" }], markets: [], perps: [], coins: [{ sym: "NOVA", play: "MintNova", real: "MintNovaR" }], vaults: [] };
const OWNER = "Owner1111111111111111111111111111111111111";
const NONE = "11111111111111111111111111111111";

async function setup(o: { held?: bigint; votes?: CoinVoteView[]; funds?: CoinFundView[]; mode?: Mode; owner?: string } = {}) {
  const owner = o.owner ?? OWNER;
  const port = {
    owner: () => owner, onOwner: () => () => {}, connect: async () => owner, nowSecs: () => T0,
    stream: async () => undefined, balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    tokenBalance: vi.fn(async () => 500_000_000n), coinPool: async () => undefined, resolvers: async () => [], disputes: async () => [], profile: async () => undefined,
    proofConfig: async () => ({ resolverStake: 10_000_000_000n, realResolverStake: 500_000_000n, disputeUnit: { play: 1n, real: 1n } }),
    onAccount: () => () => {}, canSignSilently: () => true, endSession: async () => undefined, withdraw: async () => ({ ...tx(), amount: 0n }),
    coinVotes: vi.fn(async () => o.votes ?? []), coinFunds: vi.fn(async () => o.funds ?? []), coinVoteLimits: async () => ({ min: 60, max: 7 * DAY }),
    castCoinVote: vi.fn(async () => tx()), executeCoinVote: vi.fn(async () => tx()), unlockCoinVote: vi.fn(async () => tx()),
    contributeToFund: vi.fn(async () => tx()), refundFund: vi.fn(async () => tx()), proposeCoinVote: vi.fn(async () => ({ ...tx(), vote: "RelVote" })),
    releaseFundMilestone: vi.fn(async () => tx()), voteFundMilestone: vi.fn(async () => tx()), vetoCoinVote: vi.fn(async () => tx()), releaseCoinVeto: vi.fn(async () => tx()), coinBaseBalance: vi.fn(async () => o.held ?? 500n), payCoinSpend: vi.fn(async () => tx()),
    claimCoinFees: vi.fn(async () => tx()), claimCoinPartner: vi.fn(async () => tx()), coinContent: vi.fn(async () => ({ contentHash: "aa".repeat(32), symbol: "NOVA" })),
    stakeResolver: vi.fn(async () => tx()), resolverSelf: vi.fn(async () => ({ stake: 500_000_000n, exitRequestedAt: 0 })),
    requestUnstakeResolver: vi.fn(async () => tx()), unstakeResolver: vi.fn(async () => tx()), cancelUnstakeResolver: vi.fn(async () => tx()),
  } as unknown as ChainPort & Record<string, ReturnType<typeof vi.fn>>;
  const fetchText = vi.fn(async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("fetch", fetchText);
  const md = o.mode ?? "play";
  const api = createSolanaServices({ port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://worker", textUrl: "http://agents.test", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => md, subscribe: () => () => {} } });
  return { port: port as never as Record<string, ReturnType<typeof vi.fn>>, api, fetchText };
}
const flush = () => new Promise((r) => setTimeout(r, 40));
const fund = (over: Partial<CoinFundView> = {}): CoinFundView => ({ address: "Fund1", id: 0, creator: "Cr", titleHash: "00".repeat(32), goal: 2_500_000_000n, raised: 3_000_000_000n, released: 0n, deadline: (T0 - 40 * DAY) * 1000, status: FUND_STATUS.RAISING, backers: 4, milestoneCount: 1, nextMilestone: 0, lastReleaseAt: (T0 - 40 * DAY) * 1000, failMarkedAt: 0, pendingVote: NONE, mine: 300_000_000n, ...over } as CoinFundView);
const vote = (over: Partial<CoinVoteView> = {}): CoinVoteView => ({ address: "V1", id: 1, action: VOTE_ACTION.HOLDER_FUND_SPEND, questionHash: "00".repeat(32), target: "T", amount: 5n, param: 0, endsAt: (T0 - 3 * DAY) * 1000, status: VOTE_STATUS.PASSED, tally: [9n, 1n], voters: 3, consumed: false, passedAt: (T0 - 3600) * 1000, vetoFloor: 100n, ...over });

describe("a funded challenge's refund paths (refund() stall and fail grace)", () => {
  it("a funded fund with no release for 30 days can be refunded; a failed milestone vote does it after 10 days", async () => {
    const stalled = await setup({ funds: [fund({ lastReleaseAt: (T0 - 31 * DAY) * 1000 })] });
    expect((await stalled.api.coins.funds!("NOVA", "play"))[0]!.chain).toMatchObject({ canRefund: true });
    const fresh = await setup({ funds: [fund({ lastReleaseAt: (T0 - 5 * DAY) * 1000 })] });
    expect((await fresh.api.coins.funds!("NOVA", "play"))[0]!.chain).toMatchObject({ canRefund: false });
    const grace = await setup({ funds: [fund({ lastReleaseAt: (T0 - 5 * DAY) * 1000, failMarkedAt: (T0 - 11 * DAY) * 1000 })] });
    expect((await grace.api.coins.funds!("NOVA", "play"))[0]!.chain).toMatchObject({ canRefund: true });
    const early = await setup({ funds: [fund({ lastReleaseAt: (T0 - 5 * DAY) * 1000, failMarkedAt: (T0 - 2 * DAY) * 1000 })] });
    expect((await early.api.coins.funds!("NOVA", "play"))[0]!.chain).toMatchObject({ canRefund: false });
  });
});

describe("milestone release from the app", () => {
  it("the creator proposes the release vote (target fund, param the next milestone), then settles it once it ended", async () => {
    const { api, port } = await setup({ owner: "Cr", funds: [fund({ lastReleaseAt: (T0 - 5 * DAY) * 1000, mine: undefined })] });
    const c = (await api.coins.funds!("NOVA", "play"))[0]!;
    expect(c.chain).toMatchObject({ canProposeRelease: true });
    await api.coins.proposeRelease!({ sym: "NOVA", fundId: "Fund1", mode: "play" });
    expect(port.proposeCoinVote).toHaveBeenCalledWith(expect.objectContaining({ mint: "MintNova", action: VOTE_ACTION.RELEASE_MILESTONE, target: "Fund1", param: 0, durationSecs: DAY }));
    // the vote ended: the fund names it as its pending vote
    port.coinVotes.mockImplementation(async () => [vote({ address: "RelVote", action: VOTE_ACTION.RELEASE_MILESTONE, target: "Fund1", status: VOTE_STATUS.OPEN })]);
    port.coinFunds.mockImplementation(async () => [fund({ pendingVote: "RelVote", lastReleaseAt: (T0 - 5 * DAY) * 1000, mine: undefined, creator: "Cr", backerYes: 3_000_000_000n })]);
    const after = (await api.coins.funds!("NOVA", "play"))[0]!;
    expect(after.chain).toMatchObject({ release: { vote: "RelVote", canRelease: false, open: true } });
    expect(after.chain?.canProposeRelease).toBeUndefined();
    port.coinVotes.mockImplementation(async () => [vote({ address: "RelVote", action: VOTE_ACTION.RELEASE_MILESTONE, target: "Fund1", status: VOTE_STATUS.PASSED })]);
    await api.coins.funds!("NOVA", "play");
    await api.coins.releaseMilestone!({ sym: "NOVA", fundId: "Fund1", mode: "play" });
    expect(port.releaseFundMilestone).toHaveBeenCalledWith({ mint: "MintNova", fund: "Fund1", vote: "RelVote" });
  });
  it("a PASSED release vote the backers have not approved cannot be settled before 7 days after it passed (the program answers BackerApproval); approval or the window opens it", async () => {
    const passedAt = (T0 - 2 * DAY) * 1000;
    const voteAt = (over: Partial<CoinVoteView> = {}) => vote({ address: "RelVote", action: VOTE_ACTION.RELEASE_MILESTONE, target: "Fund1", status: VOTE_STATUS.PASSED, passedAt, ...over });
    const f = (over: Partial<CoinFundView> = {}) => fund({ pendingVote: "RelVote", lastReleaseAt: (T0 - 5 * DAY) * 1000, mine: undefined, creator: "Cr", ...over });
    // 3000 raised, the creator put in 1000: the backers need 2/3 of 2000
    const waiting = await setup({ owner: "Cr", votes: [voteAt()], funds: [f({ creatorRaised: 1_000_000_000n, backerYes: 1_000_000_000n })] });
    const w = (await waiting.api.coins.funds!("NOVA", "play"))[0]!.chain!.release!;
    expect(w).toMatchObject({ canRelease: false, open: false, releaseWaitsUntil: passedAt + 7 * DAY * 1000 });
    expect(w.releaseNote).toMatch(/backers have not approved/i);
    await expect(waiting.api.coins.releaseMilestone!({ sym: "NOVA", fundId: "Fund1", mode: "play" })).rejects.toThrow(/No release vote to settle yet/);
    // approved by 2/3 of the outside money (the creator's own money does not count)
    const approved = await setup({ owner: "Cr", votes: [voteAt()], funds: [f({ creatorRaised: 1_000_000_000n, backerYes: 1_400_000_000n })] });
    expect((await approved.api.coins.funds!("NOVA", "play"))[0]!.chain!.release).toMatchObject({ canRelease: true });
    // not approved, but the window is over (it then counts as failed on chain)
    const late = await setup({ owner: "Cr", votes: [voteAt({ passedAt: (T0 - 8 * DAY) * 1000 })], funds: [f({ creatorRaised: 1_000_000_000n, backerYes: 0n })] });
    expect((await late.api.coins.funds!("NOVA", "play"))[0]!.chain!.release).toMatchObject({ canRelease: true });
    // a failed holder vote has no backer condition
    const failed = await setup({ owner: "Cr", votes: [voteAt({ status: VOTE_STATUS.FAILED })], funds: [f({ backerYes: 0n })] });
    expect((await failed.api.coins.funds!("NOVA", "play"))[0]!.chain!.release).toMatchObject({ canRelease: true });
  });
  it("a backer (not the creator) approves or rejects; the creator's own wallet is never offered it", async () => {
    const { api, port } = await setup({ funds: [fund({ lastReleaseAt: (T0 - 5 * DAY) * 1000 })] });
    expect((await api.coins.funds!("NOVA", "play"))[0]!.chain).toMatchObject({ canBackerVote: true });
    await api.coins.backerVote!({ sym: "NOVA", fundId: "Fund1", approve: true, mode: "play" });
    expect(port.voteFundMilestone).toHaveBeenCalledWith({ fund: "Fund1", approve: true });
    const creator = await setup({ owner: "Cr", funds: [fund({ creator: "Cr" })] });
    expect((await creator.api.coins.funds!("NOVA", "play"))[0]!.chain?.canBackerVote).toBeUndefined();
  });
});

describe("veto stake sizing and release", () => {
  it("stakes what it takes to cancel (more than the floor when the yes tally is large), never more than the wallet holds, and refuses below the floor", async () => {
    const big = await setup({ votes: [vote({ vetoNeeded: 300n })] });
    await big.api.coins.list(); await flush(); await big.api.coins.funds!("NOVA", "play");
    await big.api.coins.vetoVote!({ sym: "NOVA", voteId: "V1", mode: "play" });
    expect(big.port.vetoCoinVote).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1", amount: 300n });
    const capped = await setup({ votes: [vote({ vetoNeeded: 300n })], held: 150n });
    await capped.api.coins.list(); await flush(); await capped.api.coins.funds!("NOVA", "play");
    await capped.api.coins.vetoVote!({ sym: "NOVA", voteId: "V1", mode: "play" });
    expect(capped.port.vetoCoinVote).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1", amount: 150n });
    const poor = await setup({ votes: [vote()], held: 99n });
    await poor.api.coins.list(); await flush(); await poor.api.coins.funds!("NOVA", "play");
    await expect(poor.api.coins.vetoVote!({ sym: "NOVA", voteId: "V1", mode: "play" })).rejects.toThrow(/at least 1%/);
  });
  it("the wallet's own stake can be taken back only after its lock ran out", async () => {
    const locked = await setup({ votes: [vote({ vetoStake: { amount: 100n, unlocksAt: (T0 + DAY) * 1000 } })] });
    await locked.api.coins.list(); await flush(); await locked.api.coins.funds!("NOVA", "play");
    expect((await locked.api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!.chain?.spend).toMatchObject({ vetoStaked: true, canReleaseVeto: false });
    await expect(locked.api.coins.releaseVeto!({ sym: "NOVA", voteId: "V1", mode: "play" })).rejects.toThrow(/locked/);
    const open = await setup({ votes: [vote({ vetoStake: { amount: 100n, unlocksAt: (T0 - 1) * 1000 } })] });
    await open.api.coins.list(); await flush(); await open.api.coins.funds!("NOVA", "play");
    await open.api.coins.releaseVeto!({ sym: "NOVA", voteId: "V1", mode: "play" });
    expect(open.port.releaseCoinVeto).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1" });
  });
});

describe("spend votes: pay out and veto", () => {
  it("a passed spend vote can be paid, and vetoed while its 48 h timelock runs", async () => {
    const { api, port } = await setup({ votes: [vote()] });
    await api.coins.list(); await flush(); await api.coins.funds!("NOVA", "play");
    const v = (await api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!;
    expect(v.chain?.spend).toMatchObject({ canPay: true, canVeto: true });
    await api.coins.vetoVote!({ sym: "NOVA", voteId: "V1", mode: "play" });
    // the stake is the 1% floor (100) at least
    expect(port.vetoCoinVote).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1", amount: 100n });
    await api.coins.payoutSpend!({ sym: "NOVA", voteId: "V1", mode: "play" });
    expect(port.payCoinSpend).toHaveBeenCalledWith({ mint: "MintNova", vote: "V1", kind: "fund" });
  });
  it("after the timelock nobody can veto; a vetoed vote reads vetoed and pays nothing", async () => {
    const late = await setup({ votes: [vote({ passedAt: (T0 - 3 * DAY) * 1000 })] });
    await late.api.coins.list(); await flush(); await late.api.coins.funds!("NOVA", "play");
    expect((await late.api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!.chain?.spend).toMatchObject({ canPay: true, canVeto: false });
    const vetoed = await setup({ votes: [vote({ status: VOTE_STATUS.VETOED })] });
    await vetoed.api.coins.list(); await flush(); await vetoed.api.coins.funds!("NOVA", "play");
    const v = (await vetoed.api.coins.list()).find((x) => x.sym === "NOVA")!.votes[0]!;
    expect(v.endsIn).toBe("vetoed"); expect(v.chain?.spend).toMatchObject({ canPay: false, vetoed: true });
    await expect(vetoed.api.coins.payoutSpend!({ sym: "NOVA", voteId: "V1", mode: "play" })).rejects.toThrow(/nothing to pay/);
  });
});

describe("content hash recheck (P6-09)", () => {
  it("an unchanged recheck whose bytes no longer hash to Coin.content_hash reads changed", async () => {
    const { api, fetchText } = await setup();
    fetchText.mockImplementation(async () => new Response(JSON.stringify({ recheck: { status: "unchanged", contentHash: "bb".repeat(32) } })));
    expect(await api.coins.screening!("NOVA", "play")).toEqual({ status: "changed" });
    const same = await setup();
    same.fetchText.mockImplementation(async () => new Response(JSON.stringify({ recheck: { status: "unchanged", contentHash: "aa".repeat(32) } })));
    expect(await same.api.coins.screening!("NOVA", "play")).toEqual({ status: "unchanged" });
  });
});

describe("resolver pools (P1-01) and exit", () => {
  it("Real stakes wrapped SOL into the Real pool and shows its own stake; exit and cancel follow the mode", async () => {
    const { api, port } = await setup({ mode: "real" });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.resolvers.requirements("real").stake).toBe(0.5);
    await api.resolvers.join({ stake: 0.5, mode: "real" });
    expect(port.stakeResolver).toHaveBeenCalledWith("real");
    expect(await api.resolvers.self!()).toEqual({ stake: 0.5 });
    await api.resolvers.requestExit!(); expect(port.requestUnstakeResolver).toHaveBeenCalledWith("real");
    await api.resolvers.cancelExit!(); expect(port.cancelUnstakeResolver).toHaveBeenCalledWith("real");
  });
});
