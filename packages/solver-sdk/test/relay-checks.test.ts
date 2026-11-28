import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { quoteFormError, quotePayload, signedBy, signJobDispatch, solverKeyFromSecret, verifyJobDispatch, type JobDispatch, type RfqAcceptV2, type RfqRequestV2, type Token } from '@fondaco/protocol';
import {
  acceptMismatch,
  capDust,
  devSecret,
  expectMismatch,
  jobTokenKey,
  jobTokenKeyOf,
  feesMismatch,
  isLoopbackUrl,
  midBound,
  midOutsideBand,
  OnceGuard,
  parseMid,
  RefPrice,
  refPriceBandFromEnv,
  RelayClient,
  webhookPricer,
  type SentQuote,
} from '../src/index.js';

const key = (n: number) => solverKeyFromSecret(n.toString(16).padStart(64, '0'));

// A solver acts only on what it quoted (review A2): an accept's terms, the fees it
// carries, and a job dispatch's relay signature, which covers the job's payload.

const USDM = 'aa'.repeat(32);
const NIGHT = '00'.repeat(32);
// The tokens of the pair, with their kinds (the envelope's form): USDM shielded, NIGHT not.
const usdm: Token = { token: USDM, type: 'SHIELDED' };
const night: Token = { token: NIGHT, type: 'UNSHIELDED' };
const req: RfqRequestV2 = {
  type: 'rfq.request',
  network: 'undeployed',
  relay: `02${'11'.repeat(32)}`,
  requestId: 'rq_home-1_abc',
  appId: 'si-web',
  pair: { give: usdm, want: night },
  giveAmount: '25000000',
  settlements: ['solver_offer', 'user_offer'],
  minWaitMs: 300,
  maxWaitMs: 3000,
  minDeadlineMs: 60_000,
  feeDecl: { token: usdm, protocolBps: 4, appBps: 12 },
  notional: '25000000',
  dryRun: false,
  at: Date.now(),
};
const quote: SentQuote = { req, wantAmount: 480_000_000n, settlement: 'solver_offer', expiresAt: Date.now() + 60_000 };
const accept = (t: Partial<RfqAcceptV2['terms']> = {}): RfqAcceptV2 => ({
  type: 'rfq.accept',
  requestId: req.requestId,
  quoteId: 'q-1',
  fillId: 'fl_home-1_1',
  terms: {
    give: { token: NIGHT, amount: '480000000', kind: 'unshielded' },
    want: { token: USDM, amount: '25000000', kind: 'shielded' },
    receiver: { unshielded: 'ee'.repeat(32) },
    fees: [
      { label: 'protocol', token: USDM, amount: '10000', recipient: 'a:b' },
      { label: 'app', token: USDM, amount: '30000', recipient: 'c:d' },
    ],
    expiresAt: Date.now() + 300_000,
    ...t,
  },
});

test('an accept must carry the terms of our quote', () => {
  assert.equal(acceptMismatch(accept(), quote), null);
  assert.match(acceptMismatch(accept(), undefined)!, /not a quote of ours/);
  assert.match(acceptMismatch(accept({ give: { token: NIGHT, amount: '480000001', kind: 'unshielded' } }), quote)!, /give/);
  assert.match(acceptMismatch(accept({ want: { token: USDM, amount: '24999999', kind: 'shielded' } }), quote)!, /want/);
  // The request does not carry the user's address: the accept brings it, and it must be
  // one the token we pay can be received at.
  assert.equal(acceptMismatch(accept({ receiver: { unshielded: 'ff'.repeat(32) } }), quote), null);
  assert.match(acceptMismatch(accept({ receiver: { shielded: 'a:b' } }), quote)!, /receiver/);
  assert.match(acceptMismatch(accept({ receiver: {} }), quote)!, /receiver/);
  // The same raw type of the other kind is another token.
  assert.match(acceptMismatch(accept({ give: { token: NIGHT, amount: '480000000', kind: 'shielded' } }), quote)!, /give/);
  assert.match(acceptMismatch(accept({ want: { token: USDM, amount: '25000000', kind: 'unshielded' } }), quote)!, /want/);
  assert.match(acceptMismatch(accept({ expiresAt: Date.now() + 7_200_000 }), quote)!, /expiry/);
  assert.match(acceptMismatch(accept(), { ...quote, settlement: 'user_offer' })!, /solver_offer/);
});

