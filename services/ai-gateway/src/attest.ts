import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { dirname } from "node:path";
import { sha256Hex } from "./canonical.js";
import { acquireLease, type Lease } from "./lease.js";
import type { RunResult } from "./types.js";

/**
 * P4-01: gateway-attested single-shot headline-chess moves.
 *
 * The house runner asks this gateway for the model's move at a position; the gateway answers with the move and an Ed25519 signature over
 * (configRoot, windowId, ply, position hash, illegal attempts, model id, move). The attestation key's public half is pinned in the house
 * config root, so verify() can check every LLM move of a window without trusting the operator. The model's answer for a (position, ply) is
 * decided ONCE and cached on disk: asking again returns the same move (re-signed for the asking window), so the operator cannot re-roll a move
 * it dislikes. When the model gives no legal move the gateway attests a DECLINE (move "none"), which means "play the engine fallback".
 *
 * The signed layout is identical to packages/house-sim/src/attest.ts (encodeAttest); a shared test vector pins both.
 */
export const TAG_ATTEST = "ONAIR/HOUSE/ATTEST/v1";
export const ATTEST_DECLINE = "none";
const MAX_ATTEMPTS = 3;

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

export function encodeAttest(m: { configRoot: Buffer; windowId: number; ply: number; positionHash: Buffer; illegal: number; modelId: string; move: string }): Buffer {
  return Buffer.concat([Buffer.from(TAG_ATTEST, "ascii"), m.configRoot, u64(m.windowId), u64(m.ply), m.positionHash, u16(m.illegal), str16(m.modelId), str16(m.move)]);
}

export interface AttestRequest {
  configRoot: string;
  windowId: number;
  /** The sim tick at which the ply is played. */
  ply: number;
  gameId: string;
  fen: string;
  side: "white" | "black";
  legalMoves: string[];
  history: string[];
}

export interface Attestation {
  windowId: number;
  ply: number;
  positionHash: string;
  illegal: number;
  modelId: string;
  move: string;
  sig: string;
}

interface Decided {
  move: string;
  modelId: string;
  illegal: number;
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
  private decided = new Map<string, Decided>();
  private inflight = new Map<string, Promise<Decided>>();
  private lease: Lease | null = null;

  constructor(
    seed: Buffer,
    private readonly runJob: (input: Record<string, unknown>, requestId: string, deadlineMs?: number) => Promise<RunResult>,
    private readonly modelIdOf: (alias: string | null) => string,
    private readonly cachePath: string | null = null,
    leaseOpts?: Parameters<typeof acquireLease>[1],
  ) {
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
    this.publicKeyHex = Buffer.from(createPublicKey(this.key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
    if (cachePath) {
      this.lease = acquireLease(cachePath, leaseOpts);
      if (existsSync(cachePath)) {
        for (const line of readFileSync(cachePath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          try {
            const r = JSON.parse(line) as { key: string } & Decided;
            this.decided.set(r.key, { move: r.move, modelId: r.modelId, illegal: r.illegal });
          } catch {
            // a torn last line from a crash: that ply is simply asked again
          }
        }
      }
    }
  }

  release(): void {
    this.lease?.release();
  }

  private validate(r: AttestRequest): void {
    if (!/^[0-9a-f]{64}$/i.test(r.configRoot)) throw new AttestError("configRoot must be 32 bytes of hex");
    if (!Number.isSafeInteger(r.windowId) || r.windowId < 0) throw new AttestError("windowId must be a non-negative integer");
    if (!Number.isSafeInteger(r.ply) || r.ply < 0) throw new AttestError("ply must be a non-negative integer");
    if (typeof r.fen !== "string" || r.fen.length < 10 || r.fen.length > 100) throw new AttestError("fen is required");
    if (!Array.isArray(r.legalMoves) || r.legalMoves.length < 1 || r.legalMoves.length > 256 || r.legalMoves.some((m) => typeof m !== "string" || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(m))) throw new AttestError("legalMoves must be 1 to 256 UCI moves");
    if (r.side !== "white" && r.side !== "black") throw new AttestError("side must be white or black");
  }

  /** The model's single answer for this position and ply (decided once, cached). */
  private decide(r: AttestRequest, posHash: string, deadlineMs?: number): Promise<Decided> {
    const key = sha256Hex(`${posHash}|${r.ply}`);
    const hit = this.decided.get(key);
    if (hit) return Promise.resolve(hit);
    const flying = this.inflight.get(key);
    if (flying) return flying;
    const p = (async (): Promise<Decided> => {
      let illegal = 0;
      let move = ATTEST_DECLINE;
      let modelId = "none";
      const end = deadlineMs ? Date.now() + deadlineMs : Infinity;
      for (let attempt = 0; attempt < MAX_ATTEMPTS && Date.now() < end; attempt++) {
        const res = await this.runJob(
          { gameId: r.gameId || "house", fen: r.fen, side: r.side, legalMoves: r.legalMoves, history: (r.history ?? []).slice(-600) },
          `attest-${key.slice(0, 16)}-${attempt + 1}`,
          Number.isFinite(end) ? Math.max(1, end - Date.now()) : undefined,
        );
        const out = res.output as { move?: unknown } | null;
        if (res.status === "ok" && out && typeof out.move === "string" && r.legalMoves.includes(out.move)) {
          move = out.move;
          modelId = this.modelIdOf(res.model);
          break;
        }
        // The gateway's own schema check turns an illegal model move into an invalid_output attempt.
        if (res.attempts.some((a) => a.outcome === "invalid_output")) {
          illegal += 1;
          continue;
        }
        break; // a timeout, cap or outage: no point asking again, the ply is declined
      }
      const d: Decided = { move, modelId, illegal: Math.min(illegal, 999) };
      this.decided.set(key, d);
      if (this.cachePath) {
        mkdirSync(dirname(this.cachePath), { recursive: true });
        appendFileSync(this.cachePath, JSON.stringify({ key, ...d }) + "\n");
      }
      return d;
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  async attest(r: AttestRequest, deadlineMs?: number): Promise<Attestation> {
    this.validate(r);
    const positionHash = sha256Hex(r.fen);
    const d = await this.decide(r, positionHash, deadlineMs);
    const body = { windowId: r.windowId, ply: r.ply, positionHash, illegal: d.illegal, modelId: d.modelId, move: d.move };
    const msg = encodeAttest({ configRoot: Buffer.from(r.configRoot, "hex"), windowId: r.windowId, ply: r.ply, positionHash: Buffer.from(positionHash, "hex"), illegal: d.illegal, modelId: d.modelId, move: d.move });
    return { ...body, sig: edSign(null, msg, this.key).toString("hex") };
  }
}
