// A solver on @fondaco/solver-sdk that prices through a webhook (pricer.py), run against the
// SDK's in-process relay in dry run, then graded by the programme's admission checks.
// Swap MockRelay for the relay's URL, token and key, and this is the solver you register.
//
//   node --experimental-strip-types examples/solver-quickstart/solver.ts
import { randomBytes } from 'node:crypto';
import { formatGate, formatUnits, midBound, MockRelay, RefPrice, RelayClient, serveQuotes, solverKeyFromSecret, webhookPricer } from '@fondaco/solver-sdk';

const pricerUrl = process.env.PRICER_URL ?? 'http://127.0.0.1:8080/price';
const key = solverKeyFromSecret(process.env.SOLVER_KEY_SECRET ?? randomBytes(32).toString('hex'));

// The relay: on a real one these come from the operator (token) and its published key.
const relay = new MockRelay({ dryRun: true });
const token = relay.register({ solverId: 'quickstart', key });
await relay.start();

const client = new RelayClient({ url: relay.url, token, solverId: 'quickstart', key, relayPublicKey: relay.relayPublicKey });
await client.connect();

// The webhook prices; the SDK signs at most the relay's mid plus 2 %.
const ref = new RefPrice(relay.url, 1_000);
await ref.start();
const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
const bound = midBound(ref, tokens, { toleranceBps: 200, available: () => 10n ** 15n });
serveQuotes(client, { price: webhookPricer(pricerUrl, { bound }) });

relay.on((e) => {
  if (e.kind === 'quote') console.log(`quote ${e.requestId}: ${formatUnits(BigInt(e.wantAmount), 6)} in ${e.ms} ms`);
  if (e.kind === 'refused') console.log(`refused: ${e.reason}`);
});
await relay.run({ flow: 'steady', requests: 50, intervalMs: 50, sides: ['buy', 'sell'] });
console.log(`\n${formatGate(relay.gate('quickstart'))}`);

ref.stop();
client.close();
await relay.stop();
