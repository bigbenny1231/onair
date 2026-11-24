# Proof worker (creator video streams)

`services/proof-worker` turns a creator's live video into the frame root that `onair_proof` stores for a
call (plan 05 "Proof worker", 02 decision on grades, 03 "Verify clip"). House channels never use it; they
sign state checkpoints in the house runner instead.

## Pipeline
1. **Source.** `POST /streams` starts one ffmpeg per stream. `{kind:"url"}` reads any RTMP, RTMPS, SRT,
   RTSP or HLS URL (local files only with `PROOF_ALLOW_FILE_INPUTS=true`). `{kind:"livekit", room, identity}`
   finds the creator's camera (else screen share) track and starts a LiveKit track-composite egress that
   pushes RTMP into an ffmpeg listener on this box (`PROOF_RTMP_PUSH_URL`, ports from 1935). LiveKit has no
   server-side frame tap, so egress is the server SDK route. Both give the same frames.
2. **Frames.** One frame every 2 s, scaled to 1280 wide, mjpeg (`-q:v 4`). The JPEG is split out of the
   pipe byte for byte, stored under `sha256(bytes)` (`/data/frames/ab/<hash>.jpg`) and re-hashed on every
   read. The same ffmpeg writes rolling 2 s MPEG-TS segments for the clip.
3. **Call windows.** `POST /calls {callId, streamId, openAt}` (unix ms; lock = open + 12 s, watch ends
   30 s later). Every frame whose timestamp falls in `[openAt, watchEndsAt]` joins the call in time order;
   frames from the last 120 s are attached if the call is registered late. Calls may overlap.
4. **Close.** At `watchEndsAt` + 1.5 s grace: root over the call's frames, `first_ts`/`last_ts` in unix
   seconds, the newest 12 s of segments joined into `clips/<callId>.mp4` (sha256 kept), then the root is
   posted. A window with no frames commits nothing (`no_frames`).
5. **Post.** `commit_frames(subject = callId, root, frame_count, first_ts, last_ts)`. Retries with
   exponential backoff (0.5 s doubling to 30 s, 8 tries, then every `PROOF_REPOST_INTERVAL_MS`). Idempotent:
   the adapter reads `FrameRoot` [b"frames", creator, subject] first (creator = the onair_core Creator PDA); the same root means "already", a different
   root is a permanent refusal (FrameRoot is init-once). Call state survives restarts (`/data/calls/*.json`).

## Merkle rule (shared with onair_proof and the verdict service)
`leaf = sha256(frame bytes)`, `parent = sha256(left || right)`, an odd last node moves up unchanged, no
prefixes. `onair_proof` stores the root as given (it has no on-chain Merkle check), so the rule is pinned by
`services/proof-worker/test/vectors/frame_merkle.json`: the TS tests regenerate and compare it, and
`tests/litesvm/tests/frame_merkle.rs` recomputes every root and proof in Rust and sends the TS-encoded
instruction to `onair_proof.so`. Proofs carry `index` and `frameCount`; verification requires the sibling
positions those imply, which also stops a 64-byte "frame" posing as an inner node (the worker drops
64-byte frames too).

## commit_frames encoding (hand codec, swappable for the IDL)
Data: `sha256("global:commit_frames")[0..8]` `07fd5eb2cf873e34`, subject (32), root (32), frame_count u32 LE,
first_ts i64 LE, last_ts i64 LE: 92 bytes. Accounts: payer (writable signer), feed (signer, must equal
`Creator.feed_key`), creator (onair_core Creator), frames PDA (writable, init), system program. The Solana
adapter reads the Creator account and signs with whichever of `PROOF_FEED_KEYPAIRS` is its feed key, so a
creator using the hosted worker sets its feed key to the worker's key. `CommitFramesCodec` is an interface:
an IDL-driven codec from `idls/onair_proof.json` can replace `HandCodec` and must keep the vectors passing.
CU in LiteSVM: about 15.2k.

## HTTP API (port 8791; Caddy serves the GETs at `/proof/*`)
| Route | |
|---|---|
| `GET /calls/:callId/frames` | status, `root: {kind:"frame", hash}`, tx, clip, frames `[{index, ts, hash, bytes, url}]` |
| `GET /frames/:hash` | exact JPEG bytes (immutable cache) |
| `GET /calls/:callId/proof/:hash` or `?index=N` | `{index, frameCount, leaf, root, path:[{sibling, position}]}` |
| `GET /calls/:callId/clip` | 12 s MP4, `x-clip-sha256` header |
| `POST /streams`, `GET/DELETE /streams/:id`, `POST /calls`, `POST /calls/:id/close` | Bearer `PROOF_WORKER_TOKEN` |

## Tests
- `cd services/proof-worker && npm test`: 43 tests, one skipped until `idls/onair_proof.json` is on the branch (it checks the hand codec against the IDL; it passes against the wave1b IDL) (Merkle and proofs, JPEG splitting, real ffmpeg on a
  synthetic testsrc stream, clips, codec bytes, retry and recovery, LiveKit source against fakes, HTTP API).
- `npm run test:e2e`: solana-test-validator (Docker, `seccomp=unconfined` for io_uring) with onair_core and
  onair_proof loaded and a preloaded Creator; posts, reads back, reposts, refuses conflicts, and runs the
  whole worker against it. Build first: `scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'`.
- `cargo test -p onair-litesvm-tests --test frame_merkle`: the Rust cross-check above.

## Open
- S3-compatible store: `BlobStore` interface only; `PROOF_STORE=s3` refuses to start until there is an account.
- LiveKit path is tested against fakes only (no account here). Egress must reach the RTMP ports.
- Clip mode `copy` cuts on keyframes; creators should keep OBS keyframes at 2 s, or use `encode`.
