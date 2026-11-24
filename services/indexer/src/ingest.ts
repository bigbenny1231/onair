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
      this.log("accounts synced", { program: name, count: res.value.length });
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

  private async watchAccounts(program: OnairProgram, id: string): Promise<void> {
    const subs = createSolanaRpcSubscriptions(this.o.wsUrl);
    while (!this.stopped) {
      try {
        const it = await subs.programNotifications(address(id), { encoding: "base64", commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        for await (const n of it) {
          const acc = n.value.account;
          await this.putRawAccount(program, n.value.pubkey, Uint8Array.from(Buffer.from(acc.data[0], "base64")), BigInt(acc.lamports), Number(n.context.slot));
        }
      } catch (e) {
        if (this.stopped) return;
        this.log("account subscription dropped; resyncing", { program, error: String(e) });
        await sleep(1000);
        await this.syncAccounts().catch(() => undefined);
      }
    }
  }

  /* ---------------- transactions ---------------- */

  private async watchLogs(program: OnairProgram, id: string): Promise<void> {
    const subs = createSolanaRpcSubscriptions(this.o.wsUrl);
    while (!this.stopped) {
      try {
        const it = await subs.logsNotifications({ mentions: [address(id)] }, { commitment: "confirmed" }).subscribe({ abortSignal: this.ac.signal });
        for await (const n of it) {
          if (n.value.err) continue;
          void this.ingest(n.value.signature);
        }
      } catch (e) {
        if (this.stopped) return;
        this.log("log subscription dropped; backfilling", { program, error: String(e) });
        await sleep(1000);
        await this.backfill(program).catch(() => undefined);
      }
    }
  }

  /** Fetches and stores one transaction (once, however many programs or paths report it). */
  ingest(signature: string): Promise<void> {
    const cur = this.inflight.get(signature);
    if (cur) return cur;
    const p = this.ingestNow(signature)
      .catch((e) => this.log("ingest failed", { signature, error: String(e) }))
      .finally(() => this.inflight.delete(signature));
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

  /** Ingests every signature since the program's cursor (oldest first), then moves the cursor. */
  async backfill(program: OnairProgram): Promise<number> {
    const id = this.o.client.ids[program];
    const cursor = await this.o.db.cursor(program);
    const limit = this.o.backfillLimit ?? 20_000;
    const sigs: { signature: string; slot: number }[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.o.client.rpc
        .getSignaturesForAddress(address(id), { limit: 1000, commitment: "confirmed", ...(before ? { before: before as Signature } : {}), ...(cursor ? { until: cursor.signature as Signature } : {}) })
        .send();
      for (const s of page) if (!s.err) sigs.push({ signature: s.signature, slot: Number(s.slot) });
      if (page.length < 1000 || sigs.length >= limit) break;
      before = page[page.length - 1]!.signature;
    }
    sigs.reverse();
    for (const s of sigs) await this.ingest(s.signature);
    const newest = sigs[sigs.length - 1];
    if (newest) await this.o.db.setCursor(program, newest.signature, newest.slot);
    if (sigs.length) this.log("backfilled", { program, count: sigs.length });
    return sigs.length;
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
