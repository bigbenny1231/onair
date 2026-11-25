/**
 * P4-01: gateway-attested single-shot moves for LLM headline games.
 *
 * The operator's AI gateway signs each model move over (configRoot, windowId, ply, position hash, illegal attempts, model id, move) with an
 * attestation key whose public half is pinned in the house config root (part `gateway.attest.key`). The gateway signs each (position, ply)
 * ONCE (it caches its answer), so the operator cannot re-roll a move it dislikes. `ply` is the sim tick at which the ply is played.
 * A gateway that could not get a legal move from its model signs a DECLINE (move "none"): the move is then the deterministic engine
 * fallback, which verify() recomputes. verify() checks the attestation signatures and replays the rest.
 *
 * ZR5 (M2): the signature also covers the gateway's decision-log record (seq, prev, h), the sha256 of the game so far (historyHash) and the
 * decision mode. The gateway decides once per key = sha256(mode | positionHash | historyHash), so verify() recomputes the key from the REPLAYED
 * game and the record hash from the attested fields, and requires it to equal the signed `h`: a transposed history (same FEN, another roll),
 * an edited record number or a record of another decision cannot be presented as this move's decision.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { ByteWriter, bytesToHex, hexToBytes, sha256, utf8ToBytes } from "./bytes.ts";
import type { MoveProvider } from "./chess/sim.ts";
import type { UciClient } from "./chess/uci.ts";
import { headlineModelId, type RederiveFn } from "./headline-model.ts";

export const TAG_ATTEST = "ONAIR/HOUSE/ATTEST/v2";
/** The attested "move" of a decline: the gateway had no legal model move; the move is the engine fallback below. */
export const ATTEST_DECLINE = "none";
/** Fixed-node search that stands in for an LLM move after a decline (committed as config part `chess.llm-fallback-nodes`). */
export const LLM_FALLBACK_NODES = 2000;
export const ATTEST_KEY_PART = "gateway.attest.key";
export const GATEWAY_FINGERPRINT_PART = "gateway.fingerprint";
export const FALLBACK_NODES_PART = "chess.llm-fallback-nodes";

export interface AttestMsg {
  configRoot: Uint8Array;
  windowId: number;
  ply: number;
  positionHash: Uint8Array;
  /** sha256 of the game so far, 32 bytes (see historyHashOf). */
  historyHash: Uint8Array;
  mode: AttestMode;
  log: { seq: number; prev: Uint8Array; h: Uint8Array };
  illegal: number;
  modelId: string;
  move: string;
}

export type AttestMode = "cloud" | "local";

export function encodeAttest(m: AttestMsg): Uint8Array {
  return new ByteWriter()
    .ascii(TAG_ATTEST).bytes(m.configRoot, 32).u64(m.windowId).u64(m.ply).bytes(m.positionHash, 32).bytes(m.historyHash, 32).u8(m.mode === "local" ? 1 : 0)
    .u64(m.log.seq).bytes(m.log.prev, 32).bytes(m.log.h, 32).u16(m.illegal).str16(m.modelId).str16(m.move).finish();
}

export interface SignedAttestation {
  windowId: number;
  /** The sim tick at which the ply is played. */
  ply: number;
  /** sha256(FEN) of the position the move is for, hex. */
  positionHash: string;
  /** sha256 of the game so far (the UCI moves joined by a space), hex: signed, recomputed by verify() from the replayed game. */
  historyHash: string;
  /** The decision mode: "local" = the re-derivable committed model, "cloud" otherwise. */
  mode: AttestMode;
  /** The gateway's decision-log record (seq, prev, h) that fixed this decision: signed. */
  log: { seq: number; prev: string; h: string };
  illegal: number;
  modelId: string;
  /** UCI move, or ATTEST_DECLINE. */
  move: string;
  /** Ed25519 over encodeAttest(), hex. */
  sig: string;
}

