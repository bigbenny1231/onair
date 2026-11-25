/**
 * Browser smoke test against scripts/dev/fullstack.sh (VITE_DATA=solana on a local validator and the real
 * services). Run by `scripts/dev/fullstack.sh smoke` inside the Playwright image. It drives the app the way a
 * viewer does (header chip, room buttons, call sheet) and checks each step against the indexer and relay:
 *   1. Home renders with the house channels from the indexer catalog.
 *   2. The Botball room shows a live call that the house runner opened on chain.
 *   3. The Play burner connects from the header balance chip (airdrop for fees, daily points).
 *   4. A Play call goes through the call sheet (YES on odd tries, NO on even ones); the call locks and settles on
 *      chain and the app claims it.
 *   1b. The list pages show what the bootstrap seeded on chain (env.seeded): the BOTS-SWEEP perp and market s8 on
 *       Markets, the BOTS coin on Coins, the four Play quorum vaults (with TVL) on the wallet's Vaults tab.
 *   3b. A market trade from the burner: Yes on market s8 in the Botball room lands in the pm-AMM pool on chain.
 *   5. The wallet page (the header chip's link) counts the settled call, and on a win the claimed payout lands
 *      in the balance (the chip's balance rises above its value after the call was placed). If a call loses or
 *      voids, it calls again on later windows (up to SMOKE_TRIES) to see a payout. A window voids (everyone
 *      refunded) if the validator fixes a different drand round than the runner; fullstack.sh runs the house
 *      runner with HOUSE_CLOCK=chain so that should not happen.
 * Prints one JSON report and exits non-zero when a required step fails.
 */
import fs from "node:fs";
import { chromium } from "playwright";

