/**
 * Keeper: one idempotent pass over chain state that cranks everything time-driven. Safe to run
 * twice (or as two processes): each action is decided from fresh chain reads, the programs refuse
 * repeats, and a refused action is logged and skipped.
 *
 *   calls     lock_call once lock_at passes; settle_call as soon as a usable verdict exists and the
 *             watch window has ended (or, for house calls, once the reveal deadline passes with no
 *             verdict: settle_call voids with NO_REVEAL); record_call_pot for a settled call whose
 *             verdict has no pot yet (open_dispute needs it); void_forward only for a creator call
 *             with no verdict account that is past the stale window (the later of watch end and
 *             reveal deadline, + 15 minutes). It never voids a call whose verdict is in flight.
 *   verdicts  finalize a PROVISIONAL verdict once dispute_ends_at passes (10 minute window);
 *             draw_panel for a PENDING grade M verdict (review) or a DISPUTED one (dispute) once
 *             its committed panel slot has passed (recommit_panel_slot, which refills the panel's
 *             DrawSnapshot, if that slot's hash has aged out of SlotHashes); once LAPSE_SECS (6 h) have
 *             passed since the panel became necessary (review: Verdict.settled_at; dispute:
 *             Dispute.opened_at) and no panel could be drawn (too few resolvers), lapse_review (the
 *             verdict becomes FINAL VOID) or lapse_dispute (the verdict also becomes FINAL VOID, the
 *             bond goes back); both release the snapshot's seat locks in the registry.
 *   disputes  (R3-1) every OPEN dispute's panel is drawn first thing in a pass, the moment its committed slot passed; an aged-out slot hash is
 *             recommitted at once; lapse_dispute only when the program itself answered NotEnoughResolvers.
 *   panels    tally_panel (review) / rule_dispute (dispute) once every seat voted or the panel
 *             closed; settle_seat for every seat of a tallied panel.
 *   perps     knockout positions whose mark crossed the knock-out; settle_outcome once the perp's
 *             verdict is FINAL, or (wave 1h) with no verdict once its market voided without one;
 *             settle_cut after the scheduled cut (retried until it takes; past CUT_GRACE_SECS the program
 *             takes a partial-weight average).
 *   markets   resolve an OPEN market once its creator's verdict is FINAL or OVERTURNED (a VOID verdict
 *             voids it and opens the 7-day YES / NO refund); void_stale (wave 1g) for an OPEN market
 *             with no verdict account 2 days after its end.
 *   closeouts (P5-01) every CLOSE_EVERY_PASSES passes: close_position for every claimed position of a SETTLED or VOIDED
 *             call once claims are over, close_call once no position is left open (and no exposure), close_ride_position
 *             (cashed out, or busted and nothing claimable) and close_ride (ended / busted, no riders): the programs'
 *             own eligibility checks are mirrored so a refused close costs no RPC send. At most `closeBudget` closes
 *             per pass; one failing item is logged and skipped. Rent returns to whoever paid it (the program pins it).
 *   vaults    (P5-01) process_withdrawals for every vault whose queue head is ready (not paused, NAV not marked this
 *             second): up to `withdrawBatch` requests per transaction, stopping at the first one that is not ready.
 *   sending   (P5-02) every crank transaction (pokes aside: see marks) carries a priority fee (KEEPER_PRIORITY_MICROLAMPORTS), is re-sent with the same
 *             blockhash every `rebroadcastMs` until it confirms or its blockhash expires, then retried once on a fresh
 *             blockhash; independent items of a phase run `concurrency` at a time instead of one after the other.
 *   P1 hooks (merged): close_call waits for Call.ride_claims_open == 0 (or the 90 day escape) and for the dispute remainder:
 *             penalize_house_void (house no-reveal void), claim_seed_dispute (overturned house verdict, Sentinel seed) and
 *             sweep_dispute_remainder run first; close_panel / close_dispute / close_verdict follow their grace periods.
 *             P2-06 needs no close_void_window crank (a void market's refunds close it).
 *   marks     (own loop, runPokes) poke_mark every open perp every 2 s until its cut_ts, so the mark
 *             window settle_cut needs (wave 1h: the 120 s before the cut) stays covered with no trades. Pokes stop at cut_ts (the
 *             program refuses them after: PastCut) and once the pm-AMM market is resolved or past its end_ts (MarkUnavailable). A poke
 *             is fire and forget (sent on a cached blockhash through every poke RPC, sent once more a second later, no confirmation
 *             loop), and never waits on a read once the keeper has a perp list, a clock skew and a blockhash: those are read again in
 *             the background and the last good one is used meanwhile (a throttled public RPC refusing a read must not stop the pokes).
 *   refusals  a program refusal that is not about time (TIMING_ERRORS) backs that action on that target off: 10 min, doubling, 1 h at most.
 */
import { resolveDammVault, type DammHistory } from "./damm.ts";
import {
  address, appendTransactionMessageInstructions, createTransactionMessage, getBase64EncodedWireTransaction, getSignatureFromTransaction, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
  type Blockhash, type Instruction, type TransactionSigner,
} from "@solana/kit";
import { base58Encode, ChainError, COMPUTE_BUDGET_PROGRAM, DEFAULT_PUBKEY, DISPUTE_STATUS, LAPSE_SECS, OnairClient, VERDICT_STATUS, type CallAccount, type DisputeAccount, type StreamAccount, type VerdictAccount } from "../chain/onair-client.ts";
import { MARKET_STALE_SECS, MARKET_STATUS, OnairIx, PM_AMM_PROGRAM, type MarketLinkAccount } from "../chain/onair-ix.ts";
import { pubkeyBytes } from "../chain/idl-codec.ts";
import { u64le } from "../chain/onair-client.ts";
import { CloseIx } from "./close-ix.ts";

