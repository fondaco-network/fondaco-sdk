import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { signQuote, solverKeyFromSecret, type QuoteFields, type RfqAcceptV2, type RfqRequestV2 } from '@fondaco/protocol';
import { createHash } from 'node:crypto';
import { defaultDevnetOptions, startDevnet } from '@fondaco/devnet';
import { dev, gateCheck, keys, main, relayOnly } from '../src/cli.js';
import { acceptMismatch, bootstrapWallet, connectDevnet, demoPricer, flowSchedule, MakerSolver, MockRelay, parseLots, percentile, RefPrice, RelayClient, sampleRequests, serveQuotes, serveRelay, type MockRelayEvent } from '../src/index.js';

// MockRelay against the SDK's own client: the relay's quote checks (each refusal named as
// the Elixir relay names it, bad signatures counted), ranking and the accept of the best
// live quote with terms the SDK's accept check takes, fades, the gate's numbers, the CLI's
// gate-check and keys, and one `fondaco-solver dev` run with fills on an in-process devnet.

const key = (n: number) => solverKeyFromSecret(n.toString(16).padStart(64, '0'));
const relays: MockRelay[] = [];
const clients: RelayClient[] = [];
after(async () => {
  for (const c of clients) c.close();
  for (const r of relays) await r.stop();
});

async function setup(o: ConstructorParameters<typeof MockRelay>[0] = {}) {
  const relay = new MockRelay({ minWaitMs: 50, maxWaitMs: 300, ...o });
  relays.push(relay);
  await relay.start();
  const events: MockRelayEvent[] = [];
  relay.on((e) => events.push(e));
  const connect = async (solverId: string, n: number, register = true) => {
    const k = key(n);
    const token = register ? relay.register({ solverId, key: k }) : 'unregistered';
    const client = new RelayClient({ url: relay.url, token, solverId, key: k, log: () => undefined });
    clients.push(client);
    await client.connect();
    return client;
  };
  return { relay, events, connect };
}

const mid = () => ({ num: 5_000_000n, den: 100_000_000n });

test('schedules, sample requests and the percentile are deterministic', () => {
  assert.deepEqual(flowSchedule('steady', 3), [0, 1_000, 2_000]);
  assert.deepEqual(flowSchedule('burst', 12).slice(9, 11), [0, 5_000]);
  assert.deepEqual(flowSchedule('quiet', 2, 10), [0, 10]);
  const a = sampleRequests(20, { sides: ['buy', 'sell'], seed: 7 });
  assert.deepEqual(a, sampleRequests(20, { sides: ['buy', 'sell'], seed: 7 }));
  assert.ok(a.some((r) => r.side === 'buy') && a.some((r) => r.side === 'sell'), 'both sides drawn');
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95), 95);
});

test('quotes are checked as the relay checks them: wrong terms, too short a binding, a bad signature', async () => {
  const { relay, connect } = await setup({ dryRun: true }); // quotes only: the valid one is not accepted
  const probe = await connect('probe', 1);
  const errors: string[] = [];
  probe.on('error', (f: { message: string }) => void errors.push(f.message));
  let mode: 'terms' | 'expired' | 'badsig' | 'ok' = 'ok';
  probe.on('rfq.request', (req: RfqRequestV2) => {
    const q: QuoteFields = { network: req.network, relay: req.relay, requestId: req.requestId, appId: mode === 'terms' ? 'another-app' : req.appId, pair: req.pair, giveAmount: req.giveAmount, feeDecl: req.feeDecl, quoteId: `q-${mode}`, solverId: 'probe', wantAmount: '1000', settlement: 'solver_offer', expiresAt: Date.now() + (mode === 'expired' ? 5_000 : 90_000), uses: [], firm: true };
    probe.send({ type: 'rfq.quote', ...q, solverSig: signQuote(q, mode === 'badsig' ? key(99) : key(1)) });
  });
  const outcomes: Record<string, Awaited<ReturnType<MockRelay['request']>>> = {};
  for (const m of ['terms', 'expired', 'badsig', 'ok'] as const) {
    mode = m;
    outcomes[m] = await relay.request({ giveAmount: 5_000_000n });
  }
  assert.deepEqual(outcomes.terms!.refused.map((r) => r.reason), ['the quote does not repeat the request terms']);
  assert.deepEqual(outcomes.expired!.refused.map((r) => r.reason), ['quote must be binding for minDeadlineMs']);
  assert.deepEqual(outcomes.badsig!.refused.map((r) => r.reason), ['bad signature']);
  assert.equal(outcomes.ok!.quotes.length, 1);
  assert.equal(outcomes.ok!.refused.length, 0);
  // Each refusal reached the solver as the relay's `error` frame.
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(errors, ['the quote does not repeat the request terms', 'quote must be binding for minDeadlineMs', 'bad signature']);
  const s = relay.solverStats('probe');
  assert.equal(s.badSignatures, 1);
  assert.equal(s.quotes, 1);
  assert.equal(s.requests, 4);
  assert.equal(relay.gate('probe').checks.find((c) => c.id === 'no_bad_signatures')!.result, 'fail');
});

