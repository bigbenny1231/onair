import { canonicalJson, rationaleHash, sha256Hex } from "../canonical.js";
import { signIntent, type ChainAdapter, type Mode, type VaultKind, type VaultMoveWire } from "../chain/adapter.js";
import { dryRunForRealChain, type AiGateway } from "../gateway-client.js";
import type { AgentKey } from "../keys.js";
import { silentLogger, type Logger } from "../log.js";
import { checkPolicy } from "./policy.js";
import { STRATEGIES, type Strategy } from "./strategies.js";
import type { StrategyContext, VaultMove, VaultPolicy, VaultSnapshot } from "./types.js";

export interface VaultReview {
  approve: boolean;
  reasons: string[];
  riskFlags: string[];
}

export type Decision = "unsupported_move" | "executed" | "rejected_by_policy" | "rejected_by_review" | "held_no_review" | "skipped_duplicate" | "chain_error";

export interface DecisionRecord {
  agent: VaultKind;
  signer: string;
  mode: Mode;
  slot: number;
  move: VaultMoveWire & { effect: string; reasonCodes: string[] };
  decision: Decision;
  rationaleHash: string;
  rationale: unknown;
  review: { status: string; model: string | null; approve: boolean | null; riskFlags: string[] } | null;
  proposalId?: string;
  txs?: string[];
  error?: string;
  /** Wall-clock time of the decision (not part of the rationale, which stays reproducible). */
  at?: string;
}

/** An approval is acted on only when the reviewer raised no concern at all (the gateway enforces the same rule). */
const MAX_BACKOFF_S = 3600;

export function moveToWire(m: VaultMove): VaultMoveWire {
  return { action: m.action, amount: m.amount.toString(), params: m.params };
}

/** Snapshot with amounts as strings, for hashing and for the review prompt. */
export function snapshotWire(s: VaultSnapshot) {
  return {
    kind: s.kind,
    mode: s.mode,
    slot: s.slot,
    takenAt: s.takenAt,
    free: s.free.toString(),
    reserved: s.reserved.toString(),
    outstanding: s.outstanding.toString(),
    paused: s.paused,
    drawdownBps: s.drawdownBps,
    disputesOpen: s.disputesOpen,
  };
}

export function policyWire(p: VaultPolicy): unknown {
  return JSON.parse(canonicalJson(p));
}

/**
 * One vault agent: deterministic strategy code, its own key, and a Claude review.
 *
 * tick() derives moves from the public snapshot, drops any that fail the hard policy check, asks
 * the gateway for a structured review (approve, reasons, risk flags), hashes the full rationale
 * (sha256 of canonical JSON) and, only on an approval, signs and sends propose plus approve with
 * that hash. No review means no move: a capped, slow or failed reviewer holds the move.
 */
export class VaultAgent {
  /** When a move was last put to the (paid) reviewer, and how often in a row its chain write failed. */
  private lastProposed = new Map<string, number>();
  private failures = new Map<string, number>();
  private inFlight = new Set<string>();
  readonly log: DecisionRecord[] = [];

  constructor(
    readonly kind: VaultKind,
    private readonly key: AgentKey,
    private readonly gateway: AiGateway,
    private readonly chain: ChainAdapter,
    private policy: VaultPolicy,
    private readonly logger: Logger = silentLogger,
    private readonly strategy: Strategy = STRATEGIES[kind],
    private readonly maxLog = 500,
  ) {}

  get signer(): string {
    return this.key.address;
  }

  setPolicy(p: VaultPolicy) {
    this.policy = p;
  }

  async tick(snapshot: VaultSnapshot, ctx: StrategyContext): Promise<DecisionRecord[]> {
    if (snapshot.kind !== this.kind) throw new Error(`${this.kind} agent got a ${snapshot.kind} snapshot`);
    const moves = this.strategy(snapshot, ctx, this.policy);
    const out: DecisionRecord[] = [];
    for (const move of moves) out.push(await this.handle(move, snapshot, ctx.now));
    return out;
  }

  private moveKey(mode: Mode, m: VaultMove) {
    return canonicalJson({ mode, action: m.action, params: m.params });
  }

