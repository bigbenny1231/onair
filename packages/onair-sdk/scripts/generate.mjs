// Generates one @solana/kit client per program from the Anchor IDLs in ../../idls with Codama.
// Run: npm run generate (from packages/onair-sdk). Output: src/generated/<program>/ (committed).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFromRoot } from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const idls = resolve(pkg, "../../idls");
const programs = {
  core: "onair_core", calls: "onair_calls", proof: "onair_proof", markets: "onair_markets",
  perps: "onair_perps", coins: "onair_coins", vaults: "quorum_vaults", pmAmm: "pm_amm_cpi", dbc: "dbc",
};
/** Keep only what Onair calls on a partner program (and the types those reach). */
const keep = { dbc: { instructions: ["swap"], accounts: ["VirtualPool", "PoolConfig"], events: [] } };
function trim(idl, k) {
  const out = { ...idl, instructions: idl.instructions.filter((i) => k.instructions.includes(i.name)), accounts: (idl.accounts ?? []).filter((a) => k.accounts.includes(a.name)), events: (idl.events ?? []).filter((e) => k.events.includes(e.name)) };
  const byName = new Map((idl.types ?? []).map((t) => [t.name, t]));
  const need = new Set();
  const walk = (x) => { if (!x || typeof x !== "object") return; if (x.defined) { const n = typeof x.defined === "string" ? x.defined : x.defined.name; if (!need.has(n)) { need.add(n); walk(byName.get(n)); } } for (const v of Object.values(x)) walk(v); };
  walk(out.instructions); out.accounts.forEach((a) => { need.add(a.name); walk(byName.get(a.name)); }); out.events.forEach((e) => { need.add(e.name); walk(byName.get(e.name)); });
  out.types = (idl.types ?? []).filter((t) => need.has(t.name));
  return out;
}
for (const [dir, file] of Object.entries(programs)) {
  let idl = JSON.parse(readFileSync(join(idls, `${file}.json`), "utf8"));
  if (keep[dir]) idl = trim(idl, keep[dir]);
  // A seed that reads another account's data (e.g. perp_market.next_position_id) cannot be resolved by
  // Codama; drop that PDA hint so the account becomes an explicit input (src/pda.ts derives it).
  for (const ix of idl.instructions) for (const a of ix.accounts ?? []) {
    const paths = (a.pda?.seeds ?? []).filter((sd) => sd.kind === "account").map((sd) => String(sd.path));
    if (paths.some((p, i) => p.includes(".") || paths.indexOf(p) !== i)) delete a.pda;
  }
  const codama = createFromRoot(rootNodeFromAnchor(idl));
  await codama.accept(renderVisitor(pkg, { generatedFolder: `src/generated/${dir}`, syncPackageJson: false, formatCode: true, kitImportStrategy: "preferRoot" }));
  console.log("generated", dir);
}
