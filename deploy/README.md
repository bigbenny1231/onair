# Deploying Onair on one Hetzner CX33

One box (4 vCPU, 8 GB RAM, 80 GB disk) running Ubuntu 24.04. This folder holds everything the box
needs: `docker-compose.yml`, `Caddyfile`, `.env.example` and the Ollama start script. Nothing here
creates a server or an account; the steps below assume you already have the box and a domain.

| Service | Exposed | Limits | Notes |
|---|---|---|---|
| caddy | 80, 443 | 0.5 CPU, 128 MB | TLS for `ONAIR_DOMAIN`, proxies the indexer and house runner only |
| ollama | no | 2 CPU, 5 GB (see below) | Qwen3Guard-Gen 0.6B (chat moderation), Gemma 4 E2B (host lines) |
| ai-gateway | no | 0.5 CPU, 256 MB | holds the API keys and the $30 monthly cap ledger |
| agents | no | 0.5 CPU, 256 MB | vault agents, Sentinel seeds, screening, verdicts, Higher or Lower host |
| indexer | no (Caddy `/api/*`) | 0.5 CPU, 512 MB, profile `wave2` | follows the seven programs into Postgres; REST + WS API (docs/build/INDEXER_API.md) |
| keeper | no | 0.25 CPU, 256 MB, profile `wave2` | cranks lock, settle, pot, finalize, panel draws, perps exits (docs/build/KEEPERS.md); needs `deploy/keys/keeper/keeper.json` |
| relay | no (Caddy `/relay/*`) | 0.5 CPU, 384 MB, profile `wave2` | house feed fan-out, Onair Bridge feeds (checked with the Bridge's own FeedChecker), room chat with wallet sign-in and moderation (services/relay/README.md) |
| house-runner, postgres | no | profile `wave2` | house runner chain writes stay off until `CHAIN_ADAPTER=solana` |

## 1. Prepare the box

```sh
# As root on a fresh Ubuntu 24.04 box.
apt-get update && apt-get -y upgrade
adduser --disabled-password --gecos "" onair && usermod -aG sudo onair
# Copy your SSH key to the new user, then turn off password and root logins.
mkdir -p /home/onair/.ssh && cp ~/.ssh/authorized_keys /home/onair/.ssh/ && chown -R onair:onair /home/onair/.ssh
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/; s/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
systemctl restart ssh

# Firewall: SSH and the web only. Caddy is the only container that publishes ports.
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp && ufw --force enable

# A swap file gives the models room when a pack is generated during a busy show.
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
apt-get -y install unattended-upgrades
```

## 2. Install Docker Engine and Compose

```sh
apt-get -y install ca-certificates curl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update && apt-get -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
usermod -aG docker onair
```

## 3. Get the code and configure

```sh
# As onair.
git clone <repo-url> ~/onair && cd ~/onair/deploy
cp .env.example .env && chmod 600 .env
openssl rand -hex 32   # run once per secret: GATEWAY_TOKEN (admin), GATEWAY_TOKEN_RELAY, GATEWAY_TOKEN_HOUSE, GATEWAY_TOKEN_AGENTS, AGENTS_TOKEN, POSTGRES_PASSWORD
nano .env              # domain, email, tokens, and the API keys when you have them
```

Point the DNS A (and AAAA) record of `ONAIR_DOMAIN` at the box before the first start, so Caddy
can get its certificate.

**Agent keys.** Each agent role signs with its own Solana keypair. Generate them on the box and
never copy them anywhere else (needs the Solana CLI on the box, or generate them on an offline
machine and copy only these files over):

```sh
mkdir -p keys/agents keys/house keys/keeper keys/proof keys/settler
for r in sentinel oracle tempo herald screening verdict; do solana-keygen new --no-bip39-passphrase -s -o keys/agents/$r.json; done
solana-keygen new --no-bip39-passphrase -s -o keys/keeper/keeper.json
solana-keygen new --no-bip39-passphrase -s -o keys/settler/settler.json   # fee payer for Bridge settles: fund it
sudo chown -R 1000:1000 keys/* && sudo chmod 600 keys/*/*.json   # the containers run as uid 1000
```

Register the public keys (`curl` the agents `/signers` endpoint from inside the network, or
`solana-keygen pubkey keys/agents/<role>.json`) with the vault and proof programs. For a dry run without
keys, set `AGENT_DEV_KEYS=true` and `GATEWAY_DRY_RUN=true`.

## 4. Start

```sh
docker compose --profile setup run --rm ollama-pull   # once: downloads both models (about 5 GB) into the shared volume
docker compose up -d --build
docker compose logs -f ollama      # reports which models are present, then prints nothing
docker compose ps                  # ollama turns healthy when the server is up
```

Ollama runs on the internal `llm` network only (no route out, reachable by the AI gateway alone). Only the one-shot
`ollama-pull` job has internet access, so a foothold in the proof worker or agents cannot reach or reconfigure Ollama.
If a model is missing the gateway sends that job to Haiku until you run the pull job again.

**Pinning the Ollama models (P5-17).** The entrypoint refuses to serve a model unless it matches `OLLAMA_<ROLE>_MANIFEST`, the
sha256 of the model's manifest file. The manifest names every layer (weights, projector, template, system prompt, parameters), so a pin covers
the whole model, not only the weights; the small layers are re-hashed at every start (`OLLAMA_VERIFY_WEIGHTS=true` hashes the weights too).
After `docker compose --profile setup run --rm ollama-pull` (with `OLLAMA_ALLOW_UNPINNED=true` the first time) run `ollama/pin.sh`, check
the printed models are the ones you vetted, and put its lines in `.env`. The older weights-only pin (`OLLAMA_*_DIGEST`) is refused unless
`OLLAMA_ALLOW_PARTIAL_PIN=true`. Until the models are pinned Ollama exits at start and compose restarts it at most 3 times
(`OLLAMA_RESTART`, set `unless-stopped` once pinned); meanwhile the gateway uses Haiku. `ollama/test-entrypoint.sh` tests all of this against a fake `ollama`.

Client addresses: Caddy overwrites `X-Forwarded-For` with the connecting address on every proxied service, and the
indexer, relay and house runner believe it only from a private-network peer and only its last element; IPv6 clients are
limited per /64. If you put a CDN or another proxy in front of Caddy, configure Caddy's `trusted_proxies` and keep
`header_up X-Forwarded-For {remote_host}` so one shared proxy address does not become everyone's bucket.

Studio (`PROOF_STUDIO=on`): Caddy forwards `POST /proof/studio/streams`, `/proof/studio/streams/stop` and
`/proof/studio/calls` (8 KB body cap) to the proof worker. Set `PROOF_STUDIO_RTMP_PUBLIC` to the box's public RTMP URL
and publish only the port range you use; never publish the proof worker's HTTP port.

Wave 2 services start with `docker compose --profile wave2 up -d --build` once their folders exist
under `services/`.

## Checks

```sh
docker compose exec ai-gateway node -e "fetch('http://127.0.0.1:8787/v1/usage',{headers:{authorization:'Bearer '+process.env.GATEWAY_TOKEN}}).then(r=>r.json()).then(console.log)"
docker compose exec agents node -e "fetch('http://127.0.0.1:8788/signers',{headers:{authorization:'Bearer '+process.env.AGENTS_TOKEN}}).then(r=>r.json()).then(console.log)"
curl -s https://onair.example.com/healthz   # your ONAIR_DOMAIN
```

The usage call shows the month's spend against the cap, per job and model. Once the cap is
reached no paid call is made until the next UTC month: chat lines are held, host lines use
templates, coach picks are scripted, headline chess plays engine-only, vault moves are held and
verdicts go to the panel.

**The $30 cap is a soft guard, not the stop.** It is a ledger on the `gateway_data` volume: if the volume is lost
the ledger restarts at $0 (set `GATEWAY_MIN_SPENT_USD` to the spend the provider dashboards show), and it only counts
what this gateway sees. Set a hard spend limit at Anthropic and Google as the real stop. The cap is split into budgets
(`config/routes.json`, `budgets`): vault reviews and verdicts have a protected floor, public jobs (chat moderation,
question and coin checks) may use at most 15% and house content (host lines, coach picks, chess) at most 30%, so a chat
flood cannot starve a verdict. Chat lines are held, not sent to Haiku, while the local guard is down. The gateway
refuses `GATEWAY_DRY_RUN=true` when an API key is set. The compose file builds `GATEWAY_CALLER_TOKENS` so each caller has its own token and only its own jobs (relay: `chat_moderation`; house runner:
`coach_pick`, `headline_chess`; agents: the screening, host, vault and verdict jobs; the proof worker calls none). `GATEWAY_TOKEN` (full access) is for
admin use inside the gateway container only and is given to no other service.

**Events for the agents.** The agents poll for what they need and need nothing posted to them: vault state from the
chain (`AGENTS_CHAIN=solana`), grade M verdict requests from the indexer and proof worker, host packs from the house
runner, coin symbols from the indexer. `/studio/screen-coin` and `/studio/text` (wallet-signed), `GET /text/:hash` and `GET /studio/screening/:mint` are public through Caddy (nothing else of the agents is); set
`AGENTS_STUDIO_ORIGINS` to the web app's origin.

## Ollama memory: why 5 GB and not the planned 3 GB

The plan caps Ollama at 2 vCPU and 3 GB. Qwen3Guard-Gen 0.6B (Q4_K_M) needs about 0.5 GB, but Gemma
4 E2B is about 4.5 GB, so it cannot load in 3 GB, and a model that does not fit can get the whole
container killed, taking moderation down with it. The default here is therefore `OLLAMA_MEM_LIMIT=5g`
with a 2048-token context. The host model unloads 10 minutes after a pack's lines are written, so
most of the time only the guard model is resident.

To keep the planned 3 GB, set in `.env`:

```sh
OLLAMA_MEM_LIMIT=3g
OLLAMA_HOST_MODEL=none
OLLAMA_MAX_LOADED_MODELS=1
```

Host lines then go straight to Haiku 5.5 (a few hundred tokens per question, counted against the cap).

## Headline games and independence (P4-01)

The Engine Room's daily headline game is played by AI models. A gateway signature on a move proves only "signed by the key the operator
named", which proves nothing against the operator, so a Real-mode stream (money at stake) takes calls on the headline game ONLY when an
independent check of the moves exists. This is a switch on the house runner, `HEADLINE_REAL_STREAMS`:

| value | headline game on Play-mode streams | on Real-mode streams |
| --- | --- | --- |
| `off` (default) | Claude and Gemini through the gateway, as before; labelled `operator-trusted` | no calls on it (the old no-call rule) |
| `rederivable` | the gateway's pinned local model | the pinned local model; every move can be re-derived by anyone, labelled `gateway-attested` |
| `independent-key` | cloud models | cloud models, the attestation key is held by a signer you do not control; the web verifies against that key from an independent source |

What the gateway does for every signed move: it derives the legal moves from the FEN itself (a caller's list is ignored) and requires the move
list to replay to that position; it applies its own committed deadline (a caller cannot shorten it); a timeout, cap, refusal or outage signs
nothing (503, the Real-mode window voids, the runner never plays a signed decline for infrastructure trouble); a decision is made once per
position and game, in a hash-chained log on the `gateway_data` volume (`attest.jsonl` with `attest.jsonl.head`) that the gateway refuses to
start on if a line was deleted, edited or inserted or the file was truncated; the house runner keeps its own copy of what it saw
(`attest-witness.jsonl`), so a gateway whose log and head were both rewritten is refused too. An unsigned `POST /v1/run headline_chess` answers from
the same decision, so the model cannot be sampled for free first.

To switch on the re-derivable game: set `OLLAMA_HEADLINE_MODEL` (an Ollama model name), run the pull job and `ollama/pin.sh`, put
`OLLAMA_HEADLINE_MANIFEST` in `.env`, generate the attestation key, set `HEADLINE_REAL_STREAMS=rederivable`. The model, its manifest digest, the
fixed prompt and the greedy decoding parameters go into the committed config root (`gateway.headline.model`); the verifier asks its own copy
of that model for each move (`ollamaRederiver`) and requires the identical answer. Greedy decoding is reproducible on the same Ollama build and
CPU architecture; a verifier on another build may see a mismatch, which is reported as a failure, never as a pass. The game then runs under the
local model's own name (not under the Claude and Gemini names).

Optional hardening: run the signing key in its own container. `docker compose --profile signer up -d attest-signer` starts the gateway image
with no API keys, no route to the internet and only the re-derivable local model; set `AI_ATTEST_URL=http://attest-signer:8787`,
`GATEWAY_TOKEN_SIGNER` and `GATEWAY_TOKEN_ATTEST` in `.env` and leave `GATEWAY_ATTEST_KEY_FILE` empty on `ai-gateway`. With the signer the key lives in `keys/signer/attest.key` (mounted only in `attest-signer`); `ai-gateway` mounts `keys/gateway/` only, which then holds no key. A compromise of the container
that holds the API keys then does not reach the signing key, and the signer has nothing to spend. (The signer serves the local model only: the cloud
models and their previews stay with the gateway.)

The attestation key (needed for any attestation): `umask 077; mkdir -p keys/gateway; openssl rand -hex 32 > keys/gateway/attest.key;
sudo chown 1000:1000 keys/gateway/attest.key; sudo chmod 600 keys/gateway/attest.key` and set `GATEWAY_ATTEST_KEY_FILE=/run/secrets/gateway/attest.key`.
Only the gateway container mounts that directory (read-only) and the gateway refuses a key file that group or others can read. Run ONE gateway
(`replicas: 1`): the decision log and the spend ledger are single-writer (a second instance is refused by their lease).

## Updating

```sh
cd ~/onair && git pull && cd deploy && docker compose up -d --build
```

Volumes keep the models (`ollama_models`), the usage ledger (`gateway_data`), Caddy's certificates
and the indexer database across updates. Back up `gateway_data`, `postgres_data` and `deploy/keys`
(the keys offline only).

## Local full stack (no box needed)

`scripts/dev/fullstack.sh` runs the whole viewer path on one machine: solana-test-validator in Docker with
every program from `target/deploy` (plus pm-AMM, the Metaplex stand-in and Meteora DBC at their real
addresses), the local bootstrap (config, mints, vaults, the house creator and its three streams), Postgres,
indexer, keeper, the AI gateway in dry run, house runner (`CHAIN_ADAPTER=solana`, local test beacon), agents,
proof worker, relay and the app built with `VITE_DATA=solana`. Keys are generated per run under A production build must set `VITE_CLUSTER` (devnet, localnet or mainnet); it refuses to start without it. `VITE_PROOF_FEED_KEYS` pins the proof worker feed key(s) the Studio may register, and `VITE_AGENTS_STUDIO_AUDIENCE` is the agents service audience signed into coin screening: it must equal the agents' `AGENTS_STUDIO_AUDIENCE`, which compose defaults to `https://$ONAIR_DOMAIN/studio` (the app derives the same from the origin of `VITE_AGENTS_URL` when unset), and `AGENTS_CHAIN=solana` refuses to start without one. The proof worker runs with `PROOF_TRUST_PROXY=true` behind Caddy so its Studio rate limit is per creator address, not one bucket for the proxy.
`target/fullstack/chain`; logs land in `target/fullstack/logs`. `scripts/dev/fullstack.sh smoke` also runs
`scripts/dev/fullstack-smoke.mjs` in the Playwright image: Home, a live Botball call, a Play call with the
burner wallet, settlement on chain, and the claimed payout in the wallet view. A loaded test validator's
clock lags wall time by a second or two, which would make the runner and `lock_call` fix different drand
rounds and void the window (everyone refunded), so the script runs the house runner with `HOUSE_CLOCK=chain`
(dev only: it follows the validator's clock and opens windows mid beacon period). If a window still voids or
the call loses, the smoke test calls again on a later window.

## Key files (least privilege)

Each service mounts only its own directory or file, read-only: `keys/agents/` (agents), `keys/house/` (house runner:
keeper keypair and feed key), `keys/keeper/keeper.json` (keeper), `keys/proof/` (proof worker),
`keys/settler/settler.json` (settler: a fee payer only, it pays settle fees and Verdict rent, so keep it funded but small).
`keys/gateway/` (AI gateway: the headline attestation key `attest.key`, mounted at `/run/secrets/gateway`, nobody else gets it) or, with the signer profile, `keys/signer/` (attest-signer only).
Paths inside the containers are unchanged (`/keys/<file>`).

## Bridge settles (relay + settler)

The relay keeps every verified Bridge settle in `/data/settle-queue.json` (volume `relay_data`); the `settler` service
connects to `ws://relay:8795/settlers` with `RELAY_SETTLE_TOKEN`, sends the transaction and reports back. Watch
`docker compose logs settler relay` for `bridge settle confirmed on chain`; a low payer balance is logged as WARNING.


## Public edge, limits and the settler payer (round 2)

- Caddy rate limits are per client address and sized for a venue or campus NAT: `RL_API_EVENTS` 3000 and `RL_PROOF_EVENTS` 3000 (the indexer's own
  read gate), `RL_LIVE_EVENTS` 1200, `RL_RELAY_EVENTS` 600 per minute. Roughly 150 people opening the app in one minute behind one address fit;
  raise the values for bigger rooms, never below the services' own caps. IPv6 clients are keyed by their /64 (`map` in the Caddyfile).
- The indexer image creates `/data` owned by `node`, so the settler's per-creator daily counters (`budget.json`, volume `settler_data`) persist.
- Caddy blocks `/relay/settlers` and `/api/v1/admin/*` from the internet (404). The settler and the relay's admin writes use the internal network.
- Caddy overwrites `X-Forwarded-For` with the real client address on `/api/*` and `/relay/*`. The indexer believes that header only from a
  private-network peer (the Caddy container) and uses it for every per-address limit (`POST /v1/questions`, WebSocket clients:
  `INDEXER_WS_MAX_PER_IP`). Calls with no header from inside the network (the relay's call feed) are internal and keep reserved WebSocket slots.
- `POST /v1/questions` stores the creator's template and params per (stream, question hash); the text is hash-bound and shared.
- The relay keeps Bridge settles keyed by (feed key, subject) and refuses a settle whose call is not on one of that creator's streams.
  Its memory is bounded (`RELAY_MAX_SESSION_BYTES`, `RELAY_MAX_TOTAL_BYTES`, `RELAY_MAX_PENDING_SETTLES[_PER_KEY]`); a full queue refuses the newcomer.
  The settle queue file is an append-only log, compacted at start; an old single-JSON file is converted on first start.
- Settler payer: the settler pays the Verdict rent and the fee for every Bridge settle. It waits (never rejects) below
  `SETTLER_MIN_BALANCE_LAMPORTS` and logs `ALERT` lines; each creator may land `SETTLER_DAILY_PER_CREATOR` verdicts per UTC day. Watch the logs for
  `ALERT:` and fund the payer. Mainnet guidance: keep the payer a dedicated hot key funded for a few days only (top it up from a cold wallet),
  lower the daily budget to what real creators need, alert on the low-balance line, and prefer having the creator's authority co-sign as rent payer
  (a program change) before opening settles to anonymous creators.

## Rate limits, internal routes and RTMP ports (zero-residual round)

- **Rate limits at the edge (P5-05).** Stock Caddy has no `rate_limit`; `deploy/caddy/Dockerfile` builds Caddy 2.11.9 with
  `caddy-ratelimit` v0.1.0 (`docker compose build caddy`, pinned by digest). Per address and minute: `/api` 600, `/live` 600,
  `/relay` 120, `/proof` reads 600, `/proof/studio` POSTs 30, `/studio/screen-coin` 20, `/studio/text` 30, `/text/:hash` reads 600, `/studio/screening/:mint` 120 (`RL_*_EVENTS` in `.env`). Over the limit: 429.
  The services keep their own caps. `scripts/ci/caddy-smoke.sh` runs the real Caddyfile and shows the 429s.
- **Internal indexer routes (P5-10).** Admin meta and the agents' compact views (`/v1/vault-state`, `?compact=1`, `?open=1`, `?kind=`) need
  `INDEXER_INTERNAL_TOKEN` (24+ characters) and are 404 at Caddy. The relay and the agents send it. They share the private `internal`
  Docker network, which has no route out and publishes no port, so the traffic never leaves the box; TLS on that hop would only
  protect against a host already compromised. Put the services on separate hosts only behind a private tunnel.
- **Validate before deploying (P5-04).** `scripts/ci/validate-deploy.sh` runs `caddy validate` (with the rate-limit build) and
  `docker compose config` on `.env.example`; CI runs it on every push.
- **RTMP ingest ports (P5-14).** The proof worker's listeners are published only on `PROOF_RTMP_BIND` (LiveKit egress range 1935-1950)
  and `PROOF_STUDIO_RTMP_BIND` (Studio range 1955-1962), both `127.0.0.1` by default, so nothing is open until you choose. Docker
  publishes ports around `ufw`, so restrict them in the `DOCKER-USER` chain, for the LiveKit egress addresses (`$EGRESS` = their CIDRs):

  ```
  iptables -I DOCKER-USER -p tcp --dport 1935:1950 ! -s $EGRESS -j DROP      # LiveKit egress range: egress addresses only
  iptables -I DOCKER-USER -p tcp --dport 1955:1962 -m connlimit --connlimit-above 8 --connlimit-mask 24 -j DROP   # Studio: per /24 cap (Studio is public)
  ```

  Set `PROOF_RTMP_ALLOW_CIDRS` to the same `$EGRESS` list for the worker's own accept check. Persist the rules (`iptables-persistent`).
- **Local models are pinned by digest (P5-17).** `OLLAMA_GUARD_DIGEST` / `OLLAMA_HOST_DIGEST` are the sha256 of each model's GGUF
  layer. A different model is removed and not served, an unpinned one is refused unless `OLLAMA_ALLOW_UNPINNED=true`. First time:
  set it true, run the `ollama-pull` job, run `./ollama/pin.sh`, copy the two lines into `.env`, set it back to false.
  `ollama/test-entrypoint.sh` tests the guard against a fake `ollama`.
- **Keeper and settler state.** The keeper also closes finished accounts (`close_*`, rent back to whoever paid it) and pays out the vault
  withdrawal queues; see the `KEEPER_*` variables. The settler keeps its per-creator daily counters in `budget.json` on the `settler_data` volume.
- **Chat sign-in origin (P5-06).** `RELAY_PUBLIC_ORIGIN` must equal `new URL(VITE_RELAY_URL).origin` of the web build (for example
  `wss://onair.example.com`), or no chat sign-in verifies.

## Final rounds: payer coverage, pack key, cache header, program ids

- **Frame-proof payer coverage (off-chain round 2).** The proof worker's payer (`PROOF_PAYER_KEYPAIR`, else the first feed key) pays `commit_frames` only for creators with a REAL on-chain bond of at least
  `PROOF_PAYER_MIN_BOND_LAMPORTS` (default 100000000 = 0.1 SOL; a Play-points bond never counts; `0` covers everyone, for a localnet). Bonded wallets share the day's `PROOF_PAYER_DAILY_LAMPORTS` (default 0.5 SOL),
  one wallet at most `PROOF_PAYER_WALLET_SHARE` (default 0.2) of it; `PROOF_PAYER_LAMPORTS_PER_CALL` (default 2500000) is what one covered call is budgeted at. A creator without a bond is not refused: it sends the fee
  from its own wallet to the payer and posts the signature to `POST /studio/credit`, and each `open_call` spends that credit. The old `PROOF_PAYER_OPEN_SHARE`, `_FIRST_CALLS` and `_GUARANTEE_SHARE` are gone.
  The bond is read when a Studio session starts (a bond withdrawn mid-session stays covered until the session ends, 12 h at most).
- **Pack key (web build).** `VITE_PACK_APP_ID` (default `onair`) is part of the message every new pack is sealed with: set it once and NEVER change it after launch. `VITE_PACK_ORIGINS` lists extra origins (comma separated)
  where packs may have been sealed with the old origin-bound key (preview URLs, www and apex); leave it empty on a fresh deployment. Both are read by `vite build`, set them in the build environment (they are listed at the end of `.env.example`).
- **Text store cache header.** The agents service sets `Cache-Control: immutable` on the 200 of `/text/<hash>` itself; a 404 or 429 is `no-store`. Caddy no longer adds the header, so an error answer is never cached.
  CI runs `scripts/ci/caddy-smoke.sh` for the Caddyfile (Caddy cannot be run in the build sandbox).
- **Program ids.** The seven program ids are the ones in `devnet/pubkeys.json` (`node scripts/chain/rotate-ids.mjs --check` exits 0, `scripts/chain/check-ids.sh devnet/pubkeys.json` passes). The proof worker's
  `ONAIR_CORE_PROGRAM_ID` default and every compose value follow it; override them only for a localnet.
- **Admin delist.** A never-traded perp that squats a market slot is removed by the Onair admin with `admin.delistPerpMarketIx` from `@onair/sdk` (the operator tooling); there is no screen for it.
