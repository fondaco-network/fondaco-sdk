import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import type { RfqAcceptV2, RfqRequestV2, Token } from '@fondaco/protocol';
import {
  acceptMismatch,
  buyNight,
  capDust,
  DEVNET_EXIT_POLICY,
  envInt,
  ExitPolicy,
  feesMismatch,
  ladderJobExpect,
  LadderPublisher,
  midBound,
  midOutsideBand,
  parseLots,
  parseMid,
  parseRecipient,
  RefPrice,
  refPriceBandFromEnv,
  sellNight,
  skewBps,
  SolverError,
  validateOffer,
  webhookPricer,
  type RelayClient,
  type SentQuote,
} from '../src/index.js';

// What a solver refuses from the relay, a webhook or its own configuration: malformed
// amounts and terms, fee outputs that try to offset each other, bad prices and settings,
// and the arithmetic at its edges.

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
const terms = (): RfqAcceptV2['terms'] => ({
  give: { token: NIGHT, amount: '480000000', kind: 'unshielded' },
  want: { token: USDM, amount: '25000000', kind: 'shielded' },
  receiver: { unshielded: 'ee'.repeat(32) },
  fees: [{ label: 'protocol', token: USDM, amount: '10000', recipient: 'a:b' }],
  expiresAt: Date.now() + 300_000,
});
const accept = (t: RfqAcceptV2['terms']): RfqAcceptV2 => ({ type: 'rfq.accept', requestId: req.requestId, quoteId: 'q-1', fillId: 'fl-1', terms: t });

test('fees: negative, fractional or non-string amounts are refused, so none can offset another', () => {
  // Well over the 16 bps cap (40000), brought under it by a negative output.
  assert.match(feesMismatch([{ token: USDM, amount: '1040000' }], quote)!, /exceed/);
  assert.equal(
    feesMismatch(
      [
        { token: USDM, amount: '1040000' },
        { token: USDM, amount: '-1000000' },
      ],
      quote,
    ),
    'malformed fee amount',
  );
  for (const amount of ['-1', '1.5', '', ' 1', '0x10', '1e3', 10 as unknown as string, undefined as unknown as string, '1'.repeat(41)]) {
    assert.equal(feesMismatch([{ token: USDM, amount }], quote), 'malformed fee amount', JSON.stringify(amount));
  }
  assert.equal(feesMismatch([], quote), null, 'no fees');
  assert.equal(feesMismatch([{ token: USDM, amount: '0' }], quote), null, 'a zero fee');
  // Fees in the want token count against the want leg (16 bps of 480 NIGHT = 768000, +1).
  assert.equal(feesMismatch([{ token: NIGHT, amount: '768001' }], quote), null);
  assert.match(feesMismatch([{ token: NIGHT, amount: '768002' }], quote)!, /exceed/);
});

test('accepts: malformed terms are a reason, never a throw, and hex amounts are not ours', () => {
  assert.equal(acceptMismatch(accept(terms()), quote), null);
  // 0x1c9c3800 is 480000000: BigInt would take it and call it equal.
  for (const amount of ['0x1c9c3800', ' 480000000', '480000000 ', '', '480000000.0', '-480000000']) {
    assert.equal(acceptMismatch(accept({ ...terms(), give: { ...terms().give, amount } }), quote), 'malformed terms', JSON.stringify(amount));
    assert.equal(acceptMismatch(accept({ ...terms(), want: { ...terms().want, amount } }), quote), 'malformed terms', JSON.stringify(amount));
  }
  const broken: [string, unknown][] = [
    ['no terms', undefined],
    ['no give', { ...terms(), give: undefined }],
    ['no want', { ...terms(), want: null }],
    ['no receiver', { ...terms(), receiver: undefined }],
    ['fees not a list', { ...terms(), fees: 'none' }],
    ['numeric amount', { ...terms(), give: { ...terms().give, amount: 480000000 } }],
  ];
  for (const [why, t] of broken) assert.equal(acceptMismatch(accept(t as RfqAcceptV2['terms']), quote), 'malformed terms', why);
  assert.equal(acceptMismatch(accept({ ...terms(), fees: [{ label: 'app', token: USDM, amount: '-5', recipient: 'a:b' }] }), quote), 'malformed fee amount');
  assert.match(acceptMismatch(accept({ ...terms(), expiresAt: Number.NaN }), quote)!, /expiry/);
  assert.match(acceptMismatch(accept({ ...terms(), expiresAt: Date.now() - 1 }), quote)!, /expiry/);
  assert.match(acceptMismatch(accept({ ...terms(), receiver: {} }), quote)!, /receiver/);
  // An address for the other kind as well is not ours to judge: we pay the one for our token.
  assert.equal(acceptMismatch(accept({ ...terms(), receiver: { unshielded: 'ee'.repeat(32), shielded: 'c:e' } }), quote), null);
  assert.match(acceptMismatch(accept({ ...terms(), receiver: { shielded: 'c:e' } }), quote)!, /receiver/, 'no address for the token we pay');
  assert.match(acceptMismatch({ ...accept(terms()), requestId: 'rq-other' }, quote)!, /another request/);
});

