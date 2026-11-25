#!/usr/bin/env bash
# The three chain workflows (devnet-deploy, devnet-bootstrap, devnet-authority) must never overlap, but they used to share ONE concurrency group, and
# GitHub keeps a single pending run per group: a newer queued request silently cancelled an older one (a queued deploy could vanish behind a bootstrap).
# Each workflow now has its own group (a repeat of the SAME request replaces only itself) and waits here until no other chain workflow is running.
# Needs `actions: read` and GH_TOKEN. Fails (visibly) after WAIT_MINUTES instead of dropping or overlapping.
#   scripts/ci/wait-devnet-chain.sh <this workflow file name>
set -euo pipefail
ME="${1:?workflow file name, e.g. devnet-deploy.yml}"
WAIT_MINUTES="${WAIT_MINUTES:-45}"
OTHERS=(devnet-deploy.yml devnet-bootstrap.yml devnet-authority.yml)
deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
while :; do
  busy=""
  for w in "${OTHERS[@]}"; do
    [ "$w" = "$ME" ] && continue
    n=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$w" --status in_progress --json databaseId --jq 'length' 2>/dev/null || echo 0)
    [ "${n:-0}" -gt 0 ] && busy="$busy $w"
  done
  [ -z "$busy" ] && { echo "no other chain workflow is running"; exit 0; }
  [ "$(date +%s)" -ge "$deadline" ] && { echo "::error::still running after ${WAIT_MINUTES} min:${busy}; this request was not started (re-run it when they are done)"; exit 1; }
  echo "waiting for:${busy}"
  sleep 20
done
