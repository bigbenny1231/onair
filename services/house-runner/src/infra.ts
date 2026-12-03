/** Clock, feed key, beacon sources, chain adapter and disk stores for the house runner. */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  BEACON_MIN_DELAY_MS,
  bytesToHex,
  hexToBytes,
  OPEN_MS,
  LocalTestBeacon,
  QUICKNET,
  randomBytes,
  roundTimeMs,
  signerFromSeed,
  verifyBeacon,
  type ChannelName,
  type DrandChain,
  type FeedSigner,
  type ReplayBundle,
} from "@onair/house-sim";

/* ---------------- Clock ---------------- */

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

/**
 * Follows a local solana-test-validator's clock (HOUSE_CLOCK=chain; local test beacon only). open_call takes
 * lock_at from the validator's clock, and a loaded test validator lags wall time by a second or two, so a
 * runner on wall time fixes a different drand round than the chain and every window voids (the runner's
 * clock-skew check). This clock samples the Clock sysvar's unix_timestamp (whole seconds): each sample bounds
 * the offset from below (chain time is the sampled second plus some fraction), so the offset is the largest
 * bound seen recently plus half a slot. Changes are slewed and now() never goes backwards.
 */
export class ChainClock implements Clock {
  private bounds: number[] = [];
  private offset = 0;
  private target = 0;
  private last = 0;
  private readonly read: () => Promise<number>;
  private readonly wall: () => number;
  constructor(readUnixSecs: () => Promise<number>, wall: () => number = Date.now) {
    this.read = readUnixSecs;
    this.wall = wall;
  }
  now(): number {
    this.last = Math.max(this.last, Math.round(this.wall() + this.offset));
    return this.last;
  }
  /** Current offset from wall time, ms (negative when the chain lags). */
  get offsetMs(): number {
    return this.offset;
  }
  async sample(): Promise<void> {
    const t0 = this.wall();
    const secs = await this.read();
    const mid = (t0 + this.wall()) / 2;
    this.bounds.push(secs * 1000 - mid);
    if (this.bounds.length > 40) this.bounds.shift();
    this.target = Math.max(...this.bounds) + 200;
    // slew at most 100 ms per sample once calibrated, so window timing never jumps
    const step = this.target - this.offset;
    this.offset += this.bounds.length <= 12 ? step : Math.max(-100, Math.min(100, step));
  }
  /** Sample for `ms` before the runner starts, so the first window already uses the chain's time. */
  async calibrate(ms = 3000, everyMs = 200): Promise<void> {
    const end = this.wall() + ms;
    while (this.wall() < end) {
      await this.sample();
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }
}

/**
 * With HOUSE_CLOCK=chain: the earliest open time at or after `at` whose lock target (lock + BEACON_MIN_DELAY)
 * falls 60% into a beacon period. open_call takes lock_at from the validator's whole-second clock when the
 * transaction lands, which runs up to about a second behind the runner's lockAtMs; with the target that far
 * into the period both still fix the same round. Waits at most one period.
 */
export function alignOpenToRound(chain: DrandChain, at: number): number {
  const periodMs = chain.period * 1000;
  const want = Math.round(periodMs * 0.6);
  const phase = (((Math.round(at) + OPEN_MS + BEACON_MIN_DELAY_MS - chain.genesis * 1000) % periodMs) + periodMs) % periodMs;
  return Math.round(at) + ((want - phase + periodMs) % periodMs);
}

export class ManualClock implements Clock {
  t: number;
  constructor(t: number) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  set(t: number): void {
    this.t = t;
  }
}

/* ---------------- Feed key ---------------- */

/**
 * The house feed key signs opens, inputs, checkpoints and verdicts. Production loads a 32-byte
 * Ed25519 seed from HOUSE_FEED_KEY_FILE (hex, mode 0600, on the house box only). Without one, an
 * in-memory key is generated for local runs; it is never written anywhere.
 */
export function loadFeedSigner(env: NodeJS.ProcessEnv, log: (m: string) => void): { signer: FeedSigner; ephemeral: boolean } {
  const file = env.HOUSE_FEED_KEY_FILE;
  if (file) {
    const hex = readFileSync(file, "utf8").trim();
    const seed = hexToBytes(hex);
    if (seed.length !== 32) throw new Error("HOUSE_FEED_KEY_FILE must hold a 32-byte hex Ed25519 seed");
    return { signer: signerFromSeed(seed), ephemeral: false };
  }
  // A throwaway key can never be the house creator's registered feed key: with the Solana adapter that is a misconfiguration.
  if (env.CHAIN_ADAPTER === "solana") throw new Error("CHAIN_ADAPTER=solana needs HOUSE_FEED_KEY_FILE (the house creator's feed key); an in-memory key would sign windows nobody can verify");
  log("No HOUSE_FEED_KEY_FILE: using an in-memory feed key for this process only (local runs).");
  return { signer: signerFromSeed(randomBytes(32)), ephemeral: true };
}

/* ---------------- Beacon sources ---------------- */

export interface BeaconSource {
  readonly chain: DrandChain;
  readonly label: string;
  /** Resolves with the verified signature (hex) for `round`, or rejects. Call at or after the round time. */
  get(round: number): Promise<string>;
  /** Optional: start fetching `round` as soon as it is published, so the answer is usually ready when the channel asks. */
  prefetch?(round: number): void;
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * drand HTTP relays (api.drand.sh, drand.cloudflare.com, ...), BLS-verified before use. All relays are asked at once (the first verified answer
 * wins, the rest are aborted) with a short timeout each, and the relay that answered last time is asked first: one slow or dead relay can no
 * longer eat the few seconds a window has before its start tick (it used to be 2.5 s per relay, one after the other).
 */
export class HttpBeaconSource implements BeaconSource {
  readonly chain: DrandChain;
  readonly label = "drand quicknet (HTTP)";
  private urls: string[];
  private fetchImpl: FetchLike;
  private cache = new Map<number, Promise<string>>();
  private timeoutMs: number;
  private now: () => number;
  /** The relay that last gave a verified round; asked first, and its attempt is the one that starts with no delay. */
  lastGood: string | null = null;

