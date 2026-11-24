# Devnet keys

Devnet only. Nothing here may ever hold mainnet funds.

- `pubkeys.json`: public addresses of the devnet deploy wallet and the 7 program IDs.
- `keys.enc`: the matching keypairs, encrypted inside GitHub Actions with the `DEVNET_KEY_PASSPHRASE`
  repo secret (AES-256-CBC, PBKDF2 with 600k iterations). Only workflows decrypt it.
- `request-keys`: changing this file on `build/onair-v1` runs `.github/workflows/devnet-keys.yml` once.
  It refuses to run when `keys.enc` already exists.

Fund the deploy wallet at https://faucet.solana.com (devnet).
