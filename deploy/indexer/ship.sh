#!/usr/bin/env bash
# Ships the checked-out commit to the indexer box and runs deploy/indexer/remote-setup.sh there as root.
# Used by .github/workflows/indexer-deploy.yml (the real box) and indexer-rehearsal.yml (the runner itself, over SSH to localhost),
# so the rehearsal exercises the same commands as the deploy.
#
# Usage, from the repo root:  SSH_OPTS="-i key -o ..." deploy/indexer/ship.sh HOST
# Passes ONAIR_DOMAIN, ACME_EMAIL, INDEXER_CORS_ORIGIN, SOLANA_RPC_URL and SOLANA_WS_URL through when set; ONAIR_PROGRAM_IDS comes from
# devnet/pubkeys.json (the seven programs). Ends with the line ONAIR_INDEXER_URL=<url> from the box.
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

# Only what the box builds and runs: the compose files and Caddy, and the indexer's build context.
git archive --format=tar HEAD deploy services/indexer | ssh_ 'rm -rf /opt/onair/app.new && mkdir -p /opt/onair/app.new && tar -x -C /opt/onair/app.new'

envs="ONAIR_PROGRAM_IDS=$(q "$ids")"
for v in ONAIR_DOMAIN ACME_EMAIL INDEXER_CORS_ORIGIN SOLANA_RPC_URL SOLANA_WS_URL; do
  [ -n "${!v:-}" ] && envs="$envs $v=$(q "${!v}")"
done
ssh_ "export $envs; bash /opt/onair/app.new/deploy/indexer/remote-setup.sh"
