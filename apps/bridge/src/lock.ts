/**
 * One Bridge per data directory (P6-18). Two Bridges on one data dir would share the settled-subjects ledger and the outbox
 * and could each sign a settle for the same call. `bridge.lock` holds the pid of the running Bridge; a second start refuses while
 * that process is alive, and takes over a lock whose process is gone (a crash).
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export class BridgeLockedError extends Error {
  readonly pid: number;
  readonly file: string;
  constructor(pid: number, file: string) {
    super(`another Bridge (pid ${pid}) is already running on this data folder (${file}); stop it first, or set ONAIR_BRIDGE_HOME to use another folder`);
    this.pid = pid;
    this.file = file;
  }
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

export interface BridgeLock { file: string; release(): void }

export function acquireBridgeLock(dir: string, pid = process.pid, isAlive: (pid: number) => boolean = alive): BridgeLock {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "bridge.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      try { writeSync(fd, `${pid}\n`); } finally { closeSync(fd); }
      let released = false;
      return { file, release: () => { if (released) return; released = true; try { if (parseInt(readFileSync(file, "utf8"), 10) === pid) unlinkSync(file); } catch { /* already gone */ } } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let other = NaN;
      try { other = parseInt(readFileSync(file, "utf8"), 10); } catch { /* vanished: try again */ }
      if (Number.isInteger(other) && other > 0 && other !== pid && isAlive(other)) throw new BridgeLockedError(other, file);
      // a stale lock (its process is gone, or the file is torn): take it over
      try { unlinkSync(file); } catch { /* raced with another starter: loop and see who wins */ }
    }
  }
  throw new Error(`could not take ${file}`);
}
