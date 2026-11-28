import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { attestationPayload, hex, ladderPayload, quotePayload, signedMessage } from '../src/envelope.js';
import { encodeJobDispatch } from '../src/relay.js';

// The payloads lean/Model/SignedEnvelope.lean prints for its bounded inputs (one field
// changed at a time, offer ids in both orders, boundary counts and rates). The model proves
// those payloads bind the object signed; these tests tie the model to this encoder.
const vectors = (name: string) => JSON.parse(readFileSync(new URL(`../../../../schemas/test-vectors/${name}`, import.meta.url), 'utf8'));
const v = vectors('envelope-model.json');

test('envelope model: every quote payload and signed message matches the model', () => {
  for (const q of v.quotes) {
    assert.equal(hex(quotePayload(q.fields)), q.payloadHex, JSON.stringify(q.fields));
    assert.equal(hex(signedMessage(quotePayload(q.fields))), q.messageHex);
  }
  assert.equal(v.quotes.length, 16);
});

test('envelope model: every ladder payload matches the model', () => {
  for (const l of v.ladders) assert.equal(hex(ladderPayload(l.fields)), l.payloadHex, JSON.stringify(l.fields));
  assert.equal(v.ladders.length, 8);
});

test('envelope model: every attestation payload matches the model', () => {
  for (const a of v.attestations) assert.equal(hex(attestationPayload(a.fields)), a.payloadHex, JSON.stringify(a.fields));
  assert.equal(v.attestations.length, 7);
});

// lean/Model/JobDispatch.lean's si:job:v3 payloads, including every change v2 did not sign.
test('job model: every dispatch payload matches the model', () => {
  const j = vectors('job-model.json');
  for (const d of j.dispatches) assert.equal(hex(encodeJobDispatch(d.fields, j.solverId)), d.payloadHex, JSON.stringify(d.fields));
  assert.equal(j.dispatches.length, 18);
});
