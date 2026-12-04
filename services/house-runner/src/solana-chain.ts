/**
 * Solana ChainAdapter for the house runner: writes every house window to onair_calls and
 * onair_proof on chain.
 *
 *   commitHouseConfig  onair_proof commit_questions(subject = config root, kind CONFIG_ROOT)
 *   commitPack         onair_proof commit_questions(subject = pack root, kind CONFIG_ROOT)
 *   commitOpenAnchor   onair_proof commit_questions(subject = base58(anchor), kind CONFIG_ROOT), right after open_call (P4-02)
 *   openCall           onair_calls open_call + onair_proof commit_questions(kind WINDOW) in one tx
 *                      (a Real-mode stream also passes the resolver registry: TooFewResolvers below 6).
 *                      The on-chain sealed secret is the window commitment
 *                      sha256("ONAIR_WINDOW_V1\0" || call || secret) (SIGNED_MESSAGES.md 3).
 *   lockCall           onair_calls lock_call (permissionless; records the drand round)
 *   settle             onair_proof reveal_window, then Ed25519 precompile + settle_feed (Grade R,
 *                      evidence root = checkpoint root) + onair_calls settle_call in one tx, so a
 *                      call never sits with a verdict and no settlement. If that does not fit or
 *                      settle_call is not due yet, the verdict goes alone and settle_call follows
 *                      as soon as the program accepts it.
 *   voidCall           onair_calls void_forward signed by the keeper (OPEN calls before lock_at only)
 *
 * Writes run on one serial queue per channel so the tick loop never waits on the network, and
 * every step is idempotent (it reads chain state first), so a retry or a second runner is safe.
 * Failures are logged, never thrown into the runner: a call the house cannot settle voids on
 * chain at its reveal deadline (settle_call / the keeper) and everyone is refunded.
 *
 * Account wiring for every instruction lives in chain/onair-ix.ts (shared with the agents and
 * the keeper), so instruction changes land in one module.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AccountRole, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { bytesToHex, type ChannelName, type FeedSigner } from "@onair/house-sim";
import { explainRpcError, rpcStats, type RpcStats } from "./rpc-stats.ts";
export { explainRpcError };
import { base58Encode, fromHex, pubkeyBytes, toHex } from "./chain/idl-codec.ts";
import {
  CALL_PHASE,
  COMMIT_KIND,
  ChainError,
  GRADE,
  OUTCOME,
  OnairClient,
  WINDOW_DOMAIN,
  concat,
  loadKeypairFile,
  signerFromEd25519,
  type CallAccount,
  type ProgramIds,
  type StreamAccount,
  type VerdictAccount,
} from "./chain/onair-client.ts";
import { bondShortMessage, OnairIx, type MarketLinkAccount } from "./chain/onair-ix.ts";
import type { ChainAdapter, OpenCallArgs, SettleArgs } from "./infra.ts";
import { MARKET_OUTCOME_CODE, type HouseMarket, type MarketChain, type MarketOutcome } from "./market-resolver.ts";

const sha256 = (...parts: Uint8Array[]) => new Uint8Array(createHash("sha256").update(concat(...parts)).digest());
const utf8 = (s: string) => new TextEncoder().encode(s);

/** Window commitment posted at open (onair_proof messages::window_commitment). */
export function windowCommitment(call: string, secret: Uint8Array): Uint8Array {
  if (secret.length !== 32) throw new Error("window secret must be 32 bytes");
  return sha256(WINDOW_DOMAIN, pubkeyBytes(call), secret);
}

/** Fields of the signed house VERDICT message (HOUSE_FEED.md), by offset. */
export function parseVerdictMessage(msg: Uint8Array) {
  const TAG = "ONAIR/HOUSE/VERDICT/v1";
  if (msg.length !== 218 || new TextDecoder().decode(msg.subarray(0, TAG.length)) !== TAG) throw new Error("not a house verdict message");
  const dv = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  return {
    channel: msg[22]!,
    windowId: Number(dv.getBigUint64(23, true)),
    drandRound: dv.getBigUint64(31, true),
    drandSignature: msg.slice(39, 87),
    secret: msg.slice(87, 119),
    checkpointRoot: msg.slice(183, 215),
    outcome: msg[215]!,
  };
}

export interface SolanaHouseChainOptions {
  rpcUrl: string;
  /** onair_calls keeper (or the streams' operator): opens and voids calls, pays every fee. */
  keeper: TransactionSigner | (() => Promise<TransactionSigner>);
  /** The house feed key; must equal the house Creator's feed_key on chain. */
  feed: FeedSigner;
  /** House authority pubkey (Creator PDA = [creator, authority]). */
  houseAuthority: string;
  /** Stream account per channel. */
  streams: Partial<Record<ChannelName, string>>;
  /**
   * Wave 1g: house market liquidity planned per mode (base units). House markets count against the house creator's
   * core bond (125% of the liquidity at the 80% cap); the runner checks it at start and reports a short bond.
   */
  marketLiquidity?: { play?: bigint; real?: bigint };
  /** Sentinel seed per side on each call (base units); 0 = none. Needs the Sentinel allowance. */
  seedEach?: bigint;
  programIds?: ProgramIds;
  commitment?: "confirmed" | "finalized";
  /** Where windowId -> call address is kept across restarts. */
  stateFile?: string;
  /** How long to keep retrying a step the chain answers "too early" for, ms. */
  earlyRetryMs?: number;
  pollMs?: number;
  /** Retry rate-limited (429) and briefly failing RPC requests a few times, quickly (a shared public RPC such as devnet's). */
  rpcRetry?: boolean;
  /** Below this keeper balance (lamports) no window opens: "house keeper out of SOL" (HOUSE_KEEPER_MIN_LAMPORTS, default 0.05 SOL). */
  keeperMinLamports?: bigint;
  /** How often the keeper balance and the bond room are read again, ms (default 60 s). */
  watchMs?: number;
  /** Settle sends: micro-lamports per compute unit (default 100000), re-send every this many ms (default 2000), stop retrying this long before the reveal deadline (default 15000). */
  settlePriorityFee?: number;
  settleRebroadcastMs?: number;
  settleMarginMs?: number;
  log?: (m: string) => void;
}

/** What one house window costs the keeper, measured on devnet: the Call and Commitment accounts' rent (never refunded for commitments). */
export const WINDOW_RENT_ESTIMATE_LAMPORTS = 11_000_000n;
export const DEFAULT_KEEPER_MIN_LAMPORTS = 50_000_000n;
/** The keeper cannot pay: a send fails with one of these (the chain adapter then blocks opening until the balance is read again). */
const OUT_OF_FUNDS = /insufficient (funds|lamports)|attempt to debit an account but found no record of a prior credit|InsufficientFunds/i;
/** Settle failures a retry cannot clear. */
const PERMANENT_SETTLE = /already holds outcome|has no call on chain|does not exist|is missing|is not a house creator|is not registered/;

