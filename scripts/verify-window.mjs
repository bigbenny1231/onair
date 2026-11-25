#!/usr/bin/env node
/**
 * Offline verifier for one house window (docs/build/HOUSE_FEED.md, "Verifying a window yourself").
 *
 * It trusts nothing the operator serves. Everything a window is checked against comes from the chain (read here with --rpc, or handed in
 * with --chain after you read it yourself), and the replay is the very same `verify()` the web app runs (packages/house-sim). Three things are checked:
 *
 *   1. the replay bundle: signatures, the drand beacon, the bound live world, the whole window re-run tick by tick, the checkpoint root,
 *      pinned to the on-chain Call (lock time, drand round, question, window commitment), the house feed key, the committed config root,
 *      the single open-anchor commitment posted between open_call and lock_call (which also carries the AI gateway's decision-log head
 *      for a headline window), the verdict's evidence root and outcome, and for Higher or Lower the pack's seed round;
 *   2. the relay's archive of the window's signed events against the daily digest the house runner posted on chain
 *      (SPL Memo `onair-archive-v1 <day> <count> <root> <prevRoot>`): the saved window must hash to its leaf, the path must reach
 *      the day's root, and the root must be the one in the memo;
 *   3. (headline windows) the attestation log head committed with the open anchor, and that every attestation of the window was decided after it.
 *
 * Usage
 *   node scripts/verify-window.mjs --bundle <bundle.json> --rpc <url> --call <call address> [options]
 *   node scripts/verify-window.mjs --bundle <bundle.json> --chain <chain.json> [options]
 *
 * Options
 *   --bundle <file>            the replay bundle (GET <feed>/bundles/<channel>/<windowId>.json or <relay>/house/bundle/<call>)
 *   --rpc <url>                a Solana RPC: reads the Call, Stream, Creator (feed key), the config-root commitment, the open anchor and the verdict
 *   --call <address>           the on-chain call of the window (with --rpc)
 *   --chain <file>             instead of --rpc: JSON {call, lockAt, openedAt, drandRound, questionHash, secretHash, feedKey, configRoot, configCommittedAt,
 *                              openAnchor?, openAnchorCommittedAt?, packSeedRound?, packSeedStatus?, packSeedDetail?, keepers?, verdictStatus?, originalOutcome?, evidenceRoot?, outcome?} (seconds; hex strings; outcome YES|NO|VOID)
 *   --program-id <name=addr>   override a program id for --rpc (repeatable; default: the ids in idls/)
 *   --archive <file>           the saved relay archive window (GET <relay>/house/archive/<channel>/<windowId>.json)
 *   --proof <file>             the relay's inclusion proof (GET <relay>/house/archive/proof/<channel>/<windowId>.json)
 *   --memo-tx <signature>      (with --rpc) the on-chain daily digest memo. It is AUTHENTICATED: the transaction must have succeeded, carry exactly one memo,
 *                              be signed by the house keeper, and be the only digest of that day in the keepers' histories (an identical re-post counts once; every candidate
 *                              memo is fetched and authenticated, so a stranger's memo that merely lists the keeper is ignored; the prevRoot must chain to the
 *                              previous day's root when that is in the history). Without --memo-tx the script finds it itself from the
 *                              keeper's history when --rpc is given.
 *   --keeper <address>         the house keeper (repeatable), pinned from a source the operator does not control. Default with --rpc: the call's stream
 *                              operator and authority read from the chain. With --chain: the "keeper"/"keepers" field.
 *   --memo <text> | --memo-file <file> --allow-unauthenticated-memo   the memo text you copied yourself. Anyone can post a memo from any wallet, so this
 *                              only proves the saved window matches THAT text; the result says so and the run does not count as pinned to the house.
 *   --expected-attest-key <hex>   a gateway attestation key from a source the operator does not control (else a headline window is operator-trusted)
 *   --local-test-chain <seed>  accept a runner started with BEACON_MODE=local (LOCAL TEST BEACON, not drand)
 *
 * Exit code 0 only when every check that was asked for passed; the last line says what the result is pinned to.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, many = false) => {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === name) { out.push(args[i + 1]); args.splice(i, 2); i--; }
  return many ? out : out[0];
};
const bundleFile = flag("--bundle");
const rpc = flag("--rpc");
const callArg = flag("--call");
const chainFile = flag("--chain");
const archiveFile = flag("--archive");
const proofFile = flag("--proof");
const memoArg = flag("--memo");
const memoFile = flag("--memo-file");
const memoTx = flag("--memo-tx");
const keeperArgs = flag("--keeper", true);
const allowUnauthMemo = args.includes("--allow-unauthenticated-memo");
if (allowUnauthMemo) args.splice(args.indexOf("--allow-unauthenticated-memo"), 1);
const attestKey = flag("--expected-attest-key");
const localSeed = flag("--local-test-chain");
const programIds = Object.fromEntries(flag("--program-id", true).map((s) => s.split("=")));
if (!bundleFile || (!rpc && !chainFile && !archiveFile) || args.length) {
  console.error(readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*|^ \* ?|^#!.*\n/gm, "").trim());
  process.exit(2);
}

const lines = [];
let bad = 0;
const say = (ok, what, detail = "") => { if (!ok) bad += 1; lines.push(`${ok ? "OK  " : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`); };
const note = (what) => lines.push(`     ${what}`);
const lower = (s) => String(s ?? "").toLowerCase();
const hexOf = (b) => Buffer.from(b).toString("hex");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

const sim = await import(join(root, "packages/house-sim/src/index.ts"));
const bundle = json(bundleFile);
note(`window ${bundle.channel} #${bundle.windowId}, feed key ${String(bundle.feedKey).slice(0, 16)}..., config root ${String(bundle.configRoot).slice(0, 16)}...`);

/* ---------------- what the chain says ---------------- */
let chain = null;
if (chainFile) {
  chain = json(chainFile);
} else if (rpc) {
  if (!callArg) { console.error("--rpc needs --call <address>"); process.exit(2); }
  const { OnairClient, base58Encode } = await import(join(root, "services/indexer/src/chain/onair-client.ts"));
  const client = new OnairClient({ rpcUrl: rpc, programIds: Object.keys(programIds).length ? programIds : undefined });
  const call = await client.account("onair_calls", callArg, "Call");
  if (!call) { console.error(`no call ${callArg} on this cluster`); process.exit(1); }
  const stream = await client.account("onair_calls", String(call.stream), "Stream");
  if (!stream?.is_house) { console.error("this call is not on a house stream"); process.exit(1); }
  const creator = await client.account("onair_core", String(stream.creator), "Creator");
  const verdictAddr = await client.verdictAddress(callArg, String(stream.creator));
  const verdict = await client.account("onair_proof", verdictAddr, "Verdict");
  const commitOf = async (hash) => {
    const subject = base58Encode(Uint8Array.from(Buffer.from(hash, "hex")));
    const c = await client.account("onair_proof", await client.pdas.proof.commit(String(stream.creator), subject, 1), "Commitment");
    return c && String(c.creator) === String(stream.creator) && c.kind === 1 ? { hash: hexOf(c.hash), at: Number(c.committed_at) } : null;
  };
  const cfg = await commitOf(lower(bundle.configRoot));
  // the one CONFIG_ROOT commitment by the house creator between open_call and lock_call is the open anchor (more than one: nothing is pinned)
  const mine = await client.accounts("onair_proof", "Commitment", [{ offset: 40, bytes: String(stream.creator) }]);
  const between = mine.filter((c) => c.data.kind === 1 && Number(c.data.committed_at) >= Number(call.opened_at) && Number(c.data.committed_at) <= Number(call.lock_at) && hexOf(c.data.hash) !== lower(bundle.configRoot));
  // Higher or Lower: the pack seed round is the lock round of an earlier call on this stream. The pack's seed names that call (seed.call); a pack made before that
  // field is pinned by counting (window k of a pack is call index - k). The first pack after a fresh start has no earlier call: it is not pinned, and says so.
  let packSeedRound, packSeedStatus, packSeedDetail;
  if (bundle.channel === "hilo") {
    const callAt = async (i) => client.account("onair_calls", await client.pdas.calls.call(String(call.stream), i), "Call");
    const pin = await sim.resolvePackSeed({
      seed: bundle.question?.seed, stream: String(call.stream), callIndex: Number(call.index), questionId: Number(bundle.open?.questionId ?? 0),
      readCall: async (a) => { const c = await client.account("onair_calls", a, "Call"); return c ? { stream: String(c.stream), index: Number(c.index), drandRound: Number(c.drand_round), neverLocked: sim.callNeverLocked(Number(c.phase), Number(c.void_reason)) } : undefined; },
      readIndex: async (i) => { const c = await callAt(i); return c ? { stream: String(c.stream), index: Number(c.index), drandRound: Number(c.drand_round), neverLocked: sim.callNeverLocked(Number(c.phase), Number(c.void_reason)) } : undefined; },
      roundOfIndex: async (i) => { const sc = await callAt(i); return sc ? Number(sc.drand_round) : undefined; },
    });
    packSeedStatus = pin.status; packSeedDetail = pin.detail;
    if (pin.status === "pinned") packSeedRound = pin.round;
    else if (pin.status === "wrong" && pin.expected !== undefined) packSeedRound = pin.expected;
  }
  chain = {
    call: callArg, lockAt: Number(call.lock_at), openedAt: Number(call.opened_at), drandRound: Number(call.drand_round), questionHash: hexOf(call.question_hash),
    secretHash: hexOf(call.secret_hash), feedKey: base58Encode(Uint8Array.from(creator.feed_key)), configRoot: cfg?.hash, configCommittedAt: cfg?.at,
    ...(between.length === 1 ? { openAnchor: hexOf(between[0].data.hash), openAnchorCommittedAt: Number(between[0].data.committed_at) } : {}),
    anchorCandidates: between.length, ...(packSeedRound !== undefined ? { packSeedRound } : {}), ...(packSeedStatus ? { packSeedStatus, packSeedDetail } : {}),
    // the house signed (replayed) the ORIGINAL outcome: once a dispute overturned the verdict the chain holds the corrected one and original_outcome the house's
    ...(verdict ? { evidenceRoot: hexOf(verdict.evidence_root), outcome: ["", "YES", "NO", "VOID"][Number(verdict.outcome)] ?? "", verdictStatus: Number(verdict.status), originalOutcome: ["", "YES", "NO", "VOID"][Number(verdict.original_outcome)] ?? "" } : {}),
    keepers: [...new Set([stream.operator, stream.authority].map(String))],
  };
}

