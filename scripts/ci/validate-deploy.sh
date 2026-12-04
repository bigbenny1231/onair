#!/usr/bin/env bash
# Validates the deploy files (P5-04): `caddy validate` on deploy/Caddyfile with the rate-limit build, `docker compose config` on
# deploy/docker-compose.yml with the example environment (every required variable filled with a placeholder), and the
# Ollama entrypoint's pin guard against a fake `ollama`. Runs the same locally and in CI.
#   scripts/ci/validate-deploy.sh
# CADDY_IMAGE  image with caddy-ratelimit (default onair/caddy:ci, built from deploy/caddy when missing)
# CADDY_BINARY a caddy binary built with the module, mounted over the stock image's (offline machines)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/deploy"
IMAGE="${CADDY_IMAGE:-onair/caddy:ci}"
BASE="${CADDY_BASE_IMAGE:-caddy:2.11.9}"
mounts=()
if [ -n "${CADDY_BINARY:-}" ]; then
  IMAGE="$BASE"; mounts=(-v "$CADDY_BINARY:/usr/bin/caddy:ro")
elif ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -t "$IMAGE" caddy
fi

echo "== caddy validate (dummy ONAIR_DOMAIN / ACME_EMAIL)"
out=$(docker run --rm -e ONAIR_DOMAIN=onair.example.com -e ACME_EMAIL=ops@example.com "${mounts[@]}" -v "$PWD/Caddyfile:/etc/caddy/Caddyfile:ro" "$IMAGE" caddy validate --config /etc/caddy/Caddyfile 2>&1) || { echo "$out"; exit 1; }
echo "$out" | grep -q "Valid configuration" || { echo "$out"; echo "caddy did not report a valid configuration" >&2; exit 1; }
# A warning is a finding: it means the Caddyfile does something other than it says.
if echo "$out" | grep -q '"level":"warn"'; then echo "$out" | grep '"level":"warn"'; echo "caddy validate printed warnings" >&2; exit 1; fi

echo "== docker compose config (.env.example, placeholders for the required secrets)"
ENVF=$(mktemp); trap 'rm -f "$ENVF"' EXIT
# .env.example lists empty required variables; fill each empty one with a placeholder of a valid shape.
awk -F= '/^[A-Z0-9_]+=/ { if ($2 == "") print $1 "=placeholder-" tolower($1) "-0123456789abcdef"; else print $0 }' .env.example > "$ENVF"
docker compose --env-file "$ENVF" config >/dev/null
docker compose --env-file "$ENVF" --profile wave2 --profile setup config >/dev/null
# the single devnet box layers deploy/indexer/compose.box.yml on top (deploy/indexer/remote-setup.sh)
docker compose --env-file "$ENVF" -f docker-compose.yml -f indexer/compose.box.yml --profile wave2 config >/dev/null
# every service that builds or runs must still exist, and only Caddy, the proof worker's RTMP ranges and MediaMTX (RTMP for OBS, ICE for
# the phone) publish ports; the latter two default to 127.0.0.1 (the box opens MediaMTX's on purpose, deploy/indexer/remote-setup.sh)
ports=$(docker compose --env-file "$ENVF" --profile wave2 --profile setup config --format json | python3 -c '
import json,sys
c=json.load(sys.stdin)
for n,s in c["services"].items():
    for p in s.get("ports",[]) or []:
        print(n, p.get("host_ip","0.0.0.0"), p["published"], p["target"])')
echo "$ports"
echo "$ports" | awk '$1!="caddy" && $1!="proof-worker" && $1!="mediamtx" { bad=1 } END { exit bad }' || { echo "a service other than caddy / proof-worker / mediamtx publishes a port" >&2; exit 1; }
echo "$ports" | awk '$1=="proof-worker" && $2!="127.0.0.1" { bad=1 } END { exit bad }' || { echo "the proof worker's RTMP ports must default to 127.0.0.1" >&2; exit 1; }
echo "$ports" | awk '$1=="mediamtx" && ($2!="127.0.0.1" || ($3!=1963 && $3!=8189)) { bad=1 } END { exit bad }' || { echo "MediaMTX may publish only RTMP (1963) and ICE (8189), on 127.0.0.1 by default" >&2; exit 1; }

echo "== ollama entrypoint pin guard"
sh ollama/test-entrypoint.sh
echo "deploy files are valid"
