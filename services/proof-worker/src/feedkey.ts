import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder, type KeyPairSigner } from "@solana/kit";
import { address } from "@solana/kit";

/**
 * Per-creator feed keys.
 *
 * onair_core RegisterCreator creates a FeedKeyClaim per feed key (one creator per key), so every browser creator needs a feed key of its own that this
 * worker can still sign frame roots with. The worker derives it, never stores it:
 *
 *   seed = HMAC-SHA256(key = the 32-byte private seed of the FIRST configured feed keypair, data = "onair-feed-key-v1:" + creatorAuthorityBase58)
 *   feed keypair = the ed25519 keypair of that seed
 *
 * The same authority always gets the same key (a restart or a second worker with the same keypair file agrees), different authorities get different keys,
 * and nobody without the master seed can predict or sign for a derived key. The seed and the master seed are never logged or returned.
 */
export const FEED_KEY_DOMAIN = "onair-feed-key-v1:";

/** The 32-byte private seed (first half) of a Solana CLI keypair file (JSON array of 64 bytes). */
export function loadMasterSeedFromKeypairFile(path: string): Uint8Array {
  const arr = JSON.parse(readFileSync(path, "utf8")) as number[];
  if (!Array.isArray(arr) || arr.length !== 64) throw new Error(`${path}: keypair must be a JSON array of 64 bytes`);
  return Uint8Array.from(arr.slice(0, 32));
}

const B58_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** True when `s` is a base58 string that decodes to a 32-byte public key. */
export function isAuthorityAddress(s: unknown): s is string {
  if (typeof s !== "string" || !B58_ADDR.test(s)) return false;
  try {
    return getAddressEncoder().encode(address(s)).length === 32;
  } catch {
    return false;
  }
}

/** The 32-byte ed25519 seed of the feed key derived for `authority`. */
export function deriveFeedSeed(masterSeed: Uint8Array, authority: string): Uint8Array {
  if (masterSeed.length !== 32) throw new Error("the master feed seed must be 32 bytes");
  return Uint8Array.from(createHmac("sha256", masterSeed).update(FEED_KEY_DOMAIN + authority).digest());
}

export class FeedKeyDeriver {
  readonly #cache = new Map<string, KeyPairSigner>();
  readonly #master: Uint8Array;
  readonly maxCached: number;
  constructor(masterSeed: Uint8Array, maxCached = 2048) {
    this.maxCached = maxCached;
    if (masterSeed.length !== 32) throw new Error("the master feed seed must be 32 bytes");
    this.#master = Uint8Array.from(masterSeed);
  }

  /** The signer for a creator authority (base58). Throws on a malformed address. */
  async signerFor(authority: string): Promise<KeyPairSigner> {
    if (!isAuthorityAddress(authority)) throw new Error("authority must be a base58 wallet address");
    const hit = this.#cache.get(authority);
    if (hit) return hit;
    const signer = await createKeyPairSignerFromPrivateKeyBytes(deriveFeedSeed(this.#master, authority));
    if (this.#cache.size >= this.maxCached) this.#cache.delete(this.#cache.keys().next().value as string);
    this.#cache.set(authority, signer);
    return signer;
  }

  async addressFor(authority: string): Promise<string> {
    return (await this.signerFor(authority)).address as string;
  }
}
