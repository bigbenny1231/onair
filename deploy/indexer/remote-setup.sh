#!/usr/bin/env bash
# Runs ON the indexer box, as root, from .github/workflows/indexer-deploy.yml (never by hand on a laptop).
# Idempotent: every run brings the box to the same state, keeps the secrets it generated the first time and the Postgres data.
#
# Brings up the devnet part of deploy/docker-compose.yml that fits a 4 GB box, with deploy/indexer/compose.box.yml on top:
#   always:            Caddy (TLS + the same route rules as the full stack), Postgres and the indexer, plus the house streams' labels
#   with service keys: the house runner (opens and settles the house calls), the relay (live feed and chat for browsers),
#                      the keeper (time-driven cranks), the settler and the proof worker (Studio: creator registration, bonds,
#                      going live), with MediaMTX for the video: OBS over RTMP on port 1955, a phone over WHIP (/whip, ICE on 8189),
#                      viewers over HLS (/hls)
#   with an AI key:    the AI gateway and the agents, serving only Studio coin screening (no Ollama, no vault or verdict feeder)
#
# Inputs (environment, set by the workflow):
#   ONAIR_DOMAIN        public name Caddy gets a certificate for (default: <ip with dashes>.sslip.io, no DNS setup needed)
#   ACME_EMAIL          optional; empty = Caddy registers with Let's Encrypt without an email address
#   SOLANA_RPC_URL      devnet RPC (default https://api.devnet.solana.com)
#   SOLANA_WS_URL       its websocket (default wss://api.devnet.solana.com)
#   INDEXER_CORS_ORIGIN the web app's origin (also the relay's and the agents' allowed origin)
#   ONAIR_PROGRAM_IDS   JSON {program: id} of the seven programs
#   HOUSE_STREAMS       botball:<addr>,engine-room:<addr>,hilo:<addr> (devnet/bootstrap.json), needed for the house runner
#   HOUSE_AUTHORITY     the house authority's address (devnet/bootstrap.json)
#   HOUSE_MARKET_RULES  <link>:<ruleId>,... the seeded house market and the rule the house runner decides its verdict by (devnet/bootstrap.json; optional)
#   HOUSE_CHAIN         solana (default) or logging (the rehearsal: throwaway keys, nothing sent to a cluster)
#   ONAIR_CORE_PROGRAM_ID, ONAIR_CALLS_PROGRAM_ID, ONAIR_PROOF_PROGRAM_ID  for the proof worker (devnet/pubkeys.json)
#   FEEDER_ENABLED      true or false (default false): the agents' feeder (AI verdicts signed by the verdict key, vault snapshots)
#   HOUSE_IDLE_PAUSE_MS whole milliseconds (default 300000): a house channel pauses this long after its last viewer left (0 = always on)
# The code is already unpacked in /opt/onair/app.new (git archive of the commit the workflow ran on). The service keys, when the
# workflow sends them, are in /opt/onair/keys.new (laid out by deploy/indexer/stage-keys.mjs); they are kept in /opt/onair/keys,
# outside the code directory, readable only by uid 1000 (the services' user).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
ROOT=/opt/onair
APP=$ROOT/app
log() { echo "== $*"; }

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[ -d "$ROOT/app.new/deploy" ] || { echo "$ROOT/app.new/deploy is missing: the workflow unpacks the code there first" >&2; exit 1; }
: "${ONAIR_PROGRAM_IDS:?ONAIR_PROGRAM_IDS is required}"

log "packages"
# A fresh VM may still be running cloud-init and apt-daily, which hold the apt lock.
cloud-init status --wait >/dev/null 2>&1 || true
for i in 1 2 3 4 5; do apt-get -o DPkg::Lock::Timeout=600 update -qq && break; [ "$i" = 5 ] && exit 1; sleep 10; done
pkgs="ufw curl ca-certificates openssl unattended-upgrades"
# Docker from Ubuntu's own archive (works on 24.04 and 26.04 without a third-party apt source), unless a Docker with the compose
# plugin is already there (GitHub's runners, where the rehearsal runs this script, ship Docker CE, which docker.io would replace).
docker compose version >/dev/null 2>&1 || pkgs="docker.io docker-compose-v2 $pkgs"
# shellcheck disable=SC2086
apt-get -o DPkg::Lock::Timeout=600 install -y -qq $pkgs >/dev/null
systemctl enable --now docker >/dev/null
docker compose version

