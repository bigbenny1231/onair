/**
 * House market resolver: writes the verdict of a house pm-AMM market (an onair_markets MarketLink on a house stream) from the house's own
 * channel state, so the market resolves for real instead of voiding as stale (onair_markets void_stale, 2 days after its end, when no
 * verdict account exists).
 *
 * Every house market it resolves has an explicit, named rule (HOUSE_MARKET_RULES = "<link>:<ruleId>,..."; the same rule id sits with the
 * market's meta in devnet/bootstrap.json and is served by the indexer). A house market without a rule is left alone.
 *
 *   observe   at the first signed checkpoint of the rule's channel at or after the market's end_ts (one every 2 s while the runner runs;
 *             after a restart, the first one after it), the runner records the channel state (Botball: match number, score, sim tick)
 *             with that checkpoint (window id, tick, state hash, signature). The record is written to DATA_DIR/markets/<link>.json BEFORE
 *             anything is sent and is never rewritten with another observation, so a restart or a retry always signs the same outcome and
 *             evidence. It is public: GET /markets/<link>.json (/live/markets/<link>.json behind Caddy).
 *   decide    the rule maps the observation to YES, NO or VOID.
 *   settle    onair_proof settle_feed, grade F (FEED), subject = the link, evidence root = sha256 of the record's `evidence` string, signed
 *             by the house feed key (the house Creator's feed_key), paid by the house keeper. Only once the chain clock has reached end_ts,
 *             only while no verdict exists for the link, and (for YES / NO) only within ProofConfig's market verdict bound (end_ts +
 *             market_verdict_secs, 3 h by default; the program refuses later: VerdictTooLate). A VOID may be written at any time, so a
 *             YES / NO that missed the bound (the runner was down) is written as VOID (refunds at 0.5), the record saying why (`lateVoid`).
 *   then      the keeper finalizes the verdict after the dispute window (600 s), resolves the market (resolve) and settles the perps
 *             that are still open on it (settle_outcome); nothing here does any of that.
 *
 * Cheap on the RPC: the house's MarketLinks are listed (one getProgramAccounts filtered on the creator) at most every `listEveryMs`
 * (5 minutes); per minute only links that have ended and wait for a verdict are read (the verdict PDA and the chain clock).
 */
import { createHash } from "node:crypto";
import { bytesToHex, type ChannelName } from "@onair/house-sim";
import type { Clock, DiskStore } from "./infra.ts";

export type MarketOutcome = "YES" | "NO" | "VOID";
/** onair_proof outcome codes. */
export const MARKET_OUTCOME_CODE: Record<MarketOutcome, number> = { YES: 1, NO: 2, VOID: 3 };

/** The signed checkpoint an observation was taken at. */
export type MarketCheckpoint = { windowId: number; tick: number; stateHash: string; prevDigest: string; sig: string };

/** What the runner saw of Botball when the market closed. Red is team 0, Blue team 1 (BotballSim score order). */
export interface BotballObservation {
  matchNo: number;
  windowsInMatch: number;
  score: { red: number; blue: number };
  simTick: number;
  checkpoint: MarketCheckpoint;
}

/** What the runner saw of the Engine Room's chess game when the market closed (ChessSim state). */
export interface EngineObservation {
  gameNo: number;
  /** Half-moves played in that game. */
  plies: number;
  /** The game's result once it is over ("" while it is being played). */
  result: "" | "1-0" | "0-1" | "1/2-1/2";
  /** The judge engine's evaluation, centipawns from White's side (mates clamped). */
  evalCp: number;
  simTick: number;
  checkpoint: MarketCheckpoint;
}

/** What the runner saw of Higher or Lower when the market closed: the last question it played to a verdict (null: none since it started fresh). */
export interface HiloObservation {
  packNo: number;
  cursor: number;
  lastPlayed: { windowId: number; question: number; outcome: "YES" | "NO" } | null;
  simTick: number;
  checkpoint: MarketCheckpoint;
}

export type MarketObservation = BotballObservation | EngineObservation | HiloObservation;
/** An observation without its checkpoint, as a channel reports it. */
export type LiveObservation = Omit<BotballObservation, "checkpoint"> | Omit<EngineObservation, "checkpoint"> | Omit<HiloObservation, "checkpoint">;