  constructor(opts: { urls?: string[]; chain?: DrandChain; fetchImpl?: FetchLike; timeoutMs?: number; now?: () => number } = {}) {
    this.urls = opts.urls ?? ["https://api.drand.sh", "https://drand.cloudflare.com", "https://api2.drand.sh", "https://api3.drand.sh"];
    this.chain = opts.chain ?? QUICKNET;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = opts.timeoutMs ?? 1_000;
    this.now = opts.now ?? Date.now;
  }

  get(round: number): Promise<string> {
    let p = this.cache.get(round);
    if (!p) {
      p = this.fetchRound(round);
      this.cache.set(round, p);
      p.catch(() => this.cache.delete(round));
      if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value as number);
    }
    return p;
  }

  /** Fetches the round the moment it is published (a failed early fetch is dropped from the cache: the channel's own retry asks again). */
  prefetch(round: number): void {
    const wait = roundTimeMs(this.chain, round) + 50 - this.now();
    const go = () => void this.get(round).catch(() => undefined);
    if (wait <= 0) return go();
    setTimeout(go, wait).unref?.();
  }

  private async fetchRound(round: number): Promise<string> {
    const urls = this.lastGood && this.urls.includes(this.lastGood) ? [this.lastGood, ...this.urls.filter((u) => u !== this.lastGood)] : this.urls;
    const ctls: AbortController[] = [];
    const attempt = async (base: string): Promise<string> => {
      const ctl = new AbortController();
      ctls.push(ctl);
      const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${base}/${this.chain.hash}/public/${round}`, { signal: ctl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { round?: number; signature?: string };
        if (body.round !== round || typeof body.signature !== "string") throw new Error("unexpected body");
        if (!verifyBeacon(this.chain, round, body.signature)) throw new Error("BLS signature did not verify");
        this.lastGood = base;
        return body.signature.toLowerCase();
      } catch (e) {
        throw new Error(`${base}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      return await Promise.any(urls.map(attempt));
    } catch (e) {
      const errors = e instanceof AggregateError ? e.errors.map((x: unknown) => (x instanceof Error ? x.message : String(x))) : [e instanceof Error ? e.message : String(e)];
      throw new Error(`drand round ${round} unavailable (${errors.join("; ")})`);
    } finally {
      // The winner is in (or all failed): stop the slower requests.
      for (const c of ctls) c.abort();
    }
  }
}

/** LOCAL TEST BEACON (not drand) for offline runs and tests. Publishes a round only once its time has come. */
export class LocalBeaconSource implements BeaconSource {
  readonly chain: DrandChain;
  readonly label = "LOCAL TEST BEACON (not drand)";
  private beacon: LocalTestBeacon;
  private clock: Clock;
  failRounds = new Set<number>();

  constructor(beacon: LocalTestBeacon, clock: Clock) {
    this.beacon = beacon;
    this.chain = beacon.chain;
    this.clock = clock;
  }

