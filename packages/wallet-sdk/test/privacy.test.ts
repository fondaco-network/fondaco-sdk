import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { signFillReceipt, signingKeyFromSecret, type FillReceiptFields } from '@fondaco/protocol';
import { checkDisclosure, disclosureError, disclosureKey, disclosureLabel, disclosureLabelOf, newDisclosureRoot, openDisclosure, PrivacyUnavailableError, sealDisclosure, SwapClient, SwapWalletError, type Accepted, type DisclosureRecord } from '../src/index.js';
import { mockRelay, RELAY_KEY, SNIGHT, TSSIT, USDM, WALLET, stubWallet } from './mock-relay.js';

// Privacy levels in the SDK (docs/privacy-levels.md): the pair resolved before anything is
// sent (the shared vectors), what a shielded request sends, the relay's own refusal, the
// fail-closed checks before the wallet signs, and the compliant fill's disclosure record.

const vectors = JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/privacy-levels.json', import.meta.url), 'utf8'));

let relay: Awaited<ReturnType<typeof mockRelay>>;
before(async () => {
  relay = await mockRelay();
});
after(() => relay.close());

const legChecks: unknown[][] = [];
const client = (o: Partial<ConstructorParameters<typeof SwapClient>[0]> = {}) =>
  new SwapClient({ relayUrl: relay.url, appId: 'app-x', apiKey: 'key-x', pollMs: 50, checkLeg: (leg, expect) => void legChecks.push([leg, expect]), ...o });
const shieldedReceiver = { shielded: `${WALLET.cpk}:${WALLET.epk}` };
const withForms = async <T>(forms: Record<string, string>, f: () => Promise<T>): Promise<T> => {
  relay.state.forms = forms;
  try {
    return await f();
  } finally {
    relay.state.forms = {};
  }
};

test('the vectors: each pair resolved under its level, or refused, before anything is sent', async () => {
  for (const c of vectors.cases) {
    const before = relay.to('POST', '/api/v2/rfq').length;
    await withForms(c.shieldedForms, async () => {
      const p = client().resolve({ ...c.pair, privacy: c.privacy });
      const e = c.sdk;
      if (e.ok) assert.deepEqual(await p, { privacy: e.privacy, ...e.pair }, c.name);
      else if (e.error === 'bad_privacy') await assert.rejects(p, /unknown privacy level/, c.name);
      else await assert.rejects(p, (err: unknown) => err instanceof PrivacyUnavailableError && err.shieldedPair === null && err.privacy === c.privacy, c.name);
    });
    assert.equal(relay.to('POST', '/api/v2/rfq').length, before, `${c.name}: nothing sent`);
  }
});

test('a shielded quote: the shielded form asked for, no unshielded address, the level echoed', async () => {
  const q = await withForms({ NIGHT: 'SNIGHT' }, () =>
    client().quote({ give: 'USDM', want: 'NIGHT', amount: 25_000_000n, privacy: 'shielded', receiver: { ...shieldedReceiver, unshielded: WALLET.unshieldedHex }, source: WALLET.unshieldedHex }),
  );
  const call = relay.to('POST', '/api/v2/rfq').at(-1)!;
  assert.deepEqual(call.body.pair, { give: 'USDM', want: 'SNIGHT' });
  assert.equal(call.body.privacy, 'shielded');
  assert.deepEqual(call.body.receiver, shieldedReceiver, 'the unshielded receiver stays here');
  assert.equal(call.body.source, undefined);
  assert.equal(q.privacy, 'shielded');
  assert.deepEqual(q.resolved, { give: 'USDM', want: 'SNIGHT' });
  // The attested pair is the resolved one, both shielded.
  assert.deepEqual(q.attestation.pair.want, { token: SNIGHT, type: 'SHIELDED' });

  // A public quote sends no level at all (an older relay reads it as public anyway).
  const pub = await client().quote({ give: 'USDM', want: 'NIGHT', amount: 1n, receiver: { unshielded: WALLET.unshieldedHex } });
  assert.equal(relay.to('POST', '/api/v2/rfq').at(-1)!.body.privacy, undefined);
  assert.equal(pub.privacy, 'public');
  assert.deepEqual(pub.resolved, { give: 'USDM', want: 'NIGHT' });
});

