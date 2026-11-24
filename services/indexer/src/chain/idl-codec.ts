/**
 * Thin Borsh codec driven by Anchor 1.x IDL JSON (spec 0.1.0): instruction data, accounts and
 * events, for the seven Onair programs in idls/. No dependencies, no relative imports.
 *
 * CANONICAL COPY: services/indexer/src/chain/idl-codec.ts. scripts/sync-chain-codec.mjs copies it
 * into services/house-runner and services/agents; a test fails if a copy drifts.
 *
 * Values: u8/u16/u32/i8/i16/i32 and f32/f64 are numbers; 64 and 128 bit integers are bigints;
 * pubkey is a base58 string; [u8; N] and bytes are Uint8Array; option is value or null; vec is an
 * array; a struct is an object keyed by field name; an enum is { __kind: "Variant", ...fields }.
 * Encoders also accept numbers or decimal strings for big integers, hex strings or number arrays
 * for byte arrays, and 32-byte Uint8Arrays for pubkeys.
 */

/* ---------------- IDL types (the subset Anchor 1.x emits) ---------------- */

export type IdlType =
  | "bool" | "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "f32" | "u64" | "i64" | "f64" | "u128" | "i128"
  | "bytes" | "string" | "pubkey"
  | { vec: IdlType }
  | { option: IdlType }
  | { array: [IdlType, number] }
  | { defined: { name: string } };

export interface IdlField { name: string; type: IdlType; docs?: string[] }
export interface IdlSeed { kind: "const" | "arg" | "account"; value?: number[]; path?: string; account?: string }
export interface IdlInstructionAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  optional?: boolean;
  address?: string;
  pda?: { seeds: IdlSeed[]; program?: IdlSeed };
  relations?: string[];
  accounts?: IdlInstructionAccount[];
}
export interface IdlInstruction { name: string; discriminator: number[]; accounts: IdlInstructionAccount[]; args: IdlField[]; docs?: string[] }
export interface IdlTypeDef {
  name: string;
  serialization?: string;
  repr?: { kind: string };
  type:
    | { kind: "struct"; fields?: (IdlField | IdlType)[] }
    | { kind: "enum"; variants: { name: string; fields?: (IdlField | IdlType)[] }[] }
    | { kind: "type"; alias: IdlType };
}
export interface Idl {
  address: string;
  metadata: { name: string; version: string; spec: string };
  instructions: IdlInstruction[];
  accounts?: { name: string; discriminator: number[] }[];
  events?: { name: string; discriminator: number[] }[];
  errors?: { code: number; name: string; msg?: string }[];
  types?: IdlTypeDef[];
}

/* ---------------- base58 ---------------- */

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, number>([...B58].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

export function base58Decode(s: string): Uint8Array {
  let zeros = 0;
  while (zeros < s.length && s[zeros] === "1") zeros++;
  let n = 0n;
  for (const c of s) {
    const v = B58_MAP.get(c);
    if (v === undefined) throw new Error(`invalid base58 character "${c}"`);
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...body]);
}

/** A pubkey as 32 bytes, from base58 or bytes. */
export function pubkeyBytes(v: unknown): Uint8Array {
  const b = typeof v === "string" ? base58Decode(v) : v instanceof Uint8Array ? v : null;
  if (!b || b.length !== 32) throw new Error(`not a 32-byte pubkey: ${String(v)}`);
  return b;
}

export const DEFAULT_PUBKEY = "11111111111111111111111111111111";

/* ---------------- hex ---------------- */

export function toHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function fromHex(h: string): Uint8Array {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-fA-F]/.test(s)) throw new Error("bad hex string");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesOf(v: unknown, len?: number): Uint8Array {
  let b: Uint8Array;
  if (v instanceof Uint8Array) b = v;
  else if (typeof v === "string") b = fromHex(v);
  else if (Array.isArray(v)) b = Uint8Array.from(v as number[]);
  else throw new Error(`expected bytes, got ${typeof v}`);
  if (len !== undefined && b.length !== len) throw new Error(`expected ${len} bytes, got ${b.length}`);
  return b;
}

function eqBytes(a: ArrayLike<number>, b: ArrayLike<number>, off = 0): boolean {
  if (a.length < off + b.length) return false;
  for (let i = 0; i < b.length; i++) if (a[off + i] !== b[i]) return false;
  return true;
}

