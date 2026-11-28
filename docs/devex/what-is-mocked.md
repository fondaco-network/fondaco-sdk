# What is mocked

Demo mode runs a swap or a solver with `npm install` and nothing else. It keeps real
whatever an integration has to get right, and fakes what would need a network, tokens or
an account. Everything that passes in demo must pass on Preprod; what it fakes is listed
here, so nothing passes in demo by accident.

## Wallet and app side: `SwapClient({ mode: 'demo' })`

| Part | In demo mode |
|---|---|
| The RFQ envelope (quotes, attestation, digests) | **Real.** The demo relay builds them with `@fondaco/protocol` and signs with a fixed relay key (`DEMO_KEYS.relay`); the firm quote is signed by a demo solver key. |
| The client's checks | **Real and unchanged:** the attestation under the key the client holds, every quote's terms and signature, the best quote, the terms before the wallet signs, the leg before balancing, the receipt. A tampered demo response is refused as a real one is. |
| The fill receipt and the disclosure record | **Real.** Signed by the demo relay key; the compliant record is sealed and opens with the period key. |
| Fill states and their order | **Real names and order** (`accepted` → `offered` → … → `finalized`), from the relay's state machine. |
| Error statuses and messages | **The relay's own** (`SiRelayWeb.Refusals`): `paused`, `request declined`, `a quote was already accepted`, the 504 solver timeout, `privacy_unavailable` with its fields, `solver_fade`. |
| The relay's keys | **Fake.** Fixed and published: never pin `DEMO_KEYS` anywhere but demo mode. |
| Solvers | **Fake.** Two: `demo-rfq` (firm, `solver_offer`, 25 bps under the mid) and `demo-ladder` (indicative, `user_offer`, 45 bps). No competition, no reputation, no dry run. |
| Prices | **Fake.** A fixed reference mid (0.025 USDM per NIGHT); SNIGHT at NIGHT's. |
| The chain | **Fake.** `DemoChain` keeps balances and settles demo transactions all or nothing; no blocks, no nullifiers, no indexer. |
| Transactions and proofs | **Fake.** A demo transaction is JSON behind a prefix, in hex; "proving" is encoding it. A real wallet's transaction is taken as it is and never settled. |
| The leg check | **The same rule** (§10 of the MIP draft) over the demo leg (`demoCheckLeg`), not `checkSolverLeg`: a real leg is refused in demo mode. |
| DUST and fees | **Not modelled.** `DemoWallet` reports a DUST balance and pays nothing; sponsorship always succeeds. The fee amounts in quotes and receipts are computed as on the relay. |
| App keys and attribution | **Not checked.** Any app id is accepted, with or without a key. |
| Rate limits, the compliance gate, regions | **Not present**, except as the `declined` and `paused` scenarios. |
| Time | **Compressed** (a fill is final in about 3 s) unless `realtime: true` (about 35 s, as on Preprod). |
| The matcher | **Not present.** Limit offers rest in the demo book and never cross. |

## Solver side: `MockRelay` and `fondaco-solver`

| Part | Against `MockRelay` |
|---|---|
| The solver socket's frames | **Real:** `welcome`, `rfq.request`, `rfq.accept`, signed `job.dispatch`, `ack`, `error`, `pong`, `/api/v2/network` and `GET /jobs/:id`, as `apps/relay` sends them. |
| The checks of a quote | **Real, in the relay's order and words** (`Routing.Request`): form, terms, settlement, fees, binding period, `uses`, and the signature under a key registered for the solver. Ladders are checked too. |
| The accept's terms | **Real:** built as the relay builds them, so `acceptMismatch` sees what it will see. |
| Ranking | **Simplified:** the best live quote wins, ties to the earlier; a dry-run solver's best counts as would-win and is never accepted. |
| Fills | **Real on a devnet** (`fondaco-solver dev`, or `chain: { devnetUrl }`): the leg is checked with `checkSolverLeg`, balanced by a faucet-funded user, sponsored by the solver, settled on the ledger WASM with mock proofs. **Not read at all** without a chain: an `rfq.made` counts as delivered, and the outcome says `not checked on chain`. |
| `user_offer` fills, ladder jobs, matcher crosses | **Not dispatched.** |
| Sells in chain mode | **Quoted, not accepted** (the demo user cannot balance an unshielded deficit). |
| The admission gate | **The measurable part:** ≥ 50 dry-run quotes, p95 ≤ 300 ms (on loopback: add your network's round trip), no bad signatures. KYB, the bond and 48 h of dry run are the operator's and the relay's, and are reported as not simulated. |
| Reputation, penalties, limits, the quote budget, the kill switch | **Not present.** |
| Request flow | **Generated** (`steady`, `burst`, `quiet`) or replayed from a trace; real flow is not that regular. |
