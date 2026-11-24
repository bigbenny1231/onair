/**
 * Browser side: (1) the package's browser entry bundles for the web with no Node built-ins,
 * (2) if Playwright and a Chromium build are installed, the reference Botball run produces the
 * same state hashes in headless Chromium as in Node. Playwright's browser download is blocked in
 * the build sandbox, so (2) skips there; it runs wherever `npx playwright install chromium` works.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { build } from "vite";
import { referenceBotballRun } from "./helpers.ts";

const here = new URL("..", import.meta.url).pathname;

async function bundleEntry(entrySource: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "house-sim-browser-"));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, entrySource);
  await build({
    logLevel: "silent",
    configFile: false,
    root: here,
    build: {
      outDir: join(dir, "out"),
      emptyOutDir: true,
      lib: { entry, formats: ["es"], fileName: () => "bundle.js" },
      minify: false,
      target: "es2022",
      rollupOptions: {
        onwarn() {},
        external: (id) => {
          if (id.startsWith("node:") || ["fs", "path", "child_process", "module", "os", "crypto"].includes(id)) throw new Error(`browser bundle imports a Node built-in: ${id}`);
          return false;
        },
      },
    },
  });
  return readFileSync(join(dir, "out", "bundle.js"), "utf8");
}

describe("browser bundle", () => {
  it("bundles the browser entry (src/index.ts) with no Node built-ins", async () => {
    const code = await bundleEntry(`export * from ${JSON.stringify(join(here, "src/index.ts"))};`);
    expect(code.length).toBeGreaterThan(100_000);
    expect(code).not.toMatch(/from ["']node:/);
  });

  it("matches Node's reference Botball hashes in headless Chromium (skips without Playwright Chromium)", async (ctx) => {
    let chromium: { launch(o: object): Promise<{ newPage(): Promise<{ addScriptTag(o: object): Promise<unknown>; evaluate<T>(f: () => Promise<T>): Promise<T>; setContent(h: string): Promise<void> }>; close(): Promise<void> }> };
    try {
      const pw = (await import(/* @vite-ignore */ "playwright" as string)) as { chromium: typeof chromium & { executablePath(): string } };
      chromium = pw.chromium;
      readFileSync(pw.chromium.executablePath());
    } catch {
      ctx.skip();
      return;
    }
    const node = await referenceBotballRun();
    const code = await bundleEntry(`
      import { BotballSim, initPhysics, bytesToHex, sha256, utf8ToBytes } from ${JSON.stringify(join(here, "src/index.ts"))};
      const seed = (s) => sha256(utf8ToBytes(s));
      window.referenceRun = async () => {
        await initPhysics();
        const sim = BotballSim.create(seed("reference"));
        const out = [];
        for (let w = 0; w < 3; w++) {
          sim.reseed(seed("reference window " + w));
          sim.setCard(0, ["press", "overload_left", "long_ball"][w]);
          sim.setCard(1, ["counter", "park_the_bus", "overload_right"][w]);
          for (let t = 0; t < 1800; t++) sim.step();
          out.push(bytesToHex(sim.stateHash()));
        }
        return out;
      };`);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent("<html><body></body></html>");
      await page.addScriptTag({ content: code, type: "module" });
      const hashes = await page.evaluate(() => (window as unknown as { referenceRun(): Promise<string[]> }).referenceRun());
      expect(hashes).toEqual(node);
    } finally {
      await browser.close();
    }
  });
});
