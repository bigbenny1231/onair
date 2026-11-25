import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { sha256Hex } from "./canonical.js";
import { AttestLog, type Head, type LogRecord } from "./attestlog.js";
import { analysePosition, PositionError, type Position } from "./headline.js";
import type { LocalHeadline } from "./headline-local.js";
import { acquireLease, type Lease } from "./lease.js";
import type { RunResult } from "./types.js";

/**
 * P4-01: gateway-attested single-shot headline-chess moves.
 *
 * The house runner asks this gateway for the model's move at a position; the gateway answers with the move and an Ed25519 signature over
 * (configRoot, windowId, ply, position hash, illegal attempts, model id, move). The signed move is what the gateway itself decided:
 *  - it derives the legal moves from the FEN (the request's list is ignored), requires the FEN to be a real canonical position and the move
 *    list to replay to it, and ignores any deadline the caller sends (the route's committed deadline applies);
 *  - the answer is decided ONCE per (position, verified game) and kept in a tamper-evident hash-chained log (attestlog.ts); a second ask
 *    returns the same move re-signed for the asking window, whatever ply or window it names;
 *  - it NEVER signs a decline for a timeout, a cap, a refusal or an outage (those answer 503 and cache nothing, the runner voids the window);
 *    a decline ("none" = play the engine fallback) is signed only when the model itself gave no legal move under the gateway's own check.
 * Independence: a key the operator chose proves nothing against the operator. Two real checks exist: the LOCAL deterministic model (mode "local":
 * anyone can re-derive each move from the pinned model digest, see headline-local.ts) and an attestation key supplied from an independent
 * source (VerifyOptions.expectedAttestKey). The cloud models (mode "cloud") are checkable by neither unless the key is independent.
 *
 * ZR5 (M2): the signature also covers the decision-log record that fixed the decision (seq, prev, h), the sha256 of the game so far and the
 * decision mode, so the verifier can recompute the record hash from the replayed game (key = sha256(mode|positionHash|historyHash)) and an
 * operator cannot edit the record number or present a transposed history (same FEN, a fresh roll) as the signed decision.
 *
 * The signed layout is identical to packages/house-sim/src/attest.ts (encodeAttest); a shared test vector pins both.
 */
export const TAG_ATTEST = "ONAIR/HOUSE/ATTEST/v2";
export const ATTEST_DECLINE = "none";
const MAX_ATTEMPTS = 3;
/** The prompt names the game: a fixed id, so the first caller cannot shape the cached decision through it. */
export const HEADLINE_GAME_ID = "engine-room-headline";

const u16 = (n: number) => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str16 = (s: string) => {
  const b = Buffer.from(s, "utf8");
  return Buffer.concat([u16(b.length), b]);
};

export interface AttestMsg {
  configRoot: Buffer;
  windowId: number;
  ply: number;
  positionHash: Buffer;
  /** sha256 of the verified game so far (UTF-8 of the UCI moves joined by a space), 32 bytes. */
  historyHash: Buffer;
  mode: "cloud" | "local";
  /** The decision-log record that fixed this decision. */
  log: { seq: number; prev: Buffer; h: Buffer };
  illegal: number;
  modelId: string;
  move: string;
}

export function encodeAttest(m: AttestMsg): Buffer {
  return Buffer.concat([
    Buffer.from(TAG_ATTEST, "ascii"), m.configRoot, u64(m.windowId), u64(m.ply), m.positionHash, m.historyHash, Buffer.from([m.mode === "local" ? 1 : 0]),
    u64(m.log.seq), m.log.prev, m.log.h, u16(m.illegal), str16(m.modelId), str16(m.move),
  ]);
}

