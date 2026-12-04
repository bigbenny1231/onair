/** The devnet top-up plan (src/devnet/top-up.ts): partial, highest priority first, never below the deployer's reserve. */
import { describe, expect, it } from "vitest";
import { DEFAULT_TARGETS, LAMPORTS, MIN_TRANSFER, mergeTargets, parseTargets, planTopUp, targetsFromBootstrap, TX_FEE, type Target } from "../src/devnet/top-up.ts";

const A = (c: string) => c.repeat(32).slice(0, 32).replace(/0|O|I|l/g, "1");
const KEEPER = A("K"), SETTLER = A("S"), SCREEN = A("C"), VERDICT = A("V"), FAUCET = A("F");
const S = (n: number) => BigInt(Math.round(n * 1e9));
const t = (label: string, address: string, sol: number): Target => ({ label, address, lamports: S(sol) });
const targets = [t("keeper", KEEPER, 10), t("settler", SETTLER, 1), t("screening", SCREEN, 0.5), t("verdict", VERDICT, 0.5), t("faucet", FAUCET, 6)];

describe("planTopUp", () => {
  it("tops every wallet up fully when the deployer has enough", () => {
    const plan = planTopUp(targets, new Map([[KEEPER, S(4)], [SETTLER, S(1.5)]]), S(30), S(3));
    expect(plan.map((p) => [p.label, p.status, p.amount])).toEqual([
      ["keeper", "ok", S(6)], ["settler", "full", 0n], ["screening", "ok", S(0.5)], ["verdict", "ok", S(0.5)], ["faucet", "ok", S(6)],
    ]);
  });

  it("a short deployer funds in priority order: the keeper as far as it goes, then nothing below the reserve", () => {
    // 3 SOL reserve, 5 SOL on the deployer: 2 SOL (less one fee) can go out, all to the keeper, which needs 6.
    const plan = planTopUp(targets, new Map([[KEEPER, S(4)]]), S(5), S(3));
    expect(plan[0]).toMatchObject({ label: "keeper", status: "partial", amount: S(2) - TX_FEE });
    expect(plan.slice(1).map((p) => p.status)).toEqual(["skipped", "skipped", "skipped", "skipped"]);
    const spent = plan.reduce((n, p) => n + p.amount + (p.amount > 0n ? TX_FEE : 0n), 0n);
    expect(S(5) - spent).toBe(S(3));
  });

  it("spills the rest to the next wallets after the keeper is full, partially at the end", () => {
    // keeper needs 1, settler 1, screening 0.5, verdict 0.5, faucet 6; 4 SOL above the reserve
    const plan = planTopUp(targets, new Map([[KEEPER, S(9)], [SETTLER, 0n], [FAUCET, 0n]]), S(7), S(3));
    expect(plan.map((p) => p.status)).toEqual(["ok", "ok", "ok", "ok", "partial"]);
    expect(plan[4]!.amount).toBe(S(1) - 5n * TX_FEE);
  });

  it("sends no dust: a remainder under the rent-exempt minimum is skipped, not sent", () => {
    const plan = planTopUp([t("screening", SCREEN, 0.5)], new Map(), S(3) + MIN_TRANSFER - 1n + TX_FEE, S(3));
    expect(plan[0]).toMatchObject({ status: "skipped", amount: 0n });
  });

  it("a deployer already below its reserve sends nothing", () => {
    const plan = planTopUp(targets, new Map(), S(2), S(3));
    expect(plan.every((p) => p.status === "skipped" && p.amount === 0n)).toBe(true);
  });

  it("two roles on one wallet are topped up once, to the higher target, at the first role's place", () => {
    // the screening key doubles as the verdict key and the settler as the faucet (a larger target further down the list)
    const shared = [t("keeper", KEEPER, 10), t("settler", SETTLER, 1), t("screening", SCREEN, 0.5), t("verdict", SCREEN, 0.5), t("faucet", SETTLER, 6)];
    const plan = planTopUp(shared, new Map([[KEEPER, S(10)], [SETTLER, S(0.5)], [SCREEN, 0n]]), S(30), S(3));
    expect(plan.map((p) => [p.label, p.address, p.lamports, p.amount, p.status])).toEqual([
      ["keeper", KEEPER, S(10), 0n, "full"],
      ["settler+faucet", SETTLER, S(6), S(5.5), "ok"],
      ["screening+verdict", SCREEN, S(0.5), S(0.5), "ok"],
    ]);
    // one send per wallet: the wallet never ends above its own (higher) target
    expect(new Set(plan.map((p) => p.address)).size).toBe(plan.length);
    expect(mergeTargets(targets)).toEqual(targets);
  });

  it("a re-run after a full top-up sends nothing", () => {
    const first = planTopUp(targets, new Map(), S(100), S(3));
    const after = new Map(first.map((p) => [p.address, p.have + p.amount]));
    expect(planTopUp(targets, after, S(100) - S(18), S(3)).every((p) => p.status === "full")).toBe(true);
  });
});

describe("targets", () => {
  const bootstrap = { keeper: KEEPER, settler: SETTLER, screening: SCREEN, verdictKey: VERDICT };
  it("defaults from devnet/bootstrap.json: keeper 10 SOL first, then settler, screening and verdict; the faucet only with its address", () => {
    expect(targetsFromBootstrap(bootstrap).map((x) => [x.label, x.lamports])).toEqual([["keeper", 10n * LAMPORTS], ["settler", LAMPORTS], ["screening", S(0.5)], ["verdict", S(0.5)]]);
    const withFaucet = targetsFromBootstrap(bootstrap, { faucet: FAUCET, keeperSol: 7 });
    expect(withFaucet.map((x) => x.label)).toEqual(DEFAULT_TARGETS.map((d) => d.label));
    expect(withFaucet[0]!.lamports).toBe(7n * LAMPORTS);
  });
  it("refuses a missing service address, a bad address and a target above 10 SOL", () => {
    expect(() => targetsFromBootstrap({ ...bootstrap, verdictKey: undefined })).toThrow(/verdict/);
    expect(() => targetsFromBootstrap(bootstrap, { faucet: "not-an-address" })).toThrow(/faucet/);
    expect(() => targetsFromBootstrap(bootstrap, { keeperSol: 11 })).toThrow(/keeper/);
    expect(() => parseTargets(JSON.stringify({ keeper: [KEEPER, 0] }))).toThrow(/keeper/);
  });
  it("JSON targets keep their order as the priority", () => {
    expect(parseTargets(JSON.stringify({ faucet: [FAUCET, 6], keeper: [KEEPER, 10] })).map((x) => x.label)).toEqual(["faucet", "keeper"]);
  });
});
