import { createHash } from "node:crypto";
import bs58 from "bs58";

/**
 * R2 (RT-C-11): "content addressed" must mean the bytes that were fetched hash to the content id in the URI, not that the URI
 * merely looks like one (any host can serve other bytes under /ipfs/<cid>). Only a bare CID (no path inside it) can be checked:
 *   - CIDv1 raw leaf (codec 0x55, sha2-256): sha256(bytes) is the digest.
 *   - dag-pb (CIDv0 "Qm..." or CIDv1 codec 0x70): a file of one block (default chunk size, up to 256 KiB) is a UnixFS leaf whose
 *     encoding is fixed, so it is rebuilt and hashed. Larger or chunked files, directories and anything else do not verify.
 * Arweave ids are not content hashes of the bytes, so ar:// and arweave.net URIs never count.
 */

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32Decode(s: string): Buffer | null {
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of s.toLowerCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

function readVarint(b: Buffer, at: number): [number, number] | null {
  let n = 0;
  for (let i = 0; i < 5 && at + i < b.length; i++) {
    n += (b[at + i]! & 0x7f) * 2 ** (7 * i);
    if (!(b[at + i]! & 0x80)) return [n, at + i + 1];
  }
  return null;
}

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return Buffer.from(out);
}

/** The codec and sha2-256 digest of a CID string, or null (other hashes, malformed). */
export function parseCid(cid: string): { codec: number; digest: Buffer } | null {
  try {
    if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) {
      const b = Buffer.from(bs58.decode(cid));
      return b.length === 34 && b[0] === 0x12 && b[1] === 0x20 ? { codec: 0x70, digest: b.subarray(2) } : null;
    }
    if (/^b[a-z2-7]{50,}$/.test(cid)) {
      const b = base32Decode(cid.slice(1));
      if (!b || b[0] !== 1) return null;
      const codec = readVarint(b, 1);
      if (!codec) return null;
      const code = readVarint(b, codec[1]);
      if (!code || code[0] !== 0x12 || b[code[1]] !== 0x20 || b.length !== code[1] + 1 + 32) return null;
      return { codec: codec[0], digest: b.subarray(code[1] + 1) };
    }
  } catch {
    return null;
  }
  return null;
}

/** The bare CID a URI names (ipfs://<cid>, https://<gateway>/ipfs/<cid>, https://<cid>.ipfs.<gateway>/), or null when it carries a path inside the CID or is not an IPFS address. */
export function bareCidOf(uri: string): string | null {
  const ipfs = /^ipfs:\/\/([A-Za-z0-9]+)\/?$/i.exec(uri);
  if (ipfs) return ipfs[1]!;
  try {
    const u = new URL(uri);
    if (u.protocol !== "https:" || u.search || u.hash) return null;
    const p = /^\/ipfs\/([A-Za-z0-9]+)\/?$/.exec(u.pathname);
    if (p) return p[1]!;
    const h = /^([A-Za-z0-9]+)\.ipfs\./i.exec(u.hostname);
    if (h && (u.pathname === "/" || u.pathname === "")) return h[1]!;
  } catch {
    return null;
  }
  return null;
}

/** True only when `bytes` really hash to the CID the URI names. */
export function bytesMatchUriCid(uri: string, bytes: Buffer): boolean {
  const cid = bareCidOf(uri);
  const parsed = cid ? parseCid(cid) : null;
  if (!parsed) return false;
  if (parsed.codec === 0x55) return createHash("sha256").update(bytes).digest().equals(parsed.digest);
  if (parsed.codec === 0x70) {
    if (bytes.length > 256 * 1024) return false;
    const len = varint(bytes.length);
    const unixfs = Buffer.concat([Buffer.from([0x08, 0x02, 0x12]), len, bytes, Buffer.from([0x18]), len]);
    const node = Buffer.concat([Buffer.from([0x0a]), varint(unixfs.length), unixfs]);
    return createHash("sha256").update(node).digest().equals(parsed.digest);
  }
  return false;
}
