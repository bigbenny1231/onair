import { test } from "node:test";
import assert from "node:assert/strict";
import { budget, parseHeadroom, rent } from "./devnet-budget.mjs";

test("rent follows 6960 lamports per byte over (128 + len)", () => {
  assert.equal(rent(0), 128n * 6960n);
  assert.equal(rent(1000), 1128n * 6960n);
});
test("headroom scales max-len, and a bigger headroom costs more", () => {
  const sizes = { onair_core: 600_000, onair_calls: 800_000 };
  const a = budget(sizes, 100), b = budget(sizes, 125), c = budget(sizes, 150);
  assert.equal(a.rows[0].maxLen, 600_000n);
  assert.equal(b.rows[0].maxLen, 750_000n);
  assert.ok(a.permanent < b.permanent && b.permanent < c.permanent);
  assert.equal(b.peak, b.permanent + rent(37n + 800_000n));
});
test("the 5.4 MB of the 7 programs at 125% is about 38 SOL as the runbook says", () => {
  const sizes = Object.fromEntries(["a", "b", "c", "d", "e", "f", "g"].map((n) => [n, Math.round(5_400_000 / 7 / 1.25)]));
  const sol = Number(budget(sizes, 125).permanent) / 1e9;
  assert.ok(sol > 33 && sol < 40, String(sol));
});
test("rejects a headroom that is not an integer percent in 100..300", () => {
  for (const bad of ["99", "301", "1.5", "abc", "", -1]) assert.throws(() => parseHeadroom(bad), /headroom/);
  assert.equal(parseHeadroom("125"), 125);
});