  private async handle(move: VaultMove, s: VaultSnapshot, now: Date): Promise<DecisionRecord> {
    const wire = moveToWire(move);
    const key = this.moveKey(s.mode, move);
    const snapWire = snapshotWire(s);
    const base = {
      v: 1,
      agent: this.kind,
      signer: this.key.address,
      mode: s.mode,
      slot: s.slot,
      snapshotHash: sha256Hex(canonicalJson(snapWire)),
      policyHash: sha256Hex(canonicalJson(policyWire(this.policy))),
      move: { ...wire, effect: move.effect, reasonCodes: move.reasonCodes, metrics: move.metrics },
    };
    const recordMove = { ...wire, effect: move.effect, reasonCodes: move.reasonCodes };

    const last = this.lastProposed.get(key);
    // Every move that reached the reviewer starts a cooldown (a failed chain write backs off exponentially),
    // so a move that cannot execute never costs a paid review on every snapshot.
    const cool = Math.min(MAX_BACKOFF_S, this.policy.cooldownS * 2 ** Math.min(10, this.failures.get(key) ?? 0));
    if (this.inFlight.has(key) || (last !== undefined && now.getTime() - last < cool * 1000)) {
      const rationale = { ...base, guard: { ok: true, violations: [] }, decision: "skipped_duplicate" };
      return this.push({ agent: this.kind, signer: this.key.address, mode: s.mode, slot: s.slot, move: recordMove, decision: "skipped_duplicate", rationaleHash: rationaleHash(rationale).hex, rationale, review: null });
    }

    const unsupported = this.chain.unsupportedMove?.(this.kind, wire) ?? null;
    if (unsupported) {
      // Cheap and certain: the chain has no proposal for this move. Do not pay for a review of it.
      const rationale = { ...base, guard: { ok: true, violations: [] }, unsupported, decision: "unsupported_move" };
      this.lastProposed.set(key, now.getTime());
      return this.push({ agent: this.kind, signer: this.key.address, mode: s.mode, slot: s.slot, move: recordMove, decision: "unsupported_move", rationaleHash: rationaleHash(rationale).hex, rationale, review: null, error: unsupported });
    }

    const guard = checkPolicy(move, s, this.policy, now);
    if (!guard.ok) {
      const rationale = { ...base, guard, decision: "rejected_by_policy" };
      return this.push({ agent: this.kind, signer: this.key.address, mode: s.mode, slot: s.slot, move: recordMove, decision: "rejected_by_policy", rationaleHash: rationaleHash(rationale).hex, rationale, review: null });
    }

    this.inFlight.add(key);
    try {
      const ageS = Math.max(0, Math.round((now.getTime() - new Date(s.takenAt).getTime()) / 1000));
      const res = await this.gateway.run<VaultReview>("vault_review", {
        vault: { kind: this.kind, mode: s.mode },
        move: wire,
        policy: policyWire(this.policy),
        snapshot: snapWire,
        reasonCodes: move.reasonCodes,
        metrics: { ...move.metrics, snapshotAgeS: ageS, disputeOpen: s.disputesOpen > 0 },
      });
      // Canned dry-run answers must never move real vault funds.
      const out = res.status === "ok" && !dryRunForRealChain(this.chain, res) ? res.output : null;
      // No usable review (gateway down, capped, dry run): ask again soon and for free rather than wait a full cooldown.
      if (out) this.lastProposed.set(key, now.getTime());
      const review = {
        status: res.status,
        model: res.model,
        approve: out ? out.approve : null,
        reasons: out?.reasons ?? [],
        riskFlags: out?.riskFlags ?? [],
      };
      const approved = Boolean(out?.approve) && review.riskFlags.length === 0;
      const decision: Decision = !out ? "held_no_review" : approved ? "executed" : "rejected_by_review";
      const rationale = { ...base, guard, review, decision };
      const hash = rationaleHash(rationale);
      const rec: DecisionRecord = {
        agent: this.kind,
        signer: this.key.address,
        mode: s.mode,
        slot: s.slot,
        move: recordMove,
        decision,
        rationaleHash: hash.hex,
        rationale,
        review: { status: review.status, model: review.model, approve: review.approve, riskFlags: review.riskFlags },
      };
      if (decision !== "executed") return this.push(rec);

      try {
        const proposeArgs = { vault: this.kind, mode: s.mode, move: wire, rationaleHash: hash.hex };
        const proposed = await this.chain.proposeMove(proposeArgs, signIntent(this.key, "proposeMove", proposeArgs));
        const approveArgs = { vault: this.kind, mode: s.mode, proposalId: proposed.proposalId, rationaleHash: hash.hex };
        const approved = await this.chain.approveMove(approveArgs, signIntent(this.key, "approveMove", approveArgs));
        this.failures.delete(key);
        return this.push({ ...rec, proposalId: proposed.proposalId, txs: [proposed.signature, approved.signature] });
      } catch (err) {
        this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
        return this.push({ ...rec, decision: "chain_error", error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      this.inFlight.delete(key);
    }
  }

  private push(rec: DecisionRecord): DecisionRecord {
    rec.at = new Date().toISOString();
    this.log.push(rec);
    if (this.log.length > this.maxLog) this.log.splice(0, this.log.length - this.maxLog);
    this.logger.log("info", "vault decision", {
      agent: rec.agent,
      mode: rec.mode,
      action: rec.move.action,
      amount: rec.move.amount,
      decision: rec.decision,
      rationaleHash: rec.rationaleHash,
      review: rec.review?.status ?? null,
    });
    return rec;
  }
}
