import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hex, NoQuoteError, RelayError, SwapClient, SwapWalletError, unhex, type Accepted, type FillStatus, type QuoteResponse } from '../src/index.js';
import { mockRelay, networkInfo, NIGHT, rfqResponse, stubWallet, USDM, WALLET } from './mock-relay.js';

// The SDK against a relay (or a proxy in front of it) that answers badly: bodies that are
// not JSON or not the expected shape, terms that do not parse, status frames that are
// garbage or step back, fills that never end. Each is a typed error, refused before the
// wallet signs anything, or ignored; never a TypeError deep inside the SDK.

let relay: Awaited<ReturnType<typeof mockRelay>>;
before(async () => {
  relay = await mockRelay();
});
after(() => relay.close());

// The mock's legs are not transactions: the leg check an app supplies is a stub here.
const client = (o: Partial<ConstructorParameters<typeof SwapClient>[0]> = {}) => new SwapClient({ relayUrl: relay.url, appId: 'app-x', apiKey: 'key-x', pollMs: 50, checkLeg: () => undefined, ...o });
const buyParams = { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: WALLET.unshieldedHex } };
/** The digest of a returned quote: what an accept names. */
const digestOf = (q: QuoteResponse, quoteId: string): string => q.quotes.find((x) => x.quoteId === quoteId)!.quoteDigest;

/** A client whose every request gets this answer. */
const answering = (status: number, body: string, contentType = 'application/json') =>
  new SwapClient({ relayUrl: 'http://relay.invalid', appId: 'app-x', apiKey: 'k', WebSocket: null, fetch: async () => new Response(body, { status, headers: { 'content-type': contentType } }) });