test('fees stay within the declared bps of the leg in their token, in the pair\'s tokens', () => {
  // 16 bps of 25 USDM = 40000 (+1 per output for rounding).
  assert.equal(feesMismatch([{ token: USDM, amount: '40001' }], quote), null);
  assert.match(feesMismatch([{ token: USDM, amount: '40002' }], quote)!, /exceed/);
  assert.match(feesMismatch([{ token: USDM, amount: '40001' }, { token: USDM, amount: '2' }], quote)!, /exceed/);
  assert.match(feesMismatch([{ token: 'bb'.repeat(32), amount: '1' }], quote)!, /outside the pair/);
});

test('a job dispatch verifies only with its payload intact', () => {
  const relay = key(7);
  const job = {
    type: 'job.dispatch',
    jobId: 'jb_home-1_1',
    kind: 'fill',
    fillId: 'fl_home-1_1',
    offer: 'swapoffer1xyz',
    expectedLegs: { [USDM]: '25000000', [NIGHT]: '-480000000' },
    feeOutputs: [{ label: 'protocol', token: USDM, amount: '10000', recipient: 'a:b' }],
    deadline: Date.now() + 180_000,
  } as Omit<JobDispatch, 'relaySig'> as JobDispatch;
  job.relaySig = signJobDispatch(job, 'solver-a', relay);
  assert.ok(verifyJobDispatch(job, 'solver-a', relay.verifyingKey));
  assert.ok(!verifyJobDispatch(job, 'solver-b', relay.verifyingKey), 'another solver');
  assert.ok(!verifyJobDispatch({ ...job, offer: 'swapoffer1other' }, 'solver-a', relay.verifyingKey), 'another offer');
  assert.ok(!verifyJobDispatch({ ...job, feeOutputs: [{ ...job.feeOutputs[0]!, amount: '99999' }] }, 'solver-a', relay.verifyingKey), 'other fees');
  assert.ok(!verifyJobDispatch(job, 'solver-a', key(8).verifyingKey), 'another relay key');
});

test('off loopback the relay needs TLS and a pinned key; on loopback the devnet stack runs as before', () => {
  const o = { token: 't', solverId: 'solver-a', key: key(1) };
  assert.throws(() => new RelayClient({ ...o, url: 'http://relay.example.com:4000' }), /only https/);
  assert.throws(() => new RelayClient({ ...o, url: 'ws://10.0.0.7:4000' }), /only https/);
  assert.throws(() => new RelayClient({ ...o, url: 'https://relay.example.com' }), /relayPublicKey is required/);
  assert.doesNotThrow(() => new RelayClient({ ...o, url: 'https://relay.example.com', relayPublicKey: key(7).verifyingKey }));
  for (const url of ['http://localhost:4000', 'http://127.0.0.1:4000', 'http://[::1]:4000']) assert.doesNotThrow(() => new RelayClient({ ...o, url }), url);
  assert.ok(isLoopbackUrl('http://127.8.0.1:1') && !isLoopbackUrl('http://localhost.evil.com') && !isLoopbackUrl('http://128.0.0.1'));
  // Development secrets derived from labels: only for a relay on loopback.
  assert.equal(devSecret({}, 'QUOTE_KEY', 'si:quote-key:x', 'http://localhost:4000').length, 64);
  assert.equal(devSecret({ QUOTE_KEY: 'ab' }, 'QUOTE_KEY', 'si:quote-key:x', 'https://relay.example.com'), 'ab');
  assert.throws(() => devSecret({}, 'QUOTE_KEY', 'si:quote-key:x', 'https://relay.example.com'), /QUOTE_KEY is required/);
});

test('a quote binds at most maxQuoteTtlMs; an expired or reused quote is not acted on', () => {
  // The relay and the network this solver holds: the ones its quotes are bound to.
  const client = new RelayClient({ url: 'http://localhost:1', token: 't', solverId: 'solver-a', key: key(1), maxQuoteTtlMs: 120_000, relayPublicKey: req.relay, network: req.network });
  // A relay asking for a ten-minute binding quote gets none.
  assert.equal(client.quote({ ...req, minDeadlineMs: 600_000 }, { wantAmount: 1n, settlement: 'solver_offer', expiresAt: Date.now() + 605_000, quoteId: 'q-long' }), false);
  assert.equal(client.sentQuote('q-long'), undefined);
  // Asked for 60 s, offered a day: signed for at most the cap.
  assert.equal(client.quote(req, { wantAmount: 1n, settlement: 'solver_offer', expiresAt: Date.now() + 86_400_000, quoteId: 'q-capped' }), true);
  assert.ok(client.sentQuote('q-capped')!.expiresAt <= Date.now() + 120_000);
  // An accept of a quote that has expired.
  assert.match(acceptMismatch(accept(), { ...quote, expiresAt: Date.now() - 1 })!, /expired/);
  // One action per key: a second begin is refused while running and after success; a failure frees it.
  const once = new OnceGuard();
  assert.ok(once.begin('quote:q-1'));
  assert.ok(!once.begin('quote:q-1'));
  once.fail('quote:q-1');
  assert.ok(once.begin('quote:q-1'));
  once.done('quote:q-1');
  once.fail('quote:q-1');
  assert.ok(!once.begin('quote:q-1'), 'done stays done');
  // A job's DUST: the lower of what it asks and our cap.
  assert.equal(capDust('5', 10n), 5n);
  assert.equal(capDust('50', 10n), 10n);
  assert.equal(capDust(undefined, 10n), 10n);
  assert.equal(capDust('1e9', 10n), 10n);
});

