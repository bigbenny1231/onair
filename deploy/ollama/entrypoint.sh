#!/bin/sh
# Start the Ollama server, pull both local models once (they persist in the ollama_models volume),
# warm the moderation model, then mark the container ready for the healthcheck.
#
# P5-17: each model must match the MANIFEST digest pinned for it (OLLAMA_GUARD_MANIFEST / OLLAMA_HOST_MANIFEST / OLLAMA_HEADLINE_MANIFEST: the
# sha256 of the manifest file, which names every layer: weights, projector, template, system prompt, parameters). The small layers are
# re-hashed at start. A model with another digest is removed and the container exits without serving (the gateway keeps using Haiku).
# A model with no pin is refused too, unless OLLAMA_ALLOW_UNPINNED=true (first pull, development). A weights-only pin (the older
# OLLAMA_*_DIGEST) is refused unless OLLAMA_ALLOW_PARTIAL_PIN=true.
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

MODELS_DIR="${OLLAMA_MODELS:-/root/.ollama/models}"
# The manifest file of a model in the volume (the same path scheme pin.sh uses).
manifest_file() {
  m="$1"; tag=latest; name="$m"
  case "${m##*/}" in *:*) tag="${m##*:}"; name="${m%:*}" ;; esac
  case "$name" in hf.co/*) p="$name/$tag" ;; */*) p="registry.ollama.ai/$name/$tag" ;; *) p="registry.ollama.ai/library/$name/$tag" ;; esac
  echo "$MODELS_DIR/manifests/$p"
}
# P5-17: the sha256 of the manifest file. The manifest lists every layer of the model by digest (weights, projector, template, system
# prompt, parameters, license), so pinning it pins all of them, not only the weights.
manifest_digest() { f="$(manifest_file "$1")"; [ -f "$f" ] && sha256sum "$f" | cut -d' ' -f1 || true; }

# Re-hashes the layer blobs the manifest names: the small ones (template, system, parameters; up to 64 MB) always, the weights and a
# projector only with OLLAMA_VERIFY_WEIGHTS=true (Ollama checked them when it pulled; hashing several GB at every start is opt-in).
verify_layers() {
  f="$(manifest_file "$1")"
  for d in $(grep -o '"digest":"sha256:[0-9a-f]\{64\}"' "$f" | sed 's/.*sha256:\([0-9a-f]*\)".*/\1/' | sort -u); do
    blob="$MODELS_DIR/blobs/sha256-$d"
    [ -f "$blob" ] || { echo "refusing $1: layer blob $d is missing" >&2; return 1; }
    size="$(wc -c < "$blob" | tr -d ' ')"
    if [ "$size" -le 67108864 ] || [ "${OLLAMA_VERIFY_WEIGHTS:-false}" = "true" ]; then
      have="$(sha256sum "$blob" | cut -d' ' -f1)"
      [ "$have" = "$d" ] || { echo "refusing $1: layer blob $d has sha256 $have (the volume was modified)" >&2; return 1; }
    fi
  done
}

