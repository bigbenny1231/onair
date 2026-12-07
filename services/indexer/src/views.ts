/**
 * Contract shapes (src/data/types.ts) computed from indexed accounts and events at request time.
 * Amounts are SOL-equivalent as the front end shows them: Play points / 1e6 / 100, Real lamports / 1e9.
 * Ids are on-chain addresses (stream, call, ride, market link, perp market, coin mint, vault).
 * Text the chain does not hold (titles, question text, coin pitch) comes from offchain_meta.
 */
import { parseFeedEvent, verifyFeedSig } from "./feed-score.ts";
import type { AccountRow, Db, EventRow, Json } from "./db.ts";
import { CHANGE_TOLERANCE_S, DAY_S, coinChange } from "./coin-stats.ts";

export type Mode = "play" | "real";
export type Side = "YES" | "NO";

const MODES: Mode[] = ["play", "real"];
const DEFAULT_KEY = "11111111111111111111111111111111";
const VERDICT_STATUS = ["pending", "provisional", "final", "disputed", "overturned"] as const;
const MARKET_STATUS_NAMES = ["open", "resolved", "void", "collected"] as const;
/** onair_markets VOID_REFUND_SECS: a void market refunds YES / NO for 7 days from max(end_ts, void_at). */
const VOID_REFUND_SECS = 7 * 24 * 3600;
const GRADES = ["F", "C", "R", "M"] as const;
/** The grade a creator stream with none on file is shown with, from its category (the app's Studio rule): game shows C, gaming F, the rest M. */
const creatorGrade = (category: string): string => (category === "Game Shows" ? "C" : category === "Gaming" ? "F" : "M");
const VAULT_NAMES = ["Sentinel", "Oracle", "Tempo", "Herald"] as const;
const VAULT_TAGLINES = ["Seeds both sides of new calls", "Liquidity for segment markets", "Counterparty for turbo perps", "Holder funds and fee sweeps"];
const ACTIONS = ["transfer", "unpause", "mark_nav", "set_allowance"];
/** App ids of the four vault kinds (src/data/fixtures.ts vaults). */
export const VAULT_IDS = ["sentinel", "oracle", "tempo", "herald"] as const;

/** Maps the app's ids to on-chain accounts, one per mode where the thing exists in that mode. */
export type PerMode = { play?: string; real?: string };
export interface Catalog {
  streams: ({ id: string } & PerMode)[];
  markets: ({ id: string } & PerMode)[];
  perps: ({ sym: string } & PerMode)[];
  coins: ({ sym: string } & PerMode)[];
  vaults: { id: string; kind: number }[];
}

/* ---------------- units and small helpers ---------------- */

