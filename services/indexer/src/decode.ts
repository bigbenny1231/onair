/**
 * Pure decoding of a fetched transaction (getTransaction, encoding "json") into what the indexer
 * stores: Anchor events (with the program name), the accounts it touched, and the feed signature
 * that settled each subject (the Ed25519 precompile instruction paired with settle_feed).
 */
import { base58Decode, base58Encode, eventsFromLogs, toHex, toJsonSafe, type IdlCodec } from "./chain/idl-codec.ts";
import type { OnairProgram } from "./chain/idls.ts";
import { ED25519_PROGRAM } from "./chain/onair-client.ts";

/** The subset of getTransaction's JSON answer the decoder reads (also the fixture format). */
export interface RawTx {
  slot: number | bigint;
  blockTime: number | bigint | null;
  meta: { err: unknown; logMessages?: readonly string[] | null; loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] } | null } | null;
  transaction: {
    signatures: readonly string[];
    message: { accountKeys: readonly string[]; instructions: readonly { programIdIndex: number; accounts: readonly number[]; data: string }[] };
  };
}

export interface DecodedTx {
  signature: string;
  slot: number;
  blockTime: number | null;
  failed: boolean;
  feePayer: string | null;
  accountKeys: string[];
  events: { seq: number; ix_index: number; program: OnairProgram; name: string; data: Record<string, unknown> }[];
  feeds: { subject: string; feed_key: string; feed_sig: string; message: string }[];
}

/** One-signature Ed25519 precompile instruction with its data inline (offset indexes 0xFFFF). */
export function parseEd25519(data: Uint8Array): { publicKey: Uint8Array; signature: Uint8Array; message: Uint8Array } | null {
  if (data.length < 16 || data[0] !== 1) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sigOff = dv.getUint16(2, true);
  const pkOff = dv.getUint16(6, true);
  const msgOff = dv.getUint16(10, true);
  const msgLen = dv.getUint16(12, true);
  if (dv.getUint16(4, true) !== 0xffff || dv.getUint16(8, true) !== 0xffff || dv.getUint16(14, true) !== 0xffff) return null;
  if (sigOff + 64 > data.length || pkOff + 32 > data.length || msgOff + msgLen > data.length) return null;
  return { publicKey: data.slice(pkOff, pkOff + 32), signature: data.slice(sigOff, sigOff + 64), message: data.slice(msgOff, msgOff + msgLen) };
}

export function decodeTransaction(tx: RawTx, codecs: ReadonlyMap<string, IdlCodec>, names: ReadonlyMap<string, OnairProgram>): DecodedTx {
  const msg = tx.transaction.message;
  const loaded = tx.meta?.loadedAddresses;
  const keys = [...msg.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  const failed = tx.meta?.err != null;
  const events: DecodedTx["events"] = [];
  if (!failed) {
    for (const e of eventsFromLogs(tx.meta?.logMessages ?? [], codecs)) {
      const program = names.get(e.program);
      if (!program) continue;
      events.push({ seq: e.seq, ix_index: e.ixIndex, program, name: e.name, data: toJsonSafe(e.data) as Record<string, unknown> });
    }
  }
  const feeds: DecodedTx["feeds"] = [];
  if (!failed) {
    let lastEd: ReturnType<typeof parseEd25519> = null;
    for (const ix of msg.instructions) {
      const pid = keys[ix.programIdIndex];
      const data = base58Decode(ix.data);
      if (pid === ED25519_PROGRAM) {
        lastEd = parseEd25519(data);
        continue;
      }
      if (!pid || names.get(pid) !== "onair_proof" || !lastEd) continue;
      const dec = codecs.get(pid)!.decodeInstruction(data);
      if (dec?.name !== "settle_feed") continue;
      feeds.push({
        subject: String(dec.args.subject),
        feed_key: base58Encode(lastEd.publicKey),
        feed_sig: base58Encode(lastEd.signature),
        message: toHex(lastEd.message),
      });
      lastEd = null;
    }
  }
  return {
    signature: tx.transaction.signatures[0]!,
    slot: Number(tx.slot),
    blockTime: tx.blockTime == null ? null : Number(tx.blockTime),
    failed,
    feePayer: msg.accountKeys[0] ?? null,
    accountKeys: keys,
    events,
    feeds,
  };
}