test('ladder jobs: fee amounts are checked before anything else; an undecodable offer is refused', () => {
  const ladders = new LadderPublisher({} as RelayClient, [], () => null);
  const pair = { give: usdm, want: night };
  ladders.record(pair, [[10n ** 12n, 10n ** 12n]], Date.now() + 6_000);
  const refused = (fn: () => unknown, msg: RegExp) =>
    assert.throws(fn, (e: unknown) => e instanceof SolverError && e.error.class === 'invalid_offer' && msg.test(e.error.message));
  refused(() => ladderJobExpect(ladders, pair, 'swapoffer1qqqq', [{ label: 'protocol', token: USDM, amount: '-1000', recipient: 'a:b' }], { windowMs: 60_000 }), /malformed fee amount/);
  refused(() => ladderJobExpect(ladders, pair, 'swapoffer1qqqq', [{ label: 'protocol', token: USDM, amount: '1.5', recipient: 'a:b' }], { windowMs: 60_000 }), /malformed fee amount/);
  for (const offer of ['', 'swapoffer1qqqq', 'not an offer', 'zswapoffer1qqqqqqqqqq']) refused(() => ladderJobExpect(ladders, pair, offer, [], { windowMs: 60_000 }), /does not decode/);
});

test('ladders we published bound a job: other pairs, old ladders and sizes above the top pay nothing', () => {
  const pair = { give: usdm, want: night };
  const l = new LadderPublisher({} as RelayClient, [pair], () => null);
  assert.equal(l.maxOutput(pair, 10n, 60_000), null, 'none published');
  l.record(pair, [[100n, 1_000n], [200n, 1_900n]], Date.now() + 6_000);
  l.record(pair, [[100n, 1_100n]], Date.now() + 6_000);
  // An expired ladder outside the window does not count.
  l.record(pair, [[100n, 9_999n]], Date.now() - 120_000);
  assert.equal(l.maxOutput(pair, 100n, 60_000), 1_100n, 'the best live ladder');
  assert.equal(l.maxOutput(pair, 150n, 60_000), 1_450n, 'only the deeper ladder covers 150');
  assert.equal(l.maxOutput(pair, 201n, 60_000), null, 'above every top');
  assert.equal(l.maxOutput({ give: night, want: usdm }, 100n, 60_000), null, 'the reverse pair');
  assert.equal(l.maxOutput({ give: { ...usdm, type: 'UNSHIELDED' }, want: night }, 100n, 60_000), null, 'the same raw type of the other kind');
  assert.equal(l.maxOutput(pair, 0n, 60_000), null);
});

test('DUST caps: anything but a plain integer asks for nothing beyond our cap', () => {
  for (const asked of ['', '-1', '1.5', '0x10', ' 5', '1'.repeat(41)]) assert.equal(capDust(asked, 10n), 10n, JSON.stringify(asked));
  assert.equal(capDust('0', 10n), 0n);
  assert.equal(capDust('10', 10n), 10n);
});

test('shielded recipients: "cpk:epk" or a TypeError', () => {
  assert.deepEqual(parseRecipient('c0:e0'), { coinPublicKey: 'c0', encryptionPublicKey: 'e0' });
  for (const s of ['', ':', 'c0', 'c0:', ':e0']) assert.throws(() => parseRecipient(s), TypeError, JSON.stringify(s));
});

test('devnet lots: <NIGHT>[x<count>], positive, at most 1000 of them', () => {
  assert.deepEqual(parseLots('200x2,500'), [200_000_000n, 200_000_000n, 500_000_000n]);
  assert.deepEqual(parseLots(''), []);
  assert.deepEqual(parseLots('0.5x1, 1x1'), [500_000n, 1_000_000n]);
  assert.deepEqual(parseLots('200x0'), [], 'a count of zero is no lot');
  for (const spec of ['x3', '200x', '200xabc', '200x-1', '200x1.5', '200x2x3', '-200', 'abc', '200 x 2', '0x5', '200x99999', '1x1000,1x1']) {
    assert.throws(() => parseLots(spec), /LOTS/, spec);
  }
  assert.equal(parseLots('1x1000').length, 1000);
});

