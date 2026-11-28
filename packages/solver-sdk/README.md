# packages/solver-sdk — `@fondaco/solver-sdk`

Everything a solver needs to compete on the relay, and everything our own solvers use: a
third-party solver gets exactly what apps/solver gets (a
test enforces that our solver imports nothing else). Programme rules for solvers are in
[docs/solver-programme.md](../../docs/solver-programme.md).

## What it does

- **Talk to Relay 1.0** (`src/relay.ts`):
  - `RelayClient` holds the WebSocket connection: bearer token (in the `Authorization`
    header, never the URL), reconnect, signed quotes and ladders. Results that must arrive
    are queued while it is offline. Off loopback it requires an `https://` relay and
    `relayPublicKey` (the relay's verifying key, pinned from configuration); on loopback,
    without one, the first `welcome`'s key is pinned for the process. Quotes and ladders
    are the envelope's (`@fondaco/protocol`, the MIP draft): bound to that relay key and to
    the network (`network`, or the relay's own), so nothing is signed for a request that
    names another relay or network. A quote binds at most `maxQuoteTtlMs` (default
    120 s): a request asking for longer gets none.
  - `serveRelay` runs an inventory solver:
    - prices each request and sends a binding quote;
    - on accept, checks the terms against the quote it signed (and that it has not
      expired), acts on each quote once, then builds and proves its leg;
    - sponsors DUST for the wallet, within its own cap;
    - completes user offers dispatched as jobs, after checking each offer against its
      quote: once per request, at most 90 s past the quote's expiry, within `maxFillDust`.
  - `JobRunner` claims jobs, reports progress and resends results after a reconnect. It
    checks every dispatch's relay signature against the pinned key.
  - `LadderPublisher` pushes price ladders (the ladder-and-job protocol) and remembers
    them; `ladderJobExpect` bounds a dispatched ladder job by what our own recent ladders
    pay for its net input (fees only in the input token, at most `maxFeeBps` of it).
  - `RefPrice` reads the relay's reference mid, which is unsigned: a `RefPriceBand`
    (`REF_PRICE_MIN`, `REF_PRICE_MAX`, `REF_PRICE_MAX_MOVE_BPS`, `REF_PRICE_CONFIRM_POLLS`
    through `refPriceBandFromEnv`) refuses a mid outside the band or after a jump, and
    quoting stops. A jump is taken once the new level has held for `confirmPolls` polls
    (default 15, about 30 s), so a real move resumes quoting. Off loopback the band needs
    a min and a max. A value that does not parse, or a min above the max, throws.
  - `envInt` reads an integer setting and throws on anything else (`Number` would give
    NaN or 0); `parseLots` reads `LOTS` (`"200x4,500"`). The solvers use both and the
    matcher `envInt`, so a mistyped setting stops them at start instead of quietly
    changing them.
  - `webhookPricer` lets a bot price through an HTTP endpoint; its `bound` (for example
    `midBound`: the mid plus a tolerance, capped by inventory) is the most the SDK will
    sign for, whatever the webhook answers.
  - `devSecret` and `isLoopbackUrl`: development defaults (seeds, keys, tokens derived
    from public labels) only for a relay on loopback.
- **Build and complete transactions** (`src/maker.ts`, `src/maker-types.ts`, `src/offers.ts`):
  - `MakerSolver`:
    - maker legs with the protocol and app fee outputs;
    - completion of user offers (`completeJob`), bounded by a `JobExpect`: the most the
      offers may take per token, where a token not listed may not be taken at all, and the
      least they must give. A token is keyed by kind and raw type (`jobTokenKey`,
      `jobTokenKeyOf`): a shielded and an unshielded token can share a raw type. Offers with a fallible section or an unbalanced non-zero
      segment are refused before any coin is taken;
    - DUST sponsorship;
    - settlement watching and fee estimates.
  - `validateOffer` runs the same checks the relay runs on an offer.
- **Inventory** (`src/inventory.ts`): NIGHT as coins. Each outstanding offer locks its
  own coins, and the DUST-generating reserve is never spent.
- **Pricing and the sell side** (`src/pricing.ts`, `src/exit-policy.ts`): integer
  buy/sell pricing and skew, and the published exit policy for buying NIGHT back
  ([docs/exit-policy.md](../../docs/exit-policy.md)).
- **The chain** (`src/connect.ts`, `src/chain.ts`): `connectChain` opens the solver's wallet
  on the devnet or on a public network (`networkFromEnv`: `INDEXER_HTTP_URL`,
  `INDEXER_WS_URL`, `NODE_URL`, `NETWORK_ID`), and `bootstrapWallet` gets it DUST, the
  reserve and the lots. The DUST step alone is `registerDust`: when the wallet has none, its
  largest NIGHT coin is registered, alone (a node refuses a registration of two under
  ledger 9's costs; a wallet whose registrations a network fork cleared has several).
  On a network:
  - `IndexerChain` reads the chain from the indexer (blocks with their ledger events and
    tree roots, transaction status, NIGHT, spent nullifiers) and submits through the
    node's JSON-RPC over HTTP, a `project_id` in `NODE_URL` sent as a header so no URL
    a library logs carries it (`NODE_URL` may be `wss://`: the same host over HTTPS);
  - a wallet far behind reads blocks 30 to a query (ids only) and reads in full only those
    with transactions;
  - a new wallet starts at the head from a snapshot of the trees (replaying Preprod's
    history would take the ledger's WASM about 25 minutes) and is refused when its
    address already has history (`SYNC_SKIP_HISTORY=1` overrides). A wallet sent coins
    before it first ran starts from the trees at an earlier block instead
    (`SYNC_FROM_HEIGHT`), refused if the address received outputs before it;
  - the wallet's state is kept at `statePath` (the apps: `STATE_DIR/<id>.wallet.json`).
    Losing it loses sight of the wallet's coins, so back it up;
  - every block's Zswap and DUST commitment roots, and at the head the generation root,
    are checked against the chain's;
  - legs must be proven (`PROVER=http`), and the NIGHT for DUST is sent to the wallet:
    `bootstrapWallet` logs the address and waits for it;
  - DUST spends declare the last block the wallet applied (`WalletRuntime.dustTime`), the
    time its DUST trees are from, and lot splits carry as many lots as a node accepts
    in one transaction (each unshielded output adds to the time a node takes to check it);
  - a maker may give another unshielded token than NIGHT (`MakerConfig.giveToken`, tSIT on
    Preprod): its lots are coins of that token, with no reserve kept among them.

## A minimal solver

```ts
import { connectChain, MakerSolver, networkFromEnv, RelayClient, serveRelay, solverKeyFromSecret } from '@fondaco/solver-sdk';

// The devnet at devnetUrl, or the network INDEXER_HTTP_URL and friends name.
const network = networkFromEnv(process.env);
const conn = await connectChain({ seed, prover: network ? 'http' : 'mock', devnetUrl, network, ...(network ? { statePath: 'my-solver.wallet.json' } : {}) });
const solver = new MakerSolver(conn.wallet, { solverId: 'my-solver', sealer: conn.sealer, /* … */ });
await solver.start();
// Off loopback: an https:// relay and its signing key, pinned.
const client = new RelayClient({ url: relayUrl, token, solverId: 'my-solver', key: solverKeyFromSecret(secretHex), relayPublicKey });
await client.connect();
serveRelay(solver, client, { price: (req) => ({ wantAmount: myPrice(req), settlement: 'solver_offer' }) });
```

`serveQuotes(client, { price })` is the quoting half of `serveRelay` alone: a solver in dry
run, whose quotes never win, needs no chain.

## Demo mode: `MockRelay` and `fondaco-solver`

Develop and gate-check a solver with nothing running: `MockRelay` (`src/mock-relay.ts`)
is Relay 1.0 in process, on loopback. The quickstart is
[examples/solver-quickstart](../../examples/solver-quickstart/README.md) (a Python pricing
webhook and a 40-line shell).

```ts
import { MockRelay, RelayClient, serveQuotes, demoPricer, formatGate } from '@fondaco/solver-sdk';

const relay = new MockRelay({ dryRun: true });            // or { chain: { devnetUrl } } for fills
const token = relay.register({ solverId: 'me', key });    // the admin API's registration
await relay.start();                                      // { url, relayPublicKey }
const client = new RelayClient({ url: relay.url, token, solverId: 'me', key });
await client.connect();
serveQuotes(client, { price });
await relay.run({ flow: 'steady', requests: 50 });        // 'burst', 'quiet', or a trace [{ atMs, request }]
console.log(formatGate(relay.gate('me')));
```

- **The relay's frames and checks.** `welcome`, `rfq.request`, `rfq.accept`, signed
  `job.dispatch`, `ack`, `error`, `pong`, `/api/v2/network` (the reference mid) and
  `GET /jobs/:id`, as `apps/relay` sends them. Every quote is checked as
  `Routing.Request` checks it, in its order, and a refusal comes back as the relay's
  `error` frame: the envelope's form, a firm quote, the connection's solver id, one quote
  per solver, the settlement, the fee declaration, the request terms repeated,
  `minWantAmount`, the binding period, `uses`, and the signature under a key registered for
  the solver. Ladders are checked and acknowledged.
- **Ranking and fills.** The best live quote is accepted (ties to the earlier); a dry-run
  solver's best quote is counted as would-win and never accepted. With `chain: { devnetUrl }`
  a fill runs on that devnet: the leg is checked with `checkSolverLeg`, balanced without
  DUST by a demo user the faucet funds, dispatched back as a signed `sponsor` job, and
  finalized when the solver reports the leg settled. Without a chain, an `rfq.made` is
  delivered with its bytes unread, and every outcome says `not checked on chain`.
- **Fades.** No leg before `makeTimeoutMs`, a leg that fails the check, a sponsor job not
  submitted before its deadline, or a failed job the solver reports.
- **The gate.** `relay.solverStats(id)`: requests, valid quotes, refusals by reason, bad
  signatures, p50 and p95 response, would-win rate, accepts, fills, fades.
  `relay.gate(id)` grades them with the programme's thresholds (`PROGRAMME_GATE`: 50
  dry-run quotes, p95 ≤ 300 ms, no bad signatures). KYB, the bond and the 48-hour dry run
  are marked not simulated.
- **Not simulated.** `user_offer` fills and ladder jobs (nothing is dispatched for them),
  sells in chain mode (quoted, not accepted: the demo user cannot balance an unshielded
  deficit), the matcher's book, limits, the quote budget and the kill switch.

The CLI (`bin` `fondaco-solver`, `src/cli.ts`):

| Command | Does |
|---|---|
| `fondaco-solver dev [--webhook URL] [--devnet URL \| --no-chain] [--flow steady\|burst\|quiet] [--requests N] [--sell]` | A `serveRelay` solver against `MockRelay`, printing each request, quote, accept, leg, job and fill. Fills run on a devnet started in the process (`@fondaco/devnet`, imported only then), or on `--devnet`'s; `--no-chain` quotes only. Prices with `demoPricer`, or through `--webhook` bounded by `midBound` (the mid plus 2 %). |
| `fondaco-solver gate-check [--webhook URL] [--requests 50]` | A dry-run solver on 50 requests, buys and sells, then the admission checks in the programme's words; exit code 1 when one fails. |
| `fondaco-solver relay --public-key HEX [--port 7600]` | The mock relay alone, for a solver in another process or language: prints `RELAY_URL`, `RELAY_PUBLIC_KEY` and a token, runs the flow once the solver connects, then the gate. |
| `fondaco-solver keys [--id ID] [--entity ENTITY] [--kind rfq]` | A quote key from 32 random bytes, and the registration payload of `POST /api/v2/admin/solvers` (the relay issues the token). Prints only. |

One wallet sponsors about one fill per block: a sponsorship spends its DUST, whose change
is spendable once that fill lands. `fondaco-solver dev --flow burst` shows the fades that
follow; spread requests or register more NIGHT coins for DUST.

## Files

| File | What |
|---|---|
| `src/relay.ts` | `RelayClient`, `serveRelay`, `serveQuotes`, `JobRunner`, `LadderPublisher`, `RefPrice`, webhook pricing, the accept and fee checks |
| `src/maker.ts`, `src/maker-types.ts`, `src/offers.ts` | `MakerSolver`: legs, jobs, sponsorship, settlement; `validateOffer` |
| `src/inventory.ts`, `src/pricing.ts`, `src/exit-policy.ts` | NIGHT as coins; integer pricing; the sell side's exit policy |
| `src/connect.ts`, `src/chain.ts` | The wallet on the devnet or a network; `IndexerChain` |
| `src/mock-relay.ts` | `MockRelay`, flows, the gate report, `demoPricer` |
| `src/ws-server.ts` | The server side of RFC 6455 that `MockRelay` and the tests' relays share |
| `src/cli.ts` | `fondaco-solver`: `dev`, `gate-check`, `relay`, `keys` |

## Tests

- `test/relay-checks.test.ts`: the accept, fee and dispatch-signature checks; the relay
  URL and key policy; quote lifetime, expiry and single use; `expect` over every token;
  the reference-mid band; webhook bounds.
- `test/solver-sdk.test.ts`: maker legs, sponsorship, settlement and inventory rules on a
  live devnet, and a ladder job refused above our own ladder before any coin moves.
- `test/chain.test.ts`: the network client against a scripted indexer and node: blocks
  with events in ledger order, DUST fees and roots, the snapshot and its history guard,
  proven-only submission and the transaction hash, status, NIGHT, nullifiers; the node's
  endpoint (the token in a header) and its refusal messages.
- `test/runtime-network.test.ts`: the wallet runtime's network behaviour on the devnet:
  saved state, a start from a snapshot, NIGHT that must be sent, a diverged tree, the
  time DUST spends declare, and lot splits cut to what a node accepts (priced with
  Preprod's parameters, `schemas/test-vectors/preprod-ledger-params.json`).
- `test/lifecycle.test.ts`: a stopped `serveRelay` takes no new job; sponsorship within the
  maker's `maxSponsorDust`; the offers' state file (its own, written whole, an unreadable
  one stops the start); lapsed coin locks freed on a block; a failing ladder round logged,
  never an unhandled rejection, and rounds that never overlap.
- `test/mock-relay.test.ts`: `MockRelay` against the SDK's client: each quote refusal as
  the relay names it (wrong terms, too short a binding, a bad signature, another solver's
  id, an unregistered token), the best live quote accepted with terms `acceptMismatch`
  takes, fades, dry run and would-win, the gate's numbers, `fondaco-solver gate-check` and
  `keys`, and one `fondaco-solver dev` run with sponsored fills finalized on an in-process
  devnet (about 10 s).
