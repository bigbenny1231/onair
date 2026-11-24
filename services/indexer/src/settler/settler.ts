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
 * not over yet) is retried with a backoff; a settle the chain can never take (no such call, a house stream, wrong mode,
 * the key is not the creator's, a refusal by the program) is reported as `rejected` so the Bridge stops resending it.
 * settle_call itself is cranked by the keeper once the verdict exists.
 */
import type { TransactionSigner } from "@solana/kit";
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
export type Report = { type: "settled"; subject: string; signature?: string } | { type: "rejected"; subject: string; reason: string };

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
}

interface Entry { msg: SettleMsg; nextAt: number; attempts: number; missing: number }

const HEX = /^[0-9a-f]*$/;
const SETTLE_LEN = 123;
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "hex"));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class Settler {
  private readonly o: SettlerOptions;
  private readonly ixs: OnairIx;
  private readonly queue = new Map<string, Entry>();
  /** What was reported recently, so a relay that re-sends a settle after a reconnect gets its answer again. */
  private readonly done = new Map<string, Report>();
  private running = false;

  constructor(o: SettlerOptions) {
    this.o = o;
    this.ixs = new OnairIx(o.client);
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
    if (typeof subject !== "string") return;
    const finished = this.done.get(subject);
    if (finished) return this.o.report(finished);
    if (this.queue.has(subject)) return;
    this.queue.set(subject, { msg, nextAt: 0, attempts: 0, missing: 0 });
  }

  private finish(subject: string, r: Report): void {
    this.queue.delete(subject);
    this.done.set(subject, r);
    if (this.done.size > 2000) this.done.delete(this.done.keys().next().value!);
    this.o.report(r);
  }

  /** One pass over the due settles, one at a time (a blockhash per transaction, nothing in parallel). */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const [subject, e] of [...this.queue]) {
        if (e.nextAt > this.now()) continue;
        try {
          const r = await this.settleOne(e);
          if (r) this.finish(subject, r);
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

  /** A Report when the settle is finished, undefined to wait (nextAt set), throws to retry with a backoff. */
  private async settleOne(e: Entry): Promise<Report | undefined> {
    const { frame, feedKey } = e.msg;
    const subject = frame.subject;
    const reject = (reason: string): Report => ({ type: "rejected", subject, reason });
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
    const stream = await client.account<StreamAccount>("onair_calls", call.stream, "Stream");
    if (!stream) throw new Error("stream not readable yet");
    if (stream.is_house) return reject("house streams are settled by the house runner, not by a Bridge feed");
    if (stream.mode !== frame.mode) return reject("the settle's mode is not the stream's mode (BadMode)");
    const creator = await client.account<{ feed_key: string }>("onair_core", stream.creator, "Creator");
    if (!creator) throw new Error("creator not readable yet");
    if (creator.feed_key !== feedKey) return reject("the signing key is not this creator's feed key on chain");

    // 3. Already there? (a repeat delivery, another settler, a crash after the send): settled, nothing to send.
    if (await this.verdictExists(subject, stream.creator)) return { type: "settled", subject };
    if (call.phase === 2 || call.phase === 3) return reject("the call is already closed without a verdict");

    // 4. The chain does not take a verdict before the watch window has ended: wait for its clock.
    const notBefore = await this.ixs.subjectNotBefore(subject);
    if (notBefore !== null) {
      const chainNow = await client.now();
      if (chainNow < notBefore) {
        e.nextAt = this.now() + Math.min(5000, Math.max(500, (notBefore - chainNow) * 1000));
        return undefined;
      }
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
    });
    try {
      const sent = await client.send(ixs, { payer: this.o.payer, computeUnits: 300_000 });
      this.log("bridge settle confirmed on chain", { subject, outcome: frame.outcome, signature: sent.signature });
      return { type: "settled", subject, signature: sent.signature };
    } catch (err) {
      const ce = err instanceof ChainError ? err : null;
      // Someone else landed it between our check and our send: fine.
      if (await this.verdictExists(subject, stream.creator).catch(() => false)) return { type: "settled", subject };
      if (ce?.errorName === "SubjectNotReady") {
        e.nextAt = this.now() + 3000;
        return undefined;
      }
      if (ce?.permanent) return reject(`the chain refused the settle: ${ce.errorName ?? ce.message}`.slice(0, 300));
      throw err;
    }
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
