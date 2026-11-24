import { chromium } from "playwright";
const b = await chromium.launch(); const errs = [];
for (const [w, h] of [[1440, 900], [390, 844]]) {
  const c = await b.newContext({ viewport: { width: w, height: h }, isMobile: w < 600, hasTouch: w < 600 });
  const p = await c.newPage();
  p.on("console", (m) => m.type() === "error" && errs.push(`${w} ${p.url()} ${m.text()}`)); p.on("pageerror", (e) => errs.push(`${w} ${p.url()} ${e.message}`));
  for (const r of ["", "#/live", "#/live/night-run", "#/markets/BOTS-SWEEP", "#/coins/NOVA", "#/portfolio", "#/studio", "#/kit"]) {
    await p.goto("https://bigbenny1231.github.io/onair/" + r, { waitUntil: "networkidle" }); await p.waitForTimeout(r ? 1500 : 5000);
    const sw = await p.evaluate(() => document.documentElement.scrollWidth); if (sw > w) errs.push(`${w} ${r} overflow ${sw}`);
  }
  if (w === 1440) await p.screenshot({ path: "/tmp/live.png" });
  await c.close();
}
console.log("ERRORS", JSON.stringify(errs)); await b.close();
