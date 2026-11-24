#!/usr/bin/env bash
# Checks that every Onair program id the code relies on matches devnet/pubkeys.json (or another
# id map given as $1): each program's declare_id!, Anchor.toml [programs.devnet], and every
# hard-coded cross-program constant (<NAME>_PROGRAM_ID). It also refuses any leftover
# pubkey!("...") in programs/ that equals an Onair id not in the map (a half-done rotation).
# Usage: scripts/chain/check-ids.sh [devnet/pubkeys.json]
set -euo pipefail
cd "$(dirname "$0")/../.."
MAP=${1:-devnet/pubkeys.json}
PROGRAMS="onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins"
fail=0
err() { echo "::error::$*"; fail=1; }
want() { jq -r --arg p "$1" '.[$p] // empty' "$MAP"; }

for p in $PROGRAMS; do
  w=$(want "$p"); [ -n "$w" ] || { err "$MAP has no id for $p"; continue; }
  got=$(grep -oP 'declare_id!\("\K[1-9A-HJ-NP-Za-km-z]+' "programs/$p/src/lib.rs" || true)
  [ "$got" = "$w" ] || err "$p declare_id $got != $w"
  a=$(awk -v p="$p" '/^\[programs\.devnet\]/{s=1;next} /^\[/{s=0} s && $1==p {gsub(/"/,"",$3); print $3}' Anchor.toml)
  [ "$a" = "$w" ] || err "Anchor.toml [programs.devnet] $p = $a != $w"
done

# Named cross-program constants: CORE/CALLS/MARKETS/PERPS/COINS/PROOF/VAULTS _PROGRAM_ID.
while IFS= read -r line; do
  f=${line%%:*}; rest=${line#*:}
  name=$(grep -oP '\b\K[A-Z]+(?=_PROGRAM_ID\s*:)' <<<"$rest" || true)
  val=$(grep -oP 'pubkey!\("\K[1-9A-HJ-NP-Za-km-z]+' <<<"$rest" || true)
  case "$name" in
    CORE) p=onair_core;; CALLS) p=onair_calls;; MARKETS) p=onair_markets;; PERPS) p=onair_perps;;
    COINS) p=onair_coins;; PROOF) p=onair_proof;; VAULTS|QUORUM) p=quorum_vaults;; *) continue;;
  esac
  [ "$val" = "$(want "$p")" ] || err "$f: ${name}_PROGRAM_ID = $val != $(want "$p")"
done < <(grep -rnE '[A-Z]+_PROGRAM_ID\s*:\s*Pubkey\s*=\s*pubkey!' programs/*/src)

# Any other Onair id (old localnet ids or the map's ids) hard-coded in program sources must be in the map.
known=$(awk '/^\[programs\./{s=1;next} /^\[/{s=0} s && NF>=3 {gsub(/"/,"",$3); print $3}' Anchor.toml; jq -r '.[]' "$MAP")
mapped=$(jq -r '.[]' "$MAP")
for id in $(grep -rhoP 'pubkey!\("\K[1-9A-HJ-NP-Za-km-z]+' programs/*/src | sort -u); do
  if grep -qx "$id" <<<"$known" && ! grep -qx "$id" <<<"$mapped"; then
    err "program sources still hard-code $id, which is not in $MAP: $(grep -rlF "$id" programs/*/src | tr '\n' ' ')"
  fi
done
[ $fail -eq 0 ] && echo "program ids match $MAP"
exit $fail