test('an unregistered token is refused at the upgrade, and a quote under another solverId is refused', async () => {
  const { relay, connect } = await setup();
  const ghost = new RelayClient({ url: relay.url, token: 'nobody', solverId: 'ghost', key: key(5), log: () => undefined });
  clients.push(ghost);
  void ghost.connect();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ghost.welcome, undefined, 'no welcome without a registered token');
  ghost.close();
  const a = await connect('solver-a', 2);
  a.on('rfq.request', (req: RfqRequestV2) => {
    const q: QuoteFields = { network: req.network, relay: req.relay, requestId: req.requestId, appId: req.appId, pair: req.pair, giveAmount: req.giveAmount, feeDecl: req.feeDecl, quoteId: 'q-1', solverId: 'solver-b', wantAmount: '1', settlement: 'solver_offer', expiresAt: Date.now() + 90_000, uses: [], firm: true };
    a.send({ type: 'rfq.quote', ...q, solverSig: signQuote(q, key(2)) });
  });
  const o = await relay.request({ giveAmount: 1_000_000n });
  assert.deepEqual(o.refused.map((r) => r.reason), ['solverId does not match the connection']);
});

test('the best live quote is accepted with terms the SDK takes; a leg without a chain is delivered unchecked', async () => {
  const { relay, events, connect } = await setup();
  const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
  const cheap = await connect('cheap', 3);
  const sharp = await connect('sharp', 4);
  serveQuotes(cheap, { price: demoPricer(mid, tokens, 300) });
  serveQuotes(sharp, { price: demoPricer(mid, tokens, 20) });
  const accepts: RfqAcceptV2[] = [];
  for (const [c, name] of [[cheap, 'cheap'], [sharp, 'sharp']] as const)
    c.on('rfq.accept', (a: RfqAcceptV2) => {
      accepts.push(a);
      assert.equal(name, 'sharp');
      // The accept's terms are what `serveRelay` checks against its own quote.
      assert.equal(acceptMismatch(a, c.sentQuote(a.quoteId)), null);
      c.send({ type: 'rfq.made', requestId: a.requestId, quoteId: a.quoteId, fillId: a.fillId, offer: 'swapoffer1demo', tx: '00', openings: [], proveMs: 1 });
    });
  const o = await relay.request({ giveAmount: 10_000_000n });
  assert.equal(o.quotes.length, 2);
  assert.equal(o.winner?.solverId, 'sharp');
  assert.equal(accepts.length, 1);
  assert.equal(o.fill?.state, 'delivered');
  assert.equal(o.fill?.checked, 'not checked on chain');
  assert.ok(events.some((e) => e.kind === 'made' && e.checked === 'not checked on chain'));
  assert.equal(relay.solverStats('sharp').delivered, 1);
  assert.equal(relay.solverStats('cheap').best, 0);
  // A sell is accepted too (no chain to say otherwise).
  const s = await relay.request({ side: 'sell', giveAmount: 100_000_000n });
  assert.equal(s.fill?.state, 'delivered');
});

test('an accepted quote with no leg before the make timeout is a fade', async () => {
  const { relay, connect } = await setup({ makeTimeoutMs: 300 });
  const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
  const fader = await connect('fader', 6);
  serveQuotes(fader, { price: demoPricer(mid, tokens) });
  const o = await relay.request({ giveAmount: 2_000_000n });
  assert.equal(o.fill?.state, 'faded');
  assert.equal(o.fill?.error?.class, 'solver_fade');
  assert.equal(o.fill?.error?.attributedTo, 'solver');
  assert.equal(relay.solverStats('fader').fades, 1);
  // A failed make job the solver reports is a fade too.
  fader.on('rfq.accept', (a: RfqAcceptV2 & { jobId: string }) => fader.jobResult(a.jobId, 'failed', { error: { class: 'insufficient_inventory', message: 'no lot' } }));
  const p = await relay.request({ giveAmount: 2_000_000n });
  assert.equal(p.fill?.state, 'faded');
  assert.match(p.fill!.error!.message, /no lot/);
});

