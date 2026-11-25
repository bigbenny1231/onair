# Signed messages and hashed byte strings

Every byte string that onair_proof signs, hashes or draws from is built in one Rust place,
`programs/onair_proof/src/lib.rs` → `mod messages`. Off-chain code (feed service, verdict service,
frontend verifier) must build identical bytes. The golden values below come from
`tests/litesvm/tests/proof.rs::settle_message_layout_is_stable` (run it with `-- --nocapture`).

All integers are little-endian. `||` is concatenation. `sha256` is plain SHA-256.

## 1. Settle message (Grade F and Grade R)

Signed with Ed25519 by the creator's `feed_key` (the key stored on the onair_core `Creator` account).

| offset | len | field |
|---|---|---|
| 0 | 16 | domain `b"ONAIR_SETTLE_V1\0"` |
| 16 | 32 | onair_proof program id |
| 48 | 1 | grade (0 F, 2 R; 1 C and 3 M are refused by settle_feed) |
| 49 | 1 | mode (0 Play points, 1 Real) |
| 50 | 32 | subject (call / rung / market pubkey) |
| 82 | 1 | outcome (1 YES, 2 NO, 3 VOID; 0 NONE refused) |
| 83 | 32 | evidence_root (Merkle root of frame hashes or equivalent) |
| 115 | 8 | drand_round, u64 LE (0 for Grade F) |
| 123 | 32 | cluster_tag (P1-14 / N7 / R3-8): the 32 bytes in `ProofConfig.cluster_tag`, derived by `initialize` (never zero); `update_extra_params` never replaces a live tag (all-zero in its `cluster_tag` argument means "keep the current one") |

Total 155 bytes. Rust: `messages::settle_message(program_id, grade, mode, subject, outcome, evidence_root, drand_round, cluster_tag)`.

The program id and mode are inside the message so a signature cannot be replayed on another deployment or
against the other mode's bond. The cluster tag (P1-14) closes the last gap: the same program id on devnet and mainnet (or a
fork) would otherwise accept one signature on both, so `initialize` derives a per-cluster tag and the feed service signs it
into every message; a mismatch makes `settle_feed` refuse. Services read the tag from the
ProofConfig account at start-up.

### How the signature reaches the program

The transaction carries a native Ed25519 precompile instruction (program
`Ed25519SigVerify111111111111111111111111111`) anywhere in the same transaction. `settle_feed` reads every
instruction through the instructions sysvar and needs one Ed25519 instruction whose entry matches
`(feed_key, message)` exactly. The runtime fails the whole transaction if any precompile signature is bad,
so a match proves the signature.

Ed25519 instruction data (one signature):

```
u8  num_signatures (1)
u8  padding (0)
u16 signature_offset            -> 16 + 32 = 48
u16 signature_instruction_index -> 0xFFFF
u16 public_key_offset           -> 16
u16 public_key_instruction_index-> 0xFFFF
u16 message_data_offset         -> 112
u16 message_data_size           -> 155
u16 message_instruction_index   -> 0xFFFF
[32] public key | [64] signature | [155] message
```

All three instruction indexes must be `0xFFFF` (data inside the precompile instruction itself). Entries
pointing at other instructions are ignored by onair_proof, so they cannot be used to smuggle a message.
`@solana/web3.js` `Ed25519Program.createInstructionWithPublicKey` produces exactly this layout.

## 2. Grade C question commitment

```
sha256( b"ONAIR_COMMIT_Q1\0" || subject[32] || question_hash[32] || answer[1] || salt[32] )
```

Posted by `commit_questions(subject, kind = 0, hash)` before the window opens; opened by
`reveal(subject, mode, question_hash, answer, salt)`, which creates a PROVISIONAL Grade C verdict whose
`evidence_root` is the commitment.

Golden: subject = `[2;32]`, question_hash = `[4;32]`, answer = 2, salt = `[5;32]` →
`885c65fedab9687543b2ecd972f22f7245367e3bc6d71883a34253177db85729`.

## 3. Grade R window commitment (house only)

