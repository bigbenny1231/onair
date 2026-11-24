/** Byte helpers shared by every Bridge module. Integers are little-endian, as in docs/build/SIGNED_MESSAGES.md. */
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes, randomBytes } from "@noble/hashes/utils.js";
import { base58 } from "@scure/base";

export { bytesToHex, concatBytes, hexToBytes, utf8ToBytes, randomBytes };

export const sha256 = (...parts: Uint8Array[]): Uint8Array => nobleSha256(parts.length === 1 ? parts[0]! : concatBytes(...parts));

export const toBase58 = (b: Uint8Array): string => base58.encode(b);
export const fromBase58 = (s: string): Uint8Array => base58.decode(s);

/** Decode a 32-byte Solana public key given as base58 or 64 hex characters. */
export function pubkeyBytes(s: string): Uint8Array {
  const b = /^[0-9a-f]{64}$/i.test(s) ? hexToBytes(s) : fromBase58(s);
  if (b.length !== 32) throw new Error(`not a 32-byte public key: ${s}`);
  return b;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

/** Little-endian writer with fixed-size fields. */
export class Writer {
  private parts: Uint8Array[] = [];
  raw(b: Uint8Array, len?: number): this {
    if (len !== undefined && b.length !== len) throw new Error(`field must be ${len} bytes, got ${b.length}`);
    this.parts.push(b);
    return this;
  }
  tag(s: string): this {
    return this.raw(utf8ToBytes(s));
  }
  u8(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new Error(`u8 out of range: ${n}`);
    return this.raw(Uint8Array.of(n));
  }
  u16(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`);
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n, true);
    return this.raw(b);
  }
  u64(n: bigint | number): this {
    const v = BigInt(n);
    if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new Error(`u64 out of range: ${n}`);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return this.raw(b);
  }
  i64(n: bigint | number): this {
    const v = BigInt(n);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, v, true);
    return this.raw(b);
  }
  str16(s: string): this {
    const b = utf8ToBytes(s);
    return this.u16(b.length).raw(b);
  }
  bytes(): Uint8Array {
    return concatBytes(...this.parts);
  }
}

/** Little-endian reader matching {@link Writer}. Throws on any short read. */
export class Reader {
  private o = 0;
  private b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  private take(n: number): Uint8Array {
    if (this.o + n > this.b.length) throw new Error("message too short");
    const out = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return out;
  }
  tag(s: string): void {
    const want = utf8ToBytes(s);
    if (!equalBytes(this.take(want.length), want)) throw new Error(`expected tag ${s}`);
  }
  raw(n: number): Uint8Array {
    return Uint8Array.from(this.take(n));
  }
  u8(): number {
    return this.take(1)[0]!;
  }
  u16(): number {
    const t = this.take(2);
    return t[0]! | (t[1]! << 8);
  }
  u64(): bigint {
    const t = this.take(8);
    return new DataView(t.buffer, t.byteOffset, 8).getBigUint64(0, true);
  }
  i64(): bigint {
    const t = this.take(8);
    return new DataView(t.buffer, t.byteOffset, 8).getBigInt64(0, true);
  }
  str16(): string {
    const n = this.u16();
    return new TextDecoder("utf-8", { fatal: true }).decode(this.take(n));
  }
  done(): void {
    if (this.o !== this.b.length) throw new Error("trailing bytes in message");
  }
}

/** JSON with sorted object keys, so the same event always gives the same bytes. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number in canonical JSON");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
