#!/usr/bin/env bash
# Install node_modules in every package, in dependency order (the SDK and house-sim first, since
# the app and services import them by path). Safe to re-run.
#   scripts/dev/install-all.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
for dir in packages/house-sim packages/onair-sdk . services/ai-gateway services/agents services/house-runner \
           services/indexer services/proof-worker services/relay apps/bridge; do
  [ -f "$ROOT/$dir/package.json" ] || continue
  echo "== npm install in $dir"
  (cd "$ROOT/$dir" && npm install --no-audit --no-fund)
done
echo "all packages installed"
