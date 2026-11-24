#!/usr/bin/env bash
# MagicBlock ephemeral-rollup smoke run for onair_calls (P1-13). The LiteSVM suite tests/litesvm/tests/er_stub.rs proves the
# program side against a stub delegation program; this script is the part that needs real validators:
#
#   1. builds the `er` flavour of onair_calls (target/deploy-er/onair_calls.so)
#   2. checks that the cluster you point it at has the delegation program, and shows the validator identity to pin
#   3. deploys the er build under a program id you name (devnet only; never the production id) and prints the exact calls the
#      operator then makes: set_extra_config(.., er_validator) -> delegate_state (stream, call, wallet) -> place_call and
#      lock_call on the ER endpoint -> commit_state -> undelegate_state -> a stale-call run (undelegate_stale_call after 6 h)
#
# It does NOT run unless ER_SMOKE_LIVE=1 and ER_SMOKE_CONFIRM=<the cluster url> match, and it never reads a keypair itself: the
# solana CLI does, with the file you name in ER_SMOKE_KEYPAIR. Default is a dry run that only prints the plan.
#
#   ER_SMOKE_RPC=https://api.devnet.solana.com ER_SMOKE_ER_RPC=https://devnet.magicblock.app \
#   ER_SMOKE_PROGRAM_KEYPAIR=/path/to/fresh-program-id.json ER_SMOKE_KEYPAIR=/path/to/payer.json \
#   ER_SMOKE_LIVE=1 ER_SMOKE_CONFIRM=https://api.devnet.solana.com scripts/chain/er-smoke.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
RPC=${ER_SMOKE_RPC:-https://api.devnet.solana.com}
ER_RPC=${ER_SMOKE_ER_RPC:-https://devnet.magicblock.app}
DLP=DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh

echo "== 1. build onair_calls --features er"
if command -v cargo-build-sbf >/dev/null 2>&1; then
  cargo build-sbf --manifest-path programs/onair_calls/Cargo.toml --features er --sbf-out-dir target/deploy-er
else
  scripts/chain/docker.sh 'cargo build-sbf --manifest-path programs/onair_calls/Cargo.toml --features er --sbf-out-dir target/deploy-er'
fi
ls -la target/deploy-er/onair_calls.so

cat <<PLAN
== plan (cluster $RPC, ER endpoint $ER_RPC)
  2. solana account $DLP --url $RPC            # the delegation program must be there
     curl -s $ER_RPC -d '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' -H 'content-type: application/json'
                                                # the identity returned is the validator to pin
  3. solana program deploy target/deploy-er/onair_calls.so --program-id \$ER_SMOKE_PROGRAM_KEYPAIR --url $RPC
  4. init_config, init_treasury, then set_extra_config(real_pot_cap, er_validator = <identity from 2>)  (upgrade authority only)
  5. runner: create_stream, open_call; delegate_state(kind 0 stream, 1 call); user: delegate_state(kind 3 wallet)
  6. on $ER_RPC: place_call, lock_call, settle_call, claim (no base-layer fees); commit_state; undelegate_state
  7. stale path: delegate a call, wait ER_MAX_SECS (6 h), run undelegate_stale_call from any wallet on $ER_RPC
  8. check on the base layer that every delegated account is back under the onair_calls program id
Expected failures worth seeing once: delegate_state before set_extra_config -> BadValidator; undelegate_stale_call before the
deadline -> NotStale.
PLAN

if [ "${ER_SMOKE_LIVE:-}" != "1" ] || [ "${ER_SMOKE_CONFIRM:-}" != "$RPC" ]; then
  echo "dry run: set ER_SMOKE_LIVE=1 and ER_SMOKE_CONFIRM=$RPC to run steps 2-3"
  exit 0
fi
: "${ER_SMOKE_KEYPAIR:?payer keypair path}" "${ER_SMOKE_PROGRAM_KEYPAIR:?fresh program id keypair path}"
solana account "$DLP" --url "$RPC" >/dev/null || { echo "delegation program missing on $RPC"; exit 1; }
curl -fsS "$ER_RPC" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}'
echo
solana program deploy target/deploy-er/onair_calls.so --program-id "$ER_SMOKE_PROGRAM_KEYPAIR" --keypair "$ER_SMOKE_KEYPAIR" --url "$RPC"
echo "deployed. Continue with steps 4-8 above using the SDK builders (packages/onair-sdk: delegateState, commitState, undelegateState, undelegateStaleCall)."
