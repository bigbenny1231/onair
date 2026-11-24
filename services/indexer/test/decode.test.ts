/** Decoding recorded transactions (captured from the e2e run with RECORD_FIXTURES=1). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IdlCodec } from "../src/chain/idl-codec.ts";
import { IDLS, type OnairProgram } from "../src/chain/idls.ts";
import { decodeTransaction, parseEd25519, type RawTx } from "../src/decode.ts";
import { ed25519Instruction, settleMessage } from "../src/chain/onair-client.ts";

function load(name: string) {
  const f = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", `${name}.json`), "utf8")) as { programIds: Record<OnairProgram, string>; tx: RawTx };
  const codecs = new Map<string, IdlCodec>();
  const names = new Map<string, OnairProgram>();
  for (const [p, id] of Object.entries(f.programIds) as [OnairProgram, string][]) {
    codecs.set(id, new IdlCodec({ ...IDLS[p], address: id }));
    names.set(id, p);
  }
  return { ...decodeTransaction(f.tx, codecs, names), ids: f.programIds };
}

describe("transaction decoding (recorded)", () => {
  it("house settle: feed verdict and call settlement in one transaction, with the Ed25519 feed signature", () => {
    const d = load("house-settle");
    expect(d.failed).toBe(false);
    const names = d.events.map((e) => `${e.program}.${e.name}`);
    expect(names).toContain("onair_proof.VerdictSettled");
    expect(names).toContain("onair_calls.CallSettled");
    const vs = d.events.find((e) => e.name === "VerdictSettled")!;
    const cs = d.events.find((e) => e.name === "CallSettled")!;
    expect(vs.data.grade).toBe(2);
    expect(vs.data.outcome).toBe(1);
    expect(cs.data.call).toBe(vs.data.verdict_subject);
    expect(typeof cs.data.winning_pool).toBe("string"); // u64 kept exact as a decimal string
    expect(d.events.map((e) => e.seq)).toEqual(d.events.map((_e, i) => i));
    expect(d.feeds).toHaveLength(1);
    expect(d.feeds[0]!.subject).toBe(vs.data.verdict_subject);
    expect(d.feeds[0]!.message).toHaveLength(123 * 2);
    expect(d.feeds[0]!.feed_sig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  });

  it("AI verdict: AiVerdictPosted then VerdictSettled (grade M, provisional), no feed signature", () => {
    const d = load("ai-verdict");
    expect(d.events.map((e) => e.name)).toEqual(["AiVerdictPosted", "VerdictSettled"]);
    expect(d.events[0]!.data).toMatchObject({ ai_outcome: 2, models_agree: true, needs_panel: false });
    expect(d.events[1]!.data).toMatchObject({ grade: 3, status: 1, outcome: 2 });
    expect(d.feeds).toEqual([]);
  });

  it("place_call: CallPlaced with pools, attributed to onair_calls even when it CPIs into core", () => {
    const d = load("call-placed");
    const e = d.events.find((x) => x.name === "CallPlaced")!;
    expect(e.program).toBe("onair_calls");
    expect(e.data).toMatchObject({ side: 1, amount: "100000000", yes_pool: "100000000", no_pool: "0", session: false });
    expect(d.accountKeys).toContain(String(e.data.call));
  });

  it("a failed transaction yields no events", () => {
    const f = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "ai-verdict.json"), "utf8"));
    f.tx.meta.err = { InstructionError: [0, { Custom: 1 }] };
    const codecs = new Map([[f.programIds.onair_proof, new IdlCodec({ ...IDLS.onair_proof, address: f.programIds.onair_proof })]]);
    const d = decodeTransaction(f.tx, codecs, new Map([[f.programIds.onair_proof, "onair_proof" as OnairProgram]]));
    expect(d.failed).toBe(true);
    expect(d.events).toEqual([]);
  });

  it("parses the Ed25519 precompile layout it builds", () => {
    const pk = new Uint8Array(32).fill(7);
    const sig = new Uint8Array(64).fill(9);
    const msg = settleMessage("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ", 2, 0, "11111111111111111111111111111111", 1, new Uint8Array(32), 5n);
    const ix = ed25519Instruction(pk, sig, msg);
    const p = parseEd25519(ix.data as Uint8Array)!;
    expect([...p.publicKey]).toEqual([...pk]);
    expect([...p.signature]).toEqual([...sig]);
    expect([...p.message]).toEqual([...msg]);
    expect(parseEd25519(new Uint8Array(10))).toBeNull();
  });
});