export interface AttestRequest {
  configRoot: string;
  windowId: number;
  /** The sim tick at which the ply is played. */
  ply: number;
  /** Informational only (not signed, not trusted, not in the prompt). */
  gameId?: string;
  fen: string;
  /** Optional: when given it must be the side to move in the FEN. */
  side?: "white" | "black";
  /** The game so far (UCI): it must replay from the standard start to exactly `fen`. */
  history?: string[];
  /** "local" asks for the re-derivable local model; default "cloud". */
  mode?: "cloud" | "local";
  /** Ignored: the route's committed deadline applies. Kept so older callers still parse. */
  legalMoves?: unknown;
  deadlineMs?: unknown;
}

export interface Attestation {
  windowId: number;
  ply: number;
  positionHash: string;
  historyHash: string;
  mode: "cloud" | "local";
  /** The decision-log record, signed (see the header). */
  log: { seq: number; prev: string; h: string };
  illegal: number;
  modelId: string;
  move: string;
  sig: string;
}

/** The log line that fixes this decision, and the log's head: a witness (the house runner) records both. */
export interface AttestProof {
  record: Pick<LogRecord, "seq" | "prev" | "h">;
  head: Head;
}

interface Decided {
  move: string;
  modelId: string;
  illegal: number;
  record: LogRecord;
}

export class AttestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Loads a 32-byte Ed25519 seed (64 hex characters) from a file's text. */
export function parseSeed(text: string): Buffer {
  const t = text.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(t)) throw new Error("the attestation key file must hold a 32-byte Ed25519 seed as 64 hex characters");
  return Buffer.from(t, "hex");
}

export class Attestor {
  private readonly key;
  readonly publicKeyHex: string;
  readonly log: AttestLog;
  private inflight = new Map<string, Promise<Decided>>();
  private lease: Lease | null = null;

