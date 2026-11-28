import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeOfferFile, encodeOfferFile as protocolEncode } from '@fondaco/protocol';
import { encodeOfferFile, NoQuoteError, RelayError, SwapClient, SwapWalletError, type Accepted, type FillStatus, type QuoteResponse, type SwapProgress } from '../src/index.js';
import { mockRelay, NIGHT, RELAY_KEY, rfqResponse, stubWallet, USDM, WALLET, walletShielded, walletUnshielded, type RfqOverrides } from './mock-relay.js';

// The SDK against a mock Relay 1.0: request shapes and headers, both settlement paths
// and the sponsor path driven through a stub wallet, status over the WebSocket and by
// polling, the one-call swap, and limit offers.

let relay: Awaited<ReturnType<typeof mockRelay>>;
before(async () => {
  relay = await mockRelay();
});
after(() => relay.close());

// What the app's leg check was handed, per client: the mock's legs are not transactions.
const legChecks: unknown[][] = [];
const client = (o: Partial<ConstructorParameters<typeof SwapClient>[0]> = {}) =>
  new SwapClient({ relayUrl: relay.url + '/', appId: 'app-x', apiKey: 'key-x', pollMs: 50, checkLeg: (leg, expect) => void legChecks.push([leg, expect]), ...o });
/** The digest of a returned quote: what an accept names. */
const digestOf = (q: QuoteResponse, quoteId: string): string => q.quotes.find((x) => x.quoteId === quoteId)!.quoteDigest;

// The SDK executes only fills it quoted and accepted itself (review A3, fail closed):
// quote with `params`, the relay answering its default response as changed by `over`,
// then accept the quote `quoteId` by its digest, which the mock answers with `a`.
const buyParams = { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: WALLET.unshieldedHex } };
async function acceptedVia(c: SwapClient, quoteId: string, a: Accepted, params: Parameters<SwapClient['quote']>[0] = buyParams, over: RfqOverrides = {}): Promise<Accepted> {
  relay.accepts.set(quoteId, a);
  relay.state.over = over;
  try {
    const q = await c.quote(params);
    return await c.accept(q.requestId, digestOf(q, quoteId));
  } finally {
    relay.state.over = {};
  }
}
const withQuote = (wantAmount: string): RfqOverrides => ({ want: { 'q-2': wantAmount } });

const solverOffer = (fillId: string): Accepted => ({ fillId, clientToken: 'ct-1', requestId: 'rq-home-1-abc', settlement: 'solver_offer', solverId: 'solver-a', tx: 'abcd', offer: 'swapoffer1xyz', offerId: 'of-solver', dustMode: 'auto', estimatedDust: '3000', expiresAt: Date.now() + 300_000 });
const userOffer = (fillId: string, expiresAt: number, wants: NonNullable<Accepted['terms']>['wants']): Accepted => ({
  fillId,
  clientToken: 'ct-1',
  requestId: 'rq-home-1-abc',
  settlement: 'user_offer',
  solverId: 'solver-b',
  terms: { gives: [{ token: USDM, amount: '25000000', kind: 'shielded' }], wants, expiresAt },
  expiresAt,
});

