/** Byte helpers shared by the sims, the canonical messages and verify(). Browser and Node safe. */
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export { bytesToHex, concatBytes, hexToBytes, utf8ToBytes };

export function sha256(...parts: Uint8Array[]): Uint8Array {
  return nobleSha256(parts.length === 1 ? parts[0]! : concatBytes(...parts));
}

export function sha256Hex(...parts: Uint8Array[]): string {
  return bytesToHex(sha256(...parts));
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Little-endian fixed-width writer used for every canonical message (see docs/build/HOUSE_FEED.md). */
export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private len = 0;

  constructor(initial = 256) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  ascii(s: string): this {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c > 0x7f) throw new Error("ascii(): non-ASCII character");
    }
    return this.bytes(utf8ToBytes(s));
  }

  bytes(b: Uint8Array, expectLen?: number): this {
    if (expectLen !== undefined && b.length !== expectLen) throw new Error(`bytes(): expected ${expectLen} bytes, got ${b.length}`);
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
    return this;
  }

  u8(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new Error(`u8 out of range: ${n}`);
    this.ensure(1);
    this.view.setUint8(this.len, n);
    this.len += 1;
    return this;
  }

  u16(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`);
    this.ensure(2);
    this.view.setUint16(this.len, n, true);
    this.len += 2;
    return this;
  }

  u32(n: number): this {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`u32 out of range: ${n}`);
    this.ensure(4);
    this.view.setUint32(this.len, n, true);
    this.len += 4;
    return this;
  }

  i32(n: number): this {
    if (!Number.isInteger(n) || n < -0x80000000 || n > 0x7fffffff) throw new Error(`i32 out of range: ${n}`);
    this.ensure(4);
    this.view.setInt32(this.len, n, true);
    this.len += 4;
    return this;
  }

  u64(n: number | bigint): this {
    const v = BigInt(n);
    if (v < 0n || v > 0xffffffffffffffffn) throw new Error(`u64 out of range: ${n}`);
    this.ensure(8);
    this.view.setBigUint64(this.len, v, true);
    this.len += 8;
    return this;
  }

  i64(n: number | bigint): this {
    const v = BigInt(n);
    if (v < -0x8000000000000000n || v > 0x7fffffffffffffffn) throw new Error(`i64 out of range: ${n}`);
    this.ensure(8);
    this.view.setBigInt64(this.len, v, true);
    this.len += 8;
    return this;
  }

  /** IEEE-754 binary32 bits. Physics state is f32 inside Rapier, so this is exact. */
  f32(n: number): this {
    this.ensure(4);
    this.view.setFloat32(this.len, n, true);
    this.len += 4;
    return this;
  }

  /** u16 length prefix, then UTF-8 bytes. */
  str16(s: string): this {
    const b = utf8ToBytes(s);
    this.u16(b.length);
    return this.bytes(b);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (Bitcoin alphabet) decode; null on an invalid character. Solana addresses are 32 decoded bytes. */
export function base58Decode(s: string): Uint8Array | null {
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  const out: number[] = [];
  for (let i = zeros; i < s.length; i++) {
    let carry = B58.indexOf(s[i]!);
    if (carry < 0) return null;
    for (let j = 0; j < out.length; j++) {
      carry += out[j]! * 58;
      out[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      out.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...out.reverse()]);
}
