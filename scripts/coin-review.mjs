/** Show Coin review: screenshots desktop 1440 + mobile 390 of every coin surface. node scripts/coin-review.mjs */
import { chromium } from "playwright";
import fs from "node:fs";
const ROOT = process.env.BASE || "http://localhost:4173";
const B = ROOT + "/#";
const OUT = "review/screens"; fs.mkdirSync(OUT, { recursive: true });
const D = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const M = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
async function ctx(opts, onboarded = true) {
  const c = await browser.newContext(opts);
  if (onboarded) await c.addInitScript(() => { try { localStorage.setItem("onair.onboarded", "1"); } catch {} });
  await c.addInitScript(() => { try { sessionStorage.setItem("onair.sting", "1"); } catch {} });
  const p = await c.newPage();
  p.on("console", (m) => { if (m.type() === "error") errors.push(`[${opts.viewport.width}] ${p.url()} ${m.text()}`); });
  p.on("pageerror", (e) => errors.push(`[${opts.viewport.width}] ${p.url()} pageerror ${e.message}`));
  return { c, p };
}
async function go(p, r) { await p.goto("about:blank"); await p.goto(B + r, { waitUntil: "networkidle" }); await wait(1800); }
async function overflow(p, w, tag) { const ow = await p.evaluate(() => document.documentElement.scrollWidth); if (ow > w) errors.push(`${tag}: horizontal overflow ${ow}px`); }
const only = process.argv[2];
for (const [t, o] of [["d", D], ["m", M]]) {
  const W = o.viewport.width;
  const { c, p } = await ctx(o);
  const tap = (loc) => (t === "m" ? loc.tap() : loc.click());
  // room with entry
  if (!only || only === "room") {
    await go(p, "/live/night-run"); await wait(1200);
    const entry = p.locator('button[aria-label*="Show Coin"]').first();
    await p.evaluate((m) => window.scrollTo(0, m ? 0 : 120), t === "m"); await wait(700);
    await p.screenshot({ path: `${OUT}/coin-${t}-room.png` }); await overflow(p, W, `${t} room`);
    // holder moments
    await p.locator('section[aria-label*="holder perks"]').first().scrollIntoViewIfNeeded(); await p.evaluate(() => window.scrollBy(0, -140)); await wait(700);
    await p.screenshot({ path: `${OUT}/coin-${t}-room-moments.png` });
    if (t === "m") { await tap(p.getByRole("tab", { name: /\$NOVA/ }).first()); await wait(900); await p.screenshot({ path: `${OUT}/coin-m-room-tab.png`, fullPage: false }); }
    else { await p.getByRole("tab", { name: /\$NOVA/ }).first().click(); await wait(900); await p.screenshot({ path: `${OUT}/coin-d-room-panel.png` }); await p.getByRole("tab", { name: "Chat" }).first().click(); await wait(400); }
    // sheet
    await go(p, "/live/night-run"); await wait(800);
    await tap(p.locator('button[aria-label*="Show Coin"]').first()); await wait(1400);
    await p.screenshot({ path: `${OUT}/coin-${t}-sheet.png` });
    if (t === "m") { await p.locator('[data-vaul-drawer] .thin-scroll, [vaul-drawer] .thin-scroll').first().evaluate((el) => el.scrollTo(0, 560)).catch(() => {}); await wait(700); await p.screenshot({ path: `${OUT}/coin-m-sheet-ladder.png` }); }
    // buy: hold the button
    const hb = p.getByRole("button", { name: /Hold to buy/ }).first(); await hb.scrollIntoViewIfNeeded(); await wait(300);
    const bb = await hb.boundingBox(); await p.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await p.mouse.down(); await wait(900); await p.mouse.up();
    await wait(2200);
    if (t === "m") await p.locator('[data-vaul-drawer] .thin-scroll, [vaul-drawer] .thin-scroll').first().evaluate((el) => el.scrollTo(0, 0)).catch(() => {});
    await wait(500); await p.screenshot({ path: `${OUT}/coin-${t}-sheet-levelup.png` });
  }
  if (!only || only === "nonholder") {
    await go(p, "/live/ranked"); await p.evaluate((m) => window.scrollTo(0, m ? 0 : 120), t === "m"); await wait(800);
    await p.screenshot({ path: `${OUT}/coin-${t}-room-nonholder.png` });
    await tap(p.getByRole("button", { name: /Unlock with \$MARROW/ }).first()); await wait(1400);
    await p.screenshot({ path: `${OUT}/coin-${t}-sheet-nonholder.png` });
  }
  if (!only || only === "home") {
    await go(p, "/");
    const h = p.getByRole("heading", { name: /Back the creators you watch/ }).first();
    for (let y = 0; y < 12000 && !(await h.count()); y += 500) { await p.evaluate((y) => window.scrollTo(0, y), y); await wait(200); }
    await h.scrollIntoViewIfNeeded(); await p.evaluate(() => window.scrollBy(0, -90)); await wait(1500);
    await p.screenshot({ path: `${OUT}/coin-${t}-home.png` }); await overflow(p, W, `${t} home`);
    await p.evaluate(() => window.scrollBy(0, 640)); await wait(1200); await p.screenshot({ path: `${OUT}/coin-${t}-home-cards.png` });
  }
  if (!only || only === "page") {
    await go(p, "/coins/NOVA"); await p.screenshot({ path: `${OUT}/coin-${t}-page.png` }); await overflow(p, W, `${t} coin page`);
    await p.evaluate(() => window.scrollBy(0, innerHeight * 0.85)); await wait(1000); await p.screenshot({ path: `${OUT}/coin-${t}-page-2.png` });
    await go(p, "/coins/MARROW"); await p.screenshot({ path: `${OUT}/coin-${t}-page-marrow.png` });
    await go(p, "/coins"); await p.screenshot({ path: `${OUT}/coin-${t}-list.png` }); await overflow(p, W, `${t} coins`);
  }
  await c.close();
  if (!only || only === "onb") {
    const r = await ctx(o, false); await r.p.goto(B + "/", { waitUntil: "networkidle" }); await wait(2200);
    for (let i = 0; i < 3; i++) { await r.p.getByRole("button", { name: "Next" }).click(); await wait(500); }
    await wait(1600); await r.p.screenshot({ path: `${OUT}/coin-${t}-onboarding.png` });
    await r.p.getByRole("button", { name: "Next" }).click(); await wait(1600); await r.p.screenshot({ path: `${OUT}/coin-${t}-onboarding-mode.png` });
    await r.c.close();
  }
}
await browser.close();
console.log(errors.length ? "ERRORS:\n" + errors.join("\n") : "no console errors");
