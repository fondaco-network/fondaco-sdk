# packages/devnet — a local Midnight chain

The Midnight ledger WASM run as a single-node chain, with an API shaped like the indexer's.
Everything the ledger checks is enforced exactly as on a node:
- Zswap balancing and DUST fees;
- signatures and binding;
- nullifier uniqueness, Merkle roots and TTLs.

What is simulated:
- consensus: one producer, final at inclusion;
- proofs: accepted in erased form; the wallets and solvers mock-prove for realistic sizes
  and fees, or prove for real with `PROVER=http`;
- minting: privileged outputs stand in for the test-token contract.

```bash
npm run devnet
```

Settings: `DEVNET_PORT` (7300), `DEVNET_HOST` (`127.0.0.1`), `BLOCK_MS`, `CELESTIA_BLOCK_MS`,
`NETWORK_ID`, `FAUCET_AMOUNT`, `DEVNET_ADMIN_KEY`. It listens on loopback unless
`DEVNET_HOST` says otherwise (`0.0.0.0` in a container other containers reach): its faucet
answers anyone, and its mint anyone with the admin key, whose default is public.

| Endpoint | Does |
|---|---|
| `GET /api/status` | Height, network, parameters, token types |
| `GET /api/blocks` | Blocks with ordered events, for wallet replay |
| `POST /api/tx`, `GET /api/tx/:id` | Submit (with a trial application, like a mempool); status by hash or any identifier |
| `POST /api/nullifiers`, `GET /api/utxos/:address` | Spent nullifiers; unshielded UTXOs |
| `POST /api/faucet/night`, `POST /api/faucet/shielded`, `POST /api/admin/mint` | Test funds |
| `POST /celestia` | A Celestia light-node JSON-RPC subset for the `mn-swap-v1` namespace |
| `GET /explorer`, `GET /explorer/tx/:id` | A block explorer |

The ledger-level tests of every transaction shape the project uses run on its in-memory
chain:

| Test | Covers |
|---|---|
| `test/mixed-swap.test.ts` | `solver_offer`: a NIGHT-for-USDM leg with fee outputs, the user's balancing, DUST sponsorship |
| `test/settlement-shapes.test.ts` | `user_offer`: user offers completed by a solver, the matcher's pairs and rings, sell-side balancing |
