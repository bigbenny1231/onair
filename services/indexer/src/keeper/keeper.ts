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
 *   panels    tally_panel (review) / rule_dispute (dispute) once every seat voted or the panel
 *             closed; settle_seat for every seat of a tallied panel.
 *   perps     knockout positions whose mark crossed the knock-out; settle_outcome once the perp's
 *             verdict is FINAL, or (wave 1h) with no verdict once its market voided without one;
 *             settle_cut after the scheduled cut (retried until it takes; past CUT_GRACE_SECS the program
 *             takes a partial-weight average).
 *   markets   resolve an OPEN market once its creator's verdict is FINAL or OVERTURNED (a VOID verdict
 *             voids it and opens the 7-day YES / NO refund); void_stale (wave 1g) for an OPEN market
 *             with no verdict account 2 days after its end.
 *   marks     (own loop, runPokes) poke_mark every open perp every 5 s until its cut_ts, so the mark
 *             window settle_cut needs (wave 1h: the 120 s before the cut) stays covered with no trades. A perp poked by a trade in the
 *             last 5 s is skipped; pokes stop at cut_ts (the program refuses them after: PastCut).
 */
import type { TransactionSigner } from "@solana/kit";
import { ChainError, DEFAULT_PUBKEY, DISPUTE_STATUS, LAPSE_SECS, OnairClient, VERDICT_STATUS, type CallAccount, type DisputeAccount, type StreamAccount, type VerdictAccount } from "../chain/onair-client.ts";
import { MARKET_STALE_SECS, MARKET_STATUS, OnairIx, POKE_EVERY_SECS, type MarketLinkAccount } from "../chain/onair-ix.ts";

const STALE_VOID_SECS = 15 * 60;
const PHASE = { OPEN: 0, LOCKED: 1, SETTLED: 2, VOIDED: 3 };
const PANEL_REVIEW = 0;
const PANEL_DISPUTE = 1;
const GRADE_M = 3;

export interface KeeperOptions {
  client: OnairClient;
  signer: TransactionSigner;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Clock override for tests (unix seconds); default: the cluster's block time. */
  now?: () => Promise<number>;
}

export interface KeeperAction {
  action: string;
  target: string;
  ok: boolean;
  signature?: string;
  error?: string;
}

interface PanelAccount { verdict: string; kind: number; members: string[]; votes: Uint8Array; closes_at: bigint; tallied: boolean; settled_mask: number }
interface PerpMarketAccount { subject: string; market_link: string; pm_market: string; cut_ts: bigint; settle_kind: number; last_mark: bigint; last_mark_ts: bigint; frozen_until: bigint }
interface PerpPositionAccount { market: string; owner: string; side: number; ko_yes: bigint }

export class Keeper {
  readonly client: OnairClient;
  readonly ixs: OnairIx;
  private readonly signer: TransactionSigner;
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;
  private readonly clock: () => Promise<number>;

  constructor(o: KeeperOptions) {
    this.client = o.client;
    this.ixs = new OnairIx(o.client);
    this.signer = o.signer;
    this.log = o.log ?? (() => undefined);
    this.clock = o.now ?? (() => o.client.now());
  }

  private async act(action: string, target: string, build: () => Promise<Parameters<OnairClient["send"]>[0]>, computeUnits = 400_000): Promise<KeeperAction> {
    try {
      const r = await this.client.send(await build(), { payer: this.signer, computeUnits });
      this.log("keeper action", { action, target, signature: r.signature });
      return { action, target, ok: true, signature: r.signature };
    } catch (e) {
      const msg = e instanceof ChainError && e.errorName ? e.errorName : (e as Error).message;
      this.log("keeper action refused", { action, target, error: msg });
      return { action, target, ok: false, error: msg };
    }
  }

  /** One full pass. Returns what it attempted. */
  async runOnce(): Promise<KeeperAction[]> {
    const now = await this.clock();
    const out: KeeperAction[] = [];
    out.push(...(await this.calls(now)));
    out.push(...(await this.verdicts(now)));
    out.push(...(await this.panels(now)));
    out.push(...(await this.perps(now)));
    out.push(...(await this.markets(now)));
    return out;
  }

  /* ---------------- calls ---------------- */

