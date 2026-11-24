#!/usr/bin/env bash
# Encrypts / decrypts the devnet operational keys in separate archives, each under its own passphrase (P5-12c). One passphrase for
# all 19+ quorum vault signers and every service key meant one leaked secret exposed everything.
#
#   group      files in the key directory                 archive                                  passphrase variable
#   ops        keeper, verdict, house, houseFeed, settler, devnet/ops-keys.enc                     DEVNET_KEY_PASSPHRASE
#              screening, feeRecipient*, dbcConfig*
#   vault-<n>  vault_<n>_<i>.json (one archive per vault) devnet/ops-keys-vault-<n>.enc            DEVNET_VAULT_PASSPHRASE_<N>  (N upper case)
#   demo       demoCreator*.json                          devnet/ops-keys-demo.enc                 DEVNET_DEMO_PASSPHRASE
#
# `encrypt <dir>` writes one archive per group present in <dir>; `decrypt <dir>` extracts every archive found in devnet/ into <dir>
# (a legacy ops-keys.enc that still holds vault_* files decrypts too, and the next `encrypt` moves them to their own archive).
# Every passphrase used must be 12+ characters and no two may be equal. Cipher: AES-256-CBC, PBKDF2 600k iterations, as before.
# Nothing is printed but file names and counts. DEVNET_DIR overrides the archive directory (tests).
set -euo pipefail
cmd=${1:-}; dir=${2:-}
DEV=${DEVNET_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/devnet}
[ -n "$dir" ] && [ -d "$dir" ] || { echo "usage: ops-keys.sh encrypt|decrypt <key directory>" >&2; exit 2; }
ITER=600000

group_of() { # file name -> group
  case "$1" in
    vault_*_*.json) n=${1#vault_}; echo "vault-${n%%_*}";;
    demoCreator*.json) echo demo;;
    *.json) echo ops;;
    *) return 1;;
  esac
}
archive_of() { case "$1" in ops) echo "$DEV/ops-keys.enc";; *) echo "$DEV/ops-keys-$1.enc";; esac; }
var_of() {
  case "$1" in
    ops) echo DEVNET_KEY_PASSPHRASE;;
    demo) echo DEVNET_DEMO_PASSPHRASE;;
    vault-*) n=${1#vault-}; echo "DEVNET_VAULT_PASSPHRASE_$(echo "$n" | tr 'a-z-' 'A-Z_')";;
  esac
}
need_pass() { # group -> exits unless its passphrase variable is set and long enough
  v=$(var_of "$1")
  [ -n "${!v:-}" ] || { echo "::error::$v is not set (the passphrase of the $1 key archive)" >&2; return 1; }
  val=${!v}
  [ "${#val}" -ge 12 ] || { echo "::error::$v is shorter than 12 characters" >&2; return 1; }
}
distinct() { # groups... -> all passphrases pairwise different
  local seen="" g v val h
  for g in "$@"; do v=$(var_of "$g"); val=${!v}; h=$(printf '%s' "$val" | sha256sum | cut -d' ' -f1)
    case " $seen " in *" $h "*) echo "::error::two key archives share a passphrase ($v): each archive needs its own" >&2; return 1;; esac
    seen="$seen $h"
  done
}

case "$cmd" in
  encrypt)
    groups=$(for f in "$dir"/*.json; do [ -e "$f" ] || continue; group_of "$(basename "$f")" || true; done | sort -u)
    [ -n "$groups" ] || { echo "no key files in $dir; nothing to encrypt"; exit 0; }
    for g in $groups; do need_pass "$g"; done
    distinct $groups
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    for g in $groups; do
      files=$(for f in "$dir"/*.json; do if [ -e "$f" ] && [ "$(group_of "$(basename "$f")" 2>/dev/null || true)" = "$g" ]; then basename "$f"; fi; done)
      v=$(var_of "$g")
      # shellcheck disable=SC2086
      tar -C "$dir" -cf "$tmp/$g.tar" $files
      openssl enc -aes-256-cbc -pbkdf2 -iter $ITER -salt -pass "env:$v" -in "$tmp/$g.tar" -out "$tmp/$g.enc"
      n_new=$(openssl enc -d -aes-256-cbc -pbkdf2 -iter $ITER -pass "env:$v" -in "$tmp/$g.enc" | tar -t | grep -c '\.json$')
      n_dir=$(echo "$files" | wc -l)
      [ "$n_new" -eq "$n_dir" ] || { echo "::error::archive $g holds $n_new key files, expected $n_dir" >&2; exit 1; }
      mv "$tmp/$g.enc" "$(archive_of "$g").new"; mv "$(archive_of "$g").new" "$(archive_of "$g")"
      echo "encrypted $g: $n_new files -> $(basename "$(archive_of "$g")")"
    done;;
  decrypt)
    found=0
    for a in "$DEV"/ops-keys.enc "$DEV"/ops-keys-*.enc; do
      [ -e "$a" ] || continue
      base=$(basename "$a" .enc); g=${base#ops-keys}; g=${g#-}; [ -n "$g" ] || g=ops
      need_pass "$g"
      found=$((found+1)); echo "$g" >> "${TMPDIR:-/tmp}/.opskeys.$$"
    done
    groups=$(cat "${TMPDIR:-/tmp}/.opskeys.$$" 2>/dev/null || true); rm -f "${TMPDIR:-/tmp}/.opskeys.$$"
    [ "$found" -gt 0 ] || { echo "no archives in $DEV; nothing to decrypt"; exit 0; }
    # shellcheck disable=SC2086
    distinct $groups
    for g in $groups; do
      v=$(var_of "$g")
      openssl enc -d -aes-256-cbc -pbkdf2 -iter $ITER -pass "env:$v" -in "$(archive_of "$g")" | tar -x -C "$dir"
      echo "decrypted $g"
    done;;
  *) echo "usage: ops-keys.sh encrypt|decrypt <key directory>" >&2; exit 2;;
esac
