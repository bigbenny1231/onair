import { createHash } from "node:crypto";

/**
 * Canonical JSON in the spirit of RFC 8785 (JCS): object keys sorted by UTF-16 code units, no
 * whitespace, -0 written as 0, and NaN, Infinity, undefined inside arrays, functions and symbols
 * rejected. Object keys whose value is undefined are dropped (as JSON.stringify does).
 * bigint is written as a decimal string so u64 amounts survive.
 */
export function canonicalJson(value: unknown): string {
  return enc(value);
}

function enc(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    case "bigint":
      return JSON.stringify(v.toString());
    case "string":
      return JSON.stringify(v);
    case "object": {
      if (Array.isArray(v)) {
        return `[${v
          .map((x) => {
            if (x === undefined) throw new TypeError("canonicalJson: undefined in array");
            return enc(x);
          })
          .join(",")}]`;
      }
      if (v instanceof Date) return JSON.stringify(v.toISOString());
      const keys = Object.keys(v as object)
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${enc((v as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Bytes(data: string | Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

/**
 * Hash of a rationale for the on-chain approve call: sha256 over the canonical JSON bytes.
 * Returns the 32 bytes the program stores and the hex form the logs and the vault log feed show.
 */
export function rationaleHash(rationale: unknown): { hex: string; bytes: Uint8Array; canonical: string } {
  const canonical = canonicalJson(rationale);
  const bytes = sha256Bytes(canonical);
  return { hex: Buffer.from(bytes).toString("hex"), bytes, canonical };
}
