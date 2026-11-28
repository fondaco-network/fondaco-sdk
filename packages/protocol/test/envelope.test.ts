import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  attestationPayload,
  checkResponse,
  encodeJobDispatch,
  EnvelopeError,
  feeAmounts,
  feeBase,
  feeDeclError,
  hex,
  indicativeWantAmount,
  interpolateLadder,
  isAmount,
  isCount,
  isIdentifier,
  isKey,
  isRate,
  ladderFormError,
  ladderPayload,
  messageDigest,
  normalizeKey,
  payloadDigest,
  quoteDigest,
  quoteFormError,
  quoteMatchesTerms,
  quotePayload,
  quotesDigest,
  signatureValid,
  signedBy,
  signedMessage,
  signingKeyFromSecret,
  signJobDispatch,
  signPayload,
  signQuote,
  verifyJobDispatch,
  type JobDispatch,
  type Quote,
  type RequestTerms,
  type Signature,
} from '../src/index.js';

// The RFQ quote envelope against its vectors (schemas/test-vectors/rfq-envelope.json),
// which the Rust crate and the Elixir relay check too.

const vectors = (name: string) => JSON.parse(readFileSync(new URL(`../../../../schemas/test-vectors/${name}`, import.meta.url), 'utf8'));
const v = vectors('rfq-envelope.json');
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));

test('envelope: every payload, digest, signed message and signature matches the vectors', () => {
  const cases: [string, Uint8Array, any][] = [
    ['quote', quotePayload(v.quote.fields), v.quote],
    ['quote with uses', quotePayload(v.quoteWithUses.fields), v.quoteWithUses],
    ['ladder', ladderPayload(v.ladder.fields), v.ladder],
    ...v.attestations.map((a: any): [string, Uint8Array, any] => [`attestation (${a.name})`, attestationPayload(a.attestation), a]),
  ];
  for (const [name, payload, vec] of cases) {
    assert.equal(hex(payload), vec.payloadHex, `${name}: payload`);
    assert.equal(payloadDigest(payload), vec.digest, `${name}: digest`);
    assert.equal(hex(signedMessage(payload)), vec.messageHex, `${name}: signed message`);
    assert.equal(hex(messageDigest(payload)), vec.h, `${name}: h`);
    for (const scheme of ['ecdsa_secp256k1_sha256', 'schnorr_bip340'] as const) {
      const sig: Signature = vec.signatures[scheme];
      assert.equal(sig.scheme, scheme);
      assert.ok(signatureValid(payload, sig), `${name}: ${scheme} verifies`);
      assert.ok(!signatureValid(Uint8Array.from([...payload, 0]), sig), `${name}: ${scheme} over other bytes`);
    }
  }
  assert.equal(hex(quotePayload(v.indicative.fields)), v.indicative.payloadHex);
  assert.equal(quoteDigest(v.indicative.fields), v.indicative.digest);
  // The message is the prefix, the payload's length in decimal, a colon, the payload.
  const p = unhex(v.quote.payloadHex);
  assert.equal(Buffer.from(signedMessage(p)).subarray(0, 28).toString(), `midnight_signed_message:${p.length}:`);
  assert.equal(Buffer.from(signedMessage(new Uint8Array())).toString(), 'midnight_signed_message:0:');
});

