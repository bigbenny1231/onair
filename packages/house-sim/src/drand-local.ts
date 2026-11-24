/**
 * LOCAL TEST BEACON. Not drand. A BLS key held in memory that signs rounds with the exact
 * bls-unchained-g1-rfc9380 scheme quicknet uses, so tests and offline runs exercise the same
 * verification path when the real network cannot be reached. Bundles made with it only verify
 * against this test chain, never against quicknet.
 */
import { bls12_381 } from "@noble/curves/bls12-381.js";
import { bytesToHex, sha256, utf8ToBytes } from "./bytes.ts";
import { DRAND_DST_G1, QUICKNET, roundMessage, type DrandChain } from "./drand.ts";

export class LocalTestBeacon {
  readonly chain: DrandChain;
  private sk: Uint8Array;

  /** `seed` makes the key reproducible inside a test run; never use a known seed outside tests. */
  constructor(seed: string, opts: { genesis?: number; period?: number } = {}) {
    const a = sha256(utf8ToBytes(`onair-local-test-beacon:${seed}`));
    this.sk = bls12_381.shortSignatures.keygen(new Uint8Array([...a, ...sha256(a).subarray(0, 16)])).secretKey;
    const pk = bls12_381.shortSignatures.getPublicKey(this.sk).toBytes(true);
    this.chain = {
      hash: bytesToHex(sha256(utf8ToBytes(`ONAIR LOCAL TEST CHAIN (not drand): ${bytesToHex(pk)}`))),
      publicKey: bytesToHex(pk),
      genesis: opts.genesis ?? QUICKNET.genesis,
      period: opts.period ?? QUICKNET.period,
      scheme: "bls-unchained-g1-rfc9380",
    };
  }

  sign(round: number): string {
    const s = bls12_381.shortSignatures;
    return bytesToHex(s.sign(s.hash(roundMessage(round), DRAND_DST_G1), this.sk).toBytes(true));
  }
}
