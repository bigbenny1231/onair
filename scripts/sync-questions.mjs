// Copies packages/onair-sdk/src/questions.ts (the one source of canonical Bridge question text) to apps/bridge/src/questions.ts.
//   node scripts/sync-questions.mjs
// The Bridge runs as plain Node and cannot import the SDK, so it keeps an identical copy; both packages' tests fail when they differ.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "packages/onair-sdk/src/questions.ts"), "utf8");
writeFileSync(join(root, "apps/bridge/src/questions.ts"), src);
console.log("apps/bridge/src/questions.ts updated");
