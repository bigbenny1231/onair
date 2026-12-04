#!/usr/bin/env bash
# Full local stack on real services, with the app in VITE_DATA=solana mode.
#
#   scripts/dev/fullstack.sh          start everything and keep it running (Ctrl-C stops it all)
#   scripts/dev/fullstack.sh smoke    start everything, run scripts/dev/fullstack-smoke.mjs, stop
#
# What runs (ports offset by FS_PORT_BASE, default 28000, so it can sit next to other stacks):
#   solana-test-validator  Docker (solanafoundation/anchor:v1.0.2), every program in target/deploy plus
#                          pm_amm, mpl_noop and Meteora DBC at their real addresses     rpc :$BASE+899
#                          The seven Onair programs load as UPGRADEABLE with the bootstrap admin as upgrade
#                          authority: every init gate requires that wallet (target/fullstack/chain/admin.json)
#   bootstrap              config, mints, mode vaults, treasuries, the house creator and its three streams,
#                          a bonded creator stream (services/indexer src/dev/bootstrap.ts); then the view
#                          seed (src/dev/seed.ts): the four Play quorum vaults, a bonded house pm-AMM market
#                          with liquidity (app id s8), its BOTS-SWEEP perp and the house BOTS coin on a DBC
#                          pool; keys under target/fullstack/chain only
#   postgres               Docker (postgres:17.6-bookworm, tmpfs)                        :$BASE+432
#   indexer + keeper       services/indexer                                              :$BASE+790
#   ai-gateway             dry run (deterministic stand-in models, no provider keys)      :$BASE+787
#   house-runner           CHAIN_ADAPTER=solana, local test beacon (offline, not drand)   :$BASE+788
#   agents                 AGENTS_CHAIN=solana with dev keys, AI through the dry-run gateway :$BASE+789
#   proof-worker           PROOF_CHAIN=solana, Studio on (RTMP ingest ports bind per session) :$BASE+791
#   relay                  house fan-out, Bridge feeds, chat (RELAY_MODERATION=logging: offline)  :$BASE+795
#   settler                services/indexer settler: puts the relay's Bridge settles on chain (fee payer key only)
#   web                    the app built with VITE_DATA=solana (burner wallet on localnet), vite preview :$BASE+173
#
# Needs: Docker with the two images above, node 22, the program .so files in target/deploy
# (copy the prebuilt ones or run scripts/chain/build.sh), and node_modules in the root, packages/house-sim,
# services/{indexer,house-runner,agents,ai-gateway,proof-worker,relay} and apps/bridge.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
MODE=${1:-run}
B=${FS_PORT_BASE:-28000}
RPC_PORT=$((B + 899)); PG_PORT=$((B + 432))
GW_PORT=$((B + 787)); HOUSE_PORT=$((B + 788)); AGENTS_PORT=$((B + 789)); IDX_PORT=$((B + 790)); PROOF_PORT=$((B + 791)); RELAY_PORT=$((B + 795)); WEB_PORT=$((B + 173))
RPC="http://127.0.0.1:$RPC_PORT"; RPC_WS="ws://127.0.0.1:$((RPC_PORT + 1))"
RUN="$ROOT/target/fullstack"; LOGS="$RUN/logs"; KEYS="$RUN/chain"
VAL="onair-fs-validator-$B"; PG="onair-fs-pg-$B"; SMOKE="onair-fs-smoke-$B"
rm -rf "$RUN"; mkdir -p "$LOGS" "$KEYS" "$RUN/house" "$RUN/proof" "$RUN/gateway" "$RUN/agents" "$RUN/relay"
ADMIN_TOKEN=$(node -e 'process.stdout.write(require("crypto").randomBytes(16).toString("hex"))')
INTERNAL_TOKEN=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
SETTLE_TOKEN=$(node -e 'process.stdout.write(require("crypto").randomBytes(16).toString("hex"))')
PIDS=()