test('a job may take only the tokens and amounts agreed (expect covers every token)', () => {
  const T = (tag: string, raw: string) => ({ tag, raw });
  const base = (entries: [ReturnType<typeof T>, bigint][]) => ({ imbalances: () => new Map(entries) }) as unknown as Parameters<typeof expectMismatch>[0];
  const userOffer = base([
    [T('shielded', USDM), 25_000_000n],
    [T('unshielded', NIGHT), -480_000_000n],
    [T('dust', 'dd'), -5n],
  ]);
  const night = jobTokenKey('unshielded', NIGHT);
  const usdm = jobTokenKey('shielded', USDM);
  const expect = { pays: { [night]: 480_000_000n }, receives: { [usdm]: 25_000_000n } };
  assert.equal(expectMismatch(userOffer, expect), null);
  assert.match(expectMismatch(userOffer, { ...expect, pays: { [night]: 479_999_999n } })!, /at most/);
  assert.match(expectMismatch(userOffer, { ...expect, receives: { [usdm]: 25_000_001n } })!, /at least/);
  // A third token the solver happens to hold is not on the list: refused.
  const third = base([...[...(userOffer.imbalances(0) as Map<ReturnType<typeof T>, bigint>)], [T('shielded', 'cc'.repeat(32)), -1n]]);
  assert.match(expectMismatch(third, expect)!, /did not agree to pay/);
  // The same raw type of the other kind is another token (lean/Model/LegKinds.lean).
  const otherKind = base([
    [T('shielded', USDM), 25_000_000n],
    [T('shielded', NIGHT), -480_000_000n],
  ]);
  assert.match(expectMismatch(otherKind, expect)!, /did not agree to pay/, 'takes the other kind of the agreed token');
  const both = base([
    [T('shielded', USDM), 25_000_000n],
    [T('unshielded', NIGHT), -480_000_000n],
    [T('shielded', NIGHT), -480_000_000n],
  ]);
  assert.match(expectMismatch(both, expect)!, /did not agree to pay/, 'takes the agreed amount in each kind');
  const paidInOtherKind = base([
    [T('unshielded', USDM), 25_000_000n],
    [T('unshielded', NIGHT), -480_000_000n],
  ]);
  assert.match(expectMismatch(paidInOtherKind, expect)!, /at least/, 'gives the other kind of the agreed token');
  assert.equal(jobTokenKeyOf({ token: USDM, type: 'SHIELDED' }), usdm);
  assert.equal(jobTokenKeyOf({ token: NIGHT, type: 'UNSHIELDED' }), night);
});

