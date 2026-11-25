#!/bin/sh
# Tests entrypoint.sh against a fake `ollama` (P5-17): a model whose MANIFEST digest (the whole model: weights, template, system prompt,
# parameters) is pinned passes, a different manifest or a modified layer blob is removed and refused, a weights-only pin and an unpinned
# model are refused (unless the explicit OLLAMA_ALLOW_* switches are set), and "none" skips a model. Needs only /bin/sh and sha256sum.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/ollama" <<'STUB'
#!/bin/sh
# fake ollama: a model's weights digest lives in $FAKE_DIR/<model with / and : replaced>.digest, its manifest file and one small layer blob
# (the "template") under $OLLAMA_MODELS like the real volume.
f() { echo "$FAKE_DIR/$(echo "$1" | tr '/:' '__').digest"; }
mf() { n="${1%:*}"; t="${1##*:}"; mkdir -p "$OLLAMA_MODELS/manifests/registry.ollama.ai/library/$n"; echo "$OLLAMA_MODELS/manifests/registry.ollama.ai/library/$n/$t"; }
case "$1" in
  serve) sleep "${FAKE_SERVE_SECS:-1}" ;;
  list) exit 0 ;;
  show) if [ "$2" = "--modelfile" ]; then [ -f "$(f "$3")" ] || exit 1; echo "FROM /root/.ollama/models/blobs/sha256-$(cat "$(f "$3")")"; else [ -f "$(f "$2")" ] || exit 1; fi ;;
  pull)
    echo "$FAKE_PULL_DIGEST" > "$(f "$2")"
    tpl="$(printf 'tpl-%s' "$FAKE_MANIFEST_SALT" | sha256sum | cut -d' ' -f1)"
    mkdir -p "$OLLAMA_MODELS/blobs"
    printf 'tpl-%s' "${FAKE_BLOB_SALT:-$FAKE_MANIFEST_SALT}" > "$OLLAMA_MODELS/blobs/sha256-$tpl"
    printf '{"layers":[{"digest":"sha256:%s"}],"salt":"%s"}' "$tpl" "$FAKE_MANIFEST_SALT" > "$(mf "$2")" ;;
  rm) rm -f "$(f "$2")"; echo "$2" >> "$FAKE_DIR/removed" ;;
  run) exit 0 ;;
esac
STUB
chmod +x "$T/bin/ollama"
GOOD=$(printf 'a%.0s' $(seq 1 64)); BAD=$(printf 'b%.0s' $(seq 1 64))
# the manifest digest the stub writes for a salt
msha() { printf '{"layers":[{"digest":"sha256:%s"}],"salt":"%s"}' "$(printf 'tpl-%s' "$1" | sha256sum | cut -d' ' -f1)" "$1" | sha256sum | cut -d' ' -f1; }
M1=$(msha one); M2=$(msha two)
run() { # name expected_exit [env...]
  name="$1"; want="$2"; shift 2
  rm -rf "$T/d" "$T/m"; mkdir -p "$T/d" "$T/m"; rm -f "$T/ready"
  set +e
  env PATH="$T/bin:$PATH" FAKE_DIR="$T/d" OLLAMA_MODELS="$T/m" OLLAMA_READY_FILE="$T/ready" OLLAMA_GUARD_MODEL=guard:q OLLAMA_HOST_MODEL=host:e "$@" sh "$HERE/entrypoint.sh" >"$T/out" 2>&1
  got=$?; set -e
  [ "$got" = "$want" ] || { echo "FAIL $name: exit $got, wanted $want"; cat "$T/out"; exit 1; }
  echo "ok   $name"
}
# pull-only: manifest pins
run "pull, both manifests pinned and matching" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
run "pull, manifest differs: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=two OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
grep -q 'guard:q' "$T/d/removed" || { echo "FAIL: the mismatching model was not removed"; exit 1; }
run "pull, same weights but another template/system/params (manifest differs): refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=two OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M2
run "pull, a layer blob does not hash to its name: refused and removed" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one FAKE_BLOB_SALT=tampered OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
grep -q 'guard:q' "$T/d/removed" || { echo "FAIL: the model with a modified layer was not removed"; exit 1; }
grep -q 'the volume was modified' "$T/out" || { echo "FAIL: no message about the modified layer"; cat "$T/out"; exit 1; }
run "pull, weights-only pin: refused (template, system prompt and parameters unpinned)" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD
grep -q 'only its weights are pinned' "$T/out" || { echo "FAIL: no partial-pin message"; cat "$T/out"; exit 1; }
run "pull, weights-only pin with OLLAMA_ALLOW_PARTIAL_PIN=true" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD OLLAMA_ALLOW_PARTIAL_PIN=true
run "pull, weights and manifest both pinned, weights differ: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$BAD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
run "pull, no pin: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one
run "pull, no pin but OLLAMA_ALLOW_UNPINNED=true" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_ALLOW_UNPINNED=true
run "pull, host model none" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_HOST_MODEL=none OLLAMA_GUARD_MANIFEST=$M1
run "pull, headline model pinned and matching" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1 OLLAMA_HEADLINE_MODEL=chess:e OLLAMA_HEADLINE_MANIFEST=$M1
run "pull, headline model not pinned: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1 OLLAMA_HEADLINE_MODEL=chess:e
# serve mode: the models are already in the volume
serve() { # name expected_exit salt_in_volume [env...]
  name="$1"; want="$2"; salt="$3"; shift 3
  rm -rf "$T/d" "$T/m"; mkdir -p "$T/d" "$T/m"; rm -f "$T/ready"
  for m in guard:q host:e chess:e; do FAKE_PULL_DIGEST=$GOOD FAKE_MANIFEST_SALT=$salt FAKE_DIR="$T/d" OLLAMA_MODELS="$T/m" "$T/bin/ollama" pull "$m"; done
  set +e
  env PATH="$T/bin:$PATH" FAKE_DIR="$T/d" OLLAMA_MODELS="$T/m" OLLAMA_READY_FILE="$T/ready" OLLAMA_GUARD_MODEL=guard:q OLLAMA_HOST_MODEL=host:e "$@" sh "$HERE/entrypoint.sh" >"$T/out" 2>&1
  got=$?; set -e
  [ "$got" = "$want" ] || { echo "FAIL $name: exit $got, wanted $want"; cat "$T/out"; exit 1; }
  echo "ok   $name"
}
serve "serve, manifest pinned and matching: ready" 0 one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
[ -f "$T/ready" ] || { echo "FAIL: not marked ready"; exit 1; }
serve "serve, volume holds another model (manifest): refused, never ready" 1 two OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1
[ ! -f "$T/ready" ] || { echo "FAIL: marked ready with a wrong model"; exit 1; }
serve "serve, unpinned: refused" 1 one
serve "serve, headline model pinned too" 0 one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1 OLLAMA_HEADLINE_MODEL=chess:e OLLAMA_HEADLINE_MANIFEST=$M1
serve "serve, headline model differs: refused" 1 one OLLAMA_GUARD_MANIFEST=$M1 OLLAMA_HOST_MANIFEST=$M1 OLLAMA_HEADLINE_MODEL=chess:e OLLAMA_HEADLINE_MANIFEST=$M2
echo "all entrypoint checks passed"
