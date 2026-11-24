/**
 * Chain check for calls the relay sends (OFF-PROOF-BRIDGE-2). The Bridge signs a settle for whatever call it is
 * given, so before it accepts a relay call it reads the Call account (subject = the Call PDA) with the Onair SDK
 * and compares lock time, watch window, stream mode and the stream creator's feed key with what the relay said.
 * The SDK is loaded lazily and only when an RPC URL is configured; tests pass a fake CallChain.
 */
import type { CallSpec } from "./calls.ts";

export interface ChainCall {
  stream: string;
  mode: number;
  isHouse: boolean;
  /** feed key of the stream creator's onair_core Creator account (base58) */
  feedKey: string;
  /** unix seconds, as on chain */
  lockAt: number;
  watchStartsAt: number;
  watchEndsAt: number;
  /** onair_proof outcome: 0 = not yet settled */
  outcome: number;
}

export interface CallChain {
  /** The on-chain call at `subject`, or null when no such Call account exists. */
  readCall(subject: string): Promise<ChainCall | null>;
}

/** How far the relay's window may differ from the chain's, ms. */
export const WINDOW_TOLERANCE_MS = 5_000;

/** Gives an error string, or null when the chain agrees with the relay's call. */
export async function checkAgainstChain(spec: CallSpec, chain: CallChain, feedKey: string, nowMs: number, tolMs = WINDOW_TOLERANCE_MS): Promise<string | null> {
  let c: ChainCall | null;
  try {
    c = await chain.readCall(spec.subject);
  } catch (e) {
    return `could not read the call from chain: ${(e as Error).message}`;
  }
  if (!c) return "no such call on chain";
  if (c.isHouse) return "house streams are judged by the house, not a Bridge";
  if (c.outcome !== 0) return "call already settled on chain";
  if (c.feedKey !== feedKey) return "the stream's creator does not use this Bridge's feed key";
  if (c.mode !== spec.mode) return `mode differs from chain (${c.mode})`;
  if (Math.abs(c.watchStartsAt * 1000 - spec.watchAt) > tolMs) return "watch start differs from chain";
  if (Math.abs(c.watchEndsAt * 1000 - spec.watchEndsAt) > tolMs) return "watch end differs from chain";
  if (c.lockAt > c.watchStartsAt) return "chain lock time is after the watch start";
  if (c.watchEndsAt * 1000 + tolMs < nowMs) return "chain watch window already ended";
  return null;
}

/** CallChain over the Onair SDK (`@onair/sdk`), loaded on first use. */
export function sdkCallChain(rpcUrl: string, sdkModule = "@onair/sdk"): CallChain {
  let rd: Promise<{ call(a: string): Promise<unknown>; stream(a: string): Promise<unknown>; creator(a: string): Promise<unknown> }> | null = null;
  const reader = () =>
    (rd ??= (async () => {
      const sdk = (await import(/* @vite-ignore */ sdkModule)) as { OnairClient: new (c: { rpcUrl: string }) => { rpc: unknown }; reader: (rpc: unknown) => never };
      return sdk.reader(new sdk.OnairClient({ rpcUrl }).rpc);
    })());
  return {
    async readCall(subject) {
      const r = await reader();
      const call = (await r.call(subject)) as { stream: string; lockAt: bigint; watchStartsAt: bigint; watchEndsAt: bigint; outcome: number } | null;
      if (!call) return null;
      const stream = (await r.stream(call.stream)) as { creator: string; mode: number; isHouse: boolean } | null;
      if (!stream) return null;
      const creator = (await r.creator(stream.creator)) as { feedKey: string } | null;
      if (!creator) return null;
      return { stream: call.stream, mode: stream.mode, isHouse: stream.isHouse, feedKey: String(creator.feedKey), lockAt: Number(call.lockAt), watchStartsAt: Number(call.watchStartsAt), watchEndsAt: Number(call.watchEndsAt), outcome: call.outcome };
    },
  };
}
