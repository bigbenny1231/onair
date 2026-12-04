#!/bin/sh
# MediaMTX runOnReady of a phone's hidden path src/<stream address> (deploy/mediamtx.yml), inside the mediamtx container
# (bluenviron/mediamtx:<version>-ffmpeg, Alpine with FFmpeg). The phone's WebRTC publish carries H.264 + Opus, and Safari before iOS 17 cannot
# play Opus in HLS, so this republishes it to the viewers' path <stream address>: video copied as is (no decode, no encode), audio re-encoded
# to AAC-LC 96 kb/s, over RTSP on the container's own loopback as user "transcoder". The proof worker's auth hook allows that publish only
# from loopback, with ONAIR_TRANSCODER_PASS, to a path with a live Studio session.
# Life cycle: MediaMTX starts this when src/<addr> becomes ready, restarts it 5 s after it exits (runOnReadyRestart), and sends SIGINT to its
# whole process group (this shell, ffmpeg, the log filter) when src/<addr> is no longer ready (the phone stopped or was kicked).
set -u

src=${MTX_PATH:-}
addr=${G1:-}
case "$addr" in
  '' | *[!123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]*) echo "aac: '$src' is not a phone path" >&2; exit 1 ;;
esac
if [ "${#addr}" -lt 32 ] || [ "${#addr}" -gt 44 ] || [ "$src" != "src/$addr" ]; then echo "aac: '$src' is not a phone path" >&2; exit 1; fi
pass=${ONAIR_TRANSCODER_PASS:-}
case "$pass" in *[!0-9A-Za-z]* | '') echo "aac: ONAIR_TRANSCODER_PASS is not set (letters and digits, 16 or more)" >&2; exit 1 ;; esac
if [ "${#pass}" -lt 16 ]; then echo "aac: ONAIR_TRANSCODER_PASS is shorter than 16 characters" >&2; exit 1; fi
port=${RTSP_PORT:-8554}

# ffmpeg names its output URL (which holds the password) in some error messages: its stderr goes through a filter that blanks the password.
dir=$(mktemp -d) || exit 1
mkfifo "$dir/err" || exit 1
while IFS= read -r line; do printf '%s\n' "${line//$pass/***}" >&2; done < "$dir/err" &

# -map 0:v? / 0:a?: a phone that sends only video (or only audio) still goes on air.
ffmpeg -hide_banner -nostdin -nostats -loglevel warning \
  -rtsp_transport tcp -i "rtsp://127.0.0.1:$port/$src" \
  -map '0:v?' -map '0:a?' -c:v copy -c:a aac -b:a 96k -ar 48000 \
  -f rtsp -rtsp_transport tcp "rtsp://transcoder:$pass@127.0.0.1:$port/$addr" 2> "$dir/err" &
pid=$!
# the shell outlives the signal long enough to see ffmpeg out (and to pass it on when only the shell was signalled)
trap 'kill -TERM "$pid" 2>/dev/null' INT TERM
echo "aac: $src -> $addr (video copy, audio AAC 96k), ffmpeg pid $pid" >&2

rc=0
wait "$pid" || rc=$?
# a signal can end the wait before ffmpeg itself has exited
while kill -0 "$pid" 2>/dev/null; do rc=0; wait "$pid" || rc=$?; done
wait
rm -rf "$dir"
echo "aac: ffmpeg for $src exited ($rc)" >&2
exit "$rc"