test('network and quote: request shape, attribution and headers', async () => {
  const c = client({ referrer: 'ref-app' });
  const net = await c.network();
  assert.equal(net.paused, false);
  assert.deepEqual(net.referenceMid, ['2500000', '100000000']);
  assert.equal((await c.token('NIGHT')).kind, 'unshielded');

  const q = await c.quote({ give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: WALLET.unshieldedHex }, settlements: ['solver_offer', 'user_offer'], minWaitMs: 300, maxWaitMs: 2000, requestId: 'client-1' });
  const call = relay.to('POST', '/api/v2/rfq').at(-1)!;
  assert.deepEqual(call.body, {
    appId: 'app-x',
    pair: { give: 'USDM', want: 'NIGHT' },
    giveAmount: '25000000',
    receiver: { unshielded: WALLET.unshieldedHex },
    settlements: ['solver_offer', 'user_offer'],
    minWaitMs: 300,
    maxWaitMs: 2000,
    referrer: 'ref-app',
    requestId: 'client-1',
  });
  assert.equal(call.headers['x-si-app-key'], 'key-x');
  // The country is the edge's to set, never the client's (review R-C12).
  assert.equal(call.headers['x-si-country'], undefined);
  assert.equal(call.headers['content-type'], 'application/json');
  // Both quotes, checked: the attestation is the relay's, and names the best by its digest.
  assert.equal(q.attestation.quotesReceived, 2);
  assert.equal(q.attestation.relaySig.verifyingKey, RELAY_KEY.verifyingKey);
  const best = SwapClient.best(q)!;
  assert.equal(best.quoteId, 'q-2');
  assert.equal(best.quoteDigest, q.attestation.best);
  assert.equal(best.source, 'ladder');
  assert.equal(best.firm, false, 'derived from a ladder: indicative');
  assert.equal(best.spreadBps, 32);
  const firm = q.quotes.find((x) => x.quoteId === 'q-1')!;
  assert.ok(firm.firm && firm.solverSig, 'a firm quote comes with its solver\'s signature');

  // The operator's app sends no key and no referrer unless given.
  await client({ appId: 'si-web', apiKey: undefined }).quote({ give: 'NIGHT', want: 'USDM', amount: '100000000', receiver: { shielded: `${WALLET.cpk}:${WALLET.epk}` }, source: WALLET.unshieldedHex });
  const op = relay.to('POST', '/api/v2/rfq').at(-1)!;
  assert.equal(op.headers['x-si-app-key'], undefined);
  assert.equal(op.body.referrer, undefined);
  assert.equal(op.body.source, WALLET.unshieldedHex);
});

test('relay errors arrive as RelayError with the status and message', async () => {
  relay.state.paused = true;
  try {
    await assert.rejects(client().quote({ give: 'USDM', want: 'NIGHT', amount: 1n, receiver: { unshielded: WALLET.unshieldedHex } }), (e: unknown) => e instanceof RelayError && e.status === 503 && e.message === 'paused');
  } finally {
    relay.state.paused = false;
  }
  await assert.rejects(client({ apiKey: undefined }).quote({ give: 'USDM', want: 'NIGHT', amount: 1n, receiver: {} }), (e: unknown) => e instanceof RelayError && e.status === 401);
  // Accepting needs the request's client token, which the client keeps from its quote.
  await assert.rejects(client().accept('rq-home-1-abc', 'q-2'), (e: unknown) => e instanceof RelayError && e.status === 403);
  const c = client();
  await c.quote({ give: 'USDM', want: 'NIGHT', amount: 1n, receiver: { unshielded: WALLET.unshieldedHex } });
  // A quote is named by its digest; its quoteId alone names nothing.
  for (const name of ['nope', 'q-2']) await assert.rejects(c.accept('rq-home-1-abc', name), (e: unknown) => e instanceof RelayError && e.status === 404 && e.message === 'unknown quote');
});

test('execute, solver_offer: the wallet balances with DUST and submits', async () => {
  const w = stubWallet();
  const stages: string[] = [];
  const c = client();
  const r = await c.execute(w.api, await acceptedVia(c, 'q-1', solverOffer('fl-1')), { payFees: true, onStage: (s) => stages.push(s) });
  assert.deepEqual(w.calls.balance, [{ tx: 'abcd', options: { payFees: true } }]);
  assert.deepEqual(w.calls.submit, ['abcdff']);
  assert.deepEqual(relay.stages('fl-1'), ['wallet_opened', 'proved', 'submitted']);
  assert.deepEqual(stages, ['wallet_opened', 'proved', 'submitted']);
  assert.deepEqual(r, { fillId: 'fl-1', settlement: 'solver_offer', sponsored: false });
  assert.equal(relay.to('POST', '/api/v2/fills/fl-1/sponsor').length, 0);
});

