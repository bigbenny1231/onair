#!/usr/bin/env bash
# Runs ON the indexer box, as root, from .github/workflows/indexer-deploy.yml (never by hand on a laptop).
# Idempotent: every run brings the box to the same state, keeps the secrets it generated the first time and the Postgres data.
#
# Brings up only the indexer part of deploy/docker-compose.yml: Caddy (TLS + /api/* with the same route rules as the full stack),
# Postgres and the indexer. It fits a 4 GB box; the AI gateway, agents and Ollama are not started here.
#
# Inputs (environment, set by the workflow):
#   ONAIR_DOMAIN        public name Caddy gets a certificate for (default: <ip with dashes>.sslip.io, no DNS setup needed)
#   ACME_EMAIL          optional; empty = Caddy registers with Let's Encrypt without an email address
#   SOLANA_RPC_URL      devnet RPC (default https://api.devnet.solana.com)
#   SOLANA_WS_URL       its websocket (default wss://api.devnet.solana.com)
#   INDEXER_CORS_ORIGIN the web app's origin
#   ONAIR_PROGRAM_IDS   JSON {program: id} of the seven programs
# The code is already unpacked in /opt/onair/app.new (git archive of the commit the workflow ran on).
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

log "settings"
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
IP=$(curl -4 -fsS --max-time 10 https://api.ipify.org || hostname -I | awk '{print $1}')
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
} > "$APP/deploy/.env"
chmod 600 "$APP/deploy/.env"
if [ -z "${ACME_EMAIL:-}" ]; then
  sed -i '/^[[:space:]]*email {\$ACME_EMAIL}[[:space:]]*$/d' "$APP/deploy/Caddyfile"
fi

log "start caddy, postgres, indexer (domain $DOMAIN)"
cd "$APP/deploy"
docker compose --env-file .env --profile wave2 up -d --build caddy postgres indexer
# Caddy bind-mounts ./Caddyfile, and the app directory was just replaced: recreate it so it reads the new file (certificates live in
# the caddy_data volume and are kept).
docker compose --env-file .env --profile wave2 up -d --force-recreate --no-deps caddy
for i in $(seq 1 60); do
  st=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose --env-file .env --profile wave2 ps -q indexer)" 2>/dev/null || echo starting)
  [ "$st" = healthy ] && break
  sleep 5
done
docker compose --env-file .env --profile wave2 ps
[ "$st" = healthy ] || { docker compose --env-file .env --profile wave2 logs --tail 80 indexer; echo "indexer did not turn healthy" >&2; exit 1; }
rm -rf "$ROOT/app.old"
echo "ONAIR_INDEXER_URL=https://$DOMAIN/api"
