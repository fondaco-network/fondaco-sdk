import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encodeOfferFile, OfferFormatError } from '@fondaco/protocol';
import { buildUserOffer, classifyLedgerError, decodeOffer, ErasingSealer, fallibleContent, imbalances, offerId, openOffer, ShieldedWallet, wellFormed } from '../src/index.js';

// Offer inspection on the ledger's WASM: the conformance vector decodes to what
// crates/ledger-native expects, and every malformed input (not an offer file, not a
// transaction, cut short, with bytes appended) is a typed refusal: an OfferFormatError or a
// ledger error from `decodeOffer`, and `{ ok: false }` from `wellFormed`, which never throws.

const vector = JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/offer-undeployed.json', import.meta.url), 'utf8'));
const raw = new Uint8Array(Buffer.from(vector.txHex, 'hex'));

test('the conformance vector decodes as the Rust crate expects', () => {
  const d = decodeOffer(vector.offer);
  const e = vector.expected;
  assert.equal(d.offerId, e.offerId);
  assert.equal(d.ttl, e.ttl);
  assert.deepEqual(d.segments, e.segments);
  assert.equal(d.inputsCount, e.inputsCount);
  assert.equal(d.outputsCount, e.outputsCount);
  assert.equal(d.transientsCount, e.transientsCount);
  assert.deepEqual(d.deltas, e.deltas);
  assert.deepEqual(d.nullifiers, e.nullifiers);
  assert.equal(d.sizeBytes, e.sizeBytes);
  assert.deepEqual(imbalances(vector.offer), e.imbalances0);
  // The file and its raw bytes are the same offer.
  assert.deepEqual(decodeOffer(raw), d);
  assert.deepEqual(wellFormed(vector.offer, { networkId: vector.networkId }), { ok: true });
});

test('an offer for another network is network_mismatch', () => {
  const wf = wellFormed(vector.offer, { networkId: 'preprod' });
  assert.equal(wf.ok, false);
  assert.equal(!wf.ok && wf.error, 'network_mismatch');
});

test('malformed offer files and transactions are typed refusals; wellFormed never throws', () => {
  const files: [string, string][] = [
    ['empty', ''],
    ['no payload', 'swapoffer1'],
    ['bad checksum', `${vector.offer.slice(0, -1)}${vector.offer.endsWith('q') ? 'p' : 'q'}`],
    ['another hrp', encodeOfferFile(raw).replace(/^swapoffer/, 'xswapoffer')],
    ['mixed case', `S${vector.offer.slice(1)}`],
  ];
  for (const [why, s] of files) {
    assert.throws(() => decodeOffer(s), OfferFormatError, why);
    assert.throws(() => offerId(s), OfferFormatError, why);
    const wf = wellFormed(s, { networkId: 'undeployed' });
    assert.equal(!wf.ok && wf.error, 'decode', why);
  }
  const txs: [string, Uint8Array][] = [
    ['no bytes', new Uint8Array()],
    ['noise', Uint8Array.from({ length: 512 }, (_, i) => (i * 131 + 7) & 0xff)],
    ['the header and nothing else', new TextEncoder().encode('midnight:transaction[v12](signature[v2],proof,pedersen-schnorr[v1]):')],
    ['another tagged type', new TextEncoder().encode('midnight:intent[v6]:00')],
    ['cut in half', raw.subarray(0, raw.length >> 1)],
    ['one byte short', raw.subarray(0, raw.length - 1)],
    // Trailing bytes would be a second id for the same transaction: refused.
    ['bytes appended', new Uint8Array([...raw, 0])],
    ['the vector twice', new Uint8Array([...raw, ...raw])],
  ];
  for (const [why, bytes] of txs) {
    assert.throws(() => decodeOffer(bytes), /deserialize/i, why);
    assert.throws(() => decodeOffer(encodeOfferFile(bytes)), /deserialize/i, `${why}, as a file`);
    const wf = wellFormed(bytes, { networkId: 'undeployed' });
    assert.equal(wf.ok, false, why);
    assert.equal(!wf.ok && wf.error, 'decode', why);
  }
});

test('offer ids: the same for the file, its upper-case form and the raw bytes', () => {
  const id = offerId(raw);
  assert.equal(offerId(vector.offer), id);
  assert.equal(offerId(vector.offer.toUpperCase()), id);
  assert.equal(id, vector.expected.offerId);
  // An id needs no ledger: any bytes have one.
  assert.match(offerId(new Uint8Array()), /^[0-9a-f]{64}$/);
});

