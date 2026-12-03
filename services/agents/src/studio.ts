import { createHash, createPublicKey, verify } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import bs58 from "bs58";
import { EventError } from "./runner.js";

/**
 * Wallet-signed Studio requests (same scheme as the proof worker's /studio routes).
 *
 * The Studio page asks the creator's wallet to sign the UTF-8 bytes of a JSON message
 *   { "domain": "onair-studio-v1", "action": "...", "authority": "<base58 wallet>", "ts": <unix s>, "payload": {...} }
 * and sends { message, signature } with the signature as 128 hex characters. The server checks the
 * Ed25519 signature over the exact message bytes, the action, a five-minute clock window and that the
 * signature was not used before. The authority is the only identity: no account, no token.
 */
export const STUDIO_DOMAIN = "onair-studio-v1";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export interface StudioRequest<P> {
  authority: string;
  payload: P;
  ts: number;
}

/**
 * Signatures already used. Kept in memory and, with `file`, in an append-only file (`<128 hex> <unix s>` per line, fsynced
 * before the request is accepted) so a restart does not reopen the replay window. A torn last line is cut off on load;
 * expired entries are dropped on load and whenever the file has grown past twice the live entries (atomic rewrite).
 */
const COMPACT_MIN = 2000;
export class ReplayGuard {
  /** Insertion order is time order (entries arrive with a rising clock), so pruning only walks the expired front. */
  private readonly seen = new Map<string, number>();
  private lines = 0;
  private dirty = false;
  constructor(
    private readonly windowS = 300,
    /** Hard bound on memory. Evicted entries are older than any signature that still passes the clock window, unless flooded. */
    private readonly maxEntries = 100_000,
    private readonly file?: string,
  ) {
    if (file && existsSync(file)) {
      const cut = Math.floor(Date.now() / 1000) - 2 * windowS;
      const buf = readFileSync(file);
      const text = buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      if (lastNl + 1 < text.length) truncateSync(file, Buffer.byteLength(text.slice(0, lastNl + 1)));
      for (const line of text.slice(0, lastNl + 1).split("\n")) {
        const m = /^([0-9a-f]{128}) (\d{1,12})$/.exec(line);
        if (m && Number(m[2]) >= cut) this.seen.set(m[1]!, Number(m[2]));
      }
      this.rewrite();
    } else if (file) mkdirSync(dirname(file), { recursive: true });
  }
  private rewrite(): void {
    const file = this.file!;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, [...this.seen].map(([k, t]) => `${k} ${t}\n`).join(""), { mode: 0o600 });
    const fd = openSync(tmp, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    this.lines = this.seen.size;
  }
  /** False when this signature was already used inside the window. A failed append throws (the request is refused). */
  use(sig: string, nowS: number): boolean {
    for (const [k, t] of this.seen) {
      if (t >= nowS - 2 * this.windowS) break;
      this.seen.delete(k);
    }
    if (this.seen.has(sig)) return false;
    if (this.file) {
      if (this.dirty) {
        const buf = readFileSync(this.file);
        if (buf.length && buf[buf.length - 1] !== 0x0a) truncateSync(this.file, buf.lastIndexOf(0x0a) + 1);
        this.dirty = false;
      }
      const fd = openSync(this.file, "a", 0o600);
      try {
        this.dirty = true;
        writeSync(fd, `${sig} ${nowS}\n`);
        fsyncSync(fd);
        this.dirty = false;
      } finally {
        closeSync(fd);
      }
      this.lines += 1;
    }
    this.seen.set(sig, nowS);
    while (this.seen.size > this.maxEntries) this.seen.delete(this.seen.keys().next().value as string);
    if (this.file && this.lines > Math.max(COMPACT_MIN, 2 * this.seen.size)) this.rewrite();
    return true;
  }
  get size() {
    return this.seen.size;
  }
}

