/**
 * Audit verify-web (OFFWEB-1..19). Each test asserts the CORRECT behaviour and so FAILS on b877d9a.
 * Math expectations are computed from the Rust source of truth (crates/onair_math, programs/onair_proof).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { disputeBond, maxLeverage, perpQuote, payoutMultiplier } from "./math";
import { solanaHouse } from "./solana/house";

const root = path.resolve(import.meta.dirname, "../..");
const src = (p: string) => readFileSync(path.join(root, p), "utf8");

/** Port of onair_math::perps::max_leverage_at (ppm integer math, floor). 1c = 10_000 ppm. */
function rustMaxLev(markCents: number): number {
  const m = markCents * 10_000, d = Math.min(m, 1_000_000 - m);
  if (d < 20_000) return 0;
  const lev = d < 150_000 ? 1 + Math.floor(((d - 20_000) * 4) / 130_000) : 5 + Math.floor(((d - 150_000) * 15) / 350_000);
  return Math.min(lev, 20);
}
/** onair_math::calls::payout in plain numbers: stake is INSIDE the winning pool. */
const rustPayout = (stake: number, win: number, lose: number) => stake + (stake * lose * 0.98) / win;

describe("OFFWEB-1 maxLeverage vs max_leverage_at", () => {
  it("matches the Rust curve for every cent 2..98", () => {
    const bad: string[] = [];
    for (let c = 2; c <= 98; c++) { const want = rustMaxLev(c), got = maxLeverage(c, false); if (got !== want) bad.push(`${c}c ts=${got} rust=${want}`); }
    expect(bad).toEqual([]);
  });
  it("reaches 20x at 50c and refuses (0) below 2c", () => {
    expect(maxLeverage(50, false)).toBe(20);
    expect(maxLeverage(1, false)).toBe(0);
  });
});

describe("OFFWEB-2 perp maxGain ceiling", () => {
  it("long 90c lev3 1 SOL: min(3, 3*0.10/0.90)=0.3333", () => {
    const q = perpQuote({ yesMark: 90, side: "LONG", collateral: 1, lev: 3, moment: false, borrowPerHour: 0 });
    expect(q.maxGain).toBeCloseTo(1 * 3 * 0.1 / 0.9, 4);
  });
  it("short at 10c yes (NO side 90c) mirrors it", () => {
    const q = perpQuote({ yesMark: 10, side: "SHORT", collateral: 1, lev: 3, moment: false, borrowPerHour: 0 });
    expect(q.maxGain).toBeCloseTo(1 / 3, 4);
  });
});

describe("OFFWEB-3 call preview includes own stake in winning pool", () => {
  it("Rust golden: stake 1, pools .1/.1 pays 1.089, not 1.98", () => {
    expect(rustPayout(1, 1.1, 0.1)).toBeCloseTo(1.089, 3);
    // what the sheet computes today: amt * payoutMultiplier(current pools)
    expect(1 * payoutMultiplier(0.1, 0.1, "YES")).toBeCloseTo(1.089, 3);
  });
  it("sheet previews with the stake added to the chosen side", () => {
    const s = src("src/components/flows/CallSheet.tsx");
    expect(s).not.toMatch(/money\(amt \* mult, mode\)/);
  });
});

describe("OFFWEB-4 dispute bond units", () => {
  it("clamp(10% pot, 0.05, 0.5) SOL-equivalent (onair_proof dispute_bond, unit 1e7 lamports)", () => {
    expect(disputeBond(0)).toBeCloseTo(0.05, 6);
    expect(disputeBond(3)).toBeCloseTo(0.3, 6);
    expect(disputeBond(100)).toBeCloseTo(0.5, 6);
  });
  it("Resolvers copy and dispute toast do not claim 5..50 SOL", () => {
    expect(src("src/routes/Resolvers.tsx")).not.toMatch(/min 5, max 50 SOL/);
    expect(src("src/components/flows/Sheets.tsx")).not.toMatch(/Bond \$\{fmt\(d\.bond, 1\)\} SOL/);
  });
});

describe("OFFWEB-5 coin pricing routed through api (not mock services)", () => {
  it("coinPx / coinPxLabel / costForTokens use api.coins", () => {
    const s = src("src/data/index.ts");
    expect(s).not.toMatch(/services\.coins\.(price|quote)/);
  });
});

describe("OFFWEB-6 swaps carry a slippage bound", () => {
  it("sdkPort passes minOut to market and coin swaps", () => {
    const s = src("src/data/solana/sdkPort.ts");
    for (const fn of ["marketBuyIxs", "marketSellIxs", "coinBuyIxs", "coinSellIxs"]) {
      const line = s.split("\n").find((l) => l.includes(`actions.trade.${fn}`))!;
      expect(line, fn).toMatch(/minOut/);
    }
  });
});

describe("OFFWEB-7 proof sheet invents YES", () => {
  it("no `?? \"YES\"` fallback for an unresolved proof", () => {
    expect(src("src/data/mock/index.ts")).not.toMatch(/c\.outcome \?\? "YES"/);
    expect(src("src/data/solana/services.ts")).not.toMatch(/live\?\.outcome \?\? "YES"/);
  });
});