log() { printf '[fullstack %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
cleanup() {
  log "stopping"
  # each service runs in its own process group (setsid), so npx and its children stop too
  for p in "${PIDS[@]}"; do kill -- "-$p" 2>/dev/null || kill "$p" 2>/dev/null || true; done
  docker rm -f "$SMOKE" "$VAL" "$PG" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM
wait_for() { # url seconds
  for _ in $(seq 1 "$2"); do curl -fsS -o /dev/null "$1" 2>/dev/null && return 0; sleep 1; done
  log "timed out waiting for $1"; return 1
}
start() { # name dir env... -- cmd...
  local name=$1 dir=$2; shift 2
  local envs=(); while [ "$1" != "--" ]; do envs+=("$1"); shift; done; shift
  (cd "$dir" && exec setsid env "${envs[@]}" "$@") >"$LOGS/$name.log" 2>&1 &
  PIDS+=($!)
  log "$name started (log: target/fullstack/logs/$name.log)"
}

# ---- services that run from dist/ (built once; dist/ is gitignored)
for svc in ai-gateway agents proof-worker; do
  [ -f "services/$svc/dist/main.js" ] || (cd "services/$svc" && npm run build >"$LOGS/build-$svc.log" 2>&1) || { echo "build of services/$svc failed: $LOGS/build-$svc.log" >&2; exit 1; }
done

# ---- programs and validator
id() { grep -oP "^\s*$1: address\(\"\K[1-9A-HJ-NP-Za-km-z]+" packages/onair-sdk/src/constants.ts; }
PROGRAMS=("$(id core) onair_core" "$(id calls) onair_calls" "$(id proof) onair_proof" "$(id markets) onair_markets" "$(id perps) onair_perps"
  "$(id coins) onair_coins" "$(id vaults) quorum_vaults" "$(id pmAmm) pm_amm" "$(id tokenMetadata) mpl_noop" "$(id dbc) dynamic_bonding_curve")
# The init gates (core initialize, calls/coins init_config, vaults init_registry) accept only the programs' UPGRADE
# AUTHORITY, so the seven Onair programs load as upgradeable with the bootstrap admin as authority. The admin key is
# made here (local test key, under target/ only) and the bootstrap signs with it.
ADMIN_ADDR=$(cd services/indexer && node src/dev/admin-key.ts "$KEYS/admin.json")
BPF=()
for p in "${PROGRAMS[@]}"; do
  set -- $p
  [ -f "target/deploy/$2.so" ] || { echo "target/deploy/$2.so missing: copy the prebuilt programs or run scripts/chain/build.sh" >&2; exit 1; }
  case "$2" in
    onair_*|quorum_vaults) BPF+=(--upgradeable-program "$1" "target/deploy/$2.so" "$ADMIN_ADDR") ;;
    *) BPF+=(--bpf-program "$1" "target/deploy/$2.so") ;;
  esac
done
docker rm -f "$VAL" "$PG" >/dev/null 2>&1 || true
# Agave's accounts-db needs io_uring, which Docker's default seccomp profile blocks.
docker run -d --rm --name "$VAL" --security-opt seccomp=unconfined --network host -v "$ROOT":/w -w /w solanafoundation/anchor:v1.0.2 \
  bash -lc "solana-test-validator --reset --quiet --ledger /tmp/ledger --limit-ledger-size 50000000 --rpc-port $RPC_PORT --faucet-port $((RPC_PORT + 1001)) --gossip-port $((RPC_PORT - 889)) --dynamic-port-range $((RPC_PORT - 879))-$((RPC_PORT - 779)) ${BPF[*]}" >/dev/null
log "validator starting on $RPC"
docker run -d --rm --name "$PG" -e POSTGRES_PASSWORD=onair -e POSTGRES_USER=onair -e POSTGRES_DB=onair -p 127.0.0.1:$PG_PORT:5432 --tmpfs /var/lib/postgresql/data postgres:17.6-bookworm >/dev/null
DB="postgres://onair:onair@127.0.0.1:$PG_PORT/onair"
for _ in $(seq 1 150); do
  [ "$(curl -fsS -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getBlockHeight"}' "$RPC" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).result>2))}catch{}})')" = true ] && break
  sleep 1
done
log "validator up"

# ---- bootstrap: config, mints, vaults, house creator and streams, then the view seed (keys only under target/)
(cd services/indexer && SOLANA_RPC_URL="$RPC" BOOTSTRAP_OUT="$KEYS" BOOTSTRAP_ADMIN_KEYPAIR="$KEYS/admin.json" node src/dev/bootstrap.ts) >"$LOGS/bootstrap.log" 2>&1
CHAIN="$KEYS/chain.json"
j() { node -e "const c=require('$CHAIN');process.stdout.write(String($1))"; }
HOUSE_STREAMS="botball:$(j c.houseStreams.botball),engine-room:$(j "c.houseStreams['engine-room']"),hilo:$(j c.houseStreams.hilo)"
node -e "const k=require('$KEYS/houseFeed.json');require('fs').writeFileSync('$KEYS/houseFeed.seed',Buffer.from(k.slice(0,32)).toString('hex'),{mode:0o600})"
log "bootstrapped: house streams $HOUSE_STREAMS"

