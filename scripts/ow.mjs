import { chromium } from "playwright";
const b = await chromium.launch(); const c = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
await c.addInitScript(() => localStorage.setItem("onair.onboarded", "1"));
const p = await c.newPage(); await p.goto("http://localhost:4173" + (process.argv[2] || "/studio"), { waitUntil: "networkidle" }); await p.waitForTimeout(1500);
console.log(await p.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > 392).slice(0, 8).map((e) => `${e.tagName}.${(e.className && e.className.baseVal === undefined ? e.className : "").toString().slice(0, 90)} r=${Math.round(e.getBoundingClientRect().right)}`).join("\n")));
await b.close();
