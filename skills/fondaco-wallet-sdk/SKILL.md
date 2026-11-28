---
name: fondaco-wallet-sdk
description: Integrate Shielded Intents swaps (NIGHT ⇄ USDM and shielded tokens on Midnight, routed to competing solvers through Relay 1.0) into a wallet or dApp with @fondaco/wallet-sdk. Use when building a swap UI, wiring a Midnight dApp connector wallet to the relay, handling quote/accept/track and its errors, adding an app fee, posting limit offers, or testing an integration without a relay (demo mode).
---

# Integrating swaps with `@fondaco/wallet-sdk`

`@fondaco/wallet-sdk` runs a whole swap: quote every solver through the relay, accept the
best, let the user's wallet do its part, follow the fill to a final state, and check the
relay's signed receipt. It runs in browsers and in Node 22 with the global `fetch` and
`WebSocket` only. Reference: `packages/wallet-sdk/README.md`; integration guide:
`docs/wallet-sdk.md`.

## Start in demo mode

Always get the flow working in demo mode first: it needs no relay, app key, wallet or
test tokens, and its checks, state names and errors are the production relay's. The SDK is
not on npm yet: clone https://github.com/fondaco-network/fondaco-sdk and run
`npm ci && npm run build` there.

```ts
import { SwapClient, DemoWallet } from '@fondaco/wallet-sdk';

const client = new SwapClient({ mode: 'demo' });
const wallet = new DemoWallet({ USDM: 1_000_000_000n, NIGHT: 2_000_000_000n });
const r = await client.swap(wallet.api, {
  give: 'USDM', want: 'NIGHT', amount: 25_000_000n,     // base units, 6 decimals
  receiver: wallet.receiver(),
  onProgress: (p) => console.log(p.stage),
});
// r.status.state: 'finalized' | 'failed' | 'expired'; r.receipt is the checked receipt.
```

Then exercise each error path with `new SwapClient({ mode: 'demo', scenario })`:
`no_quote`, `paused`, `declined`, `fade`, `reserve_race`, `ws_refused`,
`privacy_unavailable`. `realtime: true` uses Preprod's timings (about 35 s a fill).
A runnable example is `examples/wallet-quickstart` (`quickstart.mjs` for Node, `serve.mjs`
for a browser page).

## Switch to a real relay

```ts
import { connect, detectWallets } from '@fondaco/connector';
const client = new SwapClient({ relayUrl: 'https://relay.example', appId: 'your-app', apiKey, relayPublicKey });
const c = await connect(detectWallets()[0], (await client.network()).networkId);
await client.swap(c.api, { give: 'USDM', want: 'NIGHT', amount, receiver: { unshielded: c.address } });
```

- Pin `relayPublicKey` for a relay you do not operate; otherwise the key `/network`
  publishes is fetched once and held.
- Never put an app key in a browser bundle for production; a browser front-end without a
  backend embeds the operator's page instead (`docs/devex/embed-in-5-minutes.md`).

## Rules the SDK enforces (do not work around them)

- `quote` refuses a response whose attestation, quotes or signatures fail the checks (a
  `RelayError` 502). Do not retry it against another key.
- `execute` refuses terms that differ from the accepted quote before the wallet signs.
- `solver_offer` needs `checkLeg` (in Node, `checkSolverLeg` of `@fondaco/ledger-kit`); without
  it the client asks for `user_offer` quotes only. In a browser leave it out.
- `privacy: 'shielded' | 'compliant'` needs both tokens shielded (NIGHT becomes SNIGHT when
  the relay lists it) and a shielded receiver; `compliant` also needs `disclosure: { root }`
  (`newDisclosureRoot()`, kept for the user).

## Errors to handle

| Error | Show the user |
|---|---|
| `NoQuoteError` | No solver quoted; try another amount |
| `PrivacyUnavailableError` | The level is not available for the pair (`shieldedPair` names one that is) |
| `SwapWalletError` (`failure`: `wallet_rejected`, `insufficient_funds`, `no_dust`, `proof_failed`, …) | What the wallet said |
| `RelayError` (`status`: 503 paused, 403 declined, 409 taken, 504 solver timeout) | Try again, or re-quote |
| `r.status.state === 'failed'` with `error.class` (`solver_fade`, `wallet_rejected`, …) | The fill did not settle; re-quote |
