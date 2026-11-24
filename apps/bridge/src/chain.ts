/**
 * Chain check for calls the relay sends (OFF-PROOF-BRIDGE-2). The Bridge signs a settle for whatever call it is
 * given, so before it accepts a relay call it reads the Call account (subject = the Call PDA) over RPC
 * and compares lock time, watch window, stream mode and the stream creator's feed key with what the relay said.
 * Used only when an RPC URL is configured; tests pass a fake CallChain.
 */
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import type { CallSpec } from "./calls.ts";

export interface ChainCall {
  stream: string;
  mode: number;
  isHouse: boolean;
  /** feed key of the stream creator's onair_core Creator account (base58) */
  feedKey: string;
  /** unix seconds, as on chain */
  lockAt: number;
  watchStartsAt: number;
  watchEndsAt: number;
  /** onair_proof outcome: 0 = not yet settled */
  outcome: number;
}

export interface CallChain {
  /** The on-chain call at `subject`, or null when no such Call account exists. */
  readCall(subject: string): Promise<ChainCall | null>;
}

/** How far the relay's window may differ from the chain's, ms. */
export const WINDOW_TOLERANCE_MS = 5_000;

/** Gives an error string, or null when the chain agrees with the relay's call. */
export async function checkAgainstChain(spec: CallSpec, chain: CallChain, feedKey: string, nowMs: number, tolMs = WINDOW_TOLERANCE_MS): Promise<string | null> {
  let c: ChainCall | null;
  try {
    c = await chain.readCall(spec.subject);
  } catch (e) {
    return `could not read the call from chain: ${(e as Error).message}`;
  }
  if (!c) return "no such call on chain";
  if (c.isHouse) return "house streams are judged by the house, not a Bridge";
  if (c.outcome !== 0) return "call already settled on chain";
  if (c.feedKey !== feedKey) return "the stream's creator does not use this Bridge's feed key";
  if (c.mode !== spec.mode) return `mode differs from chain (${c.mode})`;
  if (Math.abs(c.watchStartsAt * 1000 - spec.watchAt) > tolMs) return "watch start differs from chain";
  if (Math.abs(c.watchEndsAt * 1000 - spec.watchEndsAt) > tolMs) return "watch end differs from chain";
  if (c.lockAt > c.watchStartsAt) return "chain lock time is after the watch start";
  if (c.watchEndsAt * 1000 + tolMs < nowMs) return "chain watch window already ended";
  return null;
}

const sha8 = (name: string) => sha256(new TextEncoder().encode(`account:${name}`)).subarray(0, 8);
const CALL_DISC = sha8("Call");
const STREAM_DISC = sha8("Stream");
const CREATOR_DISC = sha8("Creator");
const sameBytes = (d: Uint8Array, disc: Uint8Array) => disc.every((b, i) => d[i] === b);

/** Program ids the reader checks account owners against (defaults: the repo's ids; override with ONAIR_PROGRAM_IDS). */
export interface ChainProgramIds { calls: string; core: string }
export const DEFAULT_CHAIN_PROGRAMS: ChainProgramIds = { calls: "F8AUp67e8rzSjYr2zfTxzMJaxLQkwHjTvgYiuhceePRo", core: "2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo" };

/**
 * CallChain over plain JSON-RPC (no SDK import: the SDK is TypeScript source with bundler-style imports that plain Node
 * cannot load). Reads the Call, its Stream and the stream creator's Creator account, checks each one's owner program and
 * Anchor discriminator, and decodes the fields it needs at the offsets of the generated account layouts
 * (packages/onair-sdk/src/generated/calls/accounts call.ts / stream.ts, core creator.ts; the same offsets the proof worker
 * uses). Fields appended to those accounts by later program versions do not move them.
 */
export function sdkCallChain(rpcUrl: string, programs: Partial<ChainProgramIds> = {}, fetchImpl: typeof fetch = fetch): CallChain {
  const ids = { ...DEFAULT_CHAIN_PROGRAMS, ...programs };
  let seq = 0;
  const account = async (addr: string, owner: string, disc: Uint8Array, minLen: number, what: string): Promise<Uint8Array | null> => {
    const res = await fetchImpl(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "getAccountInfo", params: [addr, { encoding: "base64", commitment: "confirmed" }] }),
    });
    if (!res.ok) throw new Error(`rpc ${res.status}`);
    const j = (await res.json()) as { error?: { message: string }; result?: { value: { owner: string; data: [string, string] } | null } };
    if (j.error) throw new Error(j.error.message);
    const v = j.result?.value;
    if (!v) return null;
    if (v.owner !== owner) throw new Error(`${what} ${addr} is owned by ${v.owner}, not ${owner}`);
    const d = new Uint8Array(Buffer.from(v.data[0], "base64"));
    if (d.length < minLen || !sameBytes(d, disc)) throw new Error(`${addr} is not a ${what}`);
    return d;
  };
  return {
    async readCall(subject) {
      const c = await account(subject, ids.calls, CALL_DISC, 243, "Call");
      if (!c) return null;
      const cv = new DataView(c.buffer, c.byteOffset, c.byteLength);
      const stream = base58.encode(c.subarray(8, 40));
      const s = await account(stream, ids.calls, STREAM_DISC, 114, "Stream");
      if (!s) return null;
      const creatorAddr = base58.encode(s.subarray(40, 72));
      const cr = await account(creatorAddr, ids.core, CREATOR_DISC, 72, "Creator");
      if (!cr) return null;
      return {
        stream, mode: s[112]!, isHouse: s[113] === 1, feedKey: base58.encode(cr.subarray(40, 72)),
        lockAt: Number(cv.getBigInt64(89, true)), watchStartsAt: Number(cv.getBigInt64(97, true)), watchEndsAt: Number(cv.getBigInt64(105, true)), outcome: c[242]!,
      };
    },
  };
}
