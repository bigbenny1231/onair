#!/bin/sh
# Start the Ollama server, pull both local models once (they persist in the ollama_models volume),
# warm the moderation model, then mark the container ready for the healthcheck.
set -eu
rm -f /tmp/ready
ollama serve &
server=$!
trap 'kill "$server" 2>/dev/null; wait "$server"' INT TERM

i=0
until ollama list >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "ollama did not start" >&2; exit 1; }
  sleep 1
done

for model in "$OLLAMA_GUARD_MODEL" "$OLLAMA_HOST_MODEL"; do
  case "$model" in ""|none|NONE) continue ;; esac
  if ollama show "$model" >/dev/null 2>&1; then
    echo "model present: $model"
  else
    echo "pulling: $model"
    # A failed pull is not fatal: the gateway sends that job to Haiku until the model is there.
    ollama pull "$model" || echo "pull failed: $model (the gateway falls back to Haiku)" >&2
  fi
done

# Load the guard model now so the first chat line is not slow. keep_alive matches the gateway.
if [ -n "$OLLAMA_GUARD_MODEL" ] && [ "$OLLAMA_GUARD_MODEL" != "none" ]; then
  ollama run --keepalive "${OLLAMA_GUARD_KEEP_ALIVE:-24h}" "$OLLAMA_GUARD_MODEL" "hello" >/dev/null 2>&1 || true
fi

touch /tmp/ready
wait "$server"
