/**
 * Persistent ledger of subjects this Bridge has signed a settle for (OFF-PROOF-BRIDGE-3). A subject is keyed by
 * its 32 bytes (lowercase hex), so base58 and hex spellings of one pubkey are one entry, and an entry is written
 * (and fsynced) BEFORE the settle message is signed: a crash or restart can never lead to a second signature
 * for the same subject, whatever the new session would have decided.
 *
 * File format: one record per line, `<8 hex checksum of the JSON> <JSON>\n` (the checksum is the first 4 bytes of the
 * JSON's sha256). On load, a torn last line (a crash in the middle of an append) is cut off the file, so the next append
 * starts on a fresh line and cannot be glued onto the fragment; a line whose checksum fails is skipped. Plain JSON lines
 * of the older format are still read. Records:
 *   {"k":subject,"outcome":n,"sessionId":..,"atMs":..,"st":"signing"}   written before the settle is signed
 *   {"k":subject,"st":"sent"}                                             written once the settle frame is recorded and queued
 * A subject that is "signing" with no "sent" was interrupted by a crash: it may be signed again, but only for the SAME
 * outcome (pendingOutcome), never a different one.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, truncateSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { bytesToHex, pubkeyBytes } from "./bytes.ts";

export const subjectKey = (subject: string): string => bytesToHex(pubkeyBytes(subject));

export interface SubjectLedger {
  has(subject: string): boolean;
  /** Record a subject as signed. Throws when it cannot be made durable (the caller must then not sign). */
  add(subject: string, meta: { outcome: number; sessionId: string; atMs: number }): void;
  /** The outcome a crashed, unfinished settle of this subject was signing, if there is one (re-sign only that outcome). */
  pendingOutcome?(subject: string): number | undefined;
  /** The settle frame of this subject has been recorded and queued for delivery. */
  markSent?(subject: string): void;
}

export class MemoryLedger implements SubjectLedger {
  private readonly set = new Set<string>();
  has(subject: string): boolean {
    return this.set.has(subjectKey(subject));
  }
  add(subject: string): void {
    this.set.add(subjectKey(subject));
  }
}

const sum = (json: string): string => createHash("sha256").update(json).digest("hex").slice(0, 8);
const KEY = /^[0-9a-f]{64}$/;

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // not supported on every platform; the file itself is fsynced
  }
}

export class FileLedger implements SubjectLedger {
  private readonly set = new Set<string>();
  private readonly signing = new Map<string, number>();
  private readonly path: string;
  private dirty = false;
  /** Lines cut off or skipped when the file was loaded (a torn tail, a failed checksum). */
  readonly repaired: { tornBytes: number; badLines: number } = { tornBytes: 0, badLines: 0 };

  constructor(path: string) {
    this.path = path;
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fresh = !existsSync(path);
    if (fresh) {
      closeSync(openSync(path, "a", 0o600));
      fsyncDir(dir);
    } else this.load();
  }

  private load(): void {
    const buf = readFileSync(this.path);
    const text = buf.toString("utf8");
    const lastNl = text.lastIndexOf("\n");
    // A torn tail: bytes after the last newline are a record that never finished. It cannot name a subject we signed
    // (a record is complete before its settle is signed), so cut it off; the next append then starts a fresh line.
    if (lastNl + 1 < text.length) {
      const keep = Buffer.byteLength(text.slice(0, lastNl + 1));
      this.repaired.tornBytes = buf.length - keep;
      truncateSync(this.path, keep);
      this.syncFile();
    }
    for (const line of text.slice(0, lastNl + 1).split("\n")) {
      if (!line.trim()) continue;
      let json = line;
      const m = /^([0-9a-f]{8}) (.*)$/.exec(line);
      if (m) {
        if (sum(m[2]!) !== m[1]) {
          this.repaired.badLines++;
          continue;
        }
        json = m[2]!;
      }
      try {
        const j = JSON.parse(json) as { k?: unknown; outcome?: unknown; st?: unknown };
        if (typeof j.k !== "string" || !KEY.test(j.k)) {
          this.repaired.badLines++;
          continue;
        }
        if (j.st === "sent") {
          this.set.add(j.k);
          this.signing.delete(j.k);
        } else {
          this.set.add(j.k);
          if (j.st === "signing" && typeof j.outcome === "number") this.signing.set(j.k, j.outcome);
        }
      } catch {
        this.repaired.badLines++;
      }
    }
  }

  private syncFile(): void {
    const fd = openSync(this.path, "r+");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** After a failed append the file may end in a fragment: cut back to the last newline before writing again. */
  private repairTail(): void {
    const size = statSync(this.path).size;
    if (size === 0) return;
    const buf = readFileSync(this.path);
    if (buf[buf.length - 1] === 0x0a) return;
    const nl = buf.lastIndexOf(0x0a);
    truncateSync(this.path, nl + 1);
  }

  private append(rec: Record<string, unknown>): void {
    if (this.dirty) {
      this.repairTail();
      this.dirty = false;
    }
    const json = JSON.stringify(rec);
    const fd = openSync(this.path, "a", 0o600);
    try {
      this.dirty = true;
      writeSync(fd, `${sum(json)} ${json}\n`);
      fsyncSync(fd);
      this.dirty = false;
    } finally {
      closeSync(fd);
    }
  }

  has(subject: string): boolean {
    return this.set.has(subjectKey(subject));
  }

  pendingOutcome(subject: string): number | undefined {
    return this.signing.get(subjectKey(subject));
  }

  add(subject: string, meta: { outcome: number; sessionId: string; atMs: number }): void {
    const k = subjectKey(subject);
    const held = this.signing.get(k);
    // A crashed settle may be signed again, for the same outcome only.
    if (this.set.has(k)) {
      if (held === meta.outcome) return;
      if (held === undefined) return;
      throw new Error("subject was already being signed with another outcome");
    }
    this.append({ k, ...meta, st: "signing" });
    this.set.add(k);
    this.signing.set(k, meta.outcome);
  }

  markSent(subject: string): void {
    const k = subjectKey(subject);
    if (!this.signing.has(k)) return;
    this.append({ k, st: "sent" });
    this.signing.delete(k);
  }
}
