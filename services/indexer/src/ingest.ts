/**
 * Ingester: keeps Postgres in step with the seven Onair programs.
 *
 *  - accounts: getProgramAccounts on start, then programSubscribe per program (latest state wins
 *    by slot);
 *  - transactions: getSignaturesForAddress backfill from the stored cursor on start and after any
 *    websocket reconnect, then logsSubscribe per program; every transaction is fetched once
 *    (getTransaction) and its events and feed signatures stored;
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
  private resync: Promise<void> | null = null;
  private lastResync = 0;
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

  async start(): Promise<void> {
    await this.syncAccounts();
    for (const [name] of this.programs) await this.backfill(name);
    for (const [name, id] of this.programs) {
      void this.watchLogs(name, id);
      void this.watchAccounts(name, id);
    }
    const tick = async () => {
      if (this.stopped) return;
      await this.finalityPass().catch((e) => this.log("finality pass failed", { error: String(e) }));
      this.finalityTimer = setTimeout(tick, this.o.finalityMs ?? 4000);
    };
    this.finalityTimer = setTimeout(tick, this.o.finalityMs ?? 4000);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ac.abort();
    if (this.finalityTimer) clearTimeout(this.finalityTimer);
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
      this.log("account decode failed", { address: addr, name, error: String(e) });
      return;
    }
    const row: AccountRow = { address: addr, program, name, data: toJsonSafe(decoded) as Record<string, unknown>, lamports: Number(lamports), slot };
    await this.o.db.putAccount(row);
    this.emit("account", row);
  }

  async syncAccounts(): Promise<void> {
    for (const [name, id] of this.programs) {
      const res = await this.o.client.rpc
        .getProgramAccounts(address(id), { encoding: "base64", commitment: "confirmed", withContext: true })
        .send();
      const slot = Number(res.context.slot);
      for (const a of res.value) {
        await this.putRawAccount(name, a.pubkey, Uint8Array.from(Buffer.from(a.account.data[0], "base64")), BigInt(a.account.lamports), slot);
      }
      // Accounts closed while we were away never produce a notification: drop what the snapshot no longer has.
      const gone = await this.o.db.deleteMissingAccounts(name, res.value.map((a) => a.pubkey), slot);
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
    return (this.subs ??= createSolanaRpcSubscriptions(this.o.wsUrl));
  }

  /** One account resync at a time, at most every 15 s: seven watchers that drop together (or a websocket the RPC refuses) used to run 7 x 7 getProgramAccounts a second. */
  private resyncAccounts(): Promise<void> {
    if (this.resync) return this.resync;
    const wait = Math.max(0, this.lastResync + 15_000 - Date.now());
    this.resync = sleep(wait)
      .then(() => this.syncAccounts())
      .catch(() => undefined)
      .finally(() => { this.lastResync = Date.now(); this.resync = null; });
    return this.resync;
  }

  private async watchAccounts(program: OnairProgram, id: string): Promise<void> {
    const subs = this.subscriptions();
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const it = await subs.programNotifications(address(id), { encoding: "base64", commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        backoff = 1000;
        for await (const n of it) {
          const acc = n.value.account;
          await this.putRawAccount(program, n.value.pubkey, Uint8Array.from(Buffer.from(acc.data[0], "base64")), BigInt(acc.lamports), Number(n.context.slot));
        }
      } catch (e) {
        if (this.stopped) return;
        this.log("account subscription dropped; resyncing", { program, error: String(e) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        await this.resyncAccounts();
      }
    }
  }

  /* ---------------- transactions ---------------- */

  private async watchLogs(program: OnairProgram, id: string): Promise<void> {
    const subs = this.subscriptions();
    let backoff = 1000;
    while (!this.stopped) {
      try {
        const it = await subs.logsNotifications({ mentions: [address(id)] }, { commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        backoff = 1000;
        for await (const n of it) {
          if (n.value.err) continue;
          void this.ingest(n.value.signature);
        }
      } catch (e) {
        if (this.stopped) return;
        this.log("log subscription dropped; backfilling", { program, error: String(e) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        await this.backfill(program).catch(() => undefined);
      }
    }
  }

  /** Fetches and stores one transaction (once, however many programs or paths report it); failures are logged. */
  ingest(signature: string): Promise<void> {
    return this.ingestOrThrow(signature).catch((e) => this.log("ingest failed", { signature, error: String(e) }));
  }

  /** Like `ingest`, but a transaction that could not be fetched or stored rejects (backfill must not skip it). */
  ingestOrThrow(signature: string): Promise<void> {
    const cur = this.inflight.get(signature);
    if (cur) return cur;
    const p = this.ingestNow(signature).finally(() => this.inflight.delete(signature));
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
        if (st?.confirmationStatus === "finalized") fin.push(p.signature);
        else if (!st && p.slot < finalizedSlot) gone.push(p.signature);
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