export const positionHashOf = (fen: string): Uint8Array => sha256(utf8ToBytes(fen));
/** sha256 of the game so far as the gateway computes it: the UCI moves joined by a single space (empty game: the empty string). */
export const historyHashOf = (moves: string[]): Uint8Array => sha256(utf8ToBytes(moves.join(" ")));
/** The gateway's decision key: sha256(`${mode}|${positionHash}|${historyHash}`) (hex inputs), hex. */
export const attestDecisionKey = (mode: AttestMode, positionHash: string, historyHash: string): string => bytesToHex(sha256(utf8ToBytes(`${mode}|${positionHash}|${historyHash}`)));
/** The gateway's decision-log record hash: sha256(`prev|seq|key|move|modelId|illegal|mode`), hex. */
export const attestRecordHash = (r: { prev: string; seq: number; key: string; move: string; modelId: string; illegal: number; mode: AttestMode }): string =>
  bytesToHex(sha256(utf8ToBytes(`${r.prev}|${r.seq}|${r.key}|${r.move}|${r.modelId}|${r.illegal}|${r.mode}`)));
const HEX64 = /^[0-9a-f]{64}$/i;

export function attestationMsg(configRoot: Uint8Array, a: Omit<SignedAttestation, "sig">): Uint8Array {
  return encodeAttest({
    configRoot, windowId: a.windowId, ply: a.ply, positionHash: hexToBytes(a.positionHash), historyHash: hexToBytes(a.historyHash), mode: a.mode,
    log: { seq: a.log.seq, prev: hexToBytes(a.log.prev), h: hexToBytes(a.log.h) }, illegal: a.illegal, modelId: a.modelId, move: a.move,
  });
}

export function verifyAttestationSig(keyHex: string, configRoot: Uint8Array, a: SignedAttestation): boolean {
  try {
    const key = hexToBytes(keyHex);
    const sig = hexToBytes(a.sig);
    if (key.length !== 32 || sig.length !== 64) return false;
    return ed25519.verify(sig, attestationMsg(configRoot, a), key);
  } catch {
    return false;
  }
}

/** The deterministic move that replaces a declined LLM move: the engine's best at fixed nodes, else the first legal move. */
export async function engineFallbackMove(engine: UciClient, moves: string[], legal: string[], nodes = LLM_FALLBACK_NODES): Promise<string> {
  const res = await engine.search({ moves, nodes, multipv: 1 });
  return res.best && legal.includes(res.best) ? res.best : legal[0]!;
}

/** Why a signature by the committed key is not, on its own, an independent check (shown in docs and results). */
export type AttestCheck = "rederived" | "expected-key" | null;

/** A pinned attestation key from the committed config parts, or null (no gateway attestation: LLM moves are operator-trusted). */
export function attestKeyFromParts(parts: { key: string; value: string }[]): string | null {
  const p = parts.find((x) => x.key === ATTEST_KEY_PART);
  return p && /^[0-9a-f]{64}$/i.test(p.value) ? p.value.toLowerCase() : null;
}

export function fallbackNodesFromParts(parts: { key: string; value: string }[]): number {
  const p = parts.find((x) => x.key === FALLBACK_NODES_PART);
  const n = p ? Number(p.value) : LLM_FALLBACK_NODES;
  return Number.isSafeInteger(n) && n > 0 && n <= 1_000_000 ? n : LLM_FALLBACK_NODES;
}

/** Index attestations by ply; a second attestation for one ply is an error (the operator got two rolls). */
export function indexAttestations(list: SignedAttestation[]): Map<number, SignedAttestation> {
  const m = new Map<number, SignedAttestation>();
  for (const a of list) {
    if (m.has(a.ply)) throw new Error(`a second attestation for ply ${a.ply}`);
    m.set(a.ply, a);
  }
  return m;
}

/**
 * Replay-side move source: the move of an input player is the attested one (or the engine fallback of a decline). `inputs` and
 * `startTick` additionally tie the recorded signed input to it for in-window plies.
 */