test('a shielded level needs a shielded receiver; the relay\'s own refusal is a PrivacyUnavailableError', async () => {
  const n = relay.to('POST', '/api/v2/rfq').length;
  await assert.rejects(client().quote({ give: 'USDM', want: 'tsSIT', amount: 1n, privacy: 'shielded', receiver: { unshielded: WALLET.unshieldedHex } }), /needs a shielded receiver/);
  assert.equal(relay.to('POST', '/api/v2/rfq').length, n);

  relay.state.refusePrivacy = { shieldedPair: { give: 'USDM', want: 'SNIGHT' } };
  try {
    await assert.rejects(
      client().quote({ give: 'USDM', want: 'tsSIT', amount: 1n, privacy: 'compliant', receiver: shieldedReceiver }),
      (e: unknown) => e instanceof PrivacyUnavailableError && e.privacy === 'compliant' && e.shieldedPair?.want === 'SNIGHT' && e.pair.want === 'tsSIT',
    );
  } finally {
    relay.state.refusePrivacy = undefined;
  }
});

const shieldedPair = { give: 'USDM', want: 'tsSIT', amount: 25_000_000n, privacy: 'shielded' as const, receiver: shieldedReceiver };
async function accepted(c: SwapClient, quoteId: string, a: Accepted, params = shieldedPair) {
  relay.accepts.set(quoteId, a);
  const q = await c.quote(params);
  return c.accept(q.requestId, q.quotes.find((x) => x.quoteId === quoteId)!.quoteDigest);
}
const userOffer = (fillId: string, wantKind: 'shielded' | 'unshielded', giveKind: 'shielded' | 'unshielded' = 'shielded'): Accepted => ({
  fillId,
  clientToken: 'ct-1',
  requestId: 'rq-home-1-abc',
  settlement: 'user_offer',
  solverId: 'solver-b',
  terms: { gives: [{ token: USDM, amount: '25000000', kind: giveKind }], wants: [{ token: TSSIT, amount: '480000000', kind: wantKind, to: shieldedReceiver.shielded }], expiresAt: Date.now() + 120_000 },
  expiresAt: Date.now() + 120_000,
});

test('fail closed: a leg of the wrong kind under a shielded level is refused before the wallet signs', async () => {
  for (const [id, want, give] of [
    ['fl-p-want', 'unshielded', 'shielded'],
    ['fl-p-give', 'shielded', 'unshielded'],
  ] as const) {
    const c = client();
    const w = stubWallet();
    await assert.rejects(c.execute(w.api, await accepted(c, 'q-2', userOffer(id, want, give)), { payFees: true }), (e: unknown) => e instanceof SwapWalletError && /unshielded leg under privacy shielded/.test(e.message), id);
    assert.deepEqual(w.calls.intent, [], `${id}: the wallet was never asked`);
    assert.deepEqual(relay.stages(id), ['failed']);
  }

  // The leg check of a solver_offer is told the level.
  const c = client();
  legChecks.length = 0;
  const a: Accepted = { fillId: 'fl-p-leg', clientToken: 'ct-1', requestId: 'rq-home-1-abc', settlement: 'solver_offer', solverId: 'solver-a', tx: 'abcd', dustMode: 'auto', expiresAt: Date.now() + 60_000 };
  relay.state.over = { want: { 'q-1': '490000000' } };
  try {
    await c.execute(stubWallet().api, await accepted(c, 'q-1', a), { payFees: true });
  } finally {
    relay.state.over = {};
  }
  assert.equal((legChecks.at(-1)![1] as { privacy: string }).privacy, 'shielded');
  assert.deepEqual((legChecks.at(-1)![1] as { receiver: unknown }).receiver, shieldedReceiver);
});