test('dry run: quotes are recorded, never accepted; would-win and the gate numbers', async () => {
  const { relay, connect } = await setup({ dryRun: true });
  const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
  const c = await connect('dry', 7);
  assert.equal(c.welcome?.status, 'dry_run');
  serveQuotes(c, { price: demoPricer(mid, tokens) });
  let accepted = 0;
  c.on('rfq.accept', () => void accepted++);
  const r = await relay.run({ flow: 'steady', requests: 6, intervalMs: 20, sides: ['buy', 'sell'] });
  assert.equal(r.checked, 'not checked on chain');
  assert.ok(r.outcomes.every((o) => o.fill === null && o.winner === null && o.best?.solverId === 'dry'));
  assert.equal(accepted, 0);
  const s = relay.solverStats('dry');
  assert.equal(s.wouldWin, 6);
  assert.equal(s.wouldWinRate, 1);
  assert.ok(s.p95Ms !== null && s.p95Ms < 300, `p95 ${s.p95Ms}`);
  const g = relay.gate('dry');
  const byId = Object.fromEntries(g.checks.map((x) => [x.id, x.result]));
  assert.deepEqual(byId, { kyb_approved: 'not simulated', bond: 'not simulated', dry_run_duration: 'not simulated', dry_run_quotes: 'fail', dry_run_p95_ms: 'pass', no_bad_signatures: 'pass' });
  assert.equal(g.ok, false);
  // Ladders are signature-checked and acknowledged.
  assert.equal((await c.pushLadder(relay.pair('buy'), [[1_000_000n, 19_000_000n]], Date.now() + 6_000, 1)).ok, true);
  assert.equal(relay.solverStats('dry').ladders, 1);
});

test('fondaco-solver gate-check passes a well-behaved solver on 50 requests', async () => {
  const lines: string[] = [];
  const r = await gateCheck({ requests: 50, intervalMs: 10, quiet: true }, (l) => void lines.push(l));
  assert.equal(r.ok, true, lines.join('\n'));
  assert.equal(r.stats.quotes, 50);
  const text = lines.join('\n');
  assert.match(text, /\[PASS\] ≥ 50 dry-run quotes/);
  assert.match(text, /\[ -- \] dry run ≥ 48 h: cannot be simulated/);
});

test('fondaco-solver keys prints a usable key and the registration payload; unknown commands print usage', async () => {
  const lines: string[] = [];
  const k = keys({ id: 'bot-1', entity: 'acme' }, (l) => void lines.push(l));
  assert.equal(solverKeyFromSecret(k.secret).verifyingKey, k.verifyingKey);
  assert.deepEqual(k.registration, { id: 'bot-1', entityId: 'acme', name: 'bot-1', kind: 'rfq', publicKeys: [k.verifyingKey] });
  assert.ok(lines.some((l) => l.includes(`SOLVER_KEY_SECRET=${k.secret}`)));
  const usage: string[] = [];
  assert.equal(await main(['bogus'], (l) => void usage.push(l)), 2);
  assert.match(usage.join('\n'), /fondaco-solver gate-check/);
  await assert.rejects(main(['relay'], () => undefined), /--public-key/);
});

test('fondaco-solver dev: serveRelay fills on an in-process devnet, sponsored and finalized', { timeout: 120_000 }, async () => {
  const lines: string[] = [];
  const { stats } = await dev({ requests: 2, intervalMs: 500, out: (l) => void lines.push(l) });
  assert.equal(stats.quotes, 2, lines.join('\n'));
  assert.equal(stats.finalized, 2, lines.join('\n'));
  assert.equal(stats.fades, 0);
  assert.ok(lines.some((l) => /job +sponsor submitted/.test(l)), 'the signed sponsor job ran');
  assert.ok(lines.some((l) => /\(on chain\)/.test(l)));
});

test("a quote's feeDecl matches whatever order its keys are written in; another value or an extra key does not", async () => {
  const { relay, connect } = await setup({ dryRun: true });
  const probe = await connect('polyglot', 8);
  let mode: 'reordered' | 'extra' = 'reordered';
  probe.on('rfq.request', (req: RfqRequestV2) => {
    const q: QuoteFields = { network: req.network, relay: req.relay, requestId: req.requestId, appId: req.appId, pair: req.pair, giveAmount: req.giveAmount, feeDecl: req.feeDecl, quoteId: `q-${mode}`, solverId: 'polyglot', wantAmount: '1000', settlement: 'solver_offer', expiresAt: Date.now() + 90_000, uses: [], firm: true };
    // As a solver in another language may write it: the keys in another order, nested too.
    const d = req.feeDecl;
    const feeDecl = { appBps: d.appBps, protocolBps: d.protocolBps, token: { type: d.token.type, token: d.token.token }, ...(mode === 'extra' ? { note: 'x' } : {}) };
    probe.send({ type: 'rfq.quote', ...q, feeDecl, solverSig: signQuote(q, key(8)) });
  });
  const ok = await relay.request({ giveAmount: 5_000_000n });
  assert.equal(ok.refused.length, 0, JSON.stringify(ok.refused));
  assert.equal(ok.quotes.length, 1);
  mode = 'extra';
  const extra = await relay.request({ giveAmount: 5_000_000n });
  assert.deepEqual(extra.refused.map((r) => r.reason), ["feeDecl does not match the request's fees"]);
});

