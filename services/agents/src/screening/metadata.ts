import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request } from "node:https";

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
}

export type MetaFetcher = (uri: string) => Promise<CoinMetadata>;

export class MetadataError extends Error {}

export interface FetchLimits {
  maxJsonBytes: number;
  maxImageBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}
export const DEFAULT_LIMITS: FetchLimits = { maxJsonBytes: 64 * 1024, maxImageBytes: 1_000_000, timeoutMs: 6000, maxRedirects: 2 };

/** True for an IPv4 or IPv6 address that must never be fetched from. */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isBlockedIp(mapped[1]!);
    return /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff") || x.startsWith("64:ff9b") || x.startsWith("2001:db8");
  }
  return true;
}

function checkedLookup(host: string, opts: unknown, cb: (err: Error | null, address?: string, family?: number) => void) {
  dnsLookup(host, { all: false, ...(typeof opts === "object" && opts ? (opts as object) : {}) }, (err, address, family) => {
    if (err) return cb(err);
    const a = String(address);
    if (isBlockedIp(a)) return cb(new MetadataError(`address ${a} for ${host} is not public`));
    cb(null, a, family as number);
  });
}

function httpsGet(url: URL, accept: string, maxBytes: number, timeoutMs: number): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== "https:") return reject(new MetadataError("only https URIs are fetched"));
    if (url.username || url.password) return reject(new MetadataError("credentials in a URI are refused"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isBlockedIp(host)) return reject(new MetadataError("address is not public"));
    const req = request(
      { protocol: "https:", hostname: host, port: url.port || 443, path: `${url.pathname}${url.search}`, method: "GET", headers: { accept, "user-agent": "onair-screening/1" }, lookup: checkedLookup as never, timeout: timeoutMs },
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new MetadataError("timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function getWithRedirects(raw: string, accept: string, maxBytes: number, l: FetchLimits) {
  let url = new URL(raw);
  for (let hop = 0; hop <= l.maxRedirects; hop++) {
    const r = await httpsGet(url, accept, maxBytes, l.timeoutMs);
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
  const l = { ...DEFAULT_LIMITS, ...limits };
  return async (uri) => {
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
    if (clean.image) {
      try {
        const img = await get(clean.image, "image/*", l.maxImageBytes, l);
        const mime = sniffImage(img.body);
        if (!mime) out.imageNote = "image is not jpeg, png or webp";
        else out.image = { mime, data: img.body.toString("base64"), sha256: createHash("sha256").update(img.body).digest("hex") };
      } catch (e) {
        out.imageNote = `image not fetched: ${e instanceof Error ? e.message : String(e)}`.slice(0, 160);
      }
    }
    return out;
  };
}