test('envelope: signing is deterministic under ECDSA and verifies under both schemes', () => {
  const p = unhex(v.quote.payloadHex);
  for (const scheme of ['ecdsa_secp256k1_sha256', 'schnorr_bip340'] as const) {
    const key = signingKeyFromSecret(v.keys.solver.secretHex, scheme);
    assert.equal(key.verifyingKey, v.keys.solver[scheme]);
    const sig = signPayload(p, key);
    assert.ok(signatureValid(p, sig));
    assert.ok(signedBy(p, sig, [v.keys.relay[scheme], key.verifyingKey]));
    assert.ok(!signedBy(p, sig, [v.keys.relay[scheme]]), 'valid, and not one of the keys held');
  }
  // RFC 6979 and a low s: the vector's signature, every time.
  assert.deepEqual(signQuote(v.quote.fields, signingKeyFromSecret(v.keys.solver.secretHex)), v.quote.signatures.ecdsa_secp256k1_sha256);
  // A firm quote's signature does not carry over to the same fields as an indicative quote.
  assert.ok(!signatureValid(quotePayload({ ...v.quote.fields, firm: false }), v.quote.signatures.ecdsa_secp256k1_sha256));
  // `uses` is order-free; an ECDSA s is always in the lower half.
  assert.equal(hex(quotePayload({ ...v.quoteWithUses.fields, uses: [...v.quoteWithUses.fields.uses].reverse() })), v.quoteWithUses.payloadHex);
  const half = (0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - 1n) / 2n;
  for (let i = 0; i < 64; i++) {
    const sig = signPayload(Uint8Array.from([i]), signingKeyFromSecret(v.keys.relay.secretHex));
    assert.ok(BigInt(`0x${sig.signature.slice(64)}`) <= half);
  }
});

test('envelope: signatures that must be rejected are, without a throw', () => {
  const p = unhex(v.invalid.signatures.payloadHex);
  assert.ok(signatureValid(p, v.quote.signatures.ecdsa_secp256k1_sha256));
  for (const c of v.invalid.signatures.cases) assert.equal(signatureValid(p, c.signature), false, c.name);
  for (const junk of [null, undefined, 'sig', 5, [], {}, { scheme: 'ecdsa_secp256k1_sha256' }, { scheme: 'ecdsa_secp256k1_sha256', signature: 5, verifyingKey: 6 }]) assert.equal(signatureValid(p, junk), false, JSON.stringify(junk));
  // A key that is not a point on the curve, and the point at infinity's encodings.
  const good = v.quote.signatures.ecdsa_secp256k1_sha256;
  for (const key of [`02${'00'.repeat(32)}`, `02${'ff'.repeat(32)}`, `03${'00'.repeat(31)}05`]) assert.equal(signatureValid(p, { ...good, verifyingKey: key }), false, key);
});

test('envelope: a quote with one field changed does not verify under the original signature', () => {
  for (const c of v.invalid.tampered) assert.equal(signatureValid(quotePayload(c.quote), c.quote.solverSig), false, c.name);
});

