/**
 * Show Coin metadata for wallets and explorers: GET /v1/coin-meta/<mint>.json (Metaplex fungible-token JSON: name, symbol, description, image)
 * and GET /v1/coin-meta/<mint>.svg (a plain image when the coin has none: its symbol on a colour derived from the mint). The Studio registers a coin
 * with uri `${VITE_COIN_URI_BASE}/${mint}.json`; the document is built from what the indexer already holds: the Coin account (its on-chain
 * symbol, bound by register_coin's meta hash) and the creator-published coin meta (POST /v1/creator-meta: sym, name, pitch, hue, validated
 * by creator-meta.ts, no markup, no links). Pure functions here; the route is in api.ts.
 */
import { createHash } from "node:crypto";

export const COIN_META_FILE = /^([1-9A-HJ-NP-Za-km-z]{32,44})\.(json|svg)$/;

export interface CoinMetaInput {
  mint: string;
  /** The Coin account's symbol (on chain), if indexed. */
  chainSymbol?: string;
  /** The creator-published coin meta (offchain_meta kind "coin"). */
  meta?: Record<string, unknown>;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, max) : "");

/** The symbol shown: the creator's published one, else the chain's; never empty (the mint's first characters). */
export function coinSymbolOf(i: CoinMetaInput): string {
  return str(i.meta?.sym, 10) || str(i.chainSymbol, 10) || i.mint.slice(0, 4).toUpperCase();
}

/** Metaplex token metadata JSON (fungible): name, symbol, description, image, and the image again under properties.files. */
export function coinMetaJson(i: CoinMetaInput, imageUrl: string): Record<string, unknown> {
  const symbol = coinSymbolOf(i);
  const name = str(i.meta?.name, 32) || symbol;
  const description = str(i.meta?.pitch, 140);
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
