import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, detectWallets } from '@fondaco/connector';
import { DEMO_KEYS, DEMO_SCENARIOS, DemoChain, DemoRelay, DemoWallet, NoQuoteError, PrivacyUnavailableError, RelayError, SwapClient, SwapWalletError, decodeDemoTx, demoCheckLeg, encodeDemoTx, installDemoWallet, newDisclosureRoot, openDisclosure, disclosureKey, type DemoScenario, type SwapProgress } from '../src/index.js';

// Demo mode (docs/devex.md §2): the SDK against the in-process relay, chain and wallet,
// with the client's checks unchanged. Each test has a chain of its own and fast timings.

const FAST = { quoteMs: 5, proveMs: 5, stepMs: 5, chainMs: 20, callMs: 0 };
const USDM = 25_000_000n;

function setup(o: { scenario?: DemoScenario; balances?: Record<string, bigint>; checkLeg?: null } = {}) {
  const chain = new DemoChain(20);
  const relay = new DemoRelay({ scenario: o.scenario, timings: FAST, chain });
  const client = new SwapClient({ mode: 'demo', relay, pollMs: 20, ...(o.checkLeg === null ? { checkLeg: null } : {}) });
  const wallet = new DemoWallet({ balances: o.balances ?? { USDM: 1_000_000_000n, NIGHT: 5_000_000_000n }, chain, label: 'alice', proveMs: 1 });
  return { chain, relay, client, wallet };
}

test('a buy settles by the best quote (solver_offer), with every check on and a checked receipt', async () => {
  const { relay, client, wallet } = setup();
  const before = wallet.balances();
  const stages: string[] = [];
  const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver(), onProgress: (p: SwapProgress) => stages.push(p.stage === 'status' ? `status:${p.status.state}` : p.stage) });
  assert.equal(r.status.state, 'finalized');
  assert.equal(r.status.demo, true);
  assert.equal(r.quote.demo, true);
  assert.equal(r.best.settlement, 'solver_offer');
  assert.equal(r.best.firm, true);
  assert.ok(r.receipt, r.receiptError);
  assert.equal(r.receipt!.relaySig.verifyingKey, DEMO_KEYS.relay.verifyingKey);
  // 25 USDM at 0.025 USDM per NIGHT, less fees and a 25 bps spread: just under 1000 NIGHT.
  const got = wallet.balances().NIGHT! - before.NIGHT!;
  assert.equal(got.toString(), r.best.wantAmount);
  assert.ok(got > 990_000_000n && got < 1_000_000_000n, `${got}`);
  assert.equal(before.USDM! - wallet.balances().USDM!, USDM);
  assert.deepEqual(stages.slice(0, 4), ['quoting', 'quoted', 'accepted', 'wallet_opened']);
  assert.ok(stages.includes('status:finalized'));
  assert.ok(relay.calls.every((c) => c.status < 400), JSON.stringify(relay.calls));
  relay.close();
});

test('a sell, sponsored: the wallet balances without DUST and the relay submits', async () => {
  const { relay, client, wallet } = setup();
  const r = await client.swap(wallet.api, { give: 'NIGHT', want: 'USDM', amount: 1_000_000_000n, receiver: wallet.receiver(), payFees: false });
  assert.equal(r.status.state, 'finalized');
  assert.equal(r.executed.sponsored, true);
  assert.ok(r.executed.txId);
  assert.equal(r.status.txId, r.executed.txId);
  assert.ok(relay.calls.some((c) => c.path.endsWith('/sponsor')));
  relay.close();
});

test('without a leg check (a real wallet against the demo) it settles by user_offer through the job path', async () => {
  const { relay, client, wallet } = setup({ checkLeg: null });
  const states: string[] = [];
  const before = wallet.balances().NIGHT!;
  const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver(), onProgress: (p) => p.stage === 'status' && states.push(p.status.state) });
  assert.equal(r.best.settlement, 'user_offer');
  assert.equal(r.best.firm, false);
  assert.equal(r.status.state, 'finalized');
  assert.ok(r.receipt, r.receiptError);
  assert.equal((wallet.balances().NIGHT! - before).toString(), r.best.wantAmount);
  // The relay's state names, in its order (some may be skipped by a poll, never reordered).
  const order = ['accepted', 'offered', 'offer_received', 'dispatched', 'claimed', 'proving', 'submitted', 'finalized'];
  assert.deepEqual(states, [...states].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
  relay.close();
});