log "swap"
if ! swapon --show --noheadings | grep -q .; then
  [ -f /swapfile ] || fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

log "firewall"
# One command per line: under set -e a failed step inside an && chain would not stop the script, and enabling the firewall
# without the SSH rule would lock every later login out.
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 443/udp >/dev/null
# Studio RTMP ingest: MediaMTX takes OBS on 1955 (a publish needs a live session's key, checked by the proof worker); the rest of the
# range stays open for the proof worker's own listeners should MediaMTX be switched off.
ufw allow 1955:1962/tcp >/dev/null
# MediaMTX WebRTC ICE for the phone camera (WHIP): media over UDP, TCP when UDP is blocked.
ufw allow 8189/udp >/dev/null
ufw allow 8189/tcp >/dev/null
ufw show added | grep -q 'allow 22/tcp' || { echo "no SSH rule in ufw, not enabling it" >&2; exit 1; }
ufw --force enable >/dev/null

log "ssh: keys only"
# This script only runs over a key login, so turning passwords off here cannot lock the workflow out.
cat > /etc/ssh/sshd_config.d/10-onair.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
sshd -t
# ssh.socket may start sshd on demand (Ubuntu 24.04+), so the service can be inactive; new logins read the file either way.
systemctl try-reload-or-restart ssh 2>/dev/null || systemctl try-reload-or-restart sshd 2>/dev/null || true

log "code"
mkdir -p "$ROOT"
rm -rf "$ROOT/app.old"
[ -d "$APP" ] && mv "$APP" "$ROOT/app.old"
mv "$ROOT/app.new" "$APP"

log "service keys"
KEYS=$ROOT/keys
if [ -d "$ROOT/keys.new" ]; then
  # Installed in place (same directories), so a running container's bind mount never points at a removed directory.
  mkdir -p "$KEYS"
  cp -a "$ROOT/keys.new/." "$KEYS/"
  # Files no longer in the new set are removed.
  # The proof worker's feed key (proof/feed.json) is made on the box and never leaves it: it is kept.
  (cd "$KEYS" && find . -type f ! -path ./proof/feed.json ! -path ./faucet/faucet.json | while read -r f; do [ -e "$ROOT/keys.new/$f" ] || rm -f "$f"; done)
  rm -rf "$ROOT/keys.new"
fi
if [ -d "$KEYS" ]; then
  mkdir -p "$KEYS/gateway" "$KEYS/agents" "$KEYS/house" "$KEYS/keeper" "$KEYS/settler" "$KEYS/proof" "$KEYS/faucet"
  # Keypair files made here and kept across deploys: the proof worker's feed key and the faucet's key.
  newkey() { # file
    local pem bytes n
    pem=$(mktemp); openssl genpkey -algorithm ed25519 -out "$pem" 2>/dev/null
    bytes=$( { openssl pkey -in "$pem" -outform DER | tail -c 32; openssl pkey -in "$pem" -pubout -outform DER | tail -c 32; } | od -An -v -tu1 | tr -s ' \n' ' ')
    shred -u "$pem"
    n=$(wc -w <<<"$bytes"); [ "$n" -eq 64 ] || { echo "could not make $1 ($n bytes)" >&2; exit 1; }
    printf '[%s]' "$(echo $bytes | tr ' ' ',')" > "$1"
  }
  [ -s "$KEYS/faucet/faucet.json" ] || { newkey "$KEYS/faucet/faucet.json"; echo "faucet key: made"; }
  if [ ! -s "$KEYS/proof/feed.json" ]; then
    # The proof worker's own feed key, made once here (creators register it on chain when they first bond, so it must stay
    # the same across deploys). Written as a Solana keypair file: 32-byte seed then 32-byte public key.
    pem=$(mktemp); openssl genpkey -algorithm ed25519 -out "$pem" 2>/dev/null
    bytes=$( { openssl pkey -in "$pem" -outform DER | tail -c 32; openssl pkey -in "$pem" -pubout -outform DER | tail -c 32; } | od -An -v -tu1 | tr -s ' \n' ' ')
    shred -u "$pem"
    n=$(wc -w <<<"$bytes"); [ "$n" -eq 64 ] || { echo "could not make the proof feed key ($n bytes)" >&2; exit 1; }
    printf '[%s]' "$(echo $bytes | tr ' ' ',')" > "$KEYS/proof/feed.json"
    echo "proof worker feed key: made"
  fi
  # The services run as uid 1000 (the node user in every image); nobody else on the box may read a key.
  chown -R 1000:1000 "$KEYS"
  find "$KEYS" -type d -exec chmod 700 {} +
  find "$KEYS" -type f -exec chmod 600 {} +
  chown root:root "$KEYS"; chmod 711 "$KEYS"
  [ -d "$KEYS/env" ] && { chown -R root:root "$KEYS/env"; chmod 700 "$KEYS/env"; find "$KEYS/env" -type f -exec chmod 600 {} +; }