test('execute, solver_offer, sponsored: the fee-less balance goes to /sponsor, the wallet does not submit', async () => {
  const w = stubWallet();
  const c = client();
  const r = await c.execute(w.api, await acceptedVia(c, 'q-1', solverOffer('fl-2')), { payFees: false });
  assert.deepEqual(w.calls.balance, [{ tx: 'abcd', options: { payFees: false } }]);
  assert.deepEqual(w.calls.submit, []);
  assert.deepEqual(relay.to('POST', '/api/v2/fills/fl-2/sponsor').map((c) => c.body), [{ tx: 'abcdff' }]);
  assert.deepEqual(relay.stages('fl-2'), ['wallet_opened', 'proved', 'submitted']);
  assert.deepEqual(r, { fillId: 'fl-2', settlement: 'solver_offer', sponsored: true, txId: 'tx-sponsored' });
});

test('execute, user_offer (buy): makeIntent from the terms, posted as an offer file with the terms TTL', async () => {
  const w = stubWallet();
  const expiresAt = Date.now() + 120_000;
  const c = client();
  const r = await c.execute(w.api, await acceptedVia(c, 'q-2', userOffer('fl-3', expiresAt, [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }])), { payFees: true });
  assert.deepEqual(w.calls.intent, [
    {
      inputs: [{ kind: 'shielded', type: USDM, value: 25_000_000n }],
      outputs: [{ kind: 'unshielded', type: NIGHT, value: 480_000_000n, recipient: walletUnshielded }],
      options: { intentId: 'random', payFees: false },
    },
  ]);
  const posted = relay.to('POST', '/api/v2/fills/fl-3/offer');
  assert.equal(posted.length, 1);
  const offer = decodeOfferFile(posted[0]!.body.offer);
  assert.deepEqual([...offer.tx], [0xde, 0xad, 0xbe, 0xef]);
  assert.deepEqual(relay.stages('fl-3'), ['wallet_opened', 'proved'], 'the solver submits, not the wallet');
  assert.deepEqual(r, { fillId: 'fl-3', settlement: 'user_offer', sponsored: false, offerId: 'of-1' });
  assert.deepEqual(w.calls.balance, []);
});

test('execute, user_offer (sell): the wanted USDM goes to the wallet\'s shielded address', async () => {
  const w = stubWallet();
  const accepted = userOffer('fl-4', Date.now() + 120_000, [{ token: USDM, amount: '9500000', kind: 'shielded', to: `${WALLET.cpk}:${WALLET.epk}` }]);
  accepted.terms!.gives = [{ token: NIGHT, amount: '400000000', kind: 'unshielded' }];
  const c = client();
  const sell = { give: 'NIGHT', want: 'USDM', amount: 400_000_000n, receiver: { shielded: `${WALLET.cpk}:${WALLET.epk}` } };
  await c.execute(w.api, await acceptedVia(c, 'q-2', accepted, sell, withQuote('9500000')), { payFees: true });
  assert.deepEqual(w.calls.intent[0]!.inputs, [{ kind: 'unshielded', type: NIGHT, value: 400_000_000n }]);
  assert.deepEqual(w.calls.intent[0]!.outputs, [{ kind: 'shielded', type: USDM, value: 9_500_000n, recipient: walletShielded }]);

  // A receiver other than the wallet's own (the one the user asked for) is kept, in the
  // wallet's address format.
  const other = 'ab'.repeat(32);
  const w2 = stubWallet();
  const c2 = client();
  await c2.execute(w2.api, await acceptedVia(c2, 'q-2', userOffer('fl-4b', Date.now() + 120_000, [{ token: NIGHT, amount: '1', kind: 'unshielded', to: other }]), { ...buyParams, receiver: { unshielded: other } }, withQuote('1')), { payFees: true });
  assert.match(w2.calls.intent[0]!.outputs[0].recipient, /^mn_addr_undeployed1/);
  assert.notEqual(w2.calls.intent[0]!.outputs[0].recipient, walletUnshielded);
});