test('fondaco-solver relay grades the solver it registered under --id', { timeout: 30_000 }, async () => {
  const k = key(9);
  const lines: string[] = [];
  let client: RelayClient | undefined;
  const out = (l: string) => {
    lines.push(l);
    const token = /^ {2}SOLVER_TOKEN=(.+)$/.exec(l)?.[1];
    const url = lines.map((x) => /^ {2}RELAY_URL=(.+)$/.exec(x)?.[1]).find(Boolean);
    if (token && url) {
      client = new RelayClient({ url, token, solverId: 'acme', key: k, log: () => undefined });
      clients.push(client);
      void client.connect().then(() => serveQuotes(client!, { price: demoPricer(mid, { usdm: new MockRelay().pair('buy').give.token, night: new MockRelay().pair('buy').want.token }) }));
    }
  };
  const relay = await relayOnly({ port: 0, publicKey: k.verifyingKey, id: 'acme', requests: 3, flow: [0, 50, 100].map((atMs) => ({ atMs, request: { giveAmount: 2_000_000n } })), out });
  relays.push(relay);
  const text = lines.join('\n');
  assert.match(text, /Admission gate for acme /);
  assert.match(text, /3 valid quotes to 3 requests/);
});

test('a fill that ends while the relay balances its leg stays ended: no sponsor job, the coins given back', { timeout: 180_000 }, async () => {
  const devnet = await startDevnet({ ...defaultDevnetOptions({}), port: 0, blockTimeMs: 500, celestiaBlockMs: 2_000 });
  const relay = new MockRelay({ chain: { devnetUrl: devnet.url }, minWaitMs: 50, maxWaitMs: 2_000 });
  const stops: (() => unknown)[] = [];
  try {
    const k = key(10);
    const token = relay.register({ solverId: 'racer', key: k });
    await relay.start();
    stops.push(() => relay.stop());
    const seed = new Uint8Array(createHash('sha256').update('mock-relay-test:racer').digest());
    const conn = await connectDevnet({ url: devnet.url, seed, prover: 'mock' });
    const solver = new MakerSolver(conn.wallet, { solverId: 'racer', sealer: conn.sealer, reserveNight: 900_000n * 1_000_000n, minOfferMs: 60_000, maxSponsorDust: 10n ** 16n, feeMarginBlocks: 2 });
    await solver.start();
    stops.push(() => solver.stop());
    await bootstrapWallet(solver, conn, { night: 1_000_000n * 1_000_000n, lots: parseLots('200x2') });
    const ref = new RefPrice(relay.url, 1_000);
    await ref.start();
    stops.push(() => ref.stop());
    const client = new RelayClient({ url: relay.url, token, solverId: 'racer', key: k, log: () => undefined });
    stops.push(() => client.close());
    await client.connect();
    const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
    serveRelay(solver, client, { price: demoPricer(() => (ref.fresh() ? ref.mid : null), tokens) });

    // Hold the demo user, so the relay's balancing waits; once the leg is in, the solver
    // reports its make job failed, which ends the fill while the relay still holds the leg.
    let release!: () => void;
    (relay as unknown as { userLock: Promise<unknown> }).userLock = new Promise<void>((r) => (release = r));
    const makeJobs = new Map<string, string>();
    client.on('rfq.accept', (a: RfqAcceptV2 & { jobId: string }) => void makeJobs.set(a.fillId, a.jobId));
    const events: MockRelayEvent[] = [];
    relay.on((e) => {
      events.push(e);
      if (e.kind === 'made') client.jobResult(makeJobs.get(e.fillId)!, 'failed', { error: { class: 'internal', message: 'gave up' } });
      if (e.kind === 'fill') release();
    });
    const before = relay.userBalances()!.get(tokens.usdm);
    const o = await relay.request({ giveAmount: 2_000_000n });
    await new Promise((r) => setTimeout(r, 1_500)); // the balancing resumes after the release
    assert.equal(o.fill?.state, 'faded');
    assert.match(o.fill!.error!.message, /gave up/);
    assert.ok(events.some((e) => e.kind === 'made'), 'the leg arrived');
    assert.ok(!events.some((e) => e.kind === 'job' && e.job === 'sponsor'), 'no sponsor job for an ended fill');
    assert.equal(relay.solverStats('racer').fades, 1);
    assert.equal(relay.solverStats('racer').finalized, 0);
    assert.equal(relay.userBalances()!.get(tokens.usdm), before, "the leg's coins are the demo user's again");
  } finally {
    for (const s of stops.reverse()) await s();
    await devnet.stop();
  }
});
