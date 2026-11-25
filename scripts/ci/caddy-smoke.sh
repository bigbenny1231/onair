#!/usr/bin/env bash
# Runs the REAL deploy/Caddyfile against a stub upstream and checks what the edge does (P5-05, P5-10):
#   - a client over its per-address limit gets 429
#   - the internal indexer routes (admin, agents' scan views) are 404 at the edge, the public siblings are proxied
#   - a spoofed X-Forwarded-For is replaced by the real client address before it reaches the service
# Needs Docker and the image from deploy/caddy/Dockerfile (CADDY_IMAGE, default onair/caddy:ci, built here when missing), or
# CADDY_BINARY=<path to a caddy built with caddy-ratelimit> mounted over the stock image's binary.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${CADDY_IMAGE:-onair/caddy:ci}"
BASE="${CADDY_BASE_IMAGE:-caddy:2.11.9}"
PORT="${SMOKE_PORT:-18089}"
UPSTREAM_PORT=8080
NAME="onair-caddy-smoke-$$"
fail() { echo "FAIL: $*" >&2; exit 1; }

mounts=()
if [ -n "${CADDY_BINARY:-}" ]; then
  IMAGE="$BASE"; mounts=(-v "$CADDY_BINARY:/usr/bin/caddy:ro")
elif ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker build -t "$IMAGE" "$ROOT/deploy/caddy"
fi

# Stub upstream: answers every request with the headers it received (host loopback; the compose service names are mapped to it).
UP=$(mktemp -d)
cat > "$UP/up.py" <<PY
import json, http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = json.dumps({"path": self.path, "xff": self.headers.get("X-Forwarded-For")}).encode()
        self.send_response(200); self.send_header("content-type", "application/json"); self.end_headers(); self.wfile.write(b)
    do_POST = do_GET
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", $UPSTREAM_PORT), H).serve_forever()
PY
python3 "$UP/up.py" & UP_PID=$!
NAME2="$NAME-defaults"
cleanup() { kill "$UP_PID" 2>/dev/null || true; docker rm -f "$NAME" "$NAME2" >/dev/null 2>&1 || true; rm -rf "$UP"; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" --network host \
  --add-host indexer:127.0.0.1 --add-host relay:127.0.0.1 --add-host house-runner:127.0.0.1 --add-host proof-worker:127.0.0.1 --add-host agents:127.0.0.1 \
  -e ONAIR_DOMAIN="http://127.0.0.1:$PORT" -e ACME_EMAIL=ops@example.com -e RL_API_EVENTS=30 \
  "${mounts[@]}" -v "$ROOT/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" "$IMAGE" >/dev/null
# the stub listens on 8080 (indexer); the other services are not reached by this test
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/healthz" && break; sleep 0.2; done
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

# 1. internal routes are not proxied; public siblings are
for p in /api/v1/admin/meta /api/v1/vault-state /api/v1/feed-values "/api/v1/perps?compact=1" "/api/v1/markets?open=1" "/api/v1/events?kind=milestones" /api/v1/internal/x; do
  [ "$(code -H 'X-Forwarded-For: 10.0.0.9' "http://127.0.0.1:$PORT$p")" = 404 ] || fail "$p should be 404 at the edge"
done
for p in /api/v1/perps /api/v1/markets "/api/v1/markets?stream=abc" "/api/v1/events?name=X"; do
  [ "$(code -H 'X-Forwarded-For: 10.0.0.8' "http://127.0.0.1:$PORT$p")" = 200 ] || fail "$p should be proxied"
done
# 1b. the agents' three public read/write routes are routed (the agents are not running in this test, so a routed request is a 502, not Caddy's 404); the rest of the agents are not
H64=$(printf 'ab%.0s' $(seq 1 32))
for spec in "POST /studio/text" "GET /text/$H64" "GET /studio/screening/7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd"; do
  set -- $spec
  [ "$(code -X "$1" -H 'X-Forwarded-For: 10.0.0.7' "http://127.0.0.1:$PORT$2")" != 404 ] || fail "$1 $2 must be proxied to the agents"
done
for spec in "GET /studio/text" "POST /events" "GET /log" "GET /signers"; do
  set -- $spec
  [ "$(code -X "$1" -H 'X-Forwarded-For: 10.0.0.7' "http://127.0.0.1:$PORT$2")" = 404 ] || fail "$1 $2 must stay internal"
done
# 2. X-Forwarded-For comes from the real peer, not the client
xff=$(curl -s -H 'X-Forwarded-For: 6.6.6.6' "http://127.0.0.1:$PORT/api/v1/perps" | python3 -c 'import sys,json; print(json.load(sys.stdin)["xff"])')
[ "$xff" = "127.0.0.1" ] || fail "X-Forwarded-For reached the service as '$xff', expected the real peer 127.0.0.1"
# 3. rate limit: this address has 30 events a minute on /api (RL_API_EVENTS); the checks above used about 6 of them
n429=0; for i in $(seq 1 45); do [ "$(code "http://127.0.0.1:$PORT/api/v1/perps")" = 429 ] && n429=$((n429+1)); done
[ "$n429" -ge 10 ] || fail "expected 429s past 30 requests a minute, got $n429 of 45"
echo "OK: 429 after the limit ($n429 of 45), internal routes 404, X-Forwarded-For replaced"
# 4. the DEFAULT limits carry a venue or campus NAT (P5-05): no RL_* override, 100 distinct sessions behind this one address open the app
# (an API read, a relay socket poll and a proof read each) and none of them is limited. The old defaults (relay 120/min) limited this.
docker rm -f "$NAME" >/dev/null 2>&1 || true
PORT2=$((PORT + 1))
docker run -d --rm --name "$NAME2" --network host \
  --add-host indexer:127.0.0.1 --add-host relay:127.0.0.1 --add-host house-runner:127.0.0.1 --add-host proof-worker:127.0.0.1 --add-host agents:127.0.0.1 \
  -e ONAIR_DOMAIN="http://127.0.0.1:$PORT2" -e ACME_EMAIL=ops@example.com \
  "${mounts[@]}" -v "$ROOT/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" "$IMAGE" >/dev/null
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT2/healthz" && break; sleep 0.2; done
limited=0
for i in $(seq 1 100); do
  for p in /api/v1/perps /relay/health /proof/frames; do
    [ "$(code -H "Cookie: session=$i" "http://127.0.0.1:$PORT2$p")" = 429 ] && limited=$((limited+1))
  done
done
[ "$limited" -eq 0 ] || fail "$limited of 300 requests from 100 sessions behind one address were rate limited with the default limits"
echo "OK: 100 sessions behind one address are not limited with the default limits"
