import { describe, expect, it } from "vitest";
import { rationaleHash } from "../src/canonical.js";
import { verifyIntent } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { VaultAgent } from "../src/vaults/agent.js";
import { checkPolicy } from "../src/vaults/policy.js";
import { herald, oracle, sentinel, tempo } from "../src/vaults/strategies.js";
import type { StrategyContext, VaultMove } from "../src/vaults/types.js";
import { FakeGateway, NOW, snap } from "./helpers.js";

const P = defaultPolicies().play;
const ctx = (over: Partial<StrategyContext> = {}): StrategyContext => ({ now: NOW, ...over });
const thinMarket = { marketId: "BOTS-SET-7", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n };
const approve = { output: { approve: true, reasons: ["Fits the policy."], riskFlags: [] } };

const addMove = (amount: bigint): VaultMove => ({ action: "deposit_liquidity", amount, params: {}, effect: "adds_risk", reasonCodes: [], metrics: {} });

describe("hard policy check", () => {
  const s = snap(); // total 100,000 pts: free 80k
  it("passes a move inside every limit", () => {
    expect(checkPolicy(addMove(5_000_000_000n), s, P.oracle, NOW)).toEqual({ ok: true, violations: [] });
  });
  it("blocks moves over max bps, over free, or leaving too little free", () => {
    expect(checkPolicy(addMove(10_000_000_001n), s, P.oracle, NOW).violations).toContain("move_over_max_bps");
    const lowFree = snap({ free: 21_000_000_000n, reserved: 79_000_000_000n, outstanding: 0n });
    expect(checkPolicy(addMove(2_000_000_000n), lowFree, P.oracle, NOW).violations).toContain("free_below_min");
    const tiny = snap({ free: 1n, reserved: 0n, outstanding: 0n });
    expect(checkPolicy(addMove(5n), tiny, P.oracle, NOW).violations).toContain("move_over_free");
  });
  it("blocks risk while paused, in a dispute, in drawdown or on a stale snapshot", () => {
    expect(checkPolicy(addMove(1n), snap({ paused: true }), P.oracle, NOW).violations).toContain("vault_paused");
    expect(checkPolicy(addMove(1n), snap({ disputesOpen: 1 }), P.oracle, NOW).violations).toContain("dispute_open");
    expect(checkPolicy(addMove(1n), snap({ drawdownBps: 2000 }), P.oracle, NOW).violations).toContain("drawdown_over_limit");
    expect(checkPolicy(addMove(1n), snap({ takenAt: "2026-11-24T11:00:00Z" }), P.oracle, NOW).violations).toContain("stale_snapshot");
  });
  it("always lets an agent reduce risk, even paused or in a dispute", () => {
    const pull: VaultMove = { ...addMove(70_000_000_000n), action: "withdraw_liquidity", effect: "reduces_risk" };
    expect(checkPolicy(pull, snap({ paused: true, disputesOpen: 2, drawdownBps: 5000 }), P.oracle, NOW).ok).toBe(true);
  });
});