// ---- prices and settings ----

test('mids: only plain decimals parse; zero and negative ratios are outside any band', () => {
  assert.deepEqual(parseMid('0.05'), { num: 5n, den: 100n });
  assert.deepEqual(parseMid('2'), { num: 2n, den: 1n });
  assert.deepEqual(parseMid(' 2.50 '), { num: 250n, den: 100n });
  for (const s of ['', '.5', '-1', '+1', '1e3', '0x1', '1,5', '1.', `0.${'1'.repeat(19)}`, 'NaN']) assert.throws(() => parseMid(s), /not a decimal price/, JSON.stringify(s));
  assert.doesNotThrow(() => parseMid(`0.${'1'.repeat(18)}`));
  assert.equal(midOutsideBand({ num: 0n, den: 1n }, {}, null), 'not a positive price');
  assert.equal(midOutsideBand({ num: -5n, den: 100n }, {}, null), 'not a positive price');
  assert.equal(midOutsideBand({ num: 5n, den: 0n }, {}, null), 'not a positive price');
  assert.equal(midOutsideBand({ num: 5n, den: -100n }, {}, null), 'not a positive price');
});

test('settings: the price band and integer settings refuse what does not parse', () => {
  assert.deepEqual(refPriceBandFromEnv({}), {});
  assert.deepEqual(refPriceBandFromEnv({ REF_PRICE_MAX_MOVE_BPS: '250', REF_PRICE_CONFIRM_POLLS: '3' }), { maxMoveBps: 250, confirmPolls: 3 });
  for (const v of ['abc', '1.5', '-1', '0', '1e3', '0x10']) {
    assert.throws(() => refPriceBandFromEnv({ REF_PRICE_MAX_MOVE_BPS: v }), /REF_PRICE_MAX_MOVE_BPS/, v);
    assert.throws(() => refPriceBandFromEnv({ REF_PRICE_CONFIRM_POLLS: v }), /REF_PRICE_CONFIRM_POLLS/, v);
  }
  assert.throws(() => refPriceBandFromEnv({ REF_PRICE_MIN: 'cheap' }), /not a decimal price/);
  assert.throws(() => refPriceBandFromEnv({ REF_PRICE_MIN: '0.5', REF_PRICE_MAX: '0.1' }), /above REF_PRICE_MAX/);
  assert.throws(() => refPriceBandFromEnv({ REF_PRICE_MIN: '0' }), /above 0/);
  assert.doesNotThrow(() => refPriceBandFromEnv({ REF_PRICE_MIN: '0.1', REF_PRICE_MAX: '0.1' }), 'a band of one price');

  assert.equal(envInt({}, 'X', 7), 7);
  assert.equal(envInt({ X: '' }, 'X', 7), 7, 'an empty setting is unset');
  assert.equal(envInt({ X: ' 42 ' }, 'X', 7), 42);
  assert.equal(envInt({ X: '-3' }, 'X', 7, { min: -5 }), -3);
  for (const v of ['abc', '1.5', '1e3', '0x10', 'Infinity', '9'.repeat(16), '-1']) assert.throws(() => envInt({ X: v }, 'X', 7), /X must be an integer/, v);
  assert.throws(() => envInt({ X: '70000' }, 'X', 7, { max: 65_535 }), /\[0, 65535\]/);
  assert.throws(() => envInt({}, 'X', -1), /X must be an integer/, 'a bad fallback is caught too');
});

