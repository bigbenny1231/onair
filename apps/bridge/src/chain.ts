/**
 * Chain check for calls the relay sends (OFF-PROOF-BRIDGE-2). The Bridge signs a settle for whatever call it is
 * given, so before it accepts a relay call it reads the Call account (subject = the Call PDA) over RPC
 * and compares lock time, watch window, stream mode and the stream creator's feed key with what the relay said.
 * Used only when an RPC URL is configured; tests pass a fake CallChain.
 */
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { CallSpec } from "./calls.ts";
import { canonicalQuestionText } from "./questions.ts";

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
  /** Call.question_hash, hex: sha256 of the question text (the SDK's actions.proof.questionHash, the house runner's open_call) */
  questionHash: string;
}

export interface CallChain {
  /** The on-chain call at `subject`, or null when no such Call account exists. */
  readCall(subject: string): Promise<ChainCall | null>;
  /** ProofConfig.cluster_tag (32 bytes): every settle message ends with it (P1-14). Absent on a fake chain: the zero tag. */
  clusterTag?(): Promise<Uint8Array>;
}

/** How far the relay's window may differ from the chain's, ms. The chain's own window is what gets judged; this only catches a relay that disagrees. */
export const WINDOW_TOLERANCE_MS = 1_000;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** The canonical question text of a relay call: a pure function of its template and params (never the relay's own text). */
export function canonicalQuestion(spec: Pick<CallSpec, "template" | "params">): string | null {
  return canonicalQuestionText(spec.template, spec.params);
}

export type ChainVerdict = { error: string } | { call: ChainCall; question: string };

/**
 * Reads the Call and checks it against the relay's call. Gives the error, or the chain's call and the canonical question
 * (the Bridge then judges the CHAIN's watch window, never the relay's, and the question it signs is the one the creator
 * posted: sha256(question) must equal Call.question_hash).
 */
export async function verifyAgainstChain(spec: CallSpec, chain: CallChain, feedKey: string, nowMs: number, tolMs = WINDOW_TOLERANCE_MS): Promise<ChainVerdict> {
  let c: ChainCall | null;
  try {
    c = await chain.readCall(spec.subject);
  } catch (e) {
    return { error: `could not read the call from chain: ${(e as Error).message}` };
  }
  if (!c) return { error: "no such call on chain" };
  if (c.isHouse) return { error: "house streams are judged by the house, not a Bridge" };
  if (c.outcome !== 0) return { error: "call already settled on chain" };
  if (c.feedKey !== feedKey) return { error: "the stream's creator does not use this Bridge's feed key" };
  if (c.mode !== spec.mode) return { error: `mode differs from chain (${c.mode})` };
  const question = canonicalQuestion(spec);
  if (question === null) return { error: "unknown template or params outside the template's allowed values" };
  if (hex(sha256(new TextEncoder().encode(question))) !== c.questionHash.toLowerCase()) return { error: "the relay's template and params are not the question this call was opened with" };
  if (Math.abs(c.watchStartsAt * 1000 - spec.watchAt) > tolMs) return { error: "watch start differs from chain" };
  if (Math.abs(c.watchEndsAt * 1000 - spec.watchEndsAt) > tolMs) return { error: "watch end differs from chain" };
  if (c.lockAt > c.watchStartsAt) return { error: "chain lock time is after the watch start" };
  if (c.watchEndsAt * 1000 + tolMs < nowMs) return { error: "chain watch window already ended" };
  return { call: c, question };
}

/** Gives an error string, or null when the chain agrees with the relay's call. */
export async function checkAgainstChain(spec: CallSpec, chain: CallChain, feedKey: string, nowMs: number, tolMs = WINDOW_TOLERANCE_MS): Promise<string | null> {
  const v = await verifyAgainstChain(spec, chain, feedKey, nowMs, tolMs);
  return "error" in v ? v.error : null;
}

const sha8 = (name: string) => sha256(new TextEncoder().encode(`account:${name}`)).subarray(0, 8);
const CALL_DISC = sha8("Call");
const STREAM_DISC = sha8("Stream");
const CREATOR_DISC = sha8("Creator");
const sameBytes = (d: Uint8Array, disc: Uint8Array) => disc.every((b, i) => d[i] === b);

/** Program ids the reader checks account owners against (defaults: the repo's ids; override with ONAIR_PROGRAM_IDS). */
export interface ChainProgramIds { calls: string; core: string; proof: string }
export const DEFAULT_CHAIN_PROGRAMS: ChainProgramIds = { calls: "F8AUp67e8rzSjYr2zfTxzMJaxLQkwHjTvgYiuhceePRo", core: "2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo", proof: "EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ" };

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
    async clusterTag() {
      // ProofConfig = [disc 8][admin][verdict_key][pts_mint][dispute_unit 16] ... [ai_fast_max_pot 16][cluster_tag 32]: the tag ends the account (P1-14)
      const cfg = await account(proofConfigAddress(ids.proof), ids.proof, PROOF_CONFIG_DISC, PROOF_CONFIG_TAG_OFFSET + 32, "ProofConfig");
      if (!cfg) throw new Error("the proof config does not exist on chain");
      return cfg.slice(PROOF_CONFIG_TAG_OFFSET, PROOF_CONFIG_TAG_OFFSET + 32);
    },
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
        questionHash: hex(c.subarray(48, 80)), lockAt: Number(cv.getBigInt64(89, true)), watchStartsAt: Number(cv.getBigInt64(97, true)), watchEndsAt: Number(cv.getBigInt64(105, true)), outcome: c[242]!,
      };
    },
  };
}

/** Byte offset of ProofConfig.cluster_tag (generated proofConfig.ts layout: 8 + 3*32 + 16 + 8 + 2 + 8*2 + 2 + 8 + 3 + 8 + 8 + 8 + 8 + 16). */
export const PROOF_CONFIG_TAG_OFFSET = 207;
/** sha256("account:ProofConfig")[..8]. */
const PROOF_CONFIG_DISC = sha256(new TextEncoder().encode("account:ProofConfig")).slice(0, 8);

/** The proof config PDA: findProgramAddress(["proof_config"], proof program), over plain ed25519 off-curve checks. */
export function proofConfigAddress(proofProgram: string): string {
  const seed = new TextEncoder().encode("proof_config");
  const pid = base58.decode(proofProgram);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(new Uint8Array([...seed, bump, ...pid, ...new TextEncoder().encode("ProgramDerivedAddress")]));
    try { ed25519.Point.fromBytes(h); } catch { return base58.encode(h); }
  }
  throw new Error("no program address");
}
