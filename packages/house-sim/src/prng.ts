/**
 * xoshiro128** seeded from 32 bytes of window entropy. Integer-only (Math.imul, >>>), so it is
 * identical on every JS engine. Randomness never picks a winner: the sims only use it for bounded
 * jitter and near-tie breaks.
 */
export class Prng {
  s0: number;
  s1: number;
  s2: number;
  s3: number;

  constructor(state: [number, number, number, number]) {
    [this.s0, this.s1, this.s2, this.s3] = state.map((v) => v >>> 0) as [number, number, number, number];
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 0x9e3779b9;
  }

  static fromSeed(seed: Uint8Array): Prng {
    if (seed.length < 16) throw new Error("Prng seed needs at least 16 bytes");
    const v = new DataView(seed.buffer, seed.byteOffset, seed.byteLength);
    // Fold all 32 bytes when given, so every byte of entropy matters.
    const w = (i: number) => (seed.length >= 32 ? (v.getUint32(i, true) ^ v.getUint32(i + 16, true)) >>> 0 : v.getUint32(i, true));
    return new Prng([w(0), w(4), w(8), w(12)]);
  }

  state(): [number, number, number, number] {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  nextU32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform in [0, 1) with 32 bits of resolution (exact double arithmetic). */
  next(): number {
    return this.nextU32() / 4294967296;
  }

  /** Uniform integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}