test('every scenario takes the error path the production relay takes', async () => {
  const outcome = async (scenario: DemoScenario) => {
    const { relay, client, wallet } = setup({ scenario });
    try {
      const params = { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver() } as const;
      if (scenario === 'privacy_unavailable') return await client.swap(wallet.api, { ...params, give: 'NIGHT', want: 'USDM', amount: 10n ** 9n, privacy: 'shielded' }).then(() => 'ok', (e) => e);
      return await client.swap(wallet.api, params).then((r) => r, (e) => e);
    } finally {
      relay.close();
    }
  };
  assert.deepEqual([...DEMO_SCENARIOS].sort(), ['declined', 'fade', 'happy', 'no_quote', 'paused', 'privacy_unavailable', 'reserve_race', 'ws_refused']);
  const noQuote = await outcome('no_quote');
  assert.ok(noQuote instanceof NoQuoteError);
  const paused = await outcome('paused');
  assert.ok(paused instanceof RelayError && paused.status === 503 && paused.message === 'paused');
  const declined = await outcome('declined');
  assert.ok(declined instanceof RelayError && declined.status === 403 && declined.message === 'request declined');
  const fade = await outcome('fade');
  assert.ok(fade instanceof RelayError && fade.status === 504, String(fade));
  const race = await outcome('reserve_race');
  assert.ok(race instanceof RelayError && race.status === 409 && race.message === 'a quote was already accepted');
  const ws = await outcome('ws_refused');
  assert.equal(ws.status.state, 'finalized');
  const priv = await outcome('privacy_unavailable');
  assert.ok(priv instanceof PrivacyUnavailableError, String(priv));
  assert.equal(priv.shieldedPair, null);
});

test('fade on the job path: the fill fails solver_fade, and a re-request succeeds', async () => {
  const { relay, client, wallet } = setup({ scenario: 'fade', checkLeg: null });
  const p = { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver() };
  const first = await client.swap(wallet.api, p);
  assert.equal(first.status.state, 'failed');
  assert.equal(first.status.error?.class, 'solver_fade');
  assert.equal(first.status.error?.attributedTo, 'solver');
  const second = await client.swap(wallet.api, p);
  assert.equal(second.status.state, 'finalized');
  relay.close();
});

test('ws_refused: the client polls, and still sees the fill to its end', async () => {
  const { relay, client, wallet } = setup({ scenario: 'ws_refused' });
  const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver() });
  assert.equal(r.status.state, 'finalized');
  assert.ok(relay.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v2/fills/')).length >= 2);
  relay.close();
});

test('wallet failures: a declined wallet and a wallet without funds fail the fill as the wallet says', async () => {
  const chain = new DemoChain(20);
  const relay = new DemoRelay({ timings: FAST, chain });
  const client = new SwapClient({ mode: 'demo', relay, pollMs: 20 });
  const declining = new DemoWallet({ chain, decline: true, balances: { USDM: 10n ** 9n } });
  await assert.rejects(client.swap(declining.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: declining.receiver() }), (e: unknown) => e instanceof SwapWalletError && e.failure === 'wallet_rejected');
  const broke = new DemoWallet({ chain, balances: { USDM: 1n } });
  await assert.rejects(client.swap(broke.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: broke.receiver() }), (e: unknown) => e instanceof SwapWalletError && e.failure === 'insufficient_funds');
  relay.close();
});