  constructor(
    seed: Buffer,
    /** Runs the cloud headline job (the gateway's own schema check turns an illegal move into an invalid_output attempt). */
    private readonly runJob: (input: Record<string, unknown>, requestId: string) => Promise<RunResult>,
    private readonly modelIdOf: (alias: string | null) => string,
    private readonly cachePath: string | null = null,
    leaseOpts?: Parameters<typeof acquireLease>[1],
    /** The re-derivable local model (null = mode "local" is not offered). */
    readonly local: LocalHeadline | null = null,
  ) {
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
    this.publicKeyHex = Buffer.from(createPublicKey(this.key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
    if (cachePath) this.lease = acquireLease(cachePath, leaseOpts);
    try {
      // A tampered, truncated or edited log throws here: the gateway does not start (fail closed).
      this.log = new AttestLog(cachePath);
    } catch (e) {
      this.lease?.release();
      throw e;
    }
  }

  release(): void {
    this.lease?.release();
  }

  private validate(r: AttestRequest): Position {
    if (!r || typeof r !== "object") throw new AttestError("a request body is required");
    if (typeof r.configRoot !== "string" || !/^[0-9a-f]{64}$/i.test(r.configRoot)) throw new AttestError("configRoot must be 32 bytes of hex");
    if (!Number.isSafeInteger(r.windowId) || r.windowId < 0) throw new AttestError("windowId must be a non-negative integer");
    if (!Number.isSafeInteger(r.ply) || r.ply < 0) throw new AttestError("ply must be a non-negative integer");
    if (r.mode !== undefined && r.mode !== "cloud" && r.mode !== "local") throw new AttestError("mode must be cloud or local");
    if (r.mode === "local" && !this.local) throw new AttestError("the re-derivable local headline model is not configured", 503);
    try {
      return analysePosition(r.fen, r.history, r.side);
    } catch (e) {
      if (e instanceof PositionError) throw new AttestError(e.message);
      throw e;
    }
  }

  private decisionKey(pos: Position, mode: "cloud" | "local"): string {
    return sha256Hex(`${mode}|${pos.positionHash}|${pos.historyHash}`);
  }

  /** The model's single answer for this position (decided once, in the log). Nothing is cached for an outage. */
  private decide(pos: Position, mode: "cloud" | "local"): Promise<Decided> {
    const key = this.decisionKey(pos, mode);
    const hit = this.log.get(key);
    if (hit) return Promise.resolve({ move: hit.move, modelId: hit.modelId, illegal: hit.illegal, record: hit });
    const flying = this.inflight.get(key);
    if (flying) return flying;
    const p = (async (): Promise<Decided> => {
      let illegal = 0;
      let move = ATTEST_DECLINE;
      let modelId = "none";
      if (mode === "local") {
        let got: string | null;
        try {
          got = await this.local!.move(pos);
        } catch (e) {
          throw new AttestError(`the local headline model is unavailable (${e instanceof Error ? e.message : "error"})`, 503);
        }
        modelId = this.local!.modelId;
        if (got) move = got;
        else illegal = 1; // deterministic: the pinned model gives no legal move here, so a verifier re-derives the same decline
      } else {
        let decided = false;
        for (let attempt = 0; attempt < MAX_ATTEMPTS && !decided; attempt++) {
          const res = await this.runJob(
            { gameId: HEADLINE_GAME_ID, fen: pos.fen, side: pos.side, legalMoves: pos.legal, history: pos.history },
            `attest-${key.slice(0, 16)}-${attempt + 1}`,
          );
          const out = res.output as { move?: unknown } | null;
          if (res.status === "ok" && out && typeof out.move === "string" && pos.legal.includes(out.move)) {
            move = out.move;
            modelId = this.modelIdOf(res.model);
            decided = true;
          } else if (res.status !== "ok" && res.attempts.length > 0 && res.attempts.every((a) => a.outcome === "invalid_output")) {
            // every model that answered gave an illegal move under the gateway's own check: that counts, and may end in a decline
            illegal += 1;
          } else {
            // A timeout, a cap, a refusal, an outage, no provider: NOT a decision. Sign nothing and cache nothing; the runner voids the window.
            throw new AttestError("the model could not answer (timeout, cap or outage): nothing is signed", 503);
          }
        }
        if (!decided) modelId = "none";
      }
      const record = this.log.append({ key, move, modelId, illegal: Math.min(illegal, 999), mode });
      return { move, modelId, illegal: record.illegal, record };
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private proof(d: Decided): AttestProof {
    return { record: { seq: d.record.seq, prev: d.record.prev, h: d.record.h }, head: this.log.head };
  }

  async attest(r: AttestRequest): Promise<Attestation & { proof: AttestProof }> {
    const pos = this.validate(r);
    const d = await this.decide(pos, r.mode ?? "cloud");
    const mode = r.mode ?? "cloud";
    const log = { seq: d.record.seq, prev: d.record.prev, h: d.record.h };
    const body = { windowId: r.windowId, ply: r.ply, positionHash: pos.positionHash, historyHash: pos.historyHash, mode, log, illegal: d.illegal, modelId: d.modelId, move: d.move };
    const msg = encodeAttest({
      configRoot: Buffer.from(r.configRoot, "hex"), windowId: r.windowId, ply: r.ply, positionHash: Buffer.from(pos.positionHash, "hex"), historyHash: Buffer.from(pos.historyHash, "hex"),
      mode, log: { seq: log.seq, prev: Buffer.from(log.prev, "hex"), h: Buffer.from(log.h, "hex") }, illegal: d.illegal, modelId: d.modelId, move: d.move,
    });
    return { ...body, sig: edSign(null, msg, this.key).toString("hex"), proof: this.proof(d) };
  }

  /**
   * The move for an UNSIGNED headline call (POST /v1/run headline_chess, the Play-mode path): the same single decision, so a caller can
   * never preview the model for free and then choose whether to commit it. An undecided infrastructure failure throws AttestError(503).
   */
  async play(input: { fen: string; history?: string[] }): Promise<{ move: string; modelId: string }> {
    const pos = analysePosition(input.fen, input.history);
    const d = await this.decide(pos, "cloud");
    return { move: d.move, modelId: d.modelId };
  }

  /** The head of the decision log, reported by GET /v1/fingerprint. */
  get head(): Head {
    return this.log.head;
  }
}
