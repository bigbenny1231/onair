#!/usr/bin/env node
/**
 * onair-bridge <command>
 *   keygen          make the bonded feed key (once) and print its public key
 *   pubkey          print the public key to register in Onair Studio
 *   lichess-token   store a Lichess personal API token in the vault
 *   run             read the game, sign events, deliver them, record the session, open the local UI
 *   verify <file>   re-check every signature in a recorded session (--replay re-runs the raw records)
 *   cs2-cfg         print the CS2 game state integration cfg file (CS2 stays off until cleared)
 */
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { startApp } from "./app.ts";
import { dataDir, loadConfig, newGsiToken, saveConfig, validateConfig, type BridgeConfig } from "./config.ts";
import { fingerprint, Vault } from "./keystore.ts";
import { consoleLog } from "./log.ts";
import { GAMES, type GameId } from "./protocol.ts";
import { verifySession } from "./session.ts";
import { gsiConfigFile } from "./sources/cs2.ts";

const HELP = `Onair Bridge

Usage: node src/cli.ts <command> [options]

  keygen [--store auto|keychain|file]   make the feed key (kept on this computer only)
  pubkey                                print the feed key to paste into Onair Studio
  lichess-token                         save your Lichess personal API token (asked, not echoed)
  run [options]                         start the Bridge
      --game lichess|rocket-league|cs2  which game to read (default: config, then lichess)
      --relay <wss://...>               Onair relay URL (none: signed frames are logged locally)
      --lichess-user <name>             public mode without a token (the token is better)
      --rl-player <name>                your Rocket League name, to tag your team
      --ui-port <n>  --no-ui            local page (default http://127.0.0.1:47800)
      --enable-cs2                      switch CS2 on (only once CS2 is cleared)
  verify <session.jsonl> [--replay] [--feed-key <key>]
  cs2-cfg                               print the CS2 cfg file for game/csgo/cfg

Data folder: ${dataDir()} (set ONAIR_BRIDGE_HOME to change). Passphrase for the key file:
asked on start, or ONAIR_BRIDGE_PASSPHRASE.`;

/** Ask without echoing (passphrases, tokens). */
function askHidden(q: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      // piped input: read one line
      const rl = createInterface({ input: process.stdin });
      rl.once("line", (l) => (rl.close(), resolve(l)));
      rl.once("close", () => reject(new Error("no input")));
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    process.stdout.write(q);
    out._writeToOutput = () => undefined;
    rl.question("", (a) => {
      rl.close();
      process.stdout.write("\n");
      resolve(a);
    });
  });
}

