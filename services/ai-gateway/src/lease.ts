import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export class LeaseError extends Error {}

export interface Lease {
  readonly path: string;
  /** Stop refreshing and remove the lock file (only when it is still ours). */
  release(): void;
}

interface LeaseRecord {
  token: string;
  pid: number;
  host: string;
  at: string;
}

/**
 * P4-08: a single-writer lock on a file the gateway appends to (the usage ledger, the attestation cache). The spend caps and the
 * once-per-ply rule only hold when one process writes them, so a second writer refuses to start instead of doubling the cap.
 *
 * A lease: the lock file is created exclusively and its mtime refreshed every ttl/3. It is taken over when it is the same process
 * identity (same host name and pid: a restarted container) or when it has not been refreshed for `ttlMs` (a crashed holder). Anything
 * else is a live second instance and throws LeaseError.
 */
export function acquireLease(path: string, o: { ttlMs?: number; pid?: number; host?: string; now?: () => number } = {}): Lease {
  const ttlMs = o.ttlMs ?? 30_000;
  const pid = o.pid ?? process.pid;
  const host = o.host ?? hostname();
  const now = o.now ?? Date.now;
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const rec: LeaseRecord = { token: randomUUID(), pid, host, at: new Date(now()).toISOString() };
  const write = (flag: "wx" | "w") => {
    const fd = openSync(lockPath, flag);
    try {
      writeFileSync(fd, JSON.stringify(rec));
    } finally {
      closeSync(fd);
    }
  };
  try {
    write("wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    let held: Partial<LeaseRecord> = {};
    try {
      held = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LeaseRecord>;
    } catch {
      // an unreadable lock file is a torn write from a crashed holder
    }
    const age = now() - statSync(lockPath).mtimeMs;
    const mine = held.pid === pid && held.host === host;
    if (!mine && age < ttlMs) {
      throw new LeaseError(`another gateway instance holds ${path} (pid ${String(held.pid)} on ${String(held.host)}); refusing to start a second writer, which would double the spend cap`);
    }
    write("w");
  }
  const timer = setInterval(() => {
    try {
      utimesSync(lockPath, new Date(), new Date());
    } catch {
      // a lost lock file is re-created by the next refresh of a live holder
      try { write("w"); } catch { /* ignore */ }
    }
  }, Math.max(100, Math.round(ttlMs / 3)));
  timer.unref();
  return {
    path: lockPath,
    release() {
      clearInterval(timer);
      try {
        if (existsSync(lockPath) && (JSON.parse(readFileSync(lockPath, "utf8")) as LeaseRecord).token === rec.token) unlinkSync(lockPath);
      } catch {
        // nothing to release
      }
    },
  };
}