describe("deterministic strategies", () => {
  it("Oracle tops up thin markets with time left and pulls from resolved or ending ones", () => {
    const moves = oracle(snap(), ctx({
      markets: [
        thinMarket,
        { marketId: "A-RESOLVED", depth: 0n, secondsToEnd: 0, resolved: true, oracleShare: 3_000_000_000n },
        { marketId: "Z-ENDING", depth: 0n, secondsToEnd: 60, resolved: false, oracleShare: 0n },
      ],
    }), P.oracle);
    expect(moves.map((m) => [m.action, m.params.market, m.amount])).toEqual([
      ["withdraw_liquidity", "A-RESOLVED", 3_000_000_000n],
      ["deposit_liquidity", "BOTS-SET-7", 4_000_000_000n],
    ]);
  });

  it("Oracle caps a deposit at what the market creator's bond still covers (wave 1g)", () => {
    const capped = oracle(snap(), ctx({ markets: [{ ...thinMarket, bondRoom: 1_000_000_000n }] }), P.oracle);
    expect(capped).toHaveLength(1);
    expect(capped[0]).toMatchObject({ action: "deposit_liquidity", amount: 1_000_000_000n, reasonCodes: ["depth_below_target", "creator_bond_short"], metrics: { bondRoom: "1000000000" } });
    expect(oracle(snap(), ctx({ markets: [{ ...thinMarket, bondRoom: 0n }] }), P.oracle)).toEqual([]);
    expect(oracle(snap(), ctx({ markets: [{ ...thinMarket, bondRoom: 10_000_000_000_000n }] }), P.oracle)[0]!.reasonCodes).toEqual(["depth_below_target"]);
  });

  it("Tempo lowers the busiest cap above the band and raises a pressed cap below it", () => {
    const perps = [
      { market: "BOTS-SWEEP", reserved: 30_000_000_000n, cap: 40_000_000_000n, openInterest: 39_000_000_000n },
      { market: "CLAUDE-MATCH", reserved: 5_000_000_000n, cap: 10_000_000_000n, openInterest: 1_000_000_000n },
    ];
    const high = tempo(snap({ kind: "tempo", free: 30_000_000_000n, reserved: 70_000_000_000n, outstanding: 0n }), ctx({ perps }), P.tempo);
    expect(high[0]).toMatchObject({ action: "lower_reserve_cap", params: { market: "BOTS-SWEEP" }, effect: "reduces_risk" });
    const low = tempo(snap({ kind: "tempo", free: 90_000_000_000n, reserved: 10_000_000_000n, outstanding: 0n }), ctx({ perps }), P.tempo);
    expect(low[0]).toMatchObject({ action: "raise_reserve_cap", params: { market: "BOTS-SWEEP" }, effect: "adds_risk" });
    expect(tempo(snap({ kind: "tempo", drawdownBps: 3000 }), ctx({ perps }), P.tempo)[0]!.action).toBe("pause_new_opens");
  });

  it("Herald releases only vote-approved milestones, capped by policy, and sweeps fees", () => {
    const moves = herald(snap({ kind: "herald" }), ctx({
      milestones: [
        { coin: "BOTS", milestoneId: "m2", approvedByVote: true, requested: 5_000_000_000n, released: false },
        { coin: "BOTS", milestoneId: "m1", approvedByVote: false, requested: 1n, released: false },
        { coin: "MATE", milestoneId: "m3", approvedByVote: true, requested: 1n, released: true },
      ],
      feeSweeps: [{ coin: "HILO", accrued: 20_000_000n }, { coin: "MATE", accrued: 1n }],
    }), P.herald);
    expect(moves.map((m) => [m.action, m.amount])).toEqual([
      ["release_milestone", 2_000_000_000n],
      ["sweep_fees_to_holder_fund", 20_000_000n],
    ]);
    expect(moves[0]!.reasonCodes).toContain("capped_at_policy");
  });

  it("Sentinel shrinks the seed when utilisation is high", () => {
    const m = sentinel(snap({ kind: "sentinel", free: 30_000_000_000n, outstanding: 70_000_000_000n, reserved: 0n }), ctx(), P.sentinel);
    expect(m[0]).toMatchObject({ action: "set_seed_size", params: { seedPerSide: "37500000" }, effect: "reduces_risk" });
  });

  it("gives the same moves for the same inputs", () => {
    const c = ctx({ markets: [thinMarket] });
    expect(oracle(snap(), c, P.oracle)).toEqual(oracle(snap(), c, P.oracle));
  });
});

