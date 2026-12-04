/**
 * Show Coin figures read off the chain (nothing published by hand): holders and top holders from the coin's SPL token
 * accounts, the price from its Meteora DBC pool, and the 24 h change from price samples kept in Postgres.
 *
 * Holders. Show Coins are Token-2022 mints (onair_coins opens their pools with initialize_virtual_pool_with_token2022 and
 * checks TOKEN_2022_ID); the loop reads the mint's owner program and scans that program's token accounts of the mint:
 * Token-2022 with a memcmp on the mint at offset 0 and no dataSize (accounts with extensions are longer than 165 bytes:
 * an ATA carries ImmutableOwner), the classic Token program with dataSize 165 + the same memcmp. The rule:
 *   - an account counts when it is initialized (or frozen) and holds amount > 0;
 *   - it is a person's when its owner is an on-curve address (a wallet key). Owners that are program addresses (off-curve
 *     PDAs) are not people and are left out: the DBC pool's base vault (owned by the pool authority), the migrated DAMM
 *     pool's vault, the coin's holder_base, vote escrows. The pool's base vault and Coin.damm_base_vault are also left out
 *     by address, whatever their owner;
 *   - tokens a wallet locked in a holder vote (VoteLock) or staked against a spend vote (VetoStake) sit in the vote's
 *     escrow (a PDA) but are still that wallet's: they are added back to the voter / vetoer;
 *   - a wallet with several token accounts counts once, with their sum. A smart-wallet vault that is itself a PDA is
 *     not counted (it cannot be told apart from a program's account).
 * `holders` is the number of such wallets (0 is a real answer: nobody holds any); top holders are the ten largest.
 *
 * Price. (sqrtPrice / 2^64)^2 x 10^decimals / quotePerSol, the app's coinCurve.ts priceAtSqrt: SOL-equivalent per whole
 * token, quotePerSol 1e8 for Play (points / 100) and 1e9 for Real (lamports). A sample is stored every `sampleEverySecs`.
 * A migrated pool no longer prices on its curve, so it is not sampled (its change is unknown).
 *
 * Change. change = (price now - price then) / price then, where "then" is the sample nearest to 24 h ago (within
 * CHANGE_TOLERANCE_S). A coin younger than 24 h is measured since launch, against the price at the config's
 * sqrt_start_price (basis "since_launch"). Neither available (the indexer has no sample that old): unknown (null).
 *
 * Refresh. One pass every `everyMs` (60 s): all pools in one getMultipleAccounts per 100. A coin's holders are read again
 * when its pool's sqrt price moved since the last read (a swap: the indexer does not follow the DBC program, so this is how
 * it sees one), when an onair_coins vote / veto event touched it, or when the last read is `holdersMaxAgeS` old (30 min: a re-read
 * with nothing moved is a getProgramAccounts on the token program, the costliest call on a metered RPC). RPC load is
 * bounded: no mint is read twice within `minHoldersGapS` (60 s; a move or event waits for the next pass after that), a pass
 * reads at most `maxHolderReads` mints (10, the longest unread first), an event wakes the loop no sooner than `minWakeGapMs`
 * (15 s) after the last pass ended, and a failing read backs off per mint (doubling from one pass up to 30 min). Holders are
 * only read with the pool and its config in hand (the base vault to leave out, the decimals to scale by).
 * Vote locks are read from the indexed VoteLock / VetoStake rows: when one of them is newer than the token-account read (a
 * lock or veto that landed after it), the count could book the same tokens twice, so it is not stored and the coin is read
 * again once; the second read is stored whatever.
 */
import { address, getAddressDecoder, isOffCurveAddress } from "@solana/kit";
import type { Db, EventRow, Json } from "./db.ts";
import { DBC_PROGRAM } from "./pool-fees.ts";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
/** SPL token account: mint 0..32, owner 32..64, amount u64 at 64, state u8 at 108 (Token-2022 may append extensions after 165). */
export const TOKEN_ACCOUNT_LEN = 165;
/** What the holder scan fetches of each account: owner, amount and state (bytes 32..109); the mint is the memcmp filter. */
export const TOKEN_SLICE = { offset: 32, length: 77 } as const;

