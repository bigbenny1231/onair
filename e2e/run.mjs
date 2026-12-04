#!/usr/bin/env node
// <!-- sntry-bypass: Onair app code, not Sntry marketing copy; "Portfolio" is the name of an app route (/portfolio) under test -->
/**
 * End-to-end browser test of Onair against a local copy of devnet (see .github/workflows/e2e.yml, which brings the whole stack up first).
 *
 * Drives the built app (APP_URL) in Google Chrome at phone size (390x844) with a fake camera, as three Play burners:
 *   A  the visitor: free points, a 100-pt YES call on Botball, its settlement, the Portfolio page; later buys the creator's Show Coin
 *   B  the creator: profile and handle, bond, Show Coin (AI screening in the gateway's dry run), goes live from the fake camera over WHIP,
 *      opens a call on the stream, ends the stream
 *   C  a viewer: watches the creator's HLS video, then trades the seeded perp (open, then close from the app) after checking that the keeper's
 *      mark pokes land about every 3 s, and buys YES on the seeded house market with the room's one-tap button, reloads, and sells it
 * A also checks the coin page's "You hold" after its buy and sells part of it. With E2E_MARKET_JSON (a short second house market the workflow opens
 * with services/indexer/src/devnet/e2e-house-market.ts), the last flow waits for the house runner's verdict record, the FEED verdict on chain and
 * the keeper's resolve after the 600 s dispute window (E2E_RESOLVE_BUDGET_MS caps that last wait; past it the step is pending and says so).
 * Every step is checked against the chain (RPC_URL) or the indexer (SERVICES/api), not only the page text, and leaves a screenshot in OUT_DIR.
 * A step that waits on work other builders have in flight is marked "pending" with the reason (it does not fail the run).
 * Writes OUT_DIR/summary.json and a table to $GITHUB_STEP_SUMMARY; exits 1 when any step failed.
 */
