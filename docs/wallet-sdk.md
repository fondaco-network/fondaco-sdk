# Integrating the swap: wallet/app SDK 1.0 and the embed snippet

For wallets and dApps that want NIGHT ⇄ USDM swaps routed to competing solvers. There are
two ways in:

- **Embed** our page and earn the **channel share**: 30% of the protocol fee on flow you
  refer. Nothing to build.
- **Integrate** `@fondaco/wallet-sdk` under your own app id. You set your own **app fee**, which
  is paid to your registered address inside each settlement, and you also earn the channel
  share.

## Registering an app

The operator registers each app with:
- an id;
- a shielded payout address (`coinPublicKey:encryptionPublicKey`) that receives the app fee
  and the channel share;
- an app fee in bps;
- an API key, sent as the `x-si-app-key` header.

The call is `POST /api/v2/admin/apps`, and it writes an audit row.

## Embed

```html
<div id="swap"></div>
<script src="https://relay.example/swap/embed.js" data-app-id="your-app" data-target="#swap"></script>
```

The snippet injects a responsive iframe of the operator's swap page. Quotes go out under
the operator's front-end (`si-web`), with your app id as the **referrer**, so your flow is
attributed for the channel share. An app key cannot be kept secret in a browser; that is
why embeds use referrer attribution. Linking also works: `https://relay.example/?ref=your-app`.

## SDK

Try it first without a relay or wallet: `new SwapClient({ mode: 'demo' })` with a
`DemoWallet` runs the same flow and checks in process
([wallet quickstart](../examples/wallet-quickstart/README.md),
[what is mocked](devex/what-is-mocked.md)). Against a relay:

```ts
import { SwapClient } from '@fondaco/wallet-sdk';

const client = new SwapClient({ relayUrl: 'https://relay.example', appId: 'your-app', apiKey: process.env.SI_APP_KEY });
const wallet = await window.midnight['your.wallet'].connect('mainnet'); // dApp connector 4.x

// Quote, accept the best, let the wallet balance or make its offer, track to the end.
const r = await client.swap(wallet, {
  give: 'USDM',
  want: 'NIGHT',
  amount: 25_000_000n,
  receiver: { unshielded: myNightAddressHex },
  onProgress: (p) => console.log(p.stage),
});
console.log(r.status.state, r.status.txId);
```

The steps behind `swap`:

1. `quote()`: `POST /api/v2/rfq`. The relay asks every live solver (the matcher first) and
   interpolates the ladders. It answers within `minWaitMs`..`maxWaitMs` with every quote,
   best first, its attestation of them, and a `clientToken`. Quotes and attestation are
   the objects of the [MIP draft](mip-draft-rfq-envelope.md): a firm quote comes with its
   solver's signature, a quote from a ladder is marked indicative, and the attestation
   commits to every quote and names the best. The SDK checks all of it against the relay
   key it holds before it returns anything (the SDK's README lists the checks).
   The token is the client's alone (solvers never see it). It goes back as
   `x-si-client-token` on the accept and on every call for the fill; the SDK keeps it, and
   an `Accepted` carries it.
2. `accept()`: `POST /api/v2/rfq/:id/accept`, naming the quote by its digest. The relay
   reserves the quote (commit before acknowledgement). What comes back depends on the
   quote's settlement:
   - `solver_offer`: the solver's sealed leg (`tx`), with the opening of the user's own
     output when it is shielded. The app's leg check (`checkLeg`) runs first: the leg must
     take exactly the quoted amount and pay the user inside it. Then the wallet calls
     `balanceSealedTransaction(tx, {payFees})`. With `payFees:false`, the SDK posts the
     fee-less transaction to `/fills/:id/sponsor` and the solver pays the DUST. A client
     with no leg check asks for `user_offer` quotes only.
   - `user_offer`: the `terms`. The SDK first checks them against the request and the
     accepted quote (the requested amount given, at least the quoted amount received, at the
     requested receiver) and refuses before the wallet signs if they differ. The wallet then
     calls `makeIntent(gives, wants, {intentId: 'random', payFees: false})` and the SDK posts
     the offer to `/fills/:id/offer`. The solver, or the matcher, completes it and submits.
3. `track()`: status pushed over `/relay/v1/client?fill=<id>`, with polling as the fallback.

**Privacy levels.** Pass `privacy: 'shielded'` or `'compliant'` to keep every leg of the
user's shielded ([privacy levels](privacy-levels.md)); `public` is the default. The SDK
asks for NIGHT as its shielded form when the relay lists one (`r.resolved.want`), and
throws `PrivacyUnavailableError` when it does not, before anything is sent: show the
"not available" sentence of the privacy-levels document. `compliant` needs
`disclosure: { root }`, 32 bytes the app keeps for the user (`newDisclosureRoot()`); once
the fill is final, `r.disclosure` holds the sealed record, also left with the relay, and
`disclosureKey(root, 'audit/2026')` is the key the user hands an auditor.

**Limit offers.** `client.postLimitOffer(wallet, { give, want })` rests an all-or-nothing
offer for the matcher. The offer lasts until its intent's TTL, which the wallet sets (an
MIP-0005 offer carries no other); the book takes up to an hour.
`cancelLimitOffer(id, cancelToken)` removes it from the book: an app cancels with its key,
and an offer posted through the operator's keyless app needs the `cancelToken` its post
returned. To invalidate it on chain, spend its inputs.

## What wallets need

| Connector method | Used for | Note |
|---|---|---|
| `balanceSealedTransaction` | `solver_offer` | The sell side needs the wallet to cover an unshielded (NIGHT) deficit. The app must also check the leg (`checkLeg`); in a browser that needs the ledger WASM |
| `makeIntent` | `user_offer`, limit offers | `intentId: 'random'` lets offers from different wallets merge |
| `submitTransaction` | wallet-paid DUST | |
| `getDustBalance` | chooses between wallet-paid and sponsored DUST | |

Declare what the wallet supports through the request's `settlements`. The SDK derives them
from the wallet profile in `@fondaco/connector`.

## Revenue share

The relay records every fee output per fill. The monthly statement for each app lists:
- attributed fills and volume;
- app fees received on chain;
- protocol fees on its flow;
- the channel share due.

Payouts are sent in USDM by the treasury and recorded with their transaction hash.

## Regression page

`/regression` runs the integration end to end against the relay's network with the
connected wallet:
- a network check;
- a buy and a sell, each through to settlement;
- a limit offer, posted and cancelled.

It shows pass/fail and timings. Run it after any wallet or relay upgrade, and on fork day.
