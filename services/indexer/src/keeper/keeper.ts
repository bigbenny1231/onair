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
import { base58Encode, ChainError, DEFAULT_PUBKEY, DISPUTE_STATUS, LAPSE_SECS, OnairClient, VERDICT_STATUS, type CallAccount, type DisputeAccount, type StreamAccount, type VerdictAccount } from "../chain/onair-client.ts";
import { MARKET_STALE_SECS, MARKET_STATUS, OnairIx, POKE_EVERY_SECS, type MarketLinkAccount } from "../chain/onair-ix.ts";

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
  private passes = 0;
  private lastGood: { chain: number; wall: number } | null = null;
  /** Settled calls whose verdict already carries a pot: never read again in this process. */
  private readonly potDone = new Set<string>();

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
    const out: KeeperAction[] = [];
    out.push(...(await this.phase("calls", () => this.calls(now))));
    out.push(...(await this.phase("verdicts", () => this.verdicts(now))));
    out.push(...(await this.phase("panels", () => this.panels(now))));
    out.push(...(await this.phase("perps", () => this.perps(now))));
    out.push(...(await this.phase("markets", () => this.markets(now))));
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
    const streams = new Map<string, StreamAccount | null>();
    const stream = async (s: string) => {
      if (!streams.has(s)) streams.set(s, await this.client.account<StreamAccount>("onair_calls", s, "Stream"));
      return streams.get(s)!;
    };
    for (const listed of await this.listCalls()) {
      const call = listed.address;
      try {
        out.push(...(await this.crankCall(call, listed.data, now, stream)));
      } catch (e) {
        // One bad call (an RPC hiccup, an odd account) must not stop the rest of the pass.
        this.log("keeper call skipped", { call, error: (e as Error).message });
        out.push({ action: "call", target: call, ok: false, error: (e as Error).message });
      }
    }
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
          // A hash that aged out is recommitted while the lapse is not due; after that the panel lapses.
          if (drawn.error === "SlotHashUnavailable" && !lapseDue) {
            out.push(await this.act("recommit_panel_slot", verdict, async () => [await this.ixs.recommitPanelSlot(verdict)], 100_000));
          }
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
          out.push(await this.act("settle_seat", `${panel}:${i}`, async () => [await this.ixs.settleSeat(panel, await this.client.pdas.proof.resolver(wallet))], 200_000));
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
    const markets = new Map<string, PerpMarketAccount | null>();
    const verdicts = new Map<string, VerdictAccount | null>();
    const voidLinks = new Map<string, boolean>();
    for (const { address: position, data: p } of positions) {
      try {
        if (!markets.has(p.market)) markets.set(p.market, await this.client.account<PerpMarketAccount>("onair_perps", p.market, "PerpMarket"));
        const m = markets.get(p.market);
        if (!m) continue;
        const exit = { signer: this.signer, market: p.market, position, owner: p.owner };
        let kind: "knockout" | "settle_cut" | "settle_outcome" | null = null;
        if (m.settle_kind === 1) kind = "settle_cut";
        else if (m.settle_kind === 2 || m.settle_kind === 3) kind = "settle_outcome";
        else {
          if (!verdicts.has(p.market)) verdicts.set(p.market, await this.verdictOf(m.subject, await this.client.subjectCreator(p.market)).catch(() => null));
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
      } catch (e) {
        // one item that keeps throwing must not stop the rest of the phase
        this.log("keeper item skipped", { item: position, error: (e as Error).message });
      }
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
      try {
        const v = await this.verdictOf(link, await this.client.pdas.core.creator(l.creator));
        if (v && (v.status === VERDICT_STATUS.FINAL || v.status === VERDICT_STATUS.OVERTURNED)) {
          out.push(await this.act("resolve_market", link, async () => [await this.ixs.resolveMarket({ cranker: this.signer, link, market: l })]));
        } else if (!v && now >= Number(l.end_ts) + MARKET_STALE_SECS) {
          out.push(await this.act("void_stale", link, async () => [await this.ixs.voidStale({ cranker: this.signer, link, market: l })], 100_000));
        }
      } catch (e) {
        this.log("keeper market skipped", { link, error: (e as Error).message });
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

