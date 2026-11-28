# Fondaco SDK

TypeScript libraries for integrating with [Fondaco](https://fondaco.network), a
request-for-quote network on Midnight: a wallet asks for a price, solvers compete with
signed, binding quotes, and the trade settles on chain in one transaction. These are the
packages a wallet, an app or a solver builds on, with runnable quickstarts that need
nothing but this repository.

**Status: pre-1.0.** The packages are not on npm yet; use them from a checkout. Their
interfaces may still change before 1.0.

## Start here

```bash
npm ci && npm run build
```

```bash
node examples/wallet-quickstart/quickstart.mjs
```

```bash
npm run fondaco-solver -- gate-check
```

The first swaps through an in-process demo relay with the SDK's real checks on; the second
runs a solver in dry run on 50 requests and prints the admission checks of the solver
programme. Neither needs a relay, a chain, an account or test tokens: see
[What is mocked](docs/devex/what-is-mocked.md).

| You are building | Start with |
|---|---|
| A wallet or an app that offers swaps | [Wallet quickstart](examples/wallet-quickstart/README.md), then [`@fondaco/wallet-sdk`](packages/wallet-sdk/README.md) and the [integration guide](docs/wallet-sdk.md) |
| A solver (market maker) | [Solver quickstart](examples/solver-quickstart/README.md), then [`@fondaco/solver-sdk`](packages/solver-sdk/README.md) and the [solver programme](docs/solver-programme.md) |
| The swap on your page, no code | [Embed in 5 minutes](docs/devex/embed-in-5-minutes.md) |
| An agent that integrates | [`llms.txt`](llms.txt) and the agent skills in [skills/](skills/) |

## Packages

| Package | What | Runs in |
|---|---|---|
| [`@fondaco/wallet-sdk`](packages/wallet-sdk/README.md) | `SwapClient`: quote every solver, accept the best, the wallet's part, follow the fill, check the relay's signed receipt; privacy levels; demo mode | Browsers, Node |
| [`@fondaco/connector`](packages/connector/README.md) | Midnight dApp connector API 4: finding and connecting wallets, wallet profiles, error mapping | Browsers |
| [`@fondaco/solver-sdk`](packages/solver-sdk/README.md) | The relay client, signed quotes and ladders, legs, DUST sponsorship, jobs, inventory; `MockRelay` and the `fondaco-solver` CLI | Node |
| [`@fondaco/protocol`](packages/protocol/README.md) | Wire formats: MIP-0005 offer files, the RFQ envelope (signed quotes, ladders, the relay's attestation), fill receipts, relay messages | Browsers (subpaths), Node |
| [`@fondaco/ledger-kit`](packages/ledger-kit/README.md) | The Midnight ledger-9 WASM put to work: wallets, transaction shapes, the leg check, provers, the indexer client | Node |
| [`@fondaco/devnet`](packages/devnet/README.md) | A local single-node chain on the ledger WASM, for development and tests | Node |

The signed objects follow the [RFQ envelope](docs/mip-draft-rfq-envelope.md), a draft
Midnight Improvement Proposal; [schemas/test-vectors](schemas/README.md) holds the vectors
every implementation must match.

## Developing

Node 22.12 or later, and Python 3 for the solver quickstart.

```bash
npm test
```

```bash
npm run quickstart
```

`npm test` builds every package and runs its tests (about two minutes: some start a devnet
in process). `npm run quickstart` runs both quickstarts headless, as CI does.

Development happens in Fondaco's main repository, and this repository is updated from it.
Issues and pull requests are welcome here and are carried over.

## License

MIT, see [LICENSE](LICENSE). `@fondaco/connector` vendors type declarations of Midnight's
dApp connector API under the Apache License 2.0: see its
[third-party notices](packages/connector/THIRD_PARTY_NOTICES.md).
