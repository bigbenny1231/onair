#!/usr/bin/env bash
# Build every Onair program to target/deploy/*.so.
# Each program is built on its own so the "cpi" feature that dependents turn on
# never strips another program's entrypoint (cargo feature unification).
#   SBF      the build command (default: cargo build-sbf). devnet-deploy and the programs check pass
#            "<cargo-build-sbf 4.6.0> --arch v3 --tools-version v1.58": devnet takes only SBPFv3 for a deploy or upgrade (SIMD-0500).
#   SBF_OUT  the output folder (default: target/deploy).
set -euo pipefail
cd "$(dirname "$0")/../.."
SBF=${SBF:-cargo build-sbf}
OUT=${SBF_OUT:-target/deploy}
progs=${*:-onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins}
for p in $progs; do
  echo "== $p"
  # shellcheck disable=SC2086
  $SBF --manifest-path "programs/$p/Cargo.toml" --sbf-out-dir "$OUT" 2>&1 | grep -E "^(error|warning: unused)|Finished" || true
  test -s "$OUT/$p.so"
done
ls -la "$OUT"/*.so
