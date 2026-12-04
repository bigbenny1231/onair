# Devnet

Devnet only. Nothing here may ever hold mainnet funds.

## Files

- `pubkeys.json`: public addresses of the devnet deploy wallet and the 7 program IDs.
- `keys.enc`: the matching keypairs (deployer + 7 program keys), encrypted inside GitHub Actions with the
  `DEVNET_KEY_PASSPHRASE` repo secret (AES-256-CBC, PBKDF2 with 600k iterations). Only workflows decrypt it.
- `deployed.json`: written by `devnet-deploy` (program id and sha256 of each deployed `.so`).
- `ops-keys.enc`, `ops-keys-vault-<name>.enc`, `ops-keys-demo.enc`: the operational keys made by `devnet-bootstrap`, in
  SEPARATE archives each under its own passphrase (`scripts/chain/ops-keys.sh`, same cipher): `ops-keys.enc` holds the service
  keys (keeper, verdict key, house authority, house feed key, settler, screening key, fee recipients, DBC config accounts) under
  `DEVNET_KEY_PASSPHRASE`; one `ops-keys-vault-oracle|sentinel|tempo|herald.enc` per vault under `DEVNET_VAULT_PASSPHRASE_ORACLE|SENTINEL|TEMPO|HERALD`
  (create those four repo or environment secrets, all different from each other and from `DEVNET_KEY_PASSPHRASE`); the demo creator's
  keys under `DEVNET_DEMO_PASSPHRASE` when `--demo-creator` is used. One leaked passphrase exposes one group, not all 19+ signers.
- `bootstrap.json`: public addresses of everything `devnet-bootstrap` created (config accounts, house creator and
  streams, vaults, allowances, DBC configs, operational key addresses). Safe to read and to commit.
- `devnet-keys`, `devnet-deploy`, `devnet-bootstrap`: run by hand only, from `main` (GitHub > Actions > the workflow >
  Run workflow, branch `main`). A push or a merge never runs them, so merging into `main` deploys nothing and spends nothing.
  Each job refuses to run from any other branch, and the `devnet` environment (Deployment branches: `main` only, required
  reviewer) holds the secrets. Results (`deployed.json`, `bootstrap.json`, the encrypted key archives) are committed back to `main`.
  `request-keys` is a leftover marker from the one-time key run; it no longer triggers anything.
- `devnet-authority` (manual, never on a push): hands the upgrade authority to a multisig, see "Upgrade authority" below.

## Workflow ordering (off-chain round 2)

`devnet-keys`, `devnet-deploy`, `devnet-bootstrap` and `devnet-authority` never run at the same time: each starts with `scripts/ci/wait-devnet-chain.sh`, which waits only for unfinished runs (in progress, queued,
waiting, pending, requested) of the OTHER chain workflows with a smaller run id, so simultaneous starts cannot deadlock and queued runs count. When `gh` cannot answer, the run counts as busy and fails after
`WAIT_MINUTES`; without `GITHUB_RUN_ID` it fails. A stuck older run (for example one waiting for an environment reviewer) holds the newer ones until it is approved or cancelled.

The proof worker's payer (frame-proof fees, `PROOF_PAYER_KEYPAIR`) is not funded by the bootstrap; fund its address by hand, sized to `PROOF_PAYER_DAILY_LAMPORTS` (default 0.5 SOL a day, deploy/README.md).

## Order

