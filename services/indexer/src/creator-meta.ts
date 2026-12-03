/**
 * POST /v1/creator-meta: what a creator may say about their own stream, Show Coin and profile (titles, symbols, handles),
 * signed by their wallet. Validation and the signed message live here; the route (ownership on chain, rate limits, first
 * claim wins) is in api.ts.
 *
 * Signed message (UTF-8): `onair-creator-meta-v1\n${kind}\n${address}\n${sha256hex(canonicalJson(meta))}\n${ts}`
 * where canonicalJson sorts object keys recursively and has no whitespace. The signature is base58 Ed25519.
 */
import { createHash } from "node:crypto";

export const CREATOR_META_DOMAIN = "onair-creator-meta-v1";
export type CreatorMetaKind = "stream" | "coin" | "creator";
export const CREATOR_META_KINDS: readonly CreatorMetaKind[] = ["stream", "coin", "creator"];

/** JSON with object keys sorted recursively and no whitespace (the form both sides hash). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export function creatorMetaMessage(kind: string, address: string, meta: unknown, ts: number): string {
  const digest = createHash("sha256").update(canonicalJson(meta), "utf8").digest("hex");
  return `${CREATOR_META_DOMAIN}\n${kind}\n${address}\n${digest}\n${ts}`;
}

/** A field that failed validation: the route answers 400 with `message`. */
export class MetaError extends Error {}

/** Slugs the house channels use: a creator can never claim them, even before the operator seeds their meta. */
export const RESERVED_SLUGS = new Set(["botball", "engine-room", "hilo", "house", "onair"]);

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{2,22}$/; // "me-" + a 3-20 character handle fits
const HANDLE_RE = /^[a-z0-9_]{3,20}$/;
const SYM_RE = /^[A-Z0-9]{2,10}$/;
const AVATAR_RE = /^[A-Za-z0-9_-]{1,32}$/; // a preset id or a colour index: never a URL

/** Fields whose value is claimed by one address at a time (first claim wins). */
export const UNIQUE_FIELDS: Record<CreatorMetaKind, string[]> = { stream: ["slug"], coin: ["sym"], creator: ["handle"] };

const ALLOWED: Record<CreatorMetaKind, readonly string[]> = {
  stream: ["slug", "title", "category"],
  coin: ["sym", "name", "pitch", "hue"],
  creator: ["name", "handle", "avatar"],
};

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string") throw new MetaError(`${field} must be a string`);
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) throw new MetaError(`${field} must not be empty`);
  if (t.length > max) throw new MetaError(`${field} must be at most ${max} characters`);
  // no control characters or markup: these strings are rendered by other people's apps
  if (/[\u0000-\u001f\u007f<>]/.test(t)) throw new MetaError(`${field} has characters that are not allowed`);
  return t;
}

/** Trims and checks `meta` for `kind`: allowed keys only, with their caps. Returns the document to store. */
export function normalizeMeta(kind: CreatorMetaKind, meta: unknown): Record<string, string> {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new MetaError("meta must be an object");
  const m = meta as Record<string, unknown>;
  const keys = Object.keys(m).filter((k) => m[k] !== undefined);
  if (!keys.length) throw new MetaError("meta is empty");
  for (const k of keys) if (!ALLOWED[kind].includes(k)) throw new MetaError(`${k} is not a ${kind} meta field (allowed: ${ALLOWED[kind].join(", ")})`);
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = m[k];
    switch (`${kind}.${k}`) {
      case "stream.slug": {
        const t = text(v, k, 23);
        if (!SLUG_RE.test(t)) throw new MetaError("slug must be 3 to 23 characters of a-z, 0-9, _ or - (me-<handle> for a creator stream)");
        if (RESERVED_SLUGS.has(t)) throw new MetaError("that slug is reserved");
        out[k] = t;
        break;
      }
      case "stream.title":
      case "creator.name":
      case "coin.name":
        out[k] = text(v, k, 60);
        break;
      case "stream.category":
        out[k] = text(v, k, 40);
        break;
      case "coin.sym": {
        const t = text(v, k, 10);
        if (!SYM_RE.test(t)) throw new MetaError("sym must be 2 to 10 characters of A-Z or 0-9");
        out[k] = t;
        break;
      }
      case "coin.pitch":
        out[k] = text(v, k, 140);
        break;
      case "coin.hue": {
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 359) throw new MetaError("hue must be an integer from 0 to 359");
        out[k] = String(v); // stored as the string the coin view serves
        break;
      }
      case "creator.handle": {
        const t = text(v, k, 20);
        if (!HANDLE_RE.test(t)) throw new MetaError("handle must be 3 to 20 characters of a-z, 0-9 or _");
        if (RESERVED_SLUGS.has(t)) throw new MetaError("that handle is reserved");
        out[k] = t;
        break;
      }
      case "creator.avatar": {
        const t = typeof v === "number" && Number.isInteger(v) && v >= 0 ? String(v) : text(v, k, 200);
        if (!AVATAR_RE.test(t)) throw new MetaError("avatar must be a preset id or a colour index, not a link");
        out[k] = t;
        break;
      }
    }
  }
  return out;
}