  async calls(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const calls = await this.client.accounts<CallAccount>("onair_calls", "Call");
    const streams = new Map<string, StreamAccount | null>();
    const stream = async (s: string) => {
      if (!streams.has(s)) streams.set(s, await this.client.account<StreamAccount>("onair_calls", s, "Stream"));
      return streams.get(s)!;
    };
    for (const listed of calls) {
      const call = listed.address;
      let c = listed.data;
      let phase = c.phase;
      if (phase === PHASE.VOIDED) continue;
      const s = await stream(c.stream);
      if (!s) continue;
      const v = await this.ixs.verdict(call, s.creator);
      if (phase === PHASE.SETTLED) {
        const pot = c.yes_pool + c.no_pool + c.rider_pool;
        if (v && v.pot === 0n && v.status === VERDICT_STATUS.PROVISIONAL && pot > 0n) {
          out.push(await this.act("record_call_pot", call, async () => [await this.ixs.recordCallPot(call, c.stream)]));
        }
        continue;
      }
      if (phase === PHASE.OPEN) {
        if (now < Number(c.lock_at)) continue;
        const locked = await this.act("lock_call", call, async () => [await this.ixs.lockCall(call, c.stream)]);
        out.push(locked);
        if (!locked.ok) continue;
        // Locked in this pass: carry on to settlement with the fresh state.
        c = (await this.ixs.call(call));
        phase = c.phase;
      }
      // LOCKED
      const usable = v && (v.status === VERDICT_STATUS.PROVISIONAL || v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED) && v.outcome !== 0;
      if (usable && (v.outcome === 3 || now >= Number(c.watch_ends_at))) {
        out.push(await this.act("settle_call", call, async () => [await this.ixs.settleCall(call)]));
      } else if (!v && s.is_house && now > Number(c.reveal_deadline)) {
        out.push(await this.act("settle_call(no_reveal)", call, async () => [await this.ixs.settleCall(call)]));
      } else if (!v && !s.is_house && now > Math.max(Number(c.watch_ends_at), Number(c.reveal_deadline)) + STALE_VOID_SECS) {
        out.push(await this.act("void_forward(stale)", call, async () => [await this.ixs.voidForward(call, this.signer)]));
      }
    }
    return out;
  }

  /* ---------------- verdicts ---------------- */

