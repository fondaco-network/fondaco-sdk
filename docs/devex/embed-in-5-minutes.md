# Embed in 5 minutes

The swap on your page, with nothing to build: the operator's swap page in an iframe, your
flow attributed to you for the channel share (30% of the protocol fee on flow you refer;
[docs/wallet-sdk.md](../wallet-sdk.md)).

## 1. Ask for an app id

The operator registers your app (an id and a shielded payout address). An embed needs no
API key: a key cannot be kept secret in a browser, so embedded flow is attributed by
referrer instead.

## 2. Put the snippet on your page

```html
<div id="swap"></div>
<script src="https://preprod-app.fondaco.network/swap/embed.js" data-app-id="your-app" data-target="#swap"></script>
```

The snippet injects a responsive iframe of the swap page. Quotes go out under the
operator's front-end (`si-web`) with your app id as the referrer.

## 3. Check it

Open your page, connect a Midnight wallet (dApp connector API 4) in the iframe, and run a
small swap. On Preprod the page trades NIGHT against the test token `tsSIT`, and opens on
"Sell NIGHT": a wallet new to the network holds NIGHT from the faucet and no tsSIT.

A link works as well: `https://preprod-app.fondaco.network/?ref=your-app`.

## When to integrate the SDK instead

Embed when the operator's page is the experience you want. Integrate
[`@fondaco/wallet-sdk`](../../packages/wallet-sdk/README.md) when the swap should be your own
UI, or when you set an app fee of your own (paid inside each settlement); start with the
[wallet quickstart](../../examples/wallet-quickstart/README.md), which runs without a relay.