/* ---------------- 1. the replay ---------------- */
if (chain) {
  // the feed key is a base58 address on chain, hex in the bundle
  let feedKeyHex = chain.feedKey;
  if (feedKeyHex && !/^[0-9a-f]{64}$/i.test(feedKeyHex)) {
    const { base58Decode } = await import(join(root, "services/indexer/src/chain/onair-client.ts"));
    feedKeyHex = hexOf(base58Decode(feedKeyHex));
  }
  say(!!feedKeyHex && lower(bundle.feedKey) === lower(feedKeyHex), "the bundle is signed by the house feed key on chain", `${String(feedKeyHex).slice(0, 16)}...`);
  say(!!chain.configRoot && lower(chain.configRoot) === lower(bundle.configRoot), "the house config this window ran under is committed on chain", chain.configCommittedAt ? `at ${chain.configCommittedAt}` : "not found");
  if (chain.anchorCandidates !== undefined && chain.anchorCandidates !== 1) note(`open anchor not pinned: ${chain.anchorCandidates} CONFIG_ROOT commitments by the house between open_call and lock_call (exactly one is required)`);
  const { QUICKNET } = await import(join(root, "packages/house-sim/src/drand.ts"));
  const { LocalTestBeacon } = await import(join(root, "packages/house-sim/src/drand-local.ts"));
  const chains = localSeed ? [QUICKNET, new LocalTestBeacon(localSeed).chain] : [QUICKNET];
  let engine = null;
  if (bundle.channel === "engine-room") {
    const { UciClient } = await import(join(root, "packages/house-sim/src/chess/uci.ts"));
    const { nodeStockfishTransport } = await import(join(root, "packages/house-sim/node/index.ts"));
    engine = new UciClient(nodeStockfishTransport());
  }
  const { getAddressEncoder } = await import("@solana/kit");
  const r = await sim.verify(bundle, {
    chains, ...(engine ? { engine } : {}), expectedFeedKey: feedKeyHex,
    expectedLockAtMs: chain.lockAt * 1000, expectedDrandRound: chain.drandRound, expectedQuestionHash: chain.questionHash,
    call: { pubkey: new Uint8Array(getAddressEncoder().encode(chain.call)), secretHash: chain.secretHash },
    ...(chain.configRoot ? { expectedConfigRoot: chain.configRoot } : {}),
    ...(chain.configCommittedAt ? { configCommittedAtMs: chain.configCommittedAt * 1000 } : {}), ...(chain.openedAt ? { callOpenedAtMs: chain.openedAt * 1000 } : {}),
    ...(chain.openAnchor ? { expectedOpenAnchor: chain.openAnchor } : {}), ...(chain.packSeedRound !== undefined ? { expectedPackSeedRound: chain.packSeedRound } : {}),
    ...(attestKey ? { expectedAttestKey: attestKey } : {}),
  });
  engine?.terminate();
  const failed = r.checks.filter((c) => !c.ok);
  say(r.ok, `replay: ${r.checks.length} checks, outcome ${r.outcome}`, failed.map((f) => f.name + (f.detail ? ` [${f.detail}]` : "")).join("; "));
  if (chain.evidenceRoot) say(lower(chain.evidenceRoot) === lower(r.checkpointRoot ?? ""), "the checkpoint root is the evidence root of the verdict on chain");
  if (chain.outcome) {
    // the house signed (and the replay reproduces) the ORIGINAL outcome: once a dispute overturned the verdict (status 4) the chain holds the corrected one
    // R4 (NF-A): a LAPSED dispute (FINAL, VOID over an original YES / NO) settles the call on the original outcome too
    const overturned = !!chain.originalOutcome && (Number(chain.verdictStatus) === 4 || (Number(chain.verdictStatus) === 2 && chain.outcome === "VOID" && chain.originalOutcome !== "VOID"));
    const expected = overturned ? chain.originalOutcome : chain.outcome;
    say(expected === r.outcome, `the replay ends ${r.outcome} and the verdict on chain is ${chain.outcome}${overturned ? ` (overturned by a dispute; the house signed ${chain.originalOutcome}, which is what the replay is compared with)` : ""}`);
  }
  if (r.openAnchor) {
    if (!chain.openAnchor) say(false, "the window's open anchor is committed on chain", "none found (or several): the anchor cannot be pinned");
    else say(lower(chain.openAnchor) === lower(r.openAnchor), "the window's open anchor is the commitment posted on chain at open");
    if (chain.openAnchorCommittedAt && chain.lockAt) say(chain.openAnchorCommittedAt <= chain.lockAt, "the open anchor was committed before the call locked");
  }
  const head = bundle.bind?.attestHead;
  if (head) note(`the AI gateway's decision-log head committed with the open anchor: seq ${head.seq}, ${String(head.h).slice(0, 16)}... (every attestation of the window is checked to come after it)`);
  else if ((bundle.attestations ?? []).length) say(false, "the gateway's decision-log head is committed with the open anchor", "the bundle has attestations but no head");
  note(`trust: ${r.trust}${r.attestCheck ? ` (${r.attestCheck})` : ""}; ${r.pinned ? "PINNED to the chain" : r.pinnedExceptTrust ? "pinned to the chain except the independence of the AI moves" : "not fully pinned to the chain"}`);
  if (chain.packSeedStatus === "wrong") say(false, "the pack's seed is the lock round of an earlier call on this stream", chain.packSeedDetail);
  if (r.pinnedExceptSeed && chain.packSeedStatus === "unpinned") note(`the pack seed is NOT pinned to the chain (replayed and tied to the call otherwise): ${chain.packSeedDetail}`);
  else if (!r.pinned && !r.pinnedExceptTrust && chain.packSeedStatus !== "wrong") say(false, "the replay is pinned to the on-chain call", "something it is checked against is missing (anchor, pack seed round, config commitment)");
}

