/**
 * Show Coin metadata for wallets and explorers: GET /v1/coin-meta/<mint>.json (Metaplex fungible-token JSON: name, symbol, description, image)
 * and GET /v1/coin-meta/<mint>.svg (a plain image when the coin has none: its symbol on a colour derived from the mint). The Studio registers a coin
 * with uri `${VITE_COIN_URI_BASE}/${mint}.json`. The coin screener does not fetch that uri (it is our own: SCREENING_SKIP_URI_PREFIX), so this document
 * may only say what the screener judged, never what the creator published afterwards (POST /v1/creator-meta can be re-signed at any time):
 *   - symbol: the Coin account's on-chain symbol, always (the creator's published sym is ignored);
 *   - name: the creator's published name only when the on-chain meta_hash proves it is the screened one: register_coin fixes meta_hash to the
 *     attested sha256(name || 0 || symbol || 0 || uri), so sha256(meta.name, chain symbol, our uri) === meta_hash. Otherwise the symbol;
 *   - description: the published pitch only when its sha256 equals the screener's own digest of the description it judged (the agents'
 *     GET /studio/screening/<mint> bound.description; nothing on chain carries it). Otherwise empty.
 * Pure functions here; the route (and the read of the screener's digest) is in api.ts.
 */
import { createHash } from "node:crypto";

export const COIN_META_FILE = /^([1-9A-HJ-NP-Za-km-z]{32,44})\.(json|svg)$/;

export interface CoinMetaInput {
  mint: string;
  /** The Coin account's symbol (on chain), if indexed. */
  chainSymbol?: string;
  /** The Coin account's meta_hash (64 hex): sha256(name || 0 || symbol || 0 || uri) of the screened coin, fixed by register_coin. */
  metaHash?: string;
  /** The creator-published coin meta (offchain_meta kind "coin"). */
  meta?: Record<string, unknown>;
}

/** What the coin screener judged, as far as this document needs it (the agents' GET /studio/screening/<mint>). */
export interface ScreenedCoin {
  /** The uri the screened coin registers with (a candidate for the meta_hash check). */
  uri: string | null;
  /** sha256 hex of the description the screener judged (its bound.description). */
  descriptionSha256: string | null;
}

/** onair_coins meta_hash: sha256(name || 0 || symbol || 0 || uri), as 64 hex (the same as the agents' metaHashHex). */
export function metaHashHex(name: string, symbol: string, uri: string): string {
  return createHash("sha256").update(Buffer.concat([Buffer.from(name), Buffer.from([0]), Buffer.from(symbol), Buffer.from([0]), Buffer.from(uri)])).digest("hex");
}

/** The answer of GET /studio/screening/<mint> reduced to a ScreenedCoin; null unless it is a passed screening of this very mint. */
export function parseScreened(j: unknown, mint: string): ScreenedCoin | null {
  if (!j || typeof j !== "object") return null;
  const r = j as { mint?: unknown; status?: unknown; uri?: unknown; bound?: { description?: unknown } | null };
  if (r.mint !== mint || r.status !== "passed") return null;
  const d = r.bound?.description;
  return { uri: typeof r.uri === "string" ? r.uri : null, descriptionSha256: typeof d === "string" && /^[0-9a-f]{64}$/.test(d) ? d : null };
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max) : "");

/** The symbol shown: the chain's (the screened one), never the creator's published sym; never empty (the mint's first characters). */
export function coinSymbolOf(i: CoinMetaInput): string {
  return str(i.chainSymbol, 10) || i.mint.slice(0, 4).toUpperCase();
}

/** The creator's published name when the on-chain meta_hash proves it is the screened name for one of `uris`; else undefined. */
export function screenedNameOf(i: CoinMetaInput, uris: readonly string[]): string | undefined {
  const name = i.meta?.name;
  const h = typeof i.metaHash === "string" ? i.metaHash.toLowerCase() : "";
  if (typeof name !== "string" || !name || typeof i.chainSymbol !== "string" || !/^[0-9a-f]{64}$/.test(h) || /^0{64}$/.test(h)) return undefined;
  return uris.some((u) => metaHashHex(name, i.chainSymbol!, u) === h) ? name : undefined;
}

/**
 * Metaplex token metadata JSON (fungible): name, symbol, description, image, and the image again under properties.files. Only screened text:
 * `uris` are the uris the coin may have registered with (for the meta_hash check of the name), `screened` the screener's digest (for the pitch).
 */
export function coinMetaJson(i: CoinMetaInput, imageUrl: string, uris: readonly string[] = [], screened: ScreenedCoin | null = null): Record<string, unknown> {
  const symbol = coinSymbolOf(i);
  const name = str(screenedNameOf(i, uris), 32) || symbol;
  const pitch = i.meta?.pitch;
  const pitchScreened = typeof pitch === "string" && !!screened?.descriptionSha256 && createHash("sha256").update(pitch).digest("hex") === screened.descriptionSha256;
  const description = pitchScreened ? str(pitch, 140) : "";
  return {
    name,
    symbol,
    description,
    image: imageUrl,
    external_url: "",
    properties: { category: "image", files: [{ uri: imageUrl, type: "image/svg+xml" }] },
  };
}

/** Hue 0-359 of a coin's image: the creator's published hue, else one derived from the mint (the same mint always gives the same colour). */
export function coinHue(i: CoinMetaInput): number {
  const h = Number(i.meta?.hue);
  if (typeof i.meta?.hue === "string" && /^\d{1,3}$/.test(i.meta.hue) && h >= 0 && h <= 359) return h;
  return createHash("sha256").update(i.mint).digest().readUInt16BE(0) % 360;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A 512 x 512 SVG: the symbol in white on a circle of the coin's colour, deterministic for a given input (no fonts fetched, no scripts, no links). */
export function coinSvg(i: CoinMetaInput): string {
  const sym = coinSymbolOf(i).replace(/[^A-Za-z0-9$]/g, "").slice(0, 10) || "?";
  const hue = coinHue(i);
  const size = sym.length <= 3 ? 168 : sym.length <= 5 ? 120 : sym.length <= 7 ? 88 : 68;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,55%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},70%,38%)"/></linearGradient></defs>`,
    `<circle cx="256" cy="256" r="248" fill="url(#g)"/>`,
    `<text x="256" y="256" dy="0.35em" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-weight="700" font-size="${size}" fill="#ffffff">${xml(sym)}</text>`,
    `</svg>`,
  ].join("");
}
