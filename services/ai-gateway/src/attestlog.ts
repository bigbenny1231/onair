import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "./canonical.js";

/**
 * P4-01: the tamper-evident decision log. Every decision (position, move, model) is one line of a hash chain:
 *   h = sha256(prev | seq | key | move | modelId | illegal | mode),   prev = the previous line's h (zeros for the first)
 * and the head (seq, h) is rewritten to a sidecar file after every append (both fsynced). On start the chain, the head and the file's end
 * are checked and the gateway REFUSES to start (fail closed) when a line was deleted, edited or inserted, the file was truncated behind its
 * head, or the head does not match. A torn last line (a crash in the middle of an append) never released a decision, so it is cut off cleanly
 * and the next line starts on a fresh line; a complete last line only missing its newline is kept.
 *
 * A log the operator can delete together with its head is not proof by itself: the response of every decision carries (seq, prev, h, head), and
 * the house runner keeps its own copy of what it saw (services/house-runner AttestWitness), so a rewritten log fails the runner's check.
 */
export class AttestLogError extends Error {}

export interface LogRecord {
  seq: number;
  key: string;
  move: string;
  modelId: string;
  illegal: number;
  mode: "cloud" | "local";
  prev: string;
  h: string;
}

export const GENESIS = "0".repeat(64);
export const recordHash = (r: Omit<LogRecord, "h">): string => sha256Hex(`${r.prev}|${r.seq}|${r.key}|${r.move}|${r.modelId}|${r.illegal}|${r.mode}`);

export interface Head {
  seq: number;
  h: string;
}

function fsyncFile(path: string, data: string, flag: "a" | "w"): void {
  const fd = openSync(path, flag, 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class AttestLog {
  readonly records: LogRecord[] = [];
  private readonly byKey = new Map<string, LogRecord>();
  /** Set when a torn last line was cut off at load (reported at start). */
  repairedTornLine = false;
  /** Set when a log of the previous (unchained) format was set aside at load. */
  archivedLegacy: string | null = null;

  constructor(private readonly path: string | null) {
    if (path) this.load(path);
  }

  get head(): Head {
    const last = this.records[this.records.length - 1];
    return last ? { seq: last.seq, h: last.h } : { seq: 0, h: GENESIS };
  }

  get(key: string): LogRecord | undefined {
    return this.byKey.get(key);
  }

  private load(path: string): void {
    const headPath = `${path}.head`;
    mkdirSync(dirname(path), { recursive: true });
    let head: Head | null = null;
    if (existsSync(headPath)) {
      try {
        const j = JSON.parse(readFileSync(headPath, "utf8")) as Head;
        if (!Number.isSafeInteger(j.seq) || j.seq < 0 || !/^[0-9a-f]{64}$/.test(j.h)) throw new Error("bad head");
        head = j;
      } catch {
        throw new AttestLogError(`${headPath} is unreadable: refusing to start (the attestation log cannot be checked)`);
      }
    }
    if (!existsSync(path)) {
      if (head && head.seq > 0) throw new AttestLogError(`${path} is missing but its head records ${head.seq} decisions: refusing to start`);
      return;
    }
    let text = readFileSync(path, "utf8");
    // The unchained format of the first release: set it aside (its keys differ anyway) and start a chain.
    const firstLine = text.split("\n").find((l) => l.trim());
    if (firstLine) {
      try {
        const j = JSON.parse(firstLine) as Record<string, unknown>;
        if (j && typeof j === "object" && !("h" in j) && "key" in j && !head) {
          const aside = `${path}.v1-${Date.now()}`;
          renameSync(path, aside);
          this.archivedLegacy = aside;
          return;
        }
      } catch {
        // handled below as a torn or corrupt line
      }
    }
    let torn: string | null = null;
    if (text.length > 0 && !text.endsWith("\n")) {
      const cut = text.lastIndexOf("\n") + 1;
      torn = text.slice(cut);
      text = text.slice(0, cut);
    }
    let prev = GENESIS;
    for (const [i, line] of text.split("\n").entries()) {
      if (!line) continue;
      let r: LogRecord;
      try {
        r = JSON.parse(line) as LogRecord;
      } catch {
        throw new AttestLogError(`${path} line ${i + 1} is not valid: refusing to start (a decision line was edited)`);
      }
      if (r.seq !== this.records.length + 1 || r.prev !== prev || r.h !== recordHash(r)) throw new AttestLogError(`${path} line ${i + 1} breaks the hash chain: refusing to start (a line was deleted, inserted or edited)`);
      if (this.byKey.has(r.key)) throw new AttestLogError(`${path} line ${i + 1} decides a position twice: refusing to start`);
      this.records.push(r);
      this.byKey.set(r.key, r);
      prev = r.h;
    }
    if (torn !== null) {
      // A complete record that only lacks its newline is kept; anything else is a torn append that never released a decision.
      let keep: LogRecord | null = null;
      try {
        const r = JSON.parse(torn) as LogRecord;
        if (r.seq === this.records.length + 1 && r.prev === prev && r.h === recordHash(r) && !this.byKey.has(r.key)) keep = r;
      } catch {
        // torn
      }
      if (keep) {
        this.records.push(keep);
        this.byKey.set(keep.key, keep);
        fsyncFile(path, "\n", "a");
      } else {
        truncateSync(path, Buffer.byteLength(text));
        this.repairedTornLine = true;
      }
    }
    const last = this.head;
    if (head) {
      if (head.seq > last.seq) throw new AttestLogError(`${path} holds ${last.seq} decisions but its head records ${head.seq}: the log was truncated, refusing to start`);
      if (head.seq === last.seq) {
        if (head.h !== last.h) throw new AttestLogError(`${path} does not match its head: refusing to start`);
      } else if (head.seq === last.seq - 1 && this.records[head.seq - 1]?.h === head.h) {
        this.writeHead(last); // a crash between the append and the head update: the chain proves the extra line
      } else {
        throw new AttestLogError(`${path} is ${last.seq - head.seq} decisions ahead of its head: refusing to start`);
      }
    } else if (last.seq > 1) {
      throw new AttestLogError(`${path} has no head file: refusing to start`);
    } else if (last.seq === 1) {
      this.writeHead(last);
    }
  }

  private writeHead(h: Head): void {
    if (!this.path) return;
    const tmp = `${this.path}.head.tmp`;
    fsyncFile(tmp, JSON.stringify(h), "w");
    renameSync(tmp, `${this.path}.head`);
  }

  /** Appends a decision (fsynced before it is returned, so a released decision is on disk) and moves the head. */
  append(d: { key: string; move: string; modelId: string; illegal: number; mode: "cloud" | "local" }): LogRecord {
    if (this.byKey.has(d.key)) throw new AttestLogError("a position is decided once");
    const base = { seq: this.records.length + 1, ...d, prev: this.head.h };
    const r: LogRecord = { ...base, h: recordHash(base) };
    if (this.path) {
      fsyncFile(this.path, JSON.stringify(r) + "\n", "a");
      this.writeHead({ seq: r.seq, h: r.h });
    }
    this.records.push(r);
    this.byKey.set(r.key, r);
    return r;
  }
}