test('execute: a rejection is reported and thrown as wallet_rejected; a failed proof is retried once', async () => {
  const rejected = stubWallet({ reject: true });
  const c = client();
  await assert.rejects(c.execute(rejected.api, await acceptedVia(c, 'q-1', solverOffer('fl-5')), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && e.failure === 'wallet_rejected');
  assert.deepEqual(relay.stages('fl-5'), ['wallet_opened', 'rejected']);

  const flaky = stubWallet({ proofFailOnce: true });
  await c.execute(flaky.api, await acceptedVia(c, 'q-1', solverOffer('fl-6')), { payFees: true });
  assert.equal(flaky.calls.balance.length, 2);
  assert.deepEqual(relay.stages('fl-6'), ['wallet_opened', 'proved', 'submitted']);

  const poor = stubWallet({ insufficient: true });
  const poorAccepted = await acceptedVia(c, 'q-2', userOffer('fl-7', Date.now() + 120_000, [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }]));
  await assert.rejects(c.execute(poor.api, poorAccepted, { payFees: true }), (e: unknown) => e instanceof SwapWalletError && e.failure === 'insufficient_funds');
  assert.deepEqual(relay.stages('fl-7'), ['wallet_opened', 'failed']);
  assert.equal(relay.to('POST', '/api/v2/fills/fl-7/offer').length, 0);
});

test('execute: what the wallet said reaches the relay only from a client that turned reporting on', async () => {
  const terms = () => userOffer('', Date.now() + 120_000, [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }]);
  const bodies = (fillId: string) => relay.to('POST', `/api/v2/fills/${fillId}/events`).map((c) => c.body as { stage: string; detail?: string });

  // By default the stage is reported and nothing else.
  const quiet = client();
  await assert.rejects(quiet.execute(stubWallet({ insufficient: true }).api, await acceptedVia(quiet, 'q-2', { ...terms(), fillId: 'fl-quiet' }), { payFees: true }), SwapWalletError);
  assert.deepEqual(bodies('fl-quiet'), [{ stage: 'wallet_opened' }, { stage: 'failed' }]);

  // With `reportWalletErrors`, the failure's class and the wallet's words go with it.
  const telling = client({ reportWalletErrors: true });
  await assert.rejects(telling.execute(stubWallet({ insufficient: true }).api, await acceptedVia(telling, 'q-2', { ...terms(), fillId: 'fl-telling' }), { payFees: true }), SwapWalletError);
  const [opened, failed] = bodies('fl-telling');
  assert.deepEqual(opened, { stage: 'wallet_opened' });
  assert.equal(failed!.stage, 'failed');
  assert.match(failed!.detail!, /^insufficient_funds: /);
  assert.ok(failed!.detail!.length <= 400);

  // A rejection in the wallet is the user's choice: its wording is never sent.
  await assert.rejects(telling.execute(stubWallet({ reject: true }).api, await acceptedVia(telling, 'q-1', solverOffer('fl-declined')), { payFees: true }), SwapWalletError);
  assert.deepEqual(bodies('fl-declined'), [{ stage: 'wallet_opened' }, { stage: 'rejected' }]);
});

test('track: the WebSocket pushes each state until final', async () => {
  relay.fills.set('fl-ws', { i: 0, states: [{ state: 'accepted' }, { state: 'dispatched' }, { state: 'submitted', txId: 't1' }, { state: 'finalized', txId: 't1', explorerUrl: 'http://explorer/tx/t1' }] });
  const seen: string[] = [];
  const st = await client({ pollMs: 1000 }).track('fl-ws', (s) => seen.push(s.state));
  assert.equal(st.state, 'finalized');
  assert.equal(st.explorerUrl, 'http://explorer/tx/t1');
  assert.deepEqual(seen, ['accepted', 'dispatched', 'submitted', 'finalized']);
  assert.equal(relay.to('WS', '/relay/v1/client').at(-1)?.query.get('fill'), 'fl-ws');
});

