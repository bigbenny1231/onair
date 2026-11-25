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
 *                              openAnchor?, openAnchorCommittedAt?, packSeedRound?, evidenceRoot?, outcome?} (seconds; hex strings; outcome YES|NO|VOID)
 *   --program-id <name=addr>   override a program id for --rpc (repeatable; default: the ids in idls/)
 *   --archive <file>           the saved relay archive window (GET <relay>/house/archive/<channel>/<windowId>.json)
 *   --proof <file>             the relay's inclusion proof (GET <relay>/house/archive/proof/<channel>/<windowId>.json)
 *   --memo <text> | --memo-file <file> | --memo-tx <signature, with --rpc>   the on-chain daily digest memo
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
  // Higher or Lower: the pack seed round is the lock round of the call before the pack's first window (window k of a pack is call index - k)
  let packSeedRound;
  if (bundle.channel === "hilo") {
    const qid = Number(bundle.open?.questionId ?? 0);
    const seedIndex = Number(call.index) - qid - 1;
    if (seedIndex >= 0) {
      const sc = await client.account("onair_calls", await client.pdas.calls.call(String(call.stream), seedIndex), "Call");
      if (sc) packSeedRound = Number(sc.drand_round);
    }
  }
  chain = {
    call: callArg, lockAt: Number(call.lock_at), openedAt: Number(call.opened_at), drandRound: Number(call.drand_round), questionHash: hexOf(call.question_hash),
    secretHash: hexOf(call.secret_hash), feedKey: base58Encode(Uint8Array.from(creator.feed_key)), configRoot: cfg?.hash, configCommittedAt: cfg?.at,
    ...(between.length === 1 ? { openAnchor: hexOf(between[0].data.hash), openAnchorCommittedAt: Number(between[0].data.committed_at) } : {}),
    anchorCandidates: between.length, ...(packSeedRound !== undefined ? { packSeedRound } : {}),
    ...(verdict ? { evidenceRoot: hexOf(verdict.evidence_root), outcome: ["", "YES", "NO", "VOID"][Number(verdict.outcome)] ?? "" } : {}),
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
  if (chain.outcome) say(chain.outcome === r.outcome, `the replay ends ${r.outcome} and the verdict on chain is ${chain.outcome}`);
  if (r.openAnchor) {
    if (!chain.openAnchor) say(false, "the window's open anchor is committed on chain", "none found (or several): the anchor cannot be pinned");
    else say(lower(chain.openAnchor) === lower(r.openAnchor), "the window's open anchor is the commitment posted on chain at open");
    if (chain.openAnchorCommittedAt && chain.lockAt) say(chain.openAnchorCommittedAt <= chain.lockAt, "the open anchor was committed before the call locked");
  }
  const head = bundle.bind?.attestHead;
  if (head) note(`the AI gateway's decision-log head committed with the open anchor: seq ${head.seq}, ${String(head.h).slice(0, 16)}... (every attestation of the window is checked to come after it)`);
  else if ((bundle.attestations ?? []).length) say(false, "the gateway's decision-log head is committed with the open anchor", "the bundle has attestations but no head");
  note(`trust: ${r.trust}${r.attestCheck ? ` (${r.attestCheck})` : ""}; ${r.pinned ? "PINNED to the chain" : r.pinnedExceptTrust ? "pinned to the chain except the independence of the AI moves" : "not fully pinned to the chain"}`);
  if (!r.pinned && !r.pinnedExceptTrust) say(false, "the replay is pinned to the on-chain call", "something it is checked against is missing (anchor, pack seed round, config commitment)");
}

/* ---------------- 2. the archive digest ---------------- */
if (archiveFile) {
  const { verifyArchiveWindow } = await import(join(root, "packages/house-sim/src/archive.ts"));
  let memo = memoArg ?? (memoFile ? readFileSync(memoFile, "utf8").trim() : undefined);
  if (!memo && memoTx && rpc) {
    const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [memoTx, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) });
    const tx = (await res.json()).result;
    const ix = (tx?.transaction?.message?.instructions ?? []).find((i) => i.program === "spl-memo" || i.programId === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
    memo = typeof ix?.parsed === "string" ? ix.parsed : undefined;
  }
  if (!proofFile || !memo) say(false, "the archive digest check needs --proof and the memo (--memo, --memo-file or --memo-tx with --rpc)");
  else {
    const w = json(archiveFile);
    const res = verifyArchiveWindow(w, json(proofFile), memo);
    say(res.ok, "archive: the saved window is in the daily digest posted on chain", res.detail);
    say(w.channel === bundle.channel && Number(w.windowId) === Number(bundle.windowId), "the archive is the same window as the bundle");
  }
}

console.log(lines.join("\n"));
console.log(bad ? `RESULT: ${bad} check(s) failed` : "RESULT: every requested check passed");
process.exit(bad ? 1 : 0);
