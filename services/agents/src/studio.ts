import { createPublicKey, verify } from "node:crypto";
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

export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  constructor(private readonly windowS = 300) {}
  /** False when this signature was already used inside the window. */
  use(sig: string, nowS: number): boolean {
    for (const [k, t] of this.seen) if (t < nowS - 2 * this.windowS) this.seen.delete(k);
    if (this.seen.has(sig)) return false;
    this.seen.set(sig, nowS);
    return true;
  }
}

export function verifyStudioRequest<P>(body: unknown, action: string, nowS: number, guard: ReplayGuard, windowS = 300): StudioRequest<P> {
  const b = body as { message?: unknown; signature?: unknown } | null;
  if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new EventError("message and signature are required");
  if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new EventError("signature must be 64 bytes of hex");
  let m: { domain?: unknown; action?: unknown; authority?: unknown; ts?: unknown; payload?: unknown };
  try { m = JSON.parse(b.message); } catch { throw new EventError("message is not JSON"); }
  if (m.domain !== STUDIO_DOMAIN) throw new EventError("wrong domain");
  if (m.action !== action) throw new EventError(`message is for ${String(m.action)}, not ${action}`);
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

/** CORS for the Studio page: an allow-list from AGENTS_STUDIO_ORIGINS, or any origin when it is "*". */
export function corsHeaders(origin: string | undefined, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.length) return {};
  if (!allowed.includes("*") && !allowed.includes(origin)) return {};
  return { "access-control-allow-origin": allowed.includes("*") ? "*" : origin, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}