const env = JSON.parse(fs.readFileSync(process.env.FS_ENV ?? "target/fullstack/env.json", "utf8"));
const out = process.env.FS_OUT ?? "target/fullstack/smoke";
const TRIES = Number(process.env.SMOKE_TRIES ?? 8);
fs.mkdirSync(out, { recursive: true });
const report = { steps: [], errors: [] };
const t0 = Date.now();
const step = (name, ok, detail) => { report.steps.push({ name, ok, detail, at: `${((Date.now() - t0) / 1000).toFixed(1)}s` }); console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ix = async (path) => { const r = await fetch(env.indexer + path); return r.ok ? r.json() : undefined; };
async function until(f, ms, every = 500) {
  const end = Date.now() + ms;
  for (;;) { try { const v = await f(); if (v) return v; } catch { /* retry */ } if (Date.now() > end) return undefined; await sleep(every); }
}

let browser;
try { browser = await chromium.launch(); } catch { browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" }); }
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.addInitScript(() => localStorage.setItem("onair.onboarded", "1"));
const page = await ctx.newPage();
page.on("pageerror", (e) => report.errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") report.errors.push(`console: ${m.text().slice(0, 300)}`); });
// failed requests by URL, so a console "Failed to load resource" line names what failed
page.on("response", (r) => { if (r.status() >= 400) report.errors.push(`http ${r.status()}: ${r.request().method()} ${r.url().slice(0, 200)}`); });
const rpc = async (method, params) => (await (await fetch(env.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result;
const tokenAmount = async (acct) => BigInt((await rpc("getTokenAccountBalance", [acct, { commitment: "confirmed" }]))?.value?.amount ?? "0");
/** The app routes on the URL hash (#/live/botball). */
const go = (path) => page.evaluate((p) => { location.hash = `#${p}`; }, path);
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` }).catch(() => undefined);
const botball = env.streams.botball;
/** The header balance chip: connects the wallet when none is connected, else links to the wallet page. */
const chip = () => page.locator("header a").filter({ hasText: /\d\s*(pts|SOL)/ }).first();
/** The chip's balance in points (its aria-label; the reel digits in its text are animation). */
const balance = async () => { const t = await chip().locator("[aria-label]").last().getAttribute("aria-label").catch(() => null); const m = /^([\d,]+)\s*pts/.exec(t ?? ""); return m ? Number(m[1].replace(/,/g, "")) : undefined; };

let failed = false;
const must = (name, ok, detail) => { step(name, !!ok, detail); if (!ok) failed = true; return !!ok; };

try {
  // 1. Home
  await page.goto(env.web + "/", { waitUntil: "domcontentloaded" });
  const home = await page.getByText("Botball").locator("visible=true").first().waitFor({ timeout: 60_000 }).then(() => true, () => false);
  await shot("1-home");
  const catalog = await ix("/v1/catalog");
  must("home renders; indexer catalog maps the house streams", home && catalog?.streams?.some((s) => s.id === "botball" && s.play === botball), { streams: catalog?.streams?.map((s) => s.id) });

  // 1b. List pages render the seeded on-chain items
  const seeded = env.seeded;
  if (must("bootstrap seeded a market, a perp, a coin and the vaults", seeded?.market && seeded?.perp && seeded?.coin && seeded?.vaults, seeded ? { market: seeded.market.link, perp: seeded.perp.address, coin: seeded.coin.mint } : undefined)) {
    const visible = (sel, ms = 45_000) => page.locator(sel).first().waitFor({ timeout: ms }).then(() => true, () => false);
    await go("/markets");
    const perpCard = await visible(`[data-perp="${seeded.perp.sym}"]`);
    await shot("1b-perps");
    must(`Markets: the ${seeded.perp.sym} perp from chain`, perpCard && catalog?.perps?.some((p) => p.sym === seeded.perp.sym && p.play === seeded.perp.address), { catalog: catalog?.perps });
    await page.getByRole("tab", { name: "All markets" }).first().click().catch(() => page.getByText("All markets").first().click());
    const marketRow = await visible(`[data-market="${seeded.market.slug}"]`);
    await shot("1b-markets");
    must(`Markets: market ${seeded.market.slug} from chain`, marketRow, marketRow ? (await page.locator(`[data-market="${seeded.market.slug}"]`).first().innerText()).replace(/\s+/g, " ").slice(0, 120) : { catalog: catalog?.markets });
    await go("/coins");
    const coinCard = await visible(`[data-coin="${seeded.coin.sym}"]`);
    await shot("1b-coins");
    must(`Coins: the ${seeded.coin.sym} coin from chain`, coinCard, { mint: seeded.coin.mint });
    await go("/portfolio");
    await page.getByRole("tab", { name: /^Vaults/ }).first().click().catch(() => page.getByText("Vaults", { exact: true }).first().click());
    const vaultCards = await visible("[data-vault]");
    const vaults = await ix("/v1/vaults");
    await shot("1b-vaults");
    const fundedVaults = (vaults ?? []).filter((v) => v.mode === "play" && v.tvl > 0).length;
    must("Vaults: the four Play quorum vaults from chain, each holding PTS", vaultCards && (await page.locator("[data-vault]").count()) >= 4 && fundedVaults >= 4, { indexed: (vaults ?? []).map((v) => `${v.kind}/${v.mode}: ${v.tvl}`) });
  }

  // 2. Live Botball call, opened on chain by the house runner
  await go("/live/botball");
  const live = await until(async () => { const c = await ix(`/v1/streams/${botball}/call`); return c && (c.status === "open" || c.status === "watch" || c.status === "closed") ? c : undefined; }, 120_000);
  const feedLive = await until(async () => { const s = await (await fetch(env.relay + "/status")).json(); return s.house?.upstream ? s.house : undefined; }, 30_000);
  await shot("2-room");
  must("Botball room: a house call is live on chain and the relay carries the house feed", live && feedLive, live ? { call: live.id, status: live.status, question: live.question } : undefined);

  // 3. Connect the Play burner from the header balance chip
  await chip().click();
  const funded = await until(async () => { const t = await chip().locator("[aria-label]").last().getAttribute("aria-label"); return /^[1-9][\d,]*\s*pts/.test(t ?? "") ? t : undefined; }, 90_000, 1000);
  must("burner wallet connected and holds daily Play points", funded, funded?.replace(/\s+/g, " "));
  if (!page.url().endsWith("#/live/botball")) await go("/live/botball");

  // 3b. A market trade from the burner: Yes on market s8 in the room, checked in the pm-AMM vault on chain
  if (seeded?.market && funded) {
    const row = page.locator(`[data-market="${seeded.market.slug}"]`).first();
    const yes = row.getByRole("button", { name: /^Yes \d+¢$/ });
    const shown = await yes.waitFor({ timeout: 45_000 }).then(() => true, () => false);
    const before = await tokenAmount(seeded.market.pmVault);
    if (shown) await yes.click();
    const landed = shown ? await until(async () => { const a = await tokenAmount(seeded.market.pmVault); return a > before ? a : undefined; }, 45_000, 1000) : undefined;
    const sellable = landed ? await row.getByRole("button", { name: /Sell YES/ }).waitFor({ timeout: 20_000 }).then(() => true, () => false) : false;
    await shot("3b-market-trade");
    must(`market trade: YES on ${seeded.market.slug} from the burner lands in the pm-AMM pool`, landed && sellable, { pool: `${before} -> ${landed ?? "unchanged"}`, sellButton: sellable });
  }

  let settledWin;
  let lastSettled;
  let afterBet;
  let lost = 0;
  for (let attempt = 1; attempt <= TRIES && !failed && !settledWin; attempt++) {
    // a fresh open window with time to spare
    const open = await until(async () => { const c = await ix(`/v1/streams/${botball}/call`); return c && c.status === "open" && c.lockAt - Date.now() > 6_000 ? c : undefined; }, 90_000, 400);
    if (!must(`attempt ${attempt}: an open Botball call with time left`, open, open ? { call: open.id, locksIn: `${Math.round((open.lockAt - Date.now()) / 1000)}s` } : undefined)) break;
    // Alternate sides: a lone caller on the losing side voids (no winners), and house questions often resolve NO.
    const side = attempt % 2 ? "YES" : "NO";
    const sideBtn = page.getByRole("button", { name: side === "YES" ? /^Yes \d+¢\s*Y$/ : /^No \d+¢\s*N$/ }).first(); // the call panel (its hotkey hint), not a market row
    const ready = await until(async () => (await sideBtn.isVisible()) && (await sideBtn.isEnabled()) || undefined, 10_000, 250);
    if (!ready) { await shot(`3-no-button-${attempt}`); step(`attempt ${attempt}: ${side} button enabled in the room`, false); continue; }
    const before = await balance();
    await sideBtn.click();
    await page.getByRole("button", { name: /^50$/ }).first().click().catch(() => undefined);
    await sleep(300);
    // What the sheet's button says right before Enter: "Hold to call ...", "Call is locked" or "Not enough balance" (a failing try names it).
    const sheetButton = await page.getByRole("button", { name: /Hold to call|Call is locked|Not enough balance/ }).first().innerText().catch(() => "no sheet button");
    await page.keyboard.press("Enter");
    // Either toast ends the wait at once: "... locked in" (placed) or "Couldn't place call" (its text names why, and it fades, so it is read now).
    let placeError;
    const toast = await Promise.race([
      page.getByText(/locked in/).first().waitFor({ timeout: 25_000 }).then(() => true, () => false),
      page.getByText(/Couldn't place call/).first().waitFor({ timeout: 25_000 }).then(async () => { placeError = await page.getByText(/Couldn't place call/).first().locator("..").innerText().catch(() => "Couldn't place call"); return false; }, () => false),
    ]);
    await shot(`3-placed-${attempt}`);
    if (!toast) {
      const err = placeError ?? "no confirmation";
      step(`attempt ${attempt}: Play call placed through the call sheet`, false, `${err.replace(/\s+/g, " ")} (sheet button before Enter: ${sheetButton.replace(/\s+/g, " ")})`);
      await page.keyboard.press("Escape").catch(() => undefined);
      continue;
    }
    afterBet = await until(async () => { const b = await balance(); return b !== undefined && before !== undefined && b <= before - 50 ? b : undefined; }, 20_000, 500);
    step(`attempt ${attempt}: Play call placed through the call sheet (${side}, 50 pts)`, true, { call: open.id, balance: `${before} -> ${afterBet ?? "?"} pts` });

    // 4. Settlement on chain
    const settled = await until(async () => { const c = await ix(`/v1/calls/${open.id}`); return c && c.status === "resolved" ? c : undefined; }, 120_000, 1000);
    if (!must(`attempt ${attempt}: call settled on chain`, settled, settled ? { outcome: settled.outcome ?? (settled.voided ? "void" : "?") } : undefined)) break;
    // the room's result card for this call (won or not), then close it
    const moment = page.getByRole("dialog", { name: /^(You won|Result)$/ });
    const shown = await moment.waitFor({ timeout: 20_000 }).then(() => true, () => false);
    if (shown) {
      await shot(`4-result-${attempt}`);
      step(`attempt ${attempt}: the room shows the result card`, true, (await moment.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160));
      await moment.getByRole("button", { name: "Close" }).click().catch(() => page.keyboard.press("Escape"));
      await moment.waitFor({ state: "detached", timeout: 5_000 }).catch(() => undefined);
    }
    if (settled.voided) continue;
    lastSettled = settled;
    if (settled.outcome === side) settledWin = settled; else lost += 1;
  }

  // 5. Wallet page, through the header chip
  if (lastSettled) {
    await chip().click();
    const wonStat = () => page.getByText("Calls won", { exact: true }).locator("..").innerText().then((t) => /(\d+)\s*\/\s*(\d+)/.exec(t));
    const counted = await until(async () => { const m = await wonStat(); return m && Number(m[2]) >= 1 && Number(m[1]) === (settledWin ? 1 : 0) ? m[0] : undefined; }, 60_000, 1500);
    const paid = settledWin ? await until(async () => { const b = await balance(); return b !== undefined && afterBet !== undefined && b > afterBet ? b : undefined; }, 90_000, 1500) : undefined;
    const row = settledWin ? await page.locator(".text-yes").filter({ hasText: /^\+[\d,.]+\s*pts$/ }).allInnerTexts().catch(() => []) : [];
    await shot("5-wallet");
    if (settledWin) must("wallet page counts the won call and the claimed payout lands in the balance", counted && paid, { callsWon: counted, balance: `${afterBet} -> ${paid ?? "unchanged"} pts`, rows: row, url: page.url() });
    else must(`wallet page counts the settled call (lost ${lost} of ${lost} settled tries; no payout to show)`, counted, { callsWon: counted, url: page.url() });
  } else if (!failed) must("a call settled with an outcome (every try voided)", false);
} catch (e) {
  must("smoke run", false, String(e?.stack ?? e));
} finally {
  await browser.close();
  report.errors = [...new Set(report.errors)].slice(0, 40);
  fs.writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 1));
  console.log(JSON.stringify(report, null, 1));
  process.exit(failed ? 1 : 0);
}
