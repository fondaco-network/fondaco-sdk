import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import {
  bech32mDecode,
  bech32mEncode,
  decodeOfferFile,
  OfferFormatError,
  encodeOfferFile,
  formatUnits,
  legsEqual,
  parseUnits,
} from '../src/index.js';

test('bech32m: BIP-350 vectors with empty data decode', () => {
  for (const s of ['A1LQFN3A', 'a1lqfn3a', '?1v759aa']) {
    assert.equal(bech32mDecode(s).bytes.length, 0);
  }
  assert.throws(() => bech32mDecode('a1lqfn3q'), /checksum/);
  assert.throws(() => bech32mDecode('A1lqfn3a'), /mixed case/);
});

test('bech32m: round-trips payloads far beyond 90 characters', () => {
  const bytes = new Uint8Array(40_000).map((_, i) => (i * 7919) & 0xff);
  const s = bech32mEncode('swapoffer', bytes);
  assert.ok(s.startsWith('swapoffer1'));
  assert.deepEqual(bech32mDecode(s).bytes, bytes);
});

test('offer file (MIP-0005): bech32m of the raw transaction; offerId = sha256 of those bytes', () => {
  const tx = new TextEncoder().encode('midnight:transaction[v9](signature[v1],proof,pedersen-schnorr[v1]):xyz');
  const file = encodeOfferFile(tx);
  assert.ok(file.startsWith('swapoffer1'));
  assert.deepEqual(bech32mDecode(file).bytes, tx);
  const a = decodeOfferFile(file);
  assert.deepEqual(a.tx, tx);
  assert.equal(a.offerId, createHash('sha256').update(tx).digest('hex'));
  assert.throws(() => decodeOfferFile(bech32mEncode('zswapoffer', tx)), /expected hrp 'swapoffer'/);
  assert.throws(() => decodeOfferFile(file.slice(0, -1) + (file.endsWith('q') ? 'p' : 'q')), OfferFormatError);
});

test('amounts: bigint decimal parsing', () => {
  assert.equal(parseUnits('100.000000', 6), 100_000_000n);
  assert.equal(parseUnits('0.5', 6), 500_000n);
  assert.equal(formatUnits(123_456_789n, 6), '123.456789');
  assert.equal(formatUnits(-5n, 2), '-0.05');
  assert.throws(() => parseUnits('1.0000001', 6));
  assert.ok(legsEqual(new Map([['a', 1n], ['b', 0n]]), new Map([['a', 1n]])));
  assert.ok(!legsEqual(new Map([['a', 1n]]), new Map([['a', 2n]])));
});
