import { describe, expect, it } from "vitest";
import { applyTemplate, kindQuestion, LAUNCH_TEMPLATES, templateBlockReason } from "./launchTemplates";

describe("applyTemplate", () => {
  it("sets question, length and exposure together for each template", () => {
    const want: Record<string, [string, number]> = { call: ["30s", 1.5], seg: ["Segment", 3], ou: ["5m", 2], h2h: ["5m", 2], show: ["30s", 1.5], perp: ["Stream", 5], chal: ["Stream", 0.5], vote: ["Stream", 0.2] };
    for (const t of LAUNCH_TEMPLATES) {
      const d = applyTemplate(undefined, t.k, "Nova", "IRL");
      expect(d.t).toBe(t.k);
      expect([d.dur, d.exp]).toEqual(want[t.k]);
      expect(d.q.length).toBeGreaterThan(0);
    }
  });
  it("gives the 30-second call the kind question and every other template its own", () => {
    expect(applyTemplate(undefined, "call", "Nova", "IRL").q).toBe("Does Nova finish the dish in 30 s?");
    const qs = LAUNCH_TEMPLATES.map((t) => applyTemplate(undefined, t.k, "Nova", "IRL").q);
    expect(new Set(qs).size).toBe(qs.length);
  });
  it("never words a segment or a season as a 30-second question", () => {
    expect(applyTemplate(undefined, "seg", "Nova", "IRL").q).not.toMatch(/30 s/);
    expect(applyTemplate(undefined, "perp", "Nova", "IRL").q).not.toMatch(/30 s/);
  });
  it("changes the question per creator kind", () => {
    expect(applyTemplate(undefined, "call", "Ada", "Game show").q).toBe("Does the contestant answer in 10 s?");
    expect(applyTemplate(undefined, "call", "Ada", "Game stream").q).toBe("Does Ada win the next round?");
    expect(kindQuestion("Ada", "Game stream")).not.toBe(kindQuestion("Ada", "IRL"));
  });
  it("a picker click replaces an edited question", () => {
    const prev = { t: "call" as const, q: "My own words", dur: "30s" as const, exp: 1.5 };
    expect(applyTemplate(prev, "vote", "Nova", "IRL").q).not.toBe("My own words");
  });
});

describe("templateBlockReason", () => {
  it("asks for the Show Coin before coin templates", () => {
    expect(templateBlockReason("chal", { pack: true, bond: 1000 })).toBe("Launch your Show Coin first");
    expect(templateBlockReason("vote", { coin: "NOVA", pack: false, bond: 1000 })).toBeUndefined();
  });
  it("asks for a committed pack before the game show", () => {
    expect(templateBlockReason("show", { coin: "NOVA", pack: false, bond: 1000 })).toBe("Commit a Show pack first");
    expect(templateBlockReason("show", { pack: true, bond: 1000 })).toBeUndefined();
  });
  it("asks for a bond before anything else goes on air", () => {
    expect(templateBlockReason("call", { pack: false, bond: 0 })).toBe("Post your bond first");
    expect(templateBlockReason("call", { pack: false, bond: 1 })).toBeUndefined();
  });
  it("every template has a definition", () => {
    expect(LAUNCH_TEMPLATES.map((t) => t.k)).toEqual(["call", "seg", "ou", "h2h", "show", "perp", "chal", "vote"]);
  });
});
