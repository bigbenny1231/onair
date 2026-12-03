/** Postgres access: migrations and the typed queries the ingester, API and keeper use. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Status = "confirmed" | "finalized";
export type Json = Record<string, unknown>;

export interface TxRow { signature: string; slot: number; block_time: number | null; status: Status; failed: boolean; fee_payer: string | null; account_keys: string[] }
export interface EventRow { signature: string; seq: number; ix_index: number; slot: number; block_time: number | null; program: string; name: string; data: Json; status: Status }
export interface AccountRow { address: string; program: string; name: string; data: Json; lamports: number; slot: number }
export interface FeedSigRow { subject: string; signature: string; feed_key: string; feed_sig: string; message: string }

const MIGRATIONS = join(fileURLToPath(new URL(".", import.meta.url)), "../migrations");

// bigint columns come back as numbers (slots and unix times fit in 2^53).
pg.types.setTypeParser(20, (v) => Number(v));

export class Db {
  readonly pool: pg.Pool;
  constructor(url: string, max = 8) {
    // statement_timeout: no query may hold one of the few pool connections for long (RT-D-7).
    this.pool = new pg.Pool({ connectionString: url, max, statement_timeout: 20_000 });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async q<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.pool.query<T>(sql, params)).rows;
  }

  async tx<T>(f: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const out = await f(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** Applies migrations/*.sql in name order, each once. Safe to run from several processes. */
  async migrate(dir = MIGRATIONS): Promise<string[]> {
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const applied: string[] = [];
    await this.tx(async (c) => {
      await c.query("SET LOCAL statement_timeout = 0"); // an index build on a big table may take minutes
      await c.query("SELECT pg_advisory_xact_lock(7316001)");
      await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
      const done = new Set((await c.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
      for (const f of files) {
        if (done.has(f)) continue;
        await c.query(readFileSync(join(dir, f), "utf8"));
        await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
        applied.push(f);
      }
    });
    return applied;
  }

  /* ---------------- writes (ingester) ---------------- */

  /** Inserts a transaction with its events and feed signatures; a repeat is a no-op. */
  async putTx(t: TxRow, events: Omit<EventRow, "signature" | "slot" | "block_time" | "status">[], feeds: Omit<FeedSigRow, "signature">[]): Promise<boolean> {
    return this.tx(async (c) => {
      const r = await c.query(
        `INSERT INTO txs (signature, slot, block_time, status, failed, fee_payer, account_keys) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (signature) DO NOTHING`,
        [t.signature, t.slot, t.block_time, t.status, t.failed, t.fee_payer, t.account_keys],
      );
      if (r.rowCount === 0) return false;
      for (const e of events) {
        await c.query(
          `INSERT INTO events (signature, seq, ix_index, slot, block_time, program, name, data, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [t.signature, e.seq, e.ix_index, t.slot, t.block_time, e.program, e.name, e.data, t.status],
        );
      }
      for (const f of feeds) {
        await c.query(
          `INSERT INTO feed_sigs (subject, signature, feed_key, feed_sig, message) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (subject) DO UPDATE SET signature = EXCLUDED.signature, feed_key = EXCLUDED.feed_key, feed_sig = EXCLUDED.feed_sig, message = EXCLUDED.message`,
          [f.subject, t.signature, f.feed_key, f.feed_sig, f.message],
        );
      }
      return true;
    });
  }

  async hasTx(signature: string): Promise<boolean> {
    return (await this.q("SELECT 1 FROM txs WHERE signature = $1", [signature])).length > 0;
  }

  async finalizeTxs(signatures: string[]): Promise<void> {
    if (!signatures.length) return;
    await this.tx(async (c) => {
      await c.query("UPDATE txs SET status = 'finalized' WHERE signature = ANY($1)", [signatures]);
      await c.query("UPDATE events SET status = 'finalized' WHERE signature = ANY($1)", [signatures]);
    });
  }

  /** Deletes dropped transactions (events and feed signatures cascade); returns the accounts they touched. */
  async dropTxs(signatures: string[]): Promise<string[]> {
    if (!signatures.length) return [];
    const rows = await this.q<{ k: string }>("SELECT DISTINCT unnest(account_keys) AS k FROM txs WHERE signature = ANY($1)", [signatures]);
    await this.q("DELETE FROM txs WHERE signature = ANY($1)", [signatures]);
    return rows.map((r) => r.k);
  }

  async pendingTxs(limit = 256): Promise<{ signature: string; slot: number }[]> {
    return this.q("SELECT signature, slot FROM txs WHERE status = 'confirmed' ORDER BY slot LIMIT $1", [limit]);
  }

  /** Upserts an account unless the stored copy is from a later slot. */
  async putAccount(a: AccountRow): Promise<void> {
    await this.q(
      `INSERT INTO accounts (address, program, name, data, lamports, slot) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (address) DO UPDATE SET program = EXCLUDED.program, name = EXCLUDED.name, data = EXCLUDED.data,
         lamports = EXCLUDED.lamports, slot = EXCLUDED.slot, updated_at = now()
       WHERE accounts.slot <= EXCLUDED.slot`,
      [a.address, a.program, a.name, a.data, a.lamports, a.slot],
    );
  }

  async deleteAccount(address: string): Promise<void> {
    await this.q("DELETE FROM accounts WHERE address = $1", [address]);
  }

  /**
   * Removes a program's rows that a full getProgramAccounts snapshot (taken at `slot`) did not return: accounts closed
   * while the indexer was down or its subscription was dropped. Rows written after the snapshot slot are kept.
   */
  async deleteMissingAccounts(program: string, keep: string[], slot: number): Promise<number> {
    const rows = await this.q<{ address: string }>(
      "DELETE FROM accounts WHERE program = $1 AND slot <= $2 AND NOT (address = ANY($3)) RETURNING address",
      [program, slot, keep],
    );
    return rows.length;
  }

  async cursor(program: string): Promise<{ signature: string; slot: number } | null> {
    return (await this.q<{ signature: string; slot: number }>("SELECT signature, slot FROM cursors WHERE program = $1", [program]))[0] ?? null;
  }

  async setCursor(program: string, signature: string, slot: number): Promise<void> {
    await this.q(
      `INSERT INTO cursors (program, signature, slot) VALUES ($1,$2,$3)
       ON CONFLICT (program) DO UPDATE SET signature = EXCLUDED.signature, slot = EXCLUDED.slot WHERE cursors.slot <= EXCLUDED.slot`,
      [program, signature, slot],
    );
  }

  async putMeta(kind: string, id: string, data: Json): Promise<void> {
    await this.q(
      `INSERT INTO offchain_meta (kind, id, data) VALUES ($1,$2,$3)
       ON CONFLICT (kind, id) DO UPDATE SET data = offchain_meta.data || EXCLUDED.data, updated_at = now()`,
      [kind, id, data],
    );
  }

  /* ---------------- reads (API, keeper) ---------------- */

  async accountsByName(name: string, where = "", params: unknown[] = []): Promise<AccountRow[]> {
    return this.q<AccountRow>(`SELECT address, program, name, data, lamports, slot FROM accounts WHERE name = $1 ${where}`, [name, ...params]);
  }

  async account(address: string): Promise<AccountRow | null> {
    return (await this.q<AccountRow>("SELECT address, program, name, data, lamports, slot FROM accounts WHERE address = $1", [address]))[0] ?? null;
  }

  async events(where: string, params: unknown[] = [], limit = 500): Promise<EventRow[]> {
    return this.q<EventRow>(
      `SELECT signature, seq, ix_index, slot, block_time, program, name, data, status FROM events WHERE ${where} ORDER BY slot DESC, signature, seq LIMIT ${Math.max(1, Math.min(5000, limit))}`,
      params,
    );
  }

  async feedSig(subject: string): Promise<FeedSigRow | null> {
    return (await this.q<FeedSigRow>("SELECT subject, signature, feed_key, feed_sig, message FROM feed_sigs WHERE subject = $1", [subject]))[0] ?? null;
  }

  /** Replaces the whole document (putMeta merges, so it can never remove a field). */
  async replaceMeta(kind: string, id: string, data: Json): Promise<void> {
    await this.q(
      `INSERT INTO offchain_meta (kind, id, data) VALUES ($1,$2,$3)
       ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [kind, id, data],
    );
  }

  /* ---------------- replay guard for signed requests ---------------- */

  /** Signatures seen in the last `windowS` seconds (the replay window plus slack). */
  async recentSignedSeen(windowS = 400): Promise<string[]> {
    return (await this.q<{ sig: string }>("SELECT sig FROM signed_seen WHERE seen_at > now() - ($1 || ' seconds')::interval", [String(windowS)])).map((r) => r.sig);
  }

  /** Remembers a signature; rows past the window are dropped. */
  async recordSignedSeen(sig: string): Promise<void> {
    await this.pool.query("INSERT INTO signed_seen (sig) VALUES ($1) ON CONFLICT DO NOTHING", [sig]);
    await this.pool.query("DELETE FROM signed_seen WHERE seen_at < now() - interval '1 hour'");
  }

  /* ---------------- follows (P5-15) ---------------- */

  /** Adds a follow unless the wallet already follows `max` streams; true when it follows afterwards (a repeat is fine). */
  async addFollow(wallet: string, stream: string, max: number): Promise<boolean> {
    return this.tx(async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [wallet]);
      const have = await c.query("SELECT 1 FROM follows WHERE wallet = $1 AND stream = $2", [wallet, stream]);
      if (have.rowCount) return true;
      const n = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM follows WHERE wallet = $1", [wallet])).rows[0]!.n;
      if (n >= max) return false;
      await c.query("INSERT INTO follows (wallet, stream) VALUES ($1, $2)", [wallet, stream]);
      return true;
    });
  }

  async removeFollow(wallet: string, stream: string): Promise<boolean> {
    return (await this.pool.query("DELETE FROM follows WHERE wallet = $1 AND stream = $2", [wallet, stream])).rowCount! > 0;
  }

  async followsOf(wallet: string): Promise<{ stream: string; since: number }[]> {
    return this.q<{ stream: string; since: number }>("SELECT stream, extract(epoch FROM created_at)::bigint AS since FROM follows WHERE wallet = $1 ORDER BY created_at, stream", [wallet]);
  }

  async followersOf(stream: string, limit = 5000): Promise<string[]> {
    return (await this.q<{ wallet: string }>("SELECT wallet FROM follows WHERE stream = $1 LIMIT $2", [stream, limit])).map((r) => r.wallet);
  }

  /**
   * Stores `data` for (kind, id) unless another id already holds one of the `unique` fields (case-insensitive): first claim wins.
   * `exempt` lets a holder through (the same creator's stream in the other mode shares a slug). Claims of one value are
   * serialized with an advisory lock, so two creators racing for a slug cannot both win.
   */
  async claimMeta(kind: string, id: string, data: Json, unique: string[], exempt?: (holderId: string) => Promise<boolean>): Promise<{ ok: true } | { ok: false; field: string; holder: string }> {
    return this.tx(async (c) => {
      for (const f of unique) {
        const v = data[f];
        if (typeof v !== "string") continue;
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`meta:${kind}:${f}:${v.toLowerCase()}`]);
        const rows = (await c.query<{ id: string }>("SELECT id FROM offchain_meta WHERE kind = $1 AND lower(data->>$2) = lower($3) AND id <> $4", [kind, f, v, id])).rows;
        for (const r of rows) if (!(exempt && (await exempt(r.id)))) return { ok: false as const, field: f, holder: r.id };
      }
      await c.query(
        `INSERT INTO offchain_meta (kind, id, data) VALUES ($1,$2,$3)
         ON CONFLICT (kind, id) DO UPDATE SET data = offchain_meta.data || EXCLUDED.data, updated_at = now()`,
        [kind, id, data],
      );
      return { ok: true as const };
    });
  }

  async meta(kind: string, ids?: string[]): Promise<Map<string, Json>> {
    const rows = ids
      ? await this.q<{ id: string; data: Json }>("SELECT id, data FROM offchain_meta WHERE kind = $1 AND id = ANY($2)", [kind, ids])
      : await this.q<{ id: string; data: Json }>("SELECT id, data FROM offchain_meta WHERE kind = $1", [kind]);
    return new Map(rows.map((r) => [r.id, r.data]));
  }
}