# ---- postgres + indexer + keeper
for _ in $(seq 1 60); do docker exec "$PG" pg_isready -U onair >/dev/null 2>&1 && break; sleep 1; done
start indexer services/indexer DATABASE_URL="$DB" SOLANA_RPC_URL="$RPC" SOLANA_WS_URL="$RPC_WS" PORT=$IDX_PORT HOST=127.0.0.1 INDEXER_ADMIN_TOKEN="$ADMIN_TOKEN" INDEXER_INTERNAL_TOKEN="$INTERNAL_TOKEN" INDEXER_FINALITY_MS=2000 -- node src/main.ts
wait_for "http://127.0.0.1:$IDX_PORT/healthz" 60
# Labels that are not on chain: app slugs and titles for the house streams, the house creator's name.
node -e "
const c=require('$CHAIN'); const t={botball:'Botball','engine-room':'Engine Room',hilo:'Higher or Lower'}; const r={botball:'botball','engine-room':'chess',hilo:'cards'};
const items=Object.entries(c.houseStreams).map(([slug,id])=>({kind:'stream',id,data:{slug,title:t[slug],renderer:r[slug],category:'House'}}));
items.push({kind:'creator',id:c.houseCreator,data:{name:'Onair House',handle:'@onair'}});
if(c.seeded){items.push({kind:'market',id:c.seeded.market.link,data:{slug:c.seeded.market.slug,question:'Blue leads the Botball match when this market closes'}});items.push({kind:'coin',id:c.seeded.coin.mint,data:{sym:c.seeded.coin.sym}});}
fetch('http://127.0.0.1:$IDX_PORT/v1/admin/meta',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer $ADMIN_TOKEN'},body:JSON.stringify({items})}).then(async r=>{if(!r.ok)throw new Error(await r.text());console.log('meta',await r.text())});
" >>"$LOGS/bootstrap.log" 2>&1
start keeper services/indexer SOLANA_RPC_URL="$RPC" KEEPER_KEYPAIR="$KEYS/keeper.json" KEEPER_INTERVAL_MS=2000 -- node src/keeper/main.ts

# ---- AI gateway (dry run), house runner, agents, proof worker, relay
start ai-gateway services/ai-gateway PORT=$GW_PORT HOST=127.0.0.1 GATEWAY_DRY_RUN=true GATEWAY_ALLOW_NO_AUTH=true GATEWAY_DATA_DIR="$RUN/gateway" -- node dist/main.js
wait_for "http://127.0.0.1:$GW_PORT/healthz" 30 || true
start house-runner services/house-runner PORT=$HOUSE_PORT HOST=127.0.0.1 DATA_DIR="$RUN/house" BEACON_MODE=local HOUSE_CLOCK=chain CHAIN_ADAPTER=solana SOLANA_RPC_URL="$RPC" \
  HOUSE_KEEPER_KEYPAIR="$KEYS/keeper.json" HOUSE_AUTHORITY="$(j c.houseKey)" HOUSE_STREAMS="$HOUSE_STREAMS" HOUSE_FEED_KEY_FILE="$KEYS/houseFeed.seed" \
  AI_GATEWAY_URL="http://127.0.0.1:$GW_PORT" PUBLIC_BASE_URL="http://127.0.0.1:$HOUSE_PORT" -- node src/main.ts
wait_for "http://127.0.0.1:$HOUSE_PORT/health" 60
start agents services/agents PORT=$AGENTS_PORT HOST=127.0.0.1 AGENTS_CHAIN=solana SOLANA_RPC_URL="$RPC" AGENT_DEV_KEYS=true AGENT_KEYS_DIR="$RUN/agents" AGENTS_ALLOW_NO_AUTH=true INDEXER_URL="http://127.0.0.1:$IDX_PORT" INDEXER_INTERNAL_TOKEN="$INTERNAL_TOKEN" \
  GATEWAY_URL="http://127.0.0.1:$GW_PORT" AGENTS_STUDIO_AUDIENCE="http://127.0.0.1:$AGENTS_PORT/studio" AGENTS_STUDIO_ORIGINS="http://127.0.0.1:$WEB_PORT,http://localhost:$WEB_PORT" -- node dist/main.js
start proof-worker services/proof-worker PORT=$PROOF_PORT HOST=127.0.0.1 PROOF_CHAIN=solana SOLANA_RPC_URL="$RPC" PROOF_FEED_KEYPAIRS="$KEYS/creatorFeed.json" PROOF_PAYER_KEYPAIR="$KEYS/keeper.json" \
  PROOF_DATA_DIR="$RUN/proof" PROOF_ALLOW_NO_AUTH=true PROOF_PUBLIC_BASE="http://127.0.0.1:$PROOF_PORT" \
  PROOF_STUDIO=on PROOF_STUDIO_RTMP_PORT_BASE=$((B + 955)) -- node dist/main.js
# The chat sign-in names the relay origin the page dials (P6-06 / P5-06): the relay must know the same one, so it is derived from the
# very URL the web build gets (VITE_RELAY_URL), never typed twice.
VITE_RELAY_URL_VALUE="http://127.0.0.1:$RELAY_PORT"
RELAY_ORIGIN=$(node -e 'process.stdout.write(new URL(process.argv[1]).origin)' "$VITE_RELAY_URL_VALUE")
start relay services/relay PORT=$RELAY_PORT HOST=127.0.0.1 INDEXER_URL="http://127.0.0.1:$IDX_PORT" INDEXER_ADMIN_TOKEN="$ADMIN_TOKEN" INDEXER_INTERNAL_TOKEN="$INTERNAL_TOKEN" RELAY_PUBLIC_ORIGIN="$RELAY_ORIGIN" HOUSE_FEED_URL="ws://127.0.0.1:$HOUSE_PORT/feed" \
  GATEWAY_URL="http://127.0.0.1:$GW_PORT" RELAY_MODERATION=logging RELAY_CORS_ORIGIN="http://127.0.0.1:$WEB_PORT,http://localhost:$WEB_PORT" RELAY_SETTLE_TOKEN="$SETTLE_TOKEN" RELAY_SETTLE_QUEUE="$RUN/relay/settle-queue.json" -- node src/main.ts
wait_for "http://127.0.0.1:$RELAY_PORT/health" 30
# The settler puts each Bridge settle the relay accepted on chain (signs only as fee payer with its own funded key).
start settler services/indexer SOLANA_RPC_URL="$RPC" SETTLER_KEYPAIR="$KEYS/settler.json" RELAY_WS_URL="ws://127.0.0.1:$RELAY_PORT/settlers" RELAY_SETTLE_TOKEN="$SETTLE_TOKEN" SETTLER_INTERVAL_MS=1000 -- node src/settler/main.ts

# ---- the app in solana mode: a production build served by vite preview (FS_WEB=dev for the dev server)
VITE_ENV=(VITE_DATA=solana VITE_CLUSTER=localnet VITE_RPC_URL="$RPC" VITE_RPC_WS="$RPC_WS" VITE_INDEXER_URL="http://127.0.0.1:$IDX_PORT"
  VITE_RELAY_URL="$VITE_RELAY_URL_VALUE" VITE_PROOF_URL="http://127.0.0.1:$PROOF_PORT" VITE_AGENTS_URL="http://127.0.0.1:$AGENTS_PORT" VITE_SESSION_KEYS=off)
if [ "${FS_WEB:-build}" = dev ]; then
  start web . "${VITE_ENV[@]}" -- npx vite --port $WEB_PORT --strictPort --host 127.0.0.1
else
  log "building the app (VITE_DATA=solana)"
  npm run stockfish:copy >"$LOGS/stockfish-copy.log" 2>&1 || log "stockfish copy failed (the replay check falls back to the signature chain)"
  env "${VITE_ENV[@]}" npx vite build --outDir "$RUN/web" --emptyOutDir >"$LOGS/web-build.log" 2>&1
  start web . -- npx vite preview --outDir "$RUN/web" --port $WEB_PORT --strictPort --host 127.0.0.1
fi
wait_for "http://127.0.0.1:$WEB_PORT/" 60
cat >"$RUN/env.json" <<EOF
{ "web": "http://127.0.0.1:$WEB_PORT", "rpc": "$RPC", "indexer": "http://127.0.0.1:$IDX_PORT", "relay": "http://127.0.0.1:$RELAY_PORT", "house": "http://127.0.0.1:$HOUSE_PORT", "streams": $(j "JSON.stringify(c.houseStreams)"), "seeded": $(j "JSON.stringify(c.seeded ?? null)") }
EOF
log "app at http://127.0.0.1:$WEB_PORT (indexer :$IDX_PORT, relay :$RELAY_PORT, house :$HOUSE_PORT)"

if [ "$MODE" = smoke ]; then
  # Playwright from the pinned image (browsers inside it); the root node_modules provides the playwright package.
  # Run in the background and wait, so a TERM or Ctrl-C reaches the cleanup trap at once.
  docker run --rm --name "$SMOKE" --network host --ipc=host -v "$ROOT":/w -w /w -e FS_ENV=/w/target/fullstack/env.json -e FS_OUT=/w/target/fullstack/smoke \
    mcr.microsoft.com/playwright:v1.65.1-noble node scripts/dev/fullstack-smoke.mjs >"$LOGS/smoke.log" 2>&1 &
  SPID=$!
  tail -n +1 -f "$LOGS/smoke.log" --pid=$SPID &
  wait $SPID; rc=$?
  sleep 0.5
  exit "$rc"
fi
log "running; Ctrl-C to stop"
wait
