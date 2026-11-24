/** Regenerate tests/litesvm/fixtures/bridge_vectors.json (see scripts/vectors.ts). */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { buildVectors, vectorsJson, VECTORS_PATH } from "./vectors.ts";

const v = await buildVectors();
mkdirSync(dirname(fileURLToPath(VECTORS_PATH)), { recursive: true });
writeFileSync(VECTORS_PATH, vectorsJson(v));
console.log(`wrote ${v.vectors.length} vectors to ${fileURLToPath(VECTORS_PATH)}`);
for (const x of v.vectors) console.log(`  ${x.name}: mode ${x.mode} outcome ${x.outcome}`);
