/**
 * House rooms open a call every minute and few people call them, so onair_calls voids most rounds with void_reason NO_CALLERS (2)
 * (or NO_WINNERS (3) when nobody called the winning side). The house still posts a signed Verdict with the real side. The views attach
 * that side as `result` (with `voidReason`), keep `voided`, and count it in the stream's last-10 history. A true void shows no side.
 * The DB is an in-memory stand-in (as in test/api.test.ts).
 */
import { describe, expect, it } from "vitest";
import type { AccountRow, Db } from "../src/db.ts";
import { liveCall, voidResult, Views } from "../src/views.ts";

const STREAM = "Stream1111111111111111111111111111111111111";
const call = (i: number, data: Record<string, unknown>): AccountRow => ({
  address: `Call${i}`, program: "onair_calls", name: "Call", lamports: 1, slot: 1,
  data: { stream: STREAM, index: String(i), question_hash: "00".repeat(32), opened_at: "88", lock_at: "100", watch_starts_at: "103", watch_ends_at: "133", yes_pool: "0", no_pool: "0", outcome: 0, void_reason: 0, ...data },
});
const verdict = (subject: string, outcome: number, creator = "H"): AccountRow => ({ address: `V-${subject}-${creator}`, program: "onair_proof", name: "Verdict", lamports: 1, slot: 1, data: { subject, outcome, status: 2, creator } });

function fakeDb(rows: AccountRow[]) {
  const verdictQueries: unknown[][] = [];
  const db = {
    async accountsByName(name: string, where = "", params: unknown[] = []) {
      let out = rows.filter((r) => r.name === name);
      if (name === "Verdict") {
        verdictQueries.push(params);
        const want = params[0];
        out = out.filter((r) => (Array.isArray(want) ? want.includes(r.data.subject) : r.data.subject === want));
      }
      if (name === "Call") {
        out = out.filter((r) => r.data.stream === params[0]);
        if (/phase/.test(where)) out = out.filter((r) => Number(r.data.phase) === 2 || (Number(r.data.phase) === 3 && [2, 3].includes(Number(r.data.void_reason))));
        out = [...out].sort((a, b) => Number(b.data.index) - Number(a.data.index));
        const lim = Number(/LIMIT \$3/.test(where) ? params[1] : /LIMIT \$2/.test(where) ? params[1] : Infinity);
        if (/LIMIT 1\b/.test(where)) out = out.slice(0, 1);
        else if (Number.isFinite(lim)) out = out.slice(0, lim);
      }
      return out;
    },
    async account(address: string) { return rows.find((r) => r.address === address) ?? null; },
    async meta() { return new Map(); },
    async events() { return []; },
    async q() { return []; },
    async feedSig() { return null; },
  } as unknown as Db;
  return { db, verdictQueries };
}

describe("voidResult / liveCall", () => {
  it("a call voided for want of callers carries its verdict's side; a true void or a VOID verdict carries none", () => {
    expect(voidResult({ phase: 3, void_reason: 2 }, 2)).toEqual({ result: "NO", voidReason: "no_callers" });
    expect(voidResult({ phase: 3, void_reason: 3 }, 1)).toEqual({ result: "YES", voidReason: "no_winners" });
    expect(voidResult({ phase: 3, void_reason: 2 }, 3)).toBeNull(); // VOID verdict
    expect(voidResult({ phase: 3, void_reason: 2 }, undefined)).toBeNull(); // no verdict indexed
    for (const reason of [0, 1, 4, 5, 6]) expect(voidResult({ phase: 3, void_reason: reason }, 1)).toBeNull(); // verdict, no reveal, operator, stale, bad verdict
    expect(voidResult({ phase: 2, void_reason: 0, outcome: 1 }, 1)).toBeNull(); // settled: its own outcome says it
  });

  it("liveCall keeps voided and adds result and voidReason", () => {
    const c = liveCall(call(4, { phase: 3, outcome: 3, void_reason: 2 }), 0, "Q?", [], 0, 2);
    expect(c).toMatchObject({ voided: true, result: "NO", voidReason: "no_callers", status: "resolved" });
    expect(c.outcome).toBeUndefined();
    const t = liveCall(call(4, { phase: 3, outcome: 3, void_reason: 4 }), 0, "Q?", [], 0, 2);
    expect(t.voided).toBe(true);
    expect("result" in t).toBe(false);
  });
});

describe("Views", () => {
  const rows = [
    { address: STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "0", mode: 0, creator: "H", is_house: true, next_call: "6" } } as AccountRow,
    call(0, { phase: 2, outcome: 1 }),
    call(1, { phase: 3, outcome: 3, void_reason: 2 }), verdict("Call1", 2),
    call(2, { phase: 3, outcome: 3, void_reason: 4 }), verdict("Call2", 1), // operator void: no chip
    call(3, { phase: 3, outcome: 3, void_reason: 3 }), verdict("Call3", 1),
    call(4, { phase: 3, outcome: 3, void_reason: 2 }), verdict("Call4", 3), // VOID verdict: no chip
    call(5, { phase: 3, outcome: 3, void_reason: 2 }), verdict("Call5", 1),
  ];

  it("the current call gets its result, and the history holds every round with a side, oldest first", async () => {
    const { db } = fakeDb(rows);
    const c = await new Views(db).currentCall(STREAM, 0);
    expect(c).toMatchObject({ id: "Call5", voided: true, result: "YES", voidReason: "no_callers" });
    // Call5, Call3 (no winners: YES), Call1 (NO), Call0 (settled YES); Call4 (VOID verdict) and Call2 (operator) have no side
    expect(c!.history).toEqual(["YES", "NO", "YES", "YES"]);
  });

  it("call history looks the verdicts up in one batched query", async () => {
    const { db, verdictQueries } = fakeDb(rows);
    const list = await new Views(db).callHistory(STREAM, 50, 0);
    expect(list.map((c) => [c.id, c.result ?? null, c.voidReason ?? null])).toEqual([
      ["Call5", "YES", "no_callers"], ["Call4", null, null], ["Call3", "YES", "no_winners"], ["Call2", null, null], ["Call1", "NO", "no_callers"], ["Call0", null, null],
    ]);
    expect(verdictQueries).toHaveLength(1);
    expect(new Set(verdictQueries[0]![0] as string[])).toEqual(new Set(["Call5", "Call4", "Call3", "Call1"])); // only calls voided for want of callers
  });

  it("a single call gets its result too", async () => {
    const { db } = fakeDb(rows);
    expect(await new Views(db).call("Call1", 0)).toMatchObject({ voided: true, result: "NO", voidReason: "no_callers" });
    expect(await new Views(db).call("Call2", 0)).not.toHaveProperty("result");
  });

  it("only the stream creator's verdict counts: a Verdict another creator posted for the same call is ignored", async () => {
    const spoof = [rows[0]!, call(7, { phase: 3, outcome: 3, void_reason: 2 }), verdict("Call7", 1, "Mallory")];
    const c = await new Views(fakeDb(spoof).db).currentCall(STREAM, 0);
    expect(c).toMatchObject({ id: "Call7", voided: true });
    expect(c && "result" in c).toBe(false);
  });
});
