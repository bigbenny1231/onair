#!/usr/bin/env bash
# Ships the checked-out commit to the indexer box and runs deploy/indexer/remote-setup.sh there as root.
# Used by .github/workflows/indexer-deploy.yml (the real box) and indexer-rehearsal.yml (the runner itself, over SSH to localhost),
# so the rehearsal exercises the same commands as the deploy.
#
# Usage, from the repo root:  SSH_OPTS="-i key -o ..." deploy/indexer/ship.sh HOST
# Passes ONAIR_DOMAIN, ACME_EMAIL, INDEXER_CORS_ORIGIN, SOLANA_RPC_URL, SOLANA_WS_URL, HOUSE_RPC_URL, HOUSE_CHAIN, FEEDER_ENABLED and HOUSE_IDLE_PAUSE_MS through when set; ONAIR_PROGRAM_IDS
# comes from devnet/pubkeys.json (the seven programs), HOUSE_STREAMS, HOUSE_AUTHORITY and HOUSE_MARKET_RULES from devnet/bootstrap.json.
# KEYS_DIR (optional): a directory laid out by deploy/indexer/stage-keys.mjs; it is sent to /opt/onair/keys.new on the box (tar over the
# same SSH connection, never written anywhere else) and remote-setup.sh installs it. Without it the box keeps the keys it already has.
# Ends with the line ONAIR_INDEXER_URL=<url> from the box.
set -euo pipefail
HOST=${1:?usage: ship.sh HOST}
: "${SSH_OPTS:?SSH_OPTS is required}"
ssh_() {
  # shellcheck disable=SC2086
  ssh $SSH_OPTS "root@$HOST" "$@"
}
q() { printf '%q' "$1"; }

ids=$(jq -c 'del(.deployer)' devnet/pubkeys.json)
[ "$(jq 'length' <<<"$ids")" -eq 7 ] || { echo "devnet/pubkeys.json does not list the seven programs" >&2; exit 1; }

HOUSE_STREAMS=$(jq -r '.houseStreams | "botball:\(.botball),engine-room:\(.["engine-room"]),hilo:\(.hilo)"' devnet/bootstrap.json)
HOUSE_AUTHORITY=$(jq -r '.house' devnet/bootstrap.json)
[[ "$HOUSE_STREAMS" =~ ^botball:[1-9A-HJ-NP-Za-km-z]{32,44},engine-room:[1-9A-HJ-NP-Za-km-z]{32,44},hilo:[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] \
  || { echo "devnet/bootstrap.json does not list the three house streams" >&2; exit 1; }
[[ "$HOUSE_AUTHORITY" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || { echo "devnet/bootstrap.json has no house authority" >&2; exit 1; }
# The house markets the bootstrap seeded (seeded.markets, or the older single seeded.market) and the rule its verdict is decided by (the house runner writes it): "<link>:<ruleId>", empty without one.
HOUSE_MARKET_RULES=$(jq -r '[(.seeded.markets // [.seeded.market // empty])[] | select(.rule.id != null) | "\(.link):\(.rule.id)"] | join(",")' devnet/bootstrap.json)
[[ -z "$HOUSE_MARKET_RULES" || "$HOUSE_MARKET_RULES" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}:[a-z0-9.-]{1,64}(,[1-9A-HJ-NP-Za-km-z]{32,44}:[a-z0-9.-]{1,64})*$ ]] \
  || { echo "devnet/bootstrap.json has a malformed seeded market rule" >&2; exit 1; }

# Only what the box builds and runs: the compose files and Caddy, the build contexts of the services it starts (the house runner and
# the relay build from the repository root with packages/house-sim and apps/bridge), and the public devnet addresses.
git archive --format=tar HEAD deploy services/indexer services/house-runner services/relay services/agents services/ai-gateway services/proof-worker \
  packages/house-sim apps/bridge devnet/bootstrap.json devnet/pubkeys.json \
  | ssh_ 'rm -rf /opt/onair/app.new && mkdir -p /opt/onair/app.new && tar -x -C /opt/onair/app.new'

if [ -n "${KEYS_DIR:-}" ]; then
  [ -s "$KEYS_DIR/house/house-feed.hex" ] || { echo "KEYS_DIR is not laid out by stage-keys.mjs" >&2; exit 1; }
  tar -C "$KEYS_DIR" -cf - . | ssh_ 'umask 077; rm -rf /opt/onair/keys.new && mkdir -m 700 -p /opt/onair/keys.new && tar -x --no-same-owner -C /opt/onair/keys.new'
  echo "service keys: sent"
fi

envs="ONAIR_PROGRAM_IDS=$(q "$ids")"
# Public addresses whose balance the faucet's GET /faucet/status reports (names:address, no keys).
FAUCET_WATCH=$(jq -r '"keeper:\(.keeper),settler:\(.settler),house:\(.house),screening:\(.screening // "")"' devnet/bootstrap.json)
[[ "$FAUCET_WATCH" =~ ^keeper:[1-9A-HJ-NP-Za-km-z]{32,44},settler:[1-9A-HJ-NP-Za-km-z]{32,44},house:[1-9A-HJ-NP-Za-km-z]{32,44},screening:([1-9A-HJ-NP-Za-km-z]{32,44})?$ ]] || FAUCET_WATCH=""
envs="$envs FAUCET_WATCH=$(q "$FAUCET_WATCH")"
envs="$envs HOUSE_STREAMS=$(q "$HOUSE_STREAMS") HOUSE_AUTHORITY=$(q "$HOUSE_AUTHORITY") HOUSE_MARKET_RULES=$(q "$HOUSE_MARKET_RULES")"
for pair in ONAIR_CORE_PROGRAM_ID:onair_core ONAIR_CALLS_PROGRAM_ID:onair_calls ONAIR_PROOF_PROGRAM_ID:onair_proof; do
  id=$(jq -r --arg k "${pair#*:}" '.[$k]' <<<"$ids")
  [[ "$id" =~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$ ]] || { echo "devnet/pubkeys.json has no ${pair#*:}" >&2; exit 1; }
  envs="$envs ${pair%%:*}=$id"
done
# FEEDER_ENABLED and HOUSE_IDLE_PAUSE_MS: optional settings from indexer-deploy (remote-setup.sh checks them and writes the defaults when unset).
for v in ONAIR_DOMAIN ACME_EMAIL INDEXER_CORS_ORIGIN SOLANA_RPC_URL SOLANA_WS_URL HOUSE_RPC_URL HOUSE_CHAIN FEEDER_ENABLED HOUSE_IDLE_PAUSE_MS; do
  [ -n "${!v:-}" ] && envs="$envs $v=$(q "${!v}")"
done
ssh_ "export $envs; bash /opt/onair/app.new/deploy/indexer/remote-setup.sh"