export function sol(base: unknown, mode: number): number {
  const v = Number(base ?? 0);
  return mode === 0 ? v / 1e6 / 100 : v / 1e9;
}
const n = (v: unknown) => Number(v ?? 0);
const ms = (s: unknown) => n(s) * 1000;
const side = (o: unknown): Side | undefined => (n(o) === 1 ? "YES" : n(o) === 2 ? "NO" : undefined);
export function utf8Hex(hex: string): string {
  return Buffer.from(hex, "hex").toString("utf8").replace(/\0+$/, "");
}
export function closesIn(endMs: number, now: number): string {
  const s = Math.max(0, Math.round((endMs - now) / 1000));
  if (s === 0) return "closed";
  if (s < 3600) return `${Math.ceil(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/* ---------------- pure shapes ---------------- */

/** The median gap (whole seconds) between the last `window` + 1 mark samples, or null with fewer than three samples. */
export function markCadenceSecs(series: { time: number }[], window = 20): number | null {
  const pts = series.slice(-(window + 1));
  const gaps: number[] = [];
  for (let i = 1; i < pts.length; i++) { const g = pts[i]!.time - pts[i - 1]!.time; if (g > 0) gaps.push(g); }
  if (gaps.length < 2) return null;
  gaps.sort((a, b) => a - b);
  const mid = gaps.length >> 1;
  return Math.round(gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2);
}

/** A coin_stats row (src/coin-stats.ts) with its 24 h reference sample. */
export interface CoinStatsRow {
  mint: string; holders: number | null; top: unknown[] | null; holders_at: number | null;
  price: number | null; price_at: number | null; start_price: number | null; launched_at: number | null; migrated: boolean;
  ref?: { at: number; price: number } | null; now?: number;
}

/** A stored holder count older than this (s) is stale: served as unknown (or the meta numbers), never as current. */
export const HOLDERS_FRESH_S = 3600;

/**
 * A coin row's holders, top holders, price and change. Holders and top holders: the chain count (holdersSource "chain"), else
 * numbers an admin published in meta ("meta"), else null (unknown; 0 is a real count). A chain count older than
 * HOLDERS_FRESH_S (the loop has not managed to read the coin for an hour) is not served as current. change24h is a percent: against the
 * price ~24 h ago (changeBasis "24h") or, for a coin younger than 24 h, since launch ("since_launch"); null when unknown.
 */
export function coinFigures(st: CoinStatsRow | undefined, m: Json | undefined): Json {
  const out: Json = {};
  const nowS = st?.now ?? Math.floor(Date.now() / 1000);
  const fresh = !!st && st.holders != null && st.holders_at != null && nowS - Number(st.holders_at) <= HOLDERS_FRESH_S;
  if (st && fresh) Object.assign(out, { holders: Number(st.holders), holdersSource: "chain", holdersAt: n(st.holders_at) * 1000, topHolders: Array.isArray(st.top) ? st.top : [] });
  else if (typeof m?.holders === "number") Object.assign(out, { holders: m.holders, holdersSource: "meta", topHolders: (m.topHolders as unknown[]) ?? [] });
  else Object.assign(out, { holders: null, topHolders: (m?.topHolders as unknown[]) ?? [] });
  const ch = st ? coinChange({ price: st.price == null ? null : Number(st.price), priceAt: st.price_at == null ? null : Number(st.price_at), startPrice: st.start_price == null ? null : Number(st.start_price), launchedAt: st.launched_at == null ? null : Number(st.launched_at), migrated: !!st.migrated }, st.ref ?? null, nowS) : null;
  if (ch) Object.assign(out, { change24h: +(ch.change * 100).toFixed(2), changeBasis: ch.basis, changeSince: ch.since * 1000 });
  else if (typeof m?.change24h === "number") Object.assign(out, { change24h: m.change24h, changeBasis: "24h" });
  else out.change24h = null;
  if (st && st.price != null && !st.migrated) Object.assign(out, { price: Number(st.price), priceAt: n(st.price_at) * 1000 });
  return out;
}

/** onair_calls HOUSE_VOID window (20 calls), cap (3 no-reveal voids) and cool-off (3600 s after the last void). */
const HOUSE_VOID_MASK = 0xfffff;
const HOUSE_VOID_CAP = 3;
const HOUSE_VOID_COOLOFF_SECS = 3600;
function popcount(x: number): number {
  let c = 0;
  for (let v = x >>> 0; v; v &= v - 1) c++;
  return c;
}
/** Unix seconds until which the stream refuses new calls (HouseVoidRate), or null when its void gate is not shut. */
/** The symbol a Coin account carries on chain (onair_coins `symbol`, up to 10 bytes; may be a string or hex bytes). */
export function coinSymbol(d: Json): string {
  const v = d.symbol;
  if (typeof v !== "string") return "";
  return (/^([0-9a-f]{2})+$/i.test(v) && v.length > 10 ? utf8Hex(v) : v).trim();
}
export function voidGateUntil(d: Json): number | null {
  return popcount(n(d.void_bits) & HOUSE_VOID_MASK) >= HOUSE_VOID_CAP ? n(d.last_void_at) + HOUSE_VOID_COOLOFF_SECS : null;
}

export type CallStatus = "open" | "closed" | "watch" | "resolving" | "resolved";

export function callStatus(c: Json, nowMs: number): CallStatus {
  const phase = n(c.phase);
  if (phase === 2 || phase === 3) return "resolved";
  if (phase === 0) return nowMs < ms(c.lock_at) ? "open" : "closed";
  const ws = ms(c.watch_starts_at);
  if (ws && nowMs < ws) return "closed";
  if (nowMs < ms(c.watch_ends_at)) return "watch";
  return "resolving";
}

export type VoidReasonShown = "no_callers" | "no_winners";

export interface LiveCall {
  id: string; streamId: string; question: string; opensAt: number; closesAt: number; lockAt: number; watchAt: number; watchEndsAt: number;
  yesPool: number; noPool: number; status: CallStatus; outcome?: Side; voided?: boolean; history: Side[]; drandRound?: number;
  /** A call voided because nobody called (or nobody called the winning side) still had a signed verdict: its side. Stakes were refunded. */
  result?: Side; voidReason?: VoidReasonShown;
}

/** onair_calls void_reason NO_CALLERS (2) and NO_WINNERS (3): the verdict was real, the pools just could not pay it out. */
const VOID_NO_CALLERS = 2;
const VOID_NO_WINNERS = 3;

/** Whether a call is VOIDED for want of callers (or of winners), so a signed YES / NO verdict for it is still its result. */
export function voidedForCallers(c: Json): boolean {
  const reason = n(c.void_reason);
  return n(c.phase) === 3 && (reason === VOID_NO_CALLERS || reason === VOID_NO_WINNERS);
}

/**
 * The real result of a call voided for want of callers (or winners): the side of its signed verdict (`verdictOutcome`,
 * onair_proof 1 YES / 2 NO / 3 VOID) and why it refunded. Null for any other call, and for a VOID or missing verdict.
 */
export function voidResult(c: Json, verdictOutcome: unknown): { result: Side; voidReason: VoidReasonShown } | null {
  if (!voidedForCallers(c)) return null;
  const s = side(verdictOutcome);
  if (!s) return null;
  return { result: s, voidReason: n(c.void_reason) === VOID_NO_CALLERS ? "no_callers" : "no_winners" };
}

export function liveCall(row: AccountRow, mode: number, question: string, history: Side[], nowMs: number, verdictOutcome?: unknown): LiveCall {
  const c = row.data;
  const lockAt = ms(c.lock_at);
  const out: LiveCall = {
    id: row.address,
    streamId: String(c.stream),
    question,
    opensAt: ms(c.opened_at),
    closesAt: lockAt,
    lockAt,
    watchAt: ms(c.watch_starts_at) || lockAt,
    watchEndsAt: ms(c.watch_ends_at),
    yesPool: sol(c.yes_pool, mode),
    noPool: sol(c.no_pool, mode),
    status: callStatus(c, nowMs),
    history,
  };
  if (n(c.phase) === 2) out.outcome = side(c.outcome);
  if (n(c.phase) === 3) {
    out.voided = true;
    const vr = voidResult(c, verdictOutcome);
    if (vr) Object.assign(out, vr);
  }
  if (n(c.drand_round) > 0) out.drandRound = n(c.drand_round);
  return out;
}

/** What a winning stake pays at settled pools: stake + stake * (losing - fee) / winning. */
export function payoutFor(stake: number, winning: number, losing: number, fee: number): number {
  if (winning <= 0) return stake;
  return stake + (stake * Math.max(0, losing - fee)) / winning;
}

/* ---------------- request-time views over the database ---------------- */

/** offchain_meta kind that holds the creator's signed scoreboard per call (written by POST /v1/feed-values). */
export const FEED_VALUE_KIND = "feed_value";

/**
 * The scoreboard a stored feed value claims, only when its signature verifies under `feedKey` (the key that signed the call's
 * on-chain settle) and the event it comes from is not later than the settle (`settledAtS`, unix s, with 60 s of clock slack) and not earlier than the call's
 * opening (`openedAtS`, 5 s of slack; 0 = unknown, no lower bound).
 */
export function verifiedFeed(v: Json | undefined, feedKey: string | undefined, settledAtS: number, openedAtS = 0): Json | null {
  if (!v || !feedKey) return null;
  const message = String(v.message ?? "");
  const parsed = parseFeedEvent(message);
  if (!parsed || !verifyFeedSig(feedKey, message, String(v.signature ?? ""))) return null;
  if (settledAtS > 0 && parsed.atMs > (settledAtS + 60) * 1000) return null;
  // and not from before the call was opened (the previous match's final): 5 s of clock slack between the Bridge's clock and the chain's
  if (openedAtS > 0 && parsed.atMs < (openedAtS - 5) * 1000) return null;
  return { home: parsed.home, away: parsed.away, label: parsed.label, game: parsed.game, kind: parsed.kind, seq: parsed.seq, atMs: parsed.atMs, abandoned: parsed.abandoned, message, signature: String(v.signature), feedKey };
}

/** A call position rebuilt from events (see Views.closedCallRows). Amounts are raw u64 decimal strings. */
export interface ClosedCallRow {
  owner: string; call: string; yes: string; no: string; at: number | null; outcome: number | null; winning: string | null; losing: string | null; fee: string | null;
  settled_at: number | null; voided: boolean; claimed: string | null; stream: string | null; idx: string | null; mode: number;
}

/** Stake, winning stake and payout of a closed row (what the claim paid, else what the settled pools owe). */
export function closedOutcome(r: ClosedCallRow): { stake: number; won: number; payout: number } {
  const yes = n(r.yes), no = n(r.no), stake = yes + no;
  if (r.voided && r.outcome == null) return { stake, won: 0, payout: stake };
  const won = n(r.outcome) === 1 ? yes : no;
  const payout = won > 0 ? (r.claimed != null ? n(r.claimed) : payoutFor(won, n(r.winning), n(r.losing), n(r.fee))) : 0;
  return { stake, won, payout };
}

export class Views {
  readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  private async byAddress(addrs: string[]): Promise<Map<string, AccountRow>> {
    if (!addrs.length) return new Map();
    const rows = await this.db.q<AccountRow>("SELECT address, program, name, data, lamports, slot FROM accounts WHERE address = ANY($1)", [[...new Set(addrs)]]);
    return new Map(rows.map((r) => [r.address, r]));
  }

  private async questionText(hashes: string[]): Promise<Map<string, string>> {
    const m = await this.db.meta("question", hashes);
    return new Map([...m].map(([k, v]) => [k, String(v.text ?? "")]));
  }

  private async streamMode(stream: string): Promise<number> {
    const s = await this.db.account(stream);
    return n(s?.data.mode);
  }

  /* ---- creators and streams ---- */

  async creators(): Promise<Json[]> {
    const [rows, cfg, meta] = await Promise.all([this.db.accountsByName("Creator"), this.db.accountsByName("Config"), this.db.meta("creator")]);
    const capBps = n(cfg[0]?.data.exposure_cap_bps ?? 8000);
    return rows.map((r) => this.creatorShape(r, capBps, meta.get(r.address)));
  }

  async creator(id: string): Promise<Json | null> {
    const r = await this.db.account(id);
    if (!r || r.name !== "Creator") return null;
    const cfg = await this.db.accountsByName("Config");
    return this.creatorShape(r, n(cfg[0]?.data.exposure_cap_bps ?? 8000), (await this.db.meta("creator", [id])).get(id));
  }

  private creatorShape(r: AccountRow, capBps: number, m: Json | undefined): Json {
    const d = r.data;
    const bond = (d.bond as string[]).reduce((s, v, i) => s + sol(v, i), 0);
    const exposure = (d.exposure as string[]).reduce((s, v, i) => s + sol(v, i), 0);
    return {
      id: r.address,
      name: (m?.name as string) ?? (d.is_house ? "Onair House" : short(String(d.authority))),
      handle: typeof m?.handle === "string" && m.handle ? (m.handle.startsWith("@") ? m.handle : `@${m.handle}`) : `@${String(d.authority).slice(0, 6).toLowerCase()}`,
      ...(typeof m?.avatar === "string" && m.avatar ? { avatar: m.avatar } : {}),
      hue: (m?.hue as string) ?? String(parseInt(r.address.slice(0, 4), 36) % 360),
      verified: Boolean(m?.verified ?? d.is_house),
      ...(m?.coin ? { coin: m.coin } : {}),
      bond,
      exposure,
      exposureCap: (bond * capBps) / 10_000,
      ...(d.is_house ? { house: true } : {}),
      authority: String(d.authority),
      feedKey: String(d.feed_key),
    };
  }

  async streams(): Promise<Json[]> {
    const rows = await this.db.accountsByName("Stream");
    const meta = await this.db.meta("stream");
    const markets = await this.db.q<{ s: string; c: number }>("SELECT data->>'stream' AS s, count(*)::int AS c FROM accounts WHERE name = 'MarketLink' AND (data->>'status')::int = 0 GROUP BY 1");
    const mcount = new Map(markets.map((m) => [m.s, m.c]));
    return rows.map((r) => this.streamShape(r, meta.get(r.address), mcount.get(r.address) ?? 0));
  }

  async stream(id: string): Promise<Json | null> {
    const r = await this.db.account(id);
    if (!r || r.name !== "Stream") return null;
    const m = (await this.db.meta("stream", [id])).get(id);
    const [c] = await this.db.q<{ c: number }>("SELECT count(*)::int AS c FROM accounts WHERE name = 'MarketLink' AND data->>'stream' = $1 AND (data->>'status')::int = 0", [id]);
    return this.streamShape(r, m, c?.c ?? 0);
  }

  private streamShape(r: AccountRow, m: Json | undefined, markets: number): Json {
    const d = r.data;
    const house = Boolean(d.is_house);
    const coin = d.coin_mint && d.coin_mint !== DEFAULT_KEY ? String(d.coin_mint) : undefined;
    return {
      id: r.address,
      title: (m?.title as string) ?? (house ? `House channel ${d.id}` : `Stream ${d.id}`),
      creatorId: String(d.creator),
      category: (m?.category as string) ?? (house ? "Game Shows" : "IRL"),
      kind: house ? "house" : "creator",
      renderer: (m?.renderer as string) ?? (house ? "botball" : "livekit"),
      video: (m?.video as string) ?? "",
      poster: (m?.poster as string) ?? "",
      ...(m?.vertical ? { vertical: true } : {}),
      viewers: n(m?.viewers),
      ...(coin ? { coin } : {}),
      tagline: (m?.tagline as string) ?? "",
      markets,
      segment: (m?.segment as string) ?? `Call ${n(d.next_call)}`,
      // no grade on file: a house channel replays its checkpoints; a creator stream is proven the way its category is (camera streams by Proof of Moment)
      grade: (m?.grade as string) ?? (house ? "R" : creatorGrade((m?.category as string) ?? "IRL")),
      ...(m?.bust ? { bust: m.bust } : {}),
      mode: n(d.mode) === 0 ? "play" : "real",
      voidGateUntil: voidGateUntil(d),
    };
  }

  /* ---- calls ---- */

  /** Outcomes (onair_proof 1 / 2 / 3) of the Verdicts whose subject is one of `callIds`, one batched query. */
  private async verdictOutcomes(calls: AccountRow[]): Promise<Map<string, number>> {
    if (!calls.length) return new Map();
    // Only the stream creator's own verdict counts (onair_calls settles from verdict.creator == stream.creator): any registered creator can
    // post a Verdict PDA for a subject, so one from anyone else must not show as the round's result.
    const creatorOf = new Map<string, string>();
    const streamCreator = new Map<string, string>();
    for (const c of calls) {
      const st = String(c.data.stream);
      if (!streamCreator.has(st)) streamCreator.set(st, String((await this.db.account(st))?.data.creator ?? ""));
      creatorOf.set(c.address, streamCreator.get(st)!);
    }
    const rows = await this.db.accountsByName("Verdict", "AND data->>'subject' = ANY($2)", [[...creatorOf.keys()]]);
    return new Map(rows.filter((v) => { const want = creatorOf.get(String(v.data.subject)); return !!want && String(v.data.creator) === want; }).map((v) => [String(v.data.subject), n(v.data.outcome)]));
  }

  /**
   * Results of the stream's last settled calls, oldest first. A call voided because nobody called (or nobody called the winning
   * side) counts with its signed verdict's side: the round had a result, only the stakes were refunded.
   */
  private async history(stream: string, limit = 10): Promise<Side[]> {
    // Voided calls whose verdict turns out VOID (or missing) drop out after the lookup, so read some extra.
    const rows = await this.db.accountsByName(
      "Call",
      "AND data->>'stream' = $2 AND ((data->>'phase')::int = 2 OR ((data->>'phase')::int = 3 AND (data->>'void_reason')::int IN (2, 3))) ORDER BY (data->>'index')::bigint DESC LIMIT $3",
      [stream, limit * 2],
    );
    const verdicts = await this.verdictOutcomes(rows.filter((r) => voidedForCallers(r.data)));
    const out: Side[] = [];
    for (const r of rows) {
      const s = n(r.data.phase) === 2 ? side(r.data.outcome) : voidResult(r.data, verdicts.get(r.address))?.result;
      if (s) out.push(s);
      if (out.length >= limit) break;
    }
    return out.reverse();
  }

  private async callShapes(rows: AccountRow[], nowMs: number, withHistory = true): Promise<LiveCall[]> {
    const qs = await this.questionText(rows.map((r) => String(r.data.question_hash)));
    const verdicts = await this.verdictOutcomes(rows.filter((r) => voidedForCallers(r.data)));
    const modes = new Map<string, number>();
    const hist = new Map<string, Side[]>();
    const out: LiveCall[] = [];
    for (const r of rows) {
      const s = String(r.data.stream);
      if (!modes.has(s)) modes.set(s, await this.streamMode(s));
      if (withHistory && !hist.has(s)) hist.set(s, await this.history(s));
      out.push(liveCall(r, modes.get(s)!, qs.get(String(r.data.question_hash)) || `Call #${r.data.index}`, hist.get(s) ?? [], nowMs, verdicts.get(r.address)));
    }
    return out;
  }

  /**
   * Calls on a creator's own (non-house) streams that a Bridge may still judge: OPEN or LOCKED, with the on-chain
   * subject, mode and watch window, plus the template and params when the operator published them with the question
   * text (`POST /v1/admin/meta` kind "question": `{ text, template, params? }`). The relay forwards these to the
   * connected Bridge as `call` frames (docs/build/BRIDGE_FEED.md). Windows ended more than 10 minutes ago are left out.
   */
  async bridgeCalls(creatorId: string, nowMs = Date.now()): Promise<Json[]> {
    const streams = await this.db.accountsByName("Stream", "AND data->>'creator' = $2 AND NOT (data->>'is_house')::boolean", [creatorId]);
    const out: Json[] = [];
    for (const st of streams) {
      const calls = await this.db.accountsByName("Call", "AND data->>'stream' = $2 AND (data->>'phase')::int IN (0, 1) ORDER BY (data->>'index')::bigint DESC LIMIT 20", [st.address]);
      if (!calls.length) continue;
      const hashes = calls.map((c) => String(c.data.question_hash));
      const meta = await this.db.meta("question", hashes);
      // The creator's own template/params, published per (stream, hash) (POST /v1/questions): another creator's call
      // with the same hash on another stream cannot change them. Operator-published ones (admin meta, keyed by hash
      // alone) are the fallback.
      const own = await this.db.meta("qmeta", hashes.map((h) => `${st.address}:${h}`));
      for (const c of calls) {
        const watchEndsAt = ms(c.data.watch_ends_at);
        if (watchEndsAt < nowMs - 600_000) continue;
        const h = String(c.data.question_hash);
        const m = { ...(meta.get(h) ?? {}), ...(own.get(`${st.address}:${h}`) ?? {}) } as Json;
        out.push({
          subject: c.address,
          streamId: st.address,
          mode: n(st.data.mode),
          questionHash: String(c.data.question_hash),
          ...(typeof m?.text === "string" ? { question: m.text } : {}),
          ...(typeof m?.template === "string" ? { template: m.template } : {}),
          ...(m?.params && typeof m.params === "object" ? { params: m.params } : {}),
          watchAt: ms(c.data.watch_starts_at) || ms(c.data.lock_at),
          watchEndsAt,
        });
      }
    }
    return out;
  }

  /** The stream's current call: its newest. */
  async currentCall(stream: string, nowMs = Date.now()): Promise<LiveCall | null> {
    const rows = await this.db.accountsByName("Call", "AND data->>'stream' = $2 ORDER BY (data->>'index')::bigint DESC LIMIT 1", [stream]);
    return rows[0] ? (await this.callShapes(rows, nowMs))[0]! : null;
  }

  async call(id: string, nowMs = Date.now()): Promise<LiveCall | null> {
    const r = await this.db.account(id);
    return r && r.name === "Call" ? (await this.callShapes([r], nowMs))[0]! : null;
  }

  async callHistory(stream: string, limit = 50, nowMs = Date.now()): Promise<LiveCall[]> {
    const rows = await this.db.accountsByName("Call", "AND data->>'stream' = $2 ORDER BY (data->>'index')::bigint DESC LIMIT $3", [stream, Math.min(500, limit)]);
    return this.callShapes(rows, nowMs, false);
  }

  /* ---- rides ---- */

  async rides(stream?: string, nowMs = Date.now()): Promise<Json[]> {
    const rows = stream
      ? await this.db.accountsByName("RideRound", "AND data->>'stream' = $2 ORDER BY (data->>'id')::bigint DESC LIMIT 1", [stream])
      : await this.db.accountsByName("RideRound", "AND (data->>'status')::int = 0");
    const out: Json[] = [];
    for (const r of rows) out.push(await this.rideShape(r, nowMs));
    return out;
  }

  private async rideShape(r: AccountRow, nowMs: number): Promise<Json> {
    const d = r.data;
    const mode = await this.streamMode(String(d.stream));
    const rung = d.rung_call && d.rung_call !== DEFAULT_KEY ? await this.db.account(String(d.rung_call)) : null;
    const survive = n(d.survive_side);
    const yes = n(rung?.data.yes_pool);
    const no = n(rung?.data.no_pool);
    const survivePool = sol(survive === 1 ? yes : no, mode);
    const bustPool = sol(survive === 1 ? no : yes, mode);
    const evs = await this.db.events("name = ANY($1) AND data->>'ride' = $2", [["RideStepped", "RideBusted"], r.address], 200);
    const history = evs.reverse().map((e, i) => ({
      rung: i + 1,
      step: e.name === "RideStepped" ? n(e.data.new_index) / Math.max(1, n(e.data.old_index)) : 0,
      survived: e.name === "RideStepped",
      callId: String(e.data.call),
    }));
    const st = n(d.status);
    let phase = "boarding";
    if (st === 1) phase = "bust";
    else if (rung) {
      const cs = callStatus(rung.data, nowMs);
      phase = cs === "closed" ? "locked" : cs === "watch" ? "watch" : cs === "resolving" ? "verdict" : "boarding";
    }
    const q = (await this.questionText([String(d.question_hash)])).get(String(d.question_hash));
    return {
      id: r.address,
      streamId: String(d.stream),
      question: q || "Survives the next rung?",
      rung: n(d.rungs) + 1,
      index: n(d.index) / 1e9,
      riders: n(d.riders),
      survivePool,
      bustPool,
      phase,
      history,
      nextStep: survivePool > 0 ? payoutFor(survivePool, survivePool, bustPool, bustPool * 0.02) / survivePool : 1,
      callId: rung ? rung.address : "",
      status: st === 0 ? "active" : st === 1 ? "busted" : "ended",
    };
  }

  /* ---- markets and perps ---- */

  async markets(stream?: string, nowMs = Date.now()): Promise<Json[]> {
    const rows = stream ? await this.db.accountsByName("MarketLink", "AND data->>'stream' = $2", [stream]) : await this.db.accountsByName("MarketLink");
    const meta = await this.db.meta("market", rows.map((r) => r.address));
    const vol = await this.db.q<{ link: string; v: string }>(
      "SELECT data->>'link' AS link, sum((data->>'amount')::numeric)::text AS v FROM events WHERE name = 'LiquidityDeposited' GROUP BY 1",
    );
    const vm = new Map(vol.map((x) => [x.link, Number(x.v)]));
    // Wave 1g: VoidRefunded per link (YES / NO handed back at 0.5 each).
    const refunds = await this.db.q<{ link: string; c: number; p: string }>(
      "SELECT data->>'link' AS link, count(*)::int AS c, sum((data->>'payout')::numeric)::text AS p FROM events WHERE name = 'VoidRefunded' GROUP BY 1",
    );
    const rm = new Map(refunds.map((x) => [x.link, x]));
    return rows.map((r) => {
      const d = r.data;
      const m = meta.get(r.address);
      const status = n(d.status);
      const voided = status === 2 || (status === 3 && n(d.outcome) === 3);
      const voidAt = n(d.void_at);
      const rf = rm.get(r.address);
      return {
        id: r.address,
        streamId: String(d.stream),
        question: (m?.question as string) ?? `Segment ${d.segment}`,
        // The rule the market's verdict is decided by (operator meta, e.g. a house market's: devnet/bootstrap.json seeded.market.rule).
        ...(m?.rule && typeof m.rule === "object" ? { rule: m.rule } : {}),
        yes: voided ? 0.5 : n(m?.yes ?? (status === 1 || status === 3 ? (n(d.outcome) === 1 ? 1 : 0) : 0.5)),
        volume: sol(vm.get(r.address) ?? 0, n(d.mode)),
        closesIn: closesIn(ms(d.end_ts), nowMs),
        kind: ["Segment", "Stream", "Season"][n(d.kind)] ?? "Segment",
        resolved: status !== 0,
        status: MARKET_STATUS_NAMES[status] ?? "open",
        ...(voided ? { voided: true, refundEndsAt: (Math.max(n(d.end_ts), voidAt) + VOID_REFUND_SECS) * 1000 } : {}),
        ...(voidAt ? { voidAt: voidAt * 1000 } : {}),
        ...(rf ? { refunds: rf.c, refunded: sol(Number(rf.p), n(d.mode)) } : {}),
      };
    });
  }

  /**
   * A perp's mark history for the chart: the last MarkPoked of every minute over the last 24 h (pokes land every few seconds, so a fixed
   * count of raw samples would cover only minutes), then every sample of the last RAW_MARKS, oldest first. The raw tail also gives the
   * cadence markCadenceSecs reads.
   */
  private async markSeries(perp: string, nowMs: number): Promise<{ time: number; value: number }[]> {
    const RAW_MARKS = 240;
    const raw = (await this.db.events("name = 'MarkPoked' AND data->>'perp' = $1", [perp], RAW_MARKS)).reverse().map((e) => ({ time: n(e.data.ts), value: n(e.data.mark) / 10_000 }));
    const since = Math.floor(nowMs / 1000) - 86_400;
    const until = raw[0]?.time ?? Number.MAX_SAFE_INTEGER;
    const minutes = await this.db.q<{ ts: string; mark: string }>(
      `SELECT DISTINCT ON (floor((data->>'ts')::bigint / 60)) data->>'ts' AS ts, data->>'mark' AS mark FROM events
        WHERE name = 'MarkPoked' AND data->>'perp' = $1 AND (data->>'ts')::bigint >= $2 AND (data->>'ts')::bigint < $3
        ORDER BY floor((data->>'ts')::bigint / 60), (data->>'ts')::bigint DESC`,
      [perp, since, until],
    );
    return [...minutes.map((m) => ({ time: n(m.ts), value: n(m.mark) / 10_000 })), ...raw];
  }

  async perps(nowMs = Date.now()): Promise<Json[]> {
    const rows = await this.db.accountsByName("PerpMarket");
    const meta = await this.db.meta("perp", rows.map((r) => r.address));
    // The question the perp's market settles on (the market's operator meta), so a list can say what CHESS-3WK is about.
    const links = rows.map((r) => String(r.data.market_link ?? "")).filter((x) => x && x !== DEFAULT_KEY);
    const marketMeta = links.length ? await this.db.meta("market", links) : new Map<string, Json>();
    const out: Json[] = [];
    for (const r of rows) {
      const d = r.data;
      const series = await this.markSeries(r.address, nowMs);
      const mark = n(d.last_mark) / 10_000;
      const dayAgo = series.find((p) => p.time >= nowMs / 1000 - 86400);
      const m = meta.get(r.address);
      const link = d.market_link && d.market_link !== DEFAULT_KEY ? await this.db.account(String(d.market_link)) : null;
      out.push({
        sym: utf8Hex(String(d.sym)),
        id: r.address,
        title: (m?.title as string) ?? utf8Hex(String(d.sym)),
        ...(typeof marketMeta.get(String(d.market_link))?.question === "string" ? { question: marketMeta.get(String(d.market_link))!.question as string } : {}),
        streamId: String(link?.data.stream ?? ""),
        mark,
        change24h: dayAgo && dayAgo.value > 0 ? (mark - dayAgo.value) / dayAgo.value : 0,
        oi: sol(n(d.oi_long) + n(d.oi_short), n(d.mode)),
        // Wave 1h: open notional cap per side (oi_cap at a 50% price) and the room left at the current mark.
        ...oiView(d, mark),
        borrowPerHour: n(d.borrow_bps_hour) / 10_000,
        moment: n(d.kind) === 1,
        series,
        // What the mark is and how often it moves, from the chain: the TWAP window PerpMarket.twap_window_secs (onair_perps TWAP_WINDOW_SECS
        // at creation), the typical gap between MarkPoked samples, and when the last one landed (PerpMarket.last_mark_ts).
        twapSecs: n(d.twap_window_secs) > 0 ? n(d.twap_window_secs) : null,
        markEverySecs: markCadenceSecs(series),
        lastMarkAt: n(d.last_mark_ts) > 0 ? ms(d.last_mark_ts) : null,
        settled: n(d.settle_kind) !== 0,
        // When the perp stops: PerpMarket.cut_ts, and close-only (no new positions) from cut_ts - close_only_secs.
        cutAt: n(d.cut_ts) > 0 ? ms(d.cut_ts) : null,
        closeOnlyAt: n(d.cut_ts) > 0 ? ms(n(d.cut_ts) - n(d.close_only_secs)) : null,
      });
    }
    return out;
  }

  /* ---- coins: holders, top holders, price and change from the coin-stats loop (src/coin-stats.ts), read off the chain ---- */

  async coins(nowMs = Date.now()): Promise<Json[]> {
    const rows = await this.db.accountsByName("Coin");
    const mints = rows.map((r) => String(r.data.base_mint));
    const meta = await this.db.meta("coin", mints);
    const stats = await this.coinStats(mints, Math.floor(nowMs / 1000));
    const out: Json[] = [];
    for (const r of rows) {
      const d = r.data;
      const m = meta.get(String(d.base_mint));
      const st = stats.get(String(d.base_mint));
      const funds = await this.db.accountsByName("CreatorFund", "AND data->>'coin' = $2 ORDER BY (data->>'id')::bigint DESC LIMIT 1", [r.address]);
      const votes = await this.db.accountsByName("Vote", "AND data->>'coin' = $2 AND (data->>'status')::int = 0", [r.address]);
      const f = funds[0]?.data;
      const vq = (m?.voteQuestions as Json | undefined) ?? {};
      out.push({
        sym: (m?.sym as string) || coinSymbol(d) || short(String(d.base_mint)),
        mint: String(d.base_mint),
        name: (m?.name as string) ?? "",
        creatorId: String(d.creator_profile ?? d.creator),
        hue: (m?.hue as string) ?? "200",
        pitch: (m?.pitch as string) ?? "",
        supply: n(m?.supply),
        maxSupply: n(m?.maxSupply ?? 800),
        ...coinFigures(st, m),
        perks: (m?.perks as unknown[]) ?? [],
        votes: votes.map((v) => {
          const t = (v.data.tally as string[]).map(Number);
          const total = t[0]! + t[1]!;
          return { id: v.address, q: String(vq[String(v.data.question_hash)] ?? "Holder vote"), options: ["Yes", "No"], split: total > 0 ? t[0]! / total : 0.5, endsIn: closesIn(ms(v.data.ends_at), nowMs), spawnsMarket: false };
        }),
        ...(f ? { fund: { title: String(m?.fundTitle ?? "Creator fund"), raised: sol(f.raised, n(d.mode)), goal: sol(f.goal, n(d.mode)), backers: n(f.backers) } } : {}),
      });
    }
    return out;
  }

  /** coin_stats rows of `mints` with the price sample nearest to 24 h before `nowS` (within CHANGE_TOLERANCE_S). */
  async coinStats(mints: string[], nowS: number): Promise<Map<string, CoinStatsRow>> {
    if (!mints.length) return new Map();
    const rows = await this.db.q<CoinStatsRow>(
      "SELECT mint, holders, top, holders_at, price, price_at, start_price, launched_at, migrated FROM coin_stats WHERE mint = ANY($1)",
      [mints],
    );
    const target = nowS - DAY_S;
    const refs = await this.db.q<{ mint: string; at: number; price: number }>(
      "SELECT DISTINCT ON (mint) mint, at, price FROM coin_prices WHERE mint = ANY($1) AND at BETWEEN $2 AND $3 ORDER BY mint, abs(at - $4)",
      [mints, target - CHANGE_TOLERANCE_S, target + CHANGE_TOLERANCE_S, target],
    );
    const rm = new Map(refs.map((x) => [x.mint, { at: Number(x.at), price: Number(x.price) }]));
    return new Map(rows.map((x) => [x.mint, { ...x, ref: rm.get(x.mint) ?? null, now: nowS }]));
  }

  /* ---- vaults ---- */

  async vaults(): Promise<Json[]> {
    const rows = await this.db.accountsByName("Vault");
    const out: Json[] = [];
    for (const r of rows) {
      const d = r.data;
      const mode = n(d.mode);
      const nav = n(d.free) + n(d.reserved) + n(d.outstanding) + n(d.deployed) + n(d.nav_adjust);
      const navs = await this.db.events("name = ANY($1) AND data->>'vault' = $2", [["NavMarked", "Deposited", "FundsReturned", "WithdrawProcessed"], r.address], 60);
      const series = navs.reverse().map((e) => sol(e.data.nav ?? e.data.nav_after, mode)).filter((x) => x > 0);
      const first = series[0];
      const log = await this.vaultLog(r.address, 5);
      out.push({
        id: r.address,
        name: `${VAULT_NAMES[n(d.kind)] ?? "Vault"}${mode === 1 ? "" : " (Play)"}`,
        tagline: VAULT_TAGLINES[n(d.kind)] ?? "",
        navChange30d: first ? (sol(nav, mode) - first) / first : 0,
        tvl: sol(nav, mode),
        agents: n(d.signer_count),
        quorum: [n(d.threshold), n(d.signer_count)],
        risk: n(d.kind) === 2 ? "High" : n(d.kind) === 0 ? "Medium" : "Low",
        drawdown: n(d.total_loss) > 0 && nav > 0 ? n(d.total_loss) / (nav + n(d.total_loss)) : 0,
        alloc: [["Free", sol(d.free, mode)], ["Reserved", sol(d.reserved, mode)], ["Lent", sol(d.outstanding, mode)], ["Deployed", sol(d.deployed, mode)]],
        series,
        log: log.map((e) => [new Date(e.at).toISOString().slice(11, 19), e.text]),
        mode: mode === 0 ? "play" : "real",
        paused: Boolean(d.paused),
        kind: n(d.kind),
      });
    }
    return out;
  }

  async vaultLog(vault?: string, limit = 100): Promise<{ id: string; vault: string; agent: string; text: string; signed: [number, number]; tx: string; at: number }[]> {
    const names = ["Proposed", "ApprovalAdded", "ProposalApproved", "Executed", "Transferred", "AllowanceSet", "NavMarked", "Paused", "Unpaused", "Cancelled"];
    const evs = vault
      ? await this.db.events("name = ANY($1) AND data->>'vault' = $2", [names, vault], limit)
      : await this.db.events("name = ANY($1) AND program = 'quorum_vaults'", [names], limit);
    const vaults = await this.byAddress(evs.map((e) => String(e.data.vault)));
    return evs.map((e) => {
      const v = vaults.get(String(e.data.vault))?.data;
      const thr = n(v?.threshold);
      const agent = String(e.data.proposer ?? e.data.signer ?? e.data.by ?? "");
      const approvals = n(e.data.approvals) || (e.name === "Proposed" ? 1 : thr);
      return { id: `${e.signature}:${e.seq}`, vault: String(e.data.vault), agent: agent ? short(agent) : "quorum", text: vaultText(e), signed: [approvals, n(v?.signer_count)] as [number, number], tx: e.signature, at: n(e.block_time) * 1000 };
    });
  }

  /* ---- proofs, resolvers, disputes ---- */

  async proof(callId: string): Promise<Json | null> {
    const call = await this.db.account(callId);
    const [v] = await this.db.accountsByName("Verdict", "AND data->>'subject' = $2", [callId]);
    if ((!call || call.name !== "Call") && !v) return null;
    const stream = call ? await this.db.account(String(call.data.stream)) : null;
    const mode = n(stream?.data.mode ?? v?.data.mode);
    const [frames] = await this.db.accountsByName("FrameRoot", "AND data->>'subject' = $2", [callId]);
    const [win] = await this.db.accountsByName("Commitment", "AND data->>'subject' = $2 AND (data->>'kind')::int = 2", [callId]);
    const feed = await this.db.feedSig(callId);
    const feedValue = feed ? verifiedFeed((await this.db.meta(FEED_VALUE_KIND, [callId])).get(callId), feed.feed_key, 0, n(call?.data.opened_at)) : null;
    const panels = v ? await this.db.accountsByName("Panel", "AND data->>'verdict' = $2", [v.address]) : [];
    const settled = (await this.db.events("name = 'VerdictSettled' AND data->>'verdict_subject' = $1", [callId], 1))[0];
    // lapse_review / lapse_dispute: no panel was drawn LAPSE_SECS after one became necessary.
    const lapsed = v ? (await this.db.events("name = 'VerdictLapsed' AND data->>'verdict' = $1", [v.address], 1))[0] : undefined;
    const q = call ? (await this.questionText([String(call.data.question_hash)])).get(String(call.data.question_hash)) : undefined;
    const vd = v?.data;
    const grade = GRADES[n(vd?.grade ?? (stream?.data.is_house ? 2 : 0))] ?? "F";
    const status = vd ? VERDICT_STATUS[n(vd.status)] : "pending";
    // Wave 1g: a review panel without a majority of all its seats ends VOID PROVISIONAL (disputable), not FINAL.
    const voidProvisional = !!vd && n(vd.outcome) === 3 && n(vd.status) === 1;
    const resolvers: Json[] = [];
    for (const p of panels) {
      const votes = Buffer.from(String(p.data.votes), "hex");
      (p.data.members as string[]).forEach((m, i) => {
        const vote = votes[i] ?? 0;
        if (vote === 1 || vote === 2) resolvers.push({ name: short(m), vote: vote === 1 ? "YES" : "NO", stake: 0 });
      });
    }
    const drand = n(vd?.drand_round ?? call?.data.drand_round);
    const steps = [
      { key: "commit", label: grade === "R" ? "Window sealed" : "Question committed", detail: win ? `hash ${String(win.data.hash).slice(0, 12)}…` : "question hash on chain", state: win || call ? "done" : "todo" },
      { key: "lock", label: "Calls locked", detail: drand ? `drand round ${drand}` : "", state: call && n(call.data.phase) >= 1 ? "done" : "active" },
      { key: "evidence", label: grade === "R" ? "Checkpoint root" : "Frame root", detail: vd ? `root ${String(vd.evidence_root).slice(0, 12)}…` : frames ? `root ${String(frames.data.root).slice(0, 12)}…` : "", state: vd || frames ? "done" : "todo" },
      { key: "verdict", label: grade === "M" ? "AI verdict and panel" : "Signed verdict", detail: lapsed ? `${status} (lapsed: no ${n(lapsed.data.kind) === 0 ? "review" : "dispute"} panel drawn)` : voidProvisional ? "void, provisional (no seat majority on the panel; still disputable)" : status, state: vd && n(vd.status) !== 0 ? "done" : vd ? "active" : "todo" },
      { key: "final", label: "Dispute window", detail: vd ? `ends ${new Date(ms(vd.dispute_ends_at)).toISOString()}` : "", state: vd && n(vd.status) === 2 ? "done" : vd ? "active" : "todo" },
    ];
    return {
      callId,
      question: q || (call ? `Call #${call.data.index}` : ""),
      // No verdict yet (pending), or a VOID one: there is no side to show, so none is invented (OFF-INDEX-RELAY-6).
      outcome: side(vd?.outcome) ?? null,
      confidence: vd ? (n(vd.confidence_bps) ? n(vd.confidence_bps) / 10_000 : 1) : 0,
      grade,
      steps,
      frames: frames ? [String(frames.data.root)] : [],
      resolvers,
      ...(feed ? { feedSig: feed.feed_sig, feedKey: feed.feed_key } : {}),
      ...(feedValue ? { feedScoreboard: feedValue } : {}),
      root: { kind: grade === "R" ? "checkpoint" : "frame", hash: String(vd?.evidence_root ?? frames?.data.root ?? "") },
      ...(drand ? { drandRound: drand } : {}),
      disputeEndsAt: ms(vd?.dispute_ends_at),
      slot: settled?.slot ?? v?.slot ?? 0,
      sig: settled?.signature ?? "",
      status,
      ...(lapsed ? { lapsed: true } : {}),
      // A VOID outcome (a lapsed review or dispute, or a VOID verdict) refunds the subject; `outcome` stays a side.
      ...(vd && n(vd.outcome) === 3 ? { voided: true } : {}),
      ...(voidProvisional ? { voidProvisional: true } : {}),
      mode: mode === 0 ? "play" : "real",
    };
  }

  async resolvers(): Promise<Json[]> {
    const rows = await this.db.accountsByName("Resolver");
    const panels = await this.db.accountsByName("Panel", "AND NOT (data->>'tallied')::boolean");
    const onPanel = new Set(panels.flatMap((p) => p.data.members as string[]));
    const meta = await this.db.meta("resolver");
    return rows.map((r) => {
      const d = r.data;
      const right = n(d.votes_correct);
      const total = right + n(d.votes_wrong) + n(d.votes_missed);
      const wallet = String(d.wallet);
      const m = meta.get(wallet);
      // One Resolver account per wallet and pool: its own mode says the pool and the scale of its stake (Play points, or Real lamports).
      const mode = n(d.mode);
      return {
        name: (m?.name as string) ?? short(wallet),
        wallet,
        address: r.address,
        mode: mode === 0 ? "play" : "real",
        tier: total >= 50 && right / Math.max(1, total) > 0.9 ? "Gold" : total >= 10 ? "Silver" : "Bronze",
        stake: sol(d.stake, mode),
        accuracy: total ? right / total : 0,
        votes: total,
        ...(m?.house ? { house: true } : {}),
        status: onPanel.has(wallet) ? "panel" : "active",
      };
    });
  }

  async disputes(): Promise<Json[]> {
    const rows = await this.db.accountsByName("Dispute");
    const verdicts = await this.byAddress(rows.map((r) => String(r.data.verdict)));
    const out: Json[] = [];
    for (const r of rows) {
      const d = r.data;
      const v = verdicts.get(String(d.verdict));
      const subject = String(v?.data.subject ?? "");
      const call = subject ? await this.db.account(subject) : null;
      const q = call ? (await this.questionText([String(call.data.question_hash)])).get(String(call.data.question_hash)) : undefined;
      const [panel] = await this.db.accountsByName("Panel", "AND data->>'verdict' = $2 AND (data->>'kind')::int = 1", [String(d.verdict)]);
      const votes = panel ? [...Buffer.from(String(panel.data.votes), "hex")] : [];
      const claimed = n(d.claimed_outcome);
      const st = n(d.status);
      out.push({
        id: r.address,
        callId: subject,
        question: q || (call ? `Call #${call.data.index}` : ""),
        bond: sol(d.bond, n(d.mode)),
        opener: short(String(d.disputer)),
        // Dispute OVERTURNED (the disputer was right) shows as "upheld"; UPHELD (verdict stands) as "rejected".
        // LAPSED (no panel drawn in time; wave 1e: the verdict became VOID, everything unpaid refunds, the bond went
        // back) carries lapsed: true and voided: true; its status is "upheld" only when the opener claimed VOID.
        status: st === 0 ? "open" : st === 2 || (st === 3 && claimed === 3) ? "upheld" : "rejected",
        ...(st === 3 ? { lapsed: true, voided: true } : {}),
        // Wave 1h: a dispute on a market verdict (an overturn pays the whole slash to the disputer).
        marketSubject: d.market_subject === true,
        endsAt: panel ? ms(panel.data.closes_at) : ms(v?.data.dispute_ends_at),
        votes: { uphold: votes.filter((x) => x === claimed).length, reject: votes.filter((x) => x !== 0 && x !== claimed).length },
        panel: panel ? (panel.data.members as string[]).length : 0,
      });
    }
    return out;
  }

  /* ---- catalog, question text, chat badges ---- */

  /**
   * App ids to on-chain accounts. Streams and markets are named by their `slug` meta, perps by their
   * on-chain symbol, coins by their `sym` meta (keyed by base mint), vaults by kind. Unnamed accounts
   * are left out: the app has nothing to show for them; so are markets and perps whose meta says hidden.
   */
  async catalog(): Promise<Catalog> {
    const [streams, links, perps, coins, vaults] = await Promise.all([
      this.db.accountsByName("Stream"), this.db.accountsByName("MarketLink"), this.db.accountsByName("PerpMarket"), this.db.accountsByName("Coin"), this.db.accountsByName("Vault"),
    ]);
    const [smeta, mmeta, cmeta, pmeta] = await Promise.all([this.db.meta("stream"), this.db.meta("market"), this.db.meta("coin"), this.db.meta("perp")]);
    // An operator-retired market or perp (meta hidden: true, e.g. devnet's three-week house markets after the wide-room ones replaced them) stays on
    // chain but out of the app's lists.
    const shown = (m: Json | undefined) => m?.hidden !== true;
    const group = <K extends string>(key: K, rows: { name: string | undefined; mode: number; address: string }[]) => {
      const m = new Map<string, Record<string, string>>();
      for (const r of rows) {
        if (!r.name) continue;
        const e = m.get(r.name) ?? { [key]: r.name };
        e[MODES[r.mode] ?? "play"] = r.address;
        m.set(r.name, e);
      }
      return [...m.values()] as unknown as ({ [k in K]: string } & PerMode)[];
    };
    const slug = (m: Json | undefined) => (typeof m?.slug === "string" && m.slug ? m.slug : undefined);
    return {
      // Contract 3: nothing on chain is invisible. A stream without a slug is listed under its own address, a coin without
      // meta under the symbol it carries on chain (then the short mint).
      streams: group("id", streams.map((r) => ({ name: slug(smeta.get(r.address)) ?? r.address, mode: n(r.data.mode), address: r.address }))),
      markets: group("id", links.filter((r) => shown(mmeta.get(r.address))).map((r) => ({ name: slug(mmeta.get(r.address)), mode: n(r.data.mode), address: r.address }))),
      perps: group("sym", perps.filter((r) => shown(pmeta.get(r.address))).map((r) => ({ name: utf8Hex(String(r.data.sym)) || undefined, mode: n(r.data.mode), address: r.address }))),
      coins: group("sym", coins.map((r) => {
        const m = cmeta.get(String(r.data.base_mint));
        const name = typeof m?.sym === "string" && m.sym ? m.sym : coinSymbol(r.data) || short(String(r.data.base_mint));
        return { name, mode: n(r.data.mode), address: String(r.data.base_mint) };
      })),
      vaults: [...new Set(vaults.map((r) => n(r.data.kind)))].filter((k) => VAULT_IDS[k]).sort().map((k) => ({ id: VAULT_IDS[k]!, kind: k })),
    };
  }

  /** Question text for a question hash (hex sha256 of the UTF-8 text), when someone published it. */
  async question(hash: string): Promise<{ text: string } | null> {
    const t = (await this.questionText([hash])).get(hash);
    return t ? { text: t } : null;
  }

  /**
   * Chat badges for a wallet: `holder` when it holds the stream's Show Coin (any indexed Show Coin when
   * no stream is given or the stream has none), `resolver` when it has staked as a resolver, `creator`
   * when it is a registered creator. Token holdings come from `heldMints` (the wallet's non-zero token
   * mints, read over RPC by the caller), the rest from indexed accounts.
   */
  async badges(wallet: string, heldMints: string[], stream?: string): Promise<Json> {
    const held = new Set(heldMints);
    const [coins, resolvers, creators, meta] = await Promise.all([
      this.db.accountsByName("Coin"),
      this.db.accountsByName("Resolver", "AND data->>'wallet' = $2", [wallet]),
      this.db.accountsByName("Creator", "AND data->>'authority' = $2", [wallet]),
      this.db.meta("coin"),
    ]);
    const mine = coins.filter((c) => held.has(String(c.data.base_mint))).map((c) => ({ mint: String(c.data.base_mint), sym: (meta.get(String(c.data.base_mint))?.sym as string) || coinSymbol(c.data) || short(String(c.data.base_mint)) }));
    let streamCoin: string | undefined;
    if (stream) {
      const s = await this.db.account(stream);
      if (s?.data.coin_mint && s.data.coin_mint !== DEFAULT_KEY) streamCoin = String(s.data.coin_mint);
    }
    return {
      wallet,
      holder: streamCoin ? held.has(streamCoin) : mine.length > 0,
      coins: mine,
      resolver: resolvers.length > 0,
      creator: creators.length > 0,
    };
  }

  /**
   * The creator fees of one stream's calls settled at or after `sinceMs` (unix ms): the sum of creator_fee over the stored CallSettled events
   * (they outlive the Call accounts the keeper closes). A call belongs to the stream by its CallOpened event, else its Call account. `fee` is
   * SOL-equivalent at the stream's mode, `feeBase` the raw u64 sum, `calls` how many settled calls it covers.
   */
  async creatorFees(stream: string, sinceMs: number): Promise<{ stream: string; since: number; mode: Mode; fee: number; feeBase: string; calls: number }> {
    const sinceS = Math.max(0, Math.floor(sinceMs / 1000));
    const [row] = await this.db.q<{ fee: string | null; calls: number; mode: number | null }>(
      `SELECT COALESCE(sum((s.data->>'creator_fee')::numeric), 0)::text AS fee, count(*)::int AS calls,
              COALESCE((SELECT (a.data->>'mode')::int FROM accounts a WHERE a.name = 'Stream' AND a.address = $1),
                       (SELECT (sc.data->>'mode')::int FROM events sc WHERE sc.name = 'StreamCreated' AND sc.data->>'stream' = $1 LIMIT 1), 0) AS mode
         FROM (SELECT DISTINCT ON (x.data->>'call') x.data FROM events x
                WHERE x.name = 'CallSettled' AND (x.data->>'settled_at')::bigint >= $2
                  AND (EXISTS (SELECT 1 FROM events o WHERE o.name = 'CallOpened' AND o.data->>'call' = x.data->>'call' AND o.data->>'stream' = $1)
                       OR EXISTS (SELECT 1 FROM accounts c WHERE c.name = 'Call' AND c.address = x.data->>'call' AND c.data->>'stream' = $1))
                ORDER BY x.data->>'call') s`,
      [stream, sinceS],
    );
    const mode = n(row?.mode);
    const feeBase = /^\d+$/.test(String(row?.fee ?? "")) ? String(row!.fee) : "0";
    return { stream, since: sinceS * 1000, mode: mode === 0 ? "play" : "real", fee: sol(feeBase, mode), feeBase, calls: n(row?.calls) };
  }

  /* ---- wallet holdings and leaderboard ---- */

  /**
   * Call positions whose Position account is gone (the keeper closes a claimed position, then the call), rebuilt from the
   * stored events so wins and losses outlive the accounts: CallPlaced (stake per side), CallSettled (outcome, pools, fee),
   * Claimed (what was paid) and CallOpened + the stream's mode. `wallet` narrows to one owner; `sinceS` drops calls settled
   * earlier (unix s; a voided call is kept).
   */
  async closedCallRows(opts: { wallet?: string; mode?: number; sinceS?: number; limit?: number }): Promise<ClosedCallRow[]> {
    const params: unknown[] = [];
    const own = opts.wallet ? (params.push(opts.wallet), `AND e.data->>'owner' = $${params.length}`) : "";
    const streamOf = "(SELECT o.data->>'stream' FROM events o WHERE o.name = 'CallOpened' AND o.data->>'call' = p.call LIMIT 1)";
    const rows = await this.db.q<ClosedCallRow>(
      `WITH placed AS (
         SELECT e.data->>'owner' AS owner, e.data->>'call' AS call,
                sum(CASE WHEN (e.data->>'side')::int = 1 THEN (e.data->>'amount')::numeric ELSE 0 END)::text AS yes,
                sum(CASE WHEN (e.data->>'side')::int = 2 THEN (e.data->>'amount')::numeric ELSE 0 END)::text AS no,
                min(e.block_time) AS at
           FROM events e WHERE e.name = 'CallPlaced' ${own}
            AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.name = 'Position' AND a.data->>'owner' = e.data->>'owner' AND a.data->>'call' = e.data->>'call')
          GROUP BY 1, 2)
       SELECT p.owner, p.call, p.yes, p.no, p.at,
              s.outcome, s.winning, s.losing, s.fee, s.settled_at, (v.call IS NOT NULL) AS voided,
              (SELECT sum((c.data->>'amount')::numeric)::text FROM events c WHERE c.name = 'Claimed' AND c.data->>'call' = p.call AND c.data->>'owner' = p.owner AND NOT (c.data->>'refund')::boolean) AS claimed,
              ${streamOf} AS stream,
              (SELECT o.data->>'index' FROM events o WHERE o.name = 'CallOpened' AND o.data->>'call' = p.call LIMIT 1) AS idx,
              COALESCE(
                (SELECT (a.data->>'mode')::int FROM accounts a WHERE a.name = 'Stream' AND a.address = ${streamOf}),
                (SELECT (sc.data->>'mode')::int FROM events sc WHERE sc.name = 'StreamCreated' AND sc.data->>'stream' = ${streamOf} LIMIT 1),
                0) AS mode
         FROM placed p
         LEFT JOIN LATERAL (SELECT (x.data->>'outcome')::int AS outcome, x.data->>'winning_pool' AS winning, x.data->>'losing_pool' AS losing, x.data->>'fee_total' AS fee, (x.data->>'settled_at')::bigint AS settled_at
                              FROM events x WHERE x.name = 'CallSettled' AND x.data->>'call' = p.call LIMIT 1) s ON true
         LEFT JOIN LATERAL (SELECT x.data->>'call' AS call FROM events x WHERE x.name = 'CallVoided' AND x.data->>'call' = p.call LIMIT 1) v ON true
        WHERE (s.outcome IS NOT NULL OR v.call IS NOT NULL)
        ORDER BY COALESCE(s.settled_at, p.at) DESC LIMIT ${Math.max(1, Math.min(5000, opts.limit ?? 500))}`,
      params,
    );
    const out: ClosedCallRow[] = [];
    for (const r of rows) {
      const mode = n(r.mode);
      if (opts.mode !== undefined && mode !== opts.mode) continue;
      if (opts.sinceS !== undefined && !r.voided && n(r.settled_at) < opts.sinceS) continue;
      out.push({ ...r, mode });
    }
    return out;
  }

  /** WalletState-shaped holdings for one wallet: balances, positions (open and settled), 30-day pnl. */
  async holdings(wallet: string, nowMs = Date.now()): Promise<Json> {
    const balance: Record<Mode, number> = { play: 0, real: 0 };
    for (const w of await this.db.accountsByName("Wallet", "AND data->>'owner' = $2", [wallet])) balance[MODES[n(w.data.mode)] ?? "play"] += sol(w.data.balance, n(w.data.mode));
    const positions: Json[] = [];
    const pnl30: Record<Mode, number> = { play: 0, real: 0 };
    const cps = await this.db.accountsByName("Position", "AND data->>'owner' = $2 AND program = 'onair_calls'", [wallet]);
    const calls = await this.byAddress(cps.map((p) => String(p.data.call)));
    const streams = await this.byAddress([...calls.values()].map((c) => String(c.data.stream)));
    for (const p of cps) {
      const c = calls.get(String(p.data.call));
      const mode = n(streams.get(String(c?.data.stream))?.data.mode);
      const yes = n(p.data.yes_amount);
      const no = n(p.data.no_amount);
      const stake = yes + no;
      const phase = n(c?.data.phase);
      let status = "pending";
      let payout: number | undefined;
      if (phase === 2) {
        const won = n(c!.data.outcome) === 1 ? yes : no;
        payout = won > 0 ? payoutFor(won, n(c!.data.winning_pool), n(c!.data.losing_pool), n(c!.data.fee_total)) : 0;
        if (p.data.claimed) payout = n(p.data.payout);
        status = won > 0 ? "won" : "lost";
        if (ms(c!.data.settled_at) > nowMs - 30 * 86400_000) pnl30[MODES[mode]!] += sol(payout - stake, mode);
      } else if (phase === 3) {
        status = "closed";
        payout = stake;
      } else status = callStatus(c?.data ?? {}, nowMs) === "open" ? "open" : "pending";
      positions.push({
        id: p.address, kind: "call", label: `Call #${c?.data.index ?? "?"}`, side: yes >= no ? "YES" : "NO", size: sol(stake, mode), entry: 1,
        callId: String(p.data.call), streamId: String(c?.data.stream ?? ""), status, ...(payout !== undefined ? { payout: sol(payout, mode) } : {}), mode: MODES[mode], at: ms(c?.data.opened_at),
      });
    }
    // Positions the keeper already closed (and their calls): rebuilt from events so a win never vanishes from history, pnl or streaks.
    const closedRows = await this.closedCallRows({ wallet, limit: 300 });
    for (const r of closedRows) {
      const { stake, won, payout } = closedOutcome(r);
      const mode = r.mode;
      const settledMs = ms(r.settled_at ?? r.at);
      const status = r.voided && r.outcome == null ? "closed" : won > 0 ? "won" : "lost";
      positions.push({
        id: `${r.call}:${wallet}`, kind: "call", label: `Call #${r.idx ?? "?"}`, side: n(r.yes) >= n(r.no) ? "YES" : "NO", size: sol(stake, mode), entry: 1,
        callId: r.call, streamId: r.stream ?? "", status, payout: sol(payout, mode), mode: MODES[mode], at: settledMs,
      });
      if (status !== "closed" && settledMs > nowMs - 30 * 86400_000) pnl30[MODES[mode]!] += sol(payout - stake, mode);
    }
    for (const p of await this.db.accountsByName("RidePosition", "AND data->>'owner' = $2", [wallet])) {
      const ride = await this.db.account(String(p.data.ride));
      const mode = await this.streamMode(String(ride?.data.stream ?? ""));
      const cashed = Boolean(p.data.cashed_out);
      const busted = n(ride?.data.status) === 1;
      positions.push({
        id: p.address, kind: "ride", label: "Ride", side: n(ride?.data.survive_side) === 1 ? "YES" : "NO", size: sol(p.data.stake, mode), entry: n(p.data.entry_index) / 1e9,
        rideId: String(p.data.ride), streamId: String(ride?.data.stream ?? ""), rungs: n(ride?.data.rungs), status: cashed ? "closed" : busted ? "lost" : "open",
        ...(cashed ? { payout: sol(p.data.payout, mode) } : {}), mode: MODES[mode], at: ms(ride?.data.started_at),
      });
      if (cashed) pnl30[MODES[mode]!] += sol(n(p.data.payout) - n(p.data.stake), mode);
    }
    const perpClosed = await this.db.events("name = 'PositionClosed' AND data->>'owner' = $1", [wallet], 200);
    // A closed position's account can still sit in the accounts table until ingest sees it gone: its PositionClosed event wins.
    const closedIds = new Set(perpClosed.map((e) => String(e.data.position)));
    for (const p of await this.db.accountsByName("PerpPosition", "AND data->>'owner' = $2", [wallet])) {
      if (closedIds.has(p.address)) continue;
      const m = await this.db.account(String(p.data.market));
      const mode = n(m?.data.mode);
      const sym = utf8Hex(String(m?.data.sym ?? ""));
      positions.push({
        id: p.address, kind: "perp", label: sym, side: n(p.data.side) === 0 ? "LONG" : "SHORT", size: sol(p.data.collateral, mode), entry: n(p.data.entry) / 10_000, lev: n(p.data.leverage), sym,
        status: "open", knockOut: n(p.data.ko_yes) / 10_000, maxGain: sol(n(p.data.collateral) * (n(m?.data.kind) === 1 ? 2 : 3), mode), mode: MODES[mode], at: ms(p.data.opened_at),
      });
    }
    for (const e of perpClosed) {
      const mode = n(e.data.mode);
      positions.push({ id: String(e.data.position), kind: "perp", label: "Perp", size: 0, entry: 0, status: "closed", payout: sol(e.data.payout, mode), pnl: sol(e.data.pnl, mode), mode: MODES[mode], at: n(e.block_time) * 1000, tx: e.signature });
      if (n(e.block_time) * 1000 > nowMs - 30 * 86400_000) pnl30[MODES[mode]!] += sol(e.data.pnl, mode);
    }
    positions.sort((a, b) => n(b.at) - n(a.at));
    // Stats over every settled call, closed accounts included: wins and the best run of straight wins (oldest first).
    const settled = positions.filter((p) => p.kind === "call" && (p.status === "won" || p.status === "lost")).sort((a, b) => n(a.at) - n(b.at));
    let callsWon = 0, bestStreak = 0, run = 0;
    for (const p of settled) { run = p.status === "won" ? run + 1 : 0; if (p.status === "won") callsWon++; bestStreak = Math.max(bestStreak, run); }
    return { address: wallet, balance, positions, pnl30, callsWon, callsSettled: settled.length, bestStreak };
  }

  /* ---- compact scan views for the agents (P5-09): raw u64 as decimal strings, no joins, one query each ---- */

  /** Every stream address (cheap; used to answer an unknown stream without touching the database again). */
  async streamIds(): Promise<string[]> {
    return (await this.db.accountsByName("Stream")).map((r) => r.address);
  }

  /** What the vault agents decide from, instead of a getProgramAccounts scan of Vault accounts. */
  async vaultState(): Promise<Json[]> {
    return (await this.db.accountsByName("Vault")).map((r) => ({
      address: r.address,
      kind: n(r.data.kind),
      mode: n(r.data.mode),
      free: String(r.data.free ?? "0"),
      reserved: String(r.data.reserved ?? "0"),
      outstanding: String(r.data.outstanding ?? "0"),
      paused: Boolean(r.data.paused),
      totalLoss: String(r.data.total_loss ?? "0"),
      totalGain: String(r.data.total_gain ?? "0"),
      slot: r.slot,
    }));
  }

  /** Tempo's inputs per PerpMarket: reserve, open interest, cap, settled. */
  async perpsCompact(): Promise<Json[]> {
    return (await this.db.accountsByName("PerpMarket")).map((r) => ({
      market: r.address,
      tempoVault: String(r.data.tempo_vault ?? ""),
      reserved: String(r.data.total_reserved ?? "0"),
      openInterest: (BigInt(String(r.data.oi_long ?? "0")) + BigInt(String(r.data.oi_short ?? "0"))).toString(),
      cap: String(r.data.oi_cap ?? "0"),
      settled: n(r.data.settle_kind) !== 0,
      slot: r.slot,
    }));
  }

  /** Oracle's inputs per MarketLink: the open ones and any with liquidity still lent out (lp_deposited > lp_returned). */
  async marketsCompact(): Promise<Json[]> {
    const out: Json[] = [];
    for (const r of await this.db.accountsByName("MarketLink")) {
      const d = r.data;
      const lent = BigInt(String(d.lp_deposited ?? "0")) > BigInt(String(d.lp_returned ?? "0"));
      if (n(d.status) !== 0 && !lent) continue;
      out.push({
        link: r.address,
        mode: n(d.mode),
        status: n(d.status),
        endTs: n(d.end_ts),
        lpDeposited: String(d.lp_deposited ?? "0"),
        lpReturned: String(d.lp_returned ?? "0"),
        stage: String(d.stage ?? ""),
        creator: String(d.creator ?? ""),
        slot: r.slot,
      });
    }
    return out;
  }

  /**
   * Grade F verdicts settled since `sinceSlot` (the FeedChecker's scoreboard cross-check requests), newest first. Each row carries
   * `feed`: the creator's own signed scoreboard at verdict time (the latest score-bearing Bridge event the relay recorded for the
   * call), parsed from the signed message and verified here under the key that signed the on-chain settle. `feed` is null when
   * nothing was recorded (a chess call has no scoreboard), when the signature does not verify, or when the event is not from
   * before the settle; the agents then skip the cross-check for that call.
   */
  async feedChecks(sinceSlot: number, limit: number): Promise<Json[]> {
    const rows = await this.db.events("name = 'VerdictSettled' AND (data->>'grade')::int = 0 AND slot >= $1", [sinceSlot], limit);
    const subjects = rows.map((e) => String(e.data.verdict_subject));
    const recorded = typeof this.db.meta === "function" && subjects.length ? await this.db.meta(FEED_VALUE_KIND, subjects) : new Map<string, Json>();
    const out: Json[] = [];
    for (const e of rows) {
      const subject = String(e.data.verdict_subject);
      const sig = typeof this.db.feedSig === "function" ? await this.db.feedSig(subject) : null;
      const openedAt = n((await this.db.account(subject))?.data.opened_at);
      out.push({
        subject,
        outcome: n(e.data.outcome),
        status: n(e.data.status),
        mode: n(e.data.mode),
        evidenceRoot: String(e.data.evidence_root ?? ""),
        settledAt: n(e.data.settled_at),
        disputeEndsAt: n(e.data.dispute_ends_at),
        creator: String(e.data.creator),
        signature: e.signature,
        slot: e.slot,
        feed: verifiedFeed(recorded.get(subject), sig?.feed_key, n(e.data.settled_at), openedAt),
      });
    }
    return out;
  }

  /**
   * Herald's milestone state: for each funded CreatorFund still RAISING (goal reached, deadline passed) its NEXT milestone,
   * the share it would release, and whether an executed passing holder vote for it exists and is not yet consumed.
   */
  async milestones(nowMs = Date.now()): Promise<Json[]> {
    const nowS = nowMs / 1000;
    const out: Json[] = [];
    for (const f of await this.db.accountsByName("CreatorFund", "AND (data->>'status')::int = 0")) {
      const d = f.data;
      const raised = BigInt(String(d.raised ?? "0"));
      if (raised < BigInt(String(d.goal ?? "0")) || nowS < n(d.deadline)) continue;
      const idx = n(d.next_milestone);
      const count = n(d.milestone_count);
      if (idx >= count) continue;
      const bps = (d.milestones_bps as unknown[] | undefined) ?? [];
      const requested = idx + 1 === count ? raised - BigInt(String(d.released ?? "0")) : (raised * BigInt(String(bps[idx] ?? "0"))) / 10_000n;
      const votes = await this.db.accountsByName("Vote", "AND data->>'target' = $2", [f.address]);
      const approved = votes.some((v) => n(v.data.action) === 4 && n(v.data.param) === idx && n(v.data.status) === 1 && !v.data.consumed);
      out.push({ coin: String(d.coin), fund: f.address, milestoneId: String(idx), approvedByVote: approved, requested: requested.toString(), released: false, creator: String(d.creator), quoteMint: String(d.quote_mint) });
    }
    return out;
  }

  /** The DBC pool and holder fund of every coin: the pool's partner fees (what Herald may sweep) are read from the pool by `poolFees`. */
  async coinPools(): Promise<Json[]> {
    return (await this.db.accountsByName("Coin")).map((r) => ({
      coin: r.address, baseMint: String(r.data.base_mint), mode: n(r.data.mode), pool: String(r.data.pool ?? ""), holderFund: String(r.data.holder_fund ?? ""),
      holderFundIn: String(r.data.holder_fund_in ?? "0"), holderFundOut: String(r.data.holder_fund_out ?? "0"),
    }));
  }

  /** Call pnl per wallet over a window, from settled calls (Play and Real ranked separately). */
  async leaderboard(mode: Mode, days = 30, limit = 50, nowMs = Date.now()): Promise<Json[]> {
    const modeCode = mode === "play" ? 0 : 1;
    const since = Math.floor(nowMs / 1000) - days * 86400;
    const rows = await this.db.q<{ owner: string; yes: string; no: string; outcome: number; winning: string; losing: string; fee: string; payout: string; claimed: boolean }>(
      `SELECT p.data->>'owner' AS owner, p.data->>'yes_amount' AS yes, p.data->>'no_amount' AS no, (c.data->>'outcome')::int AS outcome,
              c.data->>'winning_pool' AS winning, c.data->>'losing_pool' AS losing, c.data->>'fee_total' AS fee, p.data->>'payout' AS payout, (p.data->>'claimed')::boolean AS claimed
         FROM accounts p JOIN accounts c ON c.address = p.data->>'call' JOIN accounts s ON s.address = c.data->>'stream'
        WHERE p.name = 'Position' AND p.program = 'onair_calls' AND (c.data->>'phase')::int = 2 AND (s.data->>'mode')::int = $1 AND (c.data->>'settled_at')::bigint >= $2`,
      [modeCode, since],
    );
    const agg = new Map<string, { pnl: number; wins: number; calls: number; staked: number }>();
    for (const r of rows) {
      const stake = Number(r.yes) + Number(r.no);
      const won = r.outcome === 1 ? Number(r.yes) : Number(r.no);
      const payout = won > 0 ? (r.claimed ? Number(r.payout) : payoutFor(won, Number(r.winning), Number(r.losing), Number(r.fee))) : 0;
      const a = agg.get(r.owner) ?? { pnl: 0, wins: 0, calls: 0, staked: 0 };
      a.pnl += sol(payout - stake, modeCode);
      a.staked += sol(stake, modeCode);
      a.calls++;
      if (won > 0) a.wins++;
      agg.set(r.owner, a);
    }
    // Calls whose Position account the keeper has already closed still count: rebuilt from events.
    for (const r of await this.closedCallRows({ mode: modeCode, sinceS: since, limit: 5000 })) {
      if (r.voided && r.outcome == null) continue;
      const { stake, won, payout } = closedOutcome(r);
      const a = agg.get(r.owner) ?? { pnl: 0, wins: 0, calls: 0, staked: 0 };
      a.pnl += sol(payout - stake, modeCode);
      a.staked += sol(stake, modeCode);
      a.calls++;
      if (won > 0) a.wins++;
      agg.set(r.owner, a);
    }
    return [...agg.entries()]
      .map(([wallet, a]) => ({ wallet, name: short(wallet), pnl: a.pnl, wins: a.wins, calls: a.calls, staked: a.staked, winRate: a.calls ? a.wins / a.calls : 0 }))
      .sort((x, y) => y.pnl - x.pnl)
      .slice(0, limit)
      .map((x, i) => ({ rank: i + 1, ...x }));
  }
}

