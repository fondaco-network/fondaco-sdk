# packages/connector — `@fondaco/connector`

A thin library over the Midnight dApp connector API 4.0.1, the interface browser wallets
such as Lace and Gero expose under `window.midnight`. The swap page and the wallet SDK use
it to find wallets, connect, read addresses and balances, and ask the wallet to balance a
transaction, make an intent or submit. Differences between wallets live in one table of
profiles.

## What it offers

| Export | Does |
|---|---|
| `detectWallets`, `connect` | Finds injected wallets and connects to one on the expected network |
| `shieldedAddress`, `unshieldedHex`, `splitShieldedAddress` | Addresses in the forms the relay uses (hex, `coinPublicKey:encryptionPublicKey`) |
| `shieldedBalance`, `unshieldedBalance`, `dustBalance` | Balances, including the DUST that pays fees |
| `balanceOffer` | `balanceSealedTransaction` on a solver's leg (`payFees` true or false) |
| `makeIntent` | A user offer (`makeIntent` with `intentId: 'random'`, `payFees: false`) |
| `submit`, `offerTxHex` | Submission and offer-file unwrapping |
| `PROFILES`, `profileOf` | Per-wallet behaviour, filled in from the regression page's runs |
| `mapError`, `SwapWalletError` | Wallet errors mapped to failure classes (`wallet_rejected`, `insufficient_funds`, `no_dust`, `proof_failed`, …) |

## Files

| File | What |
|---|---|
| `src/index.ts` | The library |
| `src/dapp-connector-api.ts` | The 4.0.1 type declarations, vendored (Apache-2.0, attributed) so the package has no npm dependency for a types-only contract |
