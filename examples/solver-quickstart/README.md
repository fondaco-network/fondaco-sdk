# Solver quickstart

A solver that prices in Python and lets `@fondaco/solver-sdk` do the rest: sign binding quotes,
check accepts, build legs, sponsor DUST. It runs against the SDK's in-process relay
(`MockRelay`), so it needs nothing but this repository's `npm ci && npm run build`: no
relay, no chain, no account.

| File | What |
|---|---|
| `pricer.py` | The pricing webhook, standard library only: the relay's mid less a spread, integer math |
| `solver.ts` | The TypeScript shell (about 40 lines): `MockRelay` in dry run, `RelayClient`, `serveQuotes` with `webhookPricer`, then the admission checks |

## Run it

In one terminal, the pricer:

```bash
python3 examples/solver-quickstart/pricer.py
```

In another, the solver:

```bash
node --experimental-strip-types examples/solver-quickstart/solver.ts
```

It quotes 50 requests (buys and sells) and prints the checks the programme's admission
gate runs ([docs/solver-programme.md](../../docs/solver-programme.md)):

```text
quote rq-mock-…-18: 39.784080 in 7 ms
quote rq-mock-…-19: 198.920400 in 7 ms
…
Admission gate for quickstart (docs/solver-programme.md):
  [ -- ] KYB of the operating entity approved, its legal name screened clear: recorded by the operator from your documents
  [ -- ] bond ≥ 10,000 USDM: a deposit to the published escrow, recorded by the operator
  [ -- ] dry run ≥ 48 h: cannot be simulated: the relay counts it from your first dry-run connection
  [PASS] ≥ 50 dry-run quotes: 50 valid quotes to 50 requests
  [PASS] p95 response ≤ 300 ms: p50 7 ms, p95 11 ms (on loopback: the relay adds your network's round trip)
  [PASS] no bad signatures: 0 bad signatures
  would-win: 50 of 50 requests (dry run: quotes never win)
Every check the mock can run passes. The rest is the operator’s, and 48 h of dry run on the relay.
```

The webhook's answer is capped: the SDK signs no more than the relay's mid plus 2 %
(`midBound`). Make `pricer.py` answer ten times the mid and every quote is withheld,
which is the point.

## Fills, not only quotes

A dry-run solver only quotes. To see your prices filled, with legs built, checked by a
wallet, sponsored and settled, run the same webhook through `fondaco-solver dev`, which starts a
devnet in-process (the ledger WASM, mock proofs):

```bash
node packages/solver-sdk/dist/src/cli.js dev --webhook http://127.0.0.1:8080/price --requests 5
```

```text
#1   request  2.000000 USDM → NIGHT to 1 solver (rq-mock-…)
#1   quote    dev-solver: 39.784080 NIGHT by solver_offer, 6 ms
#1   best     dev-solver
#1   accept   fl-mock-1 → dev-solver
#1   leg      proved in 1 ms (on chain)
#1   job      sponsor submitted
#1   FINALIZED fl-mock-1 tx af67f42b6e5433d0…
…
dev-solver: 5/5 quoted (p50 3 ms, p95 6 ms), 5 accepted, 5 finalized, 0 delivered, 0 fades, 0 failed
```

`--devnet http://localhost:7300` uses the devnet of `scripts/stack.sh` instead.

## Next

- `fondaco-solver keys` makes your quote key and prints the registration payload for the
  operator; `fondaco-solver relay --public-key <key>` runs the mock relay alone, for a solver
  written in another language that speaks the WebSocket protocol itself.
- The solver you register: the same shell with `MockRelay` replaced by the relay's URL,
  your token, and the relay's published key (`relayPublicKey`, required off loopback), and
  `serveRelay` with a `MakerSolver` instead of `serveQuotes`. See
  apps/solver and the [SDK reference](../../packages/solver-sdk/README.md).
