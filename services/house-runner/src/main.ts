/** House runner entry: `node src/main.ts` (Node 22.18+ runs the TypeScript directly). */
import { loadConfig } from "./config.ts";
import { HouseRunner } from "./runner.ts";

const cfg = loadConfig();
const runner = new HouseRunner(cfg);
await runner.init();

const shutdown = async (code: number) => {
  await runner.stop().catch(() => undefined);
  process.exit(code);
};
runner.run((e) => {
  runner.log(`fatal: ${e.message}; exiting so the watchdog resumes from the last committed window`);
  void shutdown(1);
});
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