test('track: polling takes over when the WebSocket is refused; a failure is a final state', async () => {
  relay.state.refuseWs = true;
  try {
    relay.fills.set('fl-poll', { i: 0, states: [{ state: 'accepted' }, { state: 'dispatched' }, { state: 'failed', error: { class: 'solver_fade', message: 'job not claimed in time', attributedTo: 'solver' } }] });
    const seen: string[] = [];
    const st = await client().track('fl-poll', (s) => seen.push(s.state));
    assert.equal(st.state, 'failed');
    assert.equal(st.error?.class, 'solver_fade');
    assert.deepEqual(seen, ['accepted', 'dispatched', 'failed']);
    assert.ok(relay.to('GET', '/api/v2/fills/fl-poll').length >= 3);
  } finally {
    relay.state.refuseWs = false;
  }
  // Without a WebSocket at all, polling alone.
  relay.fills.set('fl-nows', { i: 0, states: [{ state: 'finalized' }] });
  const before = relay.to('WS', '/relay/v1/client').length;
  assert.equal((await client({ WebSocket: null }).track('fl-nows')).state, 'finalized');
  assert.equal(relay.to('WS', '/relay/v1/client').length, before);
  await assert.rejects(client().track('fl-unknown', undefined, { timeoutMs: 200 }), /not final/);
});

test('swap: quote, accept the best quote, the wallet step, track; progress at each step', async () => {
  const expiresAt = Date.now() + 120_000;
  relay.accepts.set('q-2', userOffer('fl-swap', expiresAt, [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }]));
  relay.fills.set('fl-swap', { i: 0, states: [{ state: 'offer_received', settlement: 'user_offer' }, { state: 'submitted', settlement: 'user_offer', txId: 't2' }, { state: 'finalized', settlement: 'user_offer', txId: 't2' }] });
  const w = stubWallet();
  const progress: SwapProgress['stage'][] = [];
  const r = await client().swap(w.api, { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: WALLET.unshieldedHex }, onProgress: (p) => progress.push(p.stage) });
  assert.equal(r.best.quoteId, 'q-2');
  assert.equal(r.status.state, 'finalized');
  assert.equal(r.executed.offerId, 'of-1');
  assert.deepEqual(relay.to('POST', '/api/v2/rfq/rq-home-1-abc/accept').at(-1)?.body, { quoteDigest: r.best.quoteDigest }, 'the quote by its digest; no dustMode for a user offer');
  assert.deepEqual(progress, ['quoting', 'quoted', 'accepted', 'wallet_opened', 'proved', 'offered', 'status', 'status', 'status']);
  // The RFQ's client token goes back on accept, the offer and every event; never on the RFQ.
  assert.equal(relay.to('POST', '/api/v2/rfq/rq-home-1-abc/accept').at(-1)?.headers['x-si-client-token'], 'ct-1');
  for (const p of ['/api/v2/fills/fl-swap/offer', '/api/v2/fills/fl-swap/events'])
    assert.ok(relay.to('POST', p).length > 0 && relay.to('POST', p).every((c) => c.headers['x-si-client-token'] === 'ct-1'), p);
  assert.equal(relay.to('POST', '/api/v2/rfq').at(-1)?.headers['x-si-client-token'], undefined);

  // A solver offer: accept carries the DUST mode; sponsored when the wallet does not pay.
  // Here the firm quote pays more: it is the best, and the attestation says so.
  relay.state.over = { want: { 'q-1': '490000000' } };
  relay.accepts.set('q-1', solverOffer('fl-swap2'));
  relay.fills.set('fl-swap2', { i: 0, states: [{ state: 'finalized' }] });
  try {
    const r2 = await client().swap(stubWallet().api, { give: 'USDM', want: 'NIGHT', amount: 1n, receiver: {}, payFees: false });
    assert.equal(r2.executed.sponsored, true);
    assert.equal(r2.best.quoteId, 'q-1');
    assert.deepEqual(relay.to('POST', '/api/v2/rfq/rq-home-1-abc/accept').at(-1)?.body, { quoteDigest: r2.best.quoteDigest, dustMode: 'sponsored' });

    // No quotes: attested as such, and no swap.
    relay.state.over = { none: true };
    await assert.rejects(client().swap(stubWallet().api, { give: 'USDM', want: 'NIGHT', amount: 1n, receiver: {} }), (e: unknown) => e instanceof NoQuoteError && e.response.attestation.best === null);
  } finally {
    relay.state.over = {};
  }
});

