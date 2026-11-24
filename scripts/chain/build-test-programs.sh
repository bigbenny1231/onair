#!/usr/bin/env bash
# Build the partner and test-only programs the coins / vaults LiteSVM tests load, into target/deploy:
#   dynamic_bonding_curve.so  Meteora DBC built from its public source at a pinned commit
#   cp_amm.so                 Meteora DAMM v2 (where DBC pools migrate to), built from its public source at a pinned commit
#   mock_grantee.so           test-only grantee that CPIs quorum_vaults draw / repay
#   stub_dlp.so               test-only stand-in for the MagicBlock delegation + magic programs (P1-13 ER tests)
# Run inside the toolchain image: scripts/chain/docker.sh './scripts/chain/build-test-programs.sh'
set -euo pipefail
[ -n "${SSL_CERT_FILE:-}" ] && export GIT_SSL_CAINFO="$SSL_CERT_FILE"
cd "$(dirname "$0")/../.."
DBC_REPO=https://github.com/MeteoraAg/dynamic-bonding-curve.git
DBC_COMMIT=3bde880   # main on 2026-11-24 (program v0.2.3; IDL from @meteora-ag/dynamic-bonding-curve-sdk 2.0.0 matches)
DAMM_REPO=https://github.com/MeteoraAg/damm-v2.git
DAMM_COMMIT=8ea1d74d92ea843f0348d6875654ee7fbe765dc5   # main on 2026-11-19 (cp-amm v0.2.6)
what=${*:-dbc mock_grantee stub_dlp}
mkdir -p target/deploy target/ext
for w in $what; do
  case $w in
    dbc)
      if [ ! -d target/ext/dbc/.git ]; then git clone -q "$DBC_REPO" target/ext/dbc; fi
      (cd target/ext/dbc && git fetch -q --depth 50 origin main 2>/dev/null || true; git checkout -q "$DBC_COMMIT" && rm -f rust-toolchain.toml && git checkout -q -- . 2>/dev/null; rm -f rust-toolchain.toml)
      echo "== dynamic_bonding_curve @ $DBC_COMMIT"
      # "local" only relaxes the admin key check and adds extra asserts; pricing and migration logic are unchanged.
      cargo build-sbf --manifest-path target/ext/dbc/programs/dynamic-bonding-curve/Cargo.toml --features local \
        --sbf-out-dir target/deploy -- -j 2 2>&1 | grep -E "^error|Finished" || true
      test -s target/deploy/dynamic_bonding_curve.so ;;
    damm)
      if [ ! -d target/ext/damm/.git ]; then git clone -q "$DAMM_REPO" target/ext/damm; fi
      (cd target/ext/damm && git fetch -q origin "$DAMM_COMMIT" 2>/dev/null || git fetch -q origin main 2>/dev/null || true; git checkout -q "$DAMM_COMMIT" && rm -f rust-toolchain.toml)
      echo "== cp_amm @ $DAMM_COMMIT"
      # "local" only relaxes the admin key checks (config creation); swap, position and fee logic are unchanged.
      cargo build-sbf --manifest-path target/ext/damm/programs/cp-amm/Cargo.toml --features local \
        --sbf-out-dir target/deploy -- -j 2 2>&1 | grep -E "^error|Finished" || true
      test -s target/deploy/cp_amm.so ;;
    mock_grantee)
      echo "== mock_grantee"
      cargo build-sbf --manifest-path tests/litesvm/mock_grantee/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished" || true
      test -s target/deploy/mock_grantee.so ;;
    stub_dlp)
      echo "== stub_dlp"
      cargo build-sbf --manifest-path tests/litesvm/stub_dlp/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished" || true
      test -s target/deploy/stub_dlp.so ;;
  esac
done
ls -la target/deploy/*.so
