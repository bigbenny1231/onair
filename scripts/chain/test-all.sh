#!/usr/bin/env bash
# Build whatever on-chain program is missing or older than its sources, then run every Rust test:
#   cargo test -p onair-math, and every LiteSVM suite in tests/litesvm/tests/*.rs (one by one).
# Fails on the first build error and reports every failing suite at the end (non-zero exit).
#
# Usage (host, from anywhere in the checkout):
#   scripts/chain/test-all.sh            # build what is needed, run everything
#   scripts/chain/test-all.sh calls e2e  # only these LiteSVM suites (onair-math still runs)
#   NO_BUILD=1 scripts/chain/test-all.sh # trust target/deploy as is
# SBF builds go through scripts/chain/docker.sh (the pinned toolchain image) unless cargo-build-sbf
# is on the host PATH. Host Rust runs the LiteSVM tests.
set -uo pipefail
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
DEPLOY=target/deploy
# Keep target/debug small on shared disks: no incremental cache, no debuginfo in test binaries.
export CARGO_INCREMENTAL=${CARGO_INCREMENTAL:-0}
export CARGO_PROFILE_DEV_DEBUG=${CARGO_PROFILE_DEV_DEBUG:-0}
export CARGO_PROFILE_TEST_DEBUG=${CARGO_PROFILE_TEST_DEBUG:-0}

sbf() {
  if command -v cargo-build-sbf >/dev/null 2>&1; then bash -c "$1"; else scripts/chain/docker.sh "$1"; fi
}

# A program is stale when its .so is missing or older than any source of it, of onair_math, or of a
# program it depends on by path.
deps_of() {
  local p=$1
  echo "programs/$p crates/onair_math"
  grep -o 'path = "\.\./[a-z_]*"' "programs/$p/Cargo.toml" 2>/dev/null | sed 's|path = "\.\./\(.*\)"|programs/\1|'
}
stale() {
  local so="$DEPLOY/$1.so"
  [ -s "$so" ] || return 0
  # shellcheck disable=SC2046
  [ -n "$(find $(deps_of "$1") -type f \( -name '*.rs' -o -name Cargo.toml \) -newer "$so" -print -quit)" ]
}

if [ -z "${NO_BUILD:-}" ]; then
  progs=()
  for p in onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins; do
    stale "$p" && progs+=("$p")
  done
  if [ ${#progs[@]} -gt 0 ]; then
    echo "== building ${progs[*]}"
    sbf "./scripts/chain/build.sh ${progs[*]}" || { echo "program build failed"; exit 1; }
  fi
  if [ ! -s "$DEPLOY/pm_amm.so" ] || [ ! -s "$DEPLOY/mpl_noop.so" ]; then
    echo "== building pm_amm + mpl_noop"
    rm -rf target/vendor/pm-amm/anchor/target   # a stale dep-info cache breaks the toolchain build
    sbf './scripts/chain/build_pm_amm.sh' || { echo "pm_amm build failed"; exit 1; }
  fi
  extra=()
  [ -s "$DEPLOY/dynamic_bonding_curve.so" ] || extra+=(dbc)
  [ -s "$DEPLOY/cp_amm.so" ] || extra+=(damm)
  [ -s "$DEPLOY/mock_grantee.so" ] && [ -z "$(find tests/litesvm/mock_grantee -name '*.rs' -newer "$DEPLOY/mock_grantee.so" -print -quit)" ] || extra+=(mock_grantee)
  if [ ${#extra[@]} -gt 0 ]; then
    echo "== building ${extra[*]}"
    rm -rf target/ext/dbc/target
    sbf "./scripts/chain/build-test-programs.sh ${extra[*]}" || { echo "test program build failed"; exit 1; }
  fi
fi

failed=()
summary=()
run() {
  local name=$1; shift
  local log="target/test-logs/${name//\//_}.log"
  mkdir -p target/test-logs
  echo "== $name (log: $log)"
  if "$@" >"$log" 2>&1; then
    local n
    n=$(grep -E '^test result: ok' "$log" | sed -E 's/.* ([0-9]+) passed.*/\1/' | awk '{s+=$1} END {print s+0}')
    summary+=("$name: ${n:-0} passed")
  else
    grep -E '^(test .* FAILED|failures:|---- |thread .* panicked|error(\[|:))' "$log" | head -40
    summary+=("$name: FAILED")
    failed+=("$name")
  fi
}

run onair-math cargo test -p onair-math
run onair-perps-unit cargo test -p onair-perps --lib
suites=${*:-$(ls tests/litesvm/tests/*.rs | xargs -n1 basename | sed 's/\.rs$//')}
for s in $suites; do
  run "litesvm/$s" cargo test -p onair-litesvm-tests --test "$s"
done

echo
printf '%s\n' "${summary[@]}"
if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "all suites passed"
