#!/usr/bin/env bash
# Hands the upgrade authority of the 7 Onair programs from the hot deployer key to a multisig address (P5-11, PROGRAMS-CROSS-9).
# One-way: the deployer can no longer upgrade (or fix a wrong address) afterwards. Order matters: the init instructions are gated
# on the upgrade authority, so devnet-bootstrap must have run first (this script refuses until core's config account exists).
#
#   scripts/chain/set-authority.sh --new-authority <multisig address> [--execute]
#
# Without --execute it only prints the plan and checks every program (a dry run, changes nothing, needs no key).
# Environment / options:
#   --pubkeys <file>      program ids (default devnet/pubkeys.json)
#   --bootstrap <file>    devnet/bootstrap.json written by devnet-bootstrap (default devnet/bootstrap.json)
#   --rpc <url>           default https://api.devnet.solana.com
#   --keypair <file>      the CURRENT authority's keypair file (required with --execute; never read by this script, only handed to solana)
#   --read-keypair <file> a THROWAWAY keypair file for the read-only checks of a dry run: the solana CLI (3.1) refuses `program show`
#                         without any signer. Make one with `solana-keygen new --no-bip39-passphrase -o ro.json`; never fund it.
#   SOLANA                the solana command (default `solana`); e.g. SOLANA='docker run --rm --network host -v /k:/k solana-image solana'
# Verifies every program with `solana program show --output json` afterwards and exits 1 unless all seven now name the new authority.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/../.."
PUBKEYS=devnet/pubkeys.json
BOOTSTRAP=devnet/bootstrap.json
RPC=${DEVNET_RPC_URL:-https://api.devnet.solana.com}
NEW=""; KEYPAIR=""; READ_KEYPAIR=""; EXECUTE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --new-authority) NEW="$2"; shift 2;;
    --pubkeys) PUBKEYS="$2"; shift 2;;
    --bootstrap) BOOTSTRAP="$2"; shift 2;;
    --rpc) RPC="$2"; shift 2;;
    --keypair) KEYPAIR="$2"; shift 2;;
    --read-keypair) READ_KEYPAIR="$2"; shift 2;;
    --execute) EXECUTE=1; shift;;
    *) echo "unknown argument: $1" >&2; exit 2;;
  esac
done
SOL=${SOLANA:-solana}
SIGNER=${READ_KEYPAIR:-$KEYPAIR}
[ -n "$SIGNER" ] || { echo "--read-keypair <throwaway keypair file> (dry run) or --keypair <current authority keypair> (--execute) is required: the solana CLI will not run 'program show' without a signer" >&2; exit 2; }
PROGRAMS="onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins"
[ -n "$NEW" ] || { echo "--new-authority <multisig address> is required" >&2; exit 2; }
current=$(jq -r .deployer "$PUBKEYS")

# 1. the address itself (pure checks, see authority-lib.mjs)
ids=$(for p in $PROGRAMS; do jq -r --arg p "$p" '.[$p]' "$PUBKEYS"; done | paste -sd, -)
node --input-type=module -e '
import { checkNewAuthority } from "./scripts/chain/authority-lib.mjs";
const errs = checkNewAuthority({ next: process.argv[1], current: process.argv[2], programIds: process.argv[3].split(",") });
if (errs.length) { for (const e of errs) console.error("refused: " + e); process.exit(1); }
' "$NEW" "$current" "$ids"

# 2. init must have run: its gates need the deployer as upgrade authority, and so does every later init-style step
core_cfg=$(jq -r '.accounts.config.core // empty' "$BOOTSTRAP" 2>/dev/null || true)
[ -n "$core_cfg" ] || { echo "refused: $BOOTSTRAP has no accounts.config.core: run devnet-bootstrap first (init is gated on the upgrade authority)" >&2; exit 1; }
$SOL --url "$RPC" --keypair "$SIGNER" account "$core_cfg" --output json >/dev/null 2>&1 || { echo "refused: core's config account $core_cfg is not on $RPC: bootstrap has not run there" >&2; exit 1; }

# 3. every program: readable, and held by the current authority (or already by the new one, from an earlier partial run)
show() { $SOL --url "$RPC" --keypair "$SIGNER" program show "$1" --output json; }
fail=0
declare -A state
for p in $PROGRAMS; do
  id=$(jq -r --arg p "$p" '.[$p]' "$PUBKEYS")
  auth=$(show "$id" | node "$HERE/program-authority.mjs") || { echo "refused: cannot read the upgrade authority of $p ($id)" >&2; fail=1; continue; }
  if [ "$auth" = "$NEW" ]; then state[$p]=already
  elif [ "$auth" = "$current" ]; then state[$p]=pending
  else echo "refused: $p ($id) is held by $auth, not by the deployer $current" >&2; fail=1; fi
done
[ "$fail" = 0 ] || exit 1
for p in $PROGRAMS; do echo "$p ($(jq -r --arg p "$p" '.[$p]' "$PUBKEYS")): ${state[$p]}"; done

if [ "$EXECUTE" != 1 ]; then echo "dry run: nothing changed. Re-run with --execute --keypair <current authority keypair> to hand over."; exit 0; fi
[ -n "$KEYPAIR" ] || { echo "--keypair <current authority keypair file> is required with --execute" >&2; exit 2; }

# 4. hand over, then check from the chain (not from the transaction result)
for p in $PROGRAMS; do
  [ "${state[$p]}" = pending ] || continue
  id=$(jq -r --arg p "$p" '.[$p]' "$PUBKEYS")
  # --skip-new-upgrade-authority-signer-check: the new authority is a multisig address nobody holds a key for here.
  $SOL --url "$RPC" --keypair "$KEYPAIR" program set-upgrade-authority "$id" --new-upgrade-authority "$NEW" --skip-new-upgrade-authority-signer-check >/dev/null
  echo "handed over: $p"
done
bad=0
for p in $PROGRAMS; do
  id=$(jq -r --arg p "$p" '.[$p]' "$PUBKEYS")
  auth=$(show "$id" | node "$HERE/program-authority.mjs") || auth="unreadable"
  [ "$auth" = "$NEW" ] || { echo "VERIFY FAILED: $p ($id) authority is $auth, expected $NEW" >&2; bad=1; }
done
[ "$bad" = 0 ] || exit 1
echo "all 7 programs now name $NEW as their upgrade authority"
