/**
 * Settler: puts the relay's verified Bridge (Grade F) settles on chain.
 *
 * The relay (services/relay) checks every Bridge frame and hands each settle to whoever connects to its `/settlers`
 * socket. This process is that settler. For each settle it builds the transaction with the chain client's
 * `settleFeed` ([Ed25519 precompile, settle_feed], the signature is the one the Bridge already made over the settle
 * message: this process never holds a feed key), signs ONLY as fee payer with its own payer key, sends it, waits for
 * confirmation, and only then reports `settled` back to the relay, which is what acknowledges the Bridge.
 *
 * Idempotent: a verdict that already exists (a repeat delivery, a second settler, a restart in the middle) is
 * reported as settled without sending anything. Transient trouble (RPC errors, an expired blockhash, the watch window
 * not over yet, a payer short of lamports for the Verdict rent or fee, any System-program or precompile error) is
 * retried with a backoff and never reported; a settle the chain can never take (no such call, a house stream, wrong
 * mode, the key is not the creator's, a refusal by the onair_proof program itself) is reported as `rejected` so the
 * Bridge stops resending it. Everything is keyed by (feedKey, subject): one creator's settle or refusal never answers
 * for another's.
 *
 * Fee payer protection: a settle waits (is not rejected) while the payer is below `minBalanceLamports`, and each creator
 * may land at most `dailyPerCreator` verdicts per UTC day (the payer pays the Verdict rent), so one creator cannot drain
 * the shared payer. See deploy/README.md for mainnet guidance.
 * settle_call itself is cranked by the keeper once the verdict exists.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { address, type TransactionSigner } from "@solana/kit";
import { base58Decode, base58Encode, ChainError, DEFAULT_PUBKEY, OnairClient, type CallAccount, type StreamAccount } from "../chain/onair-client.ts";
import { OnairIx } from "../chain/onair-ix.ts";

export interface SettleFrameMsg {
  subject: string;
  mode: number;
  outcome: number;
  evidenceRoot: string;
  settleMsg: string;
  settleSig: string;
  ed25519Ix: string;
}
export interface SettleMsg { type: "settle"; creator: string; feedKey: string; sessionId: string; frame: SettleFrameMsg; at: number }
export type Report = { type: "settled"; subject: string; feedKey: string; signature?: string } | { type: "rejected"; subject: string; feedKey: string; reason: string };

export interface SettlerOptions {
  client: OnairClient;
  payer: TransactionSigner;
  report: (r: Report) => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Delay before a transiently failed settle is tried again (doubles up to maxBackoffMs). */
  retryMs?: number;
  maxBackoffMs?: number;
  /** A subject that does not exist on chain this many tries in a row is rejected. */
  missingTries?: number;
  now?: () => number;
  /** Lamports the payer must hold before a settle is sent (default 0.02 SOL: Verdict rent + fee). Below it settles wait. */
  minBalanceLamports?: bigint;
  /** Payer balance in lamports (default: RPC getBalance). */
  balance?: () => Promise<bigint>;
  /** Verdicts one creator may have landed per UTC day by this settler; 0 = unlimited (default 200). */
  dailyPerCreator?: number;
  /** Directory for budget.json (P5-03): the per-creator daily counters survive a restart. Unset: kept in memory only. */
  dataDir?: string;
}

/**
 * P5-03: null when `dir` can hold budget.json (it exists or can be created, and a file can be written and removed there), else why not.
 * The settler refuses to start on an unwritable data directory: counters that silently live in memory only reset the creators' daily
 * budget on every restart, which is exactly what the file exists to prevent.
 */
export function dataDirProblem(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, "ok");
    unlinkSync(probe);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** On-disk shape of budget.json: only the current UTC day's counters are kept. */
interface BudgetFile { day: number; counts: Record<string, number> }

interface Entry {
  msg: SettleMsg;
  nextAt: number;
  attempts: number;
  missing: number;
  /** Chain time (unix s) before which the chain refuses this verdict: until then a pass costs no RPC beyond the shared clock read. */
  parkUntil?: number;
}

