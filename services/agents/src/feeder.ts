import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { silentLogger, type Logger } from "./log.js";
import type { FrameInclusion } from "./verdict/service.js";

/**
 * Event feeder: what makes the agents act without anyone posting to them.
 *
 * The agents poll public HTTP APIs and chain reads and turn what they see into the events the Runner already
 * understands, so no other service needs to know the agents exist:
 *
 *   vault_snapshot      every FEED_VAULT_MS: Vault, PerpMarket and MarketLink accounts read from chain (ChainReader)
 *   verdict_requested   a new FramesCommitted event on the indexer (GET /v1/events) for a call on a grade M stream:
 *                       the question from /v1/calls/:id, frames and inclusion proofs from the proof worker
 *   verdict_requested   (grade F) a Grade F settle on the indexer (GET /v1/events?kind=feed_checks, internal token) that carries the
 *                       creator's signed scoreboard: the call's last committed frame is cross-checked against it (crossCheckFeed)
 *   symbols             Coin symbols from the indexer (GET /v1/coins) feed the screener's symbol_unique check
 *
 * Packs (host lines) are pulled from the house runner's public pack files by pack id (GET /packs/:id.json), listed
 * from its /status. Coin screening is wallet-signed through /studio and does not need a feeder.
 *
 * A source that fails is logged and retried on the next tick; one failing source never stops the others.
 */
export type Fetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Chain reads for vault snapshots, in the units the strategies use (u64 base units). */
export interface ChainReader {
  slot(): Promise<number>;
  vaults(): Promise<{ kind: number; mode: number; free: bigint; reserved: bigint; outstanding: bigint; paused: boolean; totalLoss: bigint; navPeak?: bigint; address: string }[]>;
  perps(): Promise<{ market: string; tempoVault: string; reserved: bigint; openInterest: bigint; cap: bigint; settled: boolean }[]>;
  markets(): Promise<{ link: string; mode: number; status: number; endTs: number; lpDeposited: bigint; lpReturned: bigint; stage: string; creator: string }[]>;
  /** Number of open disputes touching vault positions; 0 when unknown. */
  openDisputes?(): Promise<number>;
  /** What the chain says about a Call: sha256(question) as hex, the house flag, the end of the watch window (ms). */
  callFacts?(subject: string): Promise<{ questionHash: string; isHouse: boolean; watchEndsAtMs: number } | null>;
  /** True when a Verdict already exists for the subject (nothing to pay for). */
  verdictExists?(subject: string): Promise<boolean>;
}

export interface FeederConfig {
  indexerUrl?: string;
  /** The indexer's internal bearer token (INDEXER_INTERNAL_TOKEN): needed for its agent feeds (milestones, fee sweeps). */
  indexerToken?: string;
  proofUrl?: string;
  houseUrl?: string;
  /** Poll interval for events and packs. */
  pollMs?: number;
  /** Vault snapshot interval. */
  vaultMs?: number;
  /** At most this many frames go to the models (the gateway takes 2 to 8; unset = the gateway's creator Grade M default, 6). */
  framesPerVerdict?: number;
  /** Directory that survives restarts (the agents data volume): cursor, seen set and dead letters live here. Memory only when unset. */
  stateDir?: string;
  /** Failed attempts before an event goes to the dead-letter list (default 5). */
  maxAttempts?: number;
  /** First retry delay for a failing event; doubles up to maxRetryMs (defaults 5s and 5min). */
  retryBaseMs?: number;
  maxRetryMs?: number;
  /** On a first start with no saved cursor, read events only from (current slot - this many); default 9000 (about an hour). */
  bootWindowSlots?: number;
  /** Vault snapshot account scans for perps and markets are cached this long (default 120s). */
  scanMs?: number;
  /**
   * Development only: when the chain reader cannot read a call, believe the indexer's question text and house flag.
   * Off by default: without chain facts no model is asked (the call goes to the staked panel).
   */
  trustIndexer?: boolean;
  /** A Grade F settle with no recorded scoreboard is waited for this long (ms after its settle time, default 120000), then skipped. */
  feedGraceMs?: number;
  /** A verdict is requested only after the call's watch window ended (ms since epoch, from the indexer). */
  requireWatchEnded?: boolean;
}

