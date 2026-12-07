/**
 * Live on devnet every house round nobody called read "VOID · Refund · Every stake refunded in full", so the product looked broken. A round
 * voided only for want of callers (or of winners) shows its real result, with the refund said plainly; a true void keeps the VOID look.
 */
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { LiveCall } from "@/data/types";
import { LiveCallGraphic, phaseLine } from "@/components/broadcast";
import { CallPanel } from "./CallPanel";
import { refundNote, shownResult, shortCallId } from "@/lib/callResult";

// Server render: the store hooks read their client snapshot, which renderToString does not have.
vi.mock("@/data", async (orig) => ({ ...(await orig<typeof import("@/data")>()), useWallet: () => ({ positions: [] }), useHouseOnline: () => true, useHouseWatch: () => undefined, useCatalogVersion: () => 0 }));

const T = 1_800_000_000_000;
const base: LiveCall = { id: "#48213", streamId: "botball", question: "Red scores in the next 30 s?", opensAt: T, closesAt: T + 20_000, lockAt: T + 20_000, watchAt: T + 23_000, watchEndsAt: T + 53_000, yesPool: 0, noPool: 0, status: "resolved", voided: true, history: [] };
const noCallers: LiveCall = { ...base, result: "NO", voidReason: "no_callers" };
const noWinners: LiveCall = { ...base, result: "YES", voidReason: "no_winners" };
const html = (el: ReturnType<typeof createElement>) => renderToString(el).replace(/<!-- -->/g, "");

describe("the result of a round nobody called", () => {
  it("helpers: the side and the line under it; a true void has no side", () => {
    expect(shownResult(noCallers)).toBe("NO");
    expect(shownResult(noWinners)).toBe("YES");
    expect(shownResult(base)).toBeUndefined();
    expect(shownResult({ ...base, voided: false, outcome: "YES" })).toBe("YES");
    // a result without a reason (never sent by the data layer) is not trusted as one
    expect(shownResult({ ...base, result: "YES" })).toBeUndefined();
    expect(refundNote(noCallers)).toBe("No calls this round · nothing at stake");
    expect(refundNote(noWinners)).toBe("Nobody called it · stakes refunded");
    expect(shortCallId("7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk")).toBe("7Jug…5bSk");
    expect(shortCallId("#48213")).toBe("#48213");
  });

  it("tiles and feeds: one line", () => {
    expect(phaseLine(noCallers)).toBe("Result: NO · no calls");
    expect(phaseLine(noWinners)).toBe("Result: YES · stakes refunded");
    expect(phaseLine(base)).toBe("Void · stakes refunded");
  });

  it("the broadcast graphic: RESULT and the side, with the refund in place of the odds", () => {
    const g = html(createElement(LiveCallGraphic, { call: noCallers }));
    expect(g).toContain("RESULT");
    expect(g).toContain("NO");
    expect(g).toContain("No calls this round · nothing at stake");
    expect(g).not.toContain("VOID");
    expect(g).not.toContain("Refund<");
    const v = html(createElement(LiveCallGraphic, { call: base }));
    expect(v).toContain("VOID");
    expect(v).toContain("Refund");
  });

  it("the call panel: the stamp shows the side and the note; a true void keeps its card", () => {
    const p = html(createElement(CallPanel, { call: noCallers, streamId: "botball" }));
    expect(p).toContain("No calls");
    expect(p).toContain("Result · #48213");
    expect(p).toContain("No calls this round · nothing at stake");
    expect(p).not.toContain("Every stake refunded in full");
    const w = html(createElement(CallPanel, { call: noWinners, streamId: "botball" }));
    expect(w).toContain("Refunded");
    expect(w).toContain("Nobody called it · stakes refunded");
    const v = html(createElement(CallPanel, { call: base, streamId: "botball" }));
    expect(v).toContain("Void · #48213");
    expect(v).toContain("Every stake refunded in full");
  });

  it("an open call shows no stamp at all", () => {
    const p = html(createElement(CallPanel, { call: { ...noCallers, status: "open", voided: false, result: undefined, voidReason: undefined }, streamId: "botball" }));
    expect(p).not.toContain("Result ·");
    expect(p).not.toContain("Every stake refunded in full");
  });
});