```
sha256( b"ONAIR_WINDOW_V1\0" || subject[32] || secret[32] )
```

Posted with `commit_questions(subject, kind = 2, hash)` by the house creator. `reveal_window` opens it
with the secret, the drand round and the drand signature bytes (48-byte G1 for quicknet, or 96-byte G2).
On chain checks: hash match, `drand_round_time(round) <= now`, and `drand_round_time(round) >= committed_at`
(the round cannot predate the seal). The BLS signature itself is stored, not verified on chain; any
verifier checks it against the public drand quicknet key.

Golden: subject = `[2;32]`, secret = `[6;32]` →
`b5bae2754e1d02a6f3162915e5f4e2e643b9c14dd309f7ac391199ae1c0c9b15`.

`kind = 1` (CONFIG_ROOT) stores a house config Merkle root with no reveal step.

drand quicknet constants: genesis `1692803367`, period `3` s.
`drand_round_time(r) = genesis + (r - 1) * 3`.

## 4. Resolver panel seed and draw

```
seed  = sha256( b"ONAIR_PANEL_V2\0\0" || subject[32] || evidence_root[32] || kind[1] || slot u64 LE || slot_hash[32] )
value(i) = first 8 bytes, as u64 LE, of sha256( seed || [i as u8] )
```

`kind` 0 = REVIEW (Grade M pending), 1 = DISPUTE. `slot` is `Verdict.panel_slot`: when the verdict goes
PENDING (`post_ai_verdict`) or DISPUTED (`open_dispute`) the program commits `panel_slot = current slot + 8`
(`params::PANEL_DELAY_SLOTS`). `draw_panel` runs only after that slot has passed and reads `slot_hash` for it
from the SlotHashes sysvar (account `SysvarS1otHashes111111111111111111111111111`, passed as `slot_hashes`).
Nobody knows that hash when the panel becomes necessary, so the draw cannot be ground by choosing when to
call. The Panel stores `draw_slot = panel_slot` and the seed, so anyone can recompute the draw.

SlotHashes keeps about the last 512 slots. If nobody draws in time the hash ages out: `draw_panel` fails with
`SlotHashUnavailable`, and anyone may call `recommit_panel_slot`, which commits a new `panel_slot` (current
slot + 8) and emits `PanelSlotCommitted`. It is refused while the old hash is still available
(`SlotHashAvailable`).

The weights are not read live. Whenever a panel slot is committed (`post_ai_verdict` PENDING, `open_dispute`,
`recommit_panel_slot`) the program copies the registry into a `DrawSnapshot` ([b"snapshot", verdict]):
each entry's wallet and weight, in registry order, with the barred wallets (creator authority and feed key as
of the commit, plus the disputer) already at weight 0. `draw_panel` draws from that snapshot only, so staking,
unstaking (which reorders the registry), seat settlement or a feed-key change after the slot hash is public
cannot change the panel. Every pick is seated, including one that left the registry since (it has no stake
left to lock). The draw closes the snapshot and returns its rent to whoever paid for it (`snapshot.payer`).

Draw (weighted, without replacement), `draw_weighted(seed, weights, n)`:

1. `weights[j] = stake / 1_000_000 * max(rep, 1)` for each snapshot entry (as stored in the DrawSnapshot);
   entries for the creator's authority, its feed key and (for disputes) the disputer are 0.
2. For `i = 0..n`: stop if the total is 0; `r = value(i) mod total`; walk the entries in snapshot order
   summing weights, pick the first entry where `r < running_sum`, then zero its weight.

Panel size: 5 for review, 11 for disputes, fewer if fewer resolvers exist (minimum 3).
Golden: seed for subject `[2;32]`, root `[3;32]`, kind 1, slot 42, slot_hash `[0x55;32]` =
`9e6c285b0f522d7c652d8edd6016735d8b05bade1f546c104edcd1ec845674e3`, value(0) = `17920149036290002451`.

A slot leader can still withhold its own block to reroll that one slot's hash; a VRF would close that and
would change the version again (`ONAIR_PANEL_V3`).

