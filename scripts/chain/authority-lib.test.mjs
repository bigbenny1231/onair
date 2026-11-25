// node --test scripts/chain/authority-lib.test.mjs  (CI job scripts-chain)
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkNewAuthority, isAddress, parseProgramAuthority, planTransfer } from "./authority-lib.mjs";

const A = "7aEyu1PA6NpJyK2cxK3zT2tf2krn2VyEKWYddy6EVS1d";
const B = "7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79";
const SYSTEM = "11111111111111111111111111111111";

test("isAddress accepts 32 byte base58 and nothing else", () => {
  assert.ok(isAddress(A));
  assert.ok(isAddress(SYSTEM));
  for (const bad of ["", "abc", A + "1", "0OIl" + A.slice(4), "none", undefined, null, 5]) assert.equal(isAddress(bad), false, String(bad));
});

// The shape of `solana program show <id> --output json` (CliProgram, camelCase); authority is a plain string.
const show = (o = {}) => JSON.stringify({ programId: B, owner: "BPFLoaderUpgradeab1e11111111111111111111111", programdataAddress: A, authority: A, lastDeploySlot: 123, dataLen: 4096, lamports: 1000, ...o });

test("parseProgramAuthority reads the authority and fails closed on everything else", () => {
  assert.deepEqual(parseProgramAuthority(show()), { authority: A });
  for (const [what, text] of [
    ["not json", "Program Id: x"],
    ["array", "[]"],
    ["no field", JSON.stringify({ programId: B })],
    ["none (immutable)", show({ authority: "none" })],
    ["empty", show({ authority: "" })],
    ["a name", show({ authority: "multisig" })],
    ["a number", show({ authority: 5 })],
    ["null", show({ authority: null })],
    ["a short address", show({ authority: A.slice(0, 40) })],
  ]) assert.ok(parseProgramAuthority(text).error, what);
});

test("checkNewAuthority refuses the doubtful cases", () => {
  assert.deepEqual(checkNewAuthority({ next: B, current: A, programIds: [] }), []);
  assert.equal(checkNewAuthority({ next: "nope", current: A }).length, 1);
  assert.equal(checkNewAuthority({ next: SYSTEM, current: A }).length, 1);
  assert.equal(checkNewAuthority({ next: A, current: A }).length, 1);
  assert.equal(checkNewAuthority({ next: B, current: A, programIds: [B] }).length, 1);
  assert.equal(checkNewAuthority({ next: B, current: A, forbidden: [B] }).length, 1);
});

test("planTransfer marks each program pending, already done, or wrong", () => {
  const programs = [{ name: "p1", id: "i1" }, { name: "p2", id: "i2" }, { name: "p3", id: "i3" }, { name: "p4", id: "i4" }];
  const plan = planTransfer({ programs, current: A, next: B, shows: { p1: show({ authority: A }), p2: show({ authority: B }), p3: show({ authority: SYSTEM }), p4: "garbage" } });
  assert.deepEqual(plan.map((p) => [p.name, p.ok, p.state ?? p.why?.slice(0, 15)]), [["p1", true, "pending"], ["p2", true, "already"], ["p3", false, "authority is 11"], ["p4", false, "program show ou"]]);
});
