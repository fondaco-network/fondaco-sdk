import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { hex, payloadDigest, signingKeyFromSecret } from '../src/envelope.js';
import { fillReceiptFormError, fillReceiptPayload, signFillReceipt, verifyFillReceipt, type FillReceipt } from '../src/receipt.js';

// The relay's fill receipt against its vectors (schemas/test-vectors/fill-receipt.json).
const v = JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/fill-receipt.json', import.meta.url), 'utf8'));
const receipt = v.receipt as FillReceipt;
const relay = signingKeyFromSecret(v.relaySecret);

test('the payload and digest are the vector\'s, and its signature verifies under the relay key', () => {
  const payload = fillReceiptPayload(receipt);
  assert.equal(hex(payload), v.payloadHex);
  assert.equal(payloadDigest(payload), v.digest);
  assert.equal(relay.verifyingKey, receipt.relay);
  assert.equal(fillReceiptFormError(receipt), null);
  assert.ok(verifyFillReceipt(receipt, relay.verifyingKey));
  // A fresh signature over the same fields verifies too.
  assert.ok(verifyFillReceipt({ ...receipt, relaySig: signFillReceipt(receipt, relay) }, relay.verifyingKey));
});

test('one field changed, another key, a receipt naming another relay, or a malformed one: refused', () => {
  for (const r of v.rejected) assert.equal(verifyFillReceipt(r.receipt, relay.verifyingKey), false, r.field);
  const other = signingKeyFromSecret('3f'.repeat(32));
  // Held key ≠ the key that signed.
  assert.equal(verifyFillReceipt(receipt, other.verifyingKey), false);
  // Re-signed by another key that also names itself: still not the relay held.
  const forged = { ...receipt, relay: other.verifyingKey };
  assert.equal(verifyFillReceipt({ ...forged, relaySig: signFillReceipt(forged, other) }, relay.verifyingKey), false);
  for (const [k, bad] of [
    ['giveAmount', '0'],
    ['quoteDigest', 'xyz'],
    ['privacy', 'secret'],
    ['finalizedAt', 1.5],
    ['settlement', 'cash'],
  ] as const) {
    assert.equal(fillReceiptFormError({ ...receipt, [k]: bad }), k);
    assert.equal(verifyFillReceipt({ ...receipt, [k]: bad }, relay.verifyingKey), false, k);
  }
  assert.equal(verifyFillReceipt(null, relay.verifyingKey), false);
});