export interface MarketRule {
  id: string;
  channel: ChannelName;
  /** The rule as a reader sees it (stored in every record, and with the market's meta). */
  text: string;
  /** Gets the observation of `channel` (BotballObservation, EngineObservation or HiloObservation). */
  decide(o: MarketObservation): MarketOutcome;
}

/** YES when Blue's score is higher than Red's, NO when lower, VOID on a tie. */
export function blueLeads(score: { red: number; blue: number }): MarketOutcome {
  const { red, blue } = score;
  if (!Number.isSafeInteger(red) || !Number.isSafeInteger(blue) || red < 0 || blue < 0) throw new Error(`bad Botball score ${JSON.stringify(score)}`);
  return blue > red ? "YES" : blue < red ? "NO" : "VOID";
}

export const BLUE_LEADS_AT_END = "botball.blue-leads-at-end.v1";

/** YES when White won or the judge's evaluation favours White, NO for Black, VOID for a draw or a level evaluation. */
export function whiteBetter(o: { result: string; evalCp: number }): MarketOutcome {
  if (o.result === "1-0") return "YES";
  if (o.result === "0-1") return "NO";
  if (o.result === "1/2-1/2") return "VOID";
  if (o.result !== "" || !Number.isFinite(o.evalCp)) throw new Error(`bad chess observation ${JSON.stringify(o)}`);
  return o.evalCp > 0 ? "YES" : o.evalCp < 0 ? "NO" : "VOID";
}
export const WHITE_BETTER_AT_END = "engine-room.white-better-at-end.v1";

/** The outcome of the last Higher or Lower question played to a verdict, VOID when there is none. */
export function lastQuestion(o: { lastPlayed: { outcome: string } | null }): MarketOutcome {
  if (!o.lastPlayed) return "VOID";
  if (o.lastPlayed.outcome !== "YES" && o.lastPlayed.outcome !== "NO") throw new Error(`bad Higher or Lower observation ${JSON.stringify(o.lastPlayed)}`);
  return o.lastPlayed.outcome;
}
export const LAST_QUESTION_YES_AT_END = "hilo.last-question-yes-at-end.v1";

/** Every rule a house market can be given. A rule never changes once used: a new wording is a new id. */
export const MARKET_RULES: Readonly<Record<string, MarketRule>> = {
  [BLUE_LEADS_AT_END]: {
    id: BLUE_LEADS_AT_END,
    channel: "botball",
    text:
      "YES if Blue's score is higher than Red's in the Botball match state at the house runner's first signed Botball checkpoint at or after the market's end time; NO if lower; VOID on a tie.",
    decide: (o) => blueLeads((o as BotballObservation).score),
  },
  [WHITE_BETTER_AT_END]: {
    id: WHITE_BETTER_AT_END,
    channel: "engine-room",
    text:
      "YES if, at the house runner's first signed Engine Room checkpoint at or after the market's end time, the chess game in progress (or the one that just ended) was won by White or the judge engine's evaluation favours White; NO if it favours Black or Black won; VOID on a draw or a level evaluation.",
    decide: (o) => whiteBetter(o as EngineObservation),
  },
  [LAST_QUESTION_YES_AT_END]: {
    id: LAST_QUESTION_YES_AT_END,
    channel: "hilo",
    text:
      "YES if the last Higher or Lower question the house played to a verdict before its first signed checkpoint at or after the market's end time resolved YES; NO if it resolved NO; VOID if it played none since it last started fresh.",
    decide: (o) => lastQuestion(o as HiloObservation),
  },
};

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** HOUSE_MARKET_RULES: "<link>:<ruleId>[,<link>:<ruleId>...]" (empty = no house market is resolved). Throws on a bad entry or an unknown rule. */
export function parseMarketRules(v: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (v ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    const link = i > 0 ? part.slice(0, i).trim() : "";
    const rule = i > 0 ? part.slice(i + 1).trim() : "";
    if (!BASE58.test(link)) throw new Error(`HOUSE_MARKET_RULES: ${part} does not start with a market link address`);
    if (!MARKET_RULES[rule]) throw new Error(`HOUSE_MARKET_RULES: unknown rule ${rule || "(none)"} (known: ${Object.keys(MARKET_RULES).join(", ")})`);
    if (out[link] && out[link] !== rule) throw new Error(`HOUSE_MARKET_RULES: ${link} has two rules`);
    out[link] = rule;
  }
  return out;
}

