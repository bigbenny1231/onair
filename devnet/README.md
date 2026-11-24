# Devnet

Devnet only. Nothing here may ever hold mainnet funds.

## Files

- `pubkeys.json`: public addresses of the devnet deploy wallet and the 7 program IDs.
- `keys.enc`: the matching keypairs (deployer + 7 program keys), encrypted inside GitHub Actions with the
  `DEVNET_KEY_PASSPHRASE` repo secret (AES-256-CBC, PBKDF2 with 600k iterations). Only workflows decrypt it.
- `deployed.json`: written by `devnet-deploy` (program id and sha256 of each deployed `.so`).
- `ops-keys.enc`: the operational keys made by `devnet-bootstrap` (keeper, verdict key, house authority, house feed
  key, settler, fee recipients, quorum vault signers, DBC config accounts), same cipher and passphrase.
- `bootstrap.json`: public addresses of everything `devnet-bootstrap` created (config accounts, house creator and
  streams, vaults, allowances, DBC configs, operational key addresses). Safe to read and to commit.
- `request-keys`, `request-deploy`, `request-bootstrap`: changing one of these on `build/onair-v1` runs the matching
  workflow once (`devnet-keys`, `devnet-deploy`, `devnet-bootstrap`). Bump the file by writing a new timestamp in it.

## Order

1. **Fund the deployer.** Send devnet SOL to the `deployer` address in `pubkeys.json`
   (https://faucet.solana.com, or any devnet SOL you hold). Needs from the owner: the SOL.
   About 38 SOL of program rent (the 7 `.so` files at 1.25x headroom total about 5.4 MB), about 6 SOL more while
   the largest upload buffer is open (refunded), and about 8 SOL for the bootstrap (5 SOL funds the operational
   keys, the rest is account rent and a reserve). Plan on 55 SOL in the wallet before step 3; the bootstrap checks
   its own need and says what is missing. The faucet hands out a few SOL per request, so this may take several.
2. **Rotate the program ids and rebuild.** Run `node scripts/chain/rotate-ids.mjs` on the branch that is going to
   deploy (it rewrites every old Onair id to the one in `pubkeys.json`, regenerates the fixtures that embed ids as
   bytes, and is idempotent; `--check` lists what is left). Commit the result and merge it. The programs get rebuilt by
   `devnet-deploy` itself (`declare_id!` is compiled in), and its test step runs every program test at the new ids;
   `scripts/chain/check-ids.sh` fails the run first if anything was missed. Needs from the owner: merge the rotation
   PR into `build/onair-v1`.
3. **Deploy.** Change `devnet/request-deploy` on `build/onair-v1`. Builds, tests, deploys the 7 programs with the
   deployer as upgrade authority and commits `devnet/deployed.json`. Needs from the owner: the push, and approval of
   the `devnet` environment if reviewers are required.
4. **Bootstrap.** Change `devnet/request-bootstrap` on `build/onair-v1`. `devnet-bootstrap` checks the ids, checks
   the 7 programs are on devnet with the deployer as upgrade authority, then runs
   `services/indexer/src/devnet/bootstrap-devnet.ts`: funds the operational keys from the deployer, initializes core
   (config, mode vaults, pass mint), proof (config, escrows), calls (config, treasuries), the house creator and its
   three streams (botball, engine-room, hilo), the quorum registry and the four Play vaults with the Oracle and Tempo
   allowances, the two Meteora DBC configs and the coins config. It commits `devnet/ops-keys.enc` and
   `devnet/bootstrap.json`. Safe to run again after a failure: existing accounts are skipped and existing keys are
   reused. It does not seed demo data (PTS in the vaults, the house market, perp and coin, a demo creator).
   Needs from the owner: the push, and the `devnet` environment approval. Optional repo variable `DEVNET_RPC_URL`
   (a private devnet RPC; the run refuses anything that is not devnet by genesis hash).
5. **Put the operational keys on the server.** Decrypt `devnet/ops-keys.enc` on your own machine and copy the files to
   the servers, never into the repo or a chat:

   ```
   read -s PASS && export PASS
   mkdir -m 700 ops && openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:PASS -in devnet/ops-keys.enc | tar -x -C ops
   ```

   Mapping (file in `ops/`, then the service setting, as in `scripts/dev/fullstack.sh`):
   `keeper.json` keeper (`KEEPER_KEYPAIR`, house-runner `HOUSE_KEEPER_KEYPAIR`, proof-worker `PROOF_PAYER_KEYPAIR`),
   `settler.json` (`SETTLER_KEYPAIR`), `house.json` (house authority; its address is `HOUSE_AUTHORITY`),
   `houseFeed.json` (first 32 bytes as hex into the file `HOUSE_FEED_KEY_FILE` points at), `verdict.json` (the
   verdict key, which signs verdicts), `vault_<name>_<n>.json` (quorum signers, keep offline unless a
   service signs for the vault). Stream addresses for `HOUSE_STREAMS` are in `devnet/bootstrap.json`
   (`houseStreams`). Delete the plaintext when done. Needs from the owner: the passphrase, and a place on the servers
   for the files (mode 600).

Re-running a step is safe (the deploy upgrades in place, the bootstrap skips what exists). `devnet-keys` and the
`ops-keys.enc` history guard refuse to mint new keys if the encrypted file was ever deleted.

Local check of the bootstrap code against a validator: `cd services/indexer && npm run test:e2e:devnet`
(Docker, `target/deploy/*.so`). Its `--allow-local-test` flag, which skips the devnet guard, only works for a
127.0.0.1 RPC.
