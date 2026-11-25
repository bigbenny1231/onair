/**
 * P4-01: gateway-attested single-shot moves for LLM headline games.
 *
 * The operator's AI gateway signs each model move over (configRoot, windowId, ply, position hash, illegal attempts, model id, move) with an
 * attestation key whose public half is pinned in the house config root (part `gateway.attest.key`). The gateway signs each (position, ply)
 * ONCE (it caches its answer), so the operator cannot re-roll a move it dislikes. `ply` is the sim tick at which the ply is played.
 * A gateway that could not get a legal move from its model signs a DECLINE (move "none"): the move is then the deterministic engine
 * fallback, which verify() recomputes. verify() checks the attestation signatures and replays the rest.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { ByteWriter, bytesToHex, hexToBytes, sha256, utf8ToBytes } from "./bytes.ts";
import type { MoveProvider } from "./chess/sim.ts";
import type { UciClient } from "./chess/uci.ts";
import { headlineModelId, type RederiveFn } from "./headline-model.ts";

export const TAG_ATTEST = "ONAIR/HOUSE/ATTEST/v1";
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
  illegal: number;
  modelId: string;
  move: string;
}

export function encodeAttest(m: AttestMsg): Uint8Array {
  return new ByteWriter().ascii(TAG_ATTEST).bytes(m.configRoot, 32).u64(m.windowId).u64(m.ply).bytes(m.positionHash, 32).u16(m.illegal).str16(m.modelId).str16(m.move).finish();
}

export interface SignedAttestation {
  windowId: number;
  /** The sim tick at which the ply is played. */
  ply: number;
  /** sha256(FEN) of the position the move is for, hex. */
  positionHash: string;
  illegal: number;
  modelId: string;
  /** UCI move, or ATTEST_DECLINE. */
  move: string;
  /** Ed25519 over encodeAttest(), hex. */
  sig: string;
  /**
   * The gateway's decision-log line that fixed this decision (seq, prev, h), as the gateway answered it. Not part of the signature; verify()
   * checks that it follows the log head committed with the open anchor (bind.attestHead).
   */
  log?: { seq: number; prev: string; h: string };
}

export const positionHashOf = (fen: string): Uint8Array => sha256(utf8ToBytes(fen));

export function attestationMsg(configRoot: Uint8Array, a: Omit<SignedAttestation, "sig">): Uint8Array {
  return encodeAttest({ configRoot, windowId: a.windowId, ply: a.ply, positionHash: hexToBytes(a.positionHash), illegal: a.illegal, modelId: a.modelId, move: a.move });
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