function vaultText(e: EventRow): string {
  const d = e.data;
  switch (e.name) {
    case "Proposed":
      return `proposed ${ACTIONS[n(d.action)] ?? "action"} #${d.id}${n(d.amount) ? ` of ${d.amount}` : ""}`;
    case "ApprovalAdded":
      return `approved #${d.id} (${d.approvals}/${d.threshold})`;
    case "ProposalApproved":
      return `quorum reached on #${d.id}`;
    case "Executed":
      return `executed #${d.id}`;
    case "Transferred":
      return `moved ${d.amount} to ${short(String(d.destination))}`;
    case "AllowanceSet":
      return `allowance for ${short(String(d.grantee_program))}: ${d.max_per_draw} per draw, ${d.max_outstanding} max`;
    case "NavMarked":
      return `marked NAV ${d.nav}`;
    case "Paused":
      return "paused";
    case "Unpaused":
      return "unpaused";
    case "Cancelled":
      return `cancelled #${d.id}`;
    default:
      return e.name;
  }
}

/** Wave 1h open interest for the perps view: cap at 50%, per-side caps (2 x cap x that side's price) and room. */
function oiView(d: Json, markPct: number): Json {
  const mode = n(d.mode);
  const cap = BigInt(String(d.oi_cap ?? 0));
  const yes = BigInt(Math.round(Math.min(1, Math.max(0, markPct / 100)) * 1_000_000));
  const side = (price: bigint, open: bigint) => { const c = (cap * 2n * price) / 1_000_000n; return { cap: sol(Number(c), mode), room: sol(Number(c > open ? c - open : 0n), mode) }; };
  const long = side(yes, BigInt(String(d.oi_long ?? 0)));
  const short = side(1_000_000n - yes, BigInt(String(d.oi_short ?? 0)));
  return { oiCap: sol(Number(cap), mode), oiLong: sol(n(d.oi_long), mode), oiShort: sol(n(d.oi_short), mode), room: { long: long.room, short: short.room }, sideCap: { long: long.cap, short: short.cap } };
}
