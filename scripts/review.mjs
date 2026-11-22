/**
 * Quality loop: screenshots at 1440 & 390 + recorded flow videos (webm → mp4 via ffmpeg).
 * Usage: node scripts/review.mjs [outDir] [--shots] [--videos] [--only=flowName]
 */
import { chromium } from "playwright";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const ROOT = process.env.BASE || "http://localhost:4173";
const BASE = ROOT + "/#"; // HashRouter
const OUT = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "review";
const args = process.argv.slice(2);
const doShots = args.includes("--shots") || !args.includes("--videos");
const doVideos = args.includes("--videos") || !args.includes("--shots");
const only = (args.find((a) => a.startsWith("--only=")) || "").slice(7);
fs.mkdirSync(`${OUT}/screens`, { recursive: true }); fs.mkdirSync(`${OUT}/videos`, { recursive: true }); fs.mkdirSync(`${OUT}/.raw`, { recursive: true });
const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--enable-gpu-rasterization", "--ignore-gpu-blocklist"] });
const errors = [];
const D = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const M = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function ctx(opts, { onboarded = true, video, sting = false } = {}) {
  const c = await browser.newContext({ ...opts, ...(video ? { recordVideo: { dir: `${OUT}/.raw`, size: opts.viewport } } : {}) });
  if (onboarded) await c.addInitScript(() => { try { localStorage.setItem("onair.onboarded", "1"); } catch { /* about:blank */ } });
  if (!sting) await c.addInitScript(() => { try { sessionStorage.setItem("onair.sting", "1"); } catch { /* about:blank */ } });
  const p = await c.newPage();
  p.on("console", (m) => { if (m.type() === "error") errors.push(`[${opts.viewport.width}] ${p.url()} console: ${m.text()}`); });
  p.on("pageerror", (e) => errors.push(`[${opts.viewport.width}] ${p.url()} pageerror: ${e.message}`));
  return { c, p };
}
/** HashRouter: a goto that only changes the hash doesn't reload, so demo params (?call, ?win) wouldn't apply. Force a real load. */
async function go(p, url) { await p.goto("about:blank"); await p.goto(url, { waitUntil: "networkidle" }); }
async function hold(p, locator, ms = 900) {
  const b = await locator.boundingBox(); if (!b) throw new Error("hold target not visible");
  await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 }); await p.mouse.down(); await wait(ms); await p.mouse.up();
}
async function smoothScroll(p, dy, steps = 30) { for (let i = 0; i < steps; i++) { await p.mouse.wheel(0, dy / steps); await wait(16); } }
async function overflow(p, w, tag) { const ow = await p.evaluate(() => document.documentElement.scrollWidth); if (ow > w) errors.push(`${tag}: horizontal overflow ${ow}px`); }
async function finish(c, p, name) {
  const v = p.video(); await c.close();
  if (v) { const src = await v.path(); const dst = `${OUT}/videos/${name}.mp4`;
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", dst]); console.log("video", dst); }
}

/* ---------------- screenshots ---------------- */
if (doShots) {
  const routes = [["home", "/"], ["live", "/live"], ["room", "/live/pulse-main"], ["markets", "/markets"], ["perp", "/markets/TABLE-BIG"], ["coins", "/coins"], ["coin", "/coins/NOVA"], ["portfolio", "/portfolio"], ["studio", "/studio"], ["studio-launch", "/studio/launch"], ["kit", "/kit"]];
  for (const [tag, opts] of [["d", D], ["m", M]]) {
    const { c, p } = await ctx(opts);
    for (const [name, r] of routes) {
      await p.goto(BASE + r, { waitUntil: "networkidle" }); await wait(1800);
      await p.screenshot({ path: `${OUT}/screens/${tag}-${name}.png` });
      if (["home", "room", "coin", "portfolio"].includes(name)) { const H = await p.evaluate(() => document.body.scrollHeight); for (let y = 0; y < H + 1500; y += 450) { await p.evaluate((y) => window.scrollTo(0, y), y); await wait(160); } await p.evaluate(() => window.scrollTo(0, 0)); await wait(900); }
      if (["home", "room", "coin", "portfolio"].includes(name)) await p.screenshot({ path: `${OUT}/screens/${tag}-${name}-full.png`, fullPage: true });
      await overflow(p, opts.viewport.width, `${tag} ${r}`);
    }
    // resolution choreography (stamp) — wait for a call to settle on its own
    { const r = await ctx(opts); await r.p.goto(BASE + "/live/night-run?call=3", { waitUntil: "networkidle" });
      await wait(1200); await r.p.evaluate(() => window.scrollTo(0, window.innerWidth < 600 ? 420 : 380));
      try { await r.p.getByText(/Proven on chain|You called it/).first().waitFor({ timeout: 25000 }); await wait(500); await r.p.screenshot({ path: `${OUT}/screens/${tag}-resolve-stamp.png` }); } catch { errors.push(`${tag} resolve stamp not seen`); }
      await r.c.close(); }
    // sheets & moments
    await go(p, BASE + "/live/fruit-machine?call=24&win=1"); await wait(1200); await p.waitForFunction(() => { const t = document.querySelector("[role=timer]"); return t && /(1[5-9]|2\d) seconds/.test(t.getAttribute("aria-label") || ""); }, null, { timeout: 40000 });
    await p.getByRole("button", { name: /^Yes/ }).first().waitFor({ state: "visible" });
    await p.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => /^Yes/.test(b.textContent || "") && !b.disabled), null, { timeout: 30000 });
    await p.getByRole("button", { name: /^Yes/ }).first().click(); await wait(900);
    await p.screenshot({ path: `${OUT}/screens/${tag}-sheet-call.png` });
    await hold(p, p.getByRole("button", { name: /Hold to call/ }));
    await p.getByText("CALLED IT", { exact: true }).first().waitFor({ timeout: 40000 }); await wait(1800);
    await p.screenshot({ path: `${OUT}/screens/${tag}-moment-win.png` });
    await p.getByRole("button", { name: /Share the moment/ }).click(); await wait(1500);
    await p.screenshot({ path: `${OUT}/screens/${tag}-moment-share.png` });
    await p.getByRole("button", { name: /See the proof/ }).click(); await wait(1800);
    await p.screenshot({ path: `${OUT}/screens/${tag}-sheet-proof.png` });
    await p.keyboard.press("Escape"); await wait(500);
    await p.goto(BASE + "/portfolio", { waitUntil: "networkidle" }); await wait(800);
    await p.getByRole("radio", { name: "Real" }).last().click(); await wait(3600);
    await p.screenshot({ path: `${OUT}/screens/${tag}-sheet-eligibility.png` });
    await p.keyboard.press("Escape"); await wait(400);
    await p.getByRole("tab", { name: /Earn/ }).click(); await wait(600);
    await p.getByText("Quorum Tempo").click(); await wait(1000);
    await p.screenshot({ path: `${OUT}/screens/${tag}-sheet-vault.png` });
    await p.keyboard.press("Escape"); await wait(400);
    if (tag === "d") { await p.keyboard.press("Control+k"); await wait(700); await p.keyboard.type("final"); await wait(400); await p.screenshot({ path: `${OUT}/screens/d-palette.png` }); await p.keyboard.press("Escape"); }
    await c.close();
    const o = await ctx(opts, { onboarded: false }); await o.p.goto(BASE + "/", { waitUntil: "networkidle" }); await wait(2200);
    await o.p.screenshot({ path: `${OUT}/screens/${tag}-onboarding.png` }); await o.c.close();
  }
}