export interface FeederDeps {
  handle: (evt: unknown) => Promise<unknown>;
  fetch?: Fetch;
  chain?: ChainReader;
  logger?: Logger;
  now?: () => number;
  /**
   * Seed for choosing which committed frames the models see, derived from something the creator cannot know when the frames are
   * captured (main.ts: the verdict key's signature over the call and its committed frame root). Without one a fresh random seed
   * is used. Never derived from the frame root alone: the creator knows that before the window ends.
   */
  /** The gateway's frame limits (GET /v1/limits); the creator Grade M default sets how many frames a verdict uses when framesPerVerdict is unset. */
  frameLimits?: () => Promise<{ min: number; max: number; defaultCreatorGradeM: number } | undefined>;
  sampleSeed?: (subject: string, root: string) => Uint8Array | Promise<Uint8Array>;
  /** Bearer token for the house runner or indexer when they have one (none today: public reads). */
}

/** `m` distinct indices of `n` frames: one drawn from each of m equal strata of the window, by a hash PRNG keyed with `seed`. */
export function sampleFrameIndices(n: number, m: number, seed: Uint8Array): number[] {
  const out: number[] = [];
  for (let k = 0; k < m; k++) {
    const lo = Math.floor((k * n) / m);
    const hi = Math.max(lo, Math.floor(((k + 1) * n) / m) - 1);
    const r = createHash("sha256").update(seed).update(`|${k}`).digest().readUInt32BE(0);
    out.push(lo + (r % (hi - lo + 1)));
  }
  return out;
}

/** A request that must not be retried and must not reach a model (the call goes to the staked panel). */
class FailClosed extends Error {}
/** Not ready yet (watch window open): retried later without counting as a failure. */
class WaitError extends Error {}

const KIND = ["sentinel", "oracle", "tempo", "herald"] as const;
const MODE = ["play", "real"] as const;

function hexOf(v: unknown): string | null {
  if (typeof v === "string" && /^[0-9a-f]{64}$/i.test(v)) return v.toLowerCase();
  if (Array.isArray(v) && v.length === 32 && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) return Buffer.from(v as number[]).toString("hex");
  return null;
}

export class EventFeeder {
  private timers: NodeJS.Timeout[] = [];
  private logger: Logger;
  private fetchImpl: Fetch;
  private now: () => number;
  /** Subjects already handed to the verdict service (bounded). */
  private seenSubjects = new Set<string>();
  private seenPacks = new Set<string>();
  private cursorSlot = 0;
  /** feed_checks cursor: Grade F settles up to this slot are resolved. */
  private feedCursorSlot = 0;
  private feedCursorInitialised = false;
  private running = new Set<string>();
  /** subject -> failed attempts and when it may be tried again. */
  private attempts = new Map<string, { n: number; nextAt: number; error: string }>();
  /** Events given up on (kept for the operator; also in the state file). */
  readonly deadLetters: { subject: string; reason: string; at: string; attempts: number }[] = [];
  private cache = new Map<string, { at: number; value: unknown }>();
  private stateFile: string | null = null;
  private cursorInitialised = false;
  readonly stats = { vaultTicks: 0, verdicts: 0, feedChecks: 0, packs: 0, errors: 0 };

