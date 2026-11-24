/**
 * Persistent ledger of subjects this Bridge has signed a settle for (OFF-PROOF-BRIDGE-3). A subject is keyed by
 * its 32 bytes (lowercase hex), so base58 and hex spellings of one pubkey are one entry, and an entry is written
 * (and fsynced) BEFORE the settle message is signed: a crash or restart can never lead to a second signature
 * for the same subject, whatever the new session would have decided.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { bytesToHex, pubkeyBytes } from "./bytes.ts";

export const subjectKey = (subject: string): string => bytesToHex(pubkeyBytes(subject));

export interface SubjectLedger {
  has(subject: string): boolean;
  /** Record a subject as signed. Throws when it cannot be made durable (the caller must then not sign). */
  add(subject: string, meta: { outcome: number; sessionId: string; atMs: number }): void;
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

/** One JSON line per signed subject, append-only. */
export class FileLedger implements SubjectLedger {
  private readonly set = new Set<string>();
  private readonly path: string;
  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const j = JSON.parse(line) as { k?: unknown };
          if (typeof j.k === "string" && /^[0-9a-f]{64}$/.test(j.k)) this.set.add(j.k);
        } catch {
          // a torn last line cannot name a subject we signed (the line is written before the signature)
        }
      }
    }
  }
  has(subject: string): boolean {
    return this.set.has(subjectKey(subject));
  }
  add(subject: string, meta: { outcome: number; sessionId: string; atMs: number }): void {
    const k = subjectKey(subject);
    if (this.set.has(k)) return;
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, JSON.stringify({ k, ...meta }) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.set.add(k);
  }
}
