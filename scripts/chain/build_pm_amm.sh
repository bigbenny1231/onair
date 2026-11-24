#!/usr/bin/env bash
# Build the partner pm-AMM program (sparkfun-labs/pm-amm, program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y)
# from its public source at a pinned commit, plus the test-only Metaplex stand-in, into target/deploy.
# Run inside the toolchain image: scripts/chain/docker.sh './scripts/chain/build_pm_amm.sh'
set -euo pipefail
cd "$(dirname "$0")/../.."
PM_COMMIT=d5b407b6dbb83272e7dcd5b767270d5fd64786f1
SRC=target/vendor/pm-amm
[ -n "${SSL_CERT_FILE:-}" ] && export GIT_SSL_CAINFO="$SSL_CERT_FILE"
if [ ! -d "$SRC/.git" ]; then
  mkdir -p target/vendor
  git clone https://github.com/sparkfun-labs/pm-amm "$SRC"
fi
git -C "$SRC" fetch --depth 1 origin "$PM_COMMIT" 2>/dev/null || true
git -C "$SRC" checkout -q "$PM_COMMIT"
mkdir -p target/deploy
cargo build-sbf --manifest-path "$SRC/anchor/programs/pm_amm/Cargo.toml" --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished" || true
cargo build-sbf --manifest-path scripts/chain/mpl_noop/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished" || true
test -s target/deploy/pm_amm.so && test -s target/deploy/mpl_noop.so
cmp -s "$SRC/idl/pm_amm.json" idls/pm_amm.json || echo "warning: idls/pm_amm.json differs from pm-AMM $PM_COMMIT idl/pm_amm.json"
ls -la target/deploy/pm_amm.so target/deploy/mpl_noop.so
