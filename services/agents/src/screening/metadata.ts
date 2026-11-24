import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request } from "node:https";
import { bytesMatchUriCid } from "./cid.js";

/**
 * Fetches what a Show Coin's metadata URI points at, so the screener judges what the audience will
 * actually see (name, description, image from the JSON), not just the URI string.
 *
 * Safety: https only; the address a name resolves to is checked at connect time (so a DNS answer
 * cannot change between check and use); private, loopback, link-local, CGNAT, multicast and metadata
 * addresses are refused; redirects are followed at most twice and every hop is checked the same way;
 * size and time are capped; only JSON and jpeg, png or webp are accepted.
 */
export interface CoinMetadata {
  uri: string;
  /** sha256 of the exact JSON bytes fetched. */
  jsonSha256: string;
  json: { name?: string; symbol?: string; description?: string; image?: string };
  /** The JSON as compact text for the screener (capped). */
  text: string;
  image?: { mime: "image/jpeg" | "image/png" | "image/webp"; data: string; sha256: string };
  /** Why the image was not attached (too big, wrong type, unreachable); the JSON still was. */
  imageNote?: string;
  /** R2 (RT-C-11): the fetched bytes (the JSON, and the image when there is one) hash to the content ids their URIs name. False for any mutable host. */
  contentVerified?: boolean;
}

export type MetaFetcher = (uri: string) => Promise<CoinMetadata>;

export class MetadataError extends Error {}

export interface FetchLimits {
  maxJsonBytes: number;
  maxImageBytes: number;
  /** Per request: idle time AND total wall-clock time (a server that drips bytes cannot hold a request longer). */
  timeoutMs: number;
  maxRedirects: number;
  /** Wall-clock budget for the whole fetch: the JSON, every redirect hop and the image. */
  totalMs: number;
  /** Absolute deadline (ms since epoch) of the fetch in progress; set per call from totalMs. */
  deadline?: number;
}
export const DEFAULT_LIMITS: FetchLimits = { maxJsonBytes: 64 * 1024, maxImageBytes: 1_000_000, timeoutMs: 6000, maxRedirects: 2, totalMs: 12_000 };

function blockedV4(a: number, b: number, c: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // 192.0.0.0/24 and 192.0.2.0/24
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** Parses any textual IPv6 form (compressed, dotted tail, mixed case) into 16 bytes; null when it is not valid. */
export function parseIpv6(input: string): Uint8Array | null {
  let x = input.toLowerCase();
  if (x.includes("%")) return null; // zone ids are never public
  const out = new Uint8Array(16);
  // Dotted IPv4 tail -> two hex groups.
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(x);
  if (dotted) {
    const o = dotted.slice(2, 6).map(Number);
    if (o.some((n) => n > 255)) return null;
    x = `${dotted[1]}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = x.split("::");
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (halves.length === 1 ? head.length !== 8 : head.length + tail.length > 7) return null;
  const all = halves.length === 1 ? head : [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  for (let i = 0; i < 8; i++) {
    const g = all[i]!;
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    out[i * 2] = v >> 8;
    out[i * 2 + 1] = v & 255;
  }
  return out;
}

/** True for an IPv4 or IPv6 address that must never be fetched from. */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
    return blockedV4(a, b, c);
  }
  if (v === 6) {
    const p = parseIpv6(ip);
    if (!p) return true;
    const zero = (from: number, to: number) => p.slice(from, to).every((n) => n === 0);
    // ::/96 (unspecified, loopback, IPv4-compatible) and ::ffff:0:0/96 (IPv4-mapped, dotted or hex form): judge the embedded v4.
    if (zero(0, 10) && ((p[10] === 0xff && p[11] === 0xff) || zero(10, 12))) return zero(10, 12) ? true : blockedV4(p[12]!, p[13]!, p[14]!);
    // NAT64 64:ff9b::/96 translates to the embedded v4; 64:ff9b:1::/48 is local-use NAT64.
    if (p[0] === 0x00 && p[1] === 0x64 && p[2] === 0xff && p[3] === 0x9b) {
      if (zero(4, 12)) return blockedV4(p[12]!, p[13]!, p[14]!);
      return true;
    }
    // 6to4 2002::/16 embeds the v4 in bytes 2..5.
    if (p[0] === 0x20 && p[1] === 0x02) return blockedV4(p[2]!, p[3]!, p[4]!);
    // Teredo 2001::/32 and 2001:db8::/32 documentation; 100::/64 discard.
    if (p[0] === 0x20 && p[1] === 0x01 && ((p[2] === 0 && p[3] === 0) || (p[2] === 0x0d && p[3] === 0xb8))) return true;
    if (p[0] === 0x01 && p[1] === 0x00 && zero(2, 8)) return true;
    if ((p[0]! & 0xfe) === 0xfc) return true; // fc00::/7 unique local
    if (p[0] === 0xfe && (p[1]! & 0xc0) === 0x80) return true; // fe80::/10 link-local (and fec0::/10 below)
    if (p[0] === 0xfe && (p[1]! & 0xc0) === 0xc0) return true; // site-local
    if (p[0] === 0xff) return true; // multicast
    return false;
  }
  return true;
}

type LookupCb = (err: Error | null, address?: string | { address: string; family: number }[], family?: number) => void;

/**
 * dns.lookup replacement for the socket. Node 22's autoSelectFamily calls it with {all:true}, and then the callback must
 * receive an ARRAY of {address, family}; with {all:false} it receives (address, family). Every returned address is checked.
 */
export function makeCheckedLookup(resolve: typeof dnsLookup = dnsLookup) {
  return function checkedLookup(host: string, opts: unknown, cb?: LookupCb) {
    if (typeof opts === "function") {
      cb = opts as LookupCb;
      opts = {};
    }
    const o = typeof opts === "object" && opts ? (opts as { all?: boolean }) : {};
    const wantAll = o.all === true;
    // Always resolve every address, so a name with one public and one private answer is refused.
    (resolve as any)(host, { ...(o as object), all: true }, (err: Error | null, addrs: { address: string; family: number }[] | string) => {
      if (err) return cb!(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: String(addrs), family: isIP(String(addrs)) }];
      if (!list.length) return cb!(new MetadataError(`no address for ${host}`));
      for (const a of list) if (isBlockedIp(a.address)) return cb!(new MetadataError(`address ${a.address} for ${host} is not public`));
      if (wantAll) return cb!(null, list);
      cb!(null, list[0]!.address, list[0]!.family);
    });
  };
}
const checkedLookup = makeCheckedLookup();

export function httpsGet(url: URL, accept: string, maxBytes: number, timeoutMs: number, lookupOverride?: ReturnType<typeof makeCheckedLookup>, tlsOptions: Record<string, unknown> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== "https:") return reject(new MetadataError("only https URIs are fetched"));
    if (url.username || url.password) return reject(new MetadataError("credentials in a URI are refused"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isBlockedIp(host)) return reject(new MetadataError("address is not public"));
    // An overall deadline for this request: the idle timeout below only fires when the socket goes quiet.
    const total = setTimeout(() => req.destroy(new MetadataError("timed out (total deadline)")), timeoutMs);
    total.unref?.();
    const req = request(
      { protocol: "https:", hostname: host, port: url.port || 443, path: `${url.pathname}${url.search}`, method: "GET", headers: { accept, "user-agent": "onair-screening/1" }, ...tlsOptions, lookup: (lookupOverride ?? checkedLookup) as never, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on("data", (c: Buffer) => {
          n += c.length;
          if (n > maxBytes) {
            req.destroy(new MetadataError(`response is larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => { clearTimeout(total); resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }); });
        res.on("error", (e) => { clearTimeout(total); reject(e); });
      },
    );
    req.on("timeout", () => req.destroy(new MetadataError("timed out")));
    req.on("error", (e) => { clearTimeout(total); reject(e); });
    req.on("close", () => clearTimeout(total));
    req.end();
  });
}

