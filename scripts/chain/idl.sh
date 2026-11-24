#!/usr/bin/env bash
# Generate the Anchor IDL JSON for every Onair program into idls/<program>.json.
# Run inside the toolchain image: scripts/chain/docker.sh './scripts/chain/idl.sh [program ...]'
# Uses the image's anchor-cli (`anchor idl build`, the idl-build feature path) with its own target dir
# so it never clobbers the host's LiteSVM build in target/debug.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$(pwd)
export CARGO_TARGET_DIR="$ROOT/target/idl-build"
progs=${*:-onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins}
mkdir -p idls "$CARGO_TARGET_DIR"
for p in $progs; do
  echo "== idl $p"
  (cd "programs/$p" && anchor idl build -p "$p" -o "$ROOT/idls/$p.json" >/dev/null 2>"$CARGO_TARGET_DIR/$p.idl.log") \
    || { tail -30 "$CARGO_TARGET_DIR/$p.idl.log"; exit 1; }
  python3 - "$ROOT/idls/$p.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print(f"   {d['metadata']['name']} {d['address']}: {len(d['instructions'])} instructions, "
      f"{len(d.get('accounts', []))} accounts, {len(d.get('events', []))} events, {len(d.get('errors', []))} errors")
PY
done
# The idl-build target dir is ~2 GB; drop it unless asked to keep it for faster reruns.
[ -n "${KEEP_IDL_BUILD:-}" ] || rm -rf "$CARGO_TARGET_DIR"
