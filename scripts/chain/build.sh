#!/usr/bin/env bash
# Build every Onair program to target/deploy/*.so.
# Each program is built on its own so the "cpi" feature that dependents turn on
# never strips another program's entrypoint (cargo feature unification).
set -euo pipefail
cd "$(dirname "$0")/../.."
progs=${*:-onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins}
for p in $progs; do
  echo "== $p"
  cargo build-sbf --manifest-path "programs/$p/Cargo.toml" --sbf-out-dir target/deploy 2>&1 | grep -E "^(error|warning: unused)|Finished" || true
  test -s "target/deploy/$p.so"
done
ls -la target/deploy/*.so