async function getWithRedirects(raw: string, accept: string, maxBytes: number, l: FetchLimits) {
  let url = new URL(raw);
  for (let hop = 0; hop <= l.maxRedirects; hop++) {
    const left = l.deadline === undefined ? l.timeoutMs : Math.min(l.timeoutMs, l.deadline - Date.now());
    if (left <= 0) throw new MetadataError("timed out (total deadline)");
    const r = await httpsGet(url, accept, maxBytes, left);
    if ([301, 302, 303, 307, 308].includes(r.status)) {
      const loc = r.headers.location;
      if (typeof loc !== "string") throw new MetadataError("redirect without a location");
      url = new URL(loc, url);
      continue;
    }
    if (r.status !== 200) throw new MetadataError(`HTTP ${r.status}`);
    return r;
  }
  throw new MetadataError("too many redirects");
}

function sniffImage(b: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

/** Real fetcher. `limits` and the transport are injectable for tests. */
export function createMetaFetcher(limits: Partial<FetchLimits> = {}, get: typeof getWithRedirects = getWithRedirects): MetaFetcher {
  const base = { ...DEFAULT_LIMITS, ...limits };
  return async (uri) => {
    // One wall-clock budget for the JSON, its redirects and the image together.
    const l: FetchLimits = { ...base, deadline: Date.now() + base.totalMs };
    const r = await get(uri, "application/json", l.maxJsonBytes, l);
    let json: CoinMetadata["json"];
    try {
      json = JSON.parse(r.body.toString("utf8"));
    } catch {
      throw new MetadataError("metadata is not JSON");
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new MetadataError("metadata is not a JSON object");
    const pick = (k: string) => (typeof (json as Record<string, unknown>)[k] === "string" ? String((json as Record<string, unknown>)[k]).slice(0, 1000) : undefined);
    const clean: CoinMetadata["json"] = { name: pick("name"), symbol: pick("symbol"), description: pick("description"), image: pick("image") };
    const out: CoinMetadata = { uri, jsonSha256: createHash("sha256").update(r.body).digest("hex"), json: clean, text: JSON.stringify(clean).slice(0, 3500) };
    const jsonVerified = bytesMatchUriCid(uri, r.body);
    let imageVerified = !clean.image;
    if (clean.image) {
      try {
        const img = await get(clean.image, "image/*", l.maxImageBytes, l);
        const mime = sniffImage(img.body);
        if (!mime) out.imageNote = "image is not jpeg, png or webp";
        else {
          out.image = { mime, data: img.body.toString("base64"), sha256: createHash("sha256").update(img.body).digest("hex") };
          imageVerified = bytesMatchUriCid(clean.image, img.body);
        }
      } catch (e) {
        out.imageNote = `image not fetched: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160);
      }
    }
    out.contentVerified = jsonVerified && imageVerified;
    return out;
  };
}
