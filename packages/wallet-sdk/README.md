# packages/wallet-sdk — `@fondaco/wallet-sdk`

What a wallet or an app uses to swap through Relay 1.0. It runs the whole swap: get
quotes from every solver, accept the best, let the user's wallet do its part, and follow
the fill to a final state. It also posts and cancels resting limit offers for the
matcher. It runs in browsers and in Node 22, with only the global `fetch` and `WebSocket`.

The integration guide (app registration, the embed snippet, what wallets need) is
[docs/wallet-sdk.md](../../docs/wallet-sdk.md).

## Use

```ts
import { SwapClient } from '@fondaco/wallet-sdk';

const client = new SwapClient({ relayUrl: 'https://relay.example', appId: 'your-app', apiKey });
const r = await client.swap(wallet, { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: addrHex } });
console.log(r.status.state); // finalized | failed | expired
```

`wallet` is a connected dApp connector API (see [packages/connector](../connector/README.md)).

## `SwapClient`

| Method | Does |
|---|---|
| `quote(params)` | `POST /api/v2/rfq`: every quote, best first, and the relay's attestation, returned only after the client's checks of the response (below); keeps the request, its quotes and its client token (an answer without a client token is refused). |
| `accept(requestId, quoteDigest, {dustMode})` | Reserves the quote with that digest (`quoteDigest` of a returned quote). The returned `Accepted` carries the client token. |
| `execute(wallet, accepted, {payFees})` | The wallet's step, only for a fill this client quoted and accepted itself (anything else is refused: the check fails closed). It first checks the accept against the request and quote (below). For `solver_offer` it then balances the solver's leg and submits, or with `payFees: false` posts it for DUST sponsorship. For `user_offer` it has the wallet make the offer and posts it. Reports client stages as it goes. |
| `track(fillId, onStatus)` | Follows the fill over `/relay/v1/client`, with polling as the fallback, until it reaches a final state. |
| `swap(wallet, params)` | Runs `quote`, `accept`, `execute` and `track` in one call, with progress callbacks; for `compliant`, then `disclose`. |
| `resolve({give, want, privacy})` | The pair under a privacy level, from `/network`, without asking the relay: an unshielded token becomes its shielded form, or `PrivacyUnavailableError`. |
| `checkReceipt(fillId, status)` | A finalized fill's receipt, signed by the relay key this client holds and stating its own request, the accepted quote and the level; `swap` returns it as `receipt` (or `receiptError`). |
| `disclose(fillId, status, {root, label})`, `disclosureRecord`, `disclosure(fillId)` | A compliant fill's disclosure record, with the checked receipt: built, sealed to the period key of `label`, posted; or fetched (an auditor's call, then `openDisclosure` and `checkDisclosure` against the relay's key). |
| `postLimitOffer`, `cancelLimitOffer`, `book` | Resting all-or-nothing offers for the matcher. Cancelling an offer posted through the operator's keyless app needs the `cancelToken` its post returned. |
| `network`, `token`, `fill`, `event` | Network parameters and tokens, a fill's status, reporting a client stage. |

Errors:
- `RelayError`: a non-2xx answer, with its status;
- `SwapWalletError`: a wallet failure, with a `failure` class;
- `NoQuoteError`: no quote arrived;
- `PrivacyUnavailableError`: the privacy level cannot be had for the pair (with the pair that would do, when the relay names one).

**Privacy levels** ([docs/privacy-levels.md](../../docs/privacy-levels.md)). `privacy` in the
quote parameters: `public` (default), `shielded` or `compliant`. Under the shielded ones
`quote` asks for the pair with each unshielded token replaced by its shielded form (or
refuses before sending anything), sends no unshielded receiver or source, and `execute`
refuses a quote or terms with an unshielded leg before the wallet signs; the leg check is
handed the level. `compliant` also seals the fill's record (`src/disclosure.ts`: HKDF and
AES-256-GCM over WebCrypto) to a root the app keeps for the user; `disclosureKey(root,
label)` is the key an auditor gets, `openDisclosure` what they run.

What `quote` checks before it returns a response (§8 of the
[MIP draft](../../docs/mip-draft-rfq-envelope.md)):
- the attestation is signed with the relay key this client holds: `relayPublicKey` from its
  options, or the key the relay publishes at `/network`, fetched once before the first
  quote. Never the key that comes with the response;
- the attestation is for the network, the app, the pair (each token with its kind) and the
  amount this client asked for;
- every quote repeats those terms and this relay; a firm quote carries a valid signature
  of its solver, an indicative one (from a ladder) carries none;
- the attestation commits to exactly the quotes returned, and the one it names best pays
  the most.

A response that fails any of these is a `RelayError` (502).