function passphrase(confirm: boolean): () => Promise<string> {
  return async () => {
    if (process.env.ONAIR_BRIDGE_PASSPHRASE) return process.env.ONAIR_BRIDGE_PASSPHRASE;
    const a = await askHidden("Passphrase for the feed key file: ");
    if (confirm) {
      const b = await askHidden("Same passphrase again: ");
      if (a !== b) throw new Error("the two passphrases differ");
    }
    return a;
  };
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      store: { type: "string" },
      game: { type: "string" },
      relay: { type: "string" },
      "lichess-user": { type: "string" },
      "rl-player": { type: "string" },
      "ui-port": { type: "string" },
      "no-ui": { type: "boolean" },
      "enable-cs2": { type: "boolean" },
      replay: { type: "boolean" },
      "feed-key": { type: "string" },
    },
  });
  const dir = dataDir();
  const cfg = loadConfig(dir);
  const log = consoleLog();

  switch (cmd) {
    case "keygen": {
      const store = (values.store as BridgeConfig["store"] | undefined) ?? cfg.store;
      const existed = Vault.exists(dir, null) || Vault.readPublicKey(dir) !== null;
      const v = await Vault.open({ dir, store, create: true, passphrase: passphrase(!existed) });
      if (values.store) saveConfig(dir, { store });
      console.log(existed ? "A feed key already exists on this computer:" : `New feed key made and kept in ${v.backend === "keychain" ? "the OS keychain" : "an encrypted file"}.`);
      console.log(`\n  ${v.key.publicKeyBase58}\n  fingerprint ${fingerprint(v.key.publicKeyBase58)}\n`);
      console.log("Paste it into Onair Studio > Connect your game, then post your bond.");
      return 0;
    }
    case "pubkey": {
      const pk = Vault.readPublicKey(dir);
      if (!pk) {
        console.error("No feed key yet. Run: node src/cli.ts keygen");
        return 1;
      }
      console.log(pk);
      return 0;
    }
    case "lichess-token": {
      const v = await Vault.open({ dir, store: cfg.store, passphrase: passphrase(false) });
      const t = (process.env.LICHESS_TOKEN ?? (await askHidden("Lichess personal API token (lip_...): "))).trim();
      if (!/^lip_[A-Za-z0-9]{8,}$/.test(t)) throw new Error("that does not look like a Lichess personal API token (lip_...)");
      v.setLichessToken(t);
      console.log("Saved. The Bridge only reads with it.");
      return 0;
    }
    case "verify": {
      const file = positionals[0];
      if (!file) throw new Error("verify needs a session file");
      const r = verifySession(file, { replay: values.replay, expectedFeedKey: values["feed-key"] });
      console.log(`${r.ok ? "OK" : "FAILED"}: ${r.events} signed events, ${r.settles} settles, ${r.raw} raw records${r.replayed !== undefined ? `, ${r.replayed} events re-derived, ${r.rejudged} settles re-judged` : ""}`);
      if (r.header) console.log(`feed key ${r.header.feedKey}, session ${r.header.sessionId}, ${r.header.game}`);
      for (const e of r.errors.slice(0, 50)) console.log(`  - ${e}`);
      return r.ok ? 0 : 2;
    }
    case "cs2-cfg": {
      const token = cfg.cs2.authToken ?? newGsiToken();
      if (!cfg.cs2.authToken) saveConfig(dir, { cs2: { ...cfg.cs2, authToken: token } });
      process.stdout.write(gsiConfigFile(cfg.cs2.port, token));
      return 0;
    }
    case "run": {
      if (values.game) {
        if (!GAMES.includes(values.game as GameId)) throw new Error(`--game must be one of ${GAMES.join(", ")}`);
        cfg.game = values.game as GameId;
      }
      if (values.relay !== undefined) cfg.relayUrl = values.relay;
      if (values["lichess-user"]) cfg.lichess.username = values["lichess-user"];
      if (values["rl-player"]) cfg.rocketLeague.playerName = values["rl-player"];
      if (values["ui-port"]) cfg.uiPort = Number(values["ui-port"]);
      if (values["no-ui"]) cfg.ui = false;
      if (values["enable-cs2"]) cfg.cs2.enabled = true;
      if (cfg.game === "cs2" && !cfg.cs2.authToken) throw new Error("run `node src/cli.ts cs2-cfg` first to make the CS2 cfg file and its token");
      const bad = validateConfig(cfg);
      if (bad) throw new Error(bad);
      const v = await Vault.open({ dir, store: cfg.store, passphrase: passphrase(false) });
      if (cfg.game === "lichess" && !v.lichessToken && !cfg.lichess.username) throw new Error("no Lichess token yet: run `node src/cli.ts lichess-token` (or pass --lichess-user for public mode)");
      const app = await startApp({ dir, config: cfg, secrets: { key: v.key, backend: v.backend, lichessToken: v.lichessToken, saveLichessToken: (t) => v.setLichessToken(t) }, log });
      log(`[bridge] recording to ${app.sessionFile}`);
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        log("[bridge] stopping");
        await app.stop();
        log(`[bridge] stopped; verify with: node src/cli.ts verify ${app.sessionFile} --replay`);
        process.exit(0);
      };
      process.on("SIGINT", () => void stop());
      process.on("SIGTERM", () => void stop());
      return await new Promise<number>(() => undefined);
    }
    default:
      console.log(HELP);
      return cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  },
);
