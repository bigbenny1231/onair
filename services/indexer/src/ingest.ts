/**
 * Ingester: keeps Postgres in step with the seven Onair programs.
 *
 *  - accounts: getProgramAccounts on start, then programSubscribe per program (latest state wins
 *    by slot);
 *  - transactions: getSignaturesForAddress backfill from the stored cursor on start and after any
 *    websocket reconnect, then logsSubscribe per program; every transaction is fetched once
 *    (getTransaction) and its events and feed signatures stored, except a perp mark poke (a transaction whose only Onair
 *    instruction is poke_mark: the keeper sends one every two seconds per perp), stored straight from its logs (pokeFromLogs:
 *    its MarkPoked event is all it holds), so pokes cost the shared RPC no reads;
 *  - reorgs: everything is ingested at `confirmed`; a finality pass marks transactions finalized
 *    or, once the cluster has finalized past their slot without them, deletes them (events cascade)
 *    and re-reads the accounts they touched from chain.
 */
import { EventEmitter } from "node:events";
import { address, createSolanaRpcSubscriptions, type Signature } from "@solana/kit";
import { IdlCodec } from "./chain/idl-codec.ts";
import type { OnairProgram } from "./chain/idls.ts";
import type { OnairClient } from "./chain/onair-client.ts";
import type { AccountRow, Db, EventRow } from "./db.ts";
import { decodeTransaction, type RawTx } from "./decode.ts";
import { toJsonSafe } from "./chain/idl-codec.ts";

export interface IngestOptions {
  db: Db;
  client: OnairClient;
  wsUrl: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Finality pass period. */
  finalityMs?: number;
  /** Max signatures fetched per program on a backfill (newest first); older history is skipped. */
  backfillLimit?: number;
  /** First wait after a failed initial sync, doubling up to 30 s (default 1000 ms). */
  initialBackoffMs?: number;
  /**
   * A second RPC for the account snapshots (one getProgramAccounts per program, several MB on a busy program), used when the main RPC
   * refuses one: the public devnet RPC limits a busy address (HTTP 413/429) while a private RPC answers. Undefined: the main RPC only.
   */
  snapshotRpc?: Pick<OnairClient["rpc"], "getProgramAccounts">;
  /**
   * A second websocket for the subscriptions, used once the main one has failed `wsFallbackAfter` times in a row with no subscription up
   * in between (the public devnet RPC refuses a busy address). Undefined: the main websocket only.
   */
  fallbackWsUrl?: string;
  /** Consecutive subscription failures on the main websocket before switching to `fallbackWsUrl` (default 6). */
  wsFallbackAfter?: number;
  /** Shortest gap between two account resyncs after subscriptions drop (default 15 s); it doubles while they keep dropping, up to 5 min. */
  resyncGapMs?: number;
}