test('envelope: value forms', () => {
  for (const c of v.invalid.quotes) assert.notEqual(quoteFormError(c.quote), null, c.name);
  for (const c of v.invalid.ladders) assert.notEqual(ladderFormError(c.ladder), null, c.name);
  const firm: Quote = { ...v.quote.fields, solverSig: v.quote.signatures.ecdsa_secp256k1_sha256 };
  assert.equal(quoteFormError(firm), null);
  assert.equal(quoteFormError(v.indicative.fields), null);
  assert.equal(ladderFormError({ ...v.ladder.fields, solverSig: v.ladder.signatures.schnorr_bip340 }), null);
  for (const junk of [null, 'q', 7, []]) assert.notEqual(quoteFormError(junk), null);

  assert.ok(['0', '1', '340282366920938463463374607431768211455'].every(isAmount));
  assert.ok(['', '00', '01', '-1', '+1', '1.0', '1e3', ' 1', '0x10', '340282366920938463463374607431768211456', 5, null].every((x) => !isAmount(x)));
  assert.ok(['a', 'rq_home-1_0a1b', 'A.b:c-d_e', 'x'.repeat(128)].every(isIdentifier));
  assert.ok(['', 'a b', 'a,b', 'é', 'x'.repeat(129), 5].every((x) => !isIdentifier(x)));
  assert.ok([0, 1, Number.MAX_SAFE_INTEGER].every(isCount));
  assert.ok([-1, 1.5, 2 ** 53, NaN, Infinity, '1'].every((x) => !isCount(x)));
  assert.ok([0, 4, 10_000].every(isRate) && [-1, 10_001, 4.5, '4'].every((x) => !isRate(x)));
  assert.ok(isKey(v.keys.solver.ecdsa_secp256k1_sha256) && isKey(v.keys.solver.schnorr_bip340));
  assert.ok([`04${'ab'.repeat(64)}`, `05${'ab'.repeat(32)}`, 'ab'.repeat(31), v.keys.solver.schnorr_bip340.toUpperCase()].every((x) => !isKey(x)));

  // A key from a secret: exactly 32 bytes of hex, a valid scalar; case does not matter.
  assert.match(signingKeyFromSecret('01'.repeat(32)).verifyingKey, /^0[23][0-9a-f]{64}$/);
  assert.match(signingKeyFromSecret('01'.repeat(32), 'schnorr_bip340').verifyingKey, /^[0-9a-f]{64}$/);
  assert.equal(signingKeyFromSecret('AB'.repeat(32)).verifyingKey, signingKeyFromSecret('ab'.repeat(32)).verifyingKey);
  for (const s of ['', '01'.repeat(31), '01'.repeat(33), `${'01'.repeat(32)}a`, 'zz'.repeat(32), `0x${'01'.repeat(31)}`]) assert.throws(() => signingKeyFromSecret(s), /32-byte secret/, JSON.stringify(s));
  // A key pinned in the earlier, uncompressed form names the same key; any other is kept.
  const k = signingKeyFromSecret('01'.repeat(32)).verifyingKey;
  const uncompressed = `04${'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'}${'483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'}`;
  assert.equal(signingKeyFromSecret(`${'00'.repeat(31)}01`).verifyingKey, normalizeKey(uncompressed), 'the generator point');
  assert.equal(normalizeKey(uncompressed.toUpperCase()), normalizeKey(uncompressed));
  assert.equal(normalizeKey(k), k);
  assert.equal(normalizeKey('not a key'), 'not a key');
  assert.throws(() => signingKeyFromSecret('00'.repeat(32)));
  assert.throws(() => signingKeyFromSecret('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'));
});

test('envelope: a quote repeats its request terms, or the relay refuses it', () => {
  const q = v.quote.fields;
  const terms: RequestTerms = { network: q.network, relay: q.relay, requestId: q.requestId, appId: q.appId, pair: q.pair, giveAmount: q.giveAmount, feeDecl: q.feeDecl, settlements: ['solver_offer', 'user_offer'] };
  assert.ok(quoteMatchesTerms(q, terms));
  assert.ok(!quoteMatchesTerms(q, { ...terms, settlements: ['user_offer'] }), 'a settlement the client did not offer');
  assert.ok(!quoteMatchesTerms(q, { ...terms, giveAmount: '25000001' }));
  assert.ok(!quoteMatchesTerms(q, { ...terms, feeDecl: { ...terms.feeDecl, appBps: 0 } }));
  assert.ok(!quoteMatchesTerms(q, { ...terms, pair: { give: { ...q.pair.give, type: 'UNSHIELDED' }, want: q.pair.want } }), 'the same raw type of another kind is another token');
  for (const k of ['network', 'relay', 'requestId', 'appId'] as const) assert.ok(!quoteMatchesTerms(q, { ...terms, [k]: `${terms[k]}0` }), k);
});

test('envelope: fees (§9)', () => {
  const { pair, feeDecl } = v.quote.fields;
  assert.equal(feeDeclError(feeDecl, pair), null);
  assert.equal(feeBase(pair, feeDecl, 25_000_000n, 498_820_000n), 25_000_000n, 'the give side: the base is giveAmount');
  assert.deepEqual(feeAmounts(25_000_000n, feeDecl), { protocol: 10_000n, app: 30_000n });
  const onWant = { token: { ...pair.want, type: 'SHIELDED' as const }, protocolBps: 4, appBps: 12 };
  assert.equal(feeBase({ give: pair.give, want: onWant.token }, onWant, 25_000_000n, 494_833_266n), 494_833_266n, 'the want side: the base is wantAmount');
  assert.deepEqual(feeAmounts(494_833_266n, onWant), { protocol: 197_933n, app: 593_799n });
  assert.deepEqual(feeAmounts(2_499n, feeDecl), { protocol: 0n, app: 2n }, 'each fee rounds down on its own');
  // An unshielded fee token carries no fees; rates are bounded together.
  assert.match(feeDeclError({ token: pair.want, protocolBps: 4, appBps: 0 }, pair)!, /shielded/);
  assert.equal(feeDeclError({ token: pair.want, protocolBps: 0, appBps: 0 }, pair), null);
  assert.match(feeDeclError({ token: pair.give, protocolBps: 6_000, appBps: 4_001 }, pair)!, /10000/);
  assert.match(feeDeclError({ token: { token: 'ab'.repeat(32), type: 'SHIELDED' }, protocolBps: 1, appBps: 0 }, pair)!, /pair/);
});