/** VirtualPool (idls/dbc.json PoolState after the 8 byte discriminator): base_vault, sqrt_price (u128), is_migrated. */
export const DBC_POOL_BASE_VAULT_OFFSET = 168;
export const DBC_POOL_SQRT_PRICE_OFFSET = 280;
export const DBC_POOL_IS_MIGRATED_OFFSET = 305;
/** PoolConfig: token_decimal (u8) and sqrt_start_price (u128). */
export const DBC_CONFIG_TOKEN_DECIMAL_OFFSET = 235;
export const DBC_CONFIG_SQRT_START_PRICE_OFFSET = 392;

export const DAY_S = 86_400;
/** How far from exactly 24 h ago the reference sample may be. */
export const CHANGE_TOLERANCE_S = 3600;
/** A current price older than this is not used for a change (the loop has not read the pool for a while). */
export const PRICE_FRESH_S = 15 * 60;
const TOP_N = 10;
const QUOTE_PER_SOL = [1e8, 1e9];
const Q64 = 2 ** 64;

const u128 = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);

/* ---------------- pure parts ---------------- */

export interface TokenAcct { address: string; owner: string; amount: bigint }

/**
 * A token account from its TOKEN_SLICE bytes (owner 0..32, amount at 32, state at 76), or null when the slice is short or the
 * account is uninitialized. The scan's memcmp on the mint at offset 0 already rules out other mints and non-account data.
 */
export function parseTokenSlice(addr: string, slice: Uint8Array, owner: (b: Uint8Array) => string): TokenAcct | null {
  if (slice.length < TOKEN_SLICE.length || slice[TOKEN_SLICE.length - 1] === 0) return null;
  const b = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength);
  return { address: addr, owner: owner(slice.subarray(0, 32)), amount: b.readBigUInt64LE(32) };
}

/** Whether a token-account owner is a person's wallet: an on-curve key (program addresses are off-curve). */
export function isPersonOwner(owner: string): boolean {
  try { return !isOffCurveAddress(address(owner)); } catch { return false; }
}

export interface TopHolder { wallet: string; name: string; amount: number }
export interface HolderFigures { holders: number; top: TopHolder[] }

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/**
 * Holders and top holders by the rule above. `amount` of a top holder is in millions of whole tokens (the app's Coin
 * supply unit), `exclude` are token-account addresses never counted (the pool's vaults), `locks` tokens held for a
 * wallet in a vote escrow.
 */
export function countHolders(accts: TokenAcct[], o: { exclude?: Iterable<string>; locks?: { wallet: string; amount: bigint }[]; decimals: number; isPerson?: (owner: string) => boolean; top?: number }): HolderFigures {
  const ex = new Set(o.exclude ?? []);
  const person = o.isPerson ?? isPersonOwner;
  const by = new Map<string, bigint>();
  const add = (w: string, a: bigint) => { if (a > 0n && person(w)) by.set(w, (by.get(w) ?? 0n) + a); };
  for (const t of accts) if (!ex.has(t.address)) add(t.owner, t.amount);
  for (const l of o.locks ?? []) add(l.wallet, l.amount);
  const unit = 10 ** o.decimals * 1e6;
  const top = [...by].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : 1)).slice(0, o.top ?? TOP_N)
    .map(([wallet, a]) => ({ wallet, name: short(wallet), amount: +(Number(a) / unit).toPrecision(6) }));
  return { holders: by.size, top };
}

/** The base mint's decimals as the app reads them (coinCurve decimalsOf): the config's, else 6. */
export const decimalsOf = (d: number) => (Number.isInteger(d) && d > 0 && d <= 18 ? d : 6);

/** SOL-equivalent per whole token at a sqrt price (the app's coinCurve priceAtSqrt): mode 0 Play (1e8 per SOL-eq), 1 Real (1e9). */
export function priceAtSqrt(sqrt: bigint, decimals: number, mode: number): number {
  return (Number(sqrt) / Q64) ** 2 * 10 ** decimalsOf(decimals) / (QUOTE_PER_SOL[mode] ?? 1e9);
}

export interface PoolRead { sqrtPrice: bigint; baseVault: string; migrated: boolean; config: string }
export function parsePool(owner: string, data: Uint8Array, toAddr: (b: Uint8Array) => string): PoolRead | null {
  if (owner !== DBC_PROGRAM || data.length < DBC_POOL_IS_MIGRATED_OFFSET + 1) return null;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return { config: toAddr(data.subarray(72, 104)), baseVault: toAddr(data.subarray(DBC_POOL_BASE_VAULT_OFFSET, DBC_POOL_BASE_VAULT_OFFSET + 32)), sqrtPrice: u128(b, DBC_POOL_SQRT_PRICE_OFFSET), migrated: data[DBC_POOL_IS_MIGRATED_OFFSET] !== 0 };
}
export interface ConfigRead { decimals: number; sqrtStartPrice: bigint }
export function parseConfig(owner: string, data: Uint8Array): ConfigRead | null {
  if (owner !== DBC_PROGRAM || data.length < DBC_CONFIG_SQRT_START_PRICE_OFFSET + 16) return null;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return { decimals: data[DBC_CONFIG_TOKEN_DECIMAL_OFFSET]!, sqrtStartPrice: u128(b, DBC_CONFIG_SQRT_START_PRICE_OFFSET) };
}

