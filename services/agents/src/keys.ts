import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, randomBytes, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import bs58 from "bs58";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * An agent's own Ed25519 key (the same curve and format as a Solana keypair). Each vault agent,
 * the screening swarm and the verdict service sign with their own key; the private half never
 * leaves this object and is never logged.
 */
export class AgentKey {
  readonly publicKey: Uint8Array;
  readonly address: string;
  #private: KeyObject;

  private constructor(seed: Uint8Array) {
    if (seed.length !== 32) throw new Error("ed25519 seed must be 32 bytes");
    this.#private = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
    const jwk = createPublicKey(this.#private).export({ format: "jwk" }) as { x: string };
    this.publicKey = new Uint8Array(Buffer.from(jwk.x, "base64url"));
    this.address = bs58.encode(this.publicKey);
  }

  /** Fresh in-memory key (tests and dry runs only). */
  static generate(): AgentKey {
    return new AgentKey(new Uint8Array(randomBytes(32)));
  }

  /** A Solana CLI keypair: a JSON array of 64 bytes (32-byte seed then 32-byte public key). */
  static fromSolanaKeypair(json: string | number[]): AgentKey {
    const arr = typeof json === "string" ? (JSON.parse(json) as number[]) : json;
    if (!Array.isArray(arr) || arr.length !== 64 || arr.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
      throw new Error("keypair must be a JSON array of 64 bytes");
    }
    const key = new AgentKey(Uint8Array.from(arr.slice(0, 32)));
    if (!Buffer.from(key.publicKey).equals(Buffer.from(arr.slice(32)))) throw new Error("keypair public key does not match its seed");
    return key;
  }

  static fromFile(path: string): AgentKey {
    return AgentKey.fromSolanaKeypair(readFileSync(path, "utf8"));
  }

  sign(message: Uint8Array): Uint8Array {
    return new Uint8Array(edSign(null, message, this.#private));
  }

  toJSON() {
    return { address: this.address };
  }
}

export function verifySignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, publicKey]), format: "der", type: "spki" });
  return edVerify(null, message, key, signature);
}

export const base58 = bs58;
