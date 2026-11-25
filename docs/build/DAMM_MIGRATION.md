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
- `bindMigratedDammVaultIx(read, { signer, coin, extraConfigs? })` builds the bind instruction for a graduated coin, or says why not (`not-migrated`, `not-found`, `bound`). Permissionless since R3-6.
  When the migrated pool sits under the config the program's table names for the coin's fee option, it is `bind_damm_vault` (the program derives the vault from the DBC config's migration fee option and
  accepts no other). When DBC migrated the coin under any other DAMM v2 config (a DBC build that does not pin the config address, or a table entry that is wrong), it is the R4 fallback
  `bind_damm_vault_from_pool` (below).

A keeper pass: for each coin whose `damm_base_vault` is unset, call `bindMigratedDammVaultIx`; send the instruction when it has one. `services/indexer/src/keeper/damm.ts` does the same with the
`OnairClient`: the table derivation and the DBC `migration_damm_v2` transaction must agree; a pool that only the transaction names is bound through the fallback with the DAMM config found in that
transaction (the account that derives exactly the migrated pool).

## The fallback: `bind_damm_vault_from_pool` (R4, NF-C)

Accounts `coin (mut), damm_config, damm_pool, damm_vault, damm_pool_authority, signer`; permissionless, idempotent, never re-points a bound coin. The program checks, with no trusted key:

1. `damm_config` is owned by DAMM v2, carries the Config discriminator, and its `pool_creator_authority` is DBC's pool authority (so only DBC's own migration could create a pool under it; nobody can make a decoy
   pool for the coin under such a config);
2. `damm_pool` is the PDA `["pool", config, max(base, quote), min(base, quote)]`, owned by DAMM v2, with the Pool discriminator, naming the coin's base and quote mint;
3. `damm_vault` is that pool's token vault for the base mint and equals the derived `["token_vault", base_mint, pool]`.

Errors: `DammPoolNotMigrated` (any of 1 or 2 fails), `DammVaultBound` (the coin is bound to a different vault already), `BadDammAccount` (the vault is not the pool's). The DAMM v2 Config and Pool byte offsets it reads are
pinned by the real-program test (`tests/litesvm/tests/fin_damm.rs`). The `damm_pool_authority` account is the DAMM v2 `["pool_authority"]` PDA, as for `bind_damm_vault`.

## Test setup facts (LiteSVM)

- The DAMM `Config` is installed with `set_account` at its fixed address, data built by hand from cp_amm's `Config` layout (documented in
  `damm_config_bytes` and pinned: the same bytes must equal what cp_amm's own `create_config` writes).
- DBC "flash rents" the DAMM account rent from its pool authority PDA, so that PDA needs SOL (on a real cluster it has some).
- `tests/litesvm/tests/fin_dbc.rs` writes `packages/onair-sdk/test/vectors/dbc_golden.json` (real swaps across pool shapes) and
  `UPDATE_DAMM_FIXTURE=1` records `damm_migrated.json` (a real migration) for the SDK tests.