What `execute` checks before the wallet signs (review A3):
- both settlements: the accept is for this client's request and accepted quote, from the
  quoted solver, with the quoted settlement;
- `user_offer`: one give and one want; the give is exactly the requested amount of the
  token the user named (resolved through `/network`, not the relay's echo of the pair) and
  of that token's kind; the want is at least the accepted quote (and `minWantAmount`) of
  the named token and kind, to the receiver the user gave; the offer's TTL is in the
  future and at most `maxOfferTtlMs` (default 15 min) away.

**`solver_offer` needs a check of the leg.** A solver's leg (`accepted.tx`) is a sealed
transaction, and balancing it pays whatever it is short of. This browser-safe SDK cannot
decode one, so the app supplies the check (`checkLeg` in the options): `execute` runs it
against the accepted quote before the wallet balances, with the opening of the user's own
shielded output when there is one, and refuses a leg that fails. `checkSolverLeg` of
`@fondaco/ledger-kit` is such a check (Node, the ledger WASM). Without `checkLeg` the client
asks for `user_offer` quotes only, whose terms are checked above (§10 of the MIP draft:
a client that cannot check a leg does not settle by `solver_offer`). The operator's web
page has no check, so it settles by `user_offer`.

## Demo mode

No relay, no app key, no wallet, no Preprod: `mode: 'demo'` runs the relay in process
(`DemoRelay`), and `DemoWallet` implements the part of the dApp connector API the SDK
calls over a demo chain. It runs in browsers and Node, and nothing listens on a port.

```ts
import { SwapClient, DemoWallet } from '@fondaco/wallet-sdk';

const client = new SwapClient({ mode: 'demo' });          // no relayUrl, appId or apiKey
const wallet = new DemoWallet({ USDM: 1_000_000_000n });
const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: wallet.receiver() });
console.log(r.status.state, r.status.demo); // finalized true
```

What stays real: the envelope and every check `quote`, `execute` and `checkReceipt` make
(the demo relay signs its attestations and receipts with a fixed relay key, its firm
quote with a demo solver's key), the relay's state names, and its error statuses and
messages. What is mocked: the chain, proofs, DUST, the solvers (two, at a reference mid
less a spread), app keys, and time. The full list is
[What is mocked](../../docs/devex/what-is-mocked.md); every demo response says
`demo: true`.

| Option | Does |
|---|---|
| `scenario` | One of the production relay's error paths: `no_quote`, `paused`, `declined`, `fade`, `reserve_race`, `ws_refused`, `privacy_unavailable` (`happy` by default) |
| `realtime` | Preprod's pace (about 35 s a fill) instead of about 3 s, to see a UI's progress as it will look |
| `timings` | Each step's duration, ms (`DemoTimings`) |
| `relay` | A `DemoRelay` to share; `client.demo` is the one in use (`calls`, `close()`) |
| `checkLeg` | `demoCheckLeg` by default, the §10 check over the demo relay's legs; `null` settles by `user_offer` only |

A real wallet works against the demo relay too: pass its connected API with `checkLeg:
null` (its transactions are not the demo's, so it settles by `user_offer`, and the
relay walks the fill through its states without a chain). That is how a wallet team tests
its connector against the flow before it has Preprod tokens. `installDemoWallet(window,
wallet)` puts a `DemoWallet` where wallets inject themselves, for `@fondaco/connector`'s
`detectWallets` and `connect`.

[`examples/wallet-quickstart`](../../examples/wallet-quickstart/README.md) is a runnable
swap in Node and in a browser page.

## Files

| File | What |
|---|---|
| `src/index.ts` | `SwapClient`: the checks of a response, the terms check, the leg check before `solver_offer` |
| `src/types.ts` | Relay 1.0 shapes as the Elixir relay sends them (amending `@fondaco/protocol`'s declarations) |
| `src/offer-file.ts` | MIP-0005 `encodeOfferFile` without `node:crypto`, byte-identical to `@fondaco/protocol`'s |
| `src/disclosure.ts` | The compliant fill's disclosure record: period keys, sealing and opening |
| `src/demo/relay.ts` | `DemoRelay`: `/api/v2` and the status stream behind a `fetch` and a `WebSocket`, the scenarios, `demoCheckLeg` |
| `src/demo/wallet.ts` | `DemoWallet`: the dApp connector calls the SDK makes, over the demo chain; `installDemoWallet` |
| `src/demo/chain.ts` | `DemoChain`: balances and the demo transactions that move them |
| `test/demo.test.ts` | Demo mode: both settlements, sponsorship, every scenario, the privacy levels, the client's checks against a tampered demo response |
| `test/client.test.ts`, `test/mock-relay.ts` | The SDK against a mock relay and a stub wallet |
| `test/privacy.test.ts` | Privacy levels: the shared vectors, the request, the fail-closed checks, the disclosure record |