1. **Fund the deployer.** Send devnet SOL to the `deployer` address in `pubkeys.json`
   (https://faucet.solana.com, or any devnet SOL you hold). Needs from the owner: the SOL.
   For the current build (7 `.so` files, 4.83 MB, at the default 100% `--max-len`, no headroom): about 33.7 SOL of program rent that stays locked, plus the
   upload buffer of the program being deployed, refunded right after (the largest, `onair_calls`, needs about 13.3 SOL in the wallet at once), and about 4.4 SOL for the
   bootstrap (2.2 SOL funds the operational keys, 2 SOL reserve for account rent, DBC configs and fees, 0.15 SOL for the five house-bond funder wallets).
   Plan on about 38 SOL in total (46 with the optional `--real-pool`, 8.1 SOL more). It does not have to arrive at once: `devnet-deploy` deploys
   every program the wallet can pay for, skips the rest with a note, and on the next run skips what is already on chain, so run it after each
   faucet round. `node scripts/chain/devnet-budget.mjs target/deploy` prints the exact rent for your build. The repo variable
   `DEVNET_PROGRAM_HEADROOM_PCT` (default 100) adds `--max-len` headroom; it is not needed, because an upgrade to a bigger build extends the
   program first and pays only the extra rent then. The repo variable `DEVNET_FUND_SOL` raises the operational keys' funding (keeper and settler
   default to 0.5 SOL each, enough for many thousands of transactions; top them up any time). The bootstrap checks
   its own need and says what is missing. The faucet hands out a few SOL per request, so this may take several.
2. **Rotate the program ids and rebuild.** Already applied on this branch (`node scripts/chain/rotate-ids.mjs --check` exits 0; run the script again only if `pubkeys.json` changes). The script, run on the branch that is going to
   deploy (it rewrites every old Onair id to the one in `pubkeys.json`, regenerates the fixtures that embed ids as
   bytes, and is idempotent; `--check` lists what is left). Commit the result and merge it. The programs get rebuilt by
   `devnet-deploy` itself (`declare_id!` is compiled in), and its test step runs every program test at the new ids;
   `scripts/chain/check-ids.sh` fails the run first if anything was missed. Needs from the owner: merge the rotation
   PR into `main`.
3. **Deploy.** Run `devnet-deploy` by hand from `main` (Actions > devnet-deploy > Run workflow). Builds, tests, deploys the 7 programs with the
   deployer as upgrade authority and commits `devnet/deployed.json`. Needs from the owner: the Run workflow tap, and approval of
   the `devnet` environment if reviewers are required.
