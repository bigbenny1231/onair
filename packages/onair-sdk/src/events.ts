/**
 * Anchor event parsing. Every Onair program emits an event for each state change (`emit!` writes a
 * "Program data: <base64>" log line: 8-byte discriminator + borsh payload). Event names are unique
 * across the seven programs (INTERFACES.md "Event names"), so one registry decodes them all.
 */
import { getBase64Encoder, type ReadonlyUint8Array } from "@solana/kit";
import * as core from "./generated/core/events";
import * as calls from "./generated/calls/events";
import * as proof from "./generated/proof/events";
import * as markets from "./generated/markets/events";
import * as perps from "./generated/perps/events";
import * as coins from "./generated/coins/events";
import * as vaults from "./generated/vaults/events";
import type { ProgramName } from "./constants";

export interface OnairEvent<T = Record<string, unknown>> { program: ProgramName; name: string; data: T }
type Decoder = { decode(b: ReadonlyUint8Array | Uint8Array): unknown };
const registry = new Map<string, { program: ProgramName; name: string; decoder: Decoder }>();
const hex = (b: ReadonlyUint8Array | Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function register(program: ProgramName, mod: Record<string, unknown>) {
  for (const [k, v] of Object.entries(mod)) {
    const mm = /^(.*)_EVENT_DISCRIMINATOR$/.exec(k);
    if (!mm) continue;
    const pascal = mm[1]!.toLowerCase().replace(/(^|_)([a-z0-9])/g, (_s, _u, c: string) => c.toUpperCase());
    const getDecoder = mod[`get${pascal}EventDecoder`] as (() => Decoder) | undefined;
    if (!getDecoder) continue;
    registry.set(hex(v as Uint8Array), { program, name: pascal, decoder: getDecoder() });
  }
}
register("core", core); register("calls", calls); register("proof", proof); register("markets", markets);
register("perps", perps); register("coins", coins); register("vaults", vaults);

/** Number of event types known (all seven programs). */
export const eventTypeCount = () => registry.size;

/** Decode one event payload (discriminator included). Undefined for partner-program or unknown data. */
export function decodeEvent(bytes: ReadonlyUint8Array | Uint8Array): OnairEvent | undefined {
  if (bytes.length < 8) return undefined;
  const r = registry.get(hex(bytes.slice(0, 8)));
  if (!r) return undefined;
  const data = r.decoder.decode(bytes) as Record<string, unknown>;
  delete data.discriminator;
  return { program: r.program, name: r.name, data };
}

const b64 = getBase64Encoder();
/** Every Onair event in a transaction's log messages, in order. */
export function parseEvents(logs: readonly string[] | null | undefined): OnairEvent[] {
  const out: OnairEvent[] = [];
  for (const l of logs ?? []) {
    if (!l.startsWith("Program data: ")) continue;
    try {
      const e = decodeEvent(new Uint8Array(b64.encode(l.slice(14).trim())));
      if (e) out.push(e);
    } catch { /* not an Anchor event of ours */ }
  }
  return out;
}

/** First event with this name (PascalCase, e.g. "CallPlaced"). */
export function findEvent<T = Record<string, unknown>>(events: OnairEvent[], name: string): T | undefined {
  return events.find((e) => e.name === name)?.data as T | undefined;
}