type Step = () => Promise<void>;

/** A void in progress: the call's lock time once read. A pre-lock void stops retrying a second before it. */
interface VoidCtl { lockAtMs: number }
const VOID_CUTOFF_BEFORE_LOCK_MS = 1_000;
function pastVoidWindow(ctl: VoidCtl): boolean {
  return ctl.lockAtMs > 0 && Date.now() >= ctl.lockAtMs - VOID_CUTOFF_BEFORE_LOCK_MS;
}

/** Config root commit errors that waiting cannot fix (a wrong key set or a conflicting commitment): the retry loop stops on these. */
const PERMANENT_CONFIG_ERROR = /holds a different hash|is not registered|is not a house creator|feed key is .* but this runner signs/;

/** SPL Memo v2. */
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address;

/**
 * Byte offset of MarketLink.creator (8 discriminator + pm_market 32 + pm_market_id 8 + stream 32 + segment 4 + kind, mode, status, outcome 1
 * each): the house's own links are listed with one getProgramAccounts filtered there.
 */
export const MARKET_LINK_CREATOR_OFFSET = 88;
/** onair_proof params::MARKET_VERDICT_LATEST_SECS: the bound when ProofConfig.market_verdict_secs is 0. */
export const DEFAULT_MARKET_VERDICT_SECS = 3 * 3600;

export class SolanaHouseChain implements ChainAdapter, MarketChain {
  readonly client: OnairClient;
  readonly ixs: OnairIx;
  private readonly o: SolanaHouseChainOptions;
  private readonly feedSigner: TransactionSigner;
  private readonly feedAddress: string;
  private keeper: TransactionSigner | null = null;
  private creator: string | null = null;
  private readonly queues = new Map<string, Promise<void>>();
  /** Lane steps queued and not yet run: zero means every chain write has settled (the house drains before it stops). */
  private busySteps = 0;
  /** The last open_call failures by window (decoded by the channel: HouseVoidRate pauses opening), newest last. */
  private readonly openErrors = new Map<string, string>();
  private calls: Record<string, Record<string, string>> = {};
  /** Calls the runner voided: settle() refuses them even if asked later (persisted with the call map). */
  private voided = new Set<string>();
  /** Calls whose open_call was sent but not confirmed (send errored or timed out; the tx may still have landed): windowId -> call. */
  private pending: Record<string, Record<string, string>> = {};
  private streamModes: Partial<Record<ChannelName, "play" | "real">> = {};
  readonly failures: { step: string; error: string; at: number }[] = [];
  /** Last house bond check per mode (wave 1g), shown on /status. */
  bond: { mode: "play" | "real"; ok: boolean; bond: string; exposure: string; room: string; planned: string; message: string }[] = [];
  private readonly log: (m: string) => void;
  /** The keeper's last read balance (lamports) and when; null until the first read. */
  keeperLamports: bigint | null = null;
  keeperCheckedAt = 0;
  private watchTimer: NodeJS.Timeout | null = null;

  constructor(o: SolanaHouseChainOptions) {
    this.o = o;
    this.log = o.log ?? (() => undefined);
    this.client = new OnairClient({ rpcUrl: o.rpcUrl, commitment: o.commitment ?? "confirmed", programIds: o.programIds, pollMs: o.pollMs, rpcRetry: o.rpcRetry });
    this.ixs = new OnairIx(this.client);
    this.feedAddress = base58Encode(o.feed.publicKey);
    this.feedSigner = signerFromEd25519(this.feedAddress, (m) => o.feed.sign(m));
    if (o.stateFile && existsSync(o.stateFile)) {
      const saved = JSON.parse(readFileSync(o.stateFile, "utf8")) as Record<string, unknown>;
      const { __voided, __pending, ...calls } = saved as { __voided?: string[]; __pending?: Record<string, Record<string, string>> } & typeof this.calls;
      this.calls = calls;
      this.voided = new Set(__voided ?? []);
      this.pending = __pending ?? {};
    }
  }

  /**
   * Wave 1g: does the house creator's core bond cover its planned market liquidity (and what is already out)?
   * Logs a plain message when it is short; the market deposit would otherwise fail ExposureCapExceeded.
   */
  async checkBond(): Promise<SolanaHouseChain["bond"]> {
    const out: SolanaHouseChain["bond"] = [];
    for (const [mode, name] of [[0, "play"], [1, "real"]] as const) {
      const planned = this.o.marketLiquidity?.[name] ?? 0n;
      const b = await this.ixs.creatorBond(this.o.houseAuthority, mode, planned);
      if (planned === 0n && b.bond === 0n) continue;
      const message = bondShortMessage(b, "The house");
      out.push({ mode: name, ok: b.ok, bond: String(b.bond), exposure: String(b.exposure), room: String(b.room), planned: String(planned), message });
      this.log(b.ok ? `house bond (${name}): ${b.bond} covers ${b.exposure} out + ${planned} planned market liquidity` : `house bond (${name}) is short: ${message}`);
    }
    this.bond = out;
    return out;
  }

  private async loadKeeper(): Promise<TransactionSigner> {
    if (!this.keeper) this.keeper = typeof this.o.keeper === "function" ? await this.o.keeper() : this.o.keeper;
    return this.keeper;
  }

  private keeperMin(): bigint {
    return this.o.keeperMinLamports ?? DEFAULT_KEEPER_MIN_LAMPORTS;
  }