export interface IngestEvents {
  event: [EventRow];
  account: [AccountRow];
  dropped: [string[]];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Ingestor extends EventEmitter<IngestEvents> {
  readonly o: IngestOptions;
  private readonly names = new Map<string, OnairProgram>();
  private readonly ac = new AbortController();
  private readonly inflight = new Map<string, Promise<void>>();
  private finalityTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** One websocket pool for all 14 subscriptions (kit multiplexes up to 100 subscriptions per socket); a client per watcher opened 14 sockets, over a free RPC plan's connection cap. */
  private subs?: ReturnType<typeof createSolanaRpcSubscriptions>;
  private wsFailures = 0;
  private onFallbackWs = false;
  private resync: Promise<void> | null = null;
  private lastResync = 0;
  private resyncGap = 0;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private lastWsFailAt = 0;
  /** Health: when start() was called, when an RPC call last succeeded, whether the first sync finished, and the state of each websocket watcher. */
  private lastRpcOkAt = Date.now();
  private lastBeatAt = 0;
  private lastError = "";
  private ready = false;
  private readonly watchers = new Map<string, { up: boolean; since: number }>();
  /** Live transactions that failed to ingest, retried with backoff (a dropped one was lost until a websocket reconnect). */
  private readonly retryQ = new Map<string, { tries: number; next: number }>();
  private retryTimer: NodeJS.Timeout | null = null;
  private backfillTimer: NodeJS.Timeout | null = null;
  private backfilling: Promise<void> | null = null;
  /** Consecutive finality passes that found a pending transaction unknown to the cluster (a drop needs two). */
  private readonly missing = new Map<string, number>();
  static readonly STALL_MS = 120_000;
  static readonly MAX_LIVE_RETRIES = 8;
  /** Count of transactions stored since start (health and tests). */
  stored = 0;

  constructor(o: IngestOptions) {
    super();
    this.o = o;
    for (const [name, id] of Object.entries(o.client.ids)) this.names.set(id, name as OnairProgram);
  }

  private log(msg: string, extra?: Record<string, unknown>) {
    this.o.log?.(msg, extra);
  }

  get programs(): [OnairProgram, string][] {
    return [...this.names.entries()].map(([id, n]) => [n, id]);
  }

  /**
   * Starts the watchers first (so nothing that happens during the snapshot is missed: accounts are latest-slot-wins and a
   * transaction is stored once), then takes the account snapshot and backfills. A snapshot or backfill that fails (a 429
   * from the RPC) is retried with backoff and never leaves the process up with nothing ingesting.
   */
  async start(): Promise<void> {
    this.lastRpcOkAt = Date.now();
    for (const [name, id] of this.programs) {
      void this.watchLogs(name, id);
      void this.watchAccounts(name, id);
    }
    const tick = async () => {
      if (this.stopped) return;
      await this.heartbeat();
      await this.finalityPass().catch((e) => this.log("finality pass failed", { error: String(e) }));
      this.finalityTimer = setTimeout(tick, this.o.finalityMs ?? 4000);
    };
    this.finalityTimer = setTimeout(tick, this.o.finalityMs ?? 4000);
    this.retryTimer = setInterval(() => void this.retryLive(), 5000);
    this.backfillTimer = setInterval(() => void this.backfillAll(), 60_000);
    await this.initialSync();
  }

  private async initialSync(): Promise<void> {
    let backoff = this.o.initialBackoffMs ?? 1000;
    while (!this.stopped) {
      try {
        await this.syncAccounts();
        for (const [name] of this.programs) await this.backfill(name);
        this.ready = true;
        this.ok();
        this.log("ingest synced");
        return;
      } catch (e) {
        this.lastError = String(e).slice(0, 300);
        this.log("initial sync failed; retrying", { error: this.lastError, retryInMs: backoff });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  private ok(): void {
    this.lastRpcOkAt = Date.now();
  }

  /** A cheap RPC call every 30 s, so health tells a quiet chain from an RPC that stopped answering. */
  private async heartbeat(): Promise<void> {
    if (Date.now() - this.lastBeatAt < 30_000) return;
    this.lastBeatAt = Date.now();
    try {
      await this.o.client.rpc.getSlot({ commitment: "confirmed" }).send();
      this.ok();
    } catch (e) {
      this.lastError = String(e).slice(0, 300);
    }
  }

  /** Ingest health for /healthz: not ok once nothing has worked for STALL_MS (no RPC answer, or a websocket down that long). */
  health(now = Date.now()): { ok: boolean; ready: boolean; stalledMs: number; stored: number; retryQueue: number; watchersDown: string[]; lastError: string; ws: "main" | "fallback" } {
    const stalledMs = Math.max(0, now - this.lastRpcOkAt);
    const watchersDown = [...this.watchers].filter(([, w]) => !w.up && now - w.since > Ingestor.STALL_MS).map(([k]) => k);
    return { ok: stalledMs <= Ingestor.STALL_MS && watchersDown.length === 0, ready: this.ready, stalledMs, stored: this.stored, retryQueue: this.retryQ.size, watchersDown, lastError: this.lastError, ws: this.onFallbackWs ? "fallback" : "main" };
  }

  /** Every program's backfill, one run at a time (a missed websocket message is caught here within a minute). */
  backfillAll(): Promise<void> {
    if (this.backfilling || !this.ready || this.stopped) return this.backfilling ?? Promise.resolve();
    this.backfilling = (async () => {
      for (const [name] of this.programs) {
        try {
          await this.backfill(name);
          this.ok();
        } catch (e) {
          this.lastError = String(e).slice(0, 300);
          this.log("periodic backfill failed", { program: name, error: this.lastError });
        }
      }
    })().finally(() => { this.backfilling = null; });
    return this.backfilling;
  }

  private queueRetry(signature: string): void {
    const cur = this.retryQ.get(signature);
    const tries = (cur?.tries ?? 0) + 1;
    if (tries > Ingestor.MAX_LIVE_RETRIES) {
      this.retryQ.delete(signature);
      this.log("live ingest given up (the periodic backfill still covers it)", { signature });
      return;
    }
    this.retryQ.set(signature, { tries, next: Date.now() + Math.min(60_000, 2000 * 2 ** tries) });
  }

  private async retryLive(): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    const due = [...this.retryQ].filter(([, v]) => v.next <= now).slice(0, 10);
    for (const [sig] of due) {
      try {
        await this.ingestOrThrow(sig);
        this.retryQ.delete(sig);
      } catch (e) {
        this.log("live ingest retry failed", { signature: sig, error: String(e) });
        this.queueRetry(sig);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ac.abort();
    if (this.finalityTimer) clearTimeout(this.finalityTimer);
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.backfillTimer) clearInterval(this.backfillTimer);
    await Promise.allSettled([...this.inflight.values()]);
  }

  /* ---------------- accounts ---------------- */

  /** Decodes and stores one account; an account that no longer decodes or is closed is removed. */
  async putRawAccount(program: OnairProgram, addr: string, data: Uint8Array, lamports: bigint, slot: number): Promise<void> {
    const codec = this.o.client.codec(program);
    const name = data.length >= 8 ? codec.accountName(data) : null;
    if (!name || lamports === 0n) {
      await this.o.db.deleteAccount(addr);
      return;
    }
    let decoded: Record<string, unknown>;
    try {
      decoded = codec.decodeAccount(data, name)!.data;
    } catch (e) {
      // A stale row would show old state as current: drop it until the account decodes again.
      this.log("account decode failed; removing the stored row", { address: addr, name, error: String(e) });
      await this.o.db.deleteAccount(addr);
      return;
    }
    const row: AccountRow = { address: addr, program, name, data: toJsonSafe(decoded) as Record<string, unknown>, lamports: Number(lamports), slot };
    await this.o.db.putAccount(row);
    this.emit("account", row);
  }

  /** One program's account snapshot: the main RPC first, then the snapshot RPC (if any) when the main one refuses or fails. */
  private async programAccounts(id: string) {
    const ask = (rpc: Pick<OnairClient["rpc"], "getProgramAccounts">) =>
      rpc.getProgramAccounts(address(id), { encoding: "base64", commitment: "confirmed", withContext: true }).send();
    try {
      return await ask(this.o.client.rpc);
    } catch (e) {
      if (!this.o.snapshotRpc) throw e;
      this.log("account snapshot refused by the main rpc; using the snapshot rpc", { program: id, error: String(e).slice(0, 200) });
      return await ask(this.o.snapshotRpc);
    }
  }

  /** The account snapshot of every program; one at a time (the initial sync and a resync after dropped subscriptions share a running one). */
  syncAccounts(fresh = false): Promise<void> {
    if (this.syncing) {
      // a resync after a drop needs a snapshot taken after the drop: one more full pass once the running one ends
      if (fresh) this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      do {
        this.syncAgain = false;
        await this.snapshotAll();
      } while (this.syncAgain);
    })().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  private async snapshotAll(): Promise<void> {
    for (const [name, id] of this.programs) {
      const res = await this.programAccounts(id);
      const slot = Number(res.context.slot);
      for (const a of res.value) {
        await this.putRawAccount(name, a.pubkey, Uint8Array.from(Buffer.from(a.account.data[0], "base64")), BigInt(a.account.lamports), slot);
      }
      // Accounts closed while we were away never produce a notification: drop what the snapshot no longer has.
      const gone = await this.o.db.deleteMissingAccounts(name, res.value.map((a) => a.pubkey), slot);
      this.ok();
      this.log("accounts synced", { program: name, count: res.value.length, removed: gone });
    }
  }

  async refreshAccount(addr: string): Promise<void> {
    const raw = await this.o.client.fetchRaw(addr, "confirmed");
    if (!raw) return void (await this.o.db.deleteAccount(addr));
    const program = this.names.get(raw.owner);
    if (!program) return;
    const slot = Number(await this.o.client.rpc.getSlot({ commitment: "confirmed" }).send());
    await this.putRawAccount(program, addr, raw.data, raw.lamports, slot);
  }

  private subscriptions() {
    return (this.subs ??= createSolanaRpcSubscriptions(this.onFallbackWs && this.o.fallbackWsUrl ? this.o.fallbackWsUrl : this.o.wsUrl));
  }

  /** Whether the subscriptions now use the fallback websocket (for health and logs). */
  get usingFallbackWs(): boolean {
    return this.onFallbackWs;
  }

  /** A subscription came up: the websocket works. */
  private subscribed(): void {
    this.wsFailures = 0;
  }

  /**
   * A subscription failed: after `wsFallbackAfter` failed rounds in a row on the main websocket, every subscription moves to the fallback
   * one (once, until a restart). The 14 watchers share one socket, so the failures within a second count as one round: a single drop (an
   * idle timeout, a provider restart) is one failure, and six rounds take about a minute with the watchers' backoff.
   */
  private subscriptionFailed(now = Date.now()): void {
    if (now - this.lastWsFailAt < 1000) return;
    this.lastWsFailAt = now;
    this.wsFailures++;
    if (this.onFallbackWs || !this.o.fallbackWsUrl || this.wsFailures < (this.o.wsFallbackAfter ?? 6)) return;
    this.onFallbackWs = true;
    this.subs = undefined;
    this.log("main websocket keeps failing; subscriptions move to the fallback websocket", { failures: this.wsFailures });
  }

  /**
   * One account resync at a time, at least `resyncGapMs` (15 s) apart: seven watchers that drop together (or a websocket the RPC refuses)
   * used to run 7 x 7 getProgramAccounts a second. While subscriptions keep dropping the gap doubles, up to 5 min, so an RPC that limits
   * this address is not asked for every account again every 15 s (which keeps it limited, and costs credits on a private RPC); a
   * subscription that comes back up resets it.
   */
  private resyncAccounts(): Promise<void> {
    if (this.resync) return this.resync;
    const base = this.o.resyncGapMs ?? 15_000;
    const gap = this.resyncGap || base;
    const wait = Math.max(0, this.lastResync + gap - Date.now());
    this.resync = sleep(wait)
      .then(() => this.syncAccounts(true))
      .catch(() => undefined)
      .finally(() => {
        this.lastResync = Date.now();
        this.resyncGap = Math.min(gap * 2, Math.max(base, 300_000));
        this.resync = null;
      });
    return this.resync;
  }

  private async watchAccounts(program: OnairProgram, id: string): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const it = await this.subscriptions().programNotifications(address(id), { encoding: "base64", commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        backoff = 1000;
        this.resyncGap = 0;
        this.subscribed();
        this.watchers.set(`accounts:${program}`, { up: true, since: Date.now() });
        for await (const n of it) {
          const acc = n.value.account;
          await this.putRawAccount(program, n.value.pubkey, Uint8Array.from(Buffer.from(acc.data[0], "base64")), BigInt(acc.lamports), Number(n.context.slot));
        }
      } catch (e) {
        if (this.stopped) return;
        this.markDown(`accounts:${program}`);
        this.subscriptionFailed();
        this.log("account subscription dropped; resyncing", { program, error: String(e) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        // not awaited: the resync may wait minutes (its gap grows while drops repeat), and the watcher must subscribe again meanwhile
        void this.resyncAccounts();
      }
    }
  }

  /* ---------------- transactions ---------------- */

  private async watchLogs(program: OnairProgram, id: string): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const it = await this.subscriptions().logsNotifications({ mentions: [address(id)] }, { commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        backoff = 1000;
        this.subscribed();
        this.watchers.set(`logs:${program}`, { up: true, since: Date.now() });
        for await (const n of it) {
          if (n.value.err) continue;
          const poke = pokeFromLogs(n.value.signature, Number(n.context.slot), n.value.logs ?? [], this.o.client.ids.onair_perps);
          if (poke) void this.storeFromLogs(poke);
          else void this.ingest(n.value.signature);
        }
      } catch (e) {
        if (this.stopped) return;
        this.markDown(`logs:${program}`);
        this.subscriptionFailed();
        this.log("log subscription dropped; backfilling", { program, error: String(e) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        await this.backfill(program).catch(() => undefined);
      }
    }
  }

  private markDown(key: string): void {
    const cur = this.watchers.get(key);
    this.watchers.set(key, cur && !cur.up ? cur : { up: false, since: Date.now() });
  }

  /** Fetches and stores one transaction (once, however many programs or paths report it); a failure is logged and queued for retry. */
  ingest(signature: string): Promise<void> {
    return this.ingestOrThrow(signature).catch((e) => {
      this.log("ingest failed; will retry", { signature, error: String(e) });
      this.queueRetry(signature);
    });
  }

  /** Like `ingest`, but a transaction that could not be fetched or stored rejects (backfill must not skip it). */
  ingestOrThrow(signature: string): Promise<void> {
    const cur = this.inflight.get(signature);
    if (cur) return cur;
    const p = this.ingestNow(signature).finally(() => this.inflight.delete(signature));
    this.inflight.set(signature, p);
    return p;
  }

  /** Stores a poke-only transaction from its logs (see pokeFromLogs); a failure falls back to the usual fetch. */
  private storeFromLogs(raw: RawTx): Promise<void> {
    const signature = raw.transaction.signatures[0]!;
    if (this.inflight.has(signature)) return this.inflight.get(signature)!;
    const p = (async () => {
      if (await this.o.db.hasTx(signature)) return;
      const d = decodeTransaction(raw, this.o.client.codecs, this.names);
      if (!d.events.length) throw new Error("no MarkPoked event in the logs");
      const fresh = await this.o.db.putTx({ signature, slot: d.slot, block_time: d.blockTime, status: "confirmed", failed: false, fee_payer: null, account_keys: [] }, d.events, []);
      if (!fresh) return;
      this.stored++;
      for (const e of d.events) this.emit("event", { ...e, signature, slot: d.slot, block_time: d.blockTime, status: "confirmed" });
    })().then(
      () => { this.inflight.delete(signature); },
      // Not stored from the logs (a database error, no event decoded): fetched as usual (ingest queues a retry if that fails too).
      () => { this.inflight.delete(signature); return this.ingest(signature); },
    );
    this.inflight.set(signature, p);
    return p;
  }

  private async ingestNow(signature: string): Promise<void> {
    if (await this.o.db.hasTx(signature)) return;
    let raw: RawTx | null = null;
    for (let i = 0; i < 20 && !raw; i++) {
      raw = (await this.o.client.rpc
        .getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" })
        .send()) as unknown as RawTx | null;
      if (!raw) await sleep(250);
    }
    if (!raw) throw new Error("transaction not available");
    this.ok();
    const d = decodeTransaction(raw, this.o.client.codecs, this.names);
    if (d.failed) return;
    const { value } = await this.o.client.rpc.getSignatureStatuses([signature as Signature]).send();
    const status = value[0]?.confirmationStatus === "finalized" ? "finalized" : "confirmed";
    const fresh = await this.o.db.putTx(
      { signature, slot: d.slot, block_time: d.blockTime, status, failed: d.failed, fee_payer: d.feePayer, account_keys: d.accountKeys },
      d.events,
      d.feeds,
    );
    if (!fresh) return;
    this.stored++;
    for (const e of d.events) this.emit("event", { ...e, signature, slot: d.slot, block_time: d.blockTime, status });
  }

  /** Consecutive backfill failures per signature; one that never becomes fetchable is skipped (logged) after this many. */
  private readonly failures = new Map<string, number>();
  static readonly MAX_SIGNATURE_FAILURES = 5;

  /**
   * Ingests every signature since the program's cursor (oldest first), moving the cursor as it goes. The cursor
   * stops before a signature whose transaction could not be stored (it is retried on the next backfill, and skipped
   * with a log line only after MAX_SIGNATURE_FAILURES tries), and with a cursor the whole gap is paged (never
   * truncated). The page cap `backfillLimit` only bounds the first sync, when there is no cursor yet.
   */
  async backfill(program: OnairProgram): Promise<number> {
    const id = this.o.client.ids[program];
    const cursor = await this.o.db.cursor(program);
    const limit = this.o.backfillLimit ?? 20_000;
    const sigs: { signature: string; slot: number }[] = [];
    let before: string | undefined;
    let truncated = false;
    for (;;) {
      const page = await this.o.client.rpc
        .getSignaturesForAddress(address(id), { limit: 1000, commitment: "confirmed", ...(before ? { before: before as Signature } : {}), ...(cursor ? { until: cursor.signature as Signature } : {}) })
        .send();
      for (const s of page) if (!s.err) sigs.push({ signature: s.signature, slot: Number(s.slot) });
      if (page.length < 1000) break;
      if (!cursor && sigs.length >= limit) {
        truncated = true;
        break;
      }
      before = page[page.length - 1]!.signature;
    }
    if (truncated) this.log("first sync reached backfillLimit: older history is skipped", { program, limit });
    sigs.reverse();
    let done = 0;
    let lastOk: { signature: string; slot: number } | null = null;
    for (const s of sigs) {
      try {
        await this.ingestOrThrow(s.signature);
        this.failures.delete(s.signature);
      } catch (e) {
        const n = (this.failures.get(s.signature) ?? 0) + 1;
        this.failures.set(s.signature, n);
        this.log("backfill: transaction not ingested", { program, signature: s.signature, attempt: n, error: String(e) });
        if (n < Ingestor.MAX_SIGNATURE_FAILURES) break;
        this.log("backfill: giving up on a transaction after repeated failures", { program, signature: s.signature });
        this.failures.delete(s.signature);
      }
      lastOk = s;
      done++;
      if (done % 500 === 0) await this.o.db.setCursor(program, s.signature, s.slot);
    }
    if (lastOk && done % 500 !== 0) await this.o.db.setCursor(program, lastOk.signature, lastOk.slot);
    if (done) this.log("backfilled", { program, count: done, of: sigs.length });
    return done;
  }

  /* ---------------- finality and reorgs ---------------- */

  async finalityPass(): Promise<{ finalized: number; dropped: number }> {
    const pending = await this.o.db.pendingTxs();
    if (!pending.length) return { finalized: 0, dropped: 0 };
    const finalizedSlot = Number(await this.o.client.rpc.getSlot({ commitment: "finalized" }).send());
    const fin: string[] = [];
    const gone: string[] = [];
    for (let i = 0; i < pending.length; i += 200) {
      const chunk = pending.slice(i, i + 200);
      const { value } = await this.o.client.rpc.getSignatureStatuses(chunk.map((p) => p.signature as Signature), { searchTransactionHistory: true }).send();
      chunk.forEach((p, j) => {
        const st = value[j];
        if (st?.confirmationStatus === "finalized") { fin.push(p.signature); this.missing.delete(p.signature); }
        else if (!st && p.slot < finalizedSlot) {
          // One null can be a lagging RPC node: a transaction is dropped only when two passes in a row cannot find it.
          const misses = (this.missing.get(p.signature) ?? 0) + 1;
          if (misses >= 2) { gone.push(p.signature); this.missing.delete(p.signature); } else this.missing.set(p.signature, misses);
        } else this.missing.delete(p.signature);
      });
    }
    await this.o.db.finalizeTxs(fin);
    if (gone.length) {
      const touched = await this.o.db.dropTxs(gone);
      this.log("dropped transactions after a fork", { count: gone.length });
      for (const k of touched) await this.refreshAccount(k).catch(() => undefined);
      this.emit("dropped", gone);
    }
    return { finalized: fin.length, dropped: gone.length };
  }
}

export { IdlCodec };

/** Programs a poke-only transaction may invoke besides onair_perps (its compute budget). */
const POKE_SIDE_PROGRAMS = new Set(["ComputeBudget111111111111111111111111111111"]);

/**
 * A transaction whose only instructions are onair_perps poke_mark (and compute budget), rebuilt from its logsSubscribe logs as a RawTx
 * that decodeTransaction reads like a fetched one: the MarkPoked events come from the "Program data:" lines, the block time is the
 * event's own ts (the chain clock poke_mark read). Anything else (another Onair instruction, another program, an inner call, a
 * truncated log) answers null and is fetched as usual.
 */
export function pokeFromLogs(signature: string, slot: number, logs: readonly string[], perpsProgram: string): RawTx | null {
  if (!logs.length || logs.some((l) => l.startsWith("Log truncated"))) return null;
  let pokes = 0;
  let depth = 0;
  for (const l of logs) {
    const inv = /^Program (\w+) invoke \[(\d+)\]$/.exec(l);
    if (inv) {
      depth = Number(inv[2]);
      if (depth > 1) return null;
      if (inv[1] !== perpsProgram && !POKE_SIDE_PROGRAMS.has(inv[1]!)) return null;
      continue;
    }
    const ix = /^Program log: Instruction: (\w+)$/.exec(l);
    if (ix) {
      if (ix[1] !== "PokeMark") return null;
      pokes++;
    }
  }
  if (!pokes) return null;
  const data = logs.find((l) => l.startsWith("Program data: "));
  // MarkPoked: 8-byte discriminator, perp (32), ts (i64 LE), spot, mark: the ts is the block time.
  let blockTime: number | null = null;
  try {
    const b = Buffer.from(data!.slice("Program data: ".length), "base64");
    if (b.length >= 48) blockTime = Number(b.readBigInt64LE(40));
  } catch { return null; }
  if (blockTime === null) return null;
  return { slot, blockTime, meta: { err: null, logMessages: logs }, transaction: { signatures: [signature], message: { accountKeys: [], instructions: [] } } };
}
