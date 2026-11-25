# A graduated coin on Meteora DAMM v2: finding its pool and base vault

When a Show Coin's DBC curve fills, DBC `migration_damm_v2` moves the liquidity into a Meteora DAMM v2 pool. Three things in onair_coins depend on
where that pool is: `claim_position_fee` (the partner position NFT is owned by Onair's fee-claimer PDA), `bind_damm_vault` (the pool's base-token
vault stops counting as circulating supply, so vote floors are right), and the SDK quote (a migrated pool no longer swaps on DBC).

Everything below is exercised on the REAL programs in LiteSVM by `tests/litesvm/tests/fin_damm.rs` (dynamic_bonding_curve.so and cp_amm.so, pinned
commits in `scripts/chain/build-test-programs.sh`).

## Derivation (no chain read needed to compute it)

DBC passes the coin's base mint as DAMM token A and the quote mint as token B, under the DAMM `Config` it gets as its first remaining account.
That config is the DBC SDK's fixed one for the pool config's `migration_fee_option` (`DAMM_V2_MIGRATION_FEE_ADDRESS` of
@meteora-ag/dynamic-bonding-curve-sdk 2.0.0; Onair's DBC configs use option 2, FixedBps100):

| what | derivation |
| --- | --- |
| DAMM config | `DAMM_V2_MIGRATION_FEE_CONFIGS[poolConfig.migrationFeeOption]` (option 2 = `Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp`) |
| DAMM pool | `PDA(["pool", config, max(base, quote), min(base, quote)], DAMM)`, the two mints sorted by their bytes |
| token A vault (base) | `PDA(["token_vault", baseMint, pool], DAMM)`: this is what `bind_damm_vault` takes |
| token B vault (quote) | `PDA(["token_vault", quoteMint, pool], DAMM)` |
| partner position | the position whose NFT token account (`PDA(["position_nft_account", nftMint])`) is owned by the fee-claimer PDA; DBC makes two positions and sets the NFT owners to the partner (the fee claimer) and the pool creator |

The DBC program checks the DAMM config by content only (fee, price range, timestamp activation, `pool_creator_authority` = DBC's pool authority), not
by address, so a cluster may use its own config: `dammMigrated({ dammConfig })` / `extraConfigs` take it.

## SDK (`packages/onair-sdk/src/damm.ts`)

- `dammMigrated({ baseMint, quoteMint, migrationFeeOption | dammConfig })` gives `{ config, pool, baseVault, quoteVault }`.
- `resolveMigratedDamm(read, { coin, extraConfigs? })` reads the coin, its DBC pool and config, and the DAMM pool account, and answers `not-migrated`,
  `bound` (already bound), `not-found` (no candidate config has a DAMM pool that names the coin's mints and the derived vault) or `ok`.
  It never names a vault it has not checked: the DAMM pool account must be owned by DAMM and carry the derived mints and vaults.
- `bindMigratedDammVaultIx(read, { signer, coin })` builds `bind_damm_vault` for a graduated coin (permissionless since R3-6: the program derives the vault from the DBC config's migration fee option and accepts no other), or says why not.

A keeper pass: for each coin whose `damm_base_vault` is unset, call `bindMigratedDammVaultIx`; send the instruction when it has one.

## Test setup facts (LiteSVM)

- The DAMM `Config` is installed with `set_account` at its fixed address, data built by hand from cp_amm's `Config` layout (documented in
  `damm_config_bytes` and pinned: the same bytes must equal what cp_amm's own `create_config` writes).
- DBC "flash rents" the DAMM account rent from its pool authority PDA, so that PDA needs SOL (on a real cluster it has some).
- `tests/litesvm/tests/fin_dbc.rs` writes `packages/onair-sdk/test/vectors/dbc_golden.json` (real swaps across pool shapes) and
  `UPDATE_DAMM_FIXTURE=1` records `damm_migrated.json` (a real migration) for the SDK tests.