4. **Bootstrap.** Run `devnet-bootstrap` by hand from `main` (Actions > devnet-bootstrap > Run workflow). `devnet-bootstrap` checks the ids, checks
   the 7 programs are on devnet with the deployer as upgrade authority, then runs
   `services/indexer/src/devnet/bootstrap-devnet.ts`: funds the operational keys from the deployer, initializes core
   (config, mode vaults, pass mint), proof (config, escrows), calls (config, treasuries), the house creator and its
   three streams (botball, engine-room, hilo), the quorum registry and the four Play vaults with the Oracle and Tempo
   allowances, the two Meteora DBC configs and the coins config. It commits `devnet/ops-keys.enc` and
   `devnet/bootstrap.json`. Safe to run again after a failure: existing accounts are skipped and existing keys are
   reused. It does not seed demo data (PTS in the vaults, the house market, perp and coin, a demo creator) unless asked:
   the `seed_markets` input (`--seed-markets`, off by default) deposits Play points into the Oracle (2,000) and Tempo (1,500) vaults up to
   their allowance caps (creator markets and perp opens draw on them), opens one house market on the botball stream ("Blue leads the Botball
   match when this market closes", app id s8, 5 days, 1,000 PTS from the Oracle vault; the house runner writes its verdict from Botball by
   the rule recorded with it in `bootstrap.json`, `seeded.market.rule`) with its BOTS-SWEEP perp, and stakes three throwaway Play resolvers with 10,000 PTS each
   (`resolver-play-0..2`, in `ops-keys.enc`) so review and dispute panels can be drawn. About 1.5 SOL from the deployer on a first run (the
   33,500 points come from throwaway wallets' daily claims, about 0.03 SOL per 1,000), nothing on a re-run (every step checks the chain first).
   The market and perp are skipped, and the run says so, when pm-AMM or Metaplex token metadata is not deployed on devnet. The seeded resolvers
   do not vote by themselves: a panel can now be drawn, but its votes come only from someone voting with their keys.
   Needs from the owner: the Run workflow tap, the `devnet` environment approval and the four `DEVNET_VAULT_PASSPHRASE_*` secrets (see Files).
   Optional repo variables: `DEVNET_RPC_URL` (a private devnet RPC; the run refuses anything that is not devnet by genesis hash),
   `DEVNET_FEE_RECIPIENTS` (three comma separated addresses, default: three generated keys), `DEVNET_ALLOWANCE_PTS` (JSON, the allowance
   caps in PTS: Oracle to markets 2000, Tempo to perps 1500 by default; they are set once at init, later changes are a quorum proposal)
   and `DEVNET_FUND_SOL` (JSON, SOL per operational key, e.g. `{"keeper":3}`). The coins screening key is its own key
   (`screening.json`), not the keeper's. The demo creator (`--demo-creator`) is three resumable steps (claim, bond, stream), so a
   run that failed in between is finished by the next one. `--real-pool` (off by default; it spends devnet SOL, about 8.1 SOL with the
   defaults: 10 resolvers x (0.5 stake + 0.1 rent and fees) + 2 for the house's Real bond + 0.1 for the deployer's fees) stakes the Real resolver pool with 10 generated resolver keys at 0.5 SOL each (`resolver-real-0..9`, written to the same
   ops key directory, mode 600) and posts the house's Real bond (2 wSOL), so Real mode can be tried without manual steps; each step is
   skipped once done. Run it only once the deployer holds the SOL; with less, the run stops at the first step it cannot fund (the resolvers come first, the house bond last) and the next run resumes there.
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

## Service wallet SOL (devnet-topup)

`devnet-topup` runs every 6 hours (and by hand) from `main`: a few devnet airdrops to the deployer, then
`services/indexer/src/devnet/top-up.ts`, which tops up, highest priority first and each as far as the deployer's balance above its 3 SOL
reserve allows, the keeper (`KEEPER_TARGET_SOL`, default 10), settler (1), screening key (0.5), verdict key (0.5) and the Play fee faucet (6;
its address is recorded in `indexer.json` by `indexer-deploy`). `indexer-deploy` runs the same top-up after every deploy. A wallet left
below its target shows as a warning and in the run summary: fund the deployer at https://faucet.solana.com.

## Upgrade authority (mainnet gate, P5-11)

The deployer is a hot key held by CI and is the upgrade authority of all 7 programs, which is fine for devnet and not for mainnet:
whoever holds it can replace any program. Checklist, in this order:

1. `devnet-bootstrap` has run (init is gated on the upgrade authority, so the deployer must still hold it until then).
2. Create the multisig (for example a Squads vault) with its members on hardware wallets; note its address. Default is OFF: nothing is
   handed over unless you do the next steps.
3. Actions > `devnet-authority` > Run workflow with `new_authority` = the multisig address (or set the repo variable
   `DEVNET_UPGRADE_AUTHORITY`) and `execute` unticked. It prints the 7 programs and who holds each, and refuses on a bad address, an
   address that is a program or the System program, the current authority, a program held by anyone else, or no bootstrap.
4. Run it again with `execute` ticked. It transfers all 7 (`solana program set-upgrade-authority --skip-new-upgrade-authority-signer-check`)
   and then re-reads every program from the chain: any program not naming the new authority fails the run.
5. Verify by hand: `solana program show <id> --output json | node scripts/chain/program-authority.mjs` prints the multisig for each id.
6. From now on an upgrade is a multisig proposal (write buffer with the deployer-less flow, set the buffer authority to the multisig,
   `solana program deploy --buffer <b> --upgrade-authority <multisig>` signed by it); `devnet-deploy` can no longer upgrade.

The handover is one way. Test it first on a local validator: `scripts/chain/test-set-authority.sh` (Docker and a built `.so`; throwaway keys).

Re-running a step is safe (the deploy upgrades in place, the bootstrap skips what exists). `devnet-keys` and the
`ops-keys.enc` history guard refuse to mint new keys if the encrypted file was ever deleted.

Local check of the bootstrap code against a validator: `cd services/indexer && npm run test:e2e:devnet`
(Docker, `target/deploy/*.so`). Its `--allow-local-test` flag, which skips the devnet guard, only works for a
127.0.0.1 RPC.
