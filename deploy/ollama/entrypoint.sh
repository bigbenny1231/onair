#!/bin/sh
# Start the Ollama server, pull both local models once (they persist in the ollama_models volume),
# warm the moderation model, then mark the container ready for the healthcheck.
#
# P5-17: each model must match the weights digest pinned for it (OLLAMA_GUARD_DIGEST / OLLAMA_HOST_DIGEST: the sha256 of the GGUF
# layer, which Ollama itself verifies on pull). A model with another digest is removed and the container exits without serving
# (the gateway keeps using Haiku). A model with no pin is refused too, unless OLLAMA_ALLOW_UNPINNED=true (first pull, development).
set -eu
READY="${OLLAMA_READY_FILE:-/tmp/ready}"
rm -f "$READY"
ollama serve &
server=$!
trap 'kill "$server" 2>/dev/null; wait "$server"' INT TERM

i=0
until ollama list >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "ollama did not start" >&2; exit 1; }
  sleep 1
done

# The sha256 of a model's weights layer (the FROM blob of its Modelfile), empty when the model is not present.
weights_digest() { ollama show --modelfile "$1" 2>/dev/null | sed -n 's|^FROM .*/sha256-\([0-9a-f]\{64\}\)$|\1|p' | head -1; }

# Refuses a present model whose digest is not the pinned one. $1 model, $2 pinned digest (may be empty), $3 label.
check_pin() {
  model="$1"; want="$2"; label="$3"
  have="$(weights_digest "$model")"
  [ -n "$have" ] || { echo "cannot read the digest of $model" >&2; return 1; }
  if [ -z "$want" ]; then
    if [ "${OLLAMA_ALLOW_UNPINNED:-false}" = "true" ]; then
      echo "WARNING: $label model $model is not pinned (weights sha256 $have); set OLLAMA_${label}_DIGEST=$have after vetting it" >&2
      return 0
    fi
    echo "refusing $model: no OLLAMA_${label}_DIGEST pinned (weights sha256 $have). Pin it, or set OLLAMA_ALLOW_UNPINNED=true for development" >&2
    return 1
  fi
  if [ "$have" != "$want" ]; then
    echo "refusing $model: weights sha256 $have is not the pinned $want; removing it" >&2
    ollama rm "$model" >/dev/null 2>&1 || true
    return 1
  fi
  echo "model pinned: $model ($have)"
}

# The serving container has no route to the internet (RT-D-12): models are downloaded by the `ollama-pull` job
# (OLLAMA_PULL_ONLY=1, on the egress network), which writes into the same volume and exits.
for entry in "GUARD:${OLLAMA_GUARD_MODEL:-}:${OLLAMA_GUARD_DIGEST:-}" "HOST:${OLLAMA_HOST_MODEL:-}:${OLLAMA_HOST_DIGEST:-}"; do
  label="${entry%%:*}"; rest="${entry#*:}"; want="${rest##*:}"; model="${rest%:*}"
  case "$model" in ""|none|NONE) continue ;; esac
  if [ "${OLLAMA_PULL_ONLY:-}" != "1" ]; then
    if ollama show "$model" >/dev/null 2>&1; then
      check_pin "$model" "$want" "$label" || { kill "$server" 2>/dev/null || true; exit 1; }
    else echo "model missing: $model (run: docker compose --profile setup run --rm ollama-pull); the gateway uses Haiku until it is there" >&2; fi
    continue
  fi
  if ollama show "$model" >/dev/null 2>&1; then
    echo "model present: $model"
  else
    echo "pulling: $model"
    # A failed pull is not fatal: the gateway sends that job to Haiku until the model is there.
    ollama pull "$model" || echo "pull failed: $model (the gateway falls back to Haiku)" >&2
  fi
  if ollama show "$model" >/dev/null 2>&1; then
    check_pin "$model" "$want" "$label" || { kill "$server" 2>/dev/null || true; exit 1; }
  fi
done

if [ "${OLLAMA_PULL_ONLY:-}" = "1" ]; then
  kill "$server" 2>/dev/null || true
  exit 0
fi

# Load the guard model now so the first chat line is not slow. keep_alive matches the gateway.
if [ -n "${OLLAMA_GUARD_MODEL:-}" ] && [ "$OLLAMA_GUARD_MODEL" != "none" ]; then
  ollama run --keepalive "${OLLAMA_GUARD_KEEP_ALIVE:-24h}" "$OLLAMA_GUARD_MODEL" "hello" >/dev/null 2>&1 || true
fi

touch "$READY"
wait "$server"