const STALE_VOID_SECS = 15 * 60;
/** Byte offset of Call.phase in the account (8 discriminator + stream 32 + index 8 + question_hash 32). */
export const CALL_PHASE_OFFSET = 80;
/** A settled call is looked at again only this often, and only while its pot may still need recording. */
const SETTLED_EVERY_PASSES = 15;
const POT_WINDOW_SECS = 7 * 24 * 3600;
const PHASE = { OPEN: 0, LOCKED: 1, SETTLED: 2, VOIDED: 3 };
const PANEL_REVIEW = 0;
const PANEL_DISPUTE = 1;
const GRADE_M = 3;
/** onair_calls CLOSE_GRACE_SECS: how long after settling an overturned (or verdictless) call's claims stay open. */
export const CLOSE_GRACE_SECS = 7 * 24 * 3600;
const RIDE = { ACTIVE: 0, BUSTED: 1, ENDED: 2 };
/** Byte offsets for server-side filters (8 byte discriminator first). Position.claimed, RideRound.status, RidePosition.cashed_out. */
export const POSITION_CLAIMED_OFFSET = 88;
export const RIDE_STATUS_OFFSET = 81;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CLOSE_BUDGET = 25;
const DEFAULT_CLOSE_EVERY_PASSES = 15;
const DEFAULT_WITHDRAW_BATCH = 5;
/** Poke loop: the perp list (and its pm-AMM markets) is read at most this often (ms); a failed read is tried again after PERP_LIST_RETRY_MS. */
export const PERP_LIST_MS = 30_000;
export const PERP_LIST_RETRY_MS = 10_000;
/** Poke loop: the chain clock's skew from the wall clock is read at most this often (ms). */
export const POKE_SKEW_MS = 60_000;
/** Poke loop: a recent blockhash is read at most this often (ms); a blockhash stays valid for about 150 blocks (a minute or more). */
export const POKE_BLOCKHASH_MS = 20_000;
/** Poke loop: while a newer read fails, a cached blockhash is still used up to this age (ms); past it, a poke waits for a fresh one. */
export const POKE_BLOCKHASH_MAX_MS = 50_000;
/** Poke loop: each poke is sent once more, through the main RPC, this long after the first send (ms): a dropped send costs a sample. */
export const POKE_RESEND_MS = 1_000;
/** Poke loop: a send or a background read that has not answered in this long is given up (the HTTP transport has no timeout of its own). */
export const POKE_RPC_TIMEOUT_MS = 5_000;
export const PERP_LIST_TIMEOUT_MS = 20_000;
/** Rejects once `ms` pass without an answer (the request itself is left to finish or fail on its own). */
const within = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => new Promise<T>((ok, no) => {
  const t = setTimeout(() => no(new Error(`${what}: no answer in ${ms} ms`)), ms);
  (t as { unref?: () => void }).unref?.();
  p.then((v) => { clearTimeout(t); ok(v); }, (e: unknown) => { clearTimeout(t); no(e); });
});
/** Poke loop: compute limit of a poke_mark (plus a counter under 1000, see firePoke), and how often the RPC node itself may re-send it. */
const POKE_COMPUTE_UNITS = 60_000; // per poke_mark: one uses about 14k (devnet, full ring)
/** Perps poked in one transaction at most (the house seeds four; each poke_mark adds 4 accounts and about 14k compute units). */
const POKE_BATCH = 6;
const POKE_MAX_RETRIES = 2n;
const u32le = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
/** What the poke loop needs of a perp's pm-AMM market: poke_mark refuses (MarkUnavailable) once it is resolved or at its end_ts. */
interface PmMarketState { endTs: number; resolved: boolean }
type PokeHash = { blockhash: Blockhash; lastValidBlockHeight: bigint };
/** An RPC error message with any URL cut down to its scheme and host (a private RPC URL carries its key in the path or query). */
export const redactUrls = (m: string) => m.replace(/\b(https?|wss?):\/\/([^/\s?#]+)[^\s]*/gi, "$1://$2/…");

export interface KeeperOptions {
  client: OnairClient;
  signer: TransactionSigner;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Raised (once) when something needs a human: a stuck seed claim that holds a call's sweep and close. Default: an error line in `log`. */
  alert?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Clock override for tests (unix seconds); default: the cluster's block time. */
  now?: () => Promise<number>;
  /** micro-lamports per compute unit on every keeper transaction (KEEPER_PRIORITY_MICROLAMPORTS); 0 / unset: none. */
  priorityMicroLamports?: number;
  /** Re-send the signed transaction this often until it confirms (ms; 0 = once). Default 2000. */
  rebroadcastMs?: number;
  /** Independent items of a phase processed at once. Default 4. */
  concurrency?: number;
  /** Closes (close_position / close_call / close_ride_position / close_ride) per closeouts pass. Default 25. */
  closeBudget?: number;
  /** A closeouts pass runs every this many passes (the first pass included). Default 15. */
  closeEveryPasses?: number;
  /** The proof phases (disputes, verdicts, panels: three getProgramAccounts scans, their deadlines are hours or days) run every this many passes (KEEPER_SLOW_EVERY, default 1 = every pass). On a metered RPC 6 cuts the keeper's scans by a third. */
  slowEveryPasses?: number;
  /** Calls (and rides) read in full per closeouts pass; the rest wait their turn (a rotating cursor). Default 200. */
  closeScan?: number;
  /** Withdrawal requests per process_withdrawals transaction. Default 5. */
  withdrawBatch?: number;
  /**
   * Seconds between pokes of one perp (default 2). A sample weighs at most 5 s and a trade needs the last 15 s fully covered, so any gap
   * over 5 s between landed pokes refuses trading for the next 15 s. At 3 s one dropped poke already makes a 6 s gap; at 2 s it takes two
   * in a row.
   */
  pokeEverySecs?: number;
  /**
   * More RPCs every poke is also sent through (KEEPER_POKE_RPC_URL: the box's private devnet RPC), beside the client's own. A poke counts as
   * sent when any of them takes it. Their errors are logged without the URL (a private RPC URL carries its key).
   */
  pokeRpcs?: { sendTransaction: OnairClient["rpc"]["sendTransaction"] }[];
  /** Tests only: the migration-fee-option -> DAMM v2 config table (default: the program's DAMM_V2_MIGRATION_CONFIGS, keeper/damm.ts). */
  dammConfigTable?: readonly string[];
  /** History reads for finding the migration transaction (tests; default: the client's RPC). */
  dammHistory?: DammHistory;
}

/** Only the fields the closeouts phase reads; the shared CallAccount type predates them. */
interface CloseCall {
  stream: string; phase: number; open_positions: number; exposure: bigint; settled_at: bigint; rent_payer: string; outcome: number; ride: string;
  // appended by P1 (ride_claims_open, void_penalty*, remainder_swept, seed_dispute_claimed, void_reason)
  ride_claims_open?: number; remainder_swept?: boolean; void_reason?: number; void_penalty?: bigint; void_penalty_paid?: bigint; void_penalty_set?: boolean;
  seed_each?: bigint; seed_dispute_claimed?: boolean;
}
/** onair_calls RIDE_CLAIM_ESCAPE_SECS / SWEEP_WINDOW_SECS; onair_proof CLAIM_GRACE_SECS / DISPUTE_CLOSE_GRACE_SECS. */
export const RIDE_CLAIM_ESCAPE_SECS = 90 * 24 * 3600;
export const SWEEP_WINDOW_SECS = 100 * 24 * 3600;
export const PROOF_CLAIM_GRACE_SECS = 30 * 24 * 3600;
export const DISPUTE_CLOSE_GRACE_SECS = 120 * 24 * 3600;
/** A SETTLED / VOIDED call that needed no close this pass is read again after this long (its grace periods are days). */
export const CLOSE_RECHECK_SECS = 3600;
/** A claim_seed_dispute that failed for a transient reason is tried again after this many seconds; the sweep waits for it. */
export const SEED_RETRY_SECS = 30;
/** ... doubling with every failure, never longer than this (a non-final answer is retried for as long as the claim may still be possible, but not every 30 s forever). */
export const SEED_RETRY_MAX_SECS = 3600;
/** After this many failed tries in a row the keeper raises an alert (once per call) that a seed claim is stuck and the call's sweep and close are held. */
export const SEED_ALERT_AFTER = 6;
/** Byte offset of Dispute.status (8 byte discriminator, verdict 32, disputer 32, claimed_outcome 1, bond 8, mode 1, opened_at 8): lets disputePanels ask the RPC for OPEN disputes only. */
export const DISPUTE_STATUS_OFFSET = 90;
/** Program answers that mean the seed claim is provably not (or no longer) possible: only then may the remainder be swept without it. */
export const SEED_FINAL_ERRORS: ReadonlySet<string> = new Set(["NothingOwed", "AlreadyClaimed", "NotOverturned", "PoolExceeded", "BadVerdict", "RemainderSwept"]);
const VOID_NO_REVEAL = 1, VOID_STALE = 5;

/** The verdict overturned a call's own (original) outcome: its dispute budget, seed share and riders' claims exist. */
export function overturnedAgainst(verdict: VerdictAccount | null, outcome: number): boolean {
  return !!verdict && verdict.status === VERDICT_STATUS.OVERTURNED && Number(outcome) === Number(verdict.original_outcome) && Number(verdict.outcome) !== Number(verdict.original_outcome);
}
/** P1-05 ride_claims_done: no rider still holds an overturn claim (or the 90 day escape passed). close_call waits for it. */
export function rideClaimsDone(verdict: VerdictAccount | null, c: Pick<CloseCall, "outcome" | "ride_claims_open" | "settled_at">, now: number): boolean {
  return !overturnedAgainst(verdict, c.outcome) || Number(c.ride_claims_open ?? 0) === 0 || now > Number(c.settled_at) + RIDE_CLAIM_ESCAPE_SECS;
}
/** P1-11 remainder_pending: a dispute budget or house void penalty is still owed, so sweep_dispute_remainder must run before close_call. */
export function remainderPending(verdict: VerdictAccount | null, c: CloseCall, isHouse: boolean, now: number): boolean {
  if (now > Number(c.settled_at) + SWEEP_WINDOW_SECS) return false;
  const withhold = c.phase === PHASE.VOIDED && (c.void_reason === VOID_NO_REVEAL || c.void_reason === VOID_STALE);
  const penalty = isHouse && withhold && (!c.void_penalty_set || BigInt(c.void_penalty ?? 0n) > BigInt(c.void_penalty_paid ?? 0n));
  return overturnedAgainst(verdict, c.outcome) || penalty;
}
interface ClosePositionAcc { call: string; claimed: boolean; dispute_claimed: boolean; rent_payer: string }
interface RideAcc { stream: string; status: number; riders: number; total_shares: bigint; rung_call: string; rent_payer: string; bust_call: string }
interface RidePositionAcc { ride: string; shares: bigint; bust_shares: bigint; cashed_out: boolean; dispute_claimed: boolean; rent_payer: string }
interface VaultAcc { mint: string; treasury: string; share_mint: string; paused: boolean; nav_marked_at: bigint; queue_head: bigint; queue_tail: bigint }
interface WithdrawRequestAcc { vault: string; owner: string; seq: bigint; shares: bigint; ready_at: bigint }

/** The program's claims_over (onair_calls logic.rs): nothing more can be claimed on a settled call. */
export function claimsOver(verdict: VerdictAccount | null, settledAt: bigint | number, now: number): boolean {
  const grace = now > Number(settledAt) + CLOSE_GRACE_SECS;
  if (!verdict) return grace;
  if (verdict.status === VERDICT_STATUS.FINAL) return true;
  if (verdict.status === VERDICT_STATUS.OVERTURNED) return grace;
  return false;
}

/** Runs `fn` over `items`, at most `n` at once; results keep the order of `items`. fn must not throw. */
export async function pooled<T, R>(items: readonly T[], n: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export interface KeeperAction {
  action: string;
  target: string;
  ok: boolean;
  signature?: string;
  error?: string;
  /** Not sent: the same action on the same target was refused for good a moment ago and is backing off (error repeats that refusal). */
  backedOff?: boolean;
}

/**
 * Program answers that mean "not yet" (a deadline, a slot, a grace period or another account's turn): the keeper keeps trying these every
 * pass, as it always did. Every other program refusal backs that action on that target off: REFUSED_BACKOFF_MS, doubling with each
 * refusal, at most REFUSED_BACKOFF_MAX_MS. Transport errors (no program answer) are never backed off.
 */
export const TIMING_ERRORS: ReadonlySet<string> = new Set([
  // onair_calls
  "TooEarly", "VerdictNotReady", "CloseNotReady", "RideClaimsOpen", "RemainderPending", "NotStale",
  // onair_coins
  "VoteOpen", "StillLocked", "VoteTooEarly", "PayeeTimelock", "VetoLocked",
  // onair_markets
  "VoidBeforeEnd", "RefundNotReady", "RefundWindowOpen",
  // onair_perps
  "BeforeCut", "StaleMark", "MarkWarmingUp", "MarkLagging",
  // a knockout decided from a mark that moved back: the next pass decides again from the fresh mark
  "NotKnocked",
  // onair_proof (SlotHashUnavailable / SlotHashAvailable drive recommit_panel_slot, and NotEnoughResolvers lets a dispute lapse: each must be
  // a fresh answer from the chain, never one remembered from an earlier pass)
  "NotEnoughResolvers", "PanelStillOpen", "DisputeWindowOpen", "DrawTooEarly", "SlotHashUnavailable", "SlotHashAvailable", "LapseTooEarly", "SubjectNotReady",
  "ExitTooEarly", "NotClosable", "SubjectStillLive",
  // quorum_vaults
  "NavJustMarked", "MarkTooSoon",
]);
export const REFUSED_BACKOFF_MS = 10 * 60_000;
export const REFUSED_BACKOFF_MAX_MS = 3600_000;
/** Actions with their own retry schedule (claim_seed_dispute: SEED_RETRY_SECS and its alert): act() does not back them off as well. */
const OWN_RETRY: ReadonlySet<string> = new Set(["claim_seed_dispute"]);

/** A program refused (a named or numbered program error) and the refusal is not about time. */
export function refusedForGood(e: unknown): boolean {
  if (!(e instanceof ChainError) || !e.permanent) return false;
  if (!e.errorName && e.code === undefined) return false;
  return !e.errorName || !TIMING_ERRORS.has(e.errorName);
}
/** A send refused for its blockhash (BlockhashNotFound, expired): the message or any cause in its chain says so. */
export function blockhashError(e: unknown): boolean {
  for (let x: unknown = e, d = 0; x && d < 6; x = (x as { cause?: unknown }).cause, d++) {
    if (/blockhash ?not ?found|blockhash.*expired|expired.*blockhash/i.test(String((x as Error).message ?? x))) return true;
  }
  return false;
}
/** Something in these actions was sent (not merely a backed-off refusal repeated from memory). */
const sentAny = (acts: readonly KeeperAction[]) => acts.some((a) => !a.backedOff);

interface PanelAccount { verdict: string; kind: number; members: string[]; votes: Uint8Array; closes_at: bigint; tallied: boolean; settled_mask: number }
interface PerpMarketAccount { subject: string; market_link: string; pm_market: string; cut_ts: bigint; settle_kind: number; last_mark: bigint; last_mark_ts: bigint; frozen_until: bigint }
interface PerpPositionAccount { market: string; owner: string; side: number; ko_yes: bigint }

export class Keeper {
  readonly client: OnairClient;
  readonly ixs: OnairIx;
  private readonly signer: TransactionSigner;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly raise: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly clock: () => Promise<number>;
  private readonly closeIx: CloseIx;
  private readonly opt: Required<Pick<KeeperOptions, "priorityMicroLamports" | "rebroadcastMs" | "concurrency" | "closeBudget" | "closeEveryPasses" | "slowEveryPasses" | "closeScan" | "withdrawBatch" | "pokeEverySecs">>;
  private readonly dammConfigTable?: readonly string[];
  private readonly dammHistory?: DammHistory;
  private readonly pokeRpcs: NonNullable<KeeperOptions["pokeRpcs"]>;
  private closePasses = 0;
  private slowPasses = 0;
  private passes = 0;
  private lastGood: { chain: number; wall: number } | null = null;
  /** Settled calls whose verdict already carries a pot: never read again in this process. */
  private readonly potDone = new Set<string>();

  constructor(o: KeeperOptions) {
    this.client = o.client;
    this.ixs = new OnairIx(o.client);
    this.signer = o.signer;
    this.log = o.log ?? (() => undefined);
    this.raise = o.alert ?? ((m, x) => this.log(`keeper ALERT: ${m}`, x));
    this.clock = o.now ?? (() => o.client.now());
    this.closeIx = new CloseIx(o.client);
    this.dammConfigTable = o.dammConfigTable;
    this.dammHistory = o.dammHistory;
    this.opt = {
      priorityMicroLamports: o.priorityMicroLamports ?? 0,
      rebroadcastMs: o.rebroadcastMs ?? 2000,
      concurrency: Math.max(1, o.concurrency ?? DEFAULT_CONCURRENCY),
      closeBudget: o.closeBudget ?? DEFAULT_CLOSE_BUDGET,
      closeEveryPasses: Math.max(1, o.closeEveryPasses ?? DEFAULT_CLOSE_EVERY_PASSES),
      slowEveryPasses: Math.max(1, o.slowEveryPasses ?? 1),
      closeScan: Math.max(1, o.closeScan ?? 200),
      withdrawBatch: Math.max(1, o.withdrawBatch ?? DEFAULT_WITHDRAW_BATCH),
      pokeEverySecs: Math.max(1, o.pokeEverySecs ?? 2),
    };
    this.pokeRpcs = o.pokeRpcs ?? [];
  }

  private async act(action: string, target: string, build: () => Promise<Parameters<OnairClient["send"]>[0]>, computeUnits = 400_000, priority = true): Promise<KeeperAction> {
    // A program refusal that is not about time (see TIMING_ERRORS) is not sent again for the same action and target until its
    // backoff passes: the refusal is answered from memory, so the phase logic sees the same error name and nothing goes out.
    const key = `${action}:${target}`;
    const held = this.refused.get(key);
    if (held && Date.now() < held.until) return { action, target, ok: false, error: held.error, backedOff: true };
    try {
      const r = await this.client.send(await build(), {
        payer: this.signer,
        computeUnits,
        priorityFee: (priority && this.opt.priorityMicroLamports) || undefined,
        rebroadcastMs: this.opt.rebroadcastMs || undefined,
        freshRetry: this.opt.rebroadcastMs > 0,
      });
      this.refused.delete(key);
      this.log("keeper action", { action, target, signature: r.signature });
      return { action, target, ok: true, signature: r.signature };
    } catch (e) {
      const msg = e instanceof ChainError && e.errorName ? e.errorName : (e as Error).message;
      if (refusedForGood(e) && !OWN_RETRY.has(action)) {
        const fails = (held?.fails ?? 0) + 1;
        const waitMs = Math.min(REFUSED_BACKOFF_MAX_MS, REFUSED_BACKOFF_MS * 2 ** (fails - 1));
        this.refused.set(key, { fails, until: Date.now() + waitMs, error: msg });
        this.log("keeper action refused", { action, target, error: msg, retryInS: waitMs / 1000 });
      } else {
        this.refused.delete(key); // a timing answer or a transport error: tried again next pass, as before
        this.log("keeper action refused", { action, target, error: msg });
      }
      return { action, target, ok: false, error: msg };
    }
  }
  /** action:target -> its refusal backoff (wall-clock ms), for program refusals that waiting cannot fix soon. */
  private readonly refused = new Map<string, { fails: number; until: number; error: string }>();

  /**
   * The chain clock. A failed read (getBlockTime throws for a skipped slot) is retried; after that the last good
   * reading plus the wall time since is used, and with no reading at all the pass is abandoned (never a guess).
   */
  private async chainNow(): Promise<number> {
    let err: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const t = await this.clock();
        this.lastGood = { chain: t, wall: Date.now() };
        return t;
      } catch (e) {
        err = e;
        await new Promise((r) => setTimeout(r, 200 * (i + 1)));
      }
    }
    if (this.lastGood) {
      this.log("keeper clock read failed; extrapolating from the last good reading", { error: String(err) });
      return this.lastGood.chain + Math.floor((Date.now() - this.lastGood.wall) / 1000);
    }
    throw err;
  }

  /** One phase of a pass; a failure is logged and recorded, and the next phase still runs. */
  private async phase(name: string, f: () => Promise<KeeperAction[]>): Promise<KeeperAction[]> {
    try {
      return await f();
    } catch (e) {
      this.log("keeper phase failed", { phase: name, error: (e as Error).message });
      return [{ action: `phase:${name}`, target: name, ok: false, error: (e as Error).message }];
    }
  }

  /** One full pass. Returns what it attempted. */
  async runOnce(): Promise<KeeperAction[]> {
    const now = await this.chainNow();
    // backoffs that ran out long ago start again from REFUSED_BACKOFF_MS (and the map does not grow with every target ever refused)
    for (const [k, b] of this.refused) if (Date.now() > b.until + REFUSED_BACKOFF_MAX_MS) this.refused.delete(k);
    const out: KeeperAction[] = [];
    // R3-1 residual: an OPEN dispute is heard only if its panel is drawn before LAPSE_SECS; the draw is permissionless, so it comes first in every pass.
    const slow = this.slowPasses++ % this.opt.slowEveryPasses === 0;
    if (slow) out.push(...(await this.phase("disputes", () => this.disputePanels(now))));
    out.push(...(await this.phase("calls", () => this.calls(now))));
    if (slow) out.push(...(await this.phase("verdicts", () => this.verdicts(now))));
    if (slow) out.push(...(await this.phase("panels", () => this.panels(now))));
    out.push(...(await this.phase("perps", () => this.perps(now))));
    out.push(...(await this.phase("markets", () => this.markets(now))));
    if (this.closePasses++ % this.opt.closeEveryPasses === 0) {
      out.push(...(await this.phase("closeouts", () => this.closeouts(now))));
      out.push(...(await this.phase("vaults", () => this.withdrawals(now))));
    }
    return out;
  }

  /**
   * A subject's verdict, read once from the raw account. An address that holds anything but an onair_proof account
   * (someone pre-funded the PDA from the System program) is "no verdict": it cannot be one, and the program
   * converts such an address when it creates the real verdict. RPC failures still throw: they are not "no verdict".
   */
  private async verdictOf(subject: string, creator: string): Promise<VerdictAccount | null> {
    const addr = await this.client.verdictAddress(subject, creator);
    const raw = await this.client.fetchRaw(addr);
    if (!raw) return null;
    if (raw.owner !== this.client.ids.onair_proof) {
      this.log("verdict address holds a foreign account; treated as no verdict", { subject, address: addr, owner: raw.owner });
      return null;
    }
    return (this.client.codec("onair_proof").decodeAccount(raw.data, "Verdict")?.data as VerdictAccount | undefined) ?? null;
  }

  /* ---------------- calls ---------------- */

  /** OPEN and LOCKED calls every pass (server-side phase filter); SETTLED ones only every few passes. */
  private async listCalls(): Promise<{ address: string; data: CallAccount }[]> {
    const byPhase = (phase: number) => this.client.accounts<CallAccount>("onair_calls", "Call", [{ offset: CALL_PHASE_OFFSET, bytes: base58Encode(Uint8Array.of(phase)) }]);
    const out: { address: string; data: CallAccount }[] = [];
    for (const phase of [PHASE.OPEN, PHASE.LOCKED]) out.push(...(await byPhase(phase)).filter((c) => c.data.phase === phase));
    if (this.passes++ % SETTLED_EVERY_PASSES === 0) out.push(...(await byPhase(PHASE.SETTLED)).filter((c) => c.data.phase === PHASE.SETTLED));
    return out;
  }

  async calls(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const streams = new Map<string, Promise<StreamAccount | null>>();
    const stream = (s: string) => {
      if (!streams.has(s)) streams.set(s, this.client.account<StreamAccount>("onair_calls", s, "Stream"));
      return streams.get(s)!;
    };
    const listed = await this.listCalls();
    const results = await pooled(listed, this.opt.concurrency, async (l) => {
      const call = l.address;
      try {
        return await this.crankCall(call, l.data, now, stream);
      } catch (e) {
        // One bad call (an RPC hiccup, an odd account) must not stop the rest of the pass.
        this.log("keeper call skipped", { call, error: (e as Error).message });
        return [{ action: "call", target: call, ok: false, error: (e as Error).message }] as KeeperAction[];
      }
    });
    for (const r of results) out.push(...r);
    return out;
  }

  private async crankCall(call: string, listed: CallAccount, now: number, stream: (s: string) => Promise<StreamAccount | null>): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    let c = listed;
    let phase = c.phase;
    if (phase === PHASE.VOIDED) return out;
    if (phase === PHASE.SETTLED) {
      // RT-A-2: a creator call's exposure stays on the creator's bond until its verdict can no longer be overturned.
      if (BigInt(c.exposure ?? 0n) > 0n) {
        const sx = await stream(c.stream);
        const vx = sx && !sx.is_house ? await this.verdictOf(call, sx.creator) : null;
        const final = vx && (vx.status === VERDICT_STATUS.FINAL || vx.status === VERDICT_STATUS.OVERTURNED || (vx.status === VERDICT_STATUS.PROVISIONAL && now >= Number(vx.dispute_ends_at)));
        if (final) out.push(await this.act("release_call_exposure", call, async () => [await this.ixs.releaseCallExposure(call)]));
      }
      // Only a settled call that holds money, settled recently, and not yet recorded in this process needs a look.
      const pot = c.yes_pool + c.no_pool + c.rider_pool;
      if (pot === 0n || this.potDone.has(call) || (c.settled_at !== undefined && now - Number(c.settled_at) > POT_WINDOW_SECS)) return out;
      const s = await stream(c.stream);
      if (!s) return out;
      const v = await this.verdictOf(call, s.creator);
      if (v && v.pot > 0n) this.potDone.add(call);
      else if (v && v.status === VERDICT_STATUS.PROVISIONAL) out.push(await this.act("record_call_pot", call, async () => [await this.ixs.recordCallPot(call, c.stream)]));
      return out;
    }
    if (phase === PHASE.OPEN && now < Number(c.lock_at)) return out;
    const s = await stream(c.stream);
    if (!s) return out;
    if (phase === PHASE.OPEN) {
      const locked = await this.act("lock_call", call, async () => [await this.ixs.lockCall(call, c.stream)]);
      out.push(locked);
      if (!locked.ok) return out;
      // Locked in this pass: carry on to settlement with the fresh state.
      c = await this.ixs.call(call);
      phase = c.phase;
    }
    // LOCKED
    const v = await this.verdictOf(call, s.creator);
    const usable = v && (v.status === VERDICT_STATUS.PROVISIONAL || v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED) && v.outcome !== 0;
    if (usable && (v.outcome === 3 || now >= Number(c.watch_ends_at))) {
      out.push(await this.act("settle_call", call, async () => [await this.ixs.settleCall(call)]));
    } else if (!v && s.is_house && now > Number(c.reveal_deadline)) {
      out.push(await this.act("settle_call(no_reveal)", call, async () => [await this.ixs.settleCall(call)]));
    } else if (!v && !s.is_house && now > Math.max(Number(c.watch_ends_at), Number(c.reveal_deadline)) + STALE_VOID_SECS) {
      out.push(await this.act("void_forward(stale)", call, async () => [await this.ixs.voidForward(call, this.signer)]));
    }
    return out;
  }

  /* ---------------- disputes ---------------- */

  /**
   * R3-1 residual: an operator colluding with a disputer could otherwise turn a valid losing verdict into a no-slash VOID: lapse_dispute is
   * open to anyone once a dispute is LAPSE_SECS old with no panel drawn. A draw is permissionless and needs only MIN_PANEL drawable resolvers,
   * so every OPEN dispute gets its panel drawn the first pass after its committed slot passed (the draw is its own first phase, ahead of
   * every other crank), and a slot hash that aged out is recommitted at once whether or not the lapse is due (a keeper that was down must
   * never be the reason a dispute lapses). verdicts() lapses a dispute only on the program's own NotEnoughResolvers, never on a transport
   * error or a missing slot hash.
   */
  async disputePanels(now: number): Promise<KeeperAction[]> {
    void now;
    const out: KeeperAction[] = [];
    let slot: bigint | null = null;
    // Only OPEN disputes are read (memcmp on Dispute.status): the ruled ones are kept 120 days and must not be fetched, decoded and walked every pass.
    for (const { address: dispute, data: d } of await this.client.accounts<DisputeAccount>("onair_proof", "Dispute", [{ offset: DISPUTE_STATUS_OFFSET, bytes: base58Encode(Uint8Array.of(DISPUTE_STATUS.OPEN)) }])) {
      try {
        if (d.status !== DISPUTE_STATUS.OPEN) continue;
        const v = await this.client.account<VerdictAccount>("onair_proof", d.verdict, "Verdict");
        if (!v || v.status !== VERDICT_STATUS.DISPUTED || BigInt(v.panel_slot) === 0n) continue;
        if (await this.client.fetchRaw(await this.client.pdas.proof.panel(d.verdict, PANEL_DISPUTE))) continue;
        slot ??= BigInt(await this.client.rpc.getSlot({ commitment: "confirmed" }).send());
        if (slot <= BigInt(v.panel_slot)) continue;
        const drawn = await this.act("draw_panel(dispute)", d.verdict, async () => [
          await this.ixs.drawPanel({ payer: this.signer, subject: v.subject, kind: PANEL_DISPUTE, verdictCreator: v.creator }),
        ]);
        out.push(drawn);
        if (!drawn.ok && drawn.error === "SlotHashUnavailable") {
          out.push(await this.act("recommit_panel_slot", d.verdict, async () => [await this.ixs.recommitPanelSlot(d.verdict)], 100_000));
        } else if (!drawn.ok) {
          this.log("keeper: dispute panel not drawn (retried every pass)", { dispute, verdict: d.verdict, error: drawn.error });
        }
      } catch (e) {
        this.log("keeper item skipped", { item: dispute, error: (e as Error).message });
      }
    }
    return out;
  }

  /* ---------------- verdicts ---------------- */

  async verdicts(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    let slot: bigint | null = null;
    for (const { address: verdict, data: v } of await this.client.accounts<VerdictAccount>("onair_proof", "Verdict")) {
      try {
        if (v.status === VERDICT_STATUS.PROVISIONAL && now >= Number(v.dispute_ends_at)) {
          out.push(await this.act("finalize", verdict, async () => [await this.ixs.finalize(verdict)], 100_000));
          continue;
        }
        const kind = v.status === VERDICT_STATUS.PENDING && v.grade === GRADE_M ? PANEL_REVIEW : v.status === VERDICT_STATUS.DISPUTED ? PANEL_DISPUTE : null;
        if (kind === null || BigInt(v.panel_slot) === 0n) continue;
        if (await this.client.fetchRaw(await this.client.pdas.proof.panel(verdict, kind))) continue;
        // When the panel became necessary: the Grade M post (review) or the dispute's opening.
        let since = Number(v.settled_at);
        if (kind === PANEL_DISPUTE) {
          const d = await this.client.account<DisputeAccount>("onair_proof", await this.client.pdas.proof.dispute(verdict), "Dispute");
          if (!d || d.status !== DISPUTE_STATUS.OPEN) continue;
          since = Number(d.opened_at);
        }
        const lapseDue = now >= since + LAPSE_SECS;
        slot ??= BigInt(await this.client.rpc.getSlot({ commitment: "confirmed" }).send());
        if (slot > BigInt(v.panel_slot)) {
          const drawn = await this.act(kind === PANEL_REVIEW ? "draw_panel(review)" : "draw_panel(dispute)", verdict, async () => [
            await this.ixs.drawPanel({ payer: this.signer, subject: v.subject, kind, verdictCreator: v.creator }),
          ]);
          out.push(drawn);
          if (drawn.ok) continue;
          // A hash that aged out is recommitted while the lapse is not due; after that the panel lapses. A dispute is recommitted even when the
          // lapse is due: a missing slot hash is no evidence that nobody could be drawn.
          if (drawn.error === "SlotHashUnavailable" && (!lapseDue || kind === PANEL_DISPUTE)) {
            out.push(await this.act("recommit_panel_slot", verdict, async () => [await this.ixs.recommitPanelSlot(verdict)], 100_000));
            continue;
          }
          // A dispute lapses (VOID, no slash) only when the program itself says too few resolvers could be drawn; a transport error or any other
          // refusal is retried next pass.
          if (kind === PANEL_DISPUTE && drawn.error !== "NotEnoughResolvers") continue;
        } else if (kind === PANEL_DISPUTE) {
          continue; // the committed slot has not passed yet: nothing was tried, so nothing may lapse
        }
        if (lapseDue) {
          out.push(
            kind === PANEL_REVIEW
              ? await this.act("lapse_review", verdict, async () => [await this.ixs.lapseReview(verdict)], 100_000)
              : await this.act("lapse_dispute", verdict, async () => [await this.ixs.lapseDispute(verdict, this.signer)], 200_000),
          );
        }
      } catch (e) {
        // one item that keeps throwing must not stop the rest of the phase
        this.log("keeper item skipped", { item: verdict, error: (e as Error).message });
      }
    }
    return out;
  }

  /* ---------------- panels ---------------- */

  async panels(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    for (const { address: panel, data: p } of await this.client.accounts<PanelAccount>("onair_proof", "Panel")) {
      try {
        if (!p.tallied) {
          const allVoted = [...p.votes].every((x) => x !== 0);
          if (!allVoted && now < Number(p.closes_at)) continue;
          const v = await this.client.account<VerdictAccount>("onair_proof", p.verdict, "Verdict");
          if (!v) continue;
          if (p.kind === PANEL_REVIEW) out.push(await this.act("tally_panel", panel, async () => [await this.ixs.tallyPanel(panel, p.verdict)]));
          else if (p.kind === PANEL_DISPUTE) out.push(await this.act("rule_dispute", panel, async () => [await this.ixs.ruleDispute({ subject: v.subject, panel, payer: this.signer })]));
          continue;
        }
        for (const [i, wallet] of p.members.entries()) {
          if (p.settled_mask & (1 << i)) continue;
          out.push(await this.act("settle_seat", `${panel}:${i}`, async () => [await this.ixs.settleSeat(panel, wallet)], 200_000));
        }
      } catch (e) {
        // one item that keeps throwing must not stop the rest of the phase
        this.log("keeper item skipped", { item: panel, error: (e as Error).message });
      }
    }
    return out;
  }

  /* ---------------- perps ---------------- */

  async perps(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const positions = await this.client.accounts<PerpPositionAccount>("onair_perps", "PerpPosition");
    if (!positions.length) return out;
    const markets = new Map<string, Promise<PerpMarketAccount | null>>();
    const verdicts = new Map<string, Promise<VerdictAccount | null>>();
    const voidLinks = new Map<string, boolean>();
    const results = await pooled(positions, this.opt.concurrency, async ({ address: position, data: p }) => {
      try {
        if (!markets.has(p.market)) markets.set(p.market, this.client.account<PerpMarketAccount>("onair_perps", p.market, "PerpMarket"));
        const m = await markets.get(p.market)!;
        if (!m) return [] as KeeperAction[];
        const exit = { signer: this.signer, market: p.market, position, owner: p.owner };
        let kind: "knockout" | "settle_cut" | "settle_outcome" | null = null;
        if (m.settle_kind === 1) kind = "settle_cut";
        else if (m.settle_kind === 2 || m.settle_kind === 3) kind = "settle_outcome";
        else {
          if (!verdicts.has(p.market)) verdicts.set(p.market, this.client.subjectCreator(p.market).then((c) => this.verdictOf(m.subject, c)).catch(() => null));
          const v = await verdicts.get(p.market)!;
          // Perps latch only on a FINAL verdict (a provisional one can still be disputed). Wave 1h: a market voided
          // with no verdict account (void_stale) settles VOID with no verdict.
          if (v && v.status === VERDICT_STATUS.FINAL && v.outcome !== 0) kind = "settle_outcome";
          else if (!v && (await this.voidedLink(m.market_link, voidLinks))) kind = "settle_outcome";
          else if (now >= Number(m.cut_ts) && m.cut_ts > 0n) kind = "settle_cut";
          // Long (side 0) knocks out when the YES mark falls to its trigger, short when it rises to it.
          else if (p.side === 0 ? m.last_mark <= p.ko_yes : m.last_mark >= p.ko_yes) kind = "knockout";
        }
        if (kind) return [await this.act(kind, position, async () => [await this.ixs.perpExit(kind!, exit)])];
      } catch (e) {
        // one item that keeps throwing must not stop the rest of the phase
        this.log("keeper item skipped", { item: position, error: (e as Error).message });
      }
      return [] as KeeperAction[];
    });
    for (const r of results) out.push(...r);
    return out;
  }

  /** A MarketLink that is VOID, or COLLECTED after a void (wave 1h settle_outcome with no verdict). */
  private async voidedLink(link: string, cache: Map<string, boolean>): Promise<boolean> {
    if (!link || link === DEFAULT_PUBKEY) return false;
    if (!cache.has(link)) {
      const l = await this.client.account<MarketLinkAccount>("onair_markets", link, "MarketLink").catch(() => null);
      cache.set(link, !!l && (l.status === MARKET_STATUS.VOID || (l.status === MARKET_STATUS.COLLECTED && l.outcome === 3)));
    }
    return cache.get(link)!;
  }

  /* ---------------- markets (wave 1g) ---------------- */

  async markets(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const links = (await this.client.accounts<MarketLinkAccount>("onair_markets", "MarketLink")).filter((x) => x.data.status === MARKET_STATUS.OPEN);
    const results = await pooled(links, this.opt.concurrency, async ({ address: link, data: l }) => {
      try {
        const v = await this.verdictOf(link, await this.client.pdas.core.creator(l.creator));
        if (v && (v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED)) {
          return [await this.act("resolve_market", link, async () => [await this.ixs.resolveMarket({ cranker: this.signer, link, market: l })])];
        } else if (!v && now >= Number(l.end_ts) + MARKET_STALE_SECS) {
          return [await this.act("void_stale", link, async () => [await this.ixs.voidStale({ cranker: this.signer, link, market: l })], 100_000)];
        }
      } catch (e) {
        this.log("keeper market skipped", { link, error: (e as Error).message });
      }
      return [] as KeeperAction[];
    });
    for (const r of results) out.push(...r);
    return out;
  }

  /* ---------------- closeouts (P5-01) ---------------- */

  /**
   * Rent and dust cranks. Everything is decided from the same facts the programs check (claimed, claims_over,
   * open_positions == 0, exposure == 0, riders == 0 ...), so a refused close is the exception. `closeBudget` bounds the
   * closes sent per pass; an item that throws is logged and skipped.
   */
  async closeouts(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const budget = { left: this.opt.closeBudget };
    out.push(...(await this.closeCalls(now, budget)));
    out.push(...(await this.closeRides(now, budget)));
    out.push(...(await this.closeProof(now, budget)));
    out.push(...(await this.syncHolderBases(now, budget)));
    out.push(...(await this.bindDammVaults(now, budget)));
    return out;
  }

  private coinCursor = "";

  /**
   * NF-8: base tokens that reach a coin's holder_base outside the claim paths (a direct transfer, DBC leftovers) are not counted in
   * holder_base_in, so the 25% spend cap would not see them. sync_holder_base is permissionless: a few coins per pass, round robin, and a
   * coin examined with nothing to book is not read again for CLOSE_RECHECK_SECS.
   */
  private async syncHolderBases(now: number, budget: { left: number }): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    let addrs: string[];
    try { addrs = [...new Set(await this.client.addresses("onair_coins", "Coin"))].sort(); } catch { return out; }
    const due = addrs.filter((a) => (this.closeDue.get(`coin:${a}`) ?? 0) <= now);
    const start = due.findIndex((a) => a > this.coinCursor);
    const pick = (start < 0 ? due : [...due.slice(start), ...due.slice(0, start)]).slice(0, this.opt.closeScan);
    if (pick.length) this.coinCursor = pick[pick.length - 1]!;
    for (const coin of pick) {
      if (budget.left <= 0) break;
      try {
        const c = await this.client.account<{ holder_base_in: bigint; holder_base_out: bigint }>("onair_coins", coin, "Coin");
        const held = await this.client.tokenBalance(await this.client.pda("onair_coins", ["holder_base", pubkeyBytes(coin)]));
        const accounted = BigInt(c?.holder_base_in ?? 0) > BigInt(c?.holder_base_out ?? 0) ? BigInt(c!.holder_base_in) - BigInt(c!.holder_base_out) : 0n;
        if (!c || held <= accounted) { this.closeDue.set(`coin:${coin}`, now + CLOSE_RECHECK_SECS); continue; }
        budget.left--;
        out.push(await this.act("sync_holder_base", coin, async () => [await this.closeIx.syncHolderBase(coin)], 100_000));
      } catch (e) {
        this.closeDue.set(`coin:${coin}`, now + CLOSE_RECHECK_SECS);
        this.log("keeper close skipped", { coin, error: (e as Error).message });
      }
    }
    return out;
  }

  private dammCursor = "";
  /** Coins whose DAMM vault is bound (or never will be: not DAMM v2): not read again in this process. */
  private readonly dammDone = new Set<string>();

  /** How often a coin that has not graduated (or whose pool is not readable yet) is looked at again. */
  static readonly DAMM_RECHECK_SECS = 600;

  /**
   * NF-7: a graduated coin's migrated DAMM v2 pool holds liquidity, not circulating supply; bind_damm_vault tells the Coin which vault, so
   * vote floors stop counting it. Round robin over the coins; a coin whose DBC pool has not migrated is looked at again in DAMM_RECHECK_SECS.
   * The vault is derived and read from chain first (keeper/damm.ts); if it cannot be verified nothing is bound. Binding is for the admin or
   * the keeper key: any other signer is refused by the program and logged.
   */
  private async bindDammVaults(now: number, budget: { left: number }): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    let addrs: string[];
    try { addrs = [...new Set(await this.client.addresses("onair_coins", "Coin"))].sort(); } catch { return out; }
    const due = addrs.filter((a) => !this.dammDone.has(a) && (this.closeDue.get(`damm:${a}`) ?? 0) <= now);
    const start = due.findIndex((a) => a > this.dammCursor);
    const pick = (start < 0 ? due : [...due.slice(start), ...due.slice(0, start)]).slice(0, this.opt.closeScan);
    if (pick.length) this.dammCursor = pick[pick.length - 1]!;
    for (const coin of pick) {
      if (budget.left <= 0) break;
      try {
        const c = await this.client.account<{ base_mint: string; quote_mint: string; dbc_config: string; pool: string; damm_base_vault: string }>("onair_coins", coin, "Coin");
        if (!c) { this.closeDue.set(`damm:${coin}`, now + Keeper.DAMM_RECHECK_SECS); continue; }
        if (c.damm_base_vault && c.damm_base_vault !== DEFAULT_PUBKEY) { this.dammDone.add(coin); continue; }
        const r = await resolveDammVault(this.client, c, { history: this.dammHistory, configTable: this.dammConfigTable });
        if (!r.ok) {
          if (r.final) this.dammDone.add(coin);
          else this.closeDue.set(`damm:${coin}`, now + Keeper.DAMM_RECHECK_SECS);
          if (!/not migrated yet|no DBC pool/.test(r.reason)) this.log("keeper: DAMM vault not bound", { coin, reason: r.reason });
          continue;
        }
        budget.left--;
        // R4 (NF-C): the table path when the pool sits under the program's config table, the verified pool path otherwise (same split as the SDK's bindMigratedDammVaultIx)
        const name = r.fromPoolConfig ? "bind_damm_vault_from_pool" : "bind_damm_vault";
        const a = await this.act("bind_damm_vault", coin, async () => [r.fromPoolConfig
          ? await this.client.ix("onair_coins", "bind_damm_vault_from_pool", {}, { coin, damm_config: r.fromPoolConfig, damm_pool: r.pool, damm_vault: r.vault, signer: this.signer })
          : await this.client.ix("onair_coins", "bind_damm_vault", {}, { coin, dbc_config: c.dbc_config, damm_vault: r.vault, signer: this.signer })], 100_000);
        this.log("keeper: DAMM vault found", { coin, vault: r.vault, pool: r.pool, via: r.via, ix: name, bound: a.ok });
        if (a.ok) this.dammDone.add(coin);
        else this.closeDue.set(`damm:${coin}`, now + Keeper.DAMM_RECHECK_SECS);
        out.push(a);
      } catch (e) {
        this.closeDue.set(`damm:${coin}`, now + Keeper.DAMM_RECHECK_SECS);
        this.log("keeper close skipped", { coin, error: (e as Error).message });
      }
    }
    return out;
  }

  /** Calls whose Sentinel seed claim was already tried (it can legitimately owe nothing; do not retry every pass). */
  private readonly seedDone = new Set<string>();
  private readonly seedRetryAt = new Map<string, number>();
  /** Failed (non-final) claim_seed_dispute tries in a row, per call: the backoff exponent and the alert threshold. */
  private readonly seedFails = new Map<string, number>();

  /**
   * P1-11: onair_proof rent. close_panel (tallied, every seat settled, 30 d after it closed, verdict FINAL / OVERTURNED),
   * close_dispute (ruled, no refund owed, 120 d after the ruling) and close_verdict (FINAL / OVERTURNED 30 d ago, no dispute
   * account left, subject gone or finished). The programs re-check everything; these mirrors only spare refused sends.
   */
  private readonly proofCursor = new Map<string, string>();

  /**
   * Incremental like closeCalls: addresses only (a zero-length dataSlice), then at most `closeScan` due accounts of each kind are read in full
   * from a rotating cursor. An account that needs nothing waits (a verdict whose subject is a live market or call: CLOSE_RECHECK_SECS times 6, a
   * young one until its grace is over) before it is looked at again, so the cost of a pass no longer grows with the chain's history.
   * `handle` returns the actions taken and, when nothing is due, the unix second to look again.
   */
  private async proofScan<T>(kind: "Panel" | "Dispute" | "Verdict", now: number, budget: { left: number }, handle: (address: string, data: T) => Promise<{ acts: KeeperAction[]; again?: number }>): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const prefix = `proof:${kind}:`;
    let addrs: string[];
    try { addrs = [...new Set(await this.client.addresses("onair_proof", kind))].sort(); } catch (e) { this.log("keeper close skipped", { scan: kind, error: (e as Error).message }); return out; }
    const live = new Set(addrs);
    for (const k of this.closeDue.keys()) if (k.startsWith(prefix) && !live.has(k.slice(prefix.length))) this.closeDue.delete(k);
    const due = addrs.filter((a) => (this.closeDue.get(prefix + a) ?? 0) <= now);
    const cursor = this.proofCursor.get(kind) ?? "";
    const start = due.findIndex((a) => a > cursor);
    const pick = (start < 0 ? due : [...due.slice(start), ...due.slice(0, start)]).slice(0, this.opt.closeScan);
    if (pick.length) this.proofCursor.set(kind, pick[pick.length - 1]!);
    for (const address of pick) {
      if (budget.left <= 0) break;
      try {
        const data = await this.client.account<T>("onair_proof", address, kind);
        if (!data) { this.closeDue.set(prefix + address, now + CLOSE_RECHECK_SECS); continue; }
        const r = await handle(address, data);
        out.push(...r.acts);
        // a refusal repeated from memory (backing off) is not "acted on": the account waits like one that needed nothing
        this.closeDue.set(prefix + address, sentAny(r.acts) ? 0 : Math.max(now + CLOSE_RECHECK_SECS, r.again ?? 0));
      } catch (e) {
        this.closeDue.set(prefix + address, now + CLOSE_RECHECK_SECS);
        this.log("keeper close skipped", { [kind.toLowerCase()]: address, error: (e as Error).message });
      }
    }
    return out;
  }

  private async closeProof(now: number, budget: { left: number }): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const settled = (v: VerdictAccount) => v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED;
    out.push(...(await this.proofScan<PanelAccount & { rent_payer: string }>("Panel", now, budget, async (panel, p) => {
      const at = Number(p.closes_at) + PROOF_CLAIM_GRACE_SECS;
      if (!p.tallied || now < at) return { acts: [], again: p.tallied ? at : undefined };
      const full = p.members.length >= 16 ? 0xffff : (1 << p.members.length) - 1;
      if ((p.settled_mask & full) !== full) return { acts: [] };
      const v = await this.client.account<VerdictAccount>("onair_proof", p.verdict, "Verdict");
      if (!v || !settled(v)) return { acts: [] };
      budget.left--;
      return { acts: [await this.act("close_panel", panel, async () => [await this.closeIx.closePanel({ panel, verdict: p.verdict, rentReceiver: p.rent_payer })], 150_000)] };
    })));
    out.push(...(await this.proofScan<DisputeAccount & { refund_owed: bigint; ruled_at: bigint }>("Dispute", now, budget, async (dispute, d) => {
      const at = Number(d.ruled_at) + DISPUTE_CLOSE_GRACE_SECS;
      if (d.status === DISPUTE_STATUS.OPEN || BigInt(d.refund_owed ?? 0n) !== 0n || !Number(d.ruled_at) || now < at) return { acts: [], again: Number(d.ruled_at) ? at : undefined };
      budget.left--;
      return { acts: [await this.act("close_dispute", dispute, async () => [await this.closeIx.closeDispute({ dispute, disputer: d.disputer })], 150_000)] };
    })));
    out.push(...(await this.proofScan<VerdictAccount & { rent_payer: string }>("Verdict", now, budget, async (verdict, v) => {
      const at = Number(v.settled_at) + PROOF_CLAIM_GRACE_SECS;
      if (!settled(v) || now < at) return { acts: [], again: settled(v) ? at : undefined };
      if (await this.client.existsOwned("onair_proof", await this.client.pdas.proof.dispute(verdict))) return { acts: [] }; // closed first (120 d)
      const raw = await this.client.fetchRaw(v.subject);
      // the subject must be gone, or a finished call (the program reads Call.phase >= 2): a market or a live call keeps its verdict
      const gone = !raw;
      let finishedCall = false;
      if (raw && raw.data.length > CALL_PHASE_OFFSET) {
        const disc = this.client.codec("onair_calls").accountDiscriminator("Call");
        finishedCall = disc.every((b, i) => raw.data[i] === b) && raw.data[CALL_PHASE_OFFSET]! >= 2;
      }
      if (!gone && !finishedCall) return { acts: [], again: now + 6 * CLOSE_RECHECK_SECS };
      budget.left--;
      return { acts: [await this.act("close_verdict", verdict, async () => [await this.closeIx.closeVerdict({ verdict, subject: v.subject, rentReceiver: v.rent_payer })], 150_000)] };
    })));
    return out;
  }

  private async closeCalls(now: number, budget: { left: number }): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    // Incremental (P5 judge): addresses only (no account data) for every SETTLED / VOIDED call, then at most `closeScan` of the
    // ones that are due are read in full, from a rotating cursor; a call that needed nothing waits CLOSE_RECHECK_SECS before it is
    // looked at again, and its positions are read per call (memcmp on Position.call) instead of every claimed position at once.
    const addrs: string[] = [];
    for (const phase of [PHASE.SETTLED, PHASE.VOIDED]) addrs.push(...(await this.client.addresses("onair_calls", "Call", [{ offset: CALL_PHASE_OFFSET, bytes: base58Encode(Uint8Array.of(phase)) }])));
    const live = new Set(addrs);
    addrs.splice(0, addrs.length, ...[...live].sort());
    for (const k of this.closeDue.keys()) if (!k.startsWith("ride:") && !k.startsWith("coin:") && !k.startsWith("damm:") && !k.startsWith("proof:") && !live.has(k)) this.closeDue.delete(k);
    if (!addrs.length) return out;
    const due = addrs.filter((a) => (this.closeDue.get(a) ?? 0) <= now);
    const start = due.findIndex((a) => a > this.callCursor);
    const pick = (start < 0 ? due : [...due.slice(start), ...due.slice(0, start)]).slice(0, this.opt.closeScan);
    if (pick.length) this.callCursor = pick[pick.length - 1]!;
    const finished: { address: string; data: CloseCall }[] = [];
    await pooled(pick, this.opt.concurrency, async (address) => {
      try {
        const data = await this.client.account<CloseCall>("onair_calls", address, "Call");
        if (data && (data.phase === PHASE.SETTLED || data.phase === PHASE.VOIDED)) finished.push({ address, data });
      } catch (e) { this.log("keeper close skipped", { call: address, error: (e as Error).message }); }
    });
    const byCall = new Map(finished.map((c) => [c.address, c]));
    const positions = new Map<string, { address: string; data: ClosePositionAcc }[]>();
    await pooled(finished, this.opt.concurrency, async ({ address: call }) => {
      try {
        positions.set(call, (await this.client.accounts<ClosePositionAcc>("onair_calls", "Position", [{ offset: 8, bytes: call }, { offset: POSITION_CLAIMED_OFFSET, bytes: base58Encode(Uint8Array.of(1)) }])).filter((p) => p.data.claimed));
      } catch (e) { this.log("keeper close skipped", { call, error: (e as Error).message }); }
    });
    void byCall;
    const streams = new Map<string, Promise<StreamAccount | null>>();
    const stream = (s: string) => (streams.has(s) ? streams.get(s)! : streams.set(s, this.client.account<StreamAccount>("onair_calls", s, "Stream")).get(s)!);
    const reads = { left: this.opt.closeBudget * 4 };
    const results = await pooled(finished, this.opt.concurrency, async ({ address: call, data: c }) => {
      const acts: KeeperAction[] = [];
      try {
        if (budget.left <= 0) return acts;
        // Nothing to do: positions still open and none of them claimed yet (their owners claim first), or too many reads already.
        const claimed = positions.get(call) ?? [];
        if (Number(c.open_positions) !== 0 && !claimed.length) return acts;
        if (reads.left-- <= 0) return acts;
        const s = await stream(c.stream);
        if (!s) return acts;
        // A creator call's verdict is seeded by the stream's creator; read once per call.
        const verdict = await this.verdictOf(call, s.creator);
        let open = Number(c.open_positions);
        const over = claimsOver(verdict, c.settled_at, now);
        for (const { address: position, data: p } of claimed) {
          if (budget.left <= 0) break;
          // close_position: the verdict is FINAL, or the grace passed, or the position took its dispute payout. The
          // remaining dispute_owed == 0 shortcut is left to the grace (the program would also allow it earlier).
          const done = p.dispute_claimed || (verdict?.status === VERDICT_STATUS.OVERTURNED && Number(c.outcome) !== Number(verdict.original_outcome));
          if (!(done || over)) continue;
          budget.left--;
          const a = await this.act("close_position", position, async () => [await this.closeIx.closePosition({ stream: c.stream, call, position, rentReceiver: p.rent_payer })], 200_000);
          acts.push(a);
          if (a.ok) open--;
        }
        // P1-05 / P1-11: once claims are over (and the riders' claims are done) the Sentinel seed takes its share of an overturned
        // house verdict, a house no-reveal void slashes the bond, and the dispute remainder goes to the forfeit counter: close_call waits for it.
        const isWithhold = c.phase === PHASE.VOIDED && (c.void_reason === VOID_NO_REVEAL || c.void_reason === VOID_STALE);
        const ridesDone = rideClaimsDone(verdict, c, now);
        let swept = !!c.remainder_swept;
        let seedHold = false;
        if (over && ridesDone && !swept && budget.left > 0) {
          if (s.is_house && isWithhold && !c.void_penalty_set) {
            budget.left--;
            const a = await this.act("penalize_house_void", call, async () => [await this.closeIx.penalizeHouseVoid({ stream: c.stream, call, creator: s.creator, mode: s.mode })], 300_000);
            acts.push(a);
          }
          // The Sentinel's seed share of an overturned house verdict. sweep_dispute_remainder makes the claim impossible for good (the program refuses
          // claim_seed_dispute once the remainder is swept), so the sweep waits until the claim landed or is PROVABLY not claimable (the program answered
          // NothingOwed / AlreadyClaimed / NotOverturned ...). A transport error, an expired blockhash or a compute miss is retried (every SEED_RETRY_SECS).
          const needsSeed = s.is_house && overturnedAgainst(verdict, c.outcome) && BigInt(c.seed_each ?? 0n) > 0n && !c.seed_dispute_claimed && !this.seedDone.has(call);
          if (needsSeed && budget.left > 0 && now >= (this.seedRetryAt.get(call) ?? 0)) {
            budget.left--;
            const a = await this.act("claim_seed_dispute", call, async () => [await this.closeIx.claimSeedDispute({ stream: c.stream, call, creator: s.creator, mode: s.mode })], 400_000);
            acts.push(a);
            if (a.ok || (a.error && SEED_FINAL_ERRORS.has(a.error))) { this.seedDone.add(call); this.seedFails.delete(call); this.seedRetryAt.delete(call); }
            else {
              const fails = (this.seedFails.get(call) ?? 0) + 1;
              this.seedFails.set(call, fails);
              this.seedRetryAt.set(call, now + Math.min(SEED_RETRY_MAX_SECS, SEED_RETRY_SECS * 2 ** (fails - 1)));
              if (fails === SEED_ALERT_AFTER) this.raise(`claim_seed_dispute for call ${call} failed ${fails} times in a row (${a.error ?? "no program answer"}): its sweep and close are held until the claim lands or is provably not owed`, { call, error: a.error });
            }
          }
          seedHold = needsSeed && !this.seedDone.has(call); // the claim is still owed: no sweep, no close
          if (!seedHold && budget.left > 0 && remainderPending(verdict, c, s.is_house, now) && (!s.is_house || !isWithhold || c.void_penalty_set)) {
            budget.left--;
            const a = await this.act("sweep_dispute_remainder", call, async () => [await this.closeIx.sweepDisputeRemainder({ stream: c.stream, call, creator: s.creator })], 200_000);
            acts.push(a);
            swept = a.ok;
          } else if (!remainderPending(verdict, c, s.is_house, now)) swept = true;
        }
        const remainderOk = !seedHold && (swept || !remainderPending(verdict, c, s.is_house, now));
        // close_call: no position left, no deferred exposure, claims over, riders' claims done, remainder swept (the program re-checks all).
        if (budget.left > 0 && open <= 0 && BigInt(c.exposure ?? 0n) === 0n && over && ridesDone && remainderOk) {
          budget.left--;
          acts.push(await this.act("close_call", call, async () => [await this.closeIx.closeCall({ stream: c.stream, call, rentReceiver: c.rent_payer })], 200_000));
        }
      } catch (e) {
        this.log("keeper close skipped", { call, error: (e as Error).message });
      }
      return acts;
    });
    results.forEach((r, k) => {
      // acted on: look again next pass; nothing to do yet (grace, claims pending): wait before reading it again
      const addr = finished[k]!.address;
      // a seed claim waiting for its retry is looked at again then, not after the hour
      const seedWait = !this.seedDone.has(addr) ? this.seedRetryAt.get(addr) : undefined;
      this.closeDue.set(addr, sentAny(r) ? 0 : seedWait ?? now + CLOSE_RECHECK_SECS);
      out.push(...r);
    });
    return out;
  }

  /** Calls (and rides, keyed "ride:<address>") examined with nothing to do: not read again before this unix second. */
  private readonly closeDue = new Map<string, number>();
  private callCursor = "";
  private rideCursor = "";

  private async closeRides(now: number, budget: { left: number }): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const addrs: string[] = [];
    for (const status of [RIDE.BUSTED, RIDE.ENDED]) addrs.push(...(await this.client.addresses("onair_calls", "RideRound", [{ offset: RIDE_STATUS_OFFSET, bytes: base58Encode(Uint8Array.of(status)) }])));
    const live = new Set(addrs);
    addrs.splice(0, addrs.length, ...[...live].sort());
    for (const k of this.closeDue.keys()) if (k.startsWith("ride:") && !live.has(k.slice(5))) this.closeDue.delete(k);
    const due = addrs.filter((a) => (this.closeDue.get(`ride:${a}`) ?? 0) <= now);
    const start = due.findIndex((a) => a > this.rideCursor);
    const pick = (start < 0 ? due : [...due.slice(start), ...due.slice(0, start)]).slice(0, this.opt.closeScan);
    if (pick.length) this.rideCursor = pick[pick.length - 1]!;
    const rides = new Map<string, RideAcc>();
    await pooled(pick, this.opt.concurrency, async (address) => {
      try {
        const r = await this.client.account<RideAcc>("onair_calls", address, "RideRound");
        if (r && (r.status === RIDE.BUSTED || r.status === RIDE.ENDED)) rides.set(address, r);
      } catch (e) { this.log("keeper close skipped", { ride: address, error: (e as Error).message }); }
    });
    if (!rides.size) return out;
    const riders = new Map<string, { address: string; data: RidePositionAcc }[]>();
    await pooled([...rides.keys()], this.opt.concurrency, async (ride) => {
      try { riders.set(ride, await this.client.accounts<RidePositionAcc>("onair_calls", "RidePosition", [{ offset: 8, bytes: ride }])); } catch (e) { this.log("keeper close skipped", { ride, error: (e as Error).message }); }
    });
    const results = await pooled([...rides], this.opt.concurrency, async ([ride, r]) => {
      const acts: KeeperAction[] = [];
      try {
        let left = Number(r.riders);
        let shares = BigInt(r.total_shares);
        for (const { address: rider, data: p } of riders.get(ride) ?? []) {
          if (budget.left <= 0) break;
          const busted = r.status === RIDE.BUSTED;
          // close_ride_position: after cash_out (shares == 0) or on a busted ride.
          if (!(busted || BigInt(p.shares) === 0n)) continue;
          let bust: { bustCall: string; verdict: string } | undefined;
          const held = busted ? BigInt(p.shares) + BigInt(p.bust_shares) : 0n;
          if (held > 0n && !p.dispute_claimed) {
            // The busting call's verdict could still pay this rider unless the call is closed or its claims are over.
            const call = await this.client.account<CloseCall>("onair_calls", r.bust_call, "Call").catch(() => null);
            if (call) {
              const s = await this.client.account<StreamAccount>("onair_calls", call.stream, "Stream");
              if (!s) continue;
              const v = await this.verdictOf(r.bust_call, s.creator);
              if (!claimsOver(v, call.settled_at, now) || (call.phase !== PHASE.SETTLED && call.phase !== PHASE.VOIDED)) continue;
              bust = { bustCall: r.bust_call, verdict: await this.client.pdas.proof.verdict(s.creator, r.bust_call) };
            }
          }
          budget.left--;
          const a = await this.act("close_ride_position", rider, async () => [await this.closeIx.closeRidePosition({ stream: r.stream, ride, rider, rentReceiver: p.rent_payer, ...bust })], 200_000);
          acts.push(a);
          if (a.ok) {
            left--;
            shares -= BigInt(p.shares);
          }
        }
        if (budget.left > 0 && left <= 0 && shares === 0n && r.rung_call === DEFAULT_PUBKEY) {
          budget.left--;
          acts.push(await this.act("close_ride", ride, async () => [await this.closeIx.closeRide({ stream: r.stream, ride, rentReceiver: r.rent_payer })], 200_000));
        }
      } catch (e) {
        this.log("keeper close skipped", { ride, error: (e as Error).message });
      }
      return acts;
    });
    [...rides.keys()].forEach((ride, k) => {
      this.closeDue.set(`ride:${ride}`, sentAny(results[k]!) ? 0 : now + CLOSE_RECHECK_SECS);
      out.push(...results[k]!);
    });
    return out;
  }

  /* ---------------- vault withdrawal queues (P5-01) ---------------- */

  /** process_withdrawals for every vault whose queue head can be paid out now. */
  async withdrawals(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    for (const { address: vault, data: v } of await this.client.accounts<VaultAcc>("quorum_vaults", "Vault")) {
      try {
        if (v.paused || BigInt(v.queue_head) >= BigInt(v.queue_tail) || now <= Number(v.nav_marked_at)) continue;
        const requests: { request: string; owner: string }[] = [];
        for (let seq = BigInt(v.queue_head); seq < BigInt(v.queue_tail) && requests.length < this.opt.withdrawBatch; seq++) {
          const request = await this.client.pda("quorum_vaults", ["withdraw", pubkeyBytes(vault), u64le(seq)]);
          const r = await this.client.account<WithdrawRequestAcc>("quorum_vaults", request, "WithdrawRequest");
          if (!r || now < Number(r.ready_at)) break;
          // A paying request with no collateral token account would fail the whole transaction (the program stops there).
          if (BigInt(r.shares) > 0n && !(await this.client.fetchRaw(await this.client.ata(r.owner, v.mint)))) {
            this.log("withdrawal waits: owner has no collateral token account", { vault, owner: r.owner, seq: String(seq) });
            break;
          }
          requests.push({ request, owner: r.owner });
        }
        if (!requests.length) continue;
        out.push(await this.act("process_withdrawals", vault, async () => [await this.closeIx.processWithdrawals({ vault, v, max: requests.length, requests })], 400_000));
      } catch (e) {
        this.log("keeper vault skipped", { vault, error: (e as Error).message });
      }
    }
    return out;
  }

  /* ---------------- marks (wave 1g) ---------------- */

  /** The chain clock (or the test override). */
  now(): Promise<number> {
    return this.clock();
  }

  /**
   * poke_mark every unsettled perp before its cut_ts, about every pokeEverySecs (a sample weighs at most 5 s, and opening a trade or
   * settle_cut needs the whole 15 s window covered). Nothing after cut_ts (PastCut), and nothing once the perp's pm-AMM market is resolved
   * or past its end_ts (MarkUnavailable). The perp list and those pm-AMM markets are read at most every PERP_LIST_MS (a getProgramAccounts
   * scan, the most rate-limited call on a public RPC, and one getMultipleAccounts); the pace comes from the keeper's own record of what it
   * sent. Once there is a list with a perp in it, a pass never waits for that read: it runs in the background (one at a time) and the
   * pass pokes from the last list it has, so a public RPC that turns the scan down (429) does not stop the pokes; a failed read is tried
   * again after PERP_LIST_RETRY_MS. `now` (tests) overrides the clock; without it the clock is the wall clock plus a chain skew read at most
   * every POKE_SKEW_MS (also in the background once known), and not at all while there is nothing to poke.
   */
  async pokeMarks(now?: number): Promise<KeeperAction[]> {
    const toPoke: { market: string; pm: string }[] = [];
    const wall = Date.now();
    const due = !this.perpList || (wall - this.perpList.at >= PERP_LIST_MS && wall - this.perpListTriedAt >= PERP_LIST_RETRY_MS);
    if (due && !this.perpListRead) {
      this.perpListTriedAt = wall;
      const read = this.readPerpList(wall).finally(() => { if (this.perpListRead === read) this.perpListRead = null; });
      this.perpListRead = read;
      if (this.perpList?.rows.length) read.catch((e) => this.log("keeper: perp list not read; poking from the last one", { error: (e as Error).message }));
    }
    // Nothing to poke yet (no list, or an empty one): this pass waits for the read (a failure fails the pass, the next one reads again).
    if (this.perpListRead && !this.perpList?.rows.length) await this.perpListRead;
    if (!this.perpList) return [];
    const { rows, pm } = this.perpList;
    const every = Math.max(1, this.opt.pokeEverySecs);
    let t = now;
    for (const { address: market, data: m } of rows) {
      // A pm-AMM market that is gone, resolved or ended answers MarkUnavailable (a pm read that failed is not known: poked as before).
      const p = pm.get(m.pm_market);
      if (p === null || p?.resolved) continue;
      // A poke sent a moment ago may still be landing (several seconds on devnet): it is not sent twice. Pokes do not wait for each other.
      const sent = this.pokeSentAt.get(market);
      if (sent !== undefined && wall - sent < every * 1000 - 250) continue;
      t ??= await this.pokeClock(); // only once something may be poked
      if (m.cut_ts > 0n && t >= Number(m.cut_ts)) continue;
      if (p && t >= p.endTs) continue;
      this.pokeSentAt.set(market, wall);
      toPoke.push({ market, pm: m.pm_market });
    }
    // Perps due together share one transaction (POKE_BATCH at most): one fee for all of them, so each extra perp costs the keeper nothing more.
    const todo: Promise<KeeperAction[]>[] = [];
    for (let i = 0; i < toPoke.length; i += POKE_BATCH) todo.push(this.firePokes(toPoke.slice(i, i + POKE_BATCH)));
    return (await Promise.all(todo)).flat();
  }
  private perpList: { at: number; rows: { address: string; data: PerpMarketAccount }[]; pm: Map<string, PmMarketState | null> } | undefined;
  private perpListRead: Promise<void> | null = null;
  private perpListTriedAt = 0;
  private async readPerpList(wall: number): Promise<void> {
    const read = async () => {
      const rows = (await this.client.accounts<PerpMarketAccount>("onair_perps", "PerpMarket")).filter((r) => r.data.settle_kind === 0);
      return { rows, pm: await this.pmMarkets(rows.map((r) => r.data.pm_market)) };
    };
    const { rows, pm } = await within(read(), PERP_LIST_TIMEOUT_MS, "perp list read");
    this.perpList = { at: wall, rows, pm };
  }
  /** Wall-clock ms of the last poke sent per perp (sent, not necessarily landed). */
  private readonly pokeSentAt = new Map<string, number>();

  /**
   * resolved / end_ts of pm-AMM markets (onair_markets' copy of the pm-AMM Market layout), 100 per getMultipleAccounts. null: no such
   * account, or not a pm-AMM account. A failed read leaves the map empty (unknown: the perps are poked as before) and is logged.
   */
  private async pmMarkets(addrs: string[]): Promise<Map<string, PmMarketState | null>> {
    const out = new Map<string, PmMarketState | null>();
    const want = [...new Set(addrs)].filter((a) => a && a !== DEFAULT_PUBKEY);
    if (!want.length) return out;
    const codec = this.client.codec("onair_markets");
    const endAt = codec.fieldOffset("Market", "end_ts");
    const resolvedAt = codec.fieldOffset("Market", "resolved");
    try {
      for (let i = 0; i < want.length; i += 100) {
        const batch = want.slice(i, i + 100);
        const { value } = await this.client.rpc.getMultipleAccounts(batch.map((a) => address(a)), { encoding: "base64", commitment: this.client.commitment }).send();
        batch.forEach((a, k) => {
          const acc = value[k] as { owner: string; data: [string, string] } | null | undefined;
          const data = acc ? Buffer.from(acc.data[0], "base64") : undefined;
          if (!acc || String(acc.owner) !== PM_AMM_PROGRAM || !data || data.length <= resolvedAt) { out.set(a, null); return; }
          out.set(a, { endTs: Number(data.readBigInt64LE(endAt)), resolved: data[resolvedAt] !== 0 });
        });
      }
    } catch (e) {
      this.log("keeper: pm-AMM markets not read; perps poked without that check", { error: (e as Error).message });
      out.clear();
    }
    return out;
  }

  /**
   * Unix seconds for the poke loop: the wall clock plus the chain's skew from it, read again at most every POKE_SKEW_MS. Only the first
   * read is waited for; later ones run in the background and the last skew is used meanwhile (and kept when a read fails).
   */
  private async pokeClock(): Promise<number> {
    const wall = Date.now();
    if (!this.skew) {
      this.skew = { secs: (await this.clock()) - wall / 1000, at: wall };
    } else if (wall - this.skew.at >= POKE_SKEW_MS && !this.skewRead) {
      const skew = this.skew;
      skew.at = wall; // read again in POKE_SKEW_MS whatever this read does
      this.skewRead = within(this.clock(), PERP_LIST_TIMEOUT_MS, "clock read")
        .then((t) => { this.skew = { secs: t - wall / 1000, at: wall }; })
        .catch((e) => this.log("keeper poke clock read failed; keeping the last skew", { error: String(e) }))
        .finally(() => { this.skewRead = null; });
    }
    return Math.floor(wall / 1000 + this.skew.secs);
  }
  private skew: { secs: number; at: number } | null = null;
  private skewRead: Promise<void> | null = null;

  /**
   * One poke_mark, fire and forget: built and signed on a cached recent blockhash (POKE_BLOCKHASH_MS), sent with skipPreflight through the
   * client's RPC and every poke RPC at once, then once more through the client's RPC POKE_RESEND_MS later (the same signed transaction: it
   * lands once and costs one fee). No confirmation loop and no fresh-blockhash retry (each costs RPC calls, and the next poke follows two
   * seconds later anyway). A poke that does not land costs one sample's weight. No priority fee: a poke goes out every few seconds per
   * perp, and at the keeper's fee that alone would cost SOL by the day. The compute limit carries a counter so two pokes of one perp on the
   * same blockhash are different transactions (an identical one would be dropped as a duplicate).
   */
  private async firePokes(batch: { market: string; pm: string }[]): Promise<KeeperAction[]> {
    const action = "poke_mark";
    const market = batch.map((b) => b.market).join(",");
    let usedHash: string | undefined;
    try {
      const ixs = await Promise.all(batch.map((b) => this.ixs.pokeMark(b.market, b.pm)));
      const bh = await this.pokeBlockhash();
      usedHash = bh.blockhash;
      this.pokeSeq = (this.pokeSeq + 1) % 1000;
      const cu: Instruction = { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Uint8Array.from([2, ...u32le(POKE_COMPUTE_UNITS * batch.length + this.pokeSeq)]) } as Instruction;
      const msg = pipe(
        createTransactionMessage({ version: 0 }),
        (x) => setTransactionMessageFeePayerSigner(this.signer, x),
        (x) => setTransactionMessageLifetimeUsingBlockhash(bh, x),
        (x) => appendTransactionMessageInstructions([cu, ...ixs], x),
      );
      const tx = await signTransactionMessageWithSigners(msg);
      const signature = getSignatureFromTransaction(tx);
      const wire = getBase64EncodedWireTransaction(tx);
      const opts = { encoding: "base64", skipPreflight: true, maxRetries: POKE_MAX_RETRIES } as const;
      const sendVia = (r: Pick<OnairClient["rpc"], "sendTransaction">, what: string) => within(r.sendTransaction(wire, opts).send(), POKE_RPC_TIMEOUT_MS, what);
      // Every send is bounded (POKE_RPC_TIMEOUT_MS): a stalled connection must not hold the pass, or runPokes stops starting new ones.
      // The poke RPCs' sends are not waited for unless the main RPC refuses; a refusal there is logged without its URL.
      const extra = this.pokeRpcs.map((r) => sendVia(r, "poke RPC send").then(() => true, (e: unknown) => {
        this.log("keeper poke not taken by a poke RPC", { target: market, error: redactUrls((e as Error)?.message ?? String(e)) });
        return false;
      }));
      // The same transaction once more, a second later (a send dropped under load is the usual reason a poke does not land), through the
      // first poke RPC when there is one (the public RPC is the busy one), else the main RPC. Not awaited; errors are ignored.
      const again = this.pokeRpcs[0] ?? this.client.rpc;
      const resend = setTimeout(() => { sendVia(again, "poke resend").catch(() => undefined); }, POKE_RESEND_MS);
      (resend as { unref?: () => void }).unref?.();
      try {
        await sendVia(this.client.rpc, "poke send");
      } catch (e) {
        if (!(await Promise.all(extra)).some(Boolean)) throw e;
      }
      this.log("keeper action", { action, target: market, signature });
      return batch.map((b) => ({ action, target: b.market, ok: true, signature }));
    } catch (e) {
      // An expired or unknown blockhash: the next poke reads a fresh one. Anything else (a 429 storm) keeps the cached one, so a
      // rate-limited RPC is not also asked for a blockhash per poke.
      if (blockhashError(e) && this.pokeHash?.value.blockhash === usedHash) this.pokeHash = null; // not a newer one read meanwhile
      this.log("keeper action refused", { action, target: market, error: (e as Error).message });
      return batch.map((b) => ({ action, target: b.market, ok: false, error: (e as Error).message }));
    }
  }
  private pokeSeq = 0;

  /**
   * A recent blockhash, read again every POKE_BLOCKHASH_MS (it stays valid for about a minute). Concurrent pokes share one read. While a
   * newer read is under way or has failed, the last one is used up to POKE_BLOCKHASH_MAX_MS old; only with none that young does a poke wait.
   */
  private async pokeBlockhash(): Promise<PokeHash> {
    const wall = Date.now();
    const have = this.pokeHash;
    if (have && wall - have.at < POKE_BLOCKHASH_MS) return have.value;
    if (!this.pokeHashRead) {
      const read = within(this.client.rpc.getLatestBlockhash({ commitment: this.client.commitment }).send(), POKE_RPC_TIMEOUT_MS, "blockhash read").then((r) => {
        this.pokeHash = { at: Date.now(), value: r.value };
        return r.value;
      });
      this.pokeHashRead = read;
      read.then(() => undefined, (e: unknown) => this.log("keeper poke blockhash read failed", { error: (e as Error)?.message ?? String(e) }))
        .finally(() => { if (this.pokeHashRead === read) this.pokeHashRead = null; });
    }
    if (have && wall - have.at < POKE_BLOCKHASH_MAX_MS) return have.value;
    return this.pokeHashRead;
  }
  private pokeHash: { at: number; value: PokeHash } | null = null;
  private pokeHashRead: Promise<PokeHash> | null = null;
}