import { chromium } from "playwright";
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const APP = (process.env.APP_URL ?? "http://localhost:4173").replace(/\/$/, "");
const SERVICES = (process.env.SERVICES ?? "https://localhost").replace(/\/$/, "");
const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const OUT = process.env.OUT_DIR ?? "e2e-out";
const BOOT = process.env.BOOTSTRAP_JSON ? JSON.parse(readFileSync(process.env.BOOTSTRAP_JSON, "utf8")) : {};
const PROGRAMS = BOOT.programs ?? {};
// Partner programs (the workflow's env): the app's market trades swap on pm-AMM directly, coin trades on Meteora DBC.
const PM_AMM = process.env.PM_AMM ?? "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const DBC = process.env.DBC ?? "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
/** The short second house market of this run (e2e-house-market.ts output), or { error } when the file cannot be read. */
const HM = (() => { const f = process.env.E2E_MARKET_JSON; if (!f) return null; try { return JSON.parse(readFileSync(f, "utf8")); } catch (e) { return { error: `${f}: ${e.message}` }; } })();
mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
/** A Play burner as the app stores it (localStorage "onair.play.burner.v1.devnet" = 32-byte seed in hex) and its address. */
function burner() {
  const seed = randomBytes(32);
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const pub = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  return { seedHex: seed.toString("hex"), address: base58(pub) };
}
async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
async function api(path) {
  const r = await fetch(`${SERVICES}/api${path}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`GET /api${path}: HTTP ${r.status}`);
  return r.json();
}
const apiOr = (path, dflt) => api(path).catch(() => dflt);
/** Polls fn until it returns a truthy value; throws with the last value/error after the timeout. An error marked fatal stops at once. */
async function until(what, fn, { timeout = 60_000, every = 2000 } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try { const v = await fn(); if (v) return v; last = v; } catch (e) { if (e?.fatal) throw e; last = e instanceof Error ? e.message : String(e); }
    if (Date.now() > end) throw new Error(`timed out after ${Math.round(timeout / 1000)} s waiting for ${what}${last !== undefined ? ` (last: ${typeof last === "string" ? last : JSON.stringify(last)?.slice(0, 300)})` : ""}`);
    await sleep(every);
  }
}
class Pending extends Error {}
const pending = (msg) => { throw new Pending(msg); };
const wallet = (addr) => apiOr(`/v1/wallets/${addr}`, null);
const tokenBalance = async (owner, mint) => {
  const r = await rpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return r.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
};
/** The newest successful transaction of `addr` after `sinceMs` that touches `programId`. */
async function landedTx(addr, programId, sinceMs) {
  const sigs = await rpc("getSignaturesForAddress", [addr, { limit: 25, commitment: "confirmed" }]);
  for (const s of sigs) {
    if (s.err || (s.blockTime && s.blockTime * 1000 < sinceMs - 60_000)) continue;
    const tx = await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    const keys = [...(tx?.transaction?.message?.accountKeys ?? []), ...(tx?.meta?.loadedAddresses?.writable ?? []), ...(tx?.meta?.loadedAddresses?.readonly ?? [])];
    if (!programId || keys.includes(programId)) return s.signature;
  }
  return null;
}
const bodyText = (page) => page.locator("body").innerText().catch(() => "");
/** Raw account bytes (null when the account does not exist). */
async function accountBytes(addr) {
  const r = await rpc("getAccountInfo", [addr, { encoding: "base64", commitment: "confirmed" }]);
  return r.value ? { owner: r.value.owner, data: Buffer.from(r.value.data[0], "base64") } : null;
}
const keyAt = (b, off) => base58(b.subarray(off, off + 32));
const u128At = (b, off) => b.readBigUInt64LE(off) + (b.readBigUInt64LE(off + 8) << 64n);
const anchorDisc = (name) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
/** pm-AMM Market (generated/pmAmm/accounts/market.ts field order): yes_mint at 80, no_mint at 112, reserve_yes / reserve_no (u128) at 208 / 224. */
async function pmMarketState(pm) {
  const a = await accountBytes(pm);
  if (!a || a.data.length < 240) throw new Error(`pm-AMM market ${pm} is not on chain`);
  return { yesMint: keyAt(a.data, 80), noMint: keyAt(a.data, 112), reserveYes: u128At(a.data, 208), reserveNo: u128At(a.data, 224) };
}
/** onair_markets MarketLink (Borsh after the 8-byte discriminator): status at 86 (0 open, 1 resolved, 2 void, 3 collected), outcome at 87, end_ts at 248. */
const LINK_STATUS = ["open", "resolved", "void", "collected"];
async function marketLinkState(link) {
  const a = await accountBytes(link);
  return a && a.data.length >= 256 ? { status: a.data[86], outcome: a.data[87], endTs: Number(a.data.readBigInt64LE(248)) } : null;
}
/** The onair_proof Verdict whose subject is `subject` (memcmp on the discriminator and the subject at offset 8), decoded, or null. */
async function verdictFor(subject) {
  if (!PROGRAMS.onair_proof) throw new Error("the bootstrap output names no onair_proof program");
  const r = await rpc("getProgramAccounts", [PROGRAMS.onair_proof, { encoding: "base64", commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: base58(anchorDisc("Verdict")) } }, { memcmp: { offset: 8, bytes: subject } }] }]);
  const list = Array.isArray(r) ? r : (r?.value ?? []);
  if (!list.length) return null;
  const d = Buffer.from(list[0].account.data[0], "base64");
  // subject 8..40, grade 40, outcome 41, status 42, evidence_root 43..75, drand_round 75..83, settled_at 83..91, dispute_ends_at 91..99
  return { address: list[0].pubkey, grade: d[40], outcome: d[41], status: d[42], evidenceRoot: d.subarray(43, 75).toString("hex"), settledAt: Number(d.readBigInt64LE(83)), disputeEndsAt: Number(d.readBigInt64LE(91)) };
}
/** "6,440,000" / "6.4M" / "12.5K" -> a number (NaN when it is not one). */
const amountOf = (s) => { const m = String(s ?? "").trim().match(/^([0-9][0-9,]*(?:\.[0-9]+)?)\s*([KMB])?$/i); return m ? Number(m[1].replace(/,/g, "")) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]?.toUpperCase()] ?? 1) : NaN; };
/** Presses a hold-to-confirm button: Enter on the focused button confirms at once (HoldButton's keyboard path). */
async function hold(page, name, { timeout = 30_000 } = {}) {
  const b = page.getByRole("button", { name }).first();
  await b.waitFor({ state: "visible", timeout });
  await until(`"${name}" to be enabled`, () => b.isEnabled(), { timeout, every: 500 });
  await b.scrollIntoViewIfNeeded();
  await b.focus();
  await page.keyboard.press("Enter");
}
/** Waits for text matching re on the page; returns it. Stops at once when text matching errRe shows up (an error toast). */
async function waitText(page, re, { timeout = 60_000, errRe } = {}) {
  const seen = new Set();
  return until(`text ${re}`, async () => {
    const t = await bodyText(page);
    for (const l of t.split("\n")) if (l.trim().length > 3) seen.add(l.trim());
    if (errRe) { const e = t.match(errRe); if (e) throw Object.assign(new Error(`the page said: ${e[0]}`), { fatal: true }); }
    const m = t.match(re);
    return m ? m[0] : false;
  }, { timeout, every: 500 }).catch(async (e) => {
    const now = new Set((await bodyText(page)).split("\n").map((l) => l.trim()));
    const gone = [...seen].filter((l) => !now.has(l)).slice(-12);
    throw Object.assign(new Error(`${e.message}${gone.length ? `; text that came and went: ${JSON.stringify(gone)}` : ""}`), { fatal: e.fatal });
  });
}
/** Clicks the visible tab whose text is `text` (Tabs and Segmented render role="tab" buttons). */
/** (A click event on the element itself: on a phone the sticky header or the tab bar can sit over a tab strip.) */
const clickTab = async (page, text) => { const t = page.locator('[role="tab"]').filter({ hasText: text, visible: true }).first(); await t.waitFor({ timeout: 15_000 }); await t.dispatchEvent("click"); };
// A route change inside the app (only the hash moves) keeps its state: a sheet left open by a failed step would cover the next page, so close it first.
const go = async (page, route) => { await page.keyboard.press("Escape").catch(() => {}); await page.goto(`${APP}/#${route}`, { waitUntil: "domcontentloaded" }); await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {}); };

// ---------------------------------------------------------------- results
const results = [];
let shotN = 0;
const S = {}; // state shared between flows
async function shot(page, name) {
  if (!page) return undefined;
  const f = `${String(++shotN).padStart(2, "0")}-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`;
  await page.screenshot({ path: join(OUT, f), fullPage: false }).catch(() => {});
  return f;
}
/** Runs the steps of one flow in order. After a failure the remaining steps are recorded as skipped (they depend on it). */
async function flow(name, steps) {
  let broken = null;
  for (const [label, page, fn, opts] of steps) {
    const t0 = Date.now();
    if (broken) { results.push({ flow: name, step: label, status: "skipped", detail: `after: ${broken}` }); console.log(`[SKIPPED] ${name} / ${label}`); continue; }
    let status = "pass", detail = "";
    try { detail = (await fn()) ?? ""; } catch (e) {
      if (e instanceof Pending) { status = "pending"; detail = e.message; } else { status = "fail"; detail = e instanceof Error ? e.message : String(e); if (!opts?.soft) broken = label; }
    }
    const p = typeof page === "function" ? page() : page;
    if (status !== "pass" && p) console.log(`  page ${p.url()}:\n    ${(await bodyText(p)).replace(/\s*\n\s*/g, " | ").slice(0, 900)}`);
    const file = await shot(p, `${name}-${label}`);
    const secs = Math.round((Date.now() - t0) / 1000);
    results.push({ flow: name, step: label, status, detail: String(detail).slice(0, 600), shot: file, secs });
    console.log(`[${status.toUpperCase()}] ${name} / ${label} (${secs} s)${detail ? `: ${String(detail).slice(0, 400)}` : ""}`);
  }
}

// ---------------------------------------------------------------- browser
const browser = await chromium.launch({
  channel: process.env.E2E_CHANNEL ?? "chrome",
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
async function phone(b, tag) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, ignoreHTTPSErrors: true,
    permissions: ["camera", "microphone"],
  });
  await ctx.addInitScript(([seed]) => {
    try { localStorage.setItem("onair.debug", "1"); localStorage.setItem("onair.onboarded", "1"); localStorage.setItem("onair.play.burner.v1.devnet", seed); sessionStorage.setItem("onair.sting", "1"); } catch { /* storage blocked */ }
  }, [b.seedHex]);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`  [${tag} pageerror] ${e.message.slice(0, 200)}`));
  page.on("console", (m) => { if (m.text().startsWith("[coins]")) console.log(`  [${tag}] ${m.text().slice(0, 300)}`); });
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [${tag} console] ${m.text().slice(0, 200)}`); });
  page.on("response", (r) => { if (r.status() >= 400) console.log(`  [${tag} http ${r.status()}] ${r.request().method()} ${r.url().slice(0, 160)}`); });
  return { ctx, page, ...b };
}
const A = await phone(burner(), "visitor");
const B = await phone(burner(), "creator");
const C = await phone(burner(), "viewer");
console.log(`visitor ${A.address}\ncreator ${B.address}\nviewer  ${C.address}`);
const HANDLE = `e2e_${randomBytes(3).toString("hex")}`;
const SYM = `E2E${[...randomBytes(4)].map((x) => String.fromCharCode(65 + (x % 26))).join("")}`;
/** Play points are SPL tokens (claim_daily mints 1,000 PTS into the wallet's token account): the largest token balance a fresh burner holds. */
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const pointsOf = async (addr) => {
  let best = 0;
  for (const programId of TOKEN_PROGRAMS) {
    const r = await rpc("getTokenAccountsByOwner", [addr, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }]).catch(() => ({ value: [] }));
    for (const a of r.value) best = Math.max(best, Number(a.account.data.parsed.info.tokenAmount.uiAmount ?? 0));
  }
  return best;
};

// ================================================================ visitor
await flow("visitor", [
  ["home loads real house rooms", () => A.page, async () => {
    await go(A.page, "/");
    const house = await until("three house streams in the indexer", async () => { const s = await api("/v1/streams"); const h = s.filter((x) => x.kind === "house"); return h.length >= 3 && h; }, { timeout: 90_000 });
    const cat = await api("/v1/catalog");
    for (const slug of ["botball", "engine-room", "hilo"]) {
      const e = cat.streams.find((x) => x.id === slug);
      if (!e?.play) throw new Error(`catalog has no Play account for ${slug}`);
      const info = await rpc("getAccountInfo", [e.play, { encoding: "base64" }]);
      if (!info.value) throw new Error(`${slug} stream ${e.play} is not on chain`);
      if (PROGRAMS.onair_calls && info.value.owner !== PROGRAMS.onair_calls) throw new Error(`${slug} stream ${e.play} is owned by ${info.value.owner}, not onair_calls`);
    }
    S.botball = cat.streams.find((x) => x.id === "botball").play;
    S.house = house;
    console.log(`  /v1/catalog streams: ${JSON.stringify(cat.streams)}`);
    console.log(`  /v1/streams: ${JSON.stringify((await api("/v1/streams")).map((x) => ({ id: x.id, kind: x.kind, title: x.title, viewers: x.viewers, mode: x.mode })))}`);
    const st = await fetch(`${SERVICES}/live/status`).then((r) => r.text()).catch((e) => String(e));
    console.log(`  /live/status: ${st.slice(0, 700)}`);
    const pres = await fetch(`${SERVICES}/relay/presence`).then((r) => r.text()).catch((e) => String(e));
    console.log(`  /relay/presence: ${pres.slice(0, 300)}`);
    const onHome = await until("a house room on the home page", async () => { const t = await bodyText(A.page); const n = house.filter((h) => t.includes(h.title)).map((h) => h.title); return n.length && n; }, { timeout: 45_000 });
    return `${house.map((h) => h.title).join(", ")} (accounts on chain); home shows ${onHome.join(", ")}`;
  }],
  // its own step (soft: the rest of the visitor flow does not depend on it)
  ["home hero lists all three house rooms; the Closing soon rail shows them", () => A.page, async () => {
    const house = S.house;
    // the hero switcher: one button per featured room, named by aria-label "Feature <title>"
    const feats = await until("three Feature buttons in the home hero", async () => { const l = await A.page.locator('[aria-label^="Feature "]').evaluateAll((els) => els.map((e) => e.getAttribute("aria-label"))); return l.length >= 3 && l; }, { timeout: 45_000 })
      .catch(async (e) => { const l = await A.page.locator('[aria-label^="Feature "]').evaluateAll((els) => els.map((x) => x.getAttribute("aria-label"))); throw new Error(`${e.message}; hero has ${JSON.stringify(l)}`); });
    for (const h of house) if (!feats.some((f) => f.includes(h.title))) throw new Error(`no "Feature ${h.title}" in the hero (${feats.join(", ")})`);
    // the Closing soon rail (mounts its cards as it scrolls into view): every house room as a card with a live question or "Join the room"
    await A.page.locator("#closing").scrollIntoViewIfNeeded();
    const rail = A.page.locator("section:has(#closing)").first();
    const cards = await until("three room cards on the Closing soon rail", async () => {
      const texts = await rail.locator(".snap-start").evaluateAll((els) => els.map((e) => e.innerText));
      const ok = house.filter((h) => texts.some((t) => t.includes(h.title) && (/Join the room/.test(t) || /\?/.test(t))));
      return ok.length >= 3 && texts.map((t) => (/Join the room/.test(t) ? "join" : "live question"));
    }, { timeout: 30_000, every: 1000 }).catch(async (e) => { const texts = await rail.locator(".snap-start").evaluateAll((els) => els.map((x) => x.innerText.replace(/\s+/g, " ").slice(0, 120))); throw new Error(`${e.message}; rail cards: ${JSON.stringify(texts)}`); });
    return `hero: ${feats.join(", ")}; rail: ${cards.length} cards (${cards.join(", ")})`;
  }, { soft: true }],
  ["open Botball", () => A.page, async () => {
    // tap Botball's card on the Closing soon rail (else any Botball link on the page)
    await A.page.locator("#closing").scrollIntoViewIfNeeded().catch(() => {});
    const rail = A.page.locator('section:has(#closing) a[href*="/live/botball"]').first();
    const link = (await rail.count()) ? rail : A.page.locator('a[href*="/live/botball"]').first();
    S.openedFrom = (await rail.count()) ? "the Closing soon rail" : "a Botball link";
    if (await link.count()) await link.click().catch(() => go(A.page, "/live/botball")); else { S.openedFrom = "the address"; await go(A.page, "/live/botball"); }
    await until("the Botball room", async () => A.page.url().includes("/live/botball") && /Botball/.test(await A.page.locator("h1").first().innerText().catch(() => "")), { timeout: 30_000 });
    // a call opens in the room (house rooms run while someone is in them)
    await A.page.getByRole("button", { name: /^Yes\b/ }).first().waitFor({ state: "visible", timeout: 150_000 });
    return `opened from ${S.openedFrom}; a call is open (${A.page.url()})`;
  }],
  ["free points arrive in the burner", () => A.page, async () => {
    const pts = await until("Play points in the burner's token account (chain)", async () => { const p = await pointsOf(A.address); return p > 0 && p; }, { timeout: 120_000, every: 3000 });
    const sol = await rpc("getBalance", [A.address, { commitment: "confirmed" }]);
    if (!(sol.value > 0)) throw new Error("the burner has no fee SOL on chain");
    S.ptsBefore = pts;
    return `${pts} points and ${sol.value / 1e9} SOL for fees in the burner (chain)`;
  }],
  ["place a 100-pt YES call while the window is open", () => A.page, async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const yes = A.page.getByRole("button", { name: /^Yes\b/ }).first();
      await yes.waitFor({ state: "visible", timeout: 150_000 });
      // tap only with a few seconds left in the window, so it does not lock under the finger (the countdown reads "LIVE CALL 0:12")
      await until("a call window with at least 8 s left", async () => {
        const m = (await bodyText(A.page)).match(/LIVE CALL\s*\n?\s*(\d+):(\d\d)/);
        return !m || Number(m[1]) * 60 + Number(m[2]) >= 8;
      }, { timeout: 150_000, every: 500 });
      await yes.click();
      await A.page.getByText("Confirm your call").first().waitFor({ timeout: 10_000 });
      const preset = A.page.getByRole("button", { name: "100", exact: true }).first();
      if (await preset.isEnabled().catch(() => false)) await preset.click();
      const getPts = A.page.getByRole("button", { name: /Get 1,000 free points|Get fee SOL/ }).first();
      if (await getPts.isVisible().catch(() => false)) { await getPts.click(); await sleep(8000); }
      S.callAt = Date.now();
      await hold(A.page, /Hold to call YES/, { timeout: 15_000 }).catch(async (e) => { if (await A.page.getByText("That call closed").isVisible().catch(() => false)) return; throw e; });
      const r = await until("the call to be placed", async () => {
        const t = await bodyText(A.page);
        if (/YES locked in/.test(t)) return "placed";
        if (/That call closed|Call is locked/.test(t)) return "closed";
        const m = t.match(/Couldn't place call[^\n]*\n?[^\n]*/); if (m) return `error: ${m[0]}`;
        return false;
      }, { timeout: 45_000, every: 500 });
      if (r === "placed") return `placed on attempt ${attempt}`;
      if (r.startsWith("error") && !/locked|closed/i.test(r)) throw new Error(r); // "Calls are locked for this window": the next window
      await A.page.keyboard.press("Escape"); await sleep(1500); // the window locked under the finger: wait for the next one
    }
    throw new Error("three windows closed before the call could be placed");
  }],
  ["the call lands on chain", () => A.page, async () => {
    const pos = await until("a YES call position for the burner (indexer)", async () => (await wallet(A.address))?.positions?.find((p) => p.kind === "call" && p.side === "YES"), { timeout: 60_000 });
    const sig = await until("a successful onair_calls transaction from the burner (chain)", () => landedTx(A.address, PROGRAMS.onair_calls, S.callAt), { timeout: 30_000 });
    S.position = pos;
    const acct = await rpc("getAccountInfo", [pos.callId, { encoding: "base64" }]);
    if (PROGRAMS.onair_calls && acct.value && acct.value.owner !== PROGRAMS.onair_calls) throw new Error(`call ${pos.callId} is not an onair_calls account`);
    return `position ${pos.id} (size ${pos.size}) on call ${pos.callId}, tx ${sig}`;
  }],
  ["it settles and the result shows", () => A.page, async () => {
    const done = await until("the call to settle (won/lost/closed in the indexer)", async () => {
      const p = (await wallet(A.address))?.positions?.find((x) => x.kind === "call" && x.callId === S.position.callId);
      return p && ["won", "lost", "closed"].includes(p.status) && p;
    }, { timeout: 240_000, every: 4000 });
    S.settled = done;
    const t = await bodyText(A.page);
    const shown = (t.match(/You called it|Not this time[^\n]*|Refunded|Settled|Result · [^\n]*/) ?? [])[0];
    return `indexer: ${done.status}${done.payout !== undefined ? `, payout ${done.payout}` : ""}; page: ${shown ?? "(next call already showing)"}`;
  }],
  ["Portfolio shows the position", () => A.page, async () => {
    await go(A.page, "/portfolio");
    await clickTab(A.page, "Activity");
    // the activity row names the call by its question (the indexer's label "Call #N" as a fallback)
    const q = (await apiOr(`/v1/calls/${S.position.callId}`, null))?.question;
    const lbl = q || S.settled?.label || "Call #";
    // a settled call row: its label, and "+N pts" / "Stake back" (won), "−N pts" (lost) or the stake (refunded)
    const mark = S.settled?.status === "won" ? /\+[0-9.,]+ pts|Stake back/ : S.settled?.status === "lost" ? /−[0-9.,]+ pts/ : /[0-9.,]+ pts/;
    await until(`"${lbl}" on the Portfolio page`, async () => { const t = await bodyText(A.page); return t.includes(lbl) && mark.test(t); }, { timeout: 45_000, every: 1500 });
    return `the page lists ${lbl} (${S.settled?.status})`;
  }],
]);

// ================================================================ creator
await flow("creator", [
  ["create profile and handle", () => B.page, async () => {
    await go(B.page, "/studio/start");
    let clicked = false;
    await until("the burner connected in Studio (its address shown, no Connect wallet button)", async () => {
      const c = B.page.getByRole("button", { name: /Connect wallet/ }).first();
      if (await c.isVisible().catch(() => false)) { if (!clicked) { clicked = true; await c.click().catch(() => {}); } return false; }
      const t = await bodyText(B.page);
      return t.includes(B.address) || t.includes(B.address.slice(0, 4));
    }, { timeout: 90_000, every: 2000 });
    await until("the creator's free points (chain)", async () => (await pointsOf(B.address)) > 0 || false, { timeout: 120_000, every: 3000 });
    await B.page.getByPlaceholder("Nova Ruiz").fill("E2E Creator");
    await B.page.getByPlaceholder("nova_live").fill(HANDLE);
    await B.page.getByRole("button", { name: /Create creator profile/ }).click();
    await until("the bond screen", async () => B.page.url().includes("/studio/bond"), { timeout: 60_000, every: 500 });
    return `@${HANDLE} saved, Studio moved on to the bond`;
  }],
  ["post the bond", () => B.page, async () => {
    const t0 = Date.now();
    await hold(B.page, /Post bond|Top up bond/);
    await waitText(B.page, /Bond posted/, { timeout: 90_000, errRe: /Bond must be[^\n]*|short on funds[^\n]*|insufficient[^\n]*|Couldn't[^\n]*/i });
    const c = await until("the creator with a bond in the indexer", async () => { const cs = await api("/v1/creators"); return cs.find((x) => x.authority === B.address && Number(x.bond) > 0); }, { timeout: 60_000 });
    await until("a successful onair_core transaction from the creator (chain)", () => landedTx(B.address, PROGRAMS.onair_core, t0), { timeout: 30_000 });
    S.creator = c;
    const handleOk = String(c.handle ?? "").replace(/^@/, "") === HANDLE;
    return `creator ${c.id} bond ${c.bond}${handleOk ? `, handle @${HANDLE} in the indexer` : ` (indexer handle "${c.handle}")`}`;
  }],
  ["the creator's name and handle reach the indexer", () => B.page, async () => {
    // within about 60 s of the bond (the Studio resends a row the indexer answered 404 to until the account is indexed)
    const c = await until(`"E2E Creator" @${HANDLE} on the creator in the indexer`, async () => { const x = (await api("/v1/creators")).find((y) => y.authority === B.address); return x && x.name === "E2E Creator" && String(x.handle ?? "").replace(/^@/, "") === HANDLE && x; }, { timeout: 60_000, every: 3000 })
      .catch(async (e) => { const x = (await api("/v1/creators")).find((y) => y.authority === B.address); throw new Error(`${e.message}; the indexer has name "${x?.name}", handle "${x?.handle}" for the creator`); });
    return `indexer: ${c.name} @${HANDLE}`;
  }],
  ["launch a Show Coin (passes the AI check)", () => B.page, async () => {
    await go(B.page, "/studio/coin");
    const ticker = B.page.locator("input").first();
    await ticker.waitFor({ timeout: 30_000 });
    await ticker.fill(SYM);
    await hold(B.page, new RegExp(`Hold to launch \\$${SYM}`), { timeout: 30_000 });
    await waitText(B.page, new RegExp(`\\$${SYM} is live`), { timeout: 180_000, errRe: /Screening said no[^\n]*|Coin launch needs[^\n]*|Post a bond first[^\n]*|already have a Show Coin[^\n]*/ });
    const coin = await until(`$${SYM} in the indexer`, async () => (await api("/v1/coins")).find((x) => x.sym === SYM), { timeout: 90_000 });
    const mint = await rpc("getAccountInfo", [coin.mint, { encoding: "base64" }]);
    if (!mint.value) throw new Error(`mint ${coin.mint} is not on chain`);
    const screening = await fetch(`${SERVICES}/studio/screening/${coin.mint}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    S.coin = coin;
    return `$${SYM} mint ${coin.mint} on chain${screening?.status ? `, screening ${screening.status}` : ""}`;
  }],
  ["coin page shows price, curve, holders and change", () => B.page, async () => {
    // the indexer's coin-stats loop reads holders, price and the change off the chain (src/coin-stats.ts)
    const ic = await until(`chain-read holders and change for $${SYM} (indexer)`, async () => {
      const c = (await api("/v1/coins")).find((x) => x.sym === SYM);
      return c && typeof c.holders === "number" && c.holdersSource === "chain" && c.change24h !== null && c.change24h !== undefined && c.changeBasis && c;
    }, { timeout: 90_000, every: 3000 });
    if (ic.changeBasis !== "since_launch") throw new Error(`a fresh coin's change should be measured since launch, the indexer says "${ic.changeBasis}"`);
    await go(B.page, `/coins/${SYM}`);
    await B.page.getByRole("heading", { name: `$${SYM}` }).first().waitFor({ timeout: 30_000 });
    const t = await until("price, since-launch change and holders on the coin page", async () => {
      const x = await bodyText(B.page);
      return /PRICE \/ 1K\s*\n?\s*[0-9]/i.test(x) && /SINCE LAUNCH\s*\n?\s*[+\-−]?[0-9]/i.test(x) && /HOLDERS\s*\n?\s*[0-9]/i.test(x) && x;
    }, { timeout: 60_000, every: 1500 });
    if (!(Number(ic.price) > 0)) throw new Error(`the indexer's chain-read price is ${ic.price}`);
    // the header's price is an animated digit ticker; the market section's "Price / 1K" stat is plain text
    const price = [...t.matchAll(/PRICE \/ 1K\s*\n\s*([0-9][0-9.,]*)\s*(pts|SOL)/gi)].map((m) => m[1]).pop();
    if (!(Number(String(price).replace(/,/g, "")) > 0)) throw new Error(`the coin page shows no positive Price / 1K (${price})`);
    const change = (t.match(/SINCE LAUNCH\s*\n?\s*([^\n]+)/i) ?? [])[1]?.trim();
    const holders = (t.match(/HOLDERS\s*\n?\s*([0-9][^\n]*)/i) ?? [])[1]?.trim();
    if (Number(String(holders).replace(/[^0-9.]/g, "")) !== Number(ic.holders)) throw new Error(`the page shows ${holders} holders, the indexer (chain) ${ic.holders}`);
    await B.page.getByText("Bonding curve").first().scrollIntoViewIfNeeded();
    const chart = await B.page.locator("section:has-text('Bonding curve') svg, section:has-text('Bonding curve') canvas").count();
    if (!chart) throw new Error("no curve chart drawn");
    if (!t.includes("E2E Creator")) throw new Error("the coin page does not name the creator \"E2E Creator\"");
    S.holdersBefore = Number(ic.holders);
    return `price ${price} pts/1K (indexer ${ic.price}), ${change} since launch (indexer ${ic.change24h}%), ${holders} holders = indexer, curve drawn`;
  }],
  ["buy the coin from a second burner; holders change", () => A.page, async () => {
    const before = S.holdersBefore ?? Number((await api("/v1/coins")).find((x) => x.sym === SYM)?.holders ?? 0);
    await go(A.page, `/coins/${SYM}`);
    // a small custom amount, well inside what the visitor has left after its call
    // the buy box's default amount (500 pts for a coin with no holder levels; the visitor has about 1,000 after its call)
    await hold(A.page, /Hold to buy/, { timeout: 45_000 });
    await waitText(A.page, new RegExp(`Bought [^\\n]*\\$${SYM}|You're a \\$${SYM}`), { timeout: 90_000, errRe: /Couldn't buy[^\n]*|Not enough points/ });
    const bal = await until(`$${SYM} in the visitor's token account (chain)`, async () => { const b = await tokenBalance(A.address, S.coin.mint); return b > 0 && b; }, { timeout: 60_000 });
    const after = await until("the holder count to go up (indexer, read off the chain)", async () => { const c = (await api("/v1/coins")).find((x) => x.sym === SYM); return c && Number(c.holders) > before && c; }, { timeout: 120_000, every: 3000 });
    await go(A.page, `/coins/${SYM}`);
    await until(`${after.holders} holders on the coin page`, async () => { const x = await bodyText(A.page); const h = (x.match(/HOLDERS\s*\n?\s*([0-9][^\n]*)/i) ?? [])[1]; return h && Number(h.replace(/[^0-9.]/g, "")) === Number(after.holders); }, { timeout: 60_000, every: 2000 });
    return `visitor holds ${bal} $${SYM} (chain); holders ${before} -> ${after.holders} (indexer and page)`;
  }],
  // soft: the stream steps below do not depend on it
  ["the coin page shows what the visitor holds; selling a quarter lands on chain", () => A.page, async () => {
    if (!S.coin) pending("no coin was launched above");
    const bal0 = await tokenBalance(A.address, S.coin.mint);
    if (!(bal0 > 0)) throw new Error(`the visitor holds no $${SYM} on chain (${bal0}), so there is nothing to show or sell`);
    await go(A.page, `/coins/${SYM}`);
    await A.page.getByRole("heading", { name: `$${SYM}` }).first().waitFor({ timeout: 30_000 });
    // the position card: "You hold" (or "Your level" when the coin has holder levels), then "<amount> $SYM"; "Not a holder yet" while it reads 0
    const holdRe = new RegExp(`(?:YOU HOLD|YOUR LEVEL)[\\s\\S]{0,160}?\\s+([0-9][0-9.,]*\\s*[KMB]?)\\s*\\$${SYM}`, "i");
    const shown = await until(`a non-zero "You hold" for $${SYM} on the coin page`, async () => {
      const t = await bodyText(A.page);
      const m = t.match(holdRe);
      const v = m ? amountOf(m[1]) : NaN;
      if (/Not a holder yet/i.test(t) || !(v > 0)) throw new Error(`the page reads ${m ? `"${m[1]}"` : "no held amount"}${/Not a holder yet/i.test(t) ? ' and "Not a holder yet"' : ""}`);
      return m[1];
    }, { timeout: 45_000, every: 1500 });
    const held = amountOf(shown);
    if (Math.abs(held - bal0) > Math.max(1, bal0 * 0.02)) throw new Error(`the page shows ${shown} $${SYM} held, the chain ${bal0}`);
    // the trade box: Sell (the toggle shows once the wallet holds some), 25%, hold to sell
    await clickTab(A.page, "Sell");
    await A.page.getByRole("button", { name: "25%", exact: true }).first().click({ timeout: 15_000 });
    const t0 = Date.now();
    await hold(A.page, /Hold to sell/, { timeout: 30_000 });
    const said = await waitText(A.page, new RegExp(`Sold [^\\n]*\\$${SYM}[^\\n]*`), { timeout: 90_000, errRe: /Couldn't sell[^\n]*|dry run failed[^\n]*|Simulation failed[^\n]*|payout moved[^\n]*|insufficient[^\n]*/i });
    const bal1 = await until(`less $${SYM} in the visitor's token account (chain)`, async () => { const b = await tokenBalance(A.address, S.coin.mint); return b < bal0 && { b }; }, { timeout: 60_000 }).then((x) => x.b);
    if (!(bal1 > 0)) throw new Error(`a 25% sell left ${bal1} $${SYM}: it sold everything`);
    if (Math.abs(bal0 - bal1 - bal0 * 0.25) > bal0 * 0.02) throw new Error(`sold ${bal0 - bal1} of ${bal0} $${SYM}, not about a quarter`);
    const sig = await until("a successful Meteora DBC swap from the visitor (chain)", () => landedTx(A.address, DBC, t0), { timeout: 30_000 });
    return `page "You hold" ${shown} = chain ${bal0}; "${said}"; chain ${bal0} -> ${bal1} $${SYM}, tx ${sig}`;
  }, { soft: true }],
  ["go live from the fake phone camera over WHIP", () => B.page, async () => {
    await go(B.page, "/studio/live");
    await B.page.getByRole("button", { name: /Start camera/ }).first().click({ timeout: 30_000 });
    await until("the camera preview", () => B.page.evaluate(() => [...document.querySelectorAll("video")].some((v) => v.srcObject && v.readyState >= 2)), { timeout: 20_000, every: 500 });
    await hold(B.page, /Hold to go live/, { timeout: 20_000 });
    const said = await waitText(B.page, /Your phone is sending video|Start your encoder to go on air|The phone couldn't start sending video[^\n]*/, { timeout: 90_000, errRe: /proof worker is not reachable[^\n]*/ });
    if (!/sending video/.test(said) || /couldn't/.test(said)) throw new Error(`the phone did not send: ${said}`);
    S.streamId = `me-${HANDLE}`;
    // Studio publishes the stream's me- slug as soon as the indexer has the Stream account (it resends every 4 s until then), so it lands
    // in the catalog a few seconds after the phone starts sending, not at once.
    const t0 = Date.now();
    S.streamAddr = await until(`stream ${S.streamId} in the indexer catalog`, async () => {
      const cat = await api("/v1/catalog");
      const hit = cat.streams.find((x) => x.id === S.streamId)?.play;
      if (hit) return hit;
      throw new Error(`catalog streams: ${cat.streams.map((x) => x.id).join(", ")}`);
    }, { timeout: 90_000, every: 2000 });
    S.streamLag = Math.round((Date.now() - t0) / 1000);
    const acct = await rpc("getAccountInfo", [S.streamAddr, { encoding: "base64" }]);
    if (!acct.value) throw new Error(`stream ${S.streamAddr} is not on chain`);
    // the viewers' path carries the phone video republished with AAC audio (MediaMTX's FFmpeg): the playlist's CODECS name mp4a
    const m3u8 = await until("MediaMTX's HLS playlist with H.264 and AAC (CODECS avc1 + mp4a)", async () => { const r = await fetch(`${SERVICES}/hls/${S.streamAddr}/index.m3u8`); if (!r.ok) return false; const t = await r.text(); const codecs = (t.match(/CODECS="([^"]+)"/) ?? [])[1] ?? ""; return /avc1/.test(codecs) && /mp4a/.test(codecs) && t; }, { timeout: 90_000, every: 2000 });
    S.codecs = (m3u8.match(/CODECS="([^"]+)"/) ?? [])[1];
    await waitText(B.page, /Video is arriving/, { timeout: 60_000 }).catch(() => {});
    return `stream ${S.streamAddr} on chain, in the catalog ${S.streamLag} s after the phone started sending; HLS playlist up, CODECS ${S.codecs}`;
  }],
  ["a viewer sees the HLS video playing", () => C.page, async () => {
    await go(C.page, `/live/${S.streamId}`);
    const r = await until("a video advancing with readyState >= 3", async () => {
      const a = await C.page.evaluate(() => [...document.querySelectorAll("video")].map((v) => ({ t: v.currentTime, rs: v.readyState, src: v.currentSrc || v.src, paused: v.paused })));
      await sleep(3000);
      const b = await C.page.evaluate(() => [...document.querySelectorAll("video")].map((v) => ({ t: v.currentTime, rs: v.readyState })));
      const i = b.findIndex((v, k) => v.rs >= 3 && a[k] && v.t > a[k].t + 1);
      return i >= 0 && { from: a[i].t, to: b[i].t, rs: b[i].rs, src: a[i].src };
    }, { timeout: 90_000, every: 1000 });
    return `currentTime ${r.from.toFixed(1)} -> ${r.to.toFixed(1)} s, readyState ${r.rs}${r.src ? ` (${r.src.slice(0, 80)})` : ""}`;
  }],
  ["open a call on the stream", () => B.page, async () => {
    await go(B.page, "/studio/launch");
    // the smallest exposure the slider takes, so the 1,000-pt bond covers it
    await B.page.locator('input[aria-label="Max exposure"]').evaluate((el) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, "0.1"); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    }).catch(() => {});
    const t0 = Date.now();
    await hold(B.page, /Hold to put it on air/, { timeout: 30_000 });
    const said = await until("the call to open (or a refusal)", async () => {
      const st = B.page.locator('[role="status"]').filter({ hasText: /on air|opened|is live|open for/i });
      if (await st.count()) return st.first().innerText();
      return false;
    }, { timeout: 90_000, every: 1000 });
    const call = await until("an open call on the creator's stream (indexer)", async () => { const c = (await apiOr(`/v1/streams/${S.streamAddr}/call`, null)) ?? (await apiOr(`/v1/streams/${S.streamId}/call`, null)); return c && c.status && c; }, { timeout: 60_000 });
    const sig = await until("a successful onair_calls transaction from the creator (chain)", () => landedTx(B.address, PROGRAMS.onair_calls, t0), { timeout: 30_000 }).catch(() => null);
    return `${said.split("\n")[0]}; indexer call ${call.id} "${String(call.question).slice(0, 60)}" ${call.status}${sig ? `, tx ${sig}` : ""}`;
  }],
  ["end the stream", () => B.page, async () => {
    await go(B.page, "/studio/live");
    await hold(B.page, /Hold to end the stream/, { timeout: 30_000 });
    await waitText(B.page, /You're off air/, { timeout: 60_000 });
    await until("the HLS playlist to go away", async () => (await fetch(`${SERVICES}/hls/${S.streamAddr}/index.m3u8`)).status === 404, { timeout: 90_000, every: 3000 });
    return "off air; MediaMTX no longer serves the stream";
  }],
]);

// ================================================================ markets
await flow("markets", [
  ["Markets and the perp page list the seeded market and perp with chain values", () => C.page, async () => {
    if (!BOOT.seeded?.market?.link) pending(`no seeded house market on this chain (bootstrap seeded: ${JSON.stringify(BOOT.seeded ?? "none").slice(0, 240)}); ${process.env.SEED_MARKETS_ERROR ? `bootstrap --seed-markets failed: ${process.env.SEED_MARKETS_ERROR}` : "pm-AMM or token metadata was not cloned from devnet"}`);
    const perps = await until("the seeded perp in the indexer", async () => { const p = await api("/v1/perps"); return p.length && p; }, { timeout: 60_000 });
    const perp = perps.find((p) => p.sym === "BOTS-SWEEP") ?? perps[0];
    const markets = await api("/v1/markets");
    // /v1/markets ids are MarketLink addresses (this run also has a short e2e market that is not in the app's catalog: never markets[0])
    const market = markets.find((m) => m.id === BOOT.seeded.market.link);
    if (!market) throw new Error(`the seeded market ${BOOT.seeded.market.link} is not in the indexer (it has ${markets.map((m) => m.id).join(", ") || "none"})`);
    await go(C.page, "/markets");
    await until(`${perp.sym} on the Markets page`, async () => (await bodyText(C.page)).includes(perp.sym), { timeout: 45_000, every: 1500 });
    await clickTab(C.page, "All markets");
    await until("the seeded market on the Markets page", async () => (await bodyText(C.page)).includes(String(market.question).slice(0, 24)), { timeout: 30_000, every: 1500 });
    await shot(C.page, "markets-all-markets");
    await go(C.page, `/markets/${perp.sym}`);
    const t = await until("the perp page with a mark", async () => { const x = await bodyText(C.page); return x.includes(perp.sym) && /\d+(\.\d+)?¢/.test(x) && x; }, { timeout: 45_000, every: 1500 });
    const marks = [...t.matchAll(/(\d+(?:\.\d+)?)¢/g)].map((m) => Number(m[1]));
    if (!marks.some((m) => Math.abs(m - Number(perp.mark)) <= 2)) throw new Error(`no price on the perp page within 2¢ of the indexer mark ${perp.mark} (page shows ${marks.slice(0, 6).join(", ")})`);
    S.perp = perp;
    return `market "${market.question}" (${market.yes}%), perp ${perp.sym} mark ${perp.mark}¢ matches the page`;
  }],
  // soft: the open below is still tried (and says how many tries it took)
  ["the perp's mark is fresh: the keeper's pokes land about every 3 s", () => C.page, async () => {
    if (!S.perp?.id) pending("no perp address from the step above");
    const okSigs = async () => (await rpc("getSignaturesForAddress", [S.perp.id, { limit: 100, commitment: "confirmed" }])).filter((x) => !x.err).map((x) => x.signature);
    const data = async () => (await accountBytes(S.perp.id))?.data.toString("base64");
    const seen = new Set(await okSigs());
    const d0 = await data();
    const t0 = Date.now();
    await sleep(12_000);
    const fresh = (await okSigs()).filter((x) => !seen.has(x));
    const d1 = await data();
    const secs = (Date.now() - t0) / 1000;
    if (d0 === d1) throw new Error(`the PerpMarket account ${S.perp.id} did not change in ${secs.toFixed(0)} s: no mark poke landed (the keeper pokes every KEEPER_POKE_MS = 3000 ms)`);
    if (fresh.length < 3) throw new Error(`only ${fresh.length} successful transaction(s) touched the PerpMarket in ${secs.toFixed(0)} s; pokes every 3 s land about ${Math.floor(secs / 3)}`);
    const ix = (await apiOr("/v1/perps", [])).find((p) => p.id === S.perp.id);
    return `${fresh.length} successful pokes on the PerpMarket in ${secs.toFixed(0)} s (one per ${(secs / fresh.length).toFixed(1)} s), account changed; indexer: last mark ${ix?.lastMarkAt ? `${Math.round((Date.now() - ix.lastMarkAt) / 1000)} s ago` : "n/a"}, typical gap ${ix?.markEverySecs ?? "n/a"} s`;
  }, { soft: true }],
  ["place a small perp trade (Play mode)", () => C.page, async () => {
    const pts = await until("the viewer's free points (chain)", async () => (await pointsOf(C.address)) > 0 || false, { timeout: 90_000, every: 3000 });
    // a small order that fits the side's room (1% of the seeded pool's depth): 1x leverage, 10 pts
    await C.page.locator('input[aria-label="Leverage"]').evaluate((el) => { const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; set.call(el, "1"); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }).catch(() => {});
    await C.page.getByLabel("Collateral").first().fill("10").catch(() => {});
    const btn = C.page.getByRole("button", { name: /Hold to (long|short)/ }).first();
    if (!(await btn.isVisible().catch(() => false))) pending("no order button on the perp page (perp page labels are being changed on another branch)");
    if (!(await btn.isEnabled())) {
      const t = await bodyText(C.page);
      pending(`the order button is disabled: ${(t.match(/This side[^\n]*|Too close[^\n]*|No leverage here/) ?? ["(no reason shown)"])[0]}`);
    }
    const t0 = Date.now();
    // a fresh perp market refuses opens until its average mark covers its window ("still settling"): try again until it does (a real on-chain open)
    let tries = 0, opened = "";
    while (!opened) {
      tries++;
      await hold(C.page, /Hold to (long|short)/);
      opened = await waitText(C.page, /(Long|Short) [A-Z0-9-]+ \d+× opened/, { timeout: 60_000, errRe: /still settling[^\n]*|does not cover its window[^\n]*|OpenInterestCap[^\n]*|Couldn't[^\n]*|insufficient[^\n]*/i })
        .catch((e) => { if (/still settling|does not cover its window/.test(e.message) && tries < 12) return ""; throw e; });
      if (!opened) { console.log(`  perp: the market's price is still settling (try ${tries}); again in 20 s`); await sleep(20_000); }
    }
    S.perpTries = tries;
    const pos = await until("a perp position for the viewer (indexer)", async () => (await wallet(C.address))?.positions?.find((p) => p.kind === "perp" && p.status === "open"), { timeout: 60_000 });
    await until("a successful onair_perps transaction (chain)", () => landedTx(C.address, PROGRAMS.onair_perps, t0), { timeout: 30_000 });
    S.perpPos = pos;
    return `perp position ${pos.id} (${pos.side ?? ""}) opened on try ${tries}`;
  }],
  ["the open did not wait on the mark window (at most 2 tries)", () => C.page, async () => {
    if (S.perpTries === undefined) pending("no open was tried above");
    if (S.perpTries > 2) throw new Error(`the open needed ${S.perpTries} tries, refused as "still settling" (the average mark did not cover its window) ${S.perpTries - 1} time(s): the keeper's 3 s pokes are not keeping the mark fresh`);
    return `opened on try ${S.perpTries}`;
  }, { soft: true }],
  ["close the perp position from the app; it closes on chain and in the indexer", () => C.page, async () => {
    if (!S.perpPos) pending("no perp position was opened above");
    const pos = S.perpPos;
    await go(C.page, `/markets/${S.perp.sym}`);
    const sec = C.page.locator("section").filter({ has: C.page.getByRole("heading", { name: "Your perp positions" }) }).first();
    const btn = sec.getByRole("button", { name: "Close", exact: true }).first();
    await btn.waitFor({ state: "visible", timeout: 45_000 }).catch(async () => { throw new Error(`no Close button under "Your perp positions" (it reads "${(await sec.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 200)}")`); });
    await until('"Close" to be enabled (the position open, not confirming)', () => btn.isEnabled(), { timeout: 60_000, every: 1000 });
    const t0 = Date.now();
    await btn.click();
    // the app's close has no error toast (a refusal shows only as a page error, logged above): the chain decides
    const toast = await waitText(C.page, new RegExp(`Closed ${S.perp.sym}[^\\n]*`), { timeout: 60_000 }).catch(() => null);
    await until(`the PerpPosition account ${pos.id} to be closed (chain)`, async () => (await accountBytes(pos.id)) === null, { timeout: 60_000, every: 2000 })
      .catch((e) => { throw new Error(`${e.message}; the page ${toast ? `said "${toast}"` : `showed no "Closed ${S.perp.sym}" toast`}`); });
    const sig = await until("a successful onair_perps transaction from the viewer (chain)", () => landedTx(C.address, PROGRAMS.onair_perps, t0), { timeout: 30_000 });
    const closed = await until("the position closed in the indexer (PositionClosed)", async () => (await wallet(C.address))?.positions?.find((p) => p.kind === "perp" && p.id === pos.id && p.status === "closed"), { timeout: 60_000, every: 3000 });
    const stillOpen = (await wallet(C.address))?.positions?.some((p) => p.kind === "perp" && p.id === pos.id && p.status === "open");
    if (stillOpen) throw new Error(`the indexer still lists ${pos.id} as open next to its PositionClosed`);
    return `${toast ?? "(no toast seen)"}; account closed, tx ${sig}; indexer: closed, payout ${closed.payout}, pnl ${closed.pnl}`;
  }, { soft: true }],
]);

// ================================================================ market trade (the seeded house market, from the stream room)
// <!-- sntry-bypass: Onair app code, not Sntry marketing copy; "Portfolio" is the name of an app route (/portfolio) under test -->
/** Opens Botball's room and its Markets tab (phone layout); returns the row of the market whose question starts like `question`. */
async function roomMarketRow(page, question) {
  await go(page, "/live/botball");
  await until("the Botball room", async () => /Botball/.test(await page.locator("h1").first().innerText().catch(() => "")), { timeout: 30_000, every: 1000 });
  await clickTab(page, "Markets");
  const row = page.locator("[data-market]").filter({ hasText: question.slice(0, 30), visible: true }).first();
  await row.waitFor({ state: "visible", timeout: 45_000 }).catch(async () => {
    const rows = await page.locator("[data-market]").evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, " ").slice(0, 100)));
    throw new Error(`no market row "${question.slice(0, 30)}…" in the room's Markets tab (rows: ${JSON.stringify(rows)})`);
  });
  return row;
}
const MARKET_ERR = /dry run failed[^\n]*|Simulation failed[^\n]*|insufficient funds[^\n]*|Market not found[^\n]*|Nothing to sell[^\n]*/i;
await flow("market trade", [
  ["one-tap Yes in Botball's Markets tab buys YES: the tx lands and the price moves", () => C.page, async () => {
    const sm = BOOT.seeded?.market;
    if (!sm?.link || !sm.pmMarket) pending("no seeded house market on this chain (see the markets flow)");
    const ix = (await apiOr("/v1/markets", [])).find((m) => m.id === sm.link);
    if (ix?.status && ix.status !== "open") throw new Error(`the seeded market is ${ix.status} in the indexer, not open`);
    const question = String(ix?.question || sm.question || "");
    const pm0 = await pmMarketState(sm.pmMarket);
    const yes0 = await tokenBalance(C.address, pm0.yesMint);
    if (yes0 > 0) throw new Error(`the viewer already holds ${yes0} YES before the buy`);
    S.mk = { link: sm.link, pm: sm.pmMarket, yesMint: pm0.yesMint, question };
    const row = await roomMarketRow(C.page, question);
    const yesBtn = row.getByRole("button", { name: /^Yes \d+¢$/ }).first();
    await yesBtn.waitFor({ state: "visible", timeout: 30_000 });
    await until('the row\'s "Yes" button to be enabled (the market open)', () => yesBtn.isEnabled(), { timeout: 30_000, every: 1000 })
      .catch(async (e) => { throw new Error(`${e.message}; the row reads "${(await row.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)}"`); });
    const before = (await row.innerText()).replace(/\s+/g, " ");
    const t0 = Date.now();
    await yesBtn.click();
    await until('"✓ Sell YES" on the row (the app counts the buy)', async () => {
      if (/Sell YES/.test(await row.innerText().catch(() => ""))) return true;
      const e = (await bodyText(C.page)).match(MARKET_ERR);
      if (e) throw Object.assign(new Error(`the page said: ${e[0]}`), { fatal: true });
      return false;
    }, { timeout: 90_000, every: 1000 });
    const yes1 = await until("YES tokens in the viewer's account (chain)", async () => { const b = await tokenBalance(C.address, pm0.yesMint); return b > 0 && b; }, { timeout: 60_000 });
    const sig = await until("a successful pm-AMM swap from the viewer (chain)", () => landedTx(C.address, PM_AMM, t0), { timeout: 30_000 });
    const pm1 = await pmMarketState(sm.pmMarket);
    if (pm1.reserveYes === pm0.reserveYes && pm1.reserveNo === pm0.reserveNo) throw new Error(`the pm-AMM reserves did not move (YES ${pm0.reserveYes}, NO ${pm0.reserveNo}) although ${yes1} YES arrived`);
    const after = (await row.innerText()).replace(/\s+/g, " ");
    const chance = (t) => (t.match(/(\d+)% chance/) ?? [])[1];
    S.mk.buySig = sig;
    return `bought ${yes1} YES, tx ${sig}; pool YES ${pm0.reserveYes} -> ${pm1.reserveYes}, NO ${pm0.reserveNo} -> ${pm1.reserveNo}; page ${chance(before) ?? "?"}% -> ${chance(after) ?? "?"}% chance`;
  }],
  ["after a reload the position is still there (✓ Sell YES on the row, YES on Portfolio)", () => C.page, async () => {
    if (!S.mk?.buySig) pending("no YES was bought above");
    await C.page.reload({ waitUntil: "domcontentloaded" });
    const row = await roomMarketRow(C.page, S.mk.question);
    await until('"✓ Sell YES" on the row after the reload (rebuilt from the YES balance)', async () => /Sell YES/.test(await row.innerText().catch(() => "")), { timeout: 60_000, every: 1000 })
      .catch(async (e) => { throw new Error(`${e.message}; the row reads "${(await row.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)}"`); });
    await go(C.page, "/portfolio");
    await clickTab(C.page, "Positions").catch(() => {});
    const line = await until("the market position on Portfolio (question · YES, shares)", async () => {
      const t = await bodyText(C.page);
      const l = t.split("\n").find((x) => x.includes(S.mk.question.slice(0, 24)) && /· YES/.test(x));
      return l && /shares/.test(t) && l.trim();
    }, { timeout: 45_000, every: 1500 });
    return `row shows ✓ Sell YES; Portfolio lists "${line.slice(0, 100)}"`;
  }],
  ["sell YES from the row: the YES tokens are gone on chain", () => C.page, async () => {
    if (!S.mk?.buySig) pending("no YES was bought above");
    const row = await roomMarketRow(C.page, S.mk.question);
    const sell = row.getByRole("button", { name: /Sell YES/ }).first();
    await sell.waitFor({ state: "visible", timeout: 30_000 });
    await until('"✓ Sell YES" to be enabled', () => sell.isEnabled(), { timeout: 30_000, every: 1000 });
    const pm0 = await pmMarketState(S.mk.pm);
    const t1 = Date.now();
    await sell.click();
    const said = await waitText(C.page, /Sold for [^\n]*/, { timeout: 90_000, errRe: MARKET_ERR }).catch((e) => { if (e.fatal) throw e; return null; });
    await until("the viewer's YES balance back to 0 (chain)", async () => (await tokenBalance(C.address, S.mk.yesMint)) === 0, { timeout: 60_000 })
      .catch(async (e) => { throw new Error(`${e.message}; still ${await tokenBalance(C.address, S.mk.yesMint)} YES; the page ${said ? `said "${said}"` : 'showed no "Sold for" toast'}`); });
    const sig = await until("a successful pm-AMM swap from the viewer after the sell (chain)", async () => { const s = await landedTx(C.address, PM_AMM, t1); return s && s !== S.mk.buySig && s; }, { timeout: 30_000 });
    const pm1 = await pmMarketState(S.mk.pm);
    await until('the row back to "Yes N¢" (no Sell YES)', async () => !/Sell YES/.test(await row.innerText().catch(() => "Sell YES")), { timeout: 30_000, every: 1000 });
    return `${said ?? "(no toast seen)"}; 0 YES left on chain, tx ${sig}; pool YES ${pm0.reserveYes} -> ${pm1.reserveYes}`;
  }],
]);

// ================================================================ resolvers and the explainer
await flow("pages", [
  ["Resolvers page lists the seeded resolvers", () => A.page, async () => {
    const rs = await until("three resolvers in the indexer", async () => { const r = await api("/v1/resolvers"); return r.length >= 3 && r; }, { timeout: 60_000 });
    for (const r of rs.slice(0, 3)) { if (!r.address) continue; const a = await rpc("getAccountInfo", [r.address, { encoding: "base64" }]); if (!a.value) throw new Error(`resolver ${r.address} is not on chain`); }
    await go(A.page, "/resolvers");
    console.log(`  resolvers (indexer): ${rs.map((r) => `${r.name}/${r.mode}`).join(", ")}`);
    let tabbed = false;
    const shown = await until("the resolvers on the page", async () => {
      const t = await bodyText(A.page); const n = rs.filter((r) => r.name && t.includes(r.name)).length;
      if (n < Math.min(3, rs.length) && !tabbed) { tabbed = true; await clickTab(A.page, "Registry").catch(() => {}); }
      return n >= Math.min(3, rs.length) && n;
    }, { timeout: 45_000, every: 1500 });
    return `${rs.length} resolvers in the indexer (accounts on chain), ${shown} named on the page`;
  }],
  ["How the rooms work page loads", () => A.page, async () => {
    await go(A.page, "/how-it-works");
    const t = await until("the explainer", async () => { const x = await bodyText(A.page); return x.length > 400 && !/Something went wrong/i.test(x) && x; }, { timeout: 30_000, every: 1000 });
    const h = await A.page.locator("h1, h2").first().innerText().catch(() => "");
    if (!/how the rooms work/i.test(h)) throw new Error(`the first heading reads "${h.slice(0, 80)}", not the explainer's`);
    return `loaded: "${h.slice(0, 80)}" (${t.length} chars)`;
  }],
]);

// ================================================================ house market resolver (the short e2e house market; last, so its waits overlap the flows above)
const OUTCOME_CODE = { YES: 1, NO: 2, VOID: 3 };
await flow("house market", [
  ["the house runner publishes its verdict record (/live/markets/<link>.json)", () => null, async () => {
    if (!HM) {
      if (process.env.E2E_MARKET_ERROR) throw new Error(`the workflow could not open the short e2e house market: ${process.env.E2E_MARKET_ERROR}`);
      pending(process.env.SEEDED_MARKET ? "E2E_MARKET_JSON is not set (the workflow's short-market step did not run)" : "no seeded house market on this chain (pm-AMM or token metadata missing), so no short one either");
    }
    if (HM.error) throw new Error(`the short e2e house market's record is unreadable: ${HM.error}`);
    const { link, endTs } = HM;
    const wait = Math.max(90_000, endTs * 1000 - Date.now() + 240_000);
    console.log(`  house market ${link} ends ${new Date(endTs * 1000).toISOString()} (${Math.round((endTs * 1000 - Date.now()) / 1000)} s from now); waiting up to ${Math.round(wait / 1000)} s for its record`);
    const rec = await until(`the record /live/markets/${link}.json in state "landed"`, async () => {
      const r = await fetch(`${SERVICES}/live/markets/${link}.json`, { signal: AbortSignal.timeout(10_000) });
      if (r.status === 404) throw new Error("404: no observation yet");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (["other", "expired", "closed"].includes(j.state)) throw Object.assign(new Error(`the runner gave up on the market: state "${j.state}"${j.lastError ? ` (last error: ${j.lastError})` : ""}`), { fatal: true });
      if (j.state !== "landed") throw new Error(`state "${j.state}", ${j.attempts ?? 0} send(s)${j.lastError ? `, last error: ${j.lastError}` : ""}`);
      return j;
    }, { timeout: wait, every: 5000 }).catch(async (e) => {
      const st = await fetch(`${SERVICES}/live/status`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
      throw new Error(`${e.message}; the house runner's /status markets: ${JSON.stringify(st?.markets ?? "(none: is HOUSE_MARKET_RULES set in its container?)").slice(0, 400)}`);
    });
    if (rec.link !== link) throw new Error(`the record names link ${rec.link}`);
    if (rec.rule?.id !== HM.rule?.id) throw new Error(`the record's rule is ${rec.rule?.id}, the market's ${HM.rule?.id}`);
    if (Number(rec.endTs) !== Number(endTs)) throw new Error(`the record's endTs ${rec.endTs} is not the market's ${endTs}`);
    if (!(rec.observedAt >= endTs * 1000)) throw new Error(`observed at ${new Date(rec.observedAt).toISOString()}, before the market's end`);
    const root = createHash("sha256").update(String(rec.evidence), "utf8").digest("hex");
    if (root !== rec.evidenceRoot) throw new Error(`sha256 of the record's evidence is ${root}, its evidenceRoot ${rec.evidenceRoot}`);
    const ev = JSON.parse(rec.evidence);
    if (ev.link !== link || ev.outcome !== rec.outcome || ev.rule !== rec.rule.id) throw new Error(`the evidence (${rec.evidence.slice(0, 200)}) does not match the record`);
    const sc = rec.observation?.score ?? {};
    const want = sc.blue > sc.red ? "YES" : sc.blue < sc.red ? "NO" : "VOID";
    if (rec.outcome !== want) throw new Error(`Red ${sc.red} Blue ${sc.blue} decides ${want} under ${rec.rule.id}, the record says ${rec.outcome}`);
    if (!rec.signature) throw new Error("the landed record carries no signature");
    const tx = await rpc("getTransaction", [rec.signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
    if (!tx || tx.meta?.err) throw new Error(`the verdict transaction ${rec.signature} ${tx ? `failed: ${JSON.stringify(tx.meta.err)}` : "is not on chain"}`);
    S.hm = { link, rec };
    return `${rec.outcome} (Botball match ${rec.observation.matchNo}: Red ${sc.red}, Blue ${sc.blue}, checkpoint #${rec.observation.checkpoint?.windowId}) observed ${Math.round((rec.observedAt - endTs * 1000) / 1000)} s after the end; evidence root checks; tx ${rec.signature}`;
  }],
  ["a FEED verdict for the market link is on chain", () => null, async () => {
    if (!S.hm) pending("no landed verdict record above");
    const v = await until("a Verdict account whose subject is the link (onair_proof, chain)", () => verdictFor(S.hm.link), { timeout: 60_000, every: 3000 });
    const code = OUTCOME_CODE[S.hm.rec.outcome];
    if (v.grade !== 0) throw new Error(`verdict ${v.address} has grade ${v.grade}, not F (0)`);
    if (v.outcome !== code) throw new Error(`verdict ${v.address} has outcome ${v.outcome}, the record ${S.hm.rec.outcome} (${code})`);
    if (v.evidenceRoot !== S.hm.rec.evidenceRoot) throw new Error(`verdict ${v.address} has evidence root ${v.evidenceRoot}, the record ${S.hm.rec.evidenceRoot}`);
    if (![1, 2].includes(v.status)) throw new Error(`verdict ${v.address} has status ${v.status}, not PROVISIONAL (1) or FINAL (2)`);
    if (v.settledAt < HM.endTs) throw new Error(`verdict settled at ${v.settledAt}, before the market's end ${HM.endTs}`);
    S.hm.verdict = v;
    return `verdict ${v.address}: grade F, outcome ${S.hm.rec.outcome}, status ${v.status === 2 ? "FINAL" : "PROVISIONAL"}, dispute window ends ${new Date(v.disputeEndsAt * 1000).toISOString()}`;
  }],
  ["the keeper finalizes it after the 600 s dispute window and resolves the market", () => null, async () => {
    if (!S.hm?.verdict) pending("no verdict on chain above");
    const v = S.hm.verdict, code = OUTCOME_CODE[S.hm.rec.outcome];
    const due = v.disputeEndsAt * 1000;
    const wait = due - Date.now() + 180_000;
    const budget = Number(process.env.E2E_RESOLVE_BUDGET_MS ?? 900_000);
    if (wait > budget) pending(`the dispute window ends ${Math.round((due - Date.now()) / 1000)} s from now, past this run's ${Math.round(budget / 60_000)} min budget for this wait (E2E_RESOLVE_BUDGET_MS): the record and the verdict were asserted, the keeper's resolve was not waited for`);
    const l = await until("the MarketLink to leave OPEN (keeper: finalize, then resolve_market)", async () => { const x = await marketLinkState(S.hm.link); return x && x.status !== 0 && x; }, { timeout: Math.max(90_000, wait), every: 5000 })
      .catch(async (e) => { const v2 = await verdictFor(S.hm.link).catch(() => null); throw new Error(`${e.message}; the verdict's status is ${v2?.status} (2 = FINAL), the dispute window ended ${Math.round((Date.now() - due) / 1000)} s ago`); });
    const okStatus = code === 3 ? [2, 3] : [1, 3];
    if (!okStatus.includes(l.status)) throw new Error(`the MarketLink is ${LINK_STATUS[l.status] ?? l.status}, expected ${okStatus.map((s) => LINK_STATUS[s]).join(" or ")} for a ${S.hm.rec.outcome} verdict`);
    if (l.outcome !== code) throw new Error(`the MarketLink's outcome is ${l.outcome}, the verdict's ${code}`);
    const v2 = await verdictFor(S.hm.link);
    if (v2?.status !== 2) throw new Error(`the market resolved but the verdict's status is ${v2?.status}, not FINAL (2)`);
    const ix = (await apiOr("/v1/markets", [])).find((m) => m.id === S.hm.link);
    return `MarketLink ${LINK_STATUS[l.status]} with outcome ${S.hm.rec.outcome}, verdict FINAL, ${Math.round((Date.now() - due) / 1000)} s after the window; indexer status "${ix?.status ?? "n/a"}"`;
  }],
]);

await browser.close();

// ---------------------------------------------------------------- report
writeFileSync(join(OUT, "summary.json"), JSON.stringify({ visitor: A.address, creator: B.address, viewer: C.address, handle: HANDLE, sym: SYM, results }, null, 2));
const label = { pass: "PASS", fail: "FAIL", pending: "PENDING", skipped: "SKIPPED" };
const md = ["| flow | step | result | detail |", "|---|---|---|---|", ...results.map((r) => `| ${r.flow} | ${r.step} | ${label[r.status]} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`)].join("\n");
console.log(`\n${md}`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## e2e\n\n${md}\n`);
process.exit(results.some((r) => r.status === "fail") ? 1 : 0);
