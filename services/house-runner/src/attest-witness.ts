import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * P4-01: the runner's own copy of what the AI gateway's decision log looked like. The gateway keeps a hash-chained log (attestlog.ts) and
 * answers every attestation with the log line that fixes it and the log's head. A gateway operator who deleted or rewrote its log (to
 * re-roll a move) cannot also rewrite this copy, which sits on the runner's volume: a record that contradicts what was seen, a chain that does
 * not link to the neighbours seen, or a head behind what was seen is refused (the ply is not attested, so a Real-mode window voids).
 */
export interface WitnessRecord {
  seq: number;
  prev: string;
  h: string;
}
export interface WitnessProof {
  record: WitnessRecord;
  head: { seq: number; h: string };
}

export class AttestWitnessError extends Error {}

const HEX64 = /^[0-9a-f]{64}$/;

export class AttestWitness {
  private seen = new Map<number, WitnessRecord>();
  private maxSeq = 0;

  private readonly path: string | null;

  constructor(path: string | null) {
    this.path = path;
    if (path && existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const r = JSON.parse(line) as WitnessRecord;
          if (Number.isSafeInteger(r.seq) && HEX64.test(r.h) && HEX64.test(r.prev)) this.note(r, false);
        } catch {
          // a torn last line of our own file: that record is simply seen again
        }
      }
    }
  }

  get highest(): number {
    return this.maxSeq;
  }

  /** The newest decision-log head this runner has seen ({seq 0, zeros} before any decision): the head a window commits with its open anchor. */
  head(): { seq: number; h: string } {
    const r = this.seen.get(this.maxSeq);
    return r ? { seq: r.seq, h: r.h } : { seq: 0, h: "0".repeat(64) };
  }

  private note(r: WitnessRecord, persist: boolean): void {
    if (this.seen.has(r.seq)) return;
    this.seen.set(r.seq, r);
    if (r.seq > this.maxSeq) this.maxSeq = r.seq;
    if (persist && this.path) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, JSON.stringify(r) + "\n");
    }
  }

  private checkHead(head: { seq: number; h: string }): void {
    if (!Number.isSafeInteger(head.seq) || head.seq < 0 || !HEX64.test(head.h)) throw new AttestWitnessError("the gateway's log head is malformed");
    if (head.seq < this.maxSeq) throw new AttestWitnessError(`the gateway's decision log is behind what this runner saw (${head.seq} < ${this.maxSeq}): it was truncated or rewritten`);
    const at = this.seen.get(head.seq);
    if (at && at.h !== head.h) throw new AttestWitnessError(`the gateway's decision log head differs from the line this runner saw at ${head.seq}: it was rewritten`);
  }

  /** The head the gateway reports at start (GET /v1/fingerprint). Throws when it contradicts what was seen. */
  checkStartHead(head: { seq: number; h: string } | null): void {
    if (head) this.checkHead(head);
    else if (this.maxSeq > 0) throw new AttestWitnessError("the gateway reports no decision log head but this runner saw decisions");
  }

  /** Checks one attestation's proof against everything seen, then remembers it. */
  check(p: WitnessProof | undefined): void {
    if (!p || !p.record || !p.head) throw new AttestWitnessError("the gateway's attestation carries no decision-log proof");
    const r = p.record;
    if (!Number.isSafeInteger(r.seq) || r.seq < 1 || !HEX64.test(r.h) || !HEX64.test(r.prev)) throw new AttestWitnessError("the decision-log record is malformed");
    const same = this.seen.get(r.seq);
    if (same && (same.h !== r.h || same.prev !== r.prev)) throw new AttestWitnessError(`the gateway's decision ${r.seq} differs from what this runner saw: the log was rewritten`);
    const before = this.seen.get(r.seq - 1);
    if (before && before.h !== r.prev) throw new AttestWitnessError(`the gateway's decision ${r.seq} does not follow the decision this runner saw before it`);
    const after = this.seen.get(r.seq + 1);
    if (after && after.prev !== r.h) throw new AttestWitnessError(`the gateway's decision ${r.seq} is not the one the next decision this runner saw follows`);
    if (r.seq === 1 && r.prev !== "0".repeat(64)) throw new AttestWitnessError("the first decision does not start the chain");
    if (p.head.seq < r.seq || (p.head.seq === r.seq && p.head.h !== r.h)) throw new AttestWitnessError("the gateway's log head does not cover its own record");
    this.checkHead(p.head);
    this.note(r, true);
  }
}