/** Token bucket per key with a bounded key table. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly burst: number,
    /** Seconds to earn one token back. */
    private readonly refillS: number,
    private readonly maxKeys = 50_000,
  ) {}
  /** Seconds to wait when the key is out of tokens, or 0 when the call is allowed (and counted). */
  take(key: string, nowMs: number): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.prune(nowMs);
      b = { tokens: this.burst, at: nowMs };
    } else {
      b.tokens = Math.min(this.burst, b.tokens + (nowMs - b.at) / (this.refillS * 1000));
      b.at = nowMs;
    }
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) * this.refillS);
  }
  private prune(nowMs: number) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (nowMs - b.at) / (this.refillS * 1000) >= this.burst) this.buckets.delete(k);
    }
    // Still full of active keys: drop the least recently used.
    while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
  }
}

/** Counts per UTC day per key (attestations per creator per day). */
export class DailyCap {
  private day = "";
  private readonly counts = new Map<string, number>();
  constructor(private readonly limit: number) {}
  /** False when the key has used its allowance for today. */
  take(key: string, nowMs: number): boolean {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.counts.clear();
    }
    const n = this.counts.get(key) ?? 0;
    if (n >= this.limit) return false;
    this.counts.set(key, n + 1);
    return true;
  }
  private readonly refunds = new Map<string, number>();
  private refundDay = "";
  /**
   * Gives one take back (a screening that came back held did no verdict). At most `maxRefunds` (default 3) per key per UTC day, so a wallet cannot
   * loop free screenings; after that a held result counts normally. Returns whether it was refunded.
   */
  refund(key: string, nowMs: number, maxRefunds = 3): boolean {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== this.day) return false;
    if (day !== this.refundDay) { this.refundDay = day; this.refunds.clear(); }
    const r = this.refunds.get(key) ?? 0;
    const n = this.counts.get(key) ?? 0;
    if (r >= maxRefunds || n <= 0) return false;
    this.refunds.set(key, r + 1);
    this.counts.set(key, n - 1);
    return true;
  }
}

export function verifyStudioRequest<P>(body: unknown, action: string, nowS: number, guard: ReplayGuard, windowS = 300, audience?: string): StudioRequest<P> {
  const b = body as { message?: unknown; signature?: unknown } | null;
  if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new EventError("message and signature are required");
  if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new EventError("signature must be 64 bytes of hex");
  let m: { domain?: unknown; action?: unknown; aud?: unknown; authority?: unknown; ts?: unknown; payload?: unknown };
  try { m = JSON.parse(b.message); } catch { throw new EventError("message is not JSON"); }
  if (m.domain !== STUDIO_DOMAIN) throw new EventError("wrong domain");
  if (m.action !== action) throw new EventError(`message is for ${String(m.action)}, not ${action}`);
  // With an audience configured (AGENTS_STUDIO_AUDIENCE) a request signed for another deployment is refused.
  if (audience !== undefined && m.aud !== audience) throw new EventError("message is for another service (aud)");
  if (typeof m.authority !== "string") throw new EventError("authority is required");
  if (typeof m.ts !== "number" || Math.abs(nowS - m.ts) > windowS) throw new EventError("message is too old or from the future");
  let pub: Uint8Array;
  try { pub = bs58.decode(m.authority); } catch { throw new EventError("authority is not base58"); }
  if (pub.length !== 32) throw new EventError("authority is not a public key");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub)]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(b.message, "utf8"), key, Buffer.from(b.signature, "hex"))) throw new EventError("bad signature");
  if (!guard.use(b.signature.toLowerCase(), nowS)) throw new EventError("signature already used");
  return { authority: m.authority, payload: (m.payload ?? {}) as P, ts: m.ts };
}

/** What onair_core says about a creator wallet; used to fill a Studio coin submission. */
export interface CreatorFacts {
  bonded: boolean;
  excluded: boolean;
}
export type CreatorFactsReader = (authority: string) => Promise<CreatorFacts>;

/** What the chain says about a mint a creator wants screened (read from onair_coins and the token program). */
export interface MintStatus {
  /** A token mint account already exists at this address (a launched or foreign token): it can never be a fresh register_coin mint. */
  exists: boolean;
  /** The creator of the registered Coin for this mint, when the coin is registered. */
  coinCreator: string | null;
  /** The current Screening attestation for the mint, when there is one. */
  screening: { creator: string; expiresAtS: number; used: boolean } | null;
}
export type MintStatusReader = (mint: string) => Promise<MintStatus>;