test('the shielded level: NIGHT is asked for as SNIGHT, and the compliant record seals and opens', async () => {
  const { relay, client, wallet } = setup({ checkLeg: null, balances: { USDM: 10n ** 9n } });
  const root = newDisclosureRoot();
  const r = await client.swap(wallet.api, { give: 'USDM', want: 'NIGHT', amount: USDM, receiver: {}, privacy: 'compliant', disclosure: { root } });
  assert.deepEqual(r.resolved, { give: 'USDM', want: 'SNIGHT' });
  assert.equal(r.status.state, 'finalized');
  assert.ok(r.disclosure?.posted, r.disclosureError ?? r.disclosure?.postError);
  assert.ok(wallet.balances().SNIGHT! > 0n);
  const posted = await client.disclosure(r.accepted.fillId);
  const opened = await openDisclosure(posted.record, await disclosureKey(root, r.disclosure!.label), r.accepted.fillId);
  assert.equal(opened.fillId, r.accepted.fillId);
  relay.close();
});

test('demoCheckLeg refuses a leg that pays less, or takes more, than the quote', () => {
  const expect = { network: 'demo', give: { token: 'd0'.repeat(32), type: 'SHIELDED' as const }, giveAmount: '100', want: { token: '00'.repeat(32), type: 'UNSHIELDED' as const }, wantAmount: '50', receiver: { unshielded: 'ab'.repeat(32) }, privacy: 'public' as const };
  const leg = (wantValue: string, takeValue = '100') => encodeDemoTx({ t: 'leg', id: 'x', fillId: 'f', solverId: 's', takes: [{ kind: 'shielded', type: 'd0'.repeat(32), value: takeValue }], gives: [{ kind: 'unshielded', type: '00'.repeat(32), value: wantValue, to: 'ab'.repeat(32) }], fees: [] });
  demoCheckLeg({ tx: leg('50'), openings: [] }, expect);
  assert.throws(() => demoCheckLeg({ tx: leg('49'), openings: [] }, expect), /does not pay/);
  assert.throws(() => demoCheckLeg({ tx: leg('50', '101'), openings: [] }, expect), /another give/);
  assert.throws(() => demoCheckLeg({ tx: 'deadbeef', openings: [] }, expect), /not a demo leg/);
  assert.equal(decodeDemoTx('deadbeef'), null);
});

test('a tampered attestation is refused by the client in demo mode too', async () => {
  const { relay, wallet } = setup();
  const tampering: typeof fetch = async (input, init) => {
    const res = await relay.fetch(input, init);
    if (!String(input).endsWith('/rfq')) return res;
    const body = await res.json();
    body.quotes[0].wantAmount = (BigInt(body.quotes[0].wantAmount) + 1n).toString();
    return new Response(JSON.stringify(body), { status: res.status });
  };
  const client = new SwapClient({ mode: 'demo', relay, fetch: tampering });
  await assert.rejects(client.quote({ give: 'USDM', want: 'NIGHT', amount: USDM, receiver: wallet.receiver() }), (e: unknown) => e instanceof RelayError && e.status === 502);
  relay.close();
});

test('the demo wallet connects through @fondaco/connector as an injected wallet', async () => {
  const chain = new DemoChain(20);
  const wallet = new DemoWallet({ chain, balances: { NIGHT: 7n } });
  const win: { midnight?: Record<string, unknown> } = {};
  installDemoWallet(win, wallet);
  const [found] = detectWallets(win as unknown as Window);
  assert.equal(found?.name, 'Demo wallet');
  const c = await connect(found!, 'demo');
  assert.equal(c.address, wallet.unshieldedHex);
  assert.equal((await c.api.getUnshieldedBalances())['00'.repeat(32)], 7n);
});

test('limit offers rest in the demo book and cancel by their token', async () => {
  const { relay, client, wallet } = setup();
  const posted = await client.postLimitOffer(wallet.api, { give: { token: 'NIGHT', amount: 100n }, want: { token: 'USDM', amount: 3n } });
  assert.equal((await client.book()).length, 1);
  await client.cancelLimitOffer(posted.offerId, posted.cancelToken);
  assert.equal((await client.book()).length, 0);
  relay.close();
});