/** A client whose RFQ gets this answer, from a relay whose `/network` is in order. */
const quoting = (body: string) =>
  new SwapClient({
    relayUrl: 'http://relay.invalid',
    appId: 'app-x',
    apiKey: 'k',
    WebSocket: null,
    checkLeg: () => undefined,
    fetch: async (url) => new Response(String(url).endsWith('/network') ? JSON.stringify(networkInfo()) : body, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
const relayError = (status: number, msg?: RegExp) => (e: unknown) => e instanceof RelayError && e.status === status && (!msg || msg.test(e.message));

test('answers that are not the relay\'s JSON are RelayErrors, never a TypeError', async () => {
  await assert.rejects(answering(502, '<html>Bad Gateway</html>', 'text/html').network(), relayError(502, /Bad Gateway/));
  await assert.rejects(answering(500, '').network(), relayError(500, /HTTP 500/));
  await assert.rejects(answering(503, '{"error":42}').network(), relayError(503, /HTTP 503/), 'an error that is not a string');
  await assert.rejects(answering(200, 'not json').network(), relayError(502, /not JSON/));
  await assert.rejects(answering(200, 'null').network(), relayError(502, /not a JSON object/));
  await assert.rejects(answering(200, '"ok"').network(), relayError(502, /not a JSON object/));
  await assert.rejects(answering(200, '42').network(), relayError(502, /not a JSON object/));
  await assert.rejects(answering(200, '').token('USDM'), relayError(502, /lists no tokens/));
  await assert.rejects(answering(200, '{"tokens":"USDM"}').token('USDM'), relayError(502, /lists no tokens/));
  // A /network that names no relay key or network leaves nothing to check a response against.
  await assert.rejects(answering(200, '{"tokens":[]}').token('USDM'), relayError(502, /no relay key or network/));
  await assert.rejects(answering(200, JSON.stringify({ ...networkInfo(), tokens: [] })).token('USDM'), /unknown token USDM/);
});

test('a failed /network is not cached: the next lookup asks again', async () => {
  let calls = 0;
  const c = new SwapClient({
    relayUrl: 'http://relay.invalid',
    appId: 'app-x',
    WebSocket: null,
    fetch: async () => {
      calls++;
      return calls === 1 ? new Response('', { status: 503 }) : new Response(JSON.stringify(networkInfo()), { status: 200 });
    },
  });
  await assert.rejects(c.token('USDM'), relayError(503));
  assert.equal((await c.token('USDM')).raw, USDM);
  await c.token(USDM);
  assert.equal(calls, 2, 'cached once it succeeded');
});

test('quote responses without a request id, a quote list or an attestation are refused', async () => {
  const body = (o: object) => JSON.stringify({ requestId: 'rq-1', clientToken: 'ct', quotes: [], ...o });
  await assert.rejects(quoting(body({ quotes: undefined })).quote(buyParams), relayError(502, /quote list/));
  await assert.rejects(quoting(body({ quotes: 'none' })).quote(buyParams), relayError(502, /quote list/));
  await assert.rejects(quoting(body({ requestId: undefined })).quote(buyParams), relayError(502, /request id/));
  await assert.rejects(quoting(body({ requestId: 7 })).quote(buyParams), relayError(502, /request id/));
  await assert.rejects(quoting(body({ clientToken: '' })).quote(buyParams), relayError(502, /no client token/));
  // A relay whose /network names no key or no network cannot be checked at all.
  await assert.rejects(answering(200, JSON.stringify({ tokens: [] })).quote(buyParams), relayError(502, /no relay key or network/));

  // Without an attestation, or with one that is not the relay's, nothing is relied on:
  // no swap, and the wallet is never asked.
  const w = stubWallet();
  const good = rfqResponse({ appId: 'app-x', pair: { give: 'USDM', want: 'NIGHT' }, giveAmount: '25000000' });
  const none = rfqResponse({ appId: 'app-x', pair: { give: 'USDM', want: 'NIGHT' }, giveAmount: '25000000' }, { none: true });
  for (const [why, response] of [
    ['no attestation', { requestId: 'rq-1', clientToken: 'ct', quotes: [] }],
    ['an attestation that is not an object', { ...none, attestation: 'signed, honest' }],
    ['a quote in an earlier form, beside a valid attestation of nothing', { ...none, quotes: [{ quoteId: 'q-1', solverId: 's', source: 'rfq', wantAmount: '1', settlement: 'solver_offer', feeDecl: { token: USDM, protocolBps: 4, appBps: 0 }, expiresAt: Date.now() + 60_000 }] }],
    ['a best that names none of the quotes', { ...good, attestation: { ...good.attestation, best: 'ab'.repeat(32) } }],
    ['quotes that are not objects', { ...good, quotes: [null, 5] }],
  ] as const) {
    await assert.rejects(quoting(JSON.stringify(response)).swap(w.api, buyParams), relayError(502, /failed its checks/), why);
  }
  // A valid answer with no quotes is not an error of the relay's: there is nothing to accept.
  await assert.rejects(quoting(JSON.stringify(none)).swap(w.api, buyParams), NoQuoteError);
  assert.equal(w.calls.intent.length + w.calls.balance.length, 0);
});

test('an accept without a fill id is refused', async () => {
  relay.accepts.set('q-2', { requestId: 'rq-home-1-abc', settlement: 'user_offer', solverId: 'solver-b', expiresAt: Date.now() + 60_000 } as unknown as Accepted);
  const c = client();
  const q = await c.quote(buyParams);
  await assert.rejects(c.accept(q.requestId, digestOf(q, 'q-2')), relayError(502, /no fill id/));
});

const userOffer = (fillId: string, terms: unknown): Accepted =>
  ({ fillId, clientToken: 'ct-1', requestId: 'rq-home-1-abc', settlement: 'user_offer', solverId: 'solver-b', terms, expiresAt: Date.now() + 120_000 }) as Accepted;
const goodTerms = () => ({
  gives: [{ token: USDM, amount: '25000000', kind: 'shielded' }],
  wants: [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }],
  expiresAt: Date.now() + 120_000,
});

async function executeAccepted(fillId: string, a: Accepted) {
  relay.accepts.set('q-2', a);
  const c = client();
  const q = await c.quote(buyParams);
  const accepted = await c.accept(q.requestId, digestOf(q, 'q-2'));
  const w = stubWallet();
  return { run: () => c.execute(w.api, accepted, { payFees: true }), w, stages: () => relay.stages(fillId) };
}

test('user_offer terms that do not parse are refused before the wallet signs, and the relay is told', async () => {
  const t = goodTerms;
  const cases: [string, unknown][] = [
    ['a give that is not a number', { ...t(), gives: [{ ...t().gives[0], amount: 'abc' }] }],
    ['a decimal give', { ...t(), gives: [{ ...t().gives[0], amount: '25000000.0' }] }],
    // 0x1c9c3800 is 480000000: BigInt would read it and call it the quote.
    ['a hex want', { ...t(), wants: [{ ...t().wants[0], amount: '0x1c9c3800' }] }],
    ['a numeric want', { ...t(), wants: [{ ...t().wants[0], amount: 480000000 }] }],
    ['a negative want', { ...t(), wants: [{ ...t().wants[0], amount: '-480000000' }] }],
    ['two gives', { ...t(), gives: [t().gives[0], t().gives[0]] }],
    ['no wants', { ...t(), wants: [] }],
    ['a TTL that is not a number', { ...t(), expiresAt: 'soon' }],
    ['a TTL of NaN', { ...t(), expiresAt: Number.NaN }],
    ['a want to nobody', { ...t(), wants: [{ ...t().wants[0], to: undefined }] }],
  ];
  for (const [i, [why, terms]] of cases.entries()) {
    const fillId = `fl-bad-terms-${i}`;
    const x = await executeAccepted(fillId, userOffer(fillId, terms));
    await assert.rejects(x.run(), (e: unknown) => e instanceof SwapWalletError && /do not match the quote/.test(e.message), why);
    assert.equal(x.w.calls.intent.length, 0, `${why}: the wallet made no intent`);
    assert.deepEqual(x.stages(), ['failed'], why);
  }
  // Terms missing altogether: the relay's fault, reported as failed.
  const x = await executeAccepted('fl-no-terms', userOffer('fl-no-terms', undefined));
  await assert.rejects(x.run(), relayError(502, /no terms/));
  assert.deepEqual(x.stages(), ['failed']);
  assert.equal(x.w.calls.intent.length, 0);
});

test('a solver_offer accept without a transaction is a RelayError, and the relay is told', async () => {
  const a = { fillId: 'fl-no-tx', clientToken: 'ct-1', requestId: 'rq-home-1-abc', settlement: 'solver_offer', solverId: 'solver-a', expiresAt: Date.now() + 300_000 } as Accepted;
  relay.accepts.set('q-1', a);
  const c = client();
  const q = await c.quote(buyParams);
  const accepted = await c.accept(q.requestId, digestOf(q, 'q-1'));
  const w = stubWallet();
  await assert.rejects(c.execute(w.api, accepted, { payFees: true }), relayError(502, /no transaction/));
  assert.equal(w.calls.balance.length, 0);
  assert.deepEqual(relay.stages('fl-no-tx'), ['failed']);
});

test('stage reports are best effort: a relay that fails them does not fail the wallet step', async () => {
  const a = { fillId: 'fl-events-down', clientToken: 'ct-1', requestId: 'rq-home-1-abc', settlement: 'solver_offer', solverId: 'solver-a', tx: 'abcd', expiresAt: Date.now() + 300_000 } as Accepted;
  relay.accepts.set('q-1', a);
  relay.state.eventsFail = true;
  try {
    const c = client();
    const q = await c.quote(buyParams);
    const accepted = await c.accept(q.requestId, digestOf(q, 'q-1'));
    const w = stubWallet();
    assert.deepEqual(await c.execute(w.api, accepted, { payFees: true }), { fillId: 'fl-events-down', settlement: 'solver_offer', sponsored: false });
    assert.equal(w.calls.submit.length, 1);
  } finally {
    relay.state.eventsFail = false;
  }
});

test('track: garbage frames, other fills\' frames, unknown states and steps back are ignored', async () => {
  relay.fills.set('fl-trk', { states: [{ state: 'submitted', txId: 'tx-1' }, { state: 'accepted' }, { state: 'finalized', txId: 'tx-1' }], i: 0 });
  relay.state.wsPrefix = [
    'not json',
    'pong',
    'null',
    '[]',
    JSON.stringify({ type: 'other' }),
    JSON.stringify({ type: 'fill.status', fillId: 'fl-someone-else', state: 'finalized' }),
    JSON.stringify({ type: 'fill.status', fillId: 'fl-trk', state: 'bogus' }),
    JSON.stringify({ type: 'fill.status', fillId: 'fl-trk' }),
  ];
  relay.state.wsPushMs = 30;
  try {
    const seen: string[] = [];
    const final = await client({ pollMs: 1_000 }).track('fl-trk', (s) => void seen.push(s.state), { timeoutMs: 5_000 });
    assert.equal(final.state, 'finalized');
    assert.deepEqual(seen, ['submitted', 'finalized']);
  } finally {
    relay.state.wsPrefix = [];
    relay.state.wsPushMs = 15;
  }
});

test('track: a fill that never ends times out; an abort ends it with its reason', async () => {
  relay.fills.set('fl-stuck', { states: [{ state: 'claimed' }], i: 0 });
  await assert.rejects(client().track('fl-stuck', undefined, { timeoutMs: 200 }), /fl-stuck not final after 200 ms/);
  // A fill the relay does not know (404 on every poll) also ends at the deadline.
  await assert.rejects(client({ WebSocket: null }).track('fl-unknown', undefined, { timeoutMs: 200 }), /not final/);
  const ctl = new AbortController();
  const p = client().track('fl-stuck', undefined, { signal: ctl.signal, timeoutMs: 10_000 });
  setTimeout(() => ctl.abort(new Error('the user left')), 50);
  await assert.rejects(p, /the user left/);
  // Aborted before the call: ends at once with the reason, without polling.
  const done = new AbortController();
  done.abort(new Error('gone'));
  const gets = relay.to('GET', '/api/v2/fills/fl-stuck').length;
  await assert.rejects(client().track('fl-stuck', undefined, { signal: done.signal, timeoutMs: 10_000 }), /gone/);
  assert.equal(relay.to('GET', '/api/v2/fills/fl-stuck').length, gets);
});

test('limit offers: an unknown token or an amount that is not a number is refused before the wallet', async () => {
  const w = stubWallet();
  const posts = relay.to('POST', '/api/v2/offers').length;
  await assert.rejects(client().postLimitOffer(w.api, { give: { token: 'DOGE', amount: 1n }, want: { token: 'USDM', amount: 1n } }), /unknown token DOGE/);
  await assert.rejects(client().postLimitOffer(w.api, { give: { token: 'NIGHT', amount: 'lots' }, want: { token: 'USDM', amount: 1n } }));
  assert.equal(w.calls.intent.length, 0);
  assert.equal(relay.to('POST', '/api/v2/offers').length, posts);
});

test('ids are URL-encoded in paths', async () => {
  await client().cancelLimitOffer('a/b?c#d');
  assert.equal(relay.to('DELETE', '/api/v2/offers/a%2Fb%3Fc%23d').length, 1);
  await assert.rejects(client().fill('x/../y'), relayError(404));
  assert.equal(relay.to('GET', '/api/v2/fills/x%2F..%2Fy').length, 1);
});

test('hex: unhex takes even-length hex only', () => {
  assert.deepEqual(unhex(''), new Uint8Array());
  assert.deepEqual(unhex('ABcd'), Uint8Array.of(0xab, 0xcd));
  for (const s of ['a', 'abc', 'zz', '0x00', ' 00', '00 ', 'gg']) assert.throws(() => unhex(s), TypeError, JSON.stringify(s));
  const b = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(unhex(hex(b)), b);
});

// Keeps the FillStatus import honest.
const _typecheck: Pick<FillStatus, 'state'> = { state: 'finalized' };
void _typecheck;