/** CORS for the Studio page: an allow-list from AGENTS_STUDIO_ORIGINS, or any origin when it is "*". */
export function corsHeaders(origin: string | undefined, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.length) return {};
  if (!allowed.includes("*") && !allowed.includes(origin)) return {};
  return { "access-control-allow-origin": allowed.includes("*") ? "*" : origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}

/**
 * R2 (RT-D-15): the audience a Studio request must be signed for. With AGENTS_CHAIN=solana it is required: without it a signed
 * message captured for another deployment is accepted here, so the service refuses to start. Logging mode (dry runs) only warns.
 */
export function resolveStudioAudience(env: Record<string, string | undefined>, chainMode: string): { audience?: string; error?: string; warn?: string } {
  const audience = env.AGENTS_STUDIO_AUDIENCE?.trim() || undefined;
  if (audience) return { audience };
  if (chainMode === "solana") return { error: "AGENTS_CHAIN=solana needs AGENTS_STUDIO_AUDIENCE (this service's public URL, e.g. https://<domain>/studio; the web build signs the same value as VITE_AGENTS_STUDIO_AUDIENCE)" };
  return { warn: "AGENTS_STUDIO_AUDIENCE is not set: a signed Studio message is accepted whatever audience it names (set it to this service's public URL)" };
}

/**
 * RT-C-4 residual (P6-14): the screening attestation is keyed by the mint address, so whoever submits a mint first could claim an
 * address they do not hold the key of. The Studio's second proof: the fresh mint keypair (which the web launch flow holds, it signs
 * register_coin) signs the same exact request message with its own key (`mintSignature`, 128 hex). Throws unless it verifies for `mint`.
 */
export function verifyMintPossession(message: string, mintSignature: unknown, mint: string): void {
  if (typeof mintSignature !== "string" || !/^[0-9a-f]{128}$/i.test(mintSignature)) throw new EventError("mintSignature is required: the mint key signs the request too");
  let pub: Uint8Array;
  try { pub = bs58.decode(mint); } catch { throw new EventError("mint must be a base58 public key"); }
  if (pub.length !== 32) throw new EventError("mint must be a base58 public key");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub)]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(message, "utf8"), key, Buffer.from(mintSignature, "hex"))) throw new EventError("the mint key did not sign this request");
}

/**
 * A small content-addressed text store for what the chain keeps only as a hash: a challenge's title (CreatorFund.title_hash) and a holder
 * vote's question (Vote.question_hash). `put` accepts a text only under its own sha256, so it is the same whoever publishes it and
 * nobody can put words in another's mouth; the file is append-only JSON lines, bounded in count and size.
 */
export class TextStore {
  private readonly m = new Map<string, string>();
  constructor(private readonly o: { file?: string; max?: number } = {}) {
    if (o.file && existsSync(o.file)) {
      for (const line of readFileSync(o.file, "utf8").split("\n")) {
        if (!line) continue;
        try { const r = JSON.parse(line) as { h?: string; t?: string }; if (typeof r.h === "string" && typeof r.t === "string" && sha256Hex(r.t) === r.h) this.m.set(r.h, r.t); } catch { /* torn line */ }
      }
    } else if (o.file) mkdirSync(dirname(o.file), { recursive: true });
  }
  get(hash: string): string | undefined { return this.m.get(hash); }
  /** Stores a text under sha256(text); false when the store is full. */
  put(text: string): { hash: string; stored: boolean } {
    const hash = sha256Hex(text);
    if (this.m.has(hash)) return { hash, stored: true };
    if (this.m.size >= (this.o.max ?? 50_000)) return { hash, stored: false };
    this.m.set(hash, text);
    if (this.o.file) { try { appendFileSync(this.o.file, JSON.stringify({ h: hash, t: text }) + "\n", { mode: 0o600 }); } catch { /* memory still serves it */ } }
    return { hash, stored: true };
  }
  get size() { return this.m.size; }
}
export const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