  async verdicts(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    let slot: bigint | null = null;
    for (const { address: verdict, data: v } of await this.client.accounts<VerdictAccount>("onair_proof", "Verdict")) {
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
        // A hash that aged out is recommitted while the lapse is not due; after that the panel lapses.
        if (drawn.error === "SlotHashUnavailable" && !lapseDue) {
          out.push(await this.act("recommit_panel_slot", verdict, async () => [await this.ixs.recommitPanelSlot(verdict)], 100_000));
        }
      }
      if (lapseDue) {
        out.push(
          kind === PANEL_REVIEW
            ? await this.act("lapse_review", verdict, async () => [await this.ixs.lapseReview(verdict)], 100_000)
            : await this.act("lapse_dispute", verdict, async () => [await this.ixs.lapseDispute(verdict)], 200_000),
        );
      }
    }
    return out;
  }

  /* ---------------- panels ---------------- */

  async panels(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    for (const { address: panel, data: p } of await this.client.accounts<PanelAccount>("onair_proof", "Panel")) {
      if (!p.tallied) {
        const allVoted = [...p.votes].every((x) => x !== 0);
        if (!allVoted && now < Number(p.closes_at)) continue;
        const v = await this.client.account<VerdictAccount>("onair_proof", p.verdict, "Verdict");
        if (!v) continue;
        if (p.kind === PANEL_REVIEW) out.push(await this.act("tally_panel", panel, async () => [await this.ixs.tallyPanel(panel, p.verdict)]));
        else if (p.kind === PANEL_DISPUTE) out.push(await this.act("rule_dispute", panel, async () => [await this.ixs.ruleDispute({ subject: v.subject, panel })]));
        continue;
      }
      for (const [i, wallet] of p.members.entries()) {
        if (p.settled_mask & (1 << i)) continue;
        out.push(await this.act("settle_seat", `${panel}:${i}`, async () => [await this.ixs.settleSeat(panel, await this.client.pdas.proof.resolver(wallet))], 200_000));
      }
    }
    return out;
  }

  /* ---------------- perps ---------------- */

  async perps(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    const positions = await this.client.accounts<PerpPositionAccount>("onair_perps", "PerpPosition");
    if (!positions.length) return out;
    const markets = new Map<string, PerpMarketAccount | null>();
    const verdicts = new Map<string, VerdictAccount | null>();
    const voidLinks = new Map<string, boolean>();
    for (const { address: position, data: p } of positions) {
      if (!markets.has(p.market)) markets.set(p.market, await this.client.account<PerpMarketAccount>("onair_perps", p.market, "PerpMarket"));
      const m = markets.get(p.market);
      if (!m) continue;
      const exit = { signer: this.signer, market: p.market, position, owner: p.owner };
      let kind: "knockout" | "settle_cut" | "settle_outcome" | null = null;
      if (m.settle_kind === 1) kind = "settle_cut";
      else if (m.settle_kind === 2 || m.settle_kind === 3) kind = "settle_outcome";
      else {
        if (!verdicts.has(p.market)) verdicts.set(p.market, await this.ixs.verdict(m.subject, await this.client.subjectCreator(p.market)).catch(() => null));
        const v = verdicts.get(p.market);
        // Perps latch only on a FINAL verdict (a provisional one can still be disputed). Wave 1h: a market voided
        // with no verdict account (void_stale) settles VOID with no verdict.
        if (v && v.status === VERDICT_STATUS.FINAL && v.outcome !== 0) kind = "settle_outcome";
        else if (!v && (await this.voidedLink(m.market_link, voidLinks))) kind = "settle_outcome";
        else if (now >= Number(m.cut_ts) && m.cut_ts > 0n) kind = "settle_cut";
        // Long (side 0) knocks out when the YES mark falls to its trigger, short when it rises to it.
        else if (p.side === 0 ? m.last_mark <= p.ko_yes : m.last_mark >= p.ko_yes) kind = "knockout";
      }
      if (kind) out.push(await this.act(kind, position, async () => [await this.ixs.perpExit(kind!, exit)]));
    }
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
    for (const { address: link, data: l } of await this.client.accounts<MarketLinkAccount>("onair_markets", "MarketLink")) {
      if (l.status !== MARKET_STATUS.OPEN) continue;
      const v = await this.ixs.verdict(link, await this.client.pdas.core.creator(l.creator));
      if (v && (v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED)) {
        out.push(await this.act("resolve_market", link, async () => [await this.ixs.resolveMarket({ cranker: this.signer, link, market: l })]));
      } else if (!v && now >= Number(l.end_ts) + MARKET_STALE_SECS) {
        out.push(await this.act("void_stale", link, async () => [await this.ixs.voidStale({ cranker: this.signer, link, market: l })], 100_000));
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
   * poke_mark every unsettled perp before its cut_ts whose last sample is POKE_EVERY_SECS old or more (a sample
   * weighs at most 5 s, and settle_cut needs the whole TWAP window covered). Nothing after cut_ts (PastCut).
   */
  async pokeMarks(now: number): Promise<KeeperAction[]> {
    const out: KeeperAction[] = [];
    for (const { address: market, data: m } of await this.client.accounts<PerpMarketAccount>("onair_perps", "PerpMarket")) {
      if (m.settle_kind !== 0) continue;
      if (m.cut_ts > 0n && now >= Number(m.cut_ts)) continue;
      if (now - Number(m.last_mark_ts) < POKE_EVERY_SECS) continue;
      out.push(await this.act("poke_mark", market, async () => [await this.ixs.pokeMark(market, m.pm_market)], 200_000));
    }
    return out;
  }
}

/** Keeper loop for perp marks: one pokeMarks pass every `everyMs` (default 5 s), passes never overlap. */
export async function runPokes(k: Keeper, everyMs: number, signal: AbortSignal, log: (m: string, x?: Record<string, unknown>) => void = () => undefined): Promise<void> {
  while (!signal.aborted) {
    const started = Date.now();
    try {
      await k.pokeMarks(await k.now());
    } catch (e) {
      log("poke pass failed", { error: String(e) });
    }
    await new Promise((r) => setTimeout(r, Math.max(250, everyMs - (Date.now() - started))));
  }
}

/** Keeper loop: one pass every `everyMs`, passes never overlap. */
export async function runKeeper(k: Keeper, everyMs: number, signal: AbortSignal, log: (m: string, x?: Record<string, unknown>) => void = () => undefined): Promise<void> {
  while (!signal.aborted) {
    const started = Date.now();
    try {
      const acts = await k.runOnce();
      if (acts.length) log("keeper pass", { attempted: acts.length, ok: acts.filter((a) => a.ok).length });
    } catch (e) {
      log("keeper pass failed", { error: String(e) });
    }
    await new Promise((r) => setTimeout(r, Math.max(250, everyMs - (Date.now() - started))));
  }
}