fi
# Compose mounts ./keys/<service> read-only into each service: point it at the kept keys (the repo only has placeholders there).
rm -rf "$APP/deploy/keys"
if [ -d "$KEYS" ]; then ln -s "$KEYS" "$APP/deploy/keys"; else mkdir -p "$APP/deploy/keys/gateway"; fi
HAVE_HOUSE=0
LATE_FAIL=0
[ -s "$KEYS/house/house-keeper.json" ] && [ -s "$KEYS/house/house-feed.hex" ] && [ -s "$KEYS/keeper/keeper.json" ] && [ -s "$KEYS/settler/settler.json" ] && [ -s "$KEYS/proof/payer.json" ] \
  && [ -n "${HOUSE_STREAMS:-}" ] && [ -n "${HOUSE_AUTHORITY:-}" ] && HAVE_HOUSE=1
ANTHROPIC=""
[ -s "$KEYS/env/anthropic" ] && ANTHROPIC=$(tr -d '\r\n' < "$KEYS/env/anthropic")
HAVE_AI=0
[ -n "$ANTHROPIC" ] && [ -s "$KEYS/agents/screening.json" ] && HAVE_AI=1

log "settings"
# Every value below lands in deploy/.env unquoted: refuse a newline, a single quote, a backtick or a $ (compose would read it as more than one value).
for v in ONAIR_DOMAIN ACME_EMAIL SOLANA_RPC_URL SOLANA_WS_URL HOUSE_RPC_URL INDEXER_CORS_ORIGIN ONAIR_PROGRAM_IDS HOUSE_STREAMS HOUSE_AUTHORITY HOUSE_MARKET_RULES HOUSE_CHAIN ONAIR_CORE_PROGRAM_ID ONAIR_CALLS_PROGRAM_ID ONAIR_PROOF_PROGRAM_ID FAUCET_WATCH; do
  val=${!v:-}
  case "$val" in *$'\n'*|*'$'*|*\'*|*'`'*) echo "$v has a character deploy/.env cannot hold" >&2; exit 1;; esac
done
# Settings the workflow may change (indexer-deploy: FEEDER_ENABLED, HOUSE_IDLE_PAUSE_MS): checked here, defaults when unset.
FEEDER_ENABLED=${FEEDER_ENABLED:-false}
case "$FEEDER_ENABLED" in true|false) ;; *) echo "FEEDER_ENABLED must be true or false" >&2; exit 1;; esac
HOUSE_IDLE_PAUSE_MS=${HOUSE_IDLE_PAUSE_MS:-300000}
[[ "$HOUSE_IDLE_PAUSE_MS" =~ ^[0-9]{1,10}$ ]] || { echo "HOUSE_IDLE_PAUSE_MS must be a whole number of milliseconds" >&2; exit 1; }
umask 077
SECRETS=$ROOT/secrets.env
if [ ! -s "$SECRETS" ]; then
  # Generated once on the box and never copied off it. Only POSTGRES_PASSWORD and the indexer tokens are used by the services started
  # here; the others only satisfy the compose file's required variables for services this box does not run.
  {
    for v in POSTGRES_PASSWORD INDEXER_ADMIN_TOKEN INDEXER_INTERNAL_TOKEN AGENTS_TOKEN GATEWAY_TOKEN GATEWAY_TOKEN_AGENTS GATEWAY_TOKEN_ATTEST \
             GATEWAY_TOKEN_HOUSE GATEWAY_TOKEN_RELAY GATEWAY_TOKEN_SIGNER PROOF_WORKER_TOKEN RELAY_SETTLE_TOKEN; do
      echo "$v=$(openssl rand -hex 32)"
    done
  } > "$SECRETS"
fi
# HOUSE_VIEWERS_TOKEN (the relay's viewer heartbeat to the house runner) was added later: an older secrets.env gets it appended once and keeps it.
grep -q '^HOUSE_VIEWERS_TOKEN=' "$SECRETS" || echo "HOUSE_VIEWERS_TOKEN=$(openssl rand -hex 32)" >> "$SECRETS"
# PROOF_MEDIAMTX_API_PASS (the proof worker's password on MediaMTX's control API, which MediaMTX asks the worker about) came with the
# MediaMTX ingest: generated once, appended to an older secrets.env, never printed.
grep -q '^PROOF_MEDIAMTX_API_PASS=' "$SECRETS" || echo "PROOF_MEDIAMTX_API_PASS=$(openssl rand -hex 32)" >> "$SECRETS"
# MEDIAMTX_TRANSCODER_PASS (MediaMTX's FFmpeg republishes a phone's video with AAC audio to the viewers' path as RTSP user "transcoder";
# the proof worker allows that only with this password) came with the AAC transcode: generated once, appended, never printed.
grep -q '^MEDIAMTX_TRANSCODER_PASS=' "$SECRETS" || echo "MEDIAMTX_TRANSCODER_PASS=$(openssl rand -hex 32)" >> "$SECRETS"
IP=$(curl -4 -fsS --max-time 10 https://api.ipify.org || hostname -I | awk '{print $1}')
# The address is handed to OBS (the RTMP server) and announced to phones for WebRTC (MEDIAMTX_PUBLIC_HOST): an empty answer, an IPv6
# address or anything else that is not an IPv4 address would break both without a sound, so stop here instead.
[[ $IP =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "no public IPv4 address (got '${IP:-}')" >&2; exit 1; }
# The box's global IPv6 address (Hetzner gives every server one), if any: announced to phones for WebRTC next to the IPv4 address. A
# unique-local (fc00::/7) or link-local address is not reachable from the internet and is skipped.
IP6=$(ip -6 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -Eiv '^f[cd]' | head -1 || true)
[[ ${IP6:-} =~ ^[0-9a-fA-F:]+$ ]] || IP6=
DOMAIN=${ONAIR_DOMAIN:-${IP//./-}.sslip.io}
{
  cat "$SECRETS"
  echo "ONAIR_DOMAIN=$DOMAIN"
  # Compose requires a value; the Caddyfile's email line is removed below when none was given.
  echo "ACME_EMAIL=${ACME_EMAIL:-unused@invalid}"
  echo "SOLANA_RPC_URL=${SOLANA_RPC_URL:-https://api.devnet.solana.com}"
  # With a custom RPC and no websocket given, leave SOLANA_WS_URL empty: the indexer derives it from the RPC URL.
  if [ -n "${SOLANA_WS_URL:-}" ]; then echo "SOLANA_WS_URL=$SOLANA_WS_URL"
  elif [ -z "${SOLANA_RPC_URL:-}" ]; then echo "SOLANA_WS_URL=wss://api.devnet.solana.com"
  else echo "SOLANA_WS_URL="; fi
  echo "ONAIR_PROGRAM_IDS=$ONAIR_PROGRAM_IDS"
  echo "INDEXER_CORS_ORIGIN=${INDEXER_CORS_ORIGIN:-*}"
  echo "INDEXER_TRUST_PROXY=true"
  # House runner (keys mounted at /keys from keys/house), keeper and settler (their compose defaults point at keys/keeper, keys/settler).
  echo "CHAIN_ADAPTER=${HOUSE_CHAIN:-solana}"
  echo "HOUSE_BEACON_MODE=drand"
  echo "HOUSE_KEEPER_KEYPAIR=/keys/house-keeper.json"
  echo "HOUSE_FEED_KEY_FILE=/keys/house-feed.hex"
  echo "HOUSE_AUTHORITY=${HOUSE_AUTHORITY:-}"
  echo "HOUSE_STREAMS=${HOUSE_STREAMS:-}"
  # The house market(s) whose verdict the house runner writes from its own Botball state, each with its named rule (empty = none).
  echo "HOUSE_MARKET_RULES=${HOUSE_MARKET_RULES:-}"
  # Every service on this box shares one address on the RPC (the public devnet RPC rate limits per address): crank less often.
  # The keeper's pass lists program accounts (getProgramAccounts, the most rate-limited call on the public RPC), so it runs every 20 s,
  # the settler every 5 s, leaving the house runner's open_call room. A private RPC (DEVNET_RPC_URL) lifts this; the house runner also gets
  # 18 s for an open_call to confirm (OPEN_TIMEOUT_MS = 20 s betting + 18 s). Perp mark pokes run every 2 s: a trade needs a landed sample
  # at least every 5 s over the last 15 s, so at 3 s one dropped poke already stops trading for 15 s. They read the perp list only every
  # 30 s, never wait on that read, and go out through the private RPC too (compose.box.yml: KEEPER_POKE_RPC_URL).
  echo "KEEPER_INTERVAL_MS=${KEEPER_INTERVAL_MS:-20000}"
  echo "KEEPER_POKE_MS=${KEEPER_POKE_MS:-2000}"
  # The keeper's proof scans (disputes, verdicts, panels: getProgramAccounts, 10 credits each on a metered RPC) run every 6th pass (2 min); their deadlines are hours.
  echo "KEEPER_SLOW_EVERY=${KEEPER_SLOW_EVERY:-6}"
  # A closeouts pass (every 15th keeper pass, 5 min) reads at most this many accounts of each kind, one call each: 200 was a burst on the shared public RPC.
  echo "KEEPER_CLOSE_SCAN=${KEEPER_CLOSE_SCAN:-40}"
  echo "SETTLER_INTERVAL_MS=${SETTLER_INTERVAL_MS:-5000}"
  echo "OPEN_TIMEOUT_MS=${OPEN_TIMEOUT_MS:-38000}"
  # The house runner's own RPC (its open_call is the one step with a deadline): a private devnet endpoint when HOUSE_RPC_URL is set
  # (the DEVNET_HOUSE_RPC_URL secret), so the other services' polling stays on the public RPC and off its credit budget.
  echo "HOUSE_SOLANA_RPC_URL=${HOUSE_RPC_URL:-${SOLANA_RPC_URL:-https://api.devnet.solana.com}}"
  # The web app's RPC gate (/rpc) forwards to the same private endpoint, within its own budget; reads fall back to the public RPC.
  echo "RPCGATE_UPSTREAM=${HOUSE_RPC_URL:-${SOLANA_RPC_URL:-https://api.devnet.solana.com}}"
  echo "RPCGATE_FALLBACK=https://api.devnet.solana.com"
  # Browsers on the web app's origin open the relay's sockets and post coin screenings to the agents.
  # A venue's phones are one address: the relay's per-address socket cap (24, about 8 phones at 3 sockets each) is raised for the demo.
  echo "RELAY_MAX_SOCKETS_PER_IP=${RELAY_MAX_SOCKETS_PER_IP:-150}"
  # Devnet fee faucet: a venue is one address too (the defaults were 3 grants an hour per address and 3 SOL a day). 0.1 SOL per grant.
  echo "FAUCET_PER_IP_HOUR=${FAUCET_PER_IP_HOUR:-60}"
  echo "FAUCET_DAILY_LAMPORTS=${FAUCET_DAILY_LAMPORTS:-6000000000}"
  echo "FAUCET_WATCH=${FAUCET_WATCH:-}"
  echo "RELAY_CORS_ORIGIN=${INDEXER_CORS_ORIGIN:-}"
  echo "AGENTS_STUDIO_ORIGINS=${INDEXER_CORS_ORIGIN:-}"
  # Agents: Studio coin screening, and AI verdicts when FEEDER_ENABLED=true. The screening and verdict keys are real; the vault roles get
  # throwaway keys (on no vault's signer list), so nothing signs for a vault from this box even with the feeder on.
  echo "AGENTS_CHAIN=${HOUSE_CHAIN:-solana}"
  echo "AGENT_DEV_KEYS=true"
  echo "FEEDER_ENABLED=$FEEDER_ENABLED"
  echo "HOUSE_IDLE_PAUSE_MS=$HOUSE_IDLE_PAUSE_MS"
  # Show Coin metadata (GET /api/v1/coin-meta/<mint>.json and .svg, built by the indexer): the absolute base the JSON's image points at, and the
  # prefix the coin screener does not fetch (the document does not exist before the coin is registered; the indexer builds it from the screened fields).
  echo "COIN_META_PUBLIC_BASE=https://$DOMAIN/api/v1/coin-meta"
  echo "SCREENING_SKIP_URI_PREFIX=https://$DOMAIN/api/v1/coin-meta/"
  # The screener's digest of the description it judged (GET /studio/screening/<mint>): the indexer serves a coin's pitch in that document only when it
  # matches. Without the agents on this box no pitch is served (the name and symbol come from the chain either way).
  if [ "$HAVE_AI" = 1 ]; then echo "SCREENING_RESULTS_URL=http://agents:8788/studio/screening"; else echo "SCREENING_RESULTS_URL="; fi
  echo "ANTHROPIC_API_KEY=$ANTHROPIC"
  # The house runner's AI (Botball coaches, the Engine Room's AI game): only when the gateway runs on this box, with the house's own token.
  if [ "$HAVE_AI" = 1 ] && [ "$HAVE_HOUSE" = 1 ]; then
    echo "HOUSE_AI_GATEWAY_URL=http://ai-gateway:8787"
    echo "HOUSE_AI_GATEWAY_TOKEN=$(sed -n 's/^GATEWAY_TOKEN_HOUSE=//p' "$SECRETS")"
  else
    echo "HOUSE_AI_GATEWAY_URL="
    echo "HOUSE_AI_GATEWAY_TOKEN="
  fi
  # The gateway's own monthly stop for the site's key (USD). Set a spend limit in the Anthropic console as well: that one is the hard stop.
  echo "GATEWAY_MONTHLY_CAP_USD=${GATEWAY_MONTHLY_CAP_USD:-5}"
  # The judging-week route plays the AI chess with a larger model and a 25 s deadline: the house runner gives each move 2 s, so on this box
  # every such call would time out (and still bill). Keep the house's AI on its everyday model.
  echo "GATEWAY_JUDGING_WEEK=${GATEWAY_JUDGING_WEEK:-off}"
  # Proof worker: Studio routes on (wallet-signed, audience = its public URL, which the web build signs as VITE_PROOF_STUDIO_AUDIENCE),
  # the keeper pays FrameRoot rent, creators stream to rtmp://<this box>:<1955-1962>/live.
  echo "PROOF_CHAIN=${HOUSE_CHAIN:-solana}"
  echo "PROOF_FEED_KEYPAIRS=/keys/feed.json"
  echo "PROOF_PAYER_KEYPAIR=/keys/payer.json"
  echo "PROOF_STUDIO=on"
  echo "PROOF_STUDIO_AUDIENCE=https://$DOMAIN/proof"
  echo "ONAIR_CORE_PROGRAM_ID=${ONAIR_CORE_PROGRAM_ID:-}"
  echo "ONAIR_CALLS_PROGRAM_ID=${ONAIR_CALLS_PROGRAM_ID:-}"
  echo "ONAIR_PROOF_PROGRAM_ID=${ONAIR_PROOF_PROGRAM_ID:-}"
  # Devnet: the payer covers frame fees for every bonded creator, Play (points) bonds included; PROOF_PAYER_DAILY_LAMPORTS caps the day.
  echo "PROOF_PAYER_MIN_BOND_LAMPORTS=0"
  echo "PROOF_PAYER_BOND_MULTIPLE=0"
  # Creators' video goes through MediaMTX (deploy/mediamtx.yml): OBS dials rtmp://<this box>:1955/<stream address>?user=publisher&pass=<key>,
  # the phone posts WHIP to https://<domain>/whip/src/<stream address>/whip (its Opus audio is re-encoded to AAC by MediaMTX's FFmpeg), viewers play https://<domain>/hls/<stream address>/index.m3u8, and the proof worker
  # reads each session's frames over RTSP inside the compose network. The worker's own Studio listeners move off the public ports.
  echo "PROOF_STUDIO_RTMP_BIND=127.0.0.1"
  echo "PROOF_STUDIO_RTMP_HOST_PORTS=21955-21962"
  echo "PROOF_STUDIO_RTMP_PUBLIC=rtmp://$IP:{port}/live"
  echo "PROOF_MEDIAMTX_RTSP=rtsp://mediamtx:8554"
  echo "PROOF_MEDIAMTX_API=http://mediamtx:9997"
  echo "PROOF_PUBLIC_RTMP=rtmp://$IP:1955"
  echo "PROOF_PUBLIC_WHIP=https://$DOMAIN/whip"
  echo "PROOF_PUBLIC_HLS=https://$DOMAIN/hls"
  echo "MEDIAMTX_RTMP_BIND=0.0.0.0"
  echo "MEDIAMTX_RTMP_PORT=1955"
  echo "MEDIAMTX_ICE_BIND=0.0.0.0"
  # ICE published on every address (IPv6 too), and the box's global IPv6 announced next to its IPv4: phones on IPv6-only mobile networks
  # (T-Mobile, Mint and others in the US) cannot always reach an IPv4-only WebRTC address.
  echo "MEDIAMTX_ICE_PUBLISH="
  echo "MEDIAMTX_PUBLIC_HOST=$IP${IP6:+,$IP6}"
  # Caddy's CORS answer on /whip and /hls: the web app's origin (one origin, not a list).
  echo "MEDIA_CORS_ORIGIN=${INDEXER_CORS_ORIGIN:-https://bigbenny1231.github.io}"
} > "$APP/deploy/.env"
# The house runner and the relay build from the repository root: keep the settings and the keys out of that build context.
printf 'deploy/.env\ndeploy/keys\ndeploy/keys/**\n' > "$APP/.dockerignore"
chmod 600 "$APP/deploy/.env"
if [ -z "${ACME_EMAIL:-}" ]; then
  sed -i '/^[[:space:]]*email {\$ACME_EMAIL}[[:space:]]*$/d' "$APP/deploy/Caddyfile"
fi

log "start caddy, postgres, indexer (domain $DOMAIN)"
cd "$APP/deploy"
dc() { docker compose --env-file .env -f docker-compose.yml -f indexer/compose.box.yml --profile wave2 "$@"; }
# --no-deps everywhere: each service is started on purpose below (the gateway's Ollama dependency is never started on this box).
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$(dc ps -q "$1")" 2>/dev/null || echo starting; }
wait_healthy() { # service, tries of 5 s
  local st=starting
  for _ in $(seq 1 "$2"); do st=$(health "$1"); [ "$st" = healthy ] && return 0; sleep 5; done
  dc ps; dc logs --tail 80 "$1"; echo "$1 did not turn healthy ($st)" >&2; return 1
}
dc up -d --build --no-deps postgres
wait_healthy postgres 24
dc up -d --build --no-deps indexer
# Caddy bind-mounts ./Caddyfile, and the app directory was just replaced: recreate it so it reads the new file (certificates live in
# the caddy_data volume and are kept).
dc up -d --build --force-recreate --no-deps caddy
wait_healthy indexer 60
# The app's RPC gate (/rpc): the web app sends every Solana call here, so it starts whatever else this box runs.
dc up -d --build --force-recreate --no-deps rpcgate
wait_healthy rpcgate 36

log "house stream labels"
dc exec -T -e ONAIR_BOOTSTRAP_JSON="$(cat "$APP/devnet/bootstrap.json")" indexer node --input-type=module - < indexer/seed-meta.mjs

if [ "$HAVE_AI" = 1 ] && [ "$HAVE_HOUSE" = 1 ]; then
  # Before the house runner: it reads the gateway's fingerprint at start and commits it in the house config root.
  log "start AI gateway"
  dc up -d --build --force-recreate --no-deps ai-gateway
  # Not fatal here: a gateway that does not come up must not keep the house services on old keys. The runner then plays scripted
  # coaches and engine chess (it only logs that the gateway's fingerprint is unreadable), and the deploy still fails at the end.
  wait_healthy ai-gateway 36 || LATE_FAIL=1
fi

if [ "$HAVE_HOUSE" = 1 ]; then
  log "start house runner, relay, proof worker, keeper, settler (chain: ${HOUSE_CHAIN:-solana})"
  # --force-recreate: the services read their keys at start, so every deploy starts them with the keys it just installed.
  dc up -d --build --force-recreate --no-deps house-runner
  wait_healthy house-runner 36
  dc up -d --build --no-deps relay
  wait_healthy relay 36
  # MediaMTX first (the worker reads from it), recreated so it reads the new mediamtx.yml and mediamtx-aac.sh. No healthcheck:
  # it must simply be running and not restarting.
  # A box set up before MediaMTX has the proof worker on the host's 1955 (its own Studio listeners): stop it first, or MediaMTX cannot take
  # the port ("port is already allocated") and set -e ends the deploy before the worker is recreated on its new ports below.
  dc stop proof-worker >/dev/null 2>&1 || true
  dc up -d --force-recreate --no-deps mediamtx
  sleep 3
  st=$(health mediamtx)
  [ "$st" = running ] || { dc logs --tail 60 mediamtx; echo "mediamtx is not running ($st)" >&2; LATE_FAIL=1; }
  dc up -d --build --force-recreate --no-deps proof-worker
  wait_healthy proof-worker 36
  dc up -d --build --force-recreate --no-deps keeper settler faucet
  sleep 30
  wait_healthy faucet 24
  for s in keeper settler; do
    id=$(dc ps -q "$s")
    st=$(health "$s"); rc=$(docker inspect -f '{{.RestartCount}}' "$id" 2>/dev/null || echo 0)
    # Not fatal yet: the AI gateway and agents below must still start, or one flaky keeper boot would also switch coin screening off.
    [ "$st" = running ] && [ "$rc" = 0 ] || { dc logs --tail 60 "$s"; echo "$s is not running steadily ($st, $rc restarts)" >&2; LATE_FAIL=1; }
  done
else
  log "no service keys: house runner, relay, keeper, settler and proof worker stay off"
  dc rm -sf house-runner relay keeper settler proof-worker mediamtx faucet >/dev/null 2>&1 || true
fi

if [ "$HAVE_AI" = 1 ] && [ "$HAVE_HOUSE" = 1 ]; then
  log "start agents (Studio coin screening)"
  dc up -d --build --force-recreate --no-deps agents
  wait_healthy agents 36
else
  log "no AI key: coin screening stays off (the AI gateway and the agents are not started)"
  dc rm -sf agents ai-gateway >/dev/null 2>&1 || true
fi
dc ps
rm -rf "$ROOT/app.old"
[ "$LATE_FAIL" = 0 ] || { echo "a service above is not steady: see its log lines" >&2; exit 1; }

log "housekeeping (disk)"
# Every deploy builds new images and leaves the old layers behind, and the house runner writes one replay bundle per window and never deletes
# them (about 5000 a day on three streams): without this an 80 GB disk fills over a few days and Postgres and Docker stop together.
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --filter until=24h >/dev/null 2>&1 || true
cat > /etc/cron.hourly/onair-disk <<'CRONEOF'
#!/bin/sh
# Hourly: at 80% disk, drop house replay bundles older than 6 h (older than 3 days at 70%), old images and build cache.
use=$(df --output=pcent /var/lib/docker | tail -1 | tr -dc 0-9)
dir=/var/lib/docker/volumes/onair_house_data/_data/bundles
if [ -d "$dir" ]; then
  if [ "${use:-0}" -ge 80 ]; then find "$dir" -type f -mmin +360 -delete; docker image prune -af --filter until=24h >/dev/null 2>&1; docker builder prune -af >/dev/null 2>&1
  elif [ "${use:-0}" -ge 70 ]; then find "$dir" -type f -mtime +3 -delete; fi
fi
journalctl --vacuum-size=200M >/dev/null 2>&1
exit 0
CRONEOF
chmod 755 /etc/cron.hourly/onair-disk
# The faucet's public address, for indexer-deploy's top-up step (base58 of the public half of the keypair file).
[ -s "$KEYS/faucet/faucet.json" ] && python3 -c 'import json,sys
b=bytes(json.load(open(sys.argv[1]))[32:]); A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; n=int.from_bytes(b,"big"); s=""
while n: n,r=divmod(n,58); s=A[r]+s
print("FAUCET_ADDRESS="+"1"*(len(b)-len(b.lstrip(b"\0")))+s)' "$KEYS/faucet/faucet.json"
echo "ONAIR_INDEXER_URL=https://$DOMAIN/api"
