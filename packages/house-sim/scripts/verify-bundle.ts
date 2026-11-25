/**
 * Verify replay bundles from the command line.
 * Usage: node scripts/verify-bundle.ts <bundle.json>... [--feed-key <hex>] [--local-test-chain <seed>]
 * Prints the trust label (deterministic, gateway-attested, operator-trusted). --local-test-chain accepts bundles from a runner started with BEACON_MODE=local (LOCAL TEST BEACON, not drand).
 */
import { readFileSync } from "node:fs";
import { LocalTestBeacon } from "../src/drand-local.ts";
import { QUICKNET } from "../src/drand.ts";
import { UciClient } from "../src/chess/uci.ts";
import { verify } from "../src/verify.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { nodeStockfishTransport } from "../node/index.ts";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const feedKey = opt("--feed-key");
const localSeed = opt("--local-test-chain");
const chains = localSeed ? [QUICKNET, new LocalTestBeacon(localSeed).chain] : [QUICKNET];
let engine: UciClient | null = null;
let bad = 0;
for (const file of args) {
  const bundle = JSON.parse(readFileSync(file, "utf8")) as ReplayBundle;
  if (bundle.channel === "engine-room" && !engine) engine = new UciClient(nodeStockfishTransport());
  const r = await verify(bundle, { chains, ...(feedKey ? { expectedFeedKey: feedKey } : {}), ...(engine ? { engine } : {}) });
  const fails = r.checks.filter((c) => !c.ok);
  console.log(`${r.ok ? "OK  " : "FAIL"} ${bundle.channel} #${bundle.windowId} outcome ${r.outcome} trust ${r.trust} (${r.checks.length} checks)${fails.length ? ": " + fails.map((f) => f.name + (f.detail ? ` [${f.detail}]` : "")).join("; ") : ""}`);
  if (!r.ok) bad += 1;
}
engine?.terminate();
process.exit(bad ? 1 : 0);