/**
 * The evidence of one market verdict: a small JSON string (fixed key order) and its sha256, the evidence root signed into settle_feed.
 * Anyone can recompute the root from the string the record publishes, and check the checkpoint against the house's signed checkpoint stream.
 */
export function marketEvidence(a: { link: string; endTs: number; rule: string; outcome: MarketOutcome; obs: MarketObservation; lateVoid?: LateVoid }): { evidence: string; root: Uint8Array } {
  const channel = MARKET_RULES[a.rule]?.channel ?? "botball";
  const late = a.lateVoid ? { lateVoid: { observedOutcome: a.lateVoid.observedOutcome, verdictBound: a.lateVoid.verdictBound, chainNow: a.lateVoid.chainNow } } : {};
  const ck = { windowId: a.obs.checkpoint.windowId, tick: a.obs.checkpoint.tick, stateHash: a.obs.checkpoint.stateHash };
  if (channel === "engine-room") {
    const o = a.obs as EngineObservation;
    const evidence = JSON.stringify({ v: 1, kind: "onair.house-market-verdict", link: a.link, endTs: a.endTs, rule: a.rule, channel, gameNo: o.gameNo, plies: o.plies, result: o.result, evalCp: o.evalCp, tick: o.simTick, checkpoint: ck, outcome: a.outcome, ...late });
    return { evidence, root: new Uint8Array(createHash("sha256").update(evidence, "utf8").digest()) };
  }
  if (channel === "hilo") {
    const o = a.obs as HiloObservation;
    const last = o.lastPlayed ? { windowId: o.lastPlayed.windowId, question: o.lastPlayed.question, outcome: o.lastPlayed.outcome } : null;
    const evidence = JSON.stringify({ v: 1, kind: "onair.house-market-verdict", link: a.link, endTs: a.endTs, rule: a.rule, channel, packNo: o.packNo, cursor: o.cursor, lastPlayed: last, tick: o.simTick, checkpoint: ck, outcome: a.outcome, ...late });
    return { evidence, root: new Uint8Array(createHash("sha256").update(evidence, "utf8").digest()) };
  }
  const o = a.obs as BotballObservation;
  const evidence = JSON.stringify({
    v: 1,
    kind: "onair.house-market-verdict",
    link: a.link,
    endTs: a.endTs,
    rule: a.rule,
    channel: "botball",
    matchNo: o.matchNo,
    score: { red: o.score.red, blue: o.score.blue },
    tick: o.simTick,
    checkpoint: { windowId: o.checkpoint.windowId, tick: o.checkpoint.tick, stateHash: o.checkpoint.stateHash },
    outcome: a.outcome,
    ...(a.lateVoid ? { lateVoid: { observedOutcome: a.lateVoid.observedOutcome, verdictBound: a.lateVoid.verdictBound, chainNow: a.lateVoid.chainNow } } : {}),
  });
  return { evidence, root: new Uint8Array(createHash("sha256").update(evidence, "utf8").digest()) };
}

/**
 * A YES / NO observation whose verdict could not land within ProofConfig's market verdict bound (the runner was down, the RPC failed): the
 * program refuses a late YES / NO (VerdictTooLate) but takes a VOID at any time, so the market is voided at once (holders refunded at 0.5)
 * instead of waiting 2 days for the keeper's void_stale.
 */
export interface LateVoid {
  observedOutcome: Exclude<MarketOutcome, "VOID">;
  /** end_ts + market_verdict_secs: the last second a YES / NO verdict could be written. */
  verdictBound: number;
  /** The chain clock when the runner switched to VOID. */
  chainNow: number;
  note: string;
}

/** onair_markets MarketLink.status. */
const LINK_OPEN = 0;

/** A MarketLink of the house creator, as the resolver needs it. */
export interface HouseMarket {
  link: string;
  stream: string;
  endTs: number;
  mode: number;
  status: number;
  isHouse: boolean;
}