describe("vault agent: propose, review, hash, sign", () => {
  const setup = (answer: any, policy = P.oracle) => {
    const key = AgentKey.generate();
    const gw = new FakeGateway({ vault_review: answer });
    const chain = new LoggingChainAdapter();
    const agent = new VaultAgent("oracle", key, gw, chain, policy);
    return { key, gw, chain, agent };
  };

  it("on approval proposes and approves on chain with the sha256 of the canonical rationale", async () => {
    const { key, gw, chain, agent } = setup(approve);
    const [rec] = await agent.tick(snap(), ctx({ markets: [thinMarket] }));
    expect(rec!.decision).toBe("executed");
    expect(gw.jobs()).toEqual(["vault_review"]);
    expect(gw.calls[0]!.input).toMatchObject({ vault: { kind: "oracle", mode: "play" }, move: { action: "deposit_liquidity", amount: "4000000000" } });
    expect(rec!.rationaleHash).toBe(rationaleHash(rec!.rationale).hex);
    const [propose, approveTx] = chain.records;
    expect(propose!.method).toBe("proposeMove");
    expect(approveTx!.method).toBe("approveMove");
    expect((approveTx!.args as any).rationaleHash).toBe(rec!.rationaleHash);
    expect((propose!.args as any).rationaleHash).toBe(rec!.rationaleHash);
    expect(approveTx!.intent.signer).toBe(key.address);
    expect(verifyIntent(approveTx!.intent, "approveMove", approveTx!.args)).toBe(true);
    expect((rec!.rationale as any).review).toMatchObject({ approve: true, model: "fake-model" });
  });

  it("produces the same rationale hash for the same snapshot, policy, move and review", async () => {
    const a = await setup(approve).agent.tick(snap(), ctx({ markets: [thinMarket] }));
    const b = await setup(approve).agent.tick(snap(), ctx({ markets: [thinMarket], now: new Date(NOW.getTime() + 5000) }));
    // Different agent keys sign them, so the rationales differ only by signer.
    const strip = (r: any) => ({ ...r, signer: undefined });
    expect(rationaleHash(strip(a[0]!.rationale)).hex).toBe(rationaleHash(strip(b[0]!.rationale)).hex);
  });

  it("writes nothing on chain when the review rejects or carries a blocking flag", async () => {
    const rejected = setup({ output: { approve: false, reasons: ["Too concentrated."], riskFlags: ["concentration"] } });
    expect((await rejected.agent.tick(snap(), ctx({ markets: [thinMarket] })))[0]!.decision).toBe("rejected_by_review");
    expect(rejected.chain.records).toHaveLength(0);
    const flagged = setup({ output: { approve: true, reasons: ["ok"], riskFlags: ["stale_data"] } });
    expect((await flagged.agent.tick(snap(), ctx({ markets: [thinMarket] })))[0]!.decision).toBe("rejected_by_review");
    expect(flagged.chain.records).toHaveLength(0);
  });

  it("holds the move when there is no review (cap reached or reviewer down)", async () => {
    for (const status of ["denied", "unavailable"] as const) {
      const { chain, agent } = setup({ status, output: { approve: false, reasons: ["cap"], riskFlags: ["other"] } });
      const [rec] = await agent.tick(snap(), ctx({ markets: [thinMarket] }));
      expect(rec!.decision).toBe("held_no_review");
      expect(chain.records).toHaveLength(0);
    }
  });

  it("never asks the model about a move that fails the hard policy", async () => {
    const { gw, chain, agent } = setup(approve);
    const [rec] = await agent.tick(snap({ paused: true }), ctx({ markets: [thinMarket] }));
    expect(rec!.decision).toBe("rejected_by_policy");
    expect((rec!.rationale as any).guard.violations).toContain("vault_paused");
    expect(gw.calls).toHaveLength(0);
    expect(chain.records).toHaveLength(0);
  });

  it("does not propose the same move again inside the cooldown", async () => {
    const { chain, agent } = setup(approve);
    await agent.tick(snap(), ctx({ markets: [thinMarket] }));
    const [again] = await agent.tick(snap(), ctx({ markets: [thinMarket], now: new Date(NOW.getTime() + 60_000) }));
    expect(again!.decision).toBe("skipped_duplicate");
    expect(chain.of("proposeMove")).toHaveLength(1);
    const [later] = await agent.tick(snap({ takenAt: "2026-11-24T12:10:59Z" }), ctx({ markets: [thinMarket], now: new Date(NOW.getTime() + 661_000) }));
    expect(later!.decision).toBe("executed");
  });

  it("refuses a snapshot for another vault", async () => {
    await expect(setup(approve).agent.tick(snap({ kind: "tempo" }), ctx())).rejects.toThrow();
  });
});
