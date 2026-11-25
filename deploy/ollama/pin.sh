#!/bin/sh
# Prints the weights digest (sha256 of the GGUF layer) AND the manifest digest (sha256 of the manifest file: every layer, P5-17) of the models in
# the ollama_models volume as OLLAMA_*_DIGEST / OLLAMA_*_MANIFEST lines (P5-17), read from the volume's manifests (no server needed). Run from deploy/ after `docker compose --profile setup run --rm ollama-pull`:
#   ./ollama/pin.sh
set -eu
GUARD="${OLLAMA_GUARD_MODEL:-hf.co/QuantFactory/Qwen3Guard-Gen-0.6B-GGUF:Q4_K_M}"
HOST="${OLLAMA_HOST_MODEL:-gemma4:e2b}"
manifest_path() {
  m="$1"; tag=latest; name="$m"
  case "${m##*/}" in *:*) tag="${m##*:}"; name="${m%:*}" ;; esac
  case "$name" in hf.co/*) echo "$name/$tag" ;; */*) echo "registry.ollama.ai/$name/$tag" ;; *) echo "registry.ollama.ai/library/$name/$tag" ;; esac
}
digest() {
  docker compose run --rm --no-deps -T --entrypoint cat ollama "/root/.ollama/models/manifests/$(manifest_path "$1")" 2>/dev/null \
    | tr '{' '\n' | grep 'image\.model"' | sed -n 's/.*"digest":"sha256:\([0-9a-f]\{64\}\)".*/\1/p' | head -1
}
manifest_sha() { # sha256 of the manifest file itself: it names every layer (weights, projector, template, system, parameters), P5-17
  docker compose run --rm --no-deps -T --entrypoint cat ollama "/root/.ollama/models/manifests/$(manifest_path "$1")" 2>/dev/null | sha256sum | cut -d' ' -f1
}
HEADLINE="${OLLAMA_HEADLINE_MODEL:-}"
echo "OLLAMA_GUARD_DIGEST=$(digest "$GUARD")"
echo "OLLAMA_GUARD_MANIFEST=$(manifest_sha "$GUARD")"
case "$HOST" in none|NONE|"") echo "OLLAMA_HOST_DIGEST="; echo "OLLAMA_HOST_MANIFEST=" ;; *) echo "OLLAMA_HOST_DIGEST=$(digest "$HOST")"; echo "OLLAMA_HOST_MANIFEST=$(manifest_sha "$HOST")" ;; esac
case "$HEADLINE" in none|NONE|"") ;; *) echo "OLLAMA_HEADLINE_MANIFEST=$(manifest_sha "$HEADLINE")" ;; esac
