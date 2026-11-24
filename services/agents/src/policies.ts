import { readFileSync } from "node:fs";
import type { Mode, VaultKind } from "./chain/adapter.js";
import type { VaultPolicy } from "./vaults/types.js";

/**
 * Default vault policies, per vault and mode. The quorum signs the real ones with set_policy;
 * AGENTS_POLICY_PATH points at a JSON file with the same shape (amounts as decimal strings).
 * Play amounts are PTS base units (6 decimals, 1 pt = 1,000,000); Real amounts are lamports of
 * devnet test SOL (9 decimals).
 */
const PTS = 1_000_000n;
const LAMPORTS = 1_000_000_000n;

const common = { maxMoveBps: 1000, minFreeBps: 2000, maxDrawdownBps: 1500, pauseOnDispute: true, maxSnapshotAgeS: 120, cooldownS: 600 };

function forMode(unit: bigint, realScale: boolean): Record<VaultKind, VaultPolicy> {
  // Real (devnet SOL) sizes are a tenth of Play sizes in SOL terms; devnet SOL is scarce.
  const u = (pts: bigint) => (realScale ? (pts * unit) / 1000n : pts * unit);
  return {
    sentinel: {
      ...common,
      sentinel: { seedPerSide: u(50n), maxSeedBpsOfFree: 200, maxOpenSeeds: 40, minSeedPerSide: u(10n), maxSeedPerSide: u(200n) },
    },
    oracle: { ...common, oracle: { targetDepth: u(5_000n), minSecondsToEnd: 900 } },
    tempo: { ...common, minFreeBps: 2500, tempo: { targetUtilBps: 5000, bandBps: 1500, capStep: u(500n) } },
    herald: { ...common, herald: { maxSpendPerMilestone: u(2_000n), minSweep: u(10n) } },
  };
}

export function defaultPolicies(): Record<Mode, Record<VaultKind, VaultPolicy>> {
  return { play: forMode(PTS, false), real: forMode(LAMPORTS, true) };
}

const BIGINT_KEYS = new Set([
  "seedPerSide",
  "minSeedPerSide",
  "maxSeedPerSide",
  "targetDepth",
  "capStep",
  "maxSpendPerMilestone",
  "minSweep",
]);

function revive(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(revive);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (BIGINT_KEYS.has(k)) {
        if (typeof x !== "string" || !/^[0-9]{1,20}$/.test(x)) throw new Error(`policy ${k} must be a decimal string`);
        out[k] = BigInt(x);
      } else out[k] = revive(x);
    }
    return out;
  }
  return v;
}

export function loadPolicies(path: string | undefined): Record<Mode, Record<VaultKind, VaultPolicy>> {
  const base = defaultPolicies();
  if (!path) return base;
  const file = revive(JSON.parse(readFileSync(path, "utf8"))) as Partial<Record<Mode, Partial<Record<VaultKind, VaultPolicy>>>>;
  for (const mode of ["play", "real"] as const) {
    for (const kind of ["sentinel", "oracle", "tempo", "herald"] as const) {
      const p = file[mode]?.[kind];
      if (p) base[mode][kind] = { ...base[mode][kind], ...p };
    }
  }
  return base;
}