Majority: a choice wins when it has more than half of the votes cast (missed seats do not count).

Lapse: if no panel was drawn `params::LAPSE_SECS` (6 h) after it became necessary (too few eligible
resolvers, or nobody drew), anyone may lapse it. `lapse_review` (from `Verdict.settled_at`): a PENDING Grade M
verdict becomes FINAL with outcome VOID, since it never had an outcome. `lapse_dispute` (from
`Dispute.opened_at`): the dispute becomes LAPSED and the verdict FINAL with outcome VOID (`original_outcome`
keeps the creator's outcome); the disputer's bond is refunded in full and the creator's dispute hold released.
A dispute nobody heard proves neither side right, so a subject that has not paid out refunds everyone instead
of letting the creator's outcome win by default; a call that already settled on the PROVISIONAL verdict keeps
its payout (nothing is clawed back). The disputer loses nothing, because the panel's absence is not the
disputer's fault.

Locks: when a filled snapshot has at least `MIN_PANEL` entries with weight > 0, each of them counts one
pending draw in `RegistryEntry.open_seats` until the draw, a lapse or a recommit releases it, and a resolver
with `open_seats > 0` cannot unstake. A resolver eligible at the snapshot therefore still has its stake at the
draw. A snapshot with fewer drawable entries takes no locks (wave 1f), and `open_dispute` refuses to open on
one (`NotEnoughResolvers`), so a dispute that opens can always be drawn; a lapse to VOID then needs everyone,
creator and keepers included, to leave it undrawn for `LAPSE_SECS`.

## 5. Grade M (AI verdict)

No signed message. `post_ai_verdict` must be signed by `ProofConfig.verdict_key`. Fast path (PROVISIONAL)
only when `models_agree` and `confidence_bps >= 9000`; otherwise the verdict is PENDING with
`ai_outcome` recorded and a review panel decides.

## 6. Reputation tiers (onair_core)

| tier | rep |
|---|---|
| 0 none | < 100 |
| 1 Bronze | 100 |
| 2 Silver | 500 |
| 3 Gold | 2000 |

Resolvers need Silver, an eligibility pass, 10,000 Play points staked, and no exclusion.
Per settled seat: correct +10 rep; wrong -20 rep and 5% of stake; missed -5 rep and 1% of stake.
Penalties go to `ProofConfig.penalty_pool` (held in the stake vault).

## 7. Dispute bond

`bond = clamp(stake * 10%, 5 * unit, 50 * unit)`. `stake` is the verdict's recorded pot; for a market
(subject owned by onair_markets, a MarketLink) it is the link's Oracle liquidity `lp_deposited` (read at
byte offset 264). Any other subject with no pot recorded cannot be disputed (`PotNotRecorded`), whoever owns
the account (a call delegated to the ER included). `unit` is per mode in `ProofConfig.dispute_unit`:
Play `1_000_000` (1 point), Real `10_000_000` lamports (0.01 SOL, the point-equivalent default; admin can
change it with `update_params`). Window: `DISPUTE_WINDOW = 600 s` from `settled_at`. For a market,
`open_dispute` writes that liquidity into `Verdict.pot` (when it is 0), so `pot` is always the stake the bond was
sized on. Overturn slashes `min(bond_now, max(pot, dispute_bond))` from the creator's bond into the core dispute pool, refunds the
disputer's bond, and pays the disputer a reward of `min(dispute_bond, slash)`. Payouts already made under
the original outcome are never clawed back.

## 8. Chat sign-in (services/relay, off chain)

Room chat has no accounts. The relay sends each chat socket a fresh 32-byte nonce (64 lowercase hex) in its
`hello`. To post, the wallet signs, with the standard Solana `signMessage` (Ed25519 over the raw bytes, no
prefix), the UTF-8 text

```
ONAIR/CHAT/AUTH/v1
wallet: <base58 address>
nonce: <nonce hex>
relay: <relay origin>
```

