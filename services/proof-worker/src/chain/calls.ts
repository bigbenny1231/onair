import { address, createSolanaRpc, fetchEncodedAccount, getAddressDecoder, type Commitment } from "@solana/kit";
import { CREATOR_DISCRIMINATOR } from "./codec.js";

/**
 * Read-only views of the onair_calls Call and Stream accounts and the onair_core Creator account, used to bind
 * Studio sessions to what is on chain (OFF-PROOF-BRIDGE-8/9). Offsets follow the generated layouts in
 * packages/onair-sdk/src/generated/calls/accounts (call.ts, stream.ts; Anchor discriminator first) and are
 * covered by test/chain-calls.test.ts. Every account is checked for its owner program and discriminator.
 */
export const ONAIR_CALLS_PROGRAM_ID = "7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk";
export const CALL_DISCRIMINATOR = Uint8Array.from([62, 231, 169, 58, 154, 150, 83, 196]);
export const STREAM_DISCRIMINATOR = Uint8Array.from([166, 224, 59, 4, 202, 10, 186, 83]);

export interface ChainCallInfo {
  /** the onair_calls Stream account this call belongs to */
  stream: string;
  /** unix seconds */
  openedAt: number;
  lockAt: number;
  watchStartsAt: number;
  watchEndsAt: number;
  /** 0 = not settled */
  outcome: number;
}
export interface ChainStreamInfo {
  authority: string;
  operator: string;
  /** onair_core Creator PDA */
  creator: string;
  mode: number;
  isHouse: boolean;
}
export interface ChainCreatorInfo {
  authority: string;
  feedKey: string;
  /** the creator's bond in base units (lamports for Real; Play points for Play): real stake only counts in `real` */
  bond: { play: bigint; real: bigint };
}
/** A finished system-program transfer found by signature (the creator's prepayment of its frame fees). */
export interface ChainTransfer { ok: boolean; from: string; to: string; lamports: number; blockTime: number | null }
export interface ChainReader {
  readCall(callId: string): Promise<ChainCallInfo | null>;
  readStream(stream: string): Promise<ChainStreamInfo | null>;
  readCreator(creator: string): Promise<ChainCreatorInfo | null>;
  /** The SUCCESSFUL system transfers of a transaction (null when it is not found). */
  readTransfers?(signature: string): Promise<ChainTransfer[] | null>;
}

const dec = getAddressDecoder();
const same = (d: Uint8Array, disc: Uint8Array) => Buffer.from(d.subarray(0, 8)).equals(Buffer.from(disc));

export function decodeCall(d: Uint8Array): ChainCallInfo {
  if (d.length < 243 || !same(d, CALL_DISCRIMINATOR)) throw new Error("not a Call account");
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { stream: dec.decode(d.subarray(8, 40)), openedAt: Number(v.getBigInt64(81, true)), lockAt: Number(v.getBigInt64(89, true)), watchStartsAt: Number(v.getBigInt64(97, true)), watchEndsAt: Number(v.getBigInt64(105, true)), outcome: d[242]! };
}
export function decodeStream(d: Uint8Array): ChainStreamInfo {
  if (d.length < 114 || !same(d, STREAM_DISCRIMINATOR)) throw new Error("not a Stream account");
  return { authority: dec.decode(d.subarray(8, 40)), creator: dec.decode(d.subarray(40, 72)), operator: dec.decode(d.subarray(72, 104)), mode: d[112]!, isHouse: d[113] === 1 };
}
export function decodeCreator(d: Uint8Array): ChainCreatorInfo {
  if (d.length < 8 + 64 || !same(d, CREATOR_DISCRIMINATOR)) throw new Error("not a Creator account");
  // Creator layout (idls/onair_core.json): authority 8, feed_key 40, is_house 72, bond [play u64, real u64] at 73
  const v = d.length >= 89 ? new DataView(d.buffer, d.byteOffset, d.byteLength) : null;
  return { authority: dec.decode(d.subarray(8, 40)), feedKey: dec.decode(d.subarray(40, 72)), bond: { play: v ? v.getBigUint64(73, true) : 0n, real: v ? v.getBigUint64(81, true) : 0n } };
}

export function solanaChainReader(o: { rpcUrl: string; coreProgramId: string; callsProgramId?: string; commitment?: Commitment }): ChainReader {
  const rpc = createSolanaRpc(o.rpcUrl);
  const callsProgram = o.callsProgramId ?? ONAIR_CALLS_PROGRAM_ID;
  const get = async (a: string, owner: string): Promise<Uint8Array | null> => {
    const acc = await fetchEncodedAccount(rpc, address(a), { commitment: o.commitment ?? "confirmed" });
    if (!acc.exists) return null;
    if (acc.programAddress !== owner) throw new Error(`account ${a} is owned by ${acc.programAddress}, not ${owner}`);
    return acc.data;
  };
  return {
    readCall: async (id) => { const d = await get(id, callsProgram); return d && decodeCall(d); },
    readStream: async (id) => { const d = await get(id, callsProgram); return d && decodeStream(d); },
    readCreator: async (id) => { const d = await get(id, o.coreProgramId); return d && decodeCreator(d); },
    readTransfers: async (signature) => {
      const tx = (await rpc.getTransaction(signature as never, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: (o.commitment ?? "confirmed") as never }).send().catch(() => null)) as unknown as {
        blockTime: number | bigint | null; meta: { err: unknown } | null; transaction: { message: { instructions: { program?: string; parsed?: { type?: string; info?: { source?: string; destination?: string; lamports?: number | string } } }[] } };
      } | null;
      if (!tx) return null;
      if (!tx.meta || tx.meta.err !== null) return [];
      return tx.transaction.message.instructions
        .filter((i) => i.program === "system" && i.parsed?.type === "transfer" && i.parsed.info?.source && i.parsed.info.destination)
        .map((i) => ({ ok: true, from: i.parsed!.info!.source!, to: i.parsed!.info!.destination!, lamports: Number(i.parsed!.info!.lamports), blockTime: tx.blockTime === null ? null : Number(tx.blockTime) }));
    },
  };
}
