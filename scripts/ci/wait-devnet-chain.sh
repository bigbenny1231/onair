#!/usr/bin/env bash
# The three chain workflows (devnet-deploy, devnet-bootstrap, devnet-authority) must never overlap, and no queued request may be dropped. devnet-topup
# takes part in the same order: a deploy or bootstrap spends the deployer's SOL on buffers and rent, so neither may run while a top-up sends it away
# (and a top-up waits for them).
#
# One serialized order: runs go in RUN ID order. A run waits only for the OTHER chain workflows' runs that are still unfinished (in_progress, queued,
# waiting, pending, requested) and have a SMALLER run id than this one (GITHUB_RUN_ID). The smallest unfinished id never waits, so two runs that start
# together (one push touching devnet/request-deploy and devnet/request-bootstrap) cannot deadlock: the older goes first, the newer follows, and both run.
# Each workflow keeps its own concurrency group (a repeat of the SAME request replaces only itself, never another kind's).
#
# Fail closed: when GitHub cannot be asked (a failed or unparseable `gh` call: rate limit, a token without actions: read, an outage) the answer is
# UNKNOWN, which is treated as "busy": retry, and fail after WAIT_MINUTES, never proceed. An unfinished older run that is itself stuck (for example
# waiting for a required reviewer) holds the newer ones back on purpose: approve or cancel it.
#
# Needs `actions: read`, GH_TOKEN and jq. Exit 0 = safe to start, 1 = busy or unknown for WAIT_MINUTES (the request was NOT started; re-run it).
#   scripts/ci/wait-devnet-chain.sh <this workflow file name>
set -uo pipefail
ME="${1:?workflow file name, e.g. devnet-deploy.yml}"
RUN_ID="${GITHUB_RUN_ID:?GITHUB_RUN_ID is not set: the order of the chain workflows cannot be decided}"
REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
WAIT_MINUTES="${WAIT_MINUTES:-45}"
POLL_SECONDS="${POLL_SECONDS:-20}"
OTHERS=(devnet-deploy.yml devnet-bootstrap.yml devnet-authority.yml devnet-topup.yml)
case "$RUN_ID" in ''|*[!0-9]*) echo "::error::GITHUB_RUN_ID is not a number"; exit 1;; esac
deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
while :; do
  busy=""; unknown=""
  for w in "${OTHERS[@]}"; do
    [ "$w" = "$ME" ] && continue
    if ! out=$(gh run list --repo "$REPO" --workflow "$w" --limit 100 --json databaseId,status 2>/dev/null); then unknown="$unknown $w"; continue; fi
    # the older, unfinished runs of that workflow; a reply that is not the expected list is unknown, never "nothing running"
    if ! n=$(printf '%s' "$out" | jq -er --argjson me "$RUN_ID" '[.[] | select(.status != "completed" and .databaseId < $me)] | length' 2>/dev/null); then unknown="$unknown $w"; continue; fi
    case "$n" in ''|*[!0-9]*) unknown="$unknown $w"; continue;; esac
    [ "$n" -gt 0 ] && busy="$busy $w"
  done
  [ -z "$busy" ] && [ -z "$unknown" ] && { echo "no older chain workflow or top-up run is unfinished"; exit 0; }
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "::error::after ${WAIT_MINUTES} min still waiting for older runs of:${busy:- none}; GitHub could not be asked about:${unknown:- none}. This request was not started (re-run it when they are done)"
    exit 1
  fi
  echo "waiting for older runs of:${busy:- none}${unknown:+ (unknown, treated as busy:$unknown)}"
  sleep "$POLL_SECONDS"
done
