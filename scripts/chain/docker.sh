#!/usr/bin/env bash
# Run a command inside the pinned Solana/Anchor toolchain image, with this checkout at /w.
# Usage: scripts/chain/docker.sh './scripts/chain/build.sh onair_calls'
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PROXY_ARGS=()
if [ -n "${HTTPS_PROXY:-}" ]; then
  PROXY_ARGS=(-e HTTPS_PROXY="$HTTPS_PROXY" -e https_proxy="$HTTPS_PROXY")
  [ -d /root/.ccr ] && PROXY_ARGS+=(-v /root/.ccr:/root/.ccr:ro -e SSL_CERT_FILE=/root/.ccr/ca-bundle.crt -e CARGO_HTTP_CAINFO=/root/.ccr/ca-bundle.crt)
fi
exec docker run --rm --network host -v "$ROOT":/w -v onair-cargo:/root/.cargo/registry "${PROXY_ARGS[@]}" \
  -w /w solanafoundation/anchor:v1.0.2 bash -lc "$*"
