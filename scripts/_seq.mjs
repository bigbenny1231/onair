import { chromium } from "playwright";
const [,, path, prefix, n = "8", every = "1000", w = "1440", h = "900"] = process.argv;
const b = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const mob = +w < 600;
const c = await b.newContext({ viewport: { width: +w, height: +h }, deviceScaleFactor: mob ? 2 : 1, isMobile: mob, hasTouch: mob });
await c.addInitScript(() => { localStorage.setItem("onair.onboarded", "1"); sessionStorage.setItem("onair.sting", "1"); });
const p = await c.newPage(); const errs = [];
p.on("console", (m) => m.type() === "error" && errs.push(m.text())); p.on("pageerror", (e) => errs.push(e.message));
await p.goto("http://localhost:4173/#" + path, { waitUntil: "networkidle" });
if (process.env.SCROLL) await p.evaluate((y) => window.scrollTo(0, y), +process.env.SCROLL);
for (let i = 0; i < +n; i++) { await p.waitForTimeout(+every); await p.screenshot({ path: `${prefix}${i}.png` }); }
console.log("errors", JSON.stringify(errs)); await b.close();
