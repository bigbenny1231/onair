#!/usr/bin/env bash
# Deploy or upgrade the Onair programs from target/deploy (SBPF v3) on the cluster at $RPC. Used by devnet-deploy and rehearsed,
# step for step, by devnet-rehearsal against a local validator that refuses older-format upgrades like devnet (SIMD-0500).
#   RPC        cluster URL                      KDIR      folder with deployer.json (the upgrade authority) and, for a first
#   IMAGE      pinned toolchain image (solana CLI)          deploy, <program>.json keypairs; buffers are made there
#   PROGRAMS   program names                    OUT_JSON  where to record what is on chain (default devnet/deployed.json)
#   HEADROOM_PCT  --max-len headroom for a first deploy (default 100)
#   STRICT=1   exit 3 when a program was skipped for lack of SOL or failed (the rehearsal); devnet-deploy records and fails later
# A program whose on-chain bytes match target/deploy-v0/<p>.so (the older-format build of the same code) is not upgraded.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${RPC:?}" "${KDIR:?}" "${IMAGE:?}" "${PROGRAMS:?}"
OUT_JSON=${OUT_JSON:-devnet/deployed.json}
HEADROOM_PCT=${HEADROOM_PCT:-100}
changed=""; skipped=""
pid() { if [ -f "$KDIR/$1.json" ]; then echo "/k/$1.json"; else jq -r --arg p "$1" '.[$p]' devnet/pubkeys.json; fi; }
sol() { docker run --rm --network host -v "$KDIR:/k" -v "$PWD:/w" -w /w -u "$(id -u):$(id -g)" -e HOME=/tmp "$IMAGE" solana --url "$RPC" --keypair /k/deployer.json "$@"; }
# A failed upload must not leave its buffer rent locked: close leftover buffers on any exit.
trap 'sol program close --buffers --bypass-warning >/dev/null 2>&1 || true' EXIT
rent() { echo $(( (128 + $1) * 6960 )); }
# One upload, resumable: each program has its own buffer keypair, so a retry with the same buffer writes only the chunks
# still missing. Attempts alternate between sending straight to the validators (TPU) and through the RPC (--use-rpc), each
# capped at 20 minutes, so a stall costs one attempt, not the run (run 3 spent 58 min on one --use-rpc upload, then failed).
dump_onchain() { # program: target/onchain-<program>.so from the chain; asks up to 4 times so one RPC hiccup is not read as "different"
  local p=$1 id i
  id=$(jq -r --arg p "$p" '.[$p]' devnet/pubkeys.json)
  for i in 1 2 3 4; do
    rm -f "target/onchain-$p.so"
    sol program dump "$id" "target/onchain-$p.so" >/dev/null 2>&1 && [ -s "target/onchain-$p.so" ] && return 0
    sleep $((i * 5))
  done
  return 1
}
dumped_matches() { # program binary: true when the last dump holds exactly that binary (the account may be longer: zero tail)
  local p=$1 so=$2 size
  size=$(stat -c %s "$so")
  [ "$(stat -c %s "target/onchain-$p.so")" -ge "$size" ] && [ "$(head -c "$size" "target/onchain-$p.so" | sha256sum | cut -d' ' -f1)" = "$(sha256sum < "$so" | cut -d' ' -f1)" ]
}
onchain_matches() { # program: true when the program on chain holds exactly target/deploy/<program>.so
  dump_onchain "$1" && dumped_matches "$1" "target/deploy/$1.so"
}
exists() { # program id: 0 if a program account is there, 1 if the cluster says it is not; stops the run when it cannot tell
  local i out
  for i in 1 2 3 4; do
    sol program show "$1" >/dev/null 2>&1 && return 0
    out=$(sol account "$1" 2>&1 || true)  # captured first: under pipefail a failing `sol | grep` would hide grep's match
    printf '%s' "$out" | grep -qiE "not ?found" && return 1
    sleep $((i * 5))
  done
  echo "::error::could not tell whether $1 exists (RPC errors); nothing was changed for it. Run devnet-deploy again."
  exit 1
}
upload() { # program, extra deploy args...
  local p=$1; shift
  local buf="$KDIR/buffer-$p.json"
  [ -f "$buf" ] || docker run --rm -v "$KDIR:/k" -u "$(id -u):$(id -g)" "$IMAGE" solana-keygen new --no-bip39-passphrase --silent --force -o "/k/buffer-$p.json" >/dev/null
  local a mode name
  for a in 1 2 3 4 5 6; do
    if [ "$a" -gt 1 ] && onchain_matches "$p"; then echo "== $p is on chain with this build (the last attempt landed)"; return 0; fi
    if [ $((a % 2)) -eq 1 ]; then mode=""; else mode="--use-rpc"; fi
    name="deploy-$p-$a"
    echo "== $p attempt $a ${mode:-(TPU)}"
    if timeout -k 20s 20m docker run --rm --name "$name" --network host -v "$KDIR:/k" -v "$PWD:/w" -w /w -u "$(id -u):$(id -g)" -e HOME=/tmp "$IMAGE" \
         solana --url "$RPC" --keypair /k/deployer.json program deploy "target/deploy/$p.so" --program-id "$(pid "$p")" \
         --buffer "/k/buffer-$p.json" --upgrade-authority /k/deployer.json --with-compute-unit-price 100000 --max-sign-attempts 100 $mode "$@"; then
      return 0
    fi
    docker rm -f "$name" >/dev/null 2>&1 || true
    echo "::warning::$p attempt $a did not finish; resuming with the same buffer"
    sleep 10
  done
  return 1
}
# Buffers left by an earlier failed run hold rent the balance checks below need: close them first (the SOL comes back).
sol program close --buffers --bypass-warning >/dev/null 2>&1 || true
echo "deployer balance: $(sol balance)"
echo "{" > "$OUT_JSON"; first=1; partial=""; failed=""
for p in $PROGRAMS; do
  id=$(jq -r --arg p "$p" '.[$p]' devnet/pubkeys.json)
  size=$(stat -c %s "target/deploy/$p.so")
  want=$(sha256sum "target/deploy/$p.so" | cut -d' ' -f1)
  ok=1
  if exists "$id"; then
    # Same bytes already on chain (a re-run after a partial batch): skip, no buffer, no fees.
    dump_onchain "$p" || { echo "::error::could not read $p ($id) from the chain (RPC errors); stopping before any upgrade. Run devnet-deploy again."; exit 1; }
    if dumped_matches "$p" "target/deploy/$p.so"; then
      echo "== $p ($id) already deployed with this build, skipped"; skipped="$skipped $p"
    elif [ -f "target/deploy-v0/$p.so" ] && dumped_matches "$p" "target/deploy-v0/$p.so"; then
      # Same code as on chain, in the older SBPF v0 format it was deployed in: nothing to upgrade. It moves to v3 the next
      # time its code changes.
      want=$(sha256sum "target/deploy-v0/$p.so" | cut -d' ' -f1)
      echo "== $p ($id) code unchanged since its last deploy (older format build on chain), skipped"; skipped="$skipped $p"
    else
      cur=$(sol program show "$id" --output json | jq -r .dataLen || true)
      case "$cur" in ''|*[!0-9]*) echo "::error::could not read the data length of $p"; exit 1;; esac
      # The upload buffer (refunded after) and any extension rent must be there at once, plus 0.05 SOL for fees.
      grow=0; [ "$size" -gt "$cur" ] && grow=$((size - cur))
      need=$(( $(rent $((37 + size))) + grow * 6960 + 50000000 ))
      have=$(sol balance --lamports | awk '{print $1}' || true)
      case "$have" in ''|*[!0-9]*) echo "::error::could not read the deployer balance"; exit 1;; esac
      if [ "$have" -lt "$need" ]; then
        partial="$partial $p"
        echo "::warning::Skipped upgrading $p for now: the deployer has $(awk "BEGIN{printf \"%.2f\", $have/1e9}") SOL and the upgrade needs about $(awk "BEGIN{printf \"%.2f\", $need/1e9}") SOL at once (most of it comes back). Add devnet SOL and run devnet-deploy again."
        continue
      fi
      if [ "$grow" -gt 0 ]; then echo "== extending $p by $grow bytes"; sol program extend "$id" "$grow"; fi
      echo "== upgrading $p ($id)"
      upload "$p" && changed="$changed $p" || ok=0
    fi
  else
    maxlen=$((size * HEADROOM_PCT / 100))
    # Program + ProgramData rent stays locked; the upload buffer is refunded after; 0.05 SOL covers the upload fees.
    need=$(( $(rent $((45 + maxlen))) + $(rent 36) + $(rent $((37 + size))) + 50000000 ))
    have=$(sol balance --lamports | awk '{print $1}' || true)
    case "$have" in ''|*[!0-9]*) echo "::error::could not read the deployer balance"; exit 1;; esac
    if [ "$have" -lt "$need" ]; then
      partial="$partial $p"
      echo "::warning::Skipped $p for now: the deployer has $(awk "BEGIN{printf \"%.2f\", $have/1e9}") SOL and $p needs about $(awk "BEGIN{printf \"%.2f\", $need/1e9}") SOL at once. Add devnet SOL and run devnet-deploy again: it skips what is already on chain."
      continue
    fi
    echo "== deploying $p ($id)"
    upload "$p" --max-len "$maxlen" && changed="$changed $p" || ok=0
  fi
  if [ $ok -eq 0 ]; then failed="$failed $p"; echo "::error::$p did not deploy after 6 attempts"; continue; fi
  [ $first -eq 1 ] || echo "," >> "$OUT_JSON"
  printf '  "%s": {"id": "%s", "sha256": "%s"}' "$p" "$id" "$want" >> "$OUT_JSON"
  first=0
done
printf '\n}\n' >> "$OUT_JSON"
sol program close --buffers --bypass-warning >/dev/null 2>&1 || true
echo "deployer balance after: $(sol balance)"
SUM=${GITHUB_STEP_SUMMARY:-/dev/null}
if [ -n "$partial" ]; then echo "### Partial deploy: not yet deployed for lack of SOL:$partial. Fund the deployer and run devnet-deploy again." >> "$SUM"; fi
if [ -n "$failed" ]; then echo "### Upload failed for:$failed. Use Re-run failed jobs: it skips what is already on chain." >> "$SUM"; if [ -n "${GITHUB_ENV:-}" ]; then echo "deployed_ok=0" >> "$GITHUB_ENV"; fi; fi
echo "deploy result: upgraded/deployed:${changed:- none} skipped:${skipped:- none} not enough SOL:${partial:- none} failed:${failed:- none}"
if [ -n "${STRICT:-}" ] && [ -n "$partial$failed" ]; then exit 3; fi