const record = (fillId: string): DisclosureRecord => {
  const fields: FillReceiptFields = {
    network: 'undeployed',
    relay: RELAY_KEY.verifyingKey,
    fillId,
    requestId: 'rq-1',
    quoteDigest: 'ab'.repeat(32),
    pair: { give: { token: USDM, type: 'SHIELDED' }, want: { token: TSSIT, type: 'SHIELDED' } },
    giveAmount: '25000000',
    wantAmount: '480000000',
    feeAmounts: { protocol: '10000', app: '0' },
    settlement: 'user_offer',
    solverId: 'solver-b',
    privacy: 'compliant',
    txId: 'tx-1',
    finalizedAt: 1_790_000_000_000,
  };
  return {
    v: 1,
    ...fields,
    privacy: 'compliant',
    txId: 'tx-1',
    symbols: { give: 'USDM', want: 'tsSIT' },
    feeDecl: { token: { token: USDM, type: 'SHIELDED' }, protocolBps: 4, appBps: 0 },
    receiver: shieldedReceiver,
    receipt: { ...fields, relaySig: signFillReceipt(fields, RELAY_KEY) },
  };
};

test('the auditor\'s check: the receipt signed by the relay key, and the record saying what it says', () => {
  const r = record('fl-1');
  assert.equal(checkDisclosure(r, RELAY_KEY.verifyingKey), r);
  assert.match(disclosureError(r, signingKeyFromSecret('3f'.repeat(32)).verifyingKey)!, /not signed by this relay key/);
  // The user edits a readable field: it is no longer the receipt's.
  assert.equal(disclosureError({ ...r, wantAmount: '490000000' }, RELAY_KEY.verifyingKey), 'wantAmount is not the receipt\'s');
  assert.equal(disclosureError({ ...r, txId: 'tx-2' }, RELAY_KEY.verifyingKey), 'txId is not the receipt\'s');
  assert.equal(disclosureError({ ...r, pair: { ...r.pair, want: { token: SNIGHT, type: 'SHIELDED' } } }, RELAY_KEY.verifyingKey), 'pair is not the receipt\'s');
  // ...or the receipt itself: its signature no longer covers it.
  assert.match(disclosureError({ ...r, wantAmount: '490000000', receipt: { ...r.receipt, wantAmount: '490000000' } }, RELAY_KEY.verifyingKey)!, /not signed/);
  // What only the user knows is the user's word: not checked.
  assert.equal(disclosureError({ ...r, receiver: { shielded: 'aa:bb' } }, RELAY_KEY.verifyingKey), null);
});

