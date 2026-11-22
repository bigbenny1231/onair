import { chromium } from "playwright";
const [,, path, out, w = "1440", h = "900", full] = process.argv;
const b = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const mob = +w < 600;
const c = await b.newContext({ viewport: { width: +w, height: +h }, deviceScaleFactor: mob ? 2 : 1, isMobile: mob, hasTouch: mob });
await c.addInitScript(() => { localStorage.setItem("onair.onboarded", "1"); sessionStorage.setItem("onair.sting", "1"); });
const p = await c.newPage(); const errs = [];
p.on("console", (m) => m.type() === "error" && errs.push(m.text())); p.on("pageerror", (e) => errs.push(e.message));
await p.goto("http://localhost:4173/#" + path, { waitUntil: "networkidle" }); await p.waitForTimeout(+(process.env.WAIT || 2200));
if (full) { const H = await p.evaluate(() => document.body.scrollHeight); for (let y = 0; y < H; y += 500) { await p.evaluate((y) => window.scrollTo(0, y), y); await p.waitForTimeout(140); } await p.evaluate(() => window.scrollTo(0, 0)); await p.waitForTimeout(600); }
await p.screenshot({ path: out, fullPage: !!full });
console.log("errors", JSON.stringify(errs), "sw", await p.evaluate(() => document.documentElement.scrollWidth));
await b.close();
