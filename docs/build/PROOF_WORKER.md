# Proof worker (creator video streams)

`services/proof-worker` turns a creator's live video into the frame root that `onair_proof` stores for a
call (plan 05 "Proof worker", 02 decision on grades, 03 "Verify clip"). House channels never use it; they
sign state checkpoints in the house runner instead.

## Pipeline
1. **Source.** `POST /streams` starts one ffmpeg per stream. `{kind:"url"}` reads any RTMP, RTMPS, SRT,
   RTSP or HLS URL (local files only with `PROOF_ALLOW_FILE_INPUTS=true`). `{kind:"livekit", room, identity}`
   finds the creator's camera (else screen share) track and starts a LiveKit track-composite egress that
   pushes RTMP into this box's RTMP ingest (`PROOF_RTMP_PUSH_URL`, ports from 1935). LiveKit has no
   server-side frame tap, so egress is the server SDK route. Both give the same frames.
   **The RTMP ingest** (`src/sources/rtmpgate.ts`) is the worker's own small RTMP server, not `ffmpeg -listen`: it does the
   handshake, answers `connect` / `createStream`, and compares the `publish` stream name (the secret stream key, constant
   time) with the expected one. ffmpeg is started only after a publisher has authenticated and reads its audio and video as FLV on
   stdin, so an unauthenticated, wrong-key or extra connection never reaches ffmpeg and cannot disturb a live ingest. Before
   `publish` only control messages and AMF0 commands are accepted (AMF3 commands, shared objects, media and data drop the
   connection); at most 64 pre-publish sockets at once (16 per address), the oldest dropped first, each with a 10 s deadline and a
   256 KB cap. A second publisher while one is live is refused. When the publisher goes away the stream (and ffmpeg) ends: the
   encoder starts a new stream with a new call, it does not splice into the old one.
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

## Who the payer covers (fin-off2)

Every Studio call the worker accepts costs its payer one `commit_frames` transaction. Free coverage needs a REAL on-chain creator bond: the creator's `bond[real]` must be at least
`PROOF_PAYER_MIN_BOND_LAMPORTS` (default 0.1 SOL; 0 = everyone is covered, for a localnet), so a farm of wallets costs real stake (locked for the bond cooldown, slashable) instead of nothing,
and a Play-points bond never counts. Bonded creators share `PROOF_PAYER_DAILY_LAMPORTS`, one wallet at most `PROOF_PAYER_WALLET_SHARE` (default 0.2) of it and at most `PROOF_PAYER_BOND_MULTIPLE` (default 0.5) x its real bond a day, so a farm of bonded wallets must lock more stake than it can burn; a bonded creator that used its allowance (or the day) falls back to its own prepaid credit, else is asked to prepay (`credit_required`). Credited fee transactions are remembered by on-chain age (30 days), never by count. A creator WITHOUT such a bond is not
refused: `GET /studio/config` publishes `{payer, callFeeLamports, minBondLamports}`, the creator prepays from its own wallet (one system transfer to the payer, any number of calls) and posts the
signature (`POST /studio/credit`, signed `add_credit` {feeTx}); the worker checks on chain that it succeeded, came FROM that wallet and went TO the payer, credits it once (a signature counts
once, credits survive a restart), and each `open_call` spends `callFeeLamports` of it. Prepaid calls cost the payer nothing net, so they never touch the day's budget and unbonded wallets cannot
lock anyone out. An `open_call` without credit answers `credit_required: ...`; the Studio's host console shows the waiting calls and a "Pay for 20 calls" button. With no separate payer
keypair the first feed key is the payer.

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