/* ---------------- flow videos ---------------- */
const flows = {
  async "01-landing-to-stream"() {
    const { c, p } = await ctx(D, { video: true, sting: true });
    await p.goto(BASE + "/", { waitUntil: "networkidle" }); await wait(5000);
    await smoothScroll(p, 900, 50); await wait(1400);
    await smoothScroll(p, 520, 30); await wait(800);
    const tile = p.locator('a[href="#/live/night-run"]').first();
    const b = await tile.boundingBox(); await p.mouse.move(b.x + b.width / 2, b.y + 120, { steps: 20 }); await wait(2600);
    await tile.click(); await wait(4200);
    await smoothScroll(p, 500, 30); await wait(1800);
    await finish(c, p, "01-landing-to-stream");
  },
  async "02-call-and-win"() {
    const { c, p } = await ctx(D, { video: true });
    await p.goto(BASE + "/live/fruit-machine?call=14&win=1", { waitUntil: "networkidle" });
    await p.waitForFunction(() => { const t = document.querySelector('[role="timer"]'); return t && /([1-9]\d) seconds/.test(t.getAttribute("aria-label") || ""); }, null, { timeout: 30000 });
    await wait(1500); await smoothScroll(p, 380, 25); await wait(800);
    await p.keyboard.press("y"); await wait(1400);
    await p.getByRole("button", { name: "250" }).click(); await wait(600);
    await hold(p, p.getByRole("button", { name: /Hold to call/ }), 1000); await wait(600);
    await smoothScroll(p, -380, 25);
    await p.getByText("CALLED IT", { exact: true }).first().waitFor({ timeout: 40000 }); await wait(3200);
    await p.getByRole("button", { name: /Share the moment/ }).click(); await wait(2600);
    await p.getByRole("button", { name: /See the proof/ }).click(); await wait(3500);
    await finish(c, p, "02-call-and-win");
  },
  async "03-mobile-feed"() {
    const { c, p } = await ctx(M, { video: true });
    await p.goto(BASE + "/live?call=14&win=1", { waitUntil: "networkidle" }); await wait(2500);
    for (const i of [1, 2, 3, 0]) { await p.evaluate((i) => { const el = document.querySelector('[aria-label="Live feed"]'); el.scrollTo({ top: el.clientHeight * i, behavior: "smooth" }); }, i); await wait(2400); }
    await p.waitForFunction(() => { const t = document.querySelector('[role="timer"]'); return t && /([1-9]\d|[89]) seconds/.test(t.getAttribute("aria-label") || ""); }, null, { timeout: 30000 });
    await p.locator("section").first().getByRole("button", { name: /^Yes/ }).click(); await wait(1400);
    await hold(p, p.getByRole("button", { name: /Hold to call/ }), 1000);
    await p.getByText("CALLED IT", { exact: true }).first().waitFor({ timeout: 40000 }); await wait(3500);
    await finish(c, p, "03-mobile-feed");
  },
  async "04-perp-trade"() {
    const { c, p } = await ctx(D, { video: true });
    await p.goto(BASE + "/markets", { waitUntil: "networkidle" }); await wait(1800);
    await p.locator('a[href="#/markets/VELVET-ORO"]').first().hover(); await wait(700);
    await p.locator('a[href="#/markets/VELVET-ORO"]').first().click(); await wait(2600);
    const slider = p.getByRole("slider", { name: "Leverage" }); await slider.focus();
    for (let i = 0; i < 5; i++) { await p.keyboard.press("ArrowRight"); await wait(120); }
    await p.getByRole("button", { name: "500" }).click(); await wait(700);
    await hold(p, p.getByRole("button", { name: /Hold to long/ }), 900); await wait(2200);
    await smoothScroll(p, 700, 30); await wait(2000);
    await p.getByRole("button", { name: "Close" }).first().click(); await wait(2500);
    await finish(c, p, "04-perp-trade");
  },
  async "05-coin-buy"() {
    const { c, p } = await ctx(D, { video: true });
    await p.goto(BASE + "/coins", { waitUntil: "networkidle" }); await wait(1800);
    await p.locator('a[href="#/coins/NOVA"]').first().click(); await wait(2800);
    await smoothScroll(p, 300, 20); await wait(600);
    await p.getByRole("button", { name: "500" }).click(); await wait(1200);
    await hold(p, p.getByRole("button", { name: /Hold to buy/ }), 900); await wait(2500);
    await smoothScroll(p, 650, 30); await wait(1500);
    await p.getByRole("button", { name: "Lumen Bay" }).click(); await wait(2000);
    await finish(c, p, "05-coin-buy");
  },
};
if (doVideos) for (const [name, fn] of Object.entries(flows)) { if (only && !name.includes(only)) continue; try { await fn(); } catch (e) { errors.push(`flow ${name}: ${e.message.split("\n")[0]}`); } }
await browser.close();
fs.rmSync(`${OUT}/.raw`, { recursive: true, force: true });
console.log("ERRORS", JSON.stringify(errors, null, 1));