/** The chain side (SolanaHouseChain implements it; tests fake it). */
export interface MarketChain {
  /** The house creator's MarketLinks (one getProgramAccounts). */
  houseMarkets(): Promise<HouseMarket[]>;
  /** The verdict written for `link` under the house creator, or null when none exists. */
  marketVerdict(link: string): Promise<{ outcome: number; status: number } | null>;
  /** The chain clock (unix s) and ProofConfig's market verdict bound (s after end_ts a YES / NO verdict may still be written). */
  marketTiming(): Promise<{ nowSec: number; verdictSecs: number }>;
  /** Signs and sends settle_feed (grade F); resolves with the signature once it confirmed. */
  settleMarket(a: { link: string; mode: number; outcome: MarketOutcome; evidenceRoot: Uint8Array }): Promise<string>;
  /** A reason not to send now (the house keeper is out of SOL), or null. */
  marketBlock?(): string | null;
}

/**
 * One house market's resolution record (DATA_DIR/markets/<link>.json, served publicly).
 *   observed  the observation is fixed; the verdict is not on chain yet (sends are retried)
 *   landed    our verdict is on chain (sent now, or found on chain after a send that errored or a restart)
 *   other     a verdict with another outcome was already on chain (never overwritten; logged)
 *   expired   (older records only) the bound passed and nothing was written. Now a late YES / NO turns into a VOID verdict instead:
 *             `outcome` becomes VOID, `lateVoid` keeps the observed outcome and says why, and `evidence` is rewritten once to match
 *   closed    the market was no longer OPEN and had no verdict
 */
export interface MarketRecord {
  v: 1;
  link: string;
  stream: string;
  channel: ChannelName;
  mode: number;
  endTs: number;
  rule: { id: string; text: string };
  observedAt: number;
  observation: MarketObservation;
  /** The outcome the verdict carries (VOID when `lateVoid` is set; the observed YES / NO is then in lateVoid.observedOutcome). */
  outcome: MarketOutcome;
  lateVoid?: LateVoid;
  evidence: string;
  evidenceRoot: string;
  state: "observed" | "landed" | "other" | "expired" | "closed";
  signature?: string;
  attempts: number;
  lastError?: string;
  nextTryAt?: number;
  doneAt?: number;
}

export interface MarketResolverOptions {
  chain: MarketChain;
  store: DiskStore;
  clock: Clock;
  /** link -> rule id (HOUSE_MARKET_RULES). */
  rules: Record<string, string>;
  /** The house stream of each channel (HOUSE_STREAMS): a market on any other stream is never touched. */
  houseStreams: Partial<Record<ChannelName, string>>;
  /** The channel's live state when its checkpoint was signed; null when the channel does not run here. */
  observe: (channel: ChannelName) => LiveObservation | null;
  log: (m: string) => void;
  /** How often the house's MarketLinks are listed again (default 5 minutes). */
  listEveryMs?: number;
}

const DIR = "markets";
const MAX_BACKOFF_MS = 30 * 60_000;

export class HouseMarketResolver {
  private readonly o: MarketResolverOptions;
  private readonly listEveryMs: number;
  /** Ended or open house markets with a rule, by link (from the last listing). */
  private markets = new Map<string, HouseMarket & { channel: ChannelName; rule: string }>();
  private listedAt = -Infinity;
  private records = new Map<string, MarketRecord>();
  private warned = new Set<string>();
  private running = false;
  lastError: string | null = null;

