import type { LiveCall, Side, VoidReason } from "@/data/types";

type Resultish = Pick<LiveCall, "voided" | "outcome" | "result" | "voidReason">;

/** onair_calls void_reason codes that still carry a real verdict: NO_CALLERS (2) and NO_WINNERS (3). */
export function voidReasonOf(code: number | undefined): VoidReason | undefined {
  return code === 2 ? "no_callers" : code === 3 ? "no_winners" : undefined;
}

/**
 * The side a call landed on: its settled outcome, or, for a call voided only because nobody called it (or nobody called the
 * winning side), the side its signed verdict gave. Undefined for a true void (operator, stale, no reveal, VOID verdict) and while pending.
 */
export function shownResult(c: Resultish): Side | undefined {
  if (!c.voided) return c.outcome;
  return c.voidReason ? c.result : undefined;
}

/** A void that still shows its result: nobody (or nobody on the winning side) called it, so every stake went back. */
export const refundedResult = (c: Resultish): boolean => !!c.voided && !!c.voidReason && !!c.result;

/** The one line under such a result. */
export const refundNote = (c: Resultish): string => (c.voidReason === "no_winners" ? "Nobody called it · stakes refunded" : "No calls this round · nothing at stake");

/** Short form of a call id for lists: an on-chain address shortens to `abcd…wxyz`, a short key (`#48213`) stays as it is. */
export const shortCallId = (id: string): string => (id.length > 14 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);
