#!/usr/bin/env bash
# Dry run and execution of set-authority.sh against a local validator (P5-11) with THROWAWAY keys made here (never a real key):
# the 7 programs are loaded as upgradeable with a fresh "deployer" as authority. Also captures what the real
# `solana program show --output json` prints, which program-authority.mjs must be able to read (P5-12e).
# Needs Docker and the anchor image (default solanafoundation/anchor:v1.0.2) and prebuilt .so files (default /home/claude/r2p-deploy
# or target/deploy; any valid program binary does, they are only loaded).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$HERE/../.."
IMAGE=${ANCHOR_IMAGE:-solanafoundation/anchor:v1.0.2}
SO=${SO_FILE:-}
[ -n "$SO" ] || for c in "$ROOT/target/deploy/onair_core.so" /home/claude/r2p-deploy/onair_core.so; do [ -f "$c" ] && SO=$c && break; done
[ -f "$SO" ] || { echo "no onair_core.so to load (set SO_FILE)" >&2; exit 2; }
PORT=${TEST_PORT:-18970}
NAME="onair-setauth-$$"
T=$(mktemp -d); chmod 755 "$T"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$T"; }
trap cleanup EXIT
cp "$SO" "$T/program.so"
dk() { docker run --rm -v "$T:/t" "$IMAGE" "$@"; }
keygen() { dk solana-keygen new --no-bip39-passphrase --silent --force --outfile "/t/$1.json" >/dev/null; dk solana-keygen pubkey "/t/$1.json"; }
DEPLOYER=$(keygen deployer); NEWAUTH=$(keygen multisig); STRANGER=$(keygen stranger); GHOST=$(keygen ghost)
PROGRAMS="onair_core onair_proof quorum_vaults onair_markets onair_calls onair_perps onair_coins"
{ echo "{\"deployer\":\"$DEPLOYER\""; for p in $PROGRAMS; do echo ",\"$p\":\"$(keygen "prog_$p")\""; done; echo "}"; } > "$T/pubkeys.json"
args=(); for p in $PROGRAMS; do args+=(--upgradeable-program "$(jq -r --arg p "$p" '.[$p]' "$T/pubkeys.json")" /t/program.so "$DEPLOYER"); done
docker run -d --rm --name "$NAME" --security-opt seccomp=unconfined --network host -v "$T:/t" "$IMAGE" \
  solana-test-validator --reset --quiet --ledger /tmp/ledger --rpc-port "$PORT" --faucet-port $((PORT+2)) --gossip-port $((PORT+3)) --dynamic-port-range $((PORT+10))-$((PORT+60)) "${args[@]}" >/dev/null
RPC=http://127.0.0.1:$PORT
for _ in $(seq 1 120); do docker exec "$NAME" solana --url "$RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
export SOLANA="docker exec $NAME solana"
docker exec "$NAME" solana --url "$RPC" airdrop 5 "$DEPLOYER" >/dev/null
docker exec "$NAME" solana --url "$RPC" airdrop 1 "$STRANGER" >/dev/null
# stand-in for core's config account (the script only checks that devnet-bootstrap's recorded account exists on chain)
echo "{\"accounts\":{\"config\":{\"core\":\"$DEPLOYER\"}}}" > "$T/bootstrap.json"
run() { "$HERE/set-authority.sh" --pubkeys "$T/pubkeys.json" --bootstrap "$T/bootstrap.json" --rpc "$RPC" --read-keypair /t/stranger.json "$@"; }
auth_of() { docker exec "$NAME" solana --url "$RPC" --keypair /t/stranger.json program show "$(jq -r --arg p "$1" '.[$p]' "$T/pubkeys.json")" --output json | node "$HERE/program-authority.mjs"; }
expect_fail() { if "$@" >/dev/null 2>"$T/err"; then echo "FAIL: expected a refusal: $*"; exit 1; fi; echo "ok   refused: $(head -1 "$T/err")"; }

echo "== real 'solana program show --output json' output"
docker exec "$NAME" solana --url "$RPC" --keypair /t/stranger.json program show "$(jq -r .onair_core "$T/pubkeys.json")" --output json | tee "$T/show.json"
echo
[ "$(auth_of onair_core)" = "$DEPLOYER" ] || { echo "FAIL: program-authority.mjs did not read the deployer from the real output"; exit 1; }
echo "ok   program-authority.mjs reads the real output"

echo "== refusals"
expect_fail run --new-authority "$DEPLOYER"                       # same as the current authority
expect_fail run --new-authority "not-an-address"
expect_fail run --new-authority "$(jq -r .onair_core "$T/pubkeys.json")"   # a program itself
expect_fail run --new-authority 11111111111111111111111111111111
expect_fail "$HERE/set-authority.sh" --pubkeys "$T/pubkeys.json" --bootstrap "$T/missing.json" --rpc "$RPC" --read-keypair /t/stranger.json --new-authority "$NEWAUTH"   # init has not run
echo "{\"accounts\":{\"config\":{\"core\":\"$GHOST\"}}}" > "$T/bootstrap-nope.json"   # an address that holds nothing on chain
expect_fail "$HERE/set-authority.sh" --pubkeys "$T/pubkeys.json" --bootstrap "$T/bootstrap-nope.json" --rpc "$RPC" --read-keypair /t/stranger.json --new-authority "$NEWAUTH"  # core config not on chain

echo "== dry run changes nothing"
run --new-authority "$NEWAUTH" | tee "$T/dry.txt"
[ "$(grep -c ': pending' "$T/dry.txt")" = 7 ] || { echo "FAIL: dry run should list 7 pending programs"; exit 1; }
for p in $PROGRAMS; do [ "$(auth_of "$p")" = "$DEPLOYER" ] || { echo "FAIL: dry run changed $p"; exit 1; }; done
echo "ok   dry run left every authority alone"

echo "== a program held by someone else stops the whole run"
docker exec "$NAME" solana --url "$RPC" --keypair /t/deployer.json program set-upgrade-authority "$(jq -r .onair_perps "$T/pubkeys.json")" --new-upgrade-authority "$STRANGER" --skip-new-upgrade-authority-signer-check >/dev/null
expect_fail run --new-authority "$NEWAUTH" --execute --keypair /t/deployer.json
[ "$(auth_of onair_core)" = "$DEPLOYER" ] || { echo "FAIL: a refused run still changed onair_core"; exit 1; }
docker exec "$NAME" solana --url "$RPC" --keypair /t/stranger.json program set-upgrade-authority "$(jq -r .onair_perps "$T/pubkeys.json")" --new-upgrade-authority "$DEPLOYER" --skip-new-upgrade-authority-signer-check >/dev/null

echo "== execute"
run --new-authority "$NEWAUTH" --execute --keypair /t/deployer.json | tail -3
for p in $PROGRAMS; do [ "$(auth_of "$p")" = "$NEWAUTH" ] || { echo "FAIL: $p is not held by the new authority"; exit 1; }; done
echo "ok   all 7 programs name the new authority"
run --new-authority "$NEWAUTH" | grep -c ': already' | grep -qx 7 && echo "ok   a second run sees all 7 already done"
echo "set-authority test passed"
