#!/bin/sh
# Tests entrypoint.sh against a fake `ollama` (P5-17): a pinned digest passes, a different one is removed and refused, an unpinned
# model is refused unless OLLAMA_ALLOW_UNPINNED=true, and "none" skips a model. Needs only /bin/sh.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/ollama" <<'STUB'
#!/bin/sh
# fake ollama: models and their weights digests live in $FAKE_DIR/<model with / and : replaced>.digest
f() { echo "$FAKE_DIR/$(echo "$1" | tr '/:' '__').digest"; }
case "$1" in
  serve) sleep "${FAKE_SERVE_SECS:-1}" ;;
  list) exit 0 ;;
  show) if [ "$2" = "--modelfile" ]; then [ -f "$(f "$3")" ] || exit 1; echo "FROM /root/.ollama/models/blobs/sha256-$(cat "$(f "$3")")"; else [ -f "$(f "$2")" ] || exit 1; fi ;;
  pull) echo "$FAKE_PULL_DIGEST" > "$(f "$2")" ;;
  rm) rm -f "$(f "$2")"; echo "$2" >> "$FAKE_DIR/removed" ;;
  run) exit 0 ;;
esac
STUB
chmod +x "$T/bin/ollama"
GOOD=$(printf 'a%.0s' $(seq 1 64)); BAD=$(printf 'b%.0s' $(seq 1 64))
run() { # name expected_exit [env...]
  name="$1"; want="$2"; shift 2
  rm -rf "$T/d"; mkdir -p "$T/d"; rm -f "$T/ready"
  set +e
  env PATH="$T/bin:$PATH" FAKE_DIR="$T/d" OLLAMA_READY_FILE="$T/ready" OLLAMA_GUARD_MODEL=guard:q OLLAMA_HOST_MODEL=host:e "$@" sh "$HERE/entrypoint.sh" >"$T/out" 2>&1
  got=$?; set -e
  [ "$got" = "$want" ] || { echo "FAIL $name: exit $got, wanted $want"; cat "$T/out"; exit 1; }
  echo "ok   $name"
}
# pull-only: pins match
run "pull, both pinned and matching" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD
run "pull, digest differs: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$BAD OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD
grep -q 'guard:q' "$T/d/removed" || { echo "FAIL: the mismatching model was not removed"; exit 1; }
run "pull, no pin: refused" 1 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD
run "pull, no pin but OLLAMA_ALLOW_UNPINNED=true" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD OLLAMA_ALLOW_UNPINNED=true
run "pull, host model none" 0 OLLAMA_PULL_ONLY=1 FAKE_PULL_DIGEST=$GOOD OLLAMA_HOST_MODEL=none OLLAMA_GUARD_DIGEST=$GOOD
# serve mode: the models are already in the volume
serve() { # name expected_exit digest_in_volume [env...]
  name="$1"; want="$2"; have="$3"; shift 3
  rm -rf "$T/d"; mkdir -p "$T/d"; rm -f "$T/ready"
  echo "$have" > "$T/d/guard_q.digest"; echo "$have" > "$T/d/host_e.digest"
  set +e
  env PATH="$T/bin:$PATH" FAKE_DIR="$T/d" OLLAMA_READY_FILE="$T/ready" OLLAMA_GUARD_MODEL=guard:q OLLAMA_HOST_MODEL=host:e "$@" sh "$HERE/entrypoint.sh" >"$T/out" 2>&1
  got=$?; set -e
  [ "$got" = "$want" ] || { echo "FAIL $name: exit $got, wanted $want"; cat "$T/out"; exit 1; }
  echo "ok   $name"
}
serve "serve, pinned and matching: ready" 0 $GOOD OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD
[ -f "$T/ready" ] || { echo "FAIL: not marked ready"; exit 1; }
serve "serve, volume holds another digest: refused, never ready" 1 $BAD OLLAMA_GUARD_DIGEST=$GOOD OLLAMA_HOST_DIGEST=$GOOD
[ ! -f "$T/ready" ] || { echo "FAIL: marked ready with a wrong model"; exit 1; }
serve "serve, unpinned: refused" 1 $GOOD
echo "all entrypoint checks passed"
