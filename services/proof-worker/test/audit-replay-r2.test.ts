// Round 2: the Studio replay guard survives torn writes and stays bounded.
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ReplayGuard } from "../src/studio.js";

const sig = (n: number) => n.toString(16).padStart(128, "0");
const dir = () => mkdtempSync(join(tmpdir(), "replay-"));

describe("ReplayGuard file", () => {
  it("a torn tail is cut on load, so the next append is not glued onto it and nothing used is lost", () => {
    const f = join(dir(), "replay.log");
    const now = Math.floor(Date.now() / 1000);
    const g = new ReplayGuard(300, f);
    expect(g.use(sig(1), now)).toBe(true);
    appendFileSync(f, `${sig(2)} 17`); // a crash mid-append: no newline
    const g2 = new ReplayGuard(300, f);
    expect(g2.repaired.tornBytes).toBeGreaterThan(0);
    expect(g2.use(sig(3), now)).toBe(true);
    const g3 = new ReplayGuard(300, f);
    expect(g3.use(sig(1), now)).toBe(false);
    expect(g3.use(sig(3), now)).toBe(false);
    expect(readFileSync(f, "utf8").split("\n").every((l) => l === "" || /^[0-9a-f]{128} \d+$/.test(l))).toBe(true);
  });

  it("the file stays bounded: it is compacted once it holds twice the live entries, and expired entries drop out", () => {
    const f = join(dir(), "replay.log");
    const now = Math.floor(Date.now() / 1000);
    const g = new ReplayGuard(300, f);
    // 2500 signatures used long ago (expired by the time of the next ones), then fresh ones
    for (let i = 0; i < 2500; i++) g.use(sig(i), now - 5000);
    for (let i = 3000; i < 3010; i++) g.use(sig(i), now);
    const lines = readFileSync(f, "utf8").split("\n").filter(Boolean).length;
    expect(lines).toBeLessThan(2500);
    // a reload keeps the fresh ones and not the expired
    const g2 = new ReplayGuard(300, f);
    expect(g2.use(sig(3005), now)).toBe(false);
    expect(g2.use(sig(5), now)).toBe(true);
  });

  it("a garbage line is skipped, a failed append refuses the request instead of accepting it", () => {
    const f = join(dir(), "replay.log");
    writeFileSync(f, `not a record\n${sig(7)} ${Math.floor(Date.now() / 1000)}\n`);
    const g = new ReplayGuard(300, f);
    expect(g.repaired.badLines).toBe(1);
    expect(g.use(sig(7), Math.floor(Date.now() / 1000))).toBe(false);
    const bad = new ReplayGuard(300, join(dir(), "nope", "x.log"));
    (bad as unknown as { file: string }).file = join(dir(), "missing-dir", "x.log");
    expect(() => bad.use(sig(9), 1)).toThrow();
  });
});