  async get(round: number): Promise<string> {
    if (this.failRounds.has(round)) throw new Error(`round ${round} withheld (test)`);
    if (this.clock.now() < roundTimeMs(this.chain, round)) throw new Error(`round ${round} not published yet`);
    const sig = this.beacon.sign(round);
    if (!verifyBeacon(this.chain, round, sig)) throw new Error("local beacon failed to verify");
    return sig;
  }
}

/* ---------------- Chain adapter ---------------- */

export interface OpenCallArgs {
  channel: ChannelName;
  windowId: number;
  questionId: number;
  question: string;
  secretHash: string;
  openAtMs: number;
  lockAtMs: number;
  /**
   * The window secret (appended in wave 2). The Solana adapter needs it at open to seal the on-chain
   * window commitment sha256("ONAIR_WINDOW_V1\0" || call || secret). It stays in this process and is
   * never logged or written anywhere before the verdict reveals it.
   */
  secret?: Uint8Array;
}

export interface SettleArgs {
  channel: ChannelName;
  windowId: number;
  outcome: "YES" | "NO";
  drandRound: number;
  verdictMsg: Uint8Array;
  verdictSig: Uint8Array;
  checkpointRoot: string;
  bundleUrl: string;
}

/**
 * Every on-chain write the house runner makes. Wave 2 implements this against onair_calls
 * (open_call / lock_call / settle via onair_proof settle_feed with the Ed25519 precompile) and
 * onair_proof (commit_questions for the config root and pack roots, reveal for the secret).
 */
export interface ChainAdapter {
  commitHouseConfig(args: { configRoot: string; parts: { key: string; value: string }[] }): Promise<void>;
  commitPack(args: { packId: string; root: string; count: number }): Promise<void>;
  /**
   * P4-02: commits sha256(open message || bind checkpoint digest) right after open_call (onair_proof commit_questions, kind CONFIG_ROOT, subject =
   * base58(hash), the same instruction as every other root commit; no program change). Rejects when it did not land: the window is then voided
   * before it locks. An adapter without it plays windows without the chain-level anchor (verify() reports `openAnchor` for whoever checks).
   */
  commitOpenAnchor?(args: { channel: ChannelName; windowId: number; hash: string }): Promise<void>;
  /** Resolves once the call exists on chain, with the chain's own lock time when it has one (the drand round comes from it). */
  openCall(args: OpenCallArgs): Promise<void | { lockAtMs: number }>;
  lockCall(args: { channel: ChannelName; windowId: number; drandRound: number; lockAtMs: number }): Promise<void>;
  settle(args: SettleArgs): Promise<void>;
  voidCall(args: { channel: ChannelName; windowId: number; reason: string }): Promise<void>;
  /** The on-chain call opened for a window, once known (the feed carries it so viewers can find the bundle). */
  callFor?(channel: ChannelName, windowId: number): string | undefined;
  /**
   * The window's open did not complete as far as the runner knows (timeout, send error, no call recorded), but the
   * transaction may still have landed. Looks on chain for the call it would have made and voids whatever it finds, so a
   * stake never sits in an orphan call nobody settles. Idempotent; resolves once reconciled.
   */
  abandonOpen?(a: { channel: ChannelName; windowId: number; reason: string }): Promise<void>;
  /** The mode of the channel's stream: Real-mode streams never open calls on LLM headline games. Unknown = treated as real. */
  modeFor?(channel: ChannelName): "play" | "real" | undefined;
  /** The stream's no-reveal void record (void bits, last void in unix seconds), read when open_call is refused for the void-rate limit. */
  voidRecord?(channel: ChannelName): Promise<{ voidBits: number; lastVoidAt: number } | null>;
  /** The error of the window's last failed open_call, when the adapter resolved that call without the call existing. */
  openError?(channel: ChannelName, windowId: number): string | undefined;
  /** A reason no window may open now (the house keeper is out of SOL), with how long to wait before asking again; null when opening is fine. */
  openBlock?(channel: ChannelName): { reason: string; retryMs: number } | null;
}

/** No-op adapter that logs every call as one JSON line (and to a file when given). */
export class LoggingChainAdapter implements ChainAdapter {
  calls: { kind: string; at: number; args: Record<string, unknown> }[] = [];
  private file: string | null;
  private log: (m: string) => void;

  constructor(opts: { file?: string; log?: (m: string) => void } = {}) {
    this.file = opts.file ?? null;
    this.log = opts.log ?? (() => undefined);
    if (this.file) mkdirSync(dirname(this.file), { recursive: true });
  }