test('envelope: ladder outputs and the indicative quotes derived from them (§7)', () => {
  const pts = v.ladder.fields.points;
  for (const c of v.ladder.outputs) assert.equal(interpolateLadder(pts, BigInt(c.amount))?.toString() ?? null, c.out, `out(${c.amount})`);
  for (const c of v.ladder.indicative) assert.equal(indicativeWantAmount(pts, BigInt(c.giveAmount), c.pair, c.feeDecl)?.toString() ?? null, c.wantAmount, c.name);
  // A falling segment truncates toward zero, as the relay's integer division does.
  assert.equal(interpolateLadder([['10', '100'], ['20', '95']], 13n), 99n);
});

test('envelope: the client\'s checks of a response (§8)', () => {
  for (const a of v.attestations) {
    const r = checkResponse({ quotes: a.quotes, attestation: a.attestation }, v.expected);
    assert.equal(r.quotes.length, a.attestation.quotesReceived, a.name);
    assert.equal(r.best?.quoteDigest ?? null, a.attestation.best, a.name);
    assert.equal(quotesDigest(r.quotes.map((q) => q.quoteDigest)), a.attestation.quotesDigest);
  }
  assert.equal(quotesDigest([]), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  for (const c of v.invalid.responses) assert.throws(() => checkResponse({ quotes: c.quotes, attestation: c.attestation }, v.expected), EnvelopeError, c.name);
  // The relay key comes from the client, never from the response it is checking.
  const several = v.attestations.find((a: any) => a.name === 'several quotes');
  assert.throws(() => checkResponse(several, { ...v.expected, relay: v.keys.ladderSolver.ecdsa_secp256k1_sha256 }), /relay key this client holds/);
  assert.throws(() => checkResponse(several, { ...v.expected, giveAmount: '1' }), /another size/);
  assert.throws(() => checkResponse({ quotes: 'none', attestation: several.attestation }, v.expected), EnvelopeError);
  assert.throws(() => checkResponse({ quotes: several.quotes, attestation: null }, v.expected), EnvelopeError);
});

test('job dispatch: the payload and signature match the vector; every field is covered', () => {
  const j = vectors('relay-job.json');
  const payload = encodeJobDispatch(j.fields, j.solverId);
  assert.equal(hex(payload), j.payloadHex);
  const relayKey = signingKeyFromSecret(j.relay.secretHex);
  const job: JobDispatch = { type: 'job.dispatch', ...j.fields, relaySig: j.signatures.ecdsa_secp256k1_sha256 };
  assert.deepEqual(signJobDispatch(job, j.solverId, relayKey), job.relaySig);
  assert.ok(verifyJobDispatch(job, j.solverId, relayKey.verifyingKey));
  assert.ok(verifyJobDispatch({ ...job, relaySig: j.signatures.schnorr_bip340 }, j.solverId, j.relay.schnorr_bip340), 'a relay may sign with a Schnorr key');
  assert.ok(!verifyJobDispatch(job, 'maker-2', relayKey.verifyingKey), 'another solver');
  assert.ok(!verifyJobDispatch(job, j.solverId, j.relay.schnorr_bip340), 'a key the solver does not hold for this relay');
  assert.ok(!verifyJobDispatch({ ...job, offer: 'swapoffer1other' }, j.solverId, relayKey.verifyingKey), 'another offer');
});