export function attestedMoveProvider(p: {
  attestations: Map<number, SignedAttestation>;
  key: string;
  configRoot: Uint8Array;
  windowId: number;
  engine: UciClient;
  fallbackNodes: number;
  inputs?: { offset: number; actor: number; payload: string }[];
  startTick?: number;
  /** Plies consumed, so the caller can reject attestations that matched no ply. */
  used?: Set<number>;
  /** The model ids the committed config accepts (part `gateway.headline.model-ids`); null = not committed. */
  allowedModelIds?: string[] | null;
  /**
   * Independent re-derivation (P4-01): the committed local model, asked by the verifier, must give the attested move. Plies that were
   * re-derived are added to `rederived`.
   */
  rederive?: { fn: RederiveFn; model: string; manifest: string; done: Set<number> };
}): MoveProvider {
  return async (color, sim) => {
    const ply = sim.state.tick;
    const a = p.attestations.get(ply);
    if (!a) throw new Error(`no gateway attestation for the ply at tick ${ply}`);
    if (!verifyAttestationSig(p.key, p.configRoot, a)) throw new Error(`attestation for tick ${ply} is not signed by the pinned gateway key`);
    if (a.windowId !== p.windowId) throw new Error(`attestation for tick ${ply} is for window ${a.windowId}, not ${p.windowId}`);
    if (a.positionHash.toLowerCase() !== bytesToHex(positionHashOf(sim.fen()))) throw new Error(`attestation for tick ${ply} is for another position`);
    // ZR5 (M2): the signed game-so-far hash is the REPLAYED game's, and the signed log record is the gateway's record of exactly this decision
    // (key = sha256(mode|position|history)): a transposed history, another mode or an edited record number fails here.
    if (!HEX64.test(a.historyHash ?? "") || a.historyHash.toLowerCase() !== bytesToHex(historyHashOf(sim.state.moves))) throw new Error(`attestation for tick ${ply} is for another game history (a transposition is a different roll)`);
    const wantMode: AttestMode = p.rederive ? "local" : "cloud";
    if (a.mode !== wantMode) throw new Error(`attestation for tick ${ply} is a ${a.mode} decision, the committed config expects ${wantMode}`);
    if (!a.log || !Number.isSafeInteger(a.log.seq) || a.log.seq < 1 || !HEX64.test(a.log.h) || !HEX64.test(a.log.prev)) throw new Error(`attestation for tick ${ply} carries no well-formed decision-log record`);
    const key = attestDecisionKey(a.mode, a.positionHash.toLowerCase(), a.historyHash.toLowerCase());
    if (attestRecordHash({ prev: a.log.prev.toLowerCase(), seq: a.log.seq, key, move: a.move, modelId: a.modelId, illegal: a.illegal, mode: a.mode }) !== a.log.h.toLowerCase()) throw new Error(`the decision-log record of tick ${ply} is not the record of this decision (hash mismatch)`);
    if (!a.modelId) throw new Error(`attestation for tick ${ply} names no model`);
    if (a.modelId === "none" && a.move !== ATTEST_DECLINE) throw new Error(`attestation for tick ${ply} names no model for a move`);
    if (p.allowedModelIds && !p.allowedModelIds.includes(a.modelId)) throw new Error(`attestation for tick ${ply} names model ${a.modelId}, which the committed config does not list`);
    const legal = sim.legalMoves();
    let uci: string;
    if (a.move === ATTEST_DECLINE) uci = await engineFallbackMove(p.engine, sim.state.moves, legal, p.fallbackNodes);
    else {
      if (!legal.includes(a.move)) throw new Error(`attested move ${a.move} is not legal at tick ${ply}`);
      uci = a.move;
    }
    if (p.rederive) {
      const r = p.rederive;
      if (a.modelId !== headlineModelId(r.model, r.manifest)) throw new Error(`attestation for tick ${ply} names model ${a.modelId}, not the committed local model`);
      const got = await r.fn({ model: r.model, manifest: r.manifest, fen: sim.fen(), side: color === "w" ? "white" : "black", history: sim.state.moves, legal });
      if (got === null) {
        if (a.move !== ATTEST_DECLINE) throw new Error(`the committed model gives no legal move at tick ${ply}, but the gateway attested ${a.move}`);
      } else if (a.move !== got) throw new Error(`the committed model answers ${got} at tick ${ply}, the gateway attested ${a.move}`);
      r.done.add(ply);
    }
    if (p.inputs && p.startTick !== undefined) {
      const offset = ply - p.startTick;
      const actor = color === "w" ? 0 : 1;
      const inp = p.inputs.find((i) => i.offset === offset && i.actor === actor);
      const want = `move:${uci}${a.illegal > 0 ? ` ill:${a.illegal}` : ""}`;
      if (!inp || inp.payload !== want) throw new Error(`the signed input at offset ${offset} is not the attested move (${want})`);
    }
    p.used?.add(ply);
    return { uci, illegal: a.illegal };
  };
}
