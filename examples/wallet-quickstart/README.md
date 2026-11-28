# Wallet quickstart

A swap through Relay 1.0 with `@fondaco/wallet-sdk`, in demo mode: the relay, the chain and the
wallet run in process, so nothing else is needed. The SDK's checks are the real ones: the
demo relay signs its attestations and receipts, and a demo solver signs its firm quote,
and the client checks them exactly as it checks a production relay's. What demo mode
fakes is listed in [What is mocked](../../docs/devex/what-is-mocked.md).

```bash
npm ci && npm run build
```

## In Node

```bash
node examples/wallet-quickstart/quickstart.mjs
```

```text
demo wallet: 1000 USDM, 2000 NIGHT, 0 SNIGHT

25 USDM → NIGHT
  quoted: 2 quotes, best 997.101 NIGHT from demo-rfq (solver_offer, firm)
  accepted
  wallet_opened
  proved
  submitted
  status: submitted 2566b64050c11782…
  status: finalized 2566b64050c11782…
  receipt: signed by the relay key, checked

500 NIGHT → USDM
  quoted: 2 quotes, best 12.463763 USDM from demo-rfq (solver_offer, firm)
  …
demo wallet: 987.463763 USDM, 2497.101 NIGHT, 0 SNIGHT
```

`SCENARIO=<name>` runs one of the production relay's error paths, `REALTIME=1` runs at
Preprod's pace (about 35 s a fill instead of about 3 s):

```bash
SCENARIO=fade node examples/wallet-quickstart/quickstart.mjs
```

| Scenario | What the app sees |
|---|---|
| `no_quote` | `NoQuoteError` |
| `paused` | `/network` says `paused`; the RFQ gets `RelayError` 503 `paused` |
| `declined` | `RelayError` 403 `request declined` (the compliance gate) |
| `fade` | the first fill's solver never delivers: a `solver_offer` accept gets 504, a `user_offer` fill ends `failed` / `solver_fade`; the next request succeeds |
| `reserve_race` | the first accept gets `RelayError` 409 `a quote was already accepted` |
| `ws_refused` | the status socket is refused; `track` polls and still reaches the final state |
| `privacy_unavailable` | NIGHT has no shielded form: a `shielded` request on NIGHT is `PrivacyUnavailableError` |

## In a browser

```bash
node examples/wallet-quickstart/serve.mjs
```

Open `http://127.0.0.1:5173/`: buy or sell, the privacy level, and the scenario. The page
loads the SDK as the relay serves it to the web swap (tsc's ES modules and an import
map, no bundler), so the signatures are checked in the browser.

With `?relay=<origin>&app=<appId>` (and `&key=<apiKey>`) the same page swaps through a
real relay with the first Midnight wallet it finds (dApp connector API 4), for example
the hosted Preprod relay. A real wallet settles by `user_offer`: the page has no check of
a solver's leg (see [the SDK](../../packages/wallet-sdk/README.md)).

## The code

The whole integration is [`quickstart.mjs`](quickstart.mjs); the page is
[`app.mjs`](app.mjs). In demo mode:

```js
import { SwapClient, DemoWallet } from '@fondaco/wallet-sdk';

const client = new SwapClient({ mode: 'demo' });              // no relay URL, app id or key
const wallet = new DemoWallet({ USDM: 1_000_000_000n });
const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: wallet.receiver() });
```

Against a real relay, only the client and the wallet change:

```js
const client = new SwapClient({ relayUrl: 'https://relay.example', appId: 'your-app', apiKey });
const { api } = await connect(detectWallets()[0], 'preprod');  // @fondaco/connector
```