export type ChangeBasis = "24h" | "since_launch";
export interface CoinChange { change: number; basis: ChangeBasis; since: number }

/**
 * The coin's change as a fraction: against the sample nearest to 24 h ago, or since launch for a coin younger than 24 h.
 * null when the price now is unknown or stale, the pool migrated, or no reference exists.
 */
export function coinChange(s: { price: number | null; priceAt: number | null; startPrice: number | null; launchedAt: number | null; migrated: boolean }, ref: { at: number; price: number } | null, nowS: number): CoinChange | null {
  if (s.migrated || s.price == null || !(s.price > 0) || s.priceAt == null || nowS - s.priceAt > PRICE_FRESH_S) return null;
  if (s.launchedAt != null && s.launchedAt > 0 && nowS - s.launchedAt < DAY_S) {
    return s.startPrice != null && s.startPrice > 0 ? { change: (s.price - s.startPrice) / s.startPrice, basis: "since_launch", since: s.launchedAt } : null;
  }
  if (!ref || !(ref.price > 0) || Math.abs(ref.at - (nowS - DAY_S)) > CHANGE_TOLERANCE_S) return null;
  return { change: (s.price - ref.price) / ref.price, basis: "24h", since: ref.at };
}

/* ---------------- chain and store ---------------- */

export interface RawAccount { owner: string; data: Uint8Array }
export interface CoinChain {
  /** Raw accounts (missing ones absent). */
  accounts(addresses: string[]): Promise<Map<string, RawAccount>>;
  /** Every token account of `mint` under `tokenProgram` (filtered by memcmp on the mint; dataSize 165 for the classic program). */
  tokenAccounts(mint: string, tokenProgram: string): Promise<{ slot: number; accounts: TokenAcct[] }>;
}

export type StatsDb = Pick<Db, "accountsByName" | "account" | "q">;

interface CoinRef { coin: string; mint: string; mode: number; pool: string; dammVault: string | null; createdAt: number | null }

const DEFAULT_KEY = "11111111111111111111111111111111";
const VOTE_EVENTS = new Set(["CoinVoteCast", "VoteUnlocked", "VetoStaked", "VetoReleased", "VoteVetoed", "VoteExecuted", "CoinRegistered"]);

export interface CoinStatsOptions {
  db: StatsDb;
  chain: CoinChain;
  log?: (m: string, x?: Record<string, unknown>) => void;
  /** unix seconds */
  now?: () => number;
  everyMs?: number;
  sampleEverySecs?: number;
  holdersMaxAgeS?: number;
  minHoldersGapS?: number;
  maxHolderReads?: number;
  minWakeGapMs?: number;
}

