#!/usr/bin/env node
// Reads `solana program show <id> --output json` on stdin and prints the upgrade authority; exits 1 (printing why on stderr)
// when it cannot be read as an address. Used by the devnet workflows instead of `jq -r .authority // empty` (P5-12e).
import { readFileSync } from "node:fs";
import { parseProgramAuthority } from "./authority-lib.mjs";
const r = parseProgramAuthority(readFileSync(0, "utf8"));
if (r.error) { console.error(`program-authority: ${r.error}`); process.exit(1); }
console.log(r.authority);