test('disclosure: a period key opens its own label\'s records for that fill, and nothing else', async () => {
  const root = newDisclosureRoot();
  assert.match(root, /^[0-9a-f]{64}$/);
  const sealed = await sealDisclosure(record('fl-1'), root, 'audit/2026');
  assert.match(sealed, /^si-disclosure-v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(sealed.length <= 4096, 'fits the relay');
  assert.equal(disclosureLabelOf(sealed), 'audit/2026');

  const k2026 = await disclosureKey(root, 'audit/2026');
  assert.deepEqual(await openDisclosure(sealed, k2026, 'fl-1'), record('fl-1'));
  // Deterministic per root and label; another label, another key.
  assert.equal(await disclosureKey(Uint8Array.from(Buffer.from(root, 'hex')), 'audit/2026'), k2026);
  assert.notEqual(await disclosureKey(root, 'audit/2027'), k2026);

  await assert.rejects(openDisclosure(sealed, await disclosureKey(root, 'audit/2027'), 'fl-1'), /does not open/);
  await assert.rejects(openDisclosure(sealed, await disclosureKey(newDisclosureRoot(), 'audit/2026'), 'fl-1'), /does not open/);
  await assert.rejects(openDisclosure(sealed, k2026, 'fl-2'), /does not open/, 'bound to its fill');
  // Altered, or relabelled: neither opens.
  const [tag, label, body] = sealed.split('.');
  const flipped = body!.slice(0, 20) + (body![20] === 'A' ? 'B' : 'A') + body!.slice(21);
  await assert.rejects(openDisclosure(`${tag}.${label}.${flipped}`, k2026, 'fl-1'), /does not open/);
  const relabelled = `${tag}.${Buffer.from('audit/2027').toString('base64url')}.${body}`;
  await assert.rejects(openDisclosure(relabelled, await disclosureKey(root, 'audit/2027'), 'fl-1'), /does not open/);

  assert.equal(disclosureLabel(new Date(Date.UTC(2026, 11, 31))), 'audit/2026');
  await assert.rejects(sealDisclosure(record('fl-1'), root, 'Audit 2026'), /bad disclosure label/);
  await assert.rejects(disclosureKey('abcd', 'audit/2026'), /32 bytes/);
});

test('swap, compliant: the record is sealed once the fill is final and left with the relay', async () => {
  const root = newDisclosureRoot();
  relay.accepts.set('q-2', userOffer('fl-comp', 'shielded'));
  relay.fills.set('fl-comp', { i: 0, states: [{ state: 'submitted', settlement: 'user_offer', txId: 'tx-c' }, { state: 'finalized', settlement: 'user_offer', txId: 'tx-c', privacy: 'compliant', timings: { finalized: 1_790_000_000_000 } }] });
  const c = client();
  // Compliant needs a root, before anything is asked.
  await assert.rejects(c.swap(stubWallet().api, { ...shieldedPair, privacy: 'compliant' }), /needs disclosure options/);

  // No shielded receiver given: the wallet's own is used.
  const r = await c.swap(stubWallet().api, { give: 'USDM', want: 'tsSIT', amount: 25_000_000n, privacy: 'compliant', receiver: {}, disclosure: { root, label: 'audit/2026' } });
  assert.equal(r.privacy, 'compliant');
  assert.equal(r.status.privacy, 'compliant');
  assert.deepEqual(relay.to('POST', '/api/v2/rfq').at(-1)!.body.receiver, shieldedReceiver);
  const d = r.disclosure!;
  assert.equal(d.posted, true);
  assert.equal(d.label, 'audit/2026');
  assert.equal(relay.disclosures.get('fl-comp'), d.sealed);
  assert.equal(relay.to('POST', '/api/v2/fills/fl-comp/disclosure').at(-1)!.headers['x-si-client-token'], 'ct-1');

  // An auditor with the period key and the fill id.
  const posted = await client().disclosure('fl-comp');
  const opened = await openDisclosure(posted.record, await disclosureKey(root, 'audit/2026'), 'fl-comp');
  assert.deepEqual(opened, d.record);
  // ...checked against the relay's published key: the receipt holds, and so does the record.
  checkDisclosure(opened, RELAY_KEY.verifyingKey);
  assert.deepEqual(r.receipt, opened.receipt);
  assert.equal(opened.receipt.privacy, 'compliant');
  assert.equal(opened.txId, 'tx-c');
  assert.equal(opened.quoteDigest, r.best.quoteDigest);
  assert.equal(opened.wantAmount, r.best.wantAmount);
  assert.equal(opened.offerId, 'of-1');
  assert.equal(opened.finalizedAt, 1_790_000_000_000);
  assert.deepEqual(opened.symbols, { give: 'USDM', want: 'tsSIT' });

  // A post the relay refuses still hands the record back, to keep.
  relay.state.disclosureFail = true;
  relay.accepts.set('q-2', userOffer('fl-comp2', 'shielded'));
  relay.fills.set('fl-comp2', { i: 0, states: [{ state: 'finalized', settlement: 'user_offer', txId: 'tx-d' }] });
  try {
    const r2 = await client().swap(stubWallet().api, { ...shieldedPair, privacy: 'compliant', disclosure: { root } });
    assert.equal(r2.disclosure!.posted, false);
    assert.match(r2.disclosure!.postError!, /finalized/);
    assert.equal(r2.disclosure!.label, disclosureLabel());
  } finally {
    relay.state.disclosureFail = false;
  }
});

test('a finalized swap\'s receipt is checked against what this client asked and was quoted', async () => {
  const run = async (fillId: string) => {
    relay.accepts.set('q-2', userOffer(fillId, 'shielded'));
    relay.fills.set(fillId, { i: 0, states: [{ state: 'finalized', settlement: 'user_offer', txId: 'tx-r' }] });
    return client().swap(stubWallet().api, shieldedPair);
  };
  const h = relay.receiptHooks;
  const ok = await run('fl-r-ok');
  assert.ok(ok.receipt && !ok.receiptError);
  assert.equal(ok.receipt.quoteDigest, ok.best.quoteDigest);
  assert.equal(ok.receipt.txId, 'tx-r');
  assert.equal(ok.receipt.privacy, 'shielded');
  // The status stream never carries it: the client read the fill once more, with its token.
  const reads = relay.to('GET', '/api/v2/fills/fl-r-ok');
  assert.ok(reads.length > 0 && reads.at(-1)!.headers['x-si-client-token'] === 'ct-1');

  const cases: [string, () => void, RegExp][] = [
    ['fl-r-amount', () => (h.receiptFields = (f) => ({ ...f, wantAmount: '1' })), /states another wantAmount/],
    ['fl-r-level', () => (h.receiptFields = (f) => ({ ...f, privacy: 'public' })), /states another privacy/],
    ['fl-r-quote', () => (h.receiptFields = (f) => ({ ...f, quoteDigest: 'cd'.repeat(32) })), /states another quoteDigest/],
    ['fl-r-tx', () => (h.receiptFields = (f) => ({ ...f, txId: 'tx-other' })), /names another transaction/],
    ['fl-r-fees', () => (h.receiptFields = (f) => ({ ...f, feeAmounts: { ...f.feeAmounts, app: '999' } })), /states other fees/],
    ['fl-r-key', () => (h.receiptFields = (f) => ({ ...f, relay: signingKeyFromSecret('3f'.repeat(32)).verifyingKey })), /not signed by the relay key/],
    ['fl-r-sig', () => (h.receiptAfter = (r) => ({ ...r, wantAmount: '1' })), /not signed by the relay key/],
    ['fl-r-none', () => (h.receipts = false), /is missing/],
  ];
  for (const [id, set, why] of cases) {
    set();
    try {
      const r = await run(id);
      assert.equal(r.status.state, 'finalized', id);
      assert.equal(r.receipt, undefined, id);
      assert.match(r.receiptError!, why, id);
    } finally {
      h.receipts = true;
      h.receiptFields = (f) => f;
      h.receiptAfter = (r) => r;
    }
  }

  // Compliant without a receipt that holds: no record is made or posted, and the result says why.
  h.receiptFields = (f) => ({ ...f, wantAmount: '1' });
  try {
    relay.accepts.set('q-2', userOffer('fl-r-comp', 'shielded'));
    relay.fills.set('fl-r-comp', { i: 0, states: [{ state: 'finalized', settlement: 'user_offer', txId: 'tx-r' }] });
    const r = await client().swap(stubWallet().api, { ...shieldedPair, privacy: 'compliant', disclosure: { root: newDisclosureRoot() } });
    assert.equal(r.disclosure, undefined);
    assert.match(r.disclosureError!, /states another wantAmount/);
    assert.equal(relay.to('POST', '/api/v2/fills/fl-r-comp/disclosure').length, 0);
  } finally {
    h.receiptFields = (f) => f;
  }
});