test('a mid that does not parse from the relay keeps the last good one and never throws out of the poll', async () => {
  let body = JSON.stringify({ referenceMid: ['5', '100'] });
  const srv: Server = createServer((q, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(q.url === '/api/v2/network' ? body : '{}'));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const ref = new RefPrice(url, 60_000, { maxMoveBps: 500 });
  try {
    await ref.start();
    assert.deepEqual(ref.mid, { num: 5n, den: 100n });
    for (const b of ['not json', 'null', JSON.stringify({ referenceMid: ['x', '1'] }), JSON.stringify({ referenceMid: ['1.5', '1'] }), JSON.stringify({ referenceMid: null }), JSON.stringify({ referenceMid: [] })]) {
      body = b;
      await (ref as unknown as { poll(): Promise<void> }).poll();
      assert.deepEqual(ref.mid, { num: 5n, den: 100n }, b);
    }
    body = JSON.stringify({ referenceMid: ['0', '1'] });
    await (ref as unknown as { poll(): Promise<void> }).poll();
    assert.equal(ref.mid, null, 'a zero mid is refused: no quoting');
    assert.equal(ref.refused, 'not a positive price');
  } finally {
    ref.stop();
    srv.close();
  }
});

test('webhook prices: anything but a positive integer string, in time, within the bound, is no quote', async () => {
  let reply: { status: number; body: string; delayMs?: number } = { status: 200, body: '{}' };
  const srv = createServer((_q, res) => {
    setTimeout(() => res.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body), reply.delayMs ?? 0);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/price`;
  const price = webhookPricer(url, { timeoutMs: 300, bound: () => 10n ** 12n });
  try {
    reply = { status: 200, body: JSON.stringify({ wantAmount: '480000000' }) };
    assert.deepEqual(await price(req), { wantAmount: 480_000_000n, settlement: 'solver_offer' });
    const none: [string, typeof reply][] = [
      ['HTML', { status: 200, body: '<html>oops</html>' }],
      ['empty', { status: 200, body: '' }],
      ['null', { status: 200, body: 'null' }],
      ['a 500 with a price', { status: 500, body: JSON.stringify({ wantAmount: '480000000' }) }],
      ['decline', { status: 200, body: JSON.stringify({ decline: true, wantAmount: '480000000' }) }],
      ['a number', { status: 200, body: JSON.stringify({ wantAmount: 480000000 }) }],
      ['zero', { status: 200, body: JSON.stringify({ wantAmount: '0' }) }],
      ['negative', { status: 200, body: JSON.stringify({ wantAmount: '-5' }) }],
      ['exponent', { status: 200, body: JSON.stringify({ wantAmount: '4.8e8' }) }],
      ['decimal', { status: 200, body: JSON.stringify({ wantAmount: '480000000.5' }) }],
      ['41 digits', { status: 200, body: JSON.stringify({ wantAmount: '1'.repeat(41) }) }],
      ['too slow', { status: 200, body: JSON.stringify({ wantAmount: '480000000' }), delayMs: 600 }],
    ];
    for (const [why, r] of none) {
      reply = r;
      assert.equal(await price(req), null, why);
    }
    reply = { status: 200, body: JSON.stringify({ wantAmount: '480000000' }) };
    // A settlement the request does not allow.
    assert.equal(await webhookPricer(url, { bound: () => 10n ** 12n, settlement: 'user_offer', timeoutMs: 300 })({ ...req, settlements: ['solver_offer'] }), null);
    // No bound (no fresh mid): no quote.
    assert.equal(await webhookPricer(url, { bound: () => null, timeoutMs: 300 })(req), null);
    // A bound that cannot evaluate the request (a malformed giveAmount) is no quote, not a throw.
    const ref = new RefPrice('http://localhost:1');
    ref.offer({ num: 5n, den: 100n });
    const bound = midBound(ref, { usdm: USDM, night: NIGHT }, { toleranceBps: 0, available: () => 10n ** 12n });
    assert.equal(await webhookPricer(url, { bound, timeoutMs: 300 })({ ...req, giveAmount: 'lots' }), null);
    assert.equal(bound({ ...req, pair: { give: usdm, want: { token: 'cc'.repeat(32), type: 'SHIELDED' } } }), null, 'outside the pair');
  } finally {
    // Pooled keep-alive sockets would otherwise still reach the handler.
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
  // Nobody listening.
  assert.equal(await price(req), null);
});

// ---- pricing and the exit policy at their edges ----

test('pricing: the full spread prices to zero; skew is bounded; an empty target never skews', () => {
  const mid = { num: 5n, den: 100n };
  const decl = { protocolBps: 4, appBps: 12 };
  assert.equal(buyNight(0n, decl, mid, 15), 0n);
  assert.equal(buyNight(25_000_000n, decl, mid, 10_000), 0n);
  assert.equal(buyNight(25_000_000n, { protocolBps: 0, appBps: 0 }, mid, 0), 500_000_000n);
  assert.equal(sellNight(0n, decl, mid, 30), 0n);
  assert.equal(sellNight(500_000_000n, { protocolBps: 0, appBps: 0 }, mid, 0), 25_000_000n);
  assert.ok(sellNight(500_000_000n, decl, mid, 0) < 25_000_000n, 'fees on top lower the payout');
  assert.equal(skewBps(0n, 0n, 50), 0);
  assert.equal(skewBps(10n, 5n, 50), 0, 'above target');
  assert.equal(skewBps(0n, 100n, 50), 50, 'empty: the full skew');
  assert.equal(skewBps(50n, 100n, 50), 25);
});

test('exit policy: closed at the cap and when the day\'s budget is spent; open again the next day', () => {
  const mid = { num: 5n, den: 100n };
  const day = 86_400_000;
  const t0 = Math.floor(Date.now() / day) * day + 1_000;
  const p = new ExitPolicy(DEVNET_EXIT_POLICY);
  const inv = { night: 1_000_000_000n, usdm: 100_000_000_000n };
  const open = p.evaluate(inv, mid, t0);
  assert.ok(open.open);
  // The ladder's rungs: inclusive upper bounds, nothing beyond the deepest.
  assert.equal(p.discountBps(1_000_000_000n, 1n, open), 30 + open.extraDiscountBps);
  assert.equal(p.discountBps(1_000_000_001n, 1n, open), 50 + open.extraDiscountBps);
  assert.equal(p.discountBps(20_000_000_001n, 1n, open), null, 'beyond the depth');
  assert.equal(p.discountBps(1n, DEVNET_EXIT_POLICY.dailyExitBudgetUsdm + 1n, open), null, 'over the budget left');

  const atCap = p.evaluate({ ...inv, night: DEVNET_EXIT_POLICY.capNight }, mid, t0);
  assert.equal(atCap.open, false);
  assert.equal(atCap.reason, 'NIGHT inventory at cap');
  assert.equal(p.discountBps(1n, 1n, atCap), null);

  p.record(DEVNET_EXIT_POLICY.dailyExitBudgetUsdm, t0);
  const spent = p.evaluate(inv, mid, t0 + 1);
  assert.equal(spent.open, false);
  assert.equal(spent.reason, 'daily exit budget used');
  assert.equal(spent.budgetLeftUsdm, 0n);
  // Over-recording does not underflow.
  p.record(1n, t0 + 2);
  assert.equal(p.evaluate(inv, mid, t0 + 3).budgetLeftUsdm, 0n);
  const next = p.evaluate(inv, mid, t0 + day);
  assert.ok(next.open, 'a new UTC day');
  assert.equal(next.budgetLeftUsdm, DEVNET_EXIT_POLICY.dailyExitBudgetUsdm);
});

test('exit policy: empty inventory, a NIGHT-heavy book widens, a thin float tightens; variant F prices at carry', () => {
  const mid = { num: 5n, den: 100n };
  const p = new ExitPolicy(DEVNET_EXIT_POLICY);
  const empty = p.evaluate({ night: 0n, usdm: 0n }, mid);
  assert.equal(empty.nightShareBps, 0);
  assert.equal(empty.hedgeRecommendationUsdm, 0n);
  // All NIGHT: 100% share (4 points of 10 above 60%: +5 × 20 bps) and no USDM float (+25).
  const heavy = p.evaluate({ night: 10_000_000_000n, usdm: 0n }, mid);
  assert.equal(heavy.nightShareBps, 10_000);
  assert.equal(heavy.extraDiscountBps, 5 * 20 + 25);
  assert.ok(heavy.hedgeRecommendationUsdm > 0n);
  assert.ok(heavy.signals.find((s) => s.signal === 'midnight_night_share')!.active);
  assert.ok(heavy.signals.find((s) => s.signal === 'usdm_float_below_floor')!.active);
  const f = new ExitPolicy({ ...DEVNET_EXIT_POLICY, variant: 'F', facility: { capNight: 10n ** 15n, carryBps: 70 } });
  const st = f.evaluate({ night: DEVNET_EXIT_POLICY.capNight, usdm: 10n ** 12n }, mid);
  assert.ok(st.open, 'the facility raises the cap');
  assert.equal(f.discountBps(10n ** 12n, 1n, st), 70 + st.extraDiscountBps, 'any size, at carry');
  const pub = f.publication(st) as { terms: { facility: { capNight: string } } };
  assert.equal(pub.terms.facility.capNight, String(10n ** 15n), 'bigints are published as strings');
});

test('validateOffer: an offer that does not decode is an invalid_offer, not a throw', () => {
  const t = { swapId: 's', give: { token: NIGHT, amount: '1' }, want: { token: USDM, amount: '1' }, fees: [], expiresAt: Date.now() + 60_000 };
  for (const offer of ['', 'swapoffer1', 'swapoffer1qqqqqqqqqqqqqq', `swapoffer1${'q'.repeat(400)}`, 'mn_addr_undeployed1qqqq']) {
    const v = validateOffer(offer, { networkId: 'undeployed', terms: t, openings: [], minRemainingMs: 0 });
    assert.equal(v.ok, false, offer);
    assert.equal(!v.ok && v.error.class, 'invalid_offer', offer);
  }
});