/** Keeper loop for perp marks: one pokeMarks pass every `everyMs`. Pokes are fire and forget, so a pass is short; passes may still overlap (at most maxInFlight) when the RPC is slow. */
export async function runPokes(k: Keeper, everyMs: number, signal: AbortSignal, log: (m: string, x?: Record<string, unknown>) => void = () => undefined, maxInFlight = 4): Promise<void> {
  // Passes start on the clock: a slow answer from the RPC (a perp-list scan, a 429 backoff) does not push the next pokes back.
  const inFlight = new Set<Promise<void>>();
  while (!signal.aborted) {
    const started = Date.now();
    if (inFlight.size < maxInFlight) {
      const pass: Promise<void> = (async () => {
        try { await k.pokeMarks(); } catch (e) { log("poke pass failed", { error: String(e) }); }
      })().finally(() => { inFlight.delete(pass); });
      inFlight.add(pass);
    }
    await new Promise((r) => setTimeout(r, Math.max(250, everyMs - (Date.now() - started))));
  }
  await Promise.all(inFlight);
}

/** Keeper loop: one pass every `everyMs`, passes never overlap. */
export async function runKeeper(k: Keeper, everyMs: number, signal: AbortSignal, log: (m: string, x?: Record<string, unknown>) => void = () => undefined): Promise<void> {
  while (!signal.aborted) {
    const started = Date.now();
    try {
      const acts = (await k.runOnce()).filter((a) => !a.backedOff);
      if (acts.length) log("keeper pass", { attempted: acts.length, ok: acts.filter((a) => a.ok).length });
    } catch (e) {
      log("keeper pass failed", { error: String(e) });
    }
    await new Promise((r) => setTimeout(r, Math.max(250, everyMs - (Date.now() - started))));
  }
}