with `\n` line ends and no trailing newline. `<relay origin>` is the WebSocket origin of the relay the browser dialled,
exactly `new URL(VITE_RELAY_URL).origin` (for example `wss://onair.example.com`; no path, no trailing slash). The relay
announces the same value as `origin` in its `hello`, the browser signs only when that equals the origin it dialled, and the
relay accepts only its own (`RELAY_PUBLIC_ORIGIN`), so a signature collected by a look-alike relay signs in nowhere
(RT-E-10). The relay checks the signature against the address, then rotates
the nonce, so one signature signs in one socket once. It carries no amount, no instruction and nothing a
program accepts; it only names the wallet that speaks in chat.


## 9. Pack key message (v3; v2 and v1 still open old packs)

The creator's wallet signs this text (Ed25519, deterministic) and the signature is the only secret the pack's master key is derived from. It is domain separated: a
signature of anything else cannot decrypt a pack, and the text itself tells the signer it must not be signed for another site.

```
Onair pack key v3
This only unlocks the answers of your own question pack. It sends nothing and costs nothing.
Never sign it for another site: with this signature anyone can read your answers before you reveal them.
app: <stable app id, VITE_PACK_APP_ID, default "onair">
pack: <pack root, 64 lowercase hex>
```

Lines are joined with `\n`, no trailing newline. The app line is a STABLE app id, not the page's origin (v2 tied the key to one origin, so a pack sealed on a preview or localhost URL could not be
opened on the production domain, and the answers exist nowhere else). The origin line never added protection (a phishing page can print the real origin in the text it asks you to sign); the warning
and the pack root are what separate this text from a login challenge. Never change the app id after launch: packs sealed under one id open only under that id. A v3 sealed blob starts with the
marker byte 3, so opening a new pack costs one signature and no trial. A blob without it was sealed by v2 or v1: it is tried with the v2 message (`Onair pack key v2`, `app: <origin>`) for this page's
origin and every origin in `VITE_PACK_ORIGINS`, then with v1 (`"Onair pack key v1:<root>"`), each key cached per pack root; a wallet refusal stops the search. The first save of a pack signs it twice
and refuses a wallet whose two signatures differ (the key could not be derived again). The indexer serves a pack backup's ciphertext only to the session of the wallet that stored it
(`GET /v1/pack-backups/:commitment` with the `POST /v1/follows/session` token; `cache-control: private, no-store`).

## 10. Follows session (services/indexer, off chain)

`POST /v1/follows/session {message, signature}`: `message` is the JSON `{ "domain": "onair-follows-session-v1", "wallet", "ts", "nonce" }` signed by the wallet. The answer is a random bearer token
(kept only as its sha256, in memory), valid `followSessionTtlS` (default 2 h), that reads that wallet's follow list (`GET /v1/follows/me`) and pack backups and opens the private `follows:<wallet>` push
topic. A push is delivered only while the session that opened the subscription is alive (it is dropped with a `dropped` notice otherwise); a 60 s sweep removes expired sessions. The web starts the
session on an explicit Connect click for a wallet that pops up a prompt (never on page load) and keeps the token for the tab in sessionStorage (2 h, bound to its owner), so a reload signs nothing.

## 11. Studio requests and prepaid frame fees (services/proof-worker)

Every Studio request is `{message, signature}`: `message` is a JSON string `{ domain, action, aud, authority, ts, payload }` signed by `authority` (hex Ed25519 over the UTF-8 bytes), `ts` within 300 s, `aud` the
worker's audience when it has one, a signature usable once. `action: "add_credit"` with `payload: { feeTx }` is how a creator WITHOUT a real on-chain bond (`>= PROOF_PAYER_MIN_BOND_LAMPORTS`; a Play-points bond
never counts) pays for its frame proofs: it sends lamports from its own wallet to the payer address in `GET /studio/config`, and posts the transaction signature. The worker accepts a successful system transfer
from that wallet to the payer, once per signature, and each `open_call` then spends `callFeeLamports` of the credit (`credit_required` when it is used up). `POST /studio/credit` answers `{credit, callFeeLamports}`.