test('ledger errors classify by message; the unknown is "malformed"', () => {
  const cases: [string, string][] = [
    ["invalid network ID - expect 'preprod' found 'undeployed'", 'network_mismatch'],
    ['nullifier already present', 'input_spent'],
    ['double spend detected', 'input_spent'],
    ['DUST double spend: nullifier seen', 'dust_double_spend'],
    ['zero-knowledge proof did not verify', 'invalid_proof'],
    ['pedersen binding check failed', 'invalid_binding'],
    ['transaction too large', 'too_large'],
    ['exceeds the byte limit', 'too_large'],
    ['signature verification failed', 'invalid_signature'],
    ['intent ttl in the past', 'expired'],
    ['offer expired', 'expired'],
    ['transaction is not balanced', 'imbalance'],
    ['Unable to deserialize Transaction', 'decode'],
    ["expected header tag 'midnight:transaction'", 'decode'],
    ['', 'malformed'],
    ['something else entirely', 'malformed'],
  ];
  for (const [message, error] of cases) assert.equal(classifyLedgerError(message), error, message);
});

test('fallible content: any fallible section, or an unbalanced segment other than 0, is named', () => {
  type Tx = Parameters<typeof fallibleContent>[0];
  const imb = (bySeg: Record<number, [string, bigint][]>) => (seg: number) => new Map((bySeg[seg] ?? []).map(([tag, v]) => [{ tag, raw: 'aa' }, v]));
  const tx = (o: { fallibleOffer?: Map<number, unknown>; intents?: Map<number, unknown>; imb?: Record<number, [string, bigint][]> }) =>
    ({ fallibleOffer: o.fallibleOffer, intents: o.intents, imbalances: imb(o.imb ?? {}) }) as unknown as Tx;
  assert.equal(fallibleContent(tx({})), null);
  assert.equal(fallibleContent(tx({ fallibleOffer: new Map() })), null, 'an empty fallible map');
  assert.equal(fallibleContent(tx({ fallibleOffer: new Map([[1, {}]]) })), 'a fallible zswap section');
  const intent = (inputs: number, outputs: number) => ({ fallibleUnshieldedOffer: { inputs: new Array(inputs), outputs: new Array(outputs) } });
  assert.equal(fallibleContent(tx({ intents: new Map([[1, intent(0, 0)]]) })), null, 'an empty fallible unshielded offer');
  assert.equal(fallibleContent(tx({ intents: new Map([[2, intent(1, 0)]]) })), 'a fallible unshielded section in segment 2');
  assert.equal(fallibleContent(tx({ intents: new Map([[2, intent(0, 1)]]) })), 'a fallible unshielded section in segment 2');
  assert.equal(fallibleContent(tx({ intents: new Map([[3, {}]]), imb: { 3: [['shielded', 5n]] } })), 'an unbalanced segment 3');
  assert.equal(fallibleContent(tx({ intents: new Map([[3, {}]]), imb: { 3: [['dust', -5n]] } })), null, 'DUST may be unbalanced anywhere');
  assert.equal(fallibleContent(tx({ intents: new Map([[0, {}]]), imb: { 0: [['shielded', 5n]] } })), null, 'segment 0 is the offer itself');
});

test('openOffer keeps the raw bytes it was given', () => {
  const h = openOffer(vector.offer);
  assert.deepEqual(h.txBytes, raw);
  assert.equal(h.proofs, 'proven');
  assert.deepEqual(h.tx.serialize(), raw, 'the canonical form: re-serializing gives the same bytes');
});

// A shielded-only offer (a shielded pair, as the shielded privacy levels ask) carries an
// intent for its TTL alone: without one it could be completed at any later time, and the
// relay refuses it (scripts/privacy-e2e.mjs found this on the devnet).
test('a shielded-only offer has an intent with its TTL, and is well formed', async () => {
  const w = new ShieldedWallet(crypto.getRandomValues(new Uint8Array(32)));
  const ttl = new Date(Math.floor(Date.now() / 1000) * 1000 + 600_000);
  const o = buildUserOffer({ networkId: 'undeployed', ttl, shielded: w, gives: [], wants: [{ token: 'aa'.repeat(32), amount: 5_000_000n, kind: 'shielded' }] });
  const sealed = await new ErasingSealer().seal(o.tx);
  const bytes = sealed.serialize();
  assert.equal(decodeOffer(bytes).ttl, ttl.getTime(), 'the offer states its TTL');
  assert.equal(sealed.intents?.size ?? [...(sealed.intents ?? [])].length, 1, 'one intent');
  assert.deepEqual(wellFormed(bytes, { networkId: 'undeployed' }), { ok: true });
  assert.equal(fallibleContent(sealed as never), null, 'it settles entirely in its guaranteed section');
});