  constructor(o: MarketResolverOptions) {
    this.o = o;
    this.listEveryMs = o.listEveryMs ?? 300_000;
    for (const f of o.store.list(DIR)) {
      const m = /^([1-9A-HJ-NP-Za-km-z]{32,44})\.json$/.exec(f);
      if (!m) continue;
      try {
        const r = o.store.readJson<MarketRecord>(`${DIR}/${f}`);
        if (r && r.link === m[1]) this.records.set(r.link, r);
      } catch (e) {
        o.log(`[markets] unreadable record ${f}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  record(link: string): MarketRecord | undefined {
    return this.records.get(link);
  }

  private channelOf(stream: string): ChannelName | null {
    for (const [ch, s] of Object.entries(this.o.houseStreams) as [ChannelName, string][]) if (s === stream) return ch;
    return null;
  }

  private save(r: MarketRecord): void {
    this.records.set(r.link, r);
    this.o.store.writeJson(`${DIR}/${r.link}.json`, r);
  }

  /** Lists the house's MarketLinks again when the last listing is older than listEveryMs (or `force`). */
  async refresh(force = false): Promise<void> {
    const now = this.o.clock.now();
    if (!force && now - this.listedAt < this.listEveryMs) return;
    const all = await this.o.chain.houseMarkets();
    this.listedAt = now;
    const next = new Map<string, HouseMarket & { channel: ChannelName; rule: string }>();
    for (const m of all) {
      const channel = this.channelOf(m.stream);
      if (!m.isHouse || !channel) continue; // not on a house stream: never ours to decide
      const rule = this.o.rules[m.link];
      if (!rule) {
        if (!this.warned.has(m.link)) {
          this.warned.add(m.link);
          this.o.log(`[markets] house market ${m.link} on ${channel} has no rule in HOUSE_MARKET_RULES: left alone (it voids as stale without a verdict)`);
        }
        continue;
      }
      if (MARKET_RULES[rule]!.channel !== channel) {
        if (!this.warned.has(m.link)) {
          this.warned.add(m.link);
          this.o.log(`[markets] house market ${m.link} is on ${channel} but its rule ${rule} reads ${MARKET_RULES[rule]!.channel}: left alone`);
        }
        continue;
      }
      next.set(m.link, { ...m, channel, rule });
    }
    this.markets = next;
  }

  /**
   * A signed checkpoint of `channel` (called from the runner's feed events, so the observation is taken at the very tick that checkpoint
   * signs): every listed OPEN market of that channel whose end_ts has passed and that has no record yet gets its observation fixed now.
   */
  onCheckpoint(channel: ChannelName, ck: MarketCheckpoint): void {
    const now = this.o.clock.now();
    for (const m of this.markets.values()) {
      if (m.channel !== channel || m.status !== LINK_OPEN || this.records.has(m.link) || now < m.endTs * 1000) continue;
      const live = this.o.observe(channel);
      if (!live) return;
      const rule = MARKET_RULES[m.rule]!;
      const obs = { ...structuredClone(live), checkpoint: { ...ck } } as MarketObservation;
      const outcome = rule.decide(obs);
      const { evidence, root } = marketEvidence({ link: m.link, endTs: m.endTs, rule: rule.id, outcome, obs });
      this.save({
        v: 1, link: m.link, stream: m.stream, channel, mode: m.mode, endTs: m.endTs, rule: { id: rule.id, text: rule.text },
        observedAt: now, observation: obs, outcome, evidence, evidenceRoot: bytesToHex(root), state: "observed", attempts: 0,
      });
      this.o.log(`[markets] ${m.link} closed at ${m.endTs}: ${describe(channel, obs)} at tick ${obs.simTick} (checkpoint #${obs.checkpoint.windowId} tick ${obs.checkpoint.tick}) -> ${outcome} under ${rule.id}`);
    }
  }

  /** One pass (every minute): list when due, then write the verdict of every observed market that has none yet. Never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.refresh();
      let timing: { nowSec: number; verdictSecs: number } | null = null;
      for (const r of [...this.records.values()]) {
        if (r.state !== "observed") continue;
        if (r.nextTryAt && this.o.clock.now() < r.nextTryAt) continue;
        timing ??= await this.o.chain.marketTiming();
        await this.settleOne(r, timing);
      }
      this.lastError = null;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.o.log(`[markets] pass failed: ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }

  private async settleOne(r: MarketRecord, t: { nowSec: number; verdictSecs: number }): Promise<void> {
    if (t.nowSec < r.endTs) return; // the chain clock lags ours: SubjectNotReady until it reaches end_ts
    const done = (state: MarketRecord["state"], extra: Partial<MarketRecord> = {}) => this.save({ ...r, ...extra, state, doneAt: this.o.clock.now() });
    const existing = await this.o.chain.marketVerdict(r.link);
    if (existing) {
      if (existing.outcome === MARKET_OUTCOME_CODE[r.outcome]) return done("landed");
      this.o.log(`[markets] ${r.link} already has a verdict with outcome ${existing.outcome} (ours: ${r.outcome}); not overwritten`);
      return done("other");
    }
    const listed = this.markets.get(r.link);
    if (listed && listed.status !== LINK_OPEN) {
      this.o.log(`[markets] ${r.link} is no longer open (status ${listed.status}) and has no verdict; nothing to write`);
      return done("closed");
    }
    if (r.outcome !== "VOID" && t.nowSec > r.endTs + t.verdictSecs) {
      // Too late for YES / NO (VerdictTooLate): void the market now. Saved before the send, so a retry or a restart sends the same VOID.
      const observedOutcome = r.outcome;
      const lateVoid: LateVoid = {
        observedOutcome, verdictBound: r.endTs + t.verdictSecs, chainNow: t.nowSec,
        note: `The observation (${observedOutcome}) could not be written before the market verdict bound (end + ${t.verdictSecs} s), so the market was voided: YES and NO holders are refunded at 0.5.`,
      };
      const { evidence, root } = marketEvidence({ link: r.link, endTs: r.endTs, rule: r.rule.id, outcome: "VOID", obs: r.observation, lateVoid });
      r = { ...r, outcome: "VOID", lateVoid, evidence, evidenceRoot: bytesToHex(root), attempts: 0, nextTryAt: undefined, lastError: undefined };
      this.save(r);
      this.o.log(`[markets] ${r.link}: too late for ${observedOutcome} (bound ${lateVoid.verdictBound}, chain ${t.nowSec}); writing VOID instead (refunds at 0.5)`);
    }
    const block = this.o.chain.marketBlock?.();
    if (block) {
      this.o.log(`[markets] ${r.link}: verdict held (${block}); retried next pass`);
      return;
    }
    try {
      const signature = await this.o.chain.settleMarket({ link: r.link, mode: r.mode, outcome: r.outcome, evidenceRoot: hexBytes(r.evidenceRoot) });
      this.o.log(`[markets] verdict ${r.outcome} for ${r.link} (grade F, root ${r.evidenceRoot.slice(0, 12)}…) ${signature}`);
      done("landed", { signature, attempts: r.attempts + 1 });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const attempts = r.attempts + 1;
      // A send that errored may still have landed: the next pass reads the verdict PDA before sending again.
      const nextTryAt = this.o.clock.now() + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (attempts - 1));
      this.save({ ...r, attempts, lastError: msg.slice(0, 300), nextTryAt });
      this.o.log(`[markets] verdict for ${r.link} failed (try ${attempts}): ${msg.slice(0, 200)}`);
    }
  }

  /** For /status. */
  status(): { rules: Record<string, string>; listedAt: number | null; lastError: string | null; markets: { link: string; endTs: number; rule: string; state: string; outcome?: MarketOutcome; signature?: string }[] } {
    const out = new Map<string, { link: string; endTs: number; rule: string; state: string; outcome?: MarketOutcome; signature?: string }>();
    for (const m of this.markets.values()) out.set(m.link, { link: m.link, endTs: m.endTs, rule: m.rule, state: m.status === LINK_OPEN ? "waiting" : "not open" });
    for (const r of this.records.values()) out.set(r.link, { link: r.link, endTs: r.endTs, rule: r.rule.id, state: r.state, outcome: r.outcome, ...(r.signature ? { signature: r.signature } : {}) });
    return { rules: { ...this.o.rules }, listedAt: Number.isFinite(this.listedAt) ? this.listedAt : null, lastError: this.lastError, markets: [...out.values()] };
  }
}

function describe(channel: ChannelName, obs: MarketObservation): string {
  if (channel === "engine-room") { const o = obs as EngineObservation; return `Engine Room game ${o.gameNo} after ${o.plies} plies, ${o.result || `eval ${o.evalCp} cp`}`; }
  if (channel === "hilo") { const o = obs as HiloObservation; return `Higher or Lower last question ${o.lastPlayed ? `#${o.lastPlayed.question} (window ${o.lastPlayed.windowId}) ${o.lastPlayed.outcome}` : "none"}`; }
  const o = obs as BotballObservation;
  return `Botball match ${o.matchNo} Red ${o.score.red} Blue ${o.score.blue}`;
}

function hexBytes(h: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("bad evidence root");
  return Uint8Array.from(Buffer.from(h, "hex"));
}