describe("OFFWEB-8 unconditional proof copy", () => {
  it("Home proof band does not hard-code a fake settled feed / on-chain claim", () => {
    const s = src("src/routes/Home.tsx");
    expect(s).not.toMatch(/const FEED = \[\["#48211"/);
  });
  it("StreamRoom 'Stream verified' is gated on real proof state", () => {
    expect(src("src/routes/StreamRoom.tsx")).not.toMatch(/Stream verified\. Proof of Moment commits a frame hash every 2 seconds/);
  });
});

describe("OFFWEB-9 fixture data in solana mode", () => {
  it("PerpDetail does not chart the fixture series / OI / borrow constants", () => {
    const s = src("src/routes/Markets.tsx");
    expect(s).not.toMatch(/p\.series\.slice/);
  });
});

describe("OFFWEB-10 relay-less house falls back to the mock sim", () => {
  it("solanaHouse without a feed emits no base ticks", () => {
    const base: any = { subscribeTicks: vi.fn((_id: string, cb: (t: unknown) => void) => { cb({ fake: true }); return () => {}; }), subscribeCoaches: vi.fn(() => () => {}), coaches: vi.fn(() => []) };
    const h = solanaHouse({ base, port: {} as any, indexer: {} as any, cluster: "localnet", resolve: () => undefined });
    const got: unknown[] = [];
    h.subscribeTicks("botball", (t) => got.push(t));
    expect(got).toEqual([]);
  });
});

describe("OFFWEB-11 fake viewer jitter", () => {
  it("OnAirBug does not floor/jitter viewers", () => {
    expect(src("src/components/broadcast/index.tsx")).not.toMatch(/Math\.max\(100, x \+/);
  });
});

describe("OFFWEB-12 pool unit label", () => {
  it("CallPanel and broadcast pool readouts are mode aware", () => {
    expect(src("src/components/flows/CallPanel.tsx")).not.toMatch(/compact\(call\.yesPool \* 100\)\} pts/);
    expect(src("src/components/broadcast/index.tsx")).not.toMatch(/compact\(\(call\.yesPool \+ call\.noPool\) \* 100\) pts/);
  });
});

describe("OFFWEB-13 Enter confirms stake without hold", () => {
  it("global Enter hotkey ignores buttons/links or CallSheet does not bind it", () => {
    const hooks = src("src/hooks/index.ts"), sheet = src("src/components/flows/CallSheet.tsx");
    expect(/BUTTON/.test(hooks) || !/useHotkeys\(\{ enter:/.test(sheet)).toBe(true);
  });
});

describe("OFFWEB-14 coin buy error handling", () => {
  it("api.coins.buy is awaited inside try/catch", () => {
    expect(src("src/components/coins/sheet.tsx")).toMatch(/onConfirm=\{async \(\) => \{[^\n]*\btry\b[^\n]*api\.coins\.buy/);
  });
});

describe("OFFWEB-15 proof sheet snapshot", () => {
  it("proof sheet re-polls instead of caching forever", () => {
    expect(src("src/components/flows/Sheets.tsx")).not.toMatch(/const \[bucket\] = useState\(\(\) => Math\.floor\(Date\.now\(\) \/ 4000\)\)/);
  });
});

describe("OFFWEB-16 dead copy-link / follow / challenge", () => {
  it("no placeholder domain, no fake 'Link copied', Fund-a-challenge has a handler", () => {
    expect(src("src/components/flows/Moment.tsx")).not.toMatch(/onair\.example/);
    expect(src("src/routes/Live.tsx")).not.toMatch(/title: "Link copied", body: "Demo/);
    expect(src("src/routes/StreamRoom.tsx")).not.toMatch(/<Button variant="secondary" className="w-full"><Icon name="gift" size=\{15\} \/>Fund a challenge/);
  });
});

describe("OFFWEB-17 mock bundled in solana build", () => {
  it("data/index.ts imports the mock only dynamically", () => {
    expect(src("src/data/index.ts")).not.toMatch(/^import \{ services \} from "\.\/mock";/m);
  });
});

describe("OFFWEB-18 hard-coded devnet copy", () => {
  it("Real-mode strings derive from the cluster", () => {
    for (const f of ["src/components/flows/Sheets.tsx", "src/components/coins/sheet.tsx", "src/components/flows/CallPanel.tsx", "src/routes/Live.tsx"])
      expect(src(f), f).not.toMatch(/devnet test SOL, no value/);
  });
});

describe("OFFWEB-19 unknown route params", () => {
  it("no silent fallback to the first market / coin / stream", () => {
    expect(src("src/routes/Markets.tsx")).not.toMatch(/\?\? perps\[0\]/);
    expect(src("src/routes/Coins.tsx")).not.toMatch(/\?\? coins\[0\]/);
    expect(src("src/routes/StreamRoom.tsx")).not.toMatch(/\?\? streams\[0\]/);
  });
});

describe("Room page display units and odds strip", () => {
  it("the bond card shows the mode's unit (pts in Play), not a hardcoded SOL label", () => {
    const s = src("src/routes/StreamRoom.tsx");
    expect(s).not.toMatch(/<Ticker value=\{c\.bond\}/);
    expect(s).toMatch(/toUnit\(c\.bond, mode\)/);
    expect(s).toMatch(/money\(toUnit\(c\.exposureCap, mode\), mode\)/);
  });
  it("each room's odds strip lists only that room's perps", () => {
    expect(src("src/routes/StreamRoom.tsx")).toMatch(/perpL\.filter\(\(p\) => p\.streamId === s\.id\)/);
  });
});
