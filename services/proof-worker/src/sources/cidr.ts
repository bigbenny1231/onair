/** Small CIDR matcher for the RTMP gate's allow-list (IPv4 and IPv6; an IPv4-mapped IPv6 address matches as its IPv4). */
import { isIP } from "node:net";

function v4(a: string): bigint | null {
  const p = a.split(".");
  if (p.length !== 4) return null;
  let n = 0n;
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x) || Number(x) > 255) return null;
    n = (n << 8n) | BigInt(x);
  }
  return n;
}
function v6(a: string): bigint | null {
  let s = a.split("%")[0]!;
  const tail = s.lastIndexOf(":");
  if (s.includes(".")) { const w = v4(s.slice(tail + 1)); if (w === null) return null; s = s.slice(0, tail + 1) + ((w >> 16n) & 0xffffn).toString(16) + ":" + (w & 0xffffn).toString(16); }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest];
  let n = 0n;
  for (const g of groups) { if (!/^[0-9a-f]{1,4}$/i.test(g)) return null; n = (n << 16n) | BigInt(parseInt(g, 16)); }
  return n;
}

/** An address as (family, value); an IPv4-mapped IPv6 address is read as its IPv4. */
export function parseIp(addr: string): { fam: 4 | 6; n: bigint } | null {
  const k = isIP(addr);
  if (k === 4) { const n = v4(addr); return n === null ? null : { fam: 4, n }; }
  if (k === 6) {
    const n = v6(addr);
    if (n === null) return null;
    if (n >> 32n === 0xffffn) return { fam: 4, n: n & 0xffffffffn };
    return { fam: 6, n };
  }
  return null;
}

export interface Cidr { fam: 4 | 6; net: bigint; bits: number }
/** "10.0.0.0/8", "2001:db8::/32", or a bare address (a host). Throws on anything else. */
export function parseCidr(s: string): Cidr {
  const [a, b] = s.trim().split("/");
  const ip = a ? parseIp(a) : null;
  if (!ip) throw new Error(`not an address range: ${s}`);
  const max = ip.fam === 4 ? 32 : 128;
  const bits = b === undefined ? max : Number(b);
  if (!Number.isInteger(bits) || bits < 0 || bits > max || (b !== undefined && !/^\d+$/.test(b))) throw new Error(`not an address range: ${s}`);
  const shift = BigInt(max - bits);
  return { fam: ip.fam, net: (ip.n >> shift) << shift, bits };
}
export function parseCidrList(s: string | undefined): Cidr[] {
  return (s ?? "").split(",").map((x) => x.trim()).filter(Boolean).map(parseCidr);
}
export function inCidrs(addr: string, list: Cidr[]): boolean {
  const ip = parseIp(addr);
  if (!ip) return false;
  return list.some((c) => {
    if (c.fam !== ip.fam) return false;
    const max = c.fam === 4 ? 32 : 128;
    const shift = BigInt(max - c.bits);
    return (ip.n >> shift) << shift === c.net;
  });
}
/**
 * The fairness bucket of an address: its /24 (IPv4) or /48 (IPv6). A /48 is what an ISP hands one customer, so rotating through the /64s of one
 * allocation (65,536 of them) stays one bucket. An unparseable address is its own bucket.
 */
export function netBucket(addr: string): string {
  const ip = parseIp(addr);
  if (!ip) return addr;
  return ip.fam === 4 ? `4:${ip.n >> 8n}` : `6:${ip.n >> 80n}`;
}
/** A wider bucket for the second cap: the /16 (IPv4) or /32 (IPv6, one provider allocation). */
export function wideBucket(addr: string): string {
  const ip = parseIp(addr);
  if (!ip) return addr;
  return ip.fam === 4 ? `4w:${ip.n >> 16n}` : `6w:${ip.n >> 96n}`;
}