test('the reference mid is bounded: outside the band or a jump stops quoting', () => {
  const band = refPriceBandFromEnv({ REF_PRICE_MIN: '0.01', REF_PRICE_MAX: '0.5', REF_PRICE_MAX_MOVE_BPS: '500' });
  assert.deepEqual(parseMid('0.05'), { num: 5n, den: 100n });
  assert.equal(midOutsideBand({ num: 5n, den: 100n }, band, null), null);
  assert.match(midOutsideBand({ num: 1n, den: 1000n }, band, null)!, /below/);
  assert.match(midOutsideBand({ num: 6n, den: 10n }, band, null)!, /above/);
  assert.match(midOutsideBand({ num: 6n, den: 100n }, band, { num: 5n, den: 100n })!, /moved more than 500 bps/);
  assert.equal(midOutsideBand({ num: 51n, den: 1000n }, band, { num: 5n, den: 100n }), null);
  // RefPrice: a refused mid clears the quoting mid; the last good one is the reference.
  const ref = new RefPrice('http://localhost:1', 2_000, band);
  assert.ok(ref.offer({ num: 5n, den: 100n }) && ref.fresh());
  assert.ok(!ref.offer({ num: 1n, den: 10_000n }));
  assert.equal(ref.mid, null);
  assert.ok(!ref.fresh(), 'no quoting on a refused mid');
  assert.ok(ref.offer({ num: 5n, den: 100n }));
  // A real move past maxMoveBps is taken once it has held for confirmPolls polls; a
  // single outlier in between starts the count again.
  const moving = new RefPrice('http://localhost:1', 2_000, { ...band, confirmPolls: 3 });
  assert.ok(moving.offer({ num: 5n, den: 100n }));
  assert.ok(!moving.offer({ num: 7n, den: 100n }));
  assert.ok(!moving.offer({ num: 7n, den: 100n }));
  assert.ok(!moving.offer({ num: 9n, den: 100n }), 'another jump restarts the count');
  assert.ok(!moving.offer({ num: 9n, den: 100n }));
  assert.ok(moving.offer({ num: 9n, den: 100n }), 'held for 3 polls: taken');
  assert.ok(!moving.offer({ num: 6n, den: 10n }), 'max still bounds a held level');
  // Off loopback a band is required: the relay's feed alone is not trusted.
  assert.throws(() => new RefPrice('https://relay.example.com'), /price band/);
});

test('webhook prices above our bound are declined', async () => {
  let answer = '480000000';
  const srv = createServer((_q, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ wantAmount: answer })));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/price`;
    const ref = new RefPrice('http://localhost:1');
    ref.offer({ num: 5n, den: 100n }); // 0.05 USDM per NIGHT: 25 USDM is 500 NIGHT at mid
    const price = webhookPricer(url, { timeoutMs: 2_000, bound: midBound(ref, { usdm: USDM, night: NIGHT }, { toleranceBps: 0, available: () => 1_000_000_000n }) });
    assert.equal((await price(req))!.wantAmount, 480_000_000n);
    answer = '500000001';
    assert.equal(await price(req), null, 'above the mid');
    answer = '-5';
    assert.equal(await price(req), null);
    const poor = webhookPricer(url, { timeoutMs: 2_000, bound: midBound(ref, { usdm: USDM, night: NIGHT }, { toleranceBps: 100, available: () => 100n }) });
    answer = '480000000';
    assert.equal(await poor(req), null, 'above our inventory');
  } finally {
    srv.close();
  }
});

test('a quote is signed only for the relay and the network this solver holds, in the envelope\'s form', () => {
  const sent: any[] = [];
  const quoting = (o: { relayPublicKey?: string; network?: string }) => {
    const c = new RelayClient({ url: 'http://localhost:1', token: 't', solverId: 'solver-a', key: key(1), ...o });
    c.send = (f) => void sent.push(f);
    return c;
  };
  const price = { wantAmount: 480_000_000n, settlement: 'solver_offer' as const, expiresAt: Date.now() + 65_000, quoteId: 'q-1' };
  // No relay key yet (not connected, none configured), another relay's request, another network's.
  assert.equal(quoting({ network: req.network }).quote(req, price), false);
  assert.equal(quoting({ relayPublicKey: key(9).verifyingKey, network: req.network }).quote(req, price), false);
  assert.equal(quoting({ relayPublicKey: req.relay, network: 'mainnet' }).quote(req, price), false);
  assert.equal(quoting({ relayPublicKey: req.relay }).quote(req, price), false, 'no network of our own, and the relay has not said its');
  assert.equal(sent.length, 0, 'nothing was signed');

  assert.equal(quoting({ relayPublicKey: req.relay, network: req.network }).quote(req, price), true);
  const [q] = sent;
  // The request terms repeated, our price, firm, and a signature of ours that verifies.
  assert.deepEqual({ ...q, solverSig: undefined, expiresAt: undefined }, { type: 'rfq.quote', network: req.network, relay: req.relay, requestId: req.requestId, appId: req.appId, pair: req.pair, giveAmount: req.giveAmount, feeDecl: req.feeDecl, quoteId: 'q-1', solverId: 'solver-a', wantAmount: '480000000', settlement: 'solver_offer', expiresAt: undefined, uses: [], firm: true, solverSig: undefined });
  assert.equal(quoteFormError(q), null);
  assert.ok(signedBy(quotePayload(q), q.solverSig, [key(1).verifyingKey]));
  assert.ok(!signedBy(quotePayload({ ...q, wantAmount: '480000001' }), q.solverSig, [key(1).verifyingKey]));
});