  constructor(private readonly cfg: FeederConfig, private readonly deps: FeederDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init) as never);
    this.now = deps.now ?? (() => Date.now());
    if (cfg.stateDir) {
      try {
        mkdirSync(cfg.stateDir, { recursive: true });
        this.stateFile = join(cfg.stateDir, "feeder-state.json");
        this.loadState();
      } catch (e) {
        this.stateFile = null;
        this.logger.log("warn", "feeder state directory unusable, state is in memory only", { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  private loadState() {
    try {
      const st = JSON.parse(readFileSync(this.stateFile!, "utf8")) as { cursorSlot?: number; feedCursorSlot?: number; seen?: string[]; packs?: string[]; dead?: { subject: string; reason: string; at: string; attempts: number }[]; attempts?: Record<string, { n: number; nextAt: number; error: string }> };
      this.cursorSlot = Number(st.cursorSlot ?? 0) || 0;
      this.cursorInitialised = true;
      if (st.feedCursorSlot !== undefined) { this.feedCursorSlot = Number(st.feedCursorSlot) || 0; this.feedCursorInitialised = true; }
      for (const x of st.seen ?? []) this.seenSubjects.add(x);
      for (const x of st.packs ?? []) this.seenPacks.add(x);
      for (const d of st.dead ?? []) this.deadLetters.push(d);
      for (const [k, v] of Object.entries(st.attempts ?? {})) this.attempts.set(k, v);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.logger.log("warn", "feeder state unreadable, starting fresh", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private saveState() {
    if (!this.stateFile) return;
    try {
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ cursorSlot: this.cursorSlot, feedCursorSlot: this.feedCursorSlot, seen: [...this.seenSubjects], packs: [...this.seenPacks].slice(-2000), dead: this.deadLetters.slice(-500), attempts: Object.fromEntries(this.attempts) }), { mode: 0o600 });
      renameSync(tmp, this.stateFile);
    } catch (e) {
      this.logger.log("warn", "feeder state not saved", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttlMs) return hit.value as T;
    const value = await fn();
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  start() {
    const poll = this.cfg.pollMs ?? 5000;
    const vault = this.cfg.vaultMs ?? 60_000;
    const every = (name: string, ms: number, fn: () => Promise<unknown>) => {
      const run = () => {
        if (this.running.has(name)) return;
        this.running.add(name);
        fn()
          .catch((e) => {
            this.stats.errors++;
            this.logger.log("warn", "feeder source failed", { source: name, error: e instanceof Error ? e.message : String(e) });
          })
          .finally(() => this.running.delete(name));
      };
      run();
      const t = setInterval(run, ms);
      t.unref?.();
      this.timers.push(t);
    };
    if (this.deps.chain) every("vaults", vault, () => this.tickVaults());
    if (this.cfg.indexerUrl && this.cfg.proofUrl) every("verdicts", poll, () => this.tickVerdicts());
    if (this.cfg.indexerUrl && this.cfg.proofUrl && this.cfg.indexerToken) every("feedchecks", poll, () => this.tickFeedChecks());
    if (this.cfg.houseUrl) every("packs", poll, () => this.tickPacks());
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private async getJson<T>(url: string): Promise<T> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await this.fetchImpl(url, { signal: ctl.signal });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return (await res.json()) as T;
    } finally {
      clearTimeout(t);
    }
  }

  /* ---------------- vault snapshots ---------------- */

  /** One snapshot event per vault, with the context its strategy reads. Exposed for tests. */
  async tickVaults(): Promise<number> {
    const chain = this.deps.chain!;
    // Vault accounts are few and read every tick. PerpMarket and MarketLink are full program scans: read only when a
    // Tempo or Oracle vault exists, and reused for scanMs (the strategies act on minutes, not seconds).
    const scanMs = this.cfg.scanMs ?? 120_000;
    const [slot, vaults, disputes] = await Promise.all([chain.slot(), chain.vaults(), this.cached("disputes", scanMs, async () => chain.openDisputes?.() ?? 0)]);
    const perps = vaults.some((v) => KIND[v.kind] === "tempo") ? await this.cached("perps", scanMs, () => chain.perps()) : [];
    const markets = vaults.some((v) => KIND[v.kind] === "oracle") ? await this.cached("markets", scanMs, () => chain.markets()) : [];
    const nowS = Math.floor(this.now() / 1000);
    const takenAt = new Date(this.now()).toISOString();
    let sent = 0;
    for (const v of vaults) {
      const kind = KIND[v.kind];
      const mode = MODE[v.mode];
      if (!kind || !mode) continue;
      const total = v.free + v.reserved + v.outstanding;
      // Drawdown from booked losses against what the vault holds plus those losses (the chain keeps no NAV peak).
      const drawdownBps = v.totalLoss > 0n && total + v.totalLoss > 0n ? Number((v.totalLoss * 10_000n) / (total + v.totalLoss)) : 0;
      const context: Record<string, unknown> = {};
      if (kind === "tempo") {
        context.perps = perps
          .filter((p) => !p.settled && p.tempoVault === v.address)
          .map((p) => ({ market: p.market, reserved: p.reserved.toString(), cap: p.cap.toString(), openInterest: p.openInterest.toString() }));
      }
      if (kind === "herald" && this.cfg.indexerUrl) {
        // Herald's inputs come from the indexer's agent feeds (P5-09): milestones of funded creator funds and the partner fees waiting in DBC pools.
        const idx = this.cfg.indexerUrl.replace(/\/$/, "");
        const headers = this.cfg.indexerToken ? { authorization: `Bearer ${this.cfg.indexerToken}` } : undefined;
        const feed = async <T>(kind: string) => this.cached(`herald:${kind}`, scanMs, async () => {
          const res = await this.fetchImpl(`${idx}/v1/events?kind=${kind}`, { signal: AbortSignal.timeout(8000), ...(headers ? { headers } : {}) });
          if (!res.ok) throw new Error(`indexer ${kind}: HTTP ${res.status}`);
          return (await res.json()) as T[];
        }).catch((e) => { this.logger.log("warn", "herald feed unavailable", { kind, error: String(e) }); return [] as T[]; });
        const [ms, fees] = await Promise.all([feed<{ coin: string; milestoneId: string; approvedByVote: boolean; requested: string; released: boolean; creator?: string }>("milestones"), feed<{ coin: string; accrued: string | null }>("fee_sweeps")]);
        context.milestones = ms.map((m) => ({ coin: m.coin, milestoneId: m.milestoneId, approvedByVote: m.approvedByVote, requested: m.requested, released: m.released, ...(m.creator ? { destination: m.creator } : {}) }));
        context.feeSweeps = fees.filter((f) => f.accrued !== null && f.accrued !== undefined).map((f) => ({ coin: f.coin, accrued: String(f.accrued) }));
      }
      if (kind === "oracle") {
        context.markets = markets
          .filter((m) => m.mode === v.mode)
          .map((m) => ({
            marketId: m.link,
            depth: (m.lpDeposited > m.lpReturned ? m.lpDeposited - m.lpReturned : 0n).toString(),
            secondsToEnd: Math.max(0, m.endTs - nowS),
            resolved: m.status !== 0,
            // Every deposit draws on the Oracle vault (an admin's and a creator-alone one alike), so what the market still holds of
            // lp_deposited - lp_returned is the vault's share. Only a resolved or void market can pay it back (collect_liquidity).
            oracleShare: (m.status !== 0 && m.lpDeposited > m.lpReturned ? m.lpDeposited - m.lpReturned : 0n).toString(),
            destination: m.stage,
            creator: m.creator,
          }));
      }
      const snapshot = { kind, mode, slot, takenAt, free: v.free.toString(), reserved: v.reserved.toString(), outstanding: v.outstanding.toString(), paused: v.paused, drawdownBps, disputesOpen: disputes };
      await this.deps.handle({ type: "vault_snapshot", snapshot, context });
      sent++;
    }
    this.stats.vaultTicks += sent;
    return sent;
  }

  /* ---------------- verdict requests ---------------- */

  async tickVerdicts(): Promise<number> {
    const idx = this.cfg.indexerUrl!.replace(/\/$/, "");
    if (!this.cursorInitialised) {
      // First start, no saved state: do not replay history (every old grade M call would cost two paid reviews).
      this.cursorInitialised = true;
      const window = this.cfg.bootWindowSlots ?? 9000;
      if (this.deps.chain && window >= 0) this.cursorSlot = Math.max(0, (await Promise.resolve().then(() => this.deps.chain!.slot()).catch(() => 0)) - window);
    }
    const events = await this.getJson<{ signature: string; seq: number; slot: number; data: Record<string, unknown> }[]>(`${idx}/v1/events?name=FramesCommitted&sinceSlot=${this.cursorSlot}&limit=100`);
    let handled = 0;
    // The cursor may only move past slots whose events are all resolved (done, skipped or dead-lettered).
    let blockedAt = Infinity;
    let resolvedMax = this.cursorSlot;
    const maxAttempts = this.cfg.maxAttempts ?? 5;
    // Oldest first. One failing event never blocks the later ones: it is retried with backoff, then dead-lettered.
    for (const e of [...events].sort((a, b) => a.slot - b.slot)) {
      const subject = String(e.data.subject ?? "");
      if (!subject || this.seenSubjects.has(subject)) {
        if (e.slot < blockedAt) resolvedMax = Math.max(resolvedMax, e.slot);
        continue;
      }
      const root = hexOf(e.data.root);
      if (!root) continue;
      const tries = this.attempts.get(subject);
      if (tries && this.now() < tries.nextAt) {
        blockedAt = Math.min(blockedAt, e.slot);
        continue;
      }
      try {
        if (await this.requestVerdict(subject, root, Number(e.data.frame_count))) handled++;
        this.remember(subject);
        this.attempts.delete(subject);
        if (e.slot < blockedAt) resolvedMax = Math.max(resolvedMax, e.slot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof WaitError) {
          // Not a failure (the watch window is still open): look again later, no attempt counted.
          blockedAt = Math.min(blockedAt, e.slot);
          continue;
        }
        if (err instanceof FailClosed) {
          this.deadLetter(subject, msg, tries?.n ?? 0);
          if (e.slot < blockedAt) resolvedMax = Math.max(resolvedMax, e.slot);
          continue;
        }
        const n = (tries?.n ?? 0) + 1;
        this.stats.errors++;
        this.logger.log("warn", "verdict request failed", { subject, attempt: n, error: msg });
        if (n >= maxAttempts) {
          this.deadLetter(subject, msg, n);
          if (e.slot < blockedAt) resolvedMax = Math.max(resolvedMax, e.slot);
        } else {
          const delay = Math.min((this.cfg.retryBaseMs ?? 5000) * 2 ** (n - 1), this.cfg.maxRetryMs ?? 300_000);
          this.attempts.set(subject, { n, nextAt: this.now() + delay, error: msg.slice(0, 200) });
          blockedAt = Math.min(blockedAt, e.slot);
        }
      }
    }
    // Stay one slot behind a pending event so the next read includes it again.
    this.cursorSlot = blockedAt === Infinity ? resolvedMax : Math.max(this.cursorSlot, Math.min(resolvedMax, blockedAt - 1));
    this.saveState();
    return handled;
  }

  /* ---------------- Grade F cross-check (the creator's signed scoreboard against the frame) ---------------- */

  /**
   * Grade F calls settle on the creator's signed feed. For every such settle the indexer serves the creator's own scoreboard at
   * verdict time (`feed`: parsed from the Bridge's signed event and verified under the key that signed the on-chain settle). This
   * tick takes the call's last committed frame from the proof worker (the scoreboard as it stood when the window closed) and hands
   * both to crossCheckFeed: a scoreboard that disagrees with the feed drops the call to grade M (a panel, or an AI moment verdict
   * when the call's question verifies against the chain). A settle with no recorded scoreboard (no scoreboard game, an unverifiable
   * value) is waited for `feedGraceMs`, then skipped: nothing is invented.
   */
  async tickFeedChecks(): Promise<number> {
    const idx = this.cfg.indexerUrl!.replace(/\/$/, "");
    const proof = this.cfg.proofUrl!.replace(/\/$/, "");
    const enc = encodeURIComponent;
    if (!this.feedCursorInitialised) {
      this.feedCursorInitialised = true;
      const window = this.cfg.bootWindowSlots ?? 9000;
      if (this.deps.chain && window >= 0) this.feedCursorSlot = Math.max(0, (await Promise.resolve().then(() => this.deps.chain!.slot()).catch(() => 0)) - window);
    }
    const res = await this.fetchImpl(`${idx}/v1/events?kind=feed_checks&sinceSlot=${this.feedCursorSlot}&limit=100`, { signal: AbortSignal.timeout(8000), headers: { authorization: `Bearer ${this.cfg.indexerToken}` } });
    if (!res.ok) throw new Error(`indexer feed_checks: HTTP ${res.status}`);
    const rows = (await res.json()) as { subject: string; slot: number; settledAt: number; feed: { home: number; away: number; label: string; abandoned?: boolean } | null }[];
    const grace = this.cfg.feedGraceMs ?? 120_000;
    const maxAttempts = this.cfg.maxAttempts ?? 5;
    let handled = 0;
    let blockedAt = Infinity;
    let resolvedMax = this.feedCursorSlot;
    for (const row of [...rows].sort((a, b) => a.slot - b.slot)) {
      const subject = String(row.subject ?? "");
      const key = `feed:${subject}`;
      if (!subject) continue;
      if (this.seenSubjects.has(key)) { if (row.slot < blockedAt) resolvedMax = Math.max(resolvedMax, row.slot); continue; }
      const tries = this.attempts.get(key);
      if (tries && this.now() < tries.nextAt) { blockedAt = Math.min(blockedAt, row.slot); continue; }
      const young = this.now() < (Number(row.settledAt) * 1000 || 0) + grace;
      try {
        if (!row.feed || row.feed.abandoned) {
          // Nothing to compare with. A scoreboard may still be on its way (the relay posts it with the settle), so wait a little.
          if (!row.feed && young) { blockedAt = Math.min(blockedAt, row.slot); continue; }
          this.logger.log("info", "grade F cross-check skipped: no creator scoreboard recorded", { subject, abandoned: Boolean(row.feed?.abandoned) });
          this.remember(key);
        } else {
          const view = await this.getJson<{ frames: { index: number; hash: string }[]; root: { hash: string } | null; frameCount: number }>(`${proof}/calls/${enc(subject)}/frames`).catch(() => null);
          if (!view || !view.root || view.frames.length < 1) {
            if (young) { blockedAt = Math.min(blockedAt, row.slot); continue; }
            this.logger.log("info", "grade F cross-check skipped: no committed frames", { subject });
            this.remember(key);
          } else {
            const last = [...view.frames].sort((a, b) => a.index - b.index).at(-1)!;
            const frame = await this.fetchFrame(proof, last.hash);
            const moment = await this.feedMoment(idx, proof, subject, view.frames).catch(() => undefined);
            await this.deps.handle({ type: "verdict_requested", grade: "F", subject, feed: { home: row.feed.home, away: row.feed.away, label: `${row.feed.label} (home is the first team named, away the second)` }, frame, ...(moment ? { moment } : {}) });
            this.stats.feedChecks++;
            handled++;
            this.remember(key);
          }
        }
        this.attempts.delete(key);
        if (row.slot < blockedAt) resolvedMax = Math.max(resolvedMax, row.slot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const n = (tries?.n ?? 0) + 1;
        this.stats.errors++;
        this.logger.log("warn", "grade F cross-check failed", { subject, attempt: n, error: msg });
        if (n >= maxAttempts) {
          this.deadLetter(key, msg, n);
          if (row.slot < blockedAt) resolvedMax = Math.max(resolvedMax, row.slot);
        } else {
          const delay = Math.min((this.cfg.retryBaseMs ?? 5000) * 2 ** (n - 1), this.cfg.maxRetryMs ?? 300_000);
          this.attempts.set(key, { n, nextAt: this.now() + delay, error: msg.slice(0, 200) });
          blockedAt = Math.min(blockedAt, row.slot);
        }
      }
    }
    this.feedCursorSlot = blockedAt === Infinity ? resolvedMax : Math.max(this.feedCursorSlot, Math.min(resolvedMax, blockedAt - 1));
    this.saveState();
    return handled;
  }

  /** One committed frame from the proof worker, re-hashed here (the worker is not trusted for what a hash names). */
  private async fetchFrame(proof: string, hash: string): Promise<{ mime: "image/jpeg"; data: string }> {
    const r = await this.fetchImpl(`${proof}/frames/${encodeURIComponent(hash)}`);
    if (!r.ok) throw new Error(`frame ${hash}: HTTP ${r.status}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== hash.toLowerCase()) throw new Error(`frame ${hash}: bytes do not hash to the committed frame`);
    return { mime: "image/jpeg", data: bytes.toString("base64") };
  }

  /**
   * The grade M fallback for a mismatch: the call's frames and its question, only when the question text hashes to the Call's
   * on-chain question_hash (otherwise undefined and a mismatch goes to the staked panel).
   */
  private async feedMoment(idx: string, proof: string, subject: string, frames: { index: number; hash: string }[]) {
    if (!this.deps.chain?.callFacts || frames.length < 2) return undefined;
    const facts = await this.deps.chain.callFacts(subject);
    const call = await this.getJson<{ question?: string } | null>(`${idx}/v1/calls/${encodeURIComponent(subject)}`).catch(() => null);
    if (!facts || !call || typeof call.question !== "string" || createHash("sha256").update(call.question, "utf8").digest("hex") !== facts.questionHash.toLowerCase()) return undefined;
    const lim = (await this.deps.frameLimits?.().catch(() => undefined)) ?? { min: 2, max: 8, defaultCreatorGradeM: 6 };
    const want = Math.min(lim.max, frames.length, Math.max(lim.min, this.cfg.framesPerVerdict ?? lim.defaultCreatorGradeM));
    const seed = this.deps.sampleSeed ? await this.deps.sampleSeed(subject, "") : randomBytes(32);
    const picked = sampleFrameIndices(frames.length, want, seed).map((i) => frames[i]!);
    return { question: call.question, frames: await Promise.all(picked.map((f) => this.fetchFrame(proof, f.hash))) };
  }

  private deadLetter(subject: string, reason: string, attempts: number) {
    this.deadLetters.push({ subject, reason: reason.slice(0, 200), at: new Date(this.now()).toISOString(), attempts });
    if (this.deadLetters.length > 500) this.deadLetters.shift();
    this.remember(subject);
    this.attempts.delete(subject);
    this.stats.errors++;
    this.logger.log("error", "verdict request dead-lettered (the call goes to the staked panel)", { subject, reason: reason.slice(0, 200) });
  }

  private remember(subject: string) {
    this.seenSubjects.add(subject);
    if (this.seenSubjects.size > 5000) this.seenSubjects.delete(this.seenSubjects.values().next().value as string);
  }

  private async requestVerdict(subject: string, root: string, frameCount: number): Promise<boolean> {
    const idx = this.cfg.indexerUrl!.replace(/\/$/, "");
    const proof = this.cfg.proofUrl!.replace(/\/$/, "");
    const enc = encodeURIComponent;
    // Nothing is paid for a call that already has a verdict.
    if (this.deps.chain?.verdictExists && (await this.deps.chain.verdictExists(subject))) return false;
    const call = await this.getJson<{ streamId: string; question: string; status: string; watchEndsAt?: number } | null>(`${idx}/v1/calls/${enc(subject)}`).catch(() => null);
    if (!call) return false;
    const stream = await this.getJson<{ grade?: string; kind?: string }>(`${idx}/v1/streams/${enc(call.streamId)}`);
    // Only grade M calls are judged by the AI pair; feed (F) calls settle on the creator's signed feed.
    if (stream.grade !== "M") return false;
    // The indexer is not trusted for the question or the house flag: the question must hash to the Call's on-chain
    // question_hash (sha256 of the UTF-8 text) and the house flag is read from the Stream account. Anything else fails closed.
    let isHouse = stream.kind === "house";
    let watchEndsAt = call.watchEndsAt;
    if (this.deps.chain?.callFacts) {
      const facts = await this.deps.chain.callFacts(subject);
      if (!facts) throw new FailClosed("call account not readable on chain");
      if (typeof call.question !== "string" || createHash("sha256").update(call.question, "utf8").digest("hex") !== facts.questionHash.toLowerCase()) {
        throw new FailClosed("indexer question text does not match the on-chain question hash");
      }
      isHouse = facts.isHouse;
      watchEndsAt = facts.watchEndsAtMs || watchEndsAt;
    } else if (!this.cfg.trustIndexer) {
      throw new FailClosed("no chain reader to verify the question against the on-chain hash");
    }
    if (this.cfg.requireWatchEnded !== false && watchEndsAt && watchEndsAt > this.now()) throw new WaitError("watch window not over yet");
    const view = await this.getJson<{ frames: { index: number; hash: string }[]; root: { hash: string } | null; frameCount: number }>(`${proof}/calls/${enc(subject)}/frames`);
    if (!view.root || view.root.hash !== root || view.frames.length !== frameCount) throw new Error("proof worker frames do not match the committed root yet");
    const lim = (await this.deps.frameLimits?.().catch(() => undefined)) ?? { min: 2, max: 8, defaultCreatorGradeM: 6 };
    const want = Math.min(lim.max, Math.max(lim.min, this.cfg.framesPerVerdict ?? lim.defaultCreatorGradeM));
    if (view.frames.length < 2) return false;
    // One frame from each of `want` equal parts of the window (so the models see the whole window), at a position the creator
    // cannot predict: the seed comes from a secret (see FeederDeps.sampleSeed), not from the public frame root.
    const seed = this.deps.sampleSeed ? await this.deps.sampleSeed(subject, root) : randomBytes(32);
    const pickIdx = sampleFrameIndices(view.frames.length, Math.min(want, view.frames.length), seed);
    const chosen = pickIdx.map((i) => view.frames[i]!);
    this.logger.log("info", "verdict frames sampled", { subject, frameCount: view.frames.length, indices: pickIdx, seed: createHash("sha256").update(seed).digest("hex").slice(0, 16) });
    const frames: { mime: "image/jpeg"; data: string }[] = [];
    const inclusion: FrameInclusion[] = [];
    for (const f of chosen) {
      const res = await this.fetchImpl(`${proof}/frames/${enc(f.hash)}`);
      if (!res.ok) throw new Error(`frame ${f.hash}: HTTP ${res.status}`);
      frames.push({ mime: "image/jpeg", data: Buffer.from(await res.arrayBuffer()).toString("base64") });
      const p = await this.getJson<{ index: number; frameCount: number; path: FrameInclusion["path"] }>(`${proof}/calls/${enc(subject)}/proof/${enc(f.hash)}`);
      inclusion.push({ index: p.index, frameCount: p.frameCount, path: p.path });
    }
    const creatorAuthored = !isHouse;
    await this.deps.handle({ type: "verdict_requested", grade: "M", subject, question: call.question, frames, committedRoot: root, inclusion, creatorAuthored });
    this.stats.verdicts++;
    return true;
  }

  /* ---------------- host packs ---------------- */

  async tickPacks(): Promise<number> {
    const house = this.cfg.houseUrl!.replace(/\/$/, "");
    const status = await this.getJson<unknown>(`${house}/status`);
    const ids = findPackIds(status);
    let n = 0;
    for (const id of new Set(ids)) {
      if (this.seenPacks.has(id) || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) continue;
      // The public pack (house-sim Pack): entries[].question is the public question, answers are only committed.
      const pack = await this.getJson<{ root?: string; entries?: { question?: { index?: number; text?: string; item?: string } }[] }>(`${house}/packs/${id}.json`);
      const questions = (pack.entries ?? [])
        .map((e, i) => ({ id: String(e.question?.index ?? i), prompt: String(e.question?.text ?? "") }))
        .filter((q) => q.prompt);
      if (!questions.length) continue;
      await this.deps.handle({ type: "pack_committed", pack: { packId: id, root: pack.root ?? "", questions } });
      this.seenPacks.add(id);
      this.saveState();
      this.stats.packs++;
      n++;
    }
    return n;
  }
}

/** Every pack id the house runner's status mentions (a "packId" field anywhere in the JSON). */
export function findPackIds(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || !v || typeof v !== "object") return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === "packId" && typeof x === "string") out.push(x);
    else findPackIds(x, out, depth + 1);
  }
  return out;
}