# Refuses a present model that is not the pinned one. $1 model, $2 pinned weights digest (may be empty), $3 label, $4 pinned manifest digest
# (may be empty). A manifest pin covers the whole model; a weights-only pin leaves template, system prompt and parameters free, so it
# is refused unless OLLAMA_ALLOW_PARTIAL_PIN=true.
check_pin() {
  model="$1"; want="$2"; label="$3"; wantm="${4:-}"
  have="$(weights_digest "$model")"
  [ -n "$have" ] || { echo "cannot read the digest of $model" >&2; return 1; }
  havem="$(manifest_digest "$model")"
  if [ -n "$wantm" ]; then
    [ -n "$havem" ] || { echo "cannot read the manifest of $model" >&2; return 1; }
    if [ "$havem" != "$wantm" ]; then
      echo "refusing $model: manifest sha256 $havem is not the pinned $wantm; removing it" >&2
      ollama rm "$model" >/dev/null 2>&1 || true
      return 1
    fi
    verify_layers "$model" || { ollama rm "$model" >/dev/null 2>&1 || true; return 1; }
    if [ -n "$want" ] && [ "$have" != "$want" ]; then
      echo "refusing $model: weights sha256 $have is not the pinned $want; removing it" >&2
      ollama rm "$model" >/dev/null 2>&1 || true
      return 1
    fi
    echo "model pinned: $model (manifest $havem)"
    return 0
  fi
  if [ -z "$want" ]; then
    if [ "${OLLAMA_ALLOW_UNPINNED:-false}" = "true" ]; then
      echo "WARNING: $label model $model is not pinned (manifest sha256 ${havem:-unknown}, weights sha256 $have); set OLLAMA_${label}_MANIFEST=${havem:-<manifest>} after vetting it" >&2
      return 0
    fi
    echo "refusing $model: no OLLAMA_${label}_MANIFEST pinned (manifest sha256 ${havem:-unknown}, weights sha256 $have). Pin it, or set OLLAMA_ALLOW_UNPINNED=true for development" >&2
    return 1
  fi
  if [ "$have" != "$want" ]; then
    echo "refusing $model: weights sha256 $have is not the pinned $want; removing it" >&2
    ollama rm "$model" >/dev/null 2>&1 || true
    return 1
  fi
  if [ "${OLLAMA_ALLOW_PARTIAL_PIN:-false}" != "true" ]; then
    echo "refusing $model: only its weights are pinned; the template, system prompt and parameters are not. Pin OLLAMA_${label}_MANIFEST=${havem:-<manifest>} (deploy/ollama/pin.sh), or set OLLAMA_ALLOW_PARTIAL_PIN=true" >&2
    return 1
  fi
  echo "WARNING: model $model is only partly pinned (weights $have)" >&2
}

# The serving container has no route to the internet (RT-D-12): models are downloaded by the `ollama-pull` job
# (OLLAMA_PULL_ONLY=1, on the egress network), which writes into the same volume and exits.
# $1 label, $2 model, $3 weights digest, $4 manifest digest. A model name of "none" or "" is skipped.
handle_model() {
  label="$1"; model="$2"; want="$3"; wantm="$4"
  case "$model" in ""|none|NONE) return 0 ;; esac
  if [ "${OLLAMA_PULL_ONLY:-}" != "1" ]; then
    if ollama show "$model" >/dev/null 2>&1; then
      check_pin "$model" "$want" "$label" "$wantm" || { kill "$server" 2>/dev/null || true; exit 1; }
    else echo "model missing: $model (run: docker compose --profile setup run --rm ollama-pull); the gateway uses Haiku until it is there" >&2; fi
    return 0
  fi
  if ollama show "$model" >/dev/null 2>&1; then
    echo "model present: $model"
  else
    echo "pulling: $model"
    # A failed pull is not fatal: the gateway sends that job to Haiku until the model is there.
    ollama pull "$model" || echo "pull failed: $model (the gateway falls back to Haiku)" >&2
  fi
  if ollama show "$model" >/dev/null 2>&1; then
    check_pin "$model" "$want" "$label" "$wantm" || { kill "$server" 2>/dev/null || true; exit 1; }
  fi
}
handle_model GUARD "${OLLAMA_GUARD_MODEL:-}" "${OLLAMA_GUARD_DIGEST:-}" "${OLLAMA_GUARD_MANIFEST:-}"
handle_model HOST "${OLLAMA_HOST_MODEL:-}" "${OLLAMA_HOST_DIGEST:-}" "${OLLAMA_HOST_MANIFEST:-}"
# The re-derivable headline chess model (P4-01): optional, the gateway plays Real-mode headline games with it.
handle_model HEADLINE "${OLLAMA_HEADLINE_MODEL:-}" "" "${OLLAMA_HEADLINE_MANIFEST:-}"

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