/* ---------------- 2. the archive digest ---------------- */
if (archiveFile) {
  const arch = await import(join(root, "packages/house-sim/src/archive.ts"));
  const rpcCall = async (method, params) => {
    const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${j.error.message ?? JSON.stringify(j.error)}`);
    return j.result;
  };
  const keepers = keeperArgs.length ? keeperArgs : [...(chain?.keepers ?? []), ...(chain?.keeper ? [chain.keeper] : [])];
  const proof = proofFile ? json(proofFile) : null;
  let memo = memoArg ?? (memoFile ? readFileSync(memoFile, "utf8").trim() : undefined);
  let authenticated = false;
  let memoSig = memoTx;
  if (memo !== undefined && !allowUnauthMemo) {
    say(false, "the memo text is authenticated", "a memo copied as text proves nothing (any wallet can post one); use --memo-tx with --rpc, or --allow-unauthenticated-memo to accept that");
    memo = undefined;
  }
  // ZR5 (M3, L5): the history of EVERY pinned keeper, paged back to the day before the proof's day (the previous digest chains to it). A row of
  // getSignaturesForAddress only says the transaction MENTIONS the keeper, so every candidate digest row is fetched and authenticated (succeeded, one memo,
  // signed by a pinned keeper); the others are ignored and cannot make a day unverifiable.
  let digests = null;
  const authenticatedDigests = async () => {
    if (digests || !rpc || !keepers.length || !proof?.day) return digests;
    const since = Date.parse(`${proof.day}T00:00:00Z`) / 1000 - 86400;
    const scan = await arch.scanKeeperHistory((k, o) => rpcCall("getSignaturesForAddress", [k, { ...o, commitment: "confirmed" }]), keepers, since);
    if (!scan.complete) note("the keeper history scan stopped at its page limit before it reached the start of that day: a digest memo could be missing from it");
    const fetchTx = (sig) => rpcCall("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    const res = await arch.authenticateDigestRows(scan.rows, keepers, fetchTx);
    if (res.ignored) note(`${res.ignored} transaction(s) in the keeper's history carry a digest-looking memo but were not signed by the keeper or did not succeed: ignored`);
    digests = res.digests;
    return digests;
  };
  if (!memo && rpc && (memoSig || (keepers.length && proof?.day))) {
    try {
      if (!memoSig) {
        const found = (await authenticatedDigests()).filter((d) => d.memo.day === proof.day);
        const distinct = new Set(found.map((d) => `${d.memo.count} ${d.memo.root} ${d.memo.prevRoot}`));
        if (!found.length || distinct.size !== 1) say(false, "the day's digest memo is found on chain", `${found.length} authenticated digest memos (${distinct.size} distinct) for ${proof.day} in the keepers' history (exactly one digest is required)`);
        else memoSig = found[0].signature;
      }
      if (memoSig) {
        const tx = await rpcCall("getTransaction", [memoSig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
        const auth = arch.authenticateMemoTx(tx, keepers);
        say(auth.ok, "the digest memo is a successful transaction signed by the house keeper", auth.detail);
        if (auth.ok) {
          memo = auth.memo;
          authenticated = true;
          if (proof?.day) {
            const u = arch.checkDayMemoChain(await authenticatedDigests(), proof.day, memoSig, memo);
            say(u.ok, "exactly one digest exists for that day (an identical re-post counts once) and the days chain", u.detail);
            if (u.note) note(u.note);
            if (!u.ok) authenticated = false;
          }
        }
      }
    } catch (e) {
      say(false, "the digest memo could be read and authenticated", e.message);
    }
  }
  if (!proofFile || !memo) { if (!lines.some((l) => l.startsWith("FAIL") && /memo/.test(l))) say(false, "the archive digest check needs --proof and an authenticated memo (--memo-tx with --rpc and a pinned keeper; --memo/--memo-file only with --allow-unauthenticated-memo)"); }
  else {
    const w = json(archiveFile);
    const res = arch.verifyArchiveWindow(w, proof, memo);
    say(res.ok, "archive: the saved window is in the daily digest posted on chain", res.detail);
    say(w.channel === bundle.channel && Number(w.windowId) === Number(bundle.windowId), "the archive is the same window as the bundle");
    if (!authenticated) note("the memo text was NOT authenticated against the chain: this only shows the window matches that text, not that the house keeper posted it");
  }
}

console.log(lines.join("\n"));
console.log(bad ? `RESULT: ${bad} check(s) failed` : "RESULT: every requested check passed");
process.exit(bad ? 1 : 0);