const HEX = /^[0-9a-f]*$/;
/** P1-14: 123 bytes of fields + the 32-byte ProofConfig.cluster_tag. */
const SETTLE_LEN = 155;
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "hex"));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class Settler {
  private readonly o: SettlerOptions;
  private readonly ixs: OnairIx;
  private readonly queue = new Map<string, Entry>();
  private readonly spent = new Map<string, { day: number; n: number }>();
  private lastLowAlert = 0;
  /** What was reported recently, so a relay that re-sends a settle after a reconnect gets its answer again. */
  private readonly done = new Map<string, Report>();
  private running = false;
  /** Chain reads shared by every settle of one pass (the clock, a stream, a creator, the payer balance). */
  private readonly memo = new Map<string, Promise<unknown>>();

  constructor(o: SettlerOptions) {
    this.o = o;
    this.ixs = new OnairIx(o.client);
    this.loadBudget();
  }

  private get budgetPath(): string | null {
    return this.o.dataDir ? join(this.o.dataDir, "budget.json") : null;
  }

  /** Restores today's counters (UTC day) from budget.json; a missing, old-day or corrupt file starts from zero. */
  private loadBudget(): void {
    const path = this.budgetPath;
    if (!path || !existsSync(path)) return;
    try {
      const f = JSON.parse(readFileSync(path, "utf8")) as BudgetFile;
      const day = Math.floor(this.now() / 86_400_000);
      if (f.day !== day || typeof f.counts !== "object" || f.counts === null) return;
      for (const [creator, n] of Object.entries(f.counts)) if (Number.isSafeInteger(n) && n > 0) this.spent.set(creator, { day, n });
    } catch (e) {
      this.log("budget.json unreadable; counting from zero", { error: String(e) });
    }
  }

  /** Atomic write (temp file + rename) of today's counters; a failure is logged, never thrown (the settle already landed). */
  private saveBudget(day: number): void {
    const path = this.budgetPath;
    if (!path) return;
    try {
      mkdirSync(this.o.dataDir!, { recursive: true });
      const counts: Record<string, number> = {};
      for (const [creator, u] of this.spent) if (u.day === day) counts[creator] = u.n;
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ day, counts } satisfies BudgetFile), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (e) {
      this.log("could not write budget.json", { error: String(e) });
    }
  }

  private log(msg: string, extra?: Record<string, unknown>) {
    this.o.log?.(msg, extra);
  }
  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  get pending(): number {
    return this.queue.size;
  }

  /** A settle from the relay. A repeat of one in flight is ignored; of a finished one, answered again. */
  accept(msg: SettleMsg): void {
    const subject = msg?.frame?.subject;
    if (typeof subject !== "string" || typeof msg.feedKey !== "string") return;
    const k = `${msg.feedKey}:${subject}`;
    const finished = this.done.get(k);
    if (finished) return this.o.report(finished);
    if (this.queue.has(k)) return;
    this.queue.set(k, { msg, nextAt: 0, attempts: 0, missing: 0 });
  }

  private finish(k: string, r: Report): void {
    this.queue.delete(k);
    this.done.set(k, r);
    if (this.done.size > 2000) this.done.delete(this.done.keys().next().value!);
    this.o.report(r);
  }

  /** One pass over the due settles, one at a time (a blockhash per transaction, nothing in parallel). */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.memo.clear();
      // Fresh settles first, then the ones parked on their watch window, each oldest-due first: a pile of parked settles
      // never delays one that is ready (RT-D-11).
      const due = [...this.queue].filter(([, e]) => e.nextAt <= this.now()).sort(([, a], [, b]) => (a.parkUntil === undefined ? 0 : 1) - (b.parkUntil === undefined ? 0 : 1) || a.nextAt - b.nextAt);
      for (const [k, e] of due) {
        const subject = e.msg.frame.subject;
        try {
          const r = await this.settleOne(e);
          if (r) this.finish(k, r);
        } catch (err) {
          e.attempts++;
          const wait = Math.min(this.o.maxBackoffMs ?? 60_000, (this.o.retryMs ?? 3000) * 2 ** Math.min(e.attempts, 6));
          e.nextAt = this.now() + wait;
          this.log("settle will be retried", { subject, attempts: e.attempts, inMs: wait, error: (err as Error).message });
        }
      }
    } finally {
      this.running = false;
    }
  }

  private shared<T>(key: string, f: () => Promise<T>): Promise<T> {
    let p = this.memo.get(key) as Promise<T> | undefined;
    if (!p) {
      p = f();
      this.memo.set(key, p);
      p.catch(() => this.memo.delete(key));
    }
    return p;
  }

  /** A Report when the settle is finished, undefined to wait (nextAt set), throws to retry with a backoff. */
  private async settleOne(e: Entry): Promise<Report | undefined> {
    const { frame, feedKey } = e.msg;
    const subject = frame.subject;
    const reject = (reason: string): Report => ({ type: "rejected", subject, feedKey, reason });
    const settled = (signature?: string): Report => ({ type: "settled", subject, feedKey, ...(signature ? { signature } : {}) });
    const client = this.o.client;

    // 1. What was signed is what was announced (the relay checked this too; the chain would refuse a mismatch for a fee).
    let msg: Uint8Array;
    let sig: Uint8Array;
    let root: Uint8Array;
    let feedPub: Uint8Array;
    try {
      if (![frame.settleMsg, frame.settleSig, frame.evidenceRoot, frame.ed25519Ix].every((s) => typeof s === "string" && HEX.test(s))) throw new Error("not hex");
      msg = hex(frame.settleMsg);
      sig = hex(frame.settleSig);
      root = hex(frame.evidenceRoot);
      feedPub = base58Decode(feedKey);
      if (msg.length !== SETTLE_LEN || sig.length !== 64 || root.length !== 32 || feedPub.length !== 32) throw new Error("bad length");
      if (base58Decode(subject).length !== 32) throw new Error("bad subject");
    } catch {
      return reject("malformed settle frame");
    }
    const proofProgram = base58Decode(client.ids.onair_proof);
    if (!same(msg.slice(16, 48), proofProgram)) return reject("settle message is for another deployment");
    if (msg[48] !== 0) return reject("only Grade F settles are accepted here");
    if (msg[49] !== frame.mode || msg[82] !== frame.outcome || base58Encode(msg.slice(50, 82)) !== subject || !same(msg.slice(83, 115), root)) return reject("frame fields differ from the signed settle message");
    if (!same(msg.slice(115, 123), new Uint8Array(8))) return reject("Grade F settles carry drand round 0");
    // P1-14: the message names the cluster it was signed for; the chain refuses any other tag, so say so now (the Bridge re-signs).
    const msgTag = msg.slice(123, 155);
    if (!same(msgTag, await this.shared("clusterTag", () => client.clusterTag()))) return reject("settle message is signed for another cluster tag");

    // 1b. Parked on its watch window: one shared clock read per pass decides, nothing else is fetched until it is due.
    if (e.parkUntil !== undefined) {
      const chainNow = await this.shared("now", () => client.now());
      if (chainNow < e.parkUntil) {
        e.nextAt = this.now() + Math.min(5000, Math.max(500, (e.parkUntil - chainNow) * 1000));
        return undefined;
      }
      e.parkUntil = undefined;
    }

    // 2. The subject and who owns it, from chain.
    const call = await client.account<CallAccount>("onair_calls", subject, "Call").catch((err: Error) => {
      if (/is owned by/.test(err.message)) return "foreign" as const;
      throw err;
    });
    if (call === "foreign") return reject("the subject is not an onair_calls Call");
    if (!call) {
      if (++e.missing >= (this.o.missingTries ?? 6)) return reject("no such call on chain");
      throw new Error("call not on chain yet");
    }
    const stream = await this.shared(`stream:${call.stream}`, () => client.account<StreamAccount>("onair_calls", call.stream, "Stream"));
    if (!stream) throw new Error("stream not readable yet");
    if (stream.is_house) return reject("house streams are settled by the house runner, not by a Bridge feed");
    if (stream.mode !== frame.mode) return reject("the settle's mode is not the stream's mode (BadMode)");
    const creator = await this.shared(`creator:${stream.creator}`, () => client.account<{ feed_key: string }>("onair_core", stream.creator, "Creator"));
    if (!creator) throw new Error("creator not readable yet");
    if (creator.feed_key !== feedKey) return reject("the signing key is not this creator's feed key on chain");

    // 3. Already there? (a repeat delivery, another settler, a crash after the send): settled, nothing to send.
    if (await this.verdictExists(subject, stream.creator)) return settled();
    if (call.phase === 2 || call.phase === 3) return reject("the call is already closed without a verdict");

    // 4. The chain does not take a verdict before the watch window has ended: wait for its clock.
    const notBefore = await this.ixs.subjectNotBefore(subject);
    if (notBefore !== null) {
      const chainNow = await this.shared("now", () => client.now());
      if (chainNow < notBefore) {
        e.parkUntil = notBefore;
        e.nextAt = this.now() + Math.min(5000, Math.max(500, (notBefore - chainNow) * 1000));
        return undefined;
      }
    }

    // 4b. Fee payer protection: a creator's daily budget, and a payer floor. Both WAIT; neither rejects a valid settle.
    const day = Math.floor(this.now() / 86_400_000);
    const budget = this.o.dailyPerCreator ?? 200;
    const used = this.spent.get(stream.creator);
    if (budget > 0 && used && used.day === day && used.n >= budget) {
      e.nextAt = (day + 1) * 86_400_000;
      this.log("ALERT: creator reached the daily settle budget; settles wait until tomorrow (UTC)", { creator: stream.creator, budget });
      return undefined;
    }
    const floor = this.o.minBalanceLamports ?? 20_000_000n;
    const have = await this.shared("balance", () => (this.o.balance ?? (() => this.payerBalance()))());
    if (have < floor) {
      e.nextAt = this.now() + 30_000;
      if (this.now() - this.lastLowAlert > 60_000) {
        this.lastLowAlert = this.now();
        this.log("ALERT: settler payer balance is below the floor; settles are WAITING (not rejected). Fund the payer.", { payer: this.o.payer.address, lamports: Number(have), floor: Number(floor) });
      }
      return undefined;
    }

    // 5. Send: [ed25519 precompile, settle_feed], signed by the payer alone, and wait for confirmation.
    const ixs = await this.ixs.settleFeed({
      payer: this.o.payer,
      feed: { publicKey: feedPub, sign: () => sig },
      creator: stream.creator,
      subject,
      grade: 0,
      mode: frame.mode,
      outcome: frame.outcome,
      evidenceRoot: root,
      drandRound: 0n,
      window: null,
      stream: call.stream,
      clusterTag: msgTag,
    });
    try {
      const sent = await client.send(ixs, { payer: this.o.payer, computeUnits: 300_000 });
      this.log("bridge settle confirmed on chain", { subject, outcome: frame.outcome, signature: sent.signature });
      const u = this.spent.get(stream.creator);
      this.spent.set(stream.creator, u && u.day === day ? { day, n: u.n + 1 } : { day, n: 1 });
      if (this.spent.size > 5000) this.spent.delete(this.spent.keys().next().value!);
      this.saveBudget(day);
      return settled(sent.signature);
    } catch (err) {
      const ce = err instanceof ChainError ? err : null;
      // Someone else landed it between our check and our send: fine.
      if (await this.verdictExists(subject, stream.creator).catch(() => false)) return settled();
      if (ce?.errorName === "SubjectNotReady") {
        e.nextAt = this.now() + 3000;
        return undefined;
      }
      // Only the onair_proof program's own refusal is final. A System-program error (insufficient lamports for rent),
      // the Ed25519 precompile, compute budget, an expired blockhash or the network are transient: retry, never ack.
      if (ce?.permanent && ce.program === client.ids.onair_proof) return reject(`the chain refused the settle: ${ce.errorName ?? ce.message}`.slice(0, 300));
      throw err;
    }
  }

  private async payerBalance(): Promise<bigint> {
    const { value } = await this.o.client.rpc.getBalance(address(this.o.payer.address), { commitment: "confirmed" }).send();
    return BigInt(value);
  }

  /** A real onair_proof Verdict at the PDA. Anything else there (even a System-owned, pre-funded address) is not one. */
  private async verdictExists(subject: string, creator: string): Promise<boolean> {
    const raw = await this.o.client.fetchRaw(await this.o.client.verdictAddress(subject, creator));
    return !!raw && raw.owner === this.o.client.ids.onair_proof && raw.owner !== DEFAULT_PUBKEY && raw.data.length > 8;
  }
}

/** Runs the settler until `signal` aborts: a pass every `everyMs`. */
export async function runSettler(s: Settler, everyMs: number, signal: AbortSignal, log: (m: string, x?: Record<string, unknown>) => void = () => undefined): Promise<void> {
  while (!signal.aborted) {
    try {
      await s.tick();
    } catch (e) {
      log("settler pass failed", { error: String(e) });
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
