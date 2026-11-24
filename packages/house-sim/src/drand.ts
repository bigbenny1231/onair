/**
 * drand (League of Entropy) beacon helpers: round timing and BLS verification for the
 * bls-unchained-g1-rfc9380 scheme that quicknet uses. Pure, so "Verify replay" can check the
 * beacon in the browser too.
 */
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { ByteWriter, hexToBytes, sha256 } from "./bytes.ts";
import { BEACON_MIN_DELAY_MS } from "./timing.ts";

export interface DrandChain {
  /** Chain hash (hex), as in https://api.drand.sh/<hash>/info */
  hash: string;
  /** G2 public key, 96 bytes compressed, hex. */
  publicKey: string;
  /** Unix seconds of round 1. */
  genesis: number;
  /** Seconds between rounds. */
  period: number;
  scheme: "bls-unchained-g1-rfc9380";
}

/** drand quicknet, pinned from https://api.drand.sh/52db9ba7.../info (also in drand-client's defaults). */
export const QUICKNET: DrandChain = {
  hash: "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971",
  publicKey:
    "83cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a",
  genesis: 1692803367,
  period: 3,
  scheme: "bls-unchained-g1-rfc9380",
};

export const DRAND_DST_G1 = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";

export function roundTimeMs(chain: DrandChain, round: number): number {
  if (!Number.isInteger(round) || round < 1) throw new Error(`bad drand round ${round}`);
  return (chain.genesis + (round - 1) * chain.period) * 1000;
}

/** Latest round already published at time t. */
export function roundAt(chain: DrandChain, tMs: number): number {
  const genesisMs = chain.genesis * 1000;
  if (tMs < genesisMs) return 0;
  return Math.floor((tMs - genesisMs) / (chain.period * 1000)) + 1;
}

/**
 * The round a call records at lock: the first round whose time is at least BEACON_MIN_DELAY_MS
 * after lock. With a 3 s period it lands 2 to 5 s after lock.
 */
export function lockRound(chain: DrandChain, lockAtMs: number): number {
  const target = lockAtMs + BEACON_MIN_DELAY_MS;
  const genesisMs = chain.genesis * 1000;
  const periodMs = chain.period * 1000;
  return Math.max(1, Math.ceil((target - genesisMs) / periodMs) + 1);
}

/** The message drand signs for an unchained round: sha256(round as u64 big-endian). */
export function roundMessage(round: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(round), false);
  return sha256(b);
}

export function verifyBeacon(chain: DrandChain, round: number, signatureHex: string): boolean {
  if (chain.scheme !== "bls-unchained-g1-rfc9380") return false;
  try {
    const sig = hexToBytes(signatureHex);
    if (sig.length !== 48) return false;
    const s = bls12_381.shortSignatures;
    const msg = s.hash(roundMessage(round), DRAND_DST_G1);
    return s.verify(sig, msg, hexToBytes(chain.publicKey));
  } catch {
    return false;
  }
}

/** drand's published "randomness" field is sha256(signature). */
export function beaconRandomness(signatureHex: string): Uint8Array {
  return sha256(hexToBytes(signatureHex));
}

/** A stable id for a chain description, so bundles can say which chain they used. */
export function chainId(chain: DrandChain): Uint8Array {
  return sha256(new ByteWriter().ascii(chain.scheme).bytes(hexToBytes(chain.hash)).bytes(hexToBytes(chain.publicKey)).u64(chain.genesis).u32(chain.period).finish());
}