  /** Reads the keeper's balance (it pays every window's rent and every fee). Failures keep the last value. */
  async refreshKeeper(): Promise<bigint | null> {
    try {
      const keeper = await this.loadKeeper();
      const { value } = await this.client.rpc.getBalance(keeper.address as never, { commitment: "confirmed" }).send();
      const was = this.keeperLowNow();
      this.keeperLamports = BigInt(value as unknown as bigint | number);
      this.keeperCheckedAt = Date.now();
      if (was && !this.keeperLowNow()) this.log(`[chain] house keeper topped up (${this.keeperLamports} lamports): opening resumes`);
      else if (!was && this.keeperLowNow()) this.log(`[chain] house keeper is out of SOL (${this.keeperLamports} lamports, minimum ${this.keeperMin()}): opening paused until it is topped up`);
    } catch (e) {
      this.log(`[chain] keeper balance read failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return this.keeperLamports;
  }

  private keeperLowNow(): boolean {
    return this.keeperLamports !== null && this.keeperLamports < this.keeperMin();
  }

  /**
   * Why the channel must not open a window now, or null. A keeper below the minimum balance cannot pay the window's rent: opening then fails
   * (and each failure used to void a window). The channel pauses (with this reason on /status) and the check repeats until the balance is read above the minimum.
   */
  openBlock(_channel?: ChannelName): { reason: string; retryMs: number } | null {
    if (this.keeperLowNow()) return { reason: "house keeper out of SOL", retryMs: 15_000 };
    return null;
  }

  /** Reads the keeper balance and the bond room now and then every watchMs (default 60 s); stopped by close(). */
  startWatch(): void {
    if (this.watchTimer) return;
    const every = this.o.watchMs ?? 60_000;
    void this.refreshKeeper();
    this.watchTimer = setInterval(() => {
      void this.refreshKeeper();
      // The bond room moves with every window's exposure and every top-up: keep /status honest (Real-mode caps read it).
      if (this.creator) void this.checkBond().catch((e: Error) => this.log(`house bond check failed: ${e.message}`));
    }, every);
    this.watchTimer.unref?.();
  }

  /**
   * For /status: whether the house config root is on chain (no window opens before it) and the last few failed chain steps, so an
   * operator can see WHY windows void without shell access. Addresses in the error text stay (they are public); URLs and file paths do not (an RPC URL can carry an API key,
   * a path shows the box layout).
   */
  health(): { configCommitted: boolean; recentFailures: { step: string; error: string; at: number }[]; recentOpens: SolanaHouseChain["recentOpens"]; rpc: RpcStats; keeperLamports: string | null; keeperCheckedAt: number | null; keeperMinLamports: string; estimatePerWindowLamports: string; windowsLeft: number | null; keeperLow: boolean } {
    const clean = (m: string) => explainRpcError(m).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").replace(/(^|[\s'"(=])\/[\w.\-/]{2,}/g, "$1<path>").slice(0, 600);
    return {
      configCommitted: !this.configRequested || this.configCommitted,
      recentFailures: this.failures.slice(-5).map((f) => ({ step: f.step, error: clean(f.error), at: f.at })),
      recentOpens: [...this.recentOpens],
      rpc: rpcStats(),
      keeperLamports: this.keeperLamports === null ? null : String(this.keeperLamports),
      keeperCheckedAt: this.keeperCheckedAt || null,
      keeperMinLamports: String(this.keeperMin()),
      estimatePerWindowLamports: String(WINDOW_RENT_ESTIMATE_LAMPORTS),
      windowsLeft: this.keeperLamports === null ? null : Number(this.keeperLamports / WINDOW_RENT_ESTIMATE_LAMPORTS),
      keeperLow: this.keeperLowNow(),
    };
  }

  /** The call account a window was opened as, if it was. */
  callFor(channel: ChannelName, windowId: number): string | undefined {
    return this.calls[channel]?.[String(windowId)];
  }

  /** Counts a lane step from queueing until it has run, so queuesIdle() says when no chain write is pending. */
  private tracked(step: Promise<void>): Promise<void> {
    this.busySteps += 1;
    return step.finally(() => {
      this.busySteps -= 1;
    });
  }

  /** True when no queued chain write is pending (the drain on shutdown waits for this). */
  queuesIdle(): boolean {
    return this.busySteps === 0;
  }

  /** The error of the window's last failed open_call (undefined when it did not fail); the channel reads it to decode HouseVoidRate. */
  openError(channel: ChannelName, windowId: number): string | undefined {
    return this.openErrors.get(`${channel}:${windowId}`);
  }

  /**
   * The house stream's no-reveal void record (P1-04): the void bits of its recent calls and when the last no-reveal void happened.
   * One account read; null when the stream cannot be read.
   */
  async voidRecord(channel: ChannelName): Promise<{ voidBits: number; lastVoidAt: number } | null> {
    const s = await this.client.account<StreamAccount>("onair_calls", this.stream(channel), "Stream").catch(() => null);
    return s ? { voidBits: Number(s.void_bits), lastVoidAt: Number(s.last_void_at) } : null;
  }

  /** Waits until every queued write has run (tests, shutdown). */
  async drain(): Promise<void> {
    for (;;) {
      const all = [...this.queues.values()];
      await Promise.all(all);
      if ([...this.queues.values()].every((p, i) => p === all[i]) && this.queues.size === all.length) return;
    }
  }

  private async ready(): Promise<{ keeper: TransactionSigner; creator: string }> {
    await this.loadKeeper();
    if (!this.creator) {
      const creator = await this.client.pdas.core.creator(this.o.houseAuthority);
      const c = await this.client.account<{ feed_key: string; is_house: boolean }>("onair_core", creator, "Creator");
      if (!c) throw new Error(`house creator ${creator} is not registered`);
      if (!c.is_house) throw new Error(`creator ${creator} is not a house creator`);
      if (c.feed_key !== this.feedAddress) throw new Error(`house creator feed key is ${c.feed_key} but this runner signs with ${this.feedAddress}`);
      this.creator = creator;
      for (const [ch, addr] of Object.entries(this.o.streams) as [ChannelName, string][]) {
        const st = await this.client.account<StreamAccount>("onair_calls", addr, "Stream").catch(() => null);
        if (st) this.streamModes[ch] = st.mode === 0 ? "play" : "real";
      }
      await this.checkBond().catch((e: Error) => this.log(`house bond check failed: ${e.message}`));
    }
    return { keeper: this.keeper!, creator: this.creator };
  }

  /**
   * Posts `text` as an SPL Memo signed by the house keeper (the daily archive digest, archive-digest.ts). The keeper pays and signs, so the memo is
   * attributable to the house wallet; it rides the same send lane as the settles, so it never overtakes a window's own transactions.
   */
  async postMemo(text: string): Promise<string> {
    if (Buffer.byteLength(text) > 566) throw new Error("memo too long");
    const { keeper } = await this.ready();
    const ix = { programAddress: MEMO_PROGRAM, accounts: [{ address: keeper.address, role: AccountRole.READONLY_SIGNER, signer: keeper }], data: new TextEncoder().encode(text) } as unknown as Instruction;
    return (await this.client.send([ix], { payer: keeper, computeUnits: 60_000 })).signature;
  }

  /**
   * ZR5 (L2): the signature of a successful memo with exactly `text` among the keeper's latest transactions (null when none): lets the digest poster
   * confirm that a post which threw (a timeout can still land) did land, before it posts the same day again.
   */
  async findMemo(text: string): Promise<string | null> {
    const { keeper } = await this.ready();
    const rows = (await this.client.rpc.getSignaturesForAddress(keeper.address as never, { limit: 100, commitment: "confirmed" }).send()) as unknown as { signature: string; err: unknown; memo: string | null }[];
    const hit = rows.find((r) => (r.err === null || r.err === undefined) && typeof r.memo === "string" && r.memo.split("; ").some((m) => m.replace(/^\[\d+\]\s/, "") === text));
    return hit?.signature ?? null;
  }

  /** Like enqueue, but resolves with the step's value (undefined when it failed; the failure is logged and kept in `failures`). */
  private enqueueValue<T>(lane: string, name: string, step: () => Promise<T>): Promise<T | undefined> {
    const prev = this.queues.get(lane) ?? Promise.resolve();
    let out: T | undefined;
    const next = this.tracked(prev.then(async () => {
      try {
        out = await step();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.failures.push({ step: name, error: msg, at: Date.now() });
        if (this.failures.length > 200) this.failures.shift();
        this.log(`[chain] ${name} failed: ${msg}`);
      }
    }));
    this.queues.set(lane, next);
    return next.then(() => out);
  }

  private enqueue(lane: string, name: string, step: Step): Promise<void> {
    const prev = this.queues.get(lane) ?? Promise.resolve();
    const next = this.tracked(prev.then(async () => {
      try {
        await step();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.failures.push({ step: name, error: msg, at: Date.now() });
        if (this.failures.length > 200) this.failures.shift();
        this.log(`[chain] ${name} failed: ${msg}`);
      }
    }));
    this.queues.set(lane, next);
    return Promise.resolve();
  }

  private saveCall(channel: ChannelName, windowId: number, call: string): void {
    const ch = (this.calls[channel] ??= {});
    ch[String(windowId)] = call;
    const ids = Object.keys(ch).map(Number).sort((a, b) => a - b);
    for (const id of ids.slice(0, Math.max(0, ids.length - 500))) delete ch[String(id)];
    if (this.o.stateFile) {
      mkdirSync(dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...this.calls, __voided: [...this.voided].slice(-500), __pending: this.pending }));
      renameSync(tmp, this.o.stateFile);
    }
  }

  private persist(): void {
    if (!this.o.stateFile) return;
    mkdirSync(dirname(this.o.stateFile), { recursive: true });
    const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...this.calls, __voided: [...this.voided].slice(-500), __pending: this.pending }));
    renameSync(tmp, this.o.stateFile);
  }

  private setPending(channel: ChannelName, windowId: number, call: string | null): void {
    const ch = (this.pending[channel] ??= {});
    if (call) ch[String(windowId)] = call;
    else delete ch[String(windowId)];
    const ids = Object.keys(ch).map(Number).sort((a, b) => a - b);
    for (const id of ids.slice(0, Math.max(0, ids.length - 50))) delete ch[String(id)];
    this.persist();
  }

  /** The call for a window, whether its open is confirmed or still unconfirmed (an orphan candidate). */
  private callOrPending(channel: ChannelName, windowId: number): string | undefined {
    return this.callFor(channel, windowId) ?? this.pending[channel]?.[String(windowId)];
  }

  /** The house stream of each channel (HOUSE_STREAMS). */
  houseStreams(): Partial<Record<ChannelName, string>> {
    return { ...this.o.streams };
  }

  modeFor(channel: ChannelName): "play" | "real" | undefined {
    return this.streamModes[channel];
  }

  private stream(channel: ChannelName): string {
    const s = this.o.streams[channel];
    if (!s) throw new Error(`no stream configured for channel ${channel}`);
    return s;
  }

  /** Retries `f` while the program answers TooEarly (chain clock a second behind ours). */
  private async whenDue<T>(f: () => Promise<T>): Promise<T> {
    const end = Date.now() + (this.o.earlyRetryMs ?? 15_000);
    for (;;) {
      try {
        return await f();
      } catch (e) {
        if (!(e instanceof ChainError) || e.errorName !== "TooEarly" || Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }

  /* ---------------- commitments ---------------- */

  private async commitRoot(rootHex: string, what: string): Promise<void> {
    const { keeper, creator } = await this.ready();
    const subject = base58Encode(fromHex(rootHex));
    const commitment = await this.client.pdas.proof.commit(creator, subject, COMMIT_KIND.CONFIG_ROOT);
    // A System-owned account someone pre-funded at this PDA is not a commitment: send the commit and let `init` take it over.
    const existing = (await this.client.existsOwned("onair_proof", commitment)) ? await this.client.account<{ hash: Uint8Array }>("onair_proof", commitment, "Commitment") : null;
    if (existing) {
      if (toHex(existing.hash) !== rootHex) throw new Error(`${what} commitment ${commitment} holds a different hash`);
      return;
    }
    const ix = await this.ixs.commitQuestions({ payer: keeper, signer: this.feedSigner, creator, subject, kind: COMMIT_KIND.CONFIG_ROOT, hash: fromHex(rootHex) });
    const r = await this.client.send([ix], { payer: keeper });
    this.log(`[chain] ${what} ${rootHex.slice(0, 16)}… committed (${r.signature})`);
  }

  /** Set once commitHouseConfig is asked for; windows open only after the config root is on chain (finding 11). */
  private configRequested = false;
  private configCommitted = false;

  commitHouseConfig(a: { configRoot: string }): Promise<void> {
    this.configRequested = true;
    // Keeps trying until it lands: one failed send (a rate-limited public RPC, a dropped connection) must not leave the runner
    // unable to open any window until it is restarted. Errors that cannot clear by waiting stop the loop, and so does close().
    // Each failure is logged and shown on /status (repeats replace the previous entry, so other steps stay visible).
    return this.enqueue("config", "commitHouseConfig", async () => {
      for (let attempt = 1; !this.closed; attempt++) {
        try {
          await this.commitRoot(a.configRoot, "house config root");
          this.configCommitted = true;
          return;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const last = this.failures.at(-1);
          const entry = { step: `commitHouseConfig (try ${attempt})`, error: msg, at: Date.now() };
          if (last?.step.startsWith("commitHouseConfig")) this.failures[this.failures.length - 1] = entry;
          else { this.failures.push(entry); if (this.failures.length > 200) this.failures.shift(); }
          if (PERMANENT_CONFIG_ERROR.test(msg)) { this.log(`[chain] house config root commit failed and will not clear by retrying: ${msg}`); return; }
          this.log(`[chain] house config root commit failed (try ${attempt}): ${msg}; retrying`);
          await this.sleepUnlessClosed(Math.min(60_000, (this.o.pollMs ?? 700) * 2 ** Math.min(attempt, 7)));
        }
      }
    });
  }

  private closed = false;
  private wake: (() => void) | null = null;
  /** Stops background retry loops (the config root commit); call before drain() on shutdown. */
  close(): void {
    this.closed = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    this.wake?.();
  }
  private sleepUnlessClosed(ms: number): Promise<void> {
    return new Promise((r) => {
      const t = setTimeout(() => { this.wake = null; r(); }, ms);
      this.wake = () => { clearTimeout(t); this.wake = null; r(); };
    });
  }

  commitPack(a: { packId: string; root: string; count: number }): Promise<void> {
    return this.enqueue("config", `commitPack ${a.packId}`, () => this.commitRoot(a.root, `hilo pack ${a.packId} root`));
  }

  /**
   * P4-02: the open anchor sha256(open message || bind checkpoint digest), posted right after open_call as one more config-root style
   * commitment (subject = base58(hash)). The promise rejects when it did not land (the runner then voids the call before it locks).
   */
  commitOpenAnchor(a: { channel: ChannelName; windowId: number; hash: string }): Promise<void> {
    return this.runOnLane(`${a.channel}:open`, `commitOpenAnchor ${a.channel} #${a.windowId}`, () => this.retry(() => this.commitRoot(a.hash, `open anchor ${a.channel} #${a.windowId}`), 2));
  }

  /* ---------------- windows ---------------- */

  openCall(a: OpenCallArgs): Promise<void | { lockAtMs: number }> {
    const secret = a.secret;
    // Own lane: opening the next window never waits behind the previous window's settle retries.
    const asked = Date.now();
    return this.enqueueValue(`${a.channel}:open`, `openCall ${a.channel} #${a.windowId}`, async () => {
      const started = Date.now();
      try {
        const r = await this.openCallStep(a, secret);
        this.noteOpen(a, asked, started, true);
        return r;
      } catch (e) {
        this.noteOpen(a, asked, started, false);
        const key = `${a.channel}:${a.windowId}`;
        const text = e instanceof Error ? e.message : String(e);
        this.openErrors.set(key, text);
        // The keeper cannot pay: block opening now (the balance read corrects it as soon as it is topped up) instead of voiding a window every few seconds.
        if (OUT_OF_FUNDS.test(explainRpcError(text))) {
          this.keeperLamports = 0n;
          this.keeperCheckedAt = Date.now();
          setTimeout(() => void this.refreshKeeper(), 15_000).unref?.();
        }
        if (this.openErrors.size > 20) this.openErrors.delete(this.openErrors.keys().next().value as string);
        throw e;
      }
    });
  }

  /** The last few open_call timings, for /status: how long each waited for its lane and how long the chain took to answer. */
  readonly recentOpens: { channel: ChannelName; windowId: number; waitedMs: number; tookMs: number; ok: boolean; at: number }[] = [];
  private noteOpen(a: OpenCallArgs, asked: number, started: number, ok: boolean): void {
    const now = Date.now();
    this.recentOpens.push({ channel: a.channel, windowId: a.windowId, waitedMs: started - asked, tookMs: now - started, ok, at: now });
    if (this.recentOpens.length > 6) this.recentOpens.shift();
  }

  private async openCallStep(a: OpenCallArgs, secret: Uint8Array | undefined): Promise<void | { lockAtMs: number }> {
    {
      if (!secret) throw new Error("openCall needs the window secret to seal the on-chain commitment");
      // Wait a little for a commit in flight (the first window after start), never for the retry loop: the window voids and the next one tries again.
      if (this.configRequested && !this.configCommitted) {
        let t: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([this.queues.get("config"), new Promise((r) => { t = setTimeout(r, 8_000); })]);
        clearTimeout(t);
      }
      if (this.configRequested && !this.configCommitted) throw new Error("the house config root is not committed on chain yet; no window opens before it");
      const known = this.callFor(a.channel, a.windowId);
      if (known) return this.lockOf(known);
      const { keeper, creator } = await this.ready();
      const stream = this.stream(a.channel);
      const s = await this.client.account<StreamAccount>("onair_calls", stream, "Stream");
      if (!s) throw new Error(`stream ${stream} does not exist`);
      this.streamModes[a.channel] = s.mode === 0 ? "play" : "real";
      const call = await this.client.pdas.calls.call(stream, s.next_call);
      const hash = windowCommitment(call, secret);
      const seedEach = this.o.seedEach ?? 0n;
      const open = await this.ixs.openCall(
        { signer: keeper, stream, call, questionHash: sha256(utf8(a.question)), secretHash: hash, seedEach, mode: s.mode },
        seedEach > 0n ? await this.ixs.seedAccounts(s.mode) : {},
      );
      const commit = await this.ixs.commitQuestions({ payer: keeper, signer: this.feedSigner, creator, subject: call, kind: COMMIT_KIND.WINDOW, hash });
      // Remember the call before sending: a send that errors (a confirm timeout, an RPC drop) may still have landed, and an
      // orphan call must be found and voided (abandonOpen / voidCall / a restart), not left with stakes in it.
      this.setPending(a.channel, a.windowId, call);
      let sig = "";
      try {
        sig = (await this.client.send([open, commit], { payer: keeper, computeUnits: 400_000 })).signature;
      } catch (e) {
        // Did it land anyway? Adopt the call (its window commitment is ours) and go on as if the send had confirmed.
        const landed = await this.landedCall(call, hash);
        if (!landed) throw e;
        this.log(`[chain] open ${a.channel} #${a.windowId}: send failed (${e instanceof Error ? e.message : String(e)}) but the call landed; adopting ${call}`);
      }
      this.saveCall(a.channel, a.windowId, call);
      this.setPending(a.channel, a.windowId, null);
      this.log(`[chain] open ${a.channel} #${a.windowId} -> call ${call}${sig ? ` (${sig})` : ""}`);
      return this.lockOf(call);
    }
  }

  /** Is the call on chain with our window commitment? Looks a few times (the account may need a moment to show). */
  private async landedCall(call: string, hash: Uint8Array): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      const c = await this.client.account<CallAccount>("onair_calls", call, "Call").catch(() => null);
      if (c) return toHex(c.secret_hash) === toHex(hash);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 700));
    }
    return false;
  }

  /**
   * The chain's own lock time (ms) for a call: the drand round and the window start both derive from it. Read again on
   * an RPC error or an account that does not show yet; undefined when it stays unknown (the runner then voids the call
   * instead of playing a window on a guessed clock).
   */
  private async lockOf(call: string): Promise<{ lockAtMs: number } | void> {
    for (let i = 0; i < 4; i++) {
      const c = await this.client.account<CallAccount>("onair_calls", call, "Call").catch(() => null);
      if (c && c.lock_at) return { lockAtMs: Number(c.lock_at) * 1000 };
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 700));
    }
  }

  /**
   * The runner gave up on a window's open (timeout, error, no call recorded), but its transaction may still land or may
   * have landed unseen. Finds the call it would have made and voids it (an OPEN call, before lock_at), so nothing is
   * left holding stakes. Runs on the open lane, after the open step that may still be in flight.
   */
  abandonOpen(a: { channel: ChannelName; windowId: number; reason: string }): Promise<void> {
    let toVoid: { call: string; keeper: TransactionSigner } | null = null;
    const lookup = this.runOnLane(`${a.channel}:open`, `abandonOpen ${a.channel} #${a.windowId}`, async () => {
      const call = this.callOrPending(a.channel, a.windowId);
      if (!call) return;
      const c = await this.client.account<CallAccount>("onair_calls", call, "Call");
      if (!c) {
        // Not on chain (the send never landed and its blockhash is gone): nothing to refund.
        this.setPending(a.channel, a.windowId, null);
        return;
      }
      this.saveCall(a.channel, a.windowId, call);
      this.setPending(a.channel, a.windowId, null);
      const { keeper } = await this.ready();
      this.voided.add(call);
      this.persist();
      toVoid = { call, keeper };
    });
    // The void runs on a lane of its own: its retries must hold up neither the next window's open_call (on a slow RPC that turned
    // every late open into the next window's timeout) nor its lock and settle. An abandoned window never gets lockCall, settle or
    // voidCall, so nothing needs ordering against it. The promise settles only after the void ran, so the runner's inflight marker
    // (kept for restarts) lasts until then. A call already past lock voids at its reveal deadline anyway.
    return lookup.then(() => {
      const v = toVoid as { call: string; keeper: TransactionSigner } | null;
      if (!v) return;
      const ctl: VoidCtl = { lockAtMs: 0 };
      return this.runOnLane(`${a.channel}:abandon`, `void abandoned ${a.channel} #${a.windowId}`, () => this.retry(() => this.voidNow(v.call, v.keeper, ctl), 2, () => pastVoidWindow(ctl)));
    });
  }

  /** Like enqueue, but the returned promise settles when the step has run (its failure is logged and also rethrown). */
  private runOnLane(lane: string, name: string, step: Step): Promise<void> {
    const prev = this.queues.get(lane) ?? Promise.resolve();
    let err: unknown;
    const next = this.tracked(prev.then(async () => {
      try {
        await step();
      } catch (e) {
        err = e;
        const msg = e instanceof Error ? e.message : String(e);
        this.failures.push({ step: name, error: msg, at: Date.now() });
        if (this.failures.length > 200) this.failures.shift();
        this.log(`[chain] ${name} failed: ${msg}`);
      }
    }));
    this.queues.set(lane, next);
    return next.then(() => {
      if (err) throw err;
    });
  }

  /** A few tries for steps that fail on RPC errors; a permanent program refusal is not retried. */
  private async retry<T>(f: () => Promise<T>, tries = 4, stop?: () => boolean): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await f();
      } catch (e) {
        if (i >= tries || (e instanceof ChainError && e.permanent) || stop?.()) throw e;
        await new Promise((r) => setTimeout(r, this.o.pollMs ?? 700));
      }
    }
  }

  lockCall(a: { channel: ChannelName; windowId: number; drandRound: number; lockAtMs: number }): Promise<void> {
    return this.enqueue(a.channel, `lockCall ${a.channel} #${a.windowId}`, async () => {
      const call = this.callFor(a.channel, a.windowId);
      if (!call) throw new Error(`window #${a.windowId} has no call on chain`);
      const { keeper } = await this.ready();
      let c = await this.client.account<CallAccount>("onair_calls", call, "Call");
      if (c && c.phase === CALL_PHASE.OPEN) {
        const ix = await this.ixs.lockCall(call, c.stream);
        await this.whenDue(() => this.client.send([ix], { payer: keeper }));
        c = await this.client.account<CallAccount>("onair_calls", call, "Call");
      }
      if (c && c.drand_round !== 0n && Number(c.drand_round) !== a.drandRound) {
        this.log(`[chain] WARNING ${a.channel} #${a.windowId}: chain fixed drand round ${c.drand_round} but the runner uses ${a.drandRound} (clock skew); this window will void`);
      }
    });
  }

  /**
   * Settles a window: reveal, verdict and settle_call, each send re-broadcast and retried on a fresh blockhash, the whole step retried (it
   * re-reads the chain, so a retry is safe) until `reveal_deadline - settleMarginMs`: after that settle_call voids the call as NO_REVEAL and a
   * further send could only race it. The promise resolves when the settle landed (or there was nothing left to do) and rejects when it gave up,
   * so the runner keeps its pending-settle marker until then and a restart runs the settle again.
   */
  settle(a: SettleArgs): Promise<void> {
    // Own lane: settle retries (up to the reveal deadline) must never hold up the next window's lockCall.
    return this.runOnLane(`${a.channel}:settle`, `settle ${a.channel} #${a.windowId}`, () => this.settleWithRetry(a));
  }

  private async settleWithRetry(a: SettleArgs): Promise<void> {
    const margin = this.o.settleMarginMs ?? 15_000;
    // Until the call says its reveal deadline: the default grace is 120 s from the watch's end, and a settle starts right after it.
    let deadlineMs = Date.now() + 90_000;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.settleOnce(a, (ms) => { deadlineMs = ms; });
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const permanent = (e instanceof ChainError && e.permanent && e.errorName !== "TooEarly") || PERMANENT_SETTLE.test(msg);
        const wait = Math.min(8_000, 1_000 * 2 ** (attempt - 1));
        if (permanent || this.closed || Date.now() + wait >= deadlineMs - margin) throw e;
        this.log(`[chain] settle ${a.channel} #${a.windowId} attempt ${attempt} failed (${explainRpcError(msg).slice(0, 200)}); retrying in ${wait} ms`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  private async settleOnce(a: SettleArgs, onDeadline: (ms: number) => void): Promise<void> {
    const call = this.callFor(a.channel, a.windowId);
    if (!call) throw new Error(`window #${a.windowId} has no call on chain`);
    const { keeper, creator } = await this.ready();
    const send = (ixs: Instruction[], computeUnits?: number) =>
      this.client.send(ixs, { payer: keeper, ...(computeUnits ? { computeUnits } : {}), priorityFee: this.o.settlePriorityFee ?? 100_000, rebroadcastMs: this.o.settleRebroadcastMs ?? 2_000, freshRetry: true });
    const v = parseVerdictMessage(a.verdictMsg);
    const c = await this.client.account<CallAccount>("onair_calls", call, "Call");
    if (!c) throw new Error(`call ${call} does not exist`);
    if (c.reveal_deadline > 0n) onDeadline(Number(c.reveal_deadline) * 1000);
    if (c.phase === CALL_PHASE.SETTLED || c.phase === CALL_PHASE.VOIDED) return;
    if (this.voided.has(call)) {
      this.log(`[chain] ${a.channel} #${a.windowId} was voided by the runner; no verdict is written for it`);
      return;
    }
    if (c.phase === CALL_PHASE.OPEN) {
      await this.whenDue(async () => send([await this.ixs.lockCall(call, c.stream)]));
    }
    // A verdict is only ever written for a LOCKED call (lock_call needs lock_at, the same gate onair_proof applies
    // since wave 1f: SubjectNotReady before it), so the house never writes ahead of the subject.
    const locked = (await this.client.account<CallAccount>("onair_calls", call, "Call"))!;
    if (locked.phase !== CALL_PHASE.LOCKED) throw new Error(`call ${call} is not locked (phase ${locked.phase}); no verdict before lock`);
    if (locked.drand_round !== v.drandRound) {
      // A house call settles only on grade R with its own drand round. With no verdict written,
      // settle_call voids it (NO_REVEAL) after the reveal deadline; the keeper cranks that.
      this.log(`[chain] ${a.channel} #${a.windowId}: drand round ${v.drandRound} does not match the call's ${locked.drand_round}; leaving it to void at the reveal deadline`);
      return;
    }
    const s = (await this.client.account<StreamAccount>("onair_calls", locked.stream, "Stream"))!;
    const verdictAddr = await this.client.pdas.proof.verdict(s.creator, call);
    const window = await this.client.pdas.proof.commit(s.creator, call, COMMIT_KIND.WINDOW);
    const outcome = a.outcome === "YES" ? OUTCOME.YES : OUTCOME.NO;
    // Owned by onair_proof, not merely present: lamports sent to the PDA's address make a System-owned account there,
    // which is no verdict (init converts it), so it must not stop the house from writing one.
    if (!(await this.client.existsOwned("onair_proof", verdictAddr))) {
      const w = await this.client.account<{ revealed: boolean }>("onair_proof", window, "Commitment");
      if (!w) throw new Error(`window commitment for ${call} is missing`);
      if (!w.revealed) {
        // Its own transaction: with it, verdict + settlement would not fit in one.
        const reveal = await this.ixs.revealWindow({ feed: this.feedSigner, creator, subject: call, secret: v.secret, drandRound: v.drandRound, drandSig: v.drandSignature });
        await this.whenDue(() => send([reveal]));
      }
      const ixs = [
        ...(await this.ixs.settleFeed({
          payer: keeper, feed: this.o.feed, creator, subject: call, grade: GRADE.R, mode: s.mode, outcome,
          evidenceRoot: v.checkpointRoot, drandRound: v.drandRound, window, stream: locked.stream,
        })),
      ];
      const what = `${a.channel} #${a.windowId} ${a.outcome} (grade R, root ${bytesToHex(v.checkpointRoot).slice(0, 12)}…)`;
      // Verdict and settlement in one transaction when it fits and settle_call is due.
      try {
        const r = await send([...ixs, await this.ixs.settleCall(call)], 600_000);
        this.log(`[chain] verdict + settle ${what} ${r.signature}`);
        return;
      } catch (e) {
        if (e instanceof ChainError && e.permanent && e.errorName !== "TooEarly" && e.program !== this.client.ids.onair_calls) throw e;
      }
      const r = await send(ixs);
      this.log(`[chain] verdict ${what} ${r.signature}`);
    } else {
      const existing = await this.client.account<VerdictAccount>("onair_proof", verdictAddr, "Verdict");
      if (existing && existing.outcome !== outcome) throw new Error(`verdict for ${call} already holds outcome ${existing.outcome}`);
    }
    const settle = await this.ixs.settleCall(call);
    const r = await this.whenDue(() => send([settle], 400_000));
    this.log(`[chain] settled ${a.channel} #${a.windowId} (${r.signature})`);
  }

  private async voidNow(call: string, keeper: TransactionSigner, ctl?: VoidCtl): Promise<void> {
    const c = await this.client.account<CallAccount>("onair_calls", call, "Call");
    if (!c || c.phase === CALL_PHASE.SETTLED || c.phase === CALL_PHASE.VOIDED) return;
    if (ctl) ctl.lockAtMs = Number(c.lock_at) * 1000;
    // The runner may void only an OPEN call before lock_at (nobody voids once the outcome can be
    // seen). Later, settle_call voids a house call with no verdict after the reveal deadline.
    if (c.phase !== CALL_PHASE.OPEN || (await this.client.now()) >= Number(c.lock_at)) {
      this.log(`[chain] call ${call} is past lock; it voids at its reveal deadline if no verdict lands`);
      return;
    }
    const ix = await this.ixs.voidForward(call, keeper);
    const r = await this.client.send([ix], { payer: keeper, computeUnits: 400_000 });
    this.log(`[chain] voided call ${call} (${r.signature})`);
  }

  /**
   * Voids a window's call. Own lane (`<channel>:void`): a pre-lock void is a race against lock_at and must never queue behind the previous
   * window's lock or settle retries. No retry once now is within a second of lock_at (a void sent then only races the lock).
   */
  voidCall(a: { channel: ChannelName; windowId: number; reason: string }): Promise<void> {
    return this.enqueue(`${a.channel}:void`, `voidCall ${a.channel} #${a.windowId}`, async () => {
      const call = this.callOrPending(a.channel, a.windowId);
      if (!call) return; // never opened on chain: nothing to refund
      const { keeper } = await this.ready();
      this.voided.add(call);
      this.persist();
      const ctl: VoidCtl = { lockAtMs: 0 };
      await this.retry(() => this.voidNow(call, keeper, ctl), 4, () => pastVoidWindow(ctl));
      if (!this.callFor(a.channel, a.windowId) && (await this.client.account<CallAccount>("onair_calls", call, "Call").catch(() => null))) this.saveCall(a.channel, a.windowId, call);
    });
  }

  /* ---------------- house markets (market-resolver.ts) ---------------- */

  /** ProofConfig.market_verdict_secs, read at most every 10 minutes. */
  private marketSecs: { secs: number; at: number } | null = null;

  /** The house creator's MarketLinks: one getProgramAccounts filtered on MarketLink.creator == the house authority. */
  async houseMarkets(): Promise<HouseMarket[]> {
    const house = this.o.houseAuthority;
    const rows = await this.client.accounts<MarketLinkAccount & { is_house?: boolean }>("onair_markets", "MarketLink", [{ offset: MARKET_LINK_CREATOR_OFFSET, bytes: house }]);
    return rows
      .filter((r) => r.data.creator === house)
      .map((r) => ({ link: r.address, stream: r.data.stream, endTs: Number(r.data.end_ts), mode: Number(r.data.mode), status: Number(r.data.status), isHouse: !!r.data.is_house }));
  }

  /** The verdict on `link` under the house Creator (the PDA the market's resolve reads), or null when none exists. */
  async marketVerdict(link: string): Promise<{ outcome: number; status: number } | null> {
    const addr = await this.client.pdas.proof.verdict(await this.client.pdas.core.creator(this.o.houseAuthority), link);
    // Owned by onair_proof, not merely funded: lamports sent to the PDA make a System account there, which is no verdict.
    if (!(await this.client.existsOwned("onair_proof", addr))) return null;
    const v = await this.client.account<VerdictAccount>("onair_proof", addr, "Verdict");
    return v ? { outcome: Number(v.outcome), status: Number(v.status) } : null;
  }

  async marketTiming(): Promise<{ nowSec: number; verdictSecs: number }> {
    const nowSec = await this.client.now();
    if (!this.marketSecs || Date.now() - this.marketSecs.at > 600_000) {
      const cfg = await this.client.account<{ market_verdict_secs?: bigint | number }>("onair_proof", await this.client.pdas.proof.config(), "ProofConfig");
      if (!cfg) throw new Error("onair_proof ProofConfig does not exist");
      const secs = Number(cfg.market_verdict_secs ?? 0);
      this.marketSecs = { secs: secs > 0 ? secs : DEFAULT_MARKET_VERDICT_SECS, at: Date.now() };
    }
    return { nowSec, verdictSecs: this.marketSecs.secs };
  }

  /**
   * settle_feed, grade F, subject = the market link: the Ed25519 precompile over settle_message(grade F, mode, link, outcome, evidence root,
   * drand round 0, cluster tag) signed by the house feed key, then settle_feed (the verdict under the house Creator, rent paid by the keeper).
   * Its own lane, so it never holds up a window's writes. Resolves with the signature; a send that errored but landed resolves too (with "").
   */
  settleMarket(a: { link: string; mode: number; outcome: MarketOutcome; evidenceRoot: Uint8Array }): Promise<string> {
    let sig = "";
    return this.runOnLane("markets", `market verdict ${a.link}`, async () => {
      const { keeper, creator } = await this.ready();
      const ixs = await this.ixs.settleFeed({
        payer: keeper, feed: this.o.feed, creator, subject: a.link, grade: GRADE.F, mode: a.mode, outcome: MARKET_OUTCOME_CODE[a.outcome],
        evidenceRoot: a.evidenceRoot, drandRound: 0n, window: null, stream: null,
      });
      try {
        sig = (await this.client.send(ixs, { payer: keeper, priorityFee: this.o.settlePriorityFee ?? 100_000, rebroadcastMs: this.o.settleRebroadcastMs ?? 2_000, freshRetry: true })).signature;
      } catch (e) {
        if (!(await this.marketVerdict(a.link).catch(() => null))) throw e;
        this.log(`[chain] market verdict ${a.link}: send failed (${e instanceof Error ? e.message : String(e)}) but the verdict is on chain`);
      }
    }).then(() => sig);
  }

  /** Why a market verdict must not be sent now (the keeper pays its rent), or null. */
  marketBlock(): string | null {
    return this.keeperLowNow() ? "house keeper out of SOL" : null;
  }
}

/* ---------------- env wiring ---------------- */

/** CHAIN_ADAPTER=solana settings. Keys come from keypair files only and are never logged. */
export function solanaHouseOptionsFromEnv(env: NodeJS.ProcessEnv, feed: FeedSigner, dataDir: string, log: (m: string) => void): SolanaHouseChainOptions {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`CHAIN_ADAPTER=solana needs ${k}`);
    return v;
  };
  const keeperFile = need("HOUSE_KEEPER_KEYPAIR");
  const streams: Partial<Record<ChannelName, string>> = {};
  for (const part of need("HOUSE_STREAMS").split(",")) {
    const [ch, addr] = part.split(":").map((s) => s.trim());
    if (ch !== "botball" && ch !== "engine-room" && ch !== "hilo") throw new Error(`HOUSE_STREAMS: unknown channel ${ch}`);
    streams[ch] = addr!;
  }
  return {
    rpcUrl: need("SOLANA_RPC_URL"),
    keeper: () => loadKeypairFile(keeperFile),
    feed,
    houseAuthority: need("HOUSE_AUTHORITY"),
    streams,
    seedEach: BigInt(env.HOUSE_SEED_EACH ?? "0"),
    marketLiquidity: parseModeAmounts(env.HOUSE_MARKET_LIQUIDITY),
    programIds: env.ONAIR_PROGRAM_IDS ? (JSON.parse(env.ONAIR_PROGRAM_IDS) as ProgramIds) : undefined,
    commitment: env.SOLANA_COMMITMENT === "finalized" ? "finalized" : "confirmed",
    stateFile: `${dataDir}/solana-calls.json`,
    // On by default: every service on the devnet box shares one public RPC from one address, so a 429 is routine there.
    rpcRetry: env.SOLANA_RPC_RETRY !== "false",
    keeperMinLamports: BigInt(env.HOUSE_KEEPER_MIN_LAMPORTS && /^\d+$/.test(env.HOUSE_KEEPER_MIN_LAMPORTS) ? env.HOUSE_KEEPER_MIN_LAMPORTS : String(DEFAULT_KEEPER_MIN_LAMPORTS)),
    ...(env.HOUSE_SETTLE_PRIORITY_FEE && /^\d+$/.test(env.HOUSE_SETTLE_PRIORITY_FEE) ? { settlePriorityFee: Number(env.HOUSE_SETTLE_PRIORITY_FEE) } : {}),
    log,
  };
}

/** "play:1000000000,real:2000000000" -> per-mode base units (HOUSE_MARKET_LIQUIDITY). */
export function parseModeAmounts(v: string | undefined): { play?: bigint; real?: bigint } {
  const out: { play?: bigint; real?: bigint } = {};
  for (const part of (v ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const [m, a] = part.split(":").map((x) => x.trim());
    if ((m !== "play" && m !== "real") || !a || !/^\d+$/.test(a)) throw new Error(`HOUSE_MARKET_LIQUIDITY: bad entry ${part}`);
    out[m] = BigInt(a);
  }
  return out;
}
