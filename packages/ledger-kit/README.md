# packages/ledger-kit — `@fondaco/ledger-kit`

The Midnight ledger WASM put to work. It holds wallets built on ledger primitives, the
transaction shapes of every settlement path, the provers, and the client for the local
devnet. The devnet, the demo wallet and the solver SDK all build on it, so
every transaction in the system is built the same way.

The ledger is ledger 9 (`@midnightntwrk/ledger-v9` 1.0.1). The `@midnightntwrk` scope is the one wallet SDK 2.0
and Midnight.js 5 load, so a process holds one ledger WASM.

## Files

| File | What |
|---|---|
| `src/ledger.ts` | The ledger WASM (`L`), its types, and (de)serializing transactions |
| `src/shielded-wallet.ts` | Keys, the Zswap local state, spends and outputs, reverting a fill that did not land |
| `src/dust-wallet.ts` | NIGHT keys, DUST state, registration, DUST spends for fees |
| `src/runtime.ts` | `WalletRuntime`: a shielded and a DUST wallet kept in sync with a chain, checkpoints, an exclusive section for building transactions. On a network: the state saved between runs, a new wallet started from a snapshot of the trees, every block's roots checked. `dustTime()`: the time a DUST spend declares (the last block applied). `nightUtxos()` is the wallet's NIGHT; `unshieldedUtxos(token?)` its other unshielded tokens |
| `src/offers.ts` | Offer inspection of MIP-0005 offers (decode, offer id, the intents' TTL, well-formedness, imbalances) on the WASM; the Rust crate implements the same API for the relay |
| `src/leg-check.ts` | `checkSolverLeg`: what a client checks of a `solver_offer` leg before its wallet balances it (§10 of the MIP draft): a valid offer with its proofs, guaranteed section only, the quoted amount taken and nothing else, the user paid inside the leg, a live TTL |
| `src/cancel.ts` | Cancelling an offer by spending its inputs back (the only cancellation MIP-0006 has), paid with DUST; mock proving |
| `src/swap.ts` | `solver_offer`: a solver leg giving NIGHT for USDM with fee outputs, the user's balancing, DUST sponsorship; sealers (proven, or proof-erased on the devnet); NIGHT splits and unshielded payments (`payUnshielded`, any unshielded token), checked as a node checks a transaction's time to dismiss (`checkTimeToDismiss`) |
| `src/settle.ts` | `user_offer`: user offers (`makeIntent`), completion by a solver or the matcher (`completeLeg`), merging offers, segments |
| `src/prover.ts` | Sealers: proofs erased (mock) or proven on a proof server over HTTP |
| `src/devnet-client.ts` | `ChainClient`, what wallets need of a chain, and the devnet's implementation: blocks, transaction status, nullifiers, UTXOs, faucet. A network's is `IndexerChain` in `@fondaco/solver-sdk` |
| `src/graphql.ts` (`@fondaco/ledger-kit/graphql`) | The indexer's GraphQL over HTTP and WebSocket, for a public network; the URLs (Blockfrost's carry the project token) never appear in errors. A rate-limited query (HTTP 429) pauses every query of the client for `Retry-After`, or 1, 2, 4… s, and is retried. Its own entry point, which does not load the ledger WASM |
| `src/unshielded.ts` (`@fondaco/ledger-kit/unshielded`) | Unshielded outputs by address, each address followed live once asked for; shared by `apps/chain-view` and the solvers' `IndexerChain` |
| `src/tokens.ts` | The devnet's token types: USDM and NIGHT (`swapTokens`), and the test tokens derived the way the test-token contract derives them; `parseSiTokens`, the `SI_TOKENS` line (with kinds) the relay, chain view and solvers share |

The ledger-level tests of these shapes are in [packages/devnet/test](../../packages/devnet/README.md).
`test/graphql.test.ts`: the indexer client's 429 back-off, the 402 pause, and the retries
of a query the indexer fails to serve or that does not reach it, against a local server.