export class CoinStats {
  private readonly db: StatsDb;
  private readonly chain: CoinChain;
  private readonly log: (m: string, x?: Record<string, unknown>) => void;
  private readonly now: () => number;
  readonly everyMs: number;
  readonly sampleEverySecs: number;
  readonly holdersMaxAgeS: number;
  readonly minHoldersGapS: number;
  readonly maxHolderReads: number;
  readonly minWakeGapMs: number;
  /** per mint: the sqrt price at the last stored holders read and when that read was */
  private readonly seen = new Map<string, { sqrt: bigint | null; at: number }>();
  /** per mint: when its token accounts were last read (stored or not), for the minimum gap */
  private readonly lastRead = new Map<string, number>();
  /** coins whose last read was dropped for a newer vote lock (read again once, then stored) */
  private readonly lockRetry = new Set<string>();
  /** vote addresses from events whose Vote row is not indexed yet, with the passes they waited */
  private readonly voteWaits = new Map<string, number>();
  private readonly backoff = new Map<string, { fails: number; until: number }>();
  private readonly lastSample = new Map<string, number>();
  private readonly configs = new Map<string, ConfigRead>();
  private readonly mintProgram = new Map<string, string>();
  private readonly dirty = new Set<string>();
  private lastPrune = 0;
  private wake: (() => void) | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: CoinStatsOptions) {
    this.db = o.db; this.chain = o.chain; this.log = o.log ?? (() => undefined);
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.everyMs = o.everyMs ?? 60_000; this.sampleEverySecs = o.sampleEverySecs ?? 300; this.holdersMaxAgeS = o.holdersMaxAgeS ?? 1800;
    this.minHoldersGapS = o.minHoldersGapS ?? 60; this.maxHolderReads = o.maxHolderReads ?? 10; this.minWakeGapMs = o.minWakeGapMs ?? 15_000;
  }

  /** An onair_coins event that moves tokens into or out of a vote escrow, or a new coin: read that coin's holders soon. */
  noteEvent(e: Pick<EventRow, "program" | "name" | "data">): void {
    if (e.program !== "onair_coins" || !VOTE_EVENTS.has(e.name)) return;
    const d = e.data as Json;
    if (typeof d.coin === "string") this.dirty.add(d.coin);
    else if (typeof d.vote === "string") { if (!this.voteWaits.has(d.vote)) this.voteWaits.set(d.vote, 0); }
    else return;
    if (!this.wakeTimer) this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.wake?.(); }, 3000);
  }

  private backedOff(key: string, now: number) { const b = this.backoff.get(key); return !!b && now < b.until; }
  private failed(key: string, now: number, e: unknown) {
    const fails = (this.backoff.get(key)?.fails ?? 0) + 1;
    const wait = Math.min(1800, Math.round(this.everyMs / 1000) * 2 ** (fails - 1));
    this.backoff.set(key, { fails, until: now + wait });
    this.log("coin stats read failed", { key, fails, retryInS: wait, error: String((e as Error)?.message ?? e).slice(0, 300) });
  }

  private async coins(): Promise<CoinRef[]> {
    return (await this.db.accountsByName("Coin")).filter((r) => typeof r.data.base_mint === "string" && typeof r.data.pool === "string").map((r) => ({
      coin: r.address, mint: String(r.data.base_mint), mode: Number(r.data.mode ?? 0), pool: String(r.data.pool),
      dammVault: r.data.damm_base_vault && r.data.damm_base_vault !== DEFAULT_KEY ? String(r.data.damm_base_vault) : null,
      createdAt: Number(r.data.created_at) > 0 ? Number(r.data.created_at) : null,
    }));
  }

  /** Tokens held for wallets in this coin's vote escrows (VoteLock per voter, VetoStake per vetoer). */
  private async locks(coin: string): Promise<{ wallet: string; amount: bigint; slot: number }[]> {
    const big = (v: unknown) => { try { return BigInt(String(v ?? "0")); } catch { return 0n; } };
    const out: { wallet: string; amount: bigint; slot: number }[] = [];
    for (const l of await this.db.accountsByName("VoteLock", "AND data->>'coin' = $2", [coin])) out.push({ wallet: String(l.data.voter), amount: big(l.data.amount), slot: Number(l.slot) || 0 });
    const votes = (await this.db.accountsByName("Vote", "AND data->>'coin' = $2", [coin])).map((v) => v.address);
    if (votes.length) for (const v of await this.db.accountsByName("VetoStake", "AND data->>'vote' = ANY($2)", [votes])) out.push({ wallet: String(v.data.vetoer), amount: big(v.data.amount), slot: Number(v.slot) || 0 });
    return out;
  }

  private async program(mint: string): Promise<string> {
    const have = this.mintProgram.get(mint);
    if (have) return have;
    const a = (await this.chain.accounts([mint])).get(mint);
    if (!a) throw new Error(`mint ${mint} not found`);
    if (a.owner !== TOKEN_2022_PROGRAM_ID && a.owner !== TOKEN_PROGRAM_ID) throw new Error(`mint ${mint} is owned by ${a.owner}, not a token program`);
    this.mintProgram.set(mint, a.owner);
    return a.owner;
  }

  /**
   * Reads one coin's holders now and stores them; null (nothing stored) when a vote lock row is newer than the token-account
   * read and this coin has not been read again for that yet.
   */
  async refreshHolders(c: CoinRef, exclude: string[], decimals: number): Promise<HolderFigures | null> {
    const { slot, accounts } = await this.chain.tokenAccounts(c.mint, await this.program(c.mint));
    const locks = await this.locks(c.coin);
    if (locks.some((l) => l.slot > slot) && !this.lockRetry.has(c.coin)) { this.lockRetry.add(c.coin); return null; }
    this.lockRetry.delete(c.coin);
    const fig = countHolders(accounts, { exclude: [...exclude, ...(c.dammVault ? [c.dammVault] : [])], locks, decimals });
    const at = this.now();
    await this.db.q(
      `INSERT INTO coin_stats (mint, holders, top, holders_at, holders_slot) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (mint) DO UPDATE SET holders = EXCLUDED.holders, top = EXCLUDED.top, holders_at = EXCLUDED.holders_at, holders_slot = EXCLUDED.holders_slot, updated_at = now()`,
      [c.mint, fig.holders, JSON.stringify(fig.top), at, slot],
    );
    return fig;
  }

  /** One pass: every coin's pool (price, sample), then the holders of the coins that need it. */
  async tick(): Promise<void> {
    const now = this.now();
    const coins = await this.coins();
    if (!coins.length) return;
    // Votes named by events: their coin once the Vote row is indexed; an unresolved one waits (up to 30 passes) instead of being dropped.
    for (const [v, waited] of [...this.voteWaits]) {
      const a = await this.db.account(v);
      if (a && typeof a.data.coin === "string") { this.dirty.add(a.data.coin); this.voteWaits.delete(v); }
      else if (waited >= 30) this.voteWaits.delete(v);
      else this.voteWaits.set(v, waited + 1);
    }
    let pools = new Map<string, RawAccount>();
    if (!this.backedOff("pools", now)) {
      try {
        pools = await this.chain.accounts(coins.map((c) => c.pool));
        this.backoff.delete("pools");
      } catch (e) { this.failed("pools", now, e); }
    }
    const reads = new Map<string, PoolRead>();
    for (const c of coins) { const a = pools.get(c.pool); const p = a ? parsePool(a.owner, a.data, addrOf) : null; if (p) reads.set(c.coin, p); }
    const want = [...new Set([...reads.values()].map((p) => p.config).filter((k) => !this.configs.has(k)))];
    if (want.length && !this.backedOff("configs", now)) {
      try {
        const got = await this.chain.accounts(want);
        for (const k of want) { const a = got.get(k); const cfg = a ? parseConfig(a.owner, a.data) : null; if (cfg) this.configs.set(k, cfg); }
        this.backoff.delete("configs");
      } catch (e) { this.failed("configs", now, e); }
    }
    const due: { c: CoinRef; p: PoolRead; cfg: ConfigRead; last: number }[] = [];
    for (const c of coins) {
      const p = reads.get(c.coin);
      const cfg = p ? this.configs.get(p.config) : undefined;
      if (p && cfg) {
        const price = priceAtSqrt(p.sqrtPrice, cfg.decimals, c.mode);
        const startPrice = cfg.sqrtStartPrice > 0n ? priceAtSqrt(cfg.sqrtStartPrice, cfg.decimals, c.mode) : null;
        await this.db.q(
          `INSERT INTO coin_stats (mint, price, sqrt_price, price_at, start_price, launched_at, migrated) VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (mint) DO UPDATE SET price = EXCLUDED.price, sqrt_price = EXCLUDED.sqrt_price, price_at = EXCLUDED.price_at, start_price = EXCLUDED.start_price,
             launched_at = EXCLUDED.launched_at, migrated = EXCLUDED.migrated, updated_at = now()`,
          [c.mint, price, p.sqrtPrice.toString(), now, startPrice, c.createdAt, p.migrated],
        );
        const last = this.lastSample.get(c.mint) ?? (await this.lastSampleAt(c.mint));
        if (!p.migrated && price > 0 && now - last >= this.sampleEverySecs) {
          await this.db.q("INSERT INTO coin_prices (mint, at, price, sqrt_price) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [c.mint, now, price, p.sqrtPrice.toString()]);
          this.lastSample.set(c.mint, now);
        }
      }
      // Holders: after a swap (the pool's sqrt price moved), a vote / veto event, or when the last read is old; only with the pool and
      // its config read (no guessed decimals, the vault known), never twice within minHoldersGapS, and not while backing off.
      if (!p || !cfg) continue;
      const s = this.seen.get(c.mint);
      const wanted = !s || s.sqrt !== p.sqrtPrice || this.dirty.has(c.coin) || this.lockRetry.has(c.coin) || now - s.at >= this.holdersMaxAgeS;
      const last = this.lastRead.get(c.mint);
      if (!wanted || this.backedOff(c.mint, now) || (last !== undefined && now - last < this.minHoldersGapS)) continue;
      due.push({ c, p, cfg, last: last ?? -1 });
    }
    // At most maxHolderReads per pass, the longest unread first (never read before them all); the rest wait for the next pass.
    due.sort((a, b) => a.last - b.last);
    for (const { c, p, cfg } of due.slice(0, this.maxHolderReads)) {
      this.lastRead.set(c.mint, now);
      const wasDirty = this.dirty.delete(c.coin); // an event during the read marks it again
      try {
        const fig = await this.refreshHolders(c, [p.baseVault], cfg.decimals);
        if (fig) this.seen.set(c.mint, { sqrt: p.sqrtPrice, at: now });
        this.backoff.delete(c.mint);
      } catch (e) { if (wasDirty) this.dirty.add(c.coin); this.failed(c.mint, now, e); }
    }
    if (now - this.lastPrune >= 3600) { this.lastPrune = now; await this.db.q("DELETE FROM coin_prices WHERE at < $1", [now - 8 * DAY_S]); }
  }

  private async lastSampleAt(mint: string): Promise<number> {
    const r = await this.db.q<{ at: number | null }>("SELECT max(at) AS at FROM coin_prices WHERE mint = $1", [mint]);
    const at = Number(r[0]?.at ?? 0) || 0;
    this.lastSample.set(mint, at);
    return at;
  }

  /** Passes every `everyMs` (sooner after a vote event) until `signal` aborts; a failing pass is logged and the loop goes on. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try { await this.tick(); } catch (e) { this.log("coin stats pass failed", { error: String((e as Error)?.message ?? e).slice(0, 300) }); }
      const ended = Date.now();
      await new Promise<void>((r) => {
        let t = setTimeout(done, this.everyMs);
        function done() { clearTimeout(t); signal.removeEventListener("abort", done); r(); }
        // An event wakes the loop early, but never sooner than minWakeGapMs after the last pass ended.
        this.wake = () => {
          const left = this.minWakeGapMs - (Date.now() - ended);
          if (left <= 0) done();
          else { clearTimeout(t); t = setTimeout(done, Math.min(left, Math.max(0, this.everyMs - (Date.now() - ended)))); }
        };
        signal.addEventListener("abort", done, { once: true });
      });
      this.wake = null;
    }
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
  }
}

/* ---------------- RPC ---------------- */

const addrDec = getAddressDecoder();
export const addrOf = (b: Uint8Array): string => addrDec.decode(b);

interface RpcLike {
  getMultipleAccounts(a: unknown[], o: unknown): { send(): Promise<{ value: ({ owner: string; data: [string, string] } | null)[] }> };
  getProgramAccounts(p: unknown, o: unknown): { send(): Promise<unknown> };
}

/** The CoinChain over a @solana/kit RPC (the indexer's OnairClient.rpc). */
export function rpcCoinChain(rpc: RpcLike, commitment: "confirmed" | "finalized" = "confirmed"): CoinChain {
  return {
    async accounts(addresses) {
      const out = new Map<string, RawAccount>();
      for (let i = 0; i < addresses.length; i += 100) {
        const batch = addresses.slice(i, i + 100);
        const { value } = await rpc.getMultipleAccounts(batch.map((a) => address(a)), { encoding: "base64", commitment }).send();
        value.forEach((a, j) => { if (a) out.set(batch[j]!, { owner: String(a.owner), data: Uint8Array.from(Buffer.from(a.data[0], "base64")) }); });
      }
      return out;
    },
    async tokenAccounts(mint, tokenProgram) {
      const filters: unknown[] = [{ memcmp: { offset: 0n, bytes: mint, encoding: "base58" } }];
      if (tokenProgram === TOKEN_PROGRAM_ID) filters.unshift({ dataSize: BigInt(TOKEN_ACCOUNT_LEN) });
      const res = (await rpc.getProgramAccounts(address(tokenProgram), { encoding: "base64", commitment, withContext: true, dataSlice: TOKEN_SLICE, filters }).send()) as
        { context: { slot: bigint | number }; value: { pubkey: string; account: { data: [string, string] } }[] };
      const accounts: TokenAcct[] = [];
      for (const r of res.value) {
        const t = parseTokenSlice(String(r.pubkey), Uint8Array.from(Buffer.from(r.account.data[0], "base64")), addrOf);
        if (t) accounts.push(t);
      }
      return { slot: Number(res.context.slot), accounts };
    },
  };
}