test('user_offer terms that differ from the quote are refused before the wallet signs (review A3)', async () => {
  const expiresAt = Date.now() + 120_000;
  const p = { give: 'USDM', want: 'NIGHT', amount: 25_000_000n, receiver: { unshielded: WALLET.unshieldedHex } };
  const cases: [string, NonNullable<Accepted['terms']>['wants']][] = [
    ['less than quoted', [{ token: NIGHT, amount: '479999999', kind: 'unshielded', to: WALLET.unshieldedHex }]],
    ['another receiver', [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: 'ee'.repeat(32) }]],
    ['another token', [{ token: USDM, amount: '480000000', kind: 'shielded', to: WALLET.unshieldedHex }]],
  ];
  for (const [why, wants] of cases) {
    const fillId = `fl-terms-${cases.findIndex((c) => c[0] === why)}`;
    relay.accepts.set('q-2', userOffer(fillId, expiresAt, wants));
    const c = client();
    const q = await c.quote(p);
    const accepted = await c.accept(q.requestId, digestOf(q, 'q-2'));
    const w = stubWallet();
    await assert.rejects(c.execute(w.api, accepted, { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /do not match the quote/.test(e.message), why);
    assert.equal(w.calls.intent.length, 0, `${why}: the wallet made no intent`);
    assert.equal(relay.to('POST', `/api/v2/fills/${fillId}/offer`).length, 0, `${why}: no offer posted`);
    assert.deepEqual(relay.stages(fillId), ['failed'], why);
  }
});

test('fail closed: a fill this client did not accept, or a relay without a client token, is refused', async () => {
  // An Accepted from anywhere but this client's own accept: nothing to check it against.
  const w = stubWallet();
  await assert.rejects(client().execute(w.api, userOffer('fl-foreign', Date.now() + 120_000, [{ token: NIGHT, amount: '480000000', kind: 'unshielded', to: WALLET.unshieldedHex }]), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /not a fill this client accepted/.test(e.message));
  await assert.rejects(client().execute(w.api, solverOffer('fl-foreign-2'), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /not a fill this client accepted/.test(e.message));
  assert.equal(w.calls.intent.length + w.calls.balance.length, 0, 'the wallet was never asked');

  // A relay that leaves the client token out (so the old check had nothing to compare).
  relay.state.rfqResponse = { ...(await client().quote(buyParams)), clientToken: undefined as unknown as string };
  try {
    await assert.rejects(client().quote(buyParams), (e: unknown) => e instanceof RelayError && /no client token/.test(e.message));
  } finally {
    relay.state.rfqResponse = undefined;
  }
});

test('terms are checked against what the user asked for, not the relay\'s echo of the pair; kinds and TTL too', async () => {
  const OTHER = 'bb'.repeat(32);
  const wants = [{ token: NIGHT, amount: '480000000', kind: 'unshielded' as const, to: WALLET.unshieldedHex }];
  const refused = async (why: string, a: Accepted) => {
    const c = client();
    const w = stubWallet();
    await assert.rejects(c.execute(w.api, await acceptedVia(c, 'q-2', a), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /do not match the quote/.test(e.message), why);
    assert.equal(w.calls.intent.length, 0, `${why}: the wallet made no intent`);
  };
  // The terms ask the wallet to give OTHER: the user asked for USDM. (A response that
  // itself claimed another pair would not get this far: its attestation is checked first.)
  const swapped = userOffer('fl-pair', Date.now() + 120_000, wants);
  swapped.terms!.gives = [{ token: OTHER, amount: '25000000', kind: 'shielded' }];
  await refused('the relay\'s pair', swapped);
  // USDM is shielded: an unshielded give of it is not what the user asked for.
  const kind = userOffer('fl-kind', Date.now() + 120_000, wants);
  kind.terms!.gives = [{ token: USDM, amount: '25000000', kind: 'unshielded' }];
  await refused('give kind', kind);
  await refused('expired TTL', userOffer('fl-ttl-past', Date.now() - 1_000, wants));
  await refused('TTL too far', userOffer('fl-ttl-far', Date.now() + 7_200_000, wants));
  // solver_offer: the accept must come from the quoted solver, with the quoted settlement.
  await refused('another solver', { ...solverOffer('fl-solver'), solverId: 'solver-z' });
  await refused('another settlement', { ...solverOffer('fl-settle'), solverId: 'solver-b' });
});

test('limit offers: post (makeIntent to the wallet\'s own address), book, cancel', async () => {
  const w = stubWallet();
  const c = client();
  const posted = await c.postLimitOffer(w.api, { give: { token: 'NIGHT', amount: 100_000_000n }, want: { token: 'USDM', amount: '3000000' } });
  assert.equal(posted.offerId, 'of-rest-1');
  assert.deepEqual(w.calls.intent[0], {
    inputs: [{ kind: 'unshielded', type: NIGHT, value: 100_000_000n }],
    outputs: [{ kind: 'shielded', type: USDM, value: 3_000_000n, recipient: walletShielded }],
    options: { intentId: 'random', payFees: false },
  });
  const call = relay.to('POST', '/api/v2/offers').at(-1)!;
  assert.equal(call.body.appId, 'app-x');
  assert.equal(call.headers['x-si-app-key'], 'key-x');
  assert.equal(call.body.offer, posted.offer);

  const book = await c.book();
  assert.deepEqual(book.map((o) => o.offerId), ['of-rest-1']);

  await c.cancelLimitOffer('of-rest-1');
  const del = relay.to('DELETE', '/api/v2/offers/of-rest-1').at(-1)!;
  assert.equal(del.query.get('appId'), 'app-x');
  assert.equal(del.headers['x-si-app-key'], 'key-x');
  // The operator's app has no key: its offers are cancelled with the token the post returned.
  assert.equal(posted.cancelToken, 'cx-1');
  await client({ appId: 'si-web', apiKey: undefined }).cancelLimitOffer('of-rest-1', posted.cancelToken);
  assert.equal(relay.to('DELETE', '/api/v2/offers/of-rest-1').at(-1)!.headers['x-si-client-token'], 'cx-1');

});

test('encodeOfferFile is @fondaco/protocol\'s, byte for byte', () => {
  for (const n of [0, 5, 3000]) {
    const tx = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);
    assert.equal(encodeOfferFile(tx), protocolEncode(tx));
  }
});

// Keeps the FillStatus import honest: the shape the mock sends is the SDK's.
const _typecheck: FillStatus = { fillId: 'f', requestId: 'r', state: 'accepted', solverId: 's', settlement: 'user_offer', quotesReceived: 0, timings: {}, txId: null, error: null };
void _typecheck;

// ---- the envelope: what the client checks before it relies on the relay (MIP draft §8, §10) ----

test('a response is used only after its checks: the relay key held, the terms asked, every quote', async () => {
  const body = { appId: 'app-x', pair: { give: 'USDM', want: 'NIGHT' }, giveAmount: '25000000' };
  const good = rfqResponse(body);
  const refused = (c: SwapClient, why: RegExp) => assert.rejects(c.quote(buyParams), (e: unknown) => e instanceof RelayError && e.status === 502 && why.test(e.message));
  const cases: [string, unknown, RegExp][] = [
    ['a quote changed after the attestation', { ...good, quotes: good.quotes.map((q) => (q.quoteId === 'q-2' ? { ...q, wantAmount: '999999999' } : q)) }, /quotesDigest/],
    ['a quote left out', { ...good, quotes: good.quotes.slice(0, 1) }, /quotesReceived/],
    ['a firm quote whose signature was cut', { ...good, quotes: good.quotes.map((q) => (q.firm ? { ...q, solverSig: { ...q.solverSig!, signature: '00'.repeat(64) } } : q)) }, /firm quote without a valid signature/],
    ['an attestation changed after signing', { ...good, attestation: { ...good.attestation, quotesReceived: 3 } }, /not signed by the relay key/],
    ['an attestation for another size', rfqResponse({ ...body, giveAmount: '1' }), /another size/],
    ['an attestation for another app', rfqResponse({ ...body, appId: 'app-y' }), /another app/],
    ['an attestation for the reverse pair', rfqResponse({ ...body, pair: { give: 'NIGHT', want: 'USDM' } }), /another pair/],
    ['no attestation', { ...good, attestation: undefined }, /attestation/],
    ['a digest beside a quote that is not its own', { ...good, quotes: good.quotes.map((q) => ({ ...q, quoteDigest: 'ab'.repeat(32) })) }, /digest that is not its own/],
  ];
  try {
    for (const [why, response, message] of cases) {
      relay.state.rfqResponse = response;
      await refused(client(), message).catch((e) => assert.fail(`${why}: ${e.message}`));
    }
  } finally {
    relay.state.rfqResponse = undefined;
  }

  // The key is the one this client holds: configured, or the relay's own from /network,
  // fetched before the exchange. Never the one that comes with the response.
  await client({ relayPublicKey: RELAY_KEY.verifyingKey, network: 'undeployed' }).quote(buyParams);
  await refused(client({ relayPublicKey: `02${'11'.repeat(32)}` }), /another key than the one this client holds/);
  await refused(client({ network: 'mainnet' }), /is on undeployed, not mainnet/);
});

test('solver_offer needs a check of the leg: without one the client asks for user_offer only', async () => {
  const c = client({ checkLeg: undefined });
  assert.deepEqual(c.settlements(), ['user_offer']);
  const q = await c.quote(buyParams);
  assert.deepEqual(relay.to('POST', '/api/v2/rfq').at(-1)!.body.settlements, ['user_offer']);
  assert.deepEqual(q.quotes.map((x) => x.settlement), ['user_offer']);
  await assert.rejects(c.quote({ ...buyParams, settlements: ['solver_offer'] }), /user_offer only/);
  assert.deepEqual(client().settlements(), ['solver_offer', 'user_offer']);
});

test('solver_offer: the leg is checked against the accepted quote before the wallet balances it', async () => {
  // The check is handed the leg, the opening of the user's output, and what the quote says.
  const seen: unknown[][] = [];
  const opening = { label: 'receive', type: USDM, nonce: '11'.repeat(32), value: '9500000', coinPublicKey: WALLET.cpk };
  const c = client({ checkLeg: (leg, expect) => void seen.push([leg, expect]) });
  const sell = { give: 'NIGHT', want: 'USDM', amount: 400_000_000n, receiver: { shielded: `${WALLET.cpk}:${WALLET.epk}` } };
  const w = stubWallet();
  await c.execute(w.api, await acceptedVia(c, 'q-1', { ...solverOffer('fl-leg'), openings: [opening] }, sell, { want: { 'q-1': '9500000' } }), { payFees: true });
  assert.deepEqual(seen, [
    [
      { tx: 'abcd', offer: 'swapoffer1xyz', openings: [opening] },
      { network: 'undeployed', give: { token: NIGHT, type: 'UNSHIELDED' }, giveAmount: '400000000', want: { token: USDM, type: 'SHIELDED' }, wantAmount: '9500000', receiver: sell.receiver, privacy: 'public' },
    ],
  ]);
  assert.equal(w.calls.balance.length, 1);

  // A leg that fails its check is never balanced, and the relay is told.
  const bad = client({
    checkLeg: () => {
      throw new Error('the leg takes 400000001 of the give token, not the quoted 400000000');
    },
  });
  const w2 = stubWallet();
  await assert.rejects(bad.execute(w2.api, await acceptedVia(bad, 'q-1', solverOffer('fl-leg-bad')), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /failed its check: the leg takes 400000001/.test(e.message));
  assert.deepEqual(w2.calls.balance, []);
  assert.deepEqual(relay.stages('fl-leg-bad'), ['failed'], 'reported like terms that do not match the quote');
});
