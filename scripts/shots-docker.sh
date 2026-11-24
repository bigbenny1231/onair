#!/usr/bin/env bash
# Serve a built dist on :4173 and run scripts/shots.mjs inside the Playwright image (no browser on the host).
# Usage: scripts/shots-docker.sh <distDir> <outDir>
set -euo pipefail
DIST=${1:-dist}; OUT=${2:-review/shots}
cd "$(dirname "$0")/.."
npx vite preview --outDir "$DIST" --port 4173 --strictPort >/dev/null 2>&1 & SRV=$!
trap 'kill $SRV' EXIT; sleep 2
docker run --rm --network host --ipc=host -v "$PWD:/w" -w /w -e ROUTES -e ONLY -e WAIT -e FULL \
  mcr.microsoft.com/playwright:v1.65.1-noble node scripts/shots.mjs "$OUT"
