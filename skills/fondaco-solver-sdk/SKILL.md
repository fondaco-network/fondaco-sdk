---
name: fondaco-solver-sdk
description: Build, test and gate-check a solver (market maker) for Shielded Intents on Midnight with @fondaco/solver-sdk: signed binding quotes over the Relay 1.0 solver WebSocket, pricing through a webhook in any language, legs, DUST sponsorship, jobs and ladders. Use when writing a solver or pricing bot for the relay, running it against MockRelay or the fondaco-solver CLI, or preparing a solver for the programme's admission gate.
---

# Building a solver with `@fondaco/solver-sdk`

A solver answers each RFQ the relay fans out with a signed, binding quote, and settles
what it wins. `@fondaco/solver-sdk` does everything but the pricing: the relay connection and
its key policy, signing, the checks of an accept against the quote signed, legs with
their fee outputs, DUST sponsorship, jobs, ladders and inventory. Reference:
`packages/solver-sdk/README.md`; programme rules: `docs/solver-programme.md`.

## Start against the mock relay

No relay, chain or account is needed, only the SDK repository:

```bash
git clone https://github.com/fondaco-network/fondaco-sdk.git && cd fondaco-sdk
npm ci && npm run build
npm run fondaco-solver -- gate-check                 # a dry-run solver on 50 requests, then the admission checks
npm run fondaco-solver -- dev --requests 5           # quotes and real fills on an in-process devnet (mock proofs)
```

Price in any language: serve `POST /price` taking `{requestId, pair, giveAmount,
minWantAmount, feeDecl, notional, settlements}` (base-unit strings) and answering
`{"wantAmount": "..."}` or `{"decline": true}` within 250 ms, then pass
`--webhook http://127.0.0.1:8080/price`. `examples/solver-quickstart/pricer.py` is one
in the Python standard library. A solver in another language entirely can connect to
`fondaco-solver relay --public-key <its verifying key>`.

## In code

```ts
import { MockRelay, RelayClient, serveQuotes, webhookPricer, midBound, RefPrice, formatGate, solverKeyFromSecret } from '@fondaco/solver-sdk';

const relay = new MockRelay({ dryRun: true });
const token = relay.register({ solverId: 'me', key });
await relay.start();
const client = new RelayClient({ url: relay.url, token, solverId: 'me', key, relayPublicKey: relay.relayPublicKey });
await client.connect();
serveQuotes(client, { price: webhookPricer(url, { bound }) });  // serveRelay(solver, client, …) to fill as well
await relay.run({ flow: 'steady', requests: 50 });
console.log(formatGate(relay.gate('me')));
```

For a real relay, swap `MockRelay` for its URL, the token the operator issues and its
published key; `fondaco-solver keys` makes a signing key and prints the registration payload
to send with the KYB documents.

## Rules (the SDK enforces them; keep them)

- Always give `bound` to `webhookPricer` (for example `midBound`: the relay's mid plus a
  tolerance, capped by inventory). The SDK never signs more than the bound, whatever the
  webhook answers.
- Off loopback the relay must be `https://` with `relayPublicKey` pinned from
  configuration; never take the key from the relay at run time.
- A quote binds: quote only what inventory covers, and keep `maxQuoteTtlMs` short.
- Keep the wallet state file (`statePath`) backed up: losing it loses sight of the coins.
- One wallet sponsors about one fill per block; bursts need more DUST-generating NIGHT.

## The admission gate

Measurable locally: ≥ 50 dry-run quotes, p95 response ≤ 300 ms (add the network's round
trip to the loopback figure), no bad signatures. Not simulable: KYB, the 10,000 USDM bond,
and 48 h of dry run on the real relay. See `docs/devex/what-is-mocked.md`.