  private record(kind: string, args: object): Promise<void> {
    const clean = JSON.parse(JSON.stringify(args, (_k, v) => (v instanceof Uint8Array ? bytesToHex(v) : v))) as Record<string, unknown>;
    const entry = { kind, at: Date.now(), args: clean };
    this.calls.push(entry);
    if (this.calls.length > 5000) this.calls.splice(0, 1000);
    const line = JSON.stringify(entry);
    if (this.file) appendFileSync(this.file, line + "\n");
    this.log(`[chain] ${kind} ${"channel" in clean ? `${clean.channel} #${clean.windowId}` : ""}`);
    return Promise.resolve();
  }

  commitHouseConfig(a: Parameters<ChainAdapter["commitHouseConfig"]>[0]) {
    return this.record("commitHouseConfig", a);
  }
  commitPack(a: Parameters<ChainAdapter["commitPack"]>[0]) {
    return this.record("commitPack", a);
  }
  commitOpenAnchor(a: { channel: ChannelName; windowId: number; hash: string }) {
    return this.record("commitOpenAnchor", a);
  }
  openCall(a: OpenCallArgs): Promise<void | { lockAtMs: number }> {
    const { secret: _sealed, ...rest } = a;
    return this.record("openCall", rest);
  }
  lockCall(a: Parameters<ChainAdapter["lockCall"]>[0]) {
    return this.record("lockCall", a);
  }
  settle(a: SettleArgs) {
    return this.record("settle", a);
  }
  voidCall(a: Parameters<ChainAdapter["voidCall"]>[0]) {
    return this.record("voidCall", a);
  }
  abandonOpen(a: { channel: ChannelName; windowId: number; reason: string }) {
    return this.record("abandonOpen", a);
  }
  /** Nothing is at stake on the logging adapter. */
  modeFor(): "play" {
    return "play";
  }
}

/* ---------------- Stores ---------------- */

function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export class DiskStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  bundlePath(channel: ChannelName, windowId: number): string {
    if (!Number.isSafeInteger(windowId) || windowId < 0) throw new Error("bad window id");
    return join(this.dir, "bundles", channel, `${windowId}.json`);
  }

  writeBundle(b: ReplayBundle): string {
    const p = this.bundlePath(b.channel, b.windowId);
    writeAtomic(p, JSON.stringify(b));
    return p;
  }

  readBundle(channel: ChannelName, windowId: number): string | null {
    const p = this.bundlePath(channel, windowId);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  async readBundleAsync(channel: ChannelName, windowId: number): Promise<string | null> {
    const p = this.bundlePath(channel, windowId);
    try {
      return await readFile(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  writeJson(rel: string, value: unknown): void {
    writeAtomic(join(this.dir, rel), JSON.stringify(value));
  }

  readJson<T>(rel: string): T | null {
    const p = join(this.dir, rel);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as T;
  }

  /** Names of the files in a directory under the store (no recursion), or [] when it does not exist. */
  list(rel: string): string[] {
    const p = join(this.dir, rel);
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  }

  /** Really deletes a file (remove() blanks it). */
  delete(rel: string): void {
    rmSync(join(this.dir, rel), { force: true });
  }

  /**
   * Deletes the replay bundles older than `maxAgeMs` (by file time) and returns how many went. Voids, state, packs, pause and pending-settle
   * files are never touched: a bundle is only a cache of what the signed events already say (the relay's archive keeps the events), and
   * the newest `keepNewest` bundles of each channel stay whatever their age, so a quiet channel keeps something to show.
   */
  pruneBundles(maxAgeMs: number, now = Date.now(), keepNewest = 50): number {
    let removed = 0;
    for (const ch of this.list("bundles")) {
      const rows = this.list(`bundles/${ch}`)
        .filter((f) => /^\d+\.json$/.test(f))
        .map((f) => {
          try {
            return { f, t: statSync(join(this.dir, "bundles", ch, f)).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { f: string; t: number } => !!x)
        .sort((a, b) => b.t - a.t);
      for (const r of rows.slice(keepNewest)) {
        if (now - r.t > maxAgeMs) {
          rmSync(join(this.dir, "bundles", ch, r.f), { force: true });
          removed += 1;
        }
      }
    }
    return removed;
  }

  remove(rel: string): void {
    const p = join(this.dir, rel);
    if (existsSync(p)) writeAtomic(p, "null");
  }
}
