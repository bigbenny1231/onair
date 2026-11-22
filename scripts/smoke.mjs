import { chromium } from "playwright";
const base = process.env.BASE || "http://localhost:4173";
const out = process.argv[2] || "review/smoke";
import fs from "node:fs"; fs.mkdirSync(out, { recursive: true });
const routes = (process.env.ROUTES || "/,/live,/live/fruit-machine,/markets,/markets/TABLE-BIG,/coins,/coins/NOVA,/portfolio,/studio,/studio/launch").split(",");
let browser;
try { browser = await chromium.launch(); } catch { browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" }); }
const errs = [];
for (const [tag, vp] of [["d", { width: 1440, height: 900 }], ["m", { width: 390, height: 844 }]]) {
  if (process.env.ONLY && process.env.ONLY !== tag) continue;
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: tag === "m" ? 2 : 1, isMobile: tag === "m", hasTouch: tag === "m" });
  await ctx.addInitScript(() => localStorage.setItem("onair.onboarded", "1"));
  const p = await ctx.newPage();
  p.on("console", (m) => { if (m.type() === "error") errs.push(`${tag} console: ${m.text()}`); });
  p.on("pageerror", (e) => errs.push(`${tag} pageerror: ${e.message}`));
  for (const r of routes) {
    await p.goto(base + r, { waitUntil: "networkidle" }); await p.waitForTimeout(1500);
    const name = r === "/" ? "home" : r.slice(1).replace(/\//g, "-");
    await p.screenshot({ path: `${out}/${tag}-${name}.png`, fullPage: process.env.FULL === "1" });
    const ow = await p.evaluate(() => document.documentElement.scrollWidth);
    if (ow > vp.width) errs.push(`${tag} ${r}: overflow ${ow}`);
  }
  await ctx.close();
}
await browser.close();
console.log(JSON.stringify(errs, null, 1));