/* ---------------- writer / reader ---------------- */

const INT_SPEC: Record<string, { size: number; signed: boolean }> = {
  u8: { size: 1, signed: false }, i8: { size: 1, signed: true },
  u16: { size: 2, signed: false }, i16: { size: 2, signed: true },
  u32: { size: 4, signed: false }, i32: { size: 4, signed: true },
  u64: { size: 8, signed: false }, i64: { size: 8, signed: true },
  u128: { size: 16, signed: false }, i128: { size: 16, signed: true },
};

class Writer {
  private buf = new Uint8Array(256);
  len = 0;
  private grow(n: number) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  bytes(b: ArrayLike<number>) {
    this.grow(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  zeros(n: number) {
    this.grow(n);
    this.len += n;
  }
  int(type: string, v: unknown) {
    const spec = INT_SPEC[type]!;
    let n: bigint;
    if (typeof v === "bigint") n = v;
    else if (typeof v === "number") {
      if (!Number.isInteger(v)) throw new Error(`${type}: not an integer: ${v}`);
      n = BigInt(v);
    } else if (typeof v === "string" && /^-?[0-9]+$/.test(v)) n = BigInt(v);
    else if (typeof v === "boolean") n = v ? 1n : 0n;
    else throw new Error(`${type}: bad value ${String(v)}`);
    const bits = BigInt(spec.size * 8);
    const min = spec.signed ? -(1n << (bits - 1n)) : 0n;
    const max = spec.signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
    if (n < min || n > max) throw new Error(`${type}: ${n} out of range`);
    if (n < 0n) n += 1n << bits;
    const out = new Uint8Array(spec.size);
    for (let i = 0; i < spec.size; i++) {
      out[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    this.bytes(out);
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  off = 0;
  readonly d: Uint8Array;
  constructor(d: Uint8Array, off = 0) {
    this.d = d;
    this.off = off;
  }
  take(n: number): Uint8Array {
    if (this.off + n > this.d.length) throw new Error(`read past end (${this.off}+${n} > ${this.d.length})`);
    const s = this.d.subarray(this.off, this.off + n);
    this.off += n;
    return s;
  }
  int(type: string): bigint | number {
    const spec = INT_SPEC[type]!;
    const b = this.take(spec.size);
    let n = 0n;
    for (let i = spec.size - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]!);
    if (spec.signed && b[spec.size - 1]! & 0x80) n -= 1n << BigInt(spec.size * 8);
    return spec.size <= 4 ? Number(n) : n;
  }
}

/* ---------------- codec ---------------- */

export interface DecodedEvent { name: string; data: Record<string, unknown> }
export interface DecodedAccount { name: string; data: Record<string, unknown> }
export interface DecodedInstruction { name: string; args: Record<string, unknown> }

const PRIM_ALIGN: Record<string, number> = {
  bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, u64: 8, i64: 8, f64: 8,
  // SBF lays u128 out with 8-byte alignment.
  u128: 8, i128: 8, pubkey: 1,
};

export class IdlCodec {
  readonly idl: Idl;
  readonly address: string;
  readonly name: string;
  private readonly types = new Map<string, IdlTypeDef>();
  private readonly ixByName = new Map<string, IdlInstruction>();

  constructor(idl: Idl) {
    this.idl = idl;
    this.address = idl.address;
    this.name = idl.metadata.name;
    for (const t of idl.types ?? []) this.types.set(t.name, t);
    for (const ix of idl.instructions) this.ixByName.set(ix.name, ix);
  }

  instruction(name: string): IdlInstruction {
    const ix = this.ixByName.get(name);
    if (!ix) throw new Error(`${this.name}: no instruction "${name}"`);
    return ix;
  }

  typeDef(name: string): IdlTypeDef {
    const t = this.types.get(name);
    if (!t) throw new Error(`${this.name}: no type "${name}"`);
    return t;
  }

  errorFor(code: number): { code: number; name: string; msg?: string } | undefined {
    return this.idl.errors?.find((e) => e.code === code);
  }

  errorCode(name: string): number {
    const e = this.idl.errors?.find((x) => x.name === name);
    if (!e) throw new Error(`${this.name}: no error "${name}"`);
    return e.code;
  }

  accountDiscriminator(name: string): Uint8Array {
    const a = this.idl.accounts?.find((x) => x.name === name);
    if (!a) throw new Error(`${this.name}: no account "${name}"`);
    return Uint8Array.from(a.discriminator);
  }

  /* ---- instructions ---- */

  encodeInstruction(name: string, args: Record<string, unknown> = {}): Uint8Array {
    const ix = this.instruction(name);
    const w = new Writer();
    w.bytes(ix.discriminator);
    for (const a of ix.args) {
      if (!(a.name in args)) throw new Error(`${this.name}.${name}: missing arg "${a.name}"`);
      this.write(w, a.type, args[a.name], `${name}.${a.name}`);
    }
    return w.done();
  }

  decodeInstruction(data: Uint8Array): DecodedInstruction | null {
    for (const ix of this.idl.instructions) {
      if (eqBytes(data, ix.discriminator)) {
        const r = new Reader(data, ix.discriminator.length);
        const args: Record<string, unknown> = {};
        for (const a of ix.args) args[a.name] = this.read(r, a.type);
        return { name: ix.name, args };
      }
    }
    return null;
  }

  /** Borsh bytes of one value of a type (PDA arg seeds). */
  encodeValue(type: IdlType, value: unknown): Uint8Array {
    const w = new Writer();
    this.write(w, type, value, "value");
    return w.done();
  }

  /* ---- accounts ---- */

  accountName(data: Uint8Array): string | null {
    for (const a of this.idl.accounts ?? []) if (eqBytes(data, a.discriminator)) return a.name;
    return null;
  }

  decodeAccount(data: Uint8Array, name?: string): DecodedAccount | null {
    const n = name ?? this.accountName(data);
    if (!n) return null;
    const disc = this.accountDiscriminator(n);
    if (!eqBytes(data, disc)) return null;
    const def = this.typeDef(n);
    const r = new Reader(data, disc.length);
    const value = this.readDefined(r, def) as Record<string, unknown>;
    return { name: n, data: value };
  }

  /** Byte offset of a top-level field inside an account's data (memcmp filters). */
  fieldOffset(account: string, field: string): number {
    const def = this.typeDef(account);
    if (def.type.kind !== "struct") throw new Error(`${account} is not a struct`);
    const c = def.serialization === "bytemuck";
    let off = 8;
    for (const f of (def.type.fields ?? []) as IdlField[]) {
      if (c) off = alignUp(off - 8, this.align(f.type)) + 8;
      if (f.name === field) return off;
      const size = this.fixedSize(f.type, c);
      if (size === null) throw new Error(`${account}.${f.name} has no fixed size`);
      off += size;
    }
    throw new Error(`${account} has no field ${field}`);
  }

  /* ---- events ---- */

  decodeEvent(data: Uint8Array): DecodedEvent | null {
    for (const e of this.idl.events ?? []) {
      if (eqBytes(data, e.discriminator)) {
        const r = new Reader(data, e.discriminator.length);
        return { name: e.name, data: this.readDefined(r, this.typeDef(e.name)) as Record<string, unknown> };
      }
    }
    return null;
  }

  /* ---- internals ---- */

  private align(t: IdlType): number {
    if (typeof t === "string") return PRIM_ALIGN[t] ?? 1;
    if ("array" in t) return this.align(t.array[0]);
    if ("defined" in t) {
      const d = this.typeDef(t.defined.name);
      if (d.type.kind !== "struct") return 1;
      return Math.max(1, ...((d.type.fields ?? []) as IdlField[]).map((f) => this.align(f.type)));
    }
    return 1;
  }

  private fixedSize(t: IdlType, c: boolean): number | null {
    if (typeof t === "string") {
      if (t === "bool" || t === "u8" || t === "i8") return 1;
      if (t === "pubkey") return 32;
      if (t in INT_SPEC) return INT_SPEC[t]!.size;
      if (t === "f32") return 4;
      if (t === "f64") return 8;
      return null;
    }
    if ("array" in t) {
      const s = this.fixedSize(t.array[0], c);
      return s === null ? null : s * t.array[1];
    }
    if ("defined" in t) {
      const d = this.typeDef(t.defined.name);
      if (d.type.kind !== "struct") return null;
      const cc = c || d.serialization === "bytemuck";
      let off = 0;
      for (const f of (d.type.fields ?? []) as IdlField[]) {
        if (cc) off = alignUp(off, this.align(f.type));
        const s = this.fixedSize(f.type, cc);
        if (s === null) return null;
        off += s;
      }
      return cc ? alignUp(off, this.align(t)) : off;
    }
    return null;
  }

  private write(w: Writer, t: IdlType, v: unknown, path: string): void {
    if (typeof t === "string") {
      switch (t) {
        case "bool":
          if (typeof v !== "boolean") throw new Error(`${path}: expected bool`);
          w.bytes([v ? 1 : 0]);
          return;
        case "pubkey":
          w.bytes(pubkeyBytes(v));
          return;
        case "string": {
          if (typeof v !== "string") throw new Error(`${path}: expected string`);
          const b = new TextEncoder().encode(v);
          w.int("u32", b.length);
          w.bytes(b);
          return;
        }
        case "bytes": {
          const b = bytesOf(v);
          w.int("u32", b.length);
          w.bytes(b);
          return;
        }
        case "f32":
        case "f64": {
          const dv = new DataView(new ArrayBuffer(t === "f32" ? 4 : 8));
          if (t === "f32") dv.setFloat32(0, Number(v), true);
          else dv.setFloat64(0, Number(v), true);
          w.bytes(new Uint8Array(dv.buffer));
          return;
        }
        default:
          if (t in INT_SPEC) return w.int(t, v);
          throw new Error(`${path}: unsupported type ${t}`);
      }
    }
    if ("option" in t) {
      if (v === null || v === undefined) return w.bytes([0]);
      w.bytes([1]);
      return this.write(w, t.option, v, path);
    }
    if ("vec" in t) {
      if (t.vec === "u8") {
        const b = bytesOf(v);
        w.int("u32", b.length);
        return w.bytes(b);
      }
      if (!Array.isArray(v)) throw new Error(`${path}: expected array`);
      w.int("u32", v.length);
      v.forEach((x, i) => this.write(w, t.vec, x, `${path}[${i}]`));
      return;
    }
    if ("array" in t) {
      const [inner, n] = t.array;
      if (inner === "u8") return w.bytes(bytesOf(v, n));
      if (!Array.isArray(v) || v.length !== n) throw new Error(`${path}: expected array of ${n}`);
      v.forEach((x, i) => this.write(w, inner, x, `${path}[${i}]`));
      return;
    }
    const def = this.typeDef(t.defined.name);
    const c = def.serialization === "bytemuck";
    if (def.type.kind === "struct") {
      const start = w.len;
      const fields = def.type.fields ?? [];
      const obj = (v ?? {}) as Record<string, unknown>;
      fields.forEach((f, i) => {
        if (c) w.zeros(alignUp(w.len - start, this.align((f as IdlField).type ?? (f as IdlType))) - (w.len - start));
        if (isField(f)) this.write(w, f.type, obj[f.name], `${path}.${f.name}`);
        else this.write(w, f, (v as unknown[])[i], `${path}[${i}]`);
      });
      if (c) w.zeros(alignUp(w.len - start, this.align(t)) - (w.len - start));
      return;
    }
    if (def.type.kind === "enum") {
      const kind = typeof v === "string" ? v : (v as { __kind?: string })?.__kind;
      const idx = def.type.variants.findIndex((x) => x.name === kind);
      if (idx < 0) throw new Error(`${path}: unknown variant ${String(kind)}`);
      w.bytes([idx]);
      const variant = def.type.variants[idx]!;
      (variant.fields ?? []).forEach((f, i) => {
        if (isField(f)) this.write(w, f.type, (v as Record<string, unknown>)[f.name], `${path}.${f.name}`);
        else this.write(w, f, ((v as { values?: unknown[] }).values ?? [])[i], `${path}[${i}]`);
      });
      return;
    }
    return this.write(w, def.type.alias, v, path);
  }

  private read(r: Reader, t: IdlType): unknown {
    if (typeof t === "string") {
      switch (t) {
        case "bool":
          return r.take(1)[0] !== 0;
        case "pubkey":
          return base58Encode(r.take(32));
        case "string":
          return new TextDecoder().decode(r.take(Number(r.int("u32"))));
        case "bytes":
          return Uint8Array.from(r.take(Number(r.int("u32"))));
        case "f32":
          return new DataView(r.take(4).slice().buffer).getFloat32(0, true);
        case "f64":
          return new DataView(r.take(8).slice().buffer).getFloat64(0, true);
        default:
          if (t in INT_SPEC) return r.int(t);
          throw new Error(`unsupported type ${t}`);
      }
    }
    if ("option" in t) return r.take(1)[0] ? this.read(r, t.option) : null;
    if ("vec" in t) {
      const n = Number(r.int("u32"));
      if (t.vec === "u8") return Uint8Array.from(r.take(n));
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(this.read(r, t.vec));
      return out;
    }
    if ("array" in t) {
      const [inner, n] = t.array;
      if (inner === "u8") return Uint8Array.from(r.take(n));
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push(this.read(r, inner));
      return out;
    }
    return this.readDefined(r, this.typeDef(t.defined.name));
  }

  private readDefined(r: Reader, def: IdlTypeDef): unknown {
    const c = def.serialization === "bytemuck";
    if (def.type.kind === "struct") {
      const start = r.off;
      const fields = def.type.fields ?? [];
      if (fields.length && !isField(fields[0]!)) {
        return (fields as IdlType[]).map((f) => {
          if (c) r.off = start + alignUp(r.off - start, this.align(f));
          return this.read(r, f);
        });
      }
      const out: Record<string, unknown> = {};
      for (const f of fields as IdlField[]) {
        if (c) r.off = start + alignUp(r.off - start, this.align(f.type));
        out[f.name] = this.read(r, f.type);
      }
      if (c) r.off = start + alignUp(r.off - start, this.align({ defined: { name: def.name } }));
      return out;
    }
    if (def.type.kind === "enum") {
      const idx = r.take(1)[0]!;
      const variant = def.type.variants[idx];
      if (!variant) throw new Error(`${def.name}: bad variant index ${idx}`);
      const out: Record<string, unknown> = { __kind: variant.name };
      const fields = variant.fields ?? [];
      if (fields.length && !isField(fields[0]!)) out.values = (fields as IdlType[]).map((f) => this.read(r, f));
      else for (const f of fields as IdlField[]) out[f.name] = this.read(r, f.type);
      return out;
    }
    return this.read(r, def.type.alias);
  }
}

function isField(f: IdlField | IdlType): f is IdlField {
  return typeof f === "object" && f !== null && "name" in f && "type" in f;
}

function alignUp(n: number, a: number): number {
  return a <= 1 ? n : Math.ceil(n / a) * a;
}

/* ---------------- logs -> events ---------------- */

export interface LogEvent {
  /** Program that emitted the event (top of the invoke stack when the log was written). */
  program: string;
  /** Index of the top-level instruction the event belongs to. */
  ixIndex: number;
  /** Order of the event inside the transaction. */
  seq: number;
  name: string;
  data: Record<string, unknown>;
}

const INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/;
const DONE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed.*)$/;

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Anchor `emit!` events from a transaction's log messages. Walks the invoke stack so an event
 * written during a CPI is attributed to the program that wrote it, and decodes only programs in
 * `codecs` (keyed by program id). Unknown or undecodable data lines are skipped.
 */
export function eventsFromLogs(logs: readonly string[], codecs: ReadonlyMap<string, IdlCodec>): LogEvent[] {
  const out: LogEvent[] = [];
  const stack: string[] = [];
  let ixIndex = -1;
  for (const line of logs) {
    const inv = INVOKE.exec(line);
    if (inv) {
      if (inv[2] === "1") ixIndex++;
      stack.push(inv[1]!);
      continue;
    }
    const done = DONE.exec(line);
    if (done && stack[stack.length - 1] === done[1]) {
      stack.pop();
      continue;
    }
    if (line.startsWith("Program data: ") && stack.length) {
      const program = stack[stack.length - 1]!;
      const codec = codecs.get(program);
      if (!codec) continue;
      try {
        const ev = codec.decodeEvent(b64(line.slice("Program data: ".length).trim()));
        if (ev) out.push({ program, ixIndex, seq: out.length, name: ev.name, data: ev.data });
      } catch {
        // a data line that is not one of this program's events
      }
    }
  }
  return out;
}

/* ---------------- JSON-safe values ---------------- */

/** bigint -> decimal string, Uint8Array -> hex: for JSON, Postgres jsonb and logs. */
export function toJsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return toHex(v);
  if (Array.isArray(v)) return v.map(toJsonSafe);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = toJsonSafe(x);
    return o;
  }
  return v;
}
