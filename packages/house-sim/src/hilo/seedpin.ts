/**
 * Pinning a Higher or Lower pack's seed round to the chain (P4-03).
 *
 * A pack is seeded from the lock round of an earlier call on the same stream (the operator cannot pick a round after seeing the pack). The runner now names that
 * call in the pack's seed (`seed.call`, the call's address), so a verifier asks the chain about THAT call: it must be on this stream, come before the pack's first
 * window, and have locked at exactly the seed's drand round. That holds however many other calls (voids, extra calls) sit between the seed call and the window.
 * ZR5 (L7): the seed call is EXACT, not "somewhere in the last 80": it must be the latest call before the pack's first window that actually reached lock. Every call between it
 * and the first window must be provably unlocked (still open, or voided by the operator before lock: void_reason OPERATOR), and a locked call in that gap makes the seed wrong.
 * So the operator cannot compute several candidate packs from several already-published rounds and name the call of the one it likes.
 * A pack made before this field existed is pinned by counting (window k of a pack is call `index - k`, the seed is the call before the first window).
 * The first pack after a fresh start has no earlier call at all: its seed is a published drand round, and the result says it is NOT pinned (never "does not match").
 */
export interface SeedCallRead {
  stream: string;
  index: number;
  drandRound: number;
  /** True when the call never reached lock (still open, or voided before lock by the operator); `callNeverLocked` computes it from the chain. */
  neverLocked?: boolean;
}
/** calls state::phase: OPEN 0, LOCKED 1, SETTLED 2, VOIDED 3; state::void_reason OPERATOR 4 (only possible from OPEN, before lock_at). */
export const callNeverLocked = (phase: number, voidReason?: number): boolean => phase === 0 || (phase === 3 && voidReason === 4);
export type SeedPin =
  | { status: "pinned"; round: number; via: "seed-call" | "count" }
  /** The seed names a call that does not fit (another stream, not before the pack, at most MAX_SEED_GAP calls back, or locked at another round): a failed check. */
  | { status: "wrong"; expected?: number; detail: string }
  /** Nothing on chain to pin it to (the first pack after a fresh start, or an old pack whose neighbour calls cannot be read): replayed, but the seed is operator-chosen. */
  | { status: "unpinned"; detail: string };

/** How far before a pack's first window its seed call may be: the calls in between must all be unlocked ones (voided or abandoned openings), a handful at most. */
export const MAX_SEED_GAP = 12;

export async function resolvePackSeed(o: {
  seed?: { round: number; call?: string } | null;
  stream: string;
  /** the index of the call being verified and the question id (window k of a pack) */
  callIndex: number;
  questionId: number;
  readCall: (address: string) => Promise<SeedCallRead | undefined>;
  /** The call at `index` on this stream (to check that every call between the seed call and the pack's first window never locked). */
  readIndex?: (index: number) => Promise<SeedCallRead | undefined>;
  /** the lock round of call `index` on this stream (counting fallback for a pack made before `seed.call`) */
  roundOfIndex: (index: number) => Promise<number | undefined>;
}): Promise<SeedPin> {
  const firstWindow = o.callIndex - (Number.isInteger(o.questionId) && o.questionId >= 0 ? o.questionId : 0);
  if (o.seed?.call) {
    const c = await o.readCall(o.seed.call).catch(() => undefined);
    if (!c) return { status: "unpinned", detail: "The pack seed's call could not be read from the chain" };
    if (c.stream !== o.stream) return { status: "wrong", detail: "The pack seed names a call on another stream" };
    if (c.index >= firstWindow) return { status: "wrong", expected: c.drandRound, detail: "The pack seed names a call that is not before the pack's first window" };
    if (c.index < firstWindow - MAX_SEED_GAP) return { status: "wrong", expected: c.drandRound, detail: "The pack seed names a call far before the pack's first window" };
    if (o.seed.round !== c.drandRound) return { status: "wrong", expected: c.drandRound, detail: "The pack seed round is not the lock round of the call it names" };
    if (c.neverLocked) return { status: "wrong", expected: c.drandRound, detail: "The pack seed names a call that never reached lock" };
    // the call must be the latest one that locked before the pack: every call after it (before the first window) is an unlocked opening
    if (c.index < firstWindow - 1) {
      if (!o.readIndex) return { status: "unpinned", detail: "The calls between the pack's seed call and its first window could not be read, so the seed call cannot be shown to be the latest locked one" };
      for (let i = firstWindow - 1; i > c.index; i--) {
        const g = await o.readIndex(i).catch(() => undefined);
        if (!g) return { status: "unpinned", detail: `Call ${i} between the pack's seed call and its first window could not be read from the chain` };
        if (g.stream !== o.stream) return { status: "wrong", detail: "A call between the pack's seed call and its first window is on another stream" };
        if (!g.neverLocked) return { status: "wrong", expected: g.drandRound, detail: `The pack's seed call is not the latest call that locked: call ${i} locked after it and before the pack's first window` };
      }
    }
    return { status: "pinned", round: c.drandRound, via: "seed-call" };
  }
  const seedIndex = firstWindow - 1;
  if (seedIndex < 0) return { status: "unpinned", detail: "This is the first pack after the channel started: there was no earlier call, so its seed is a published drand round that nothing on chain fixes" };
  const r = await o.roundOfIndex(seedIndex).catch(() => undefined);
  if (r === undefined) return { status: "unpinned", detail: "The call before this pack's first window could not be read from the chain" };
  return { status: "pinned", round: r, via: "count" };
}
