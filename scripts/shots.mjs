/**
 * Before/after look check: screenshots of the main routes at 1440 and 390, with Math.random seeded so
 * live data lands close between runs. Usage: BASE=http://localhost:4173 node scripts/shots.mjs review/after
 * Runs anywhere Playwright's Chromium is available (scripts/shots-docker.sh uses the Playwright image).
 * Extra routes: ROUTES="name:/path,name2:/path2".
 */
import { chromium } from "playwright";
import fs from "node:fs";
const ROOT = process.env.BASE || "http://localhost:4173";
const OUT = process.argv[2] || "review/shots";
const DEFAULT = [
  "home:/", "live:/live", "room:/live/pulse-main", "room-botball:/live/botball", "room-chess:/live/engine-room", "room-hilo:/live/hilo",
  "markets:/markets", "perp:/markets/BOTS-SWEEP", "coins:/coins", "coin:/coins/NOVA",
  "studio:/studio", "studio-launch:/studio/launch", "studio-coin:/studio/coin", "studio-live:/studio/live", "studio-game:/studio/game",
  "studio-bond:/studio/bond", "studio-newcoin:/studio/new-coin", "studio-show:/studio/show", "studio-host:/studio/host", "resolvers:/resolvers", "kit:/kit",
];
const routes = (process.env.ROUTES ? process.env.ROUTES.split(",") : DEFAULT).map((x) => { const i = x.indexOf(":"); return [x.slice(0, i), x.slice(i + 1)]; });
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const errs = [];
for (const [tag, vp] of [["d", { width: 1440, height: 900 }], ["m", { width: 390, height: 844 }]]) {
  if (process.env.ONLY && process.env.ONLY !== tag) continue;
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: tag === "m" ? 2 : 1, isMobile: tag === "m", hasTouch: tag === "m" });
  await ctx.addInitScript(() => {
    try { localStorage.setItem("onair.onboarded", "1"); sessionStorage.setItem("onair.sting", "1"); } catch { /* about:blank */ }
    let s = 1234567; Math.random = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  });
  const p = await ctx.newPage();
  p.on("console", (m) => { if (m.type() === "error") errs.push(`${tag} ${p.url()} console: ${m.text()}`); });
  p.on("pageerror", (e) => errs.push(`${tag} ${p.url()} pageerror: ${e.message}`));
  for (const [name, r] of routes) {
    await p.goto("about:blank");
    await p.goto(`${ROOT}/#${r}`, { waitUntil: "networkidle" }); await p.waitForTimeout(Number(process.env.WAIT || 2000));
    await p.screenshot({ path: `${OUT}/${tag}-${name}.png`, fullPage: process.env.FULL === "1" });
    const ow = await p.evaluate(() => document.documentElement.scrollWidth);
    if (ow > vp.width) errs.push(`${tag} ${r}: horizontal overflow ${ow}px`);
  }
  await ctx.close();
}
await browser.close();
console.log(JSON.stringify(errs, null, 1));
