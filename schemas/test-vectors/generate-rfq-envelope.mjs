// Vectors for the RFQ quote envelope (docs/mip-draft-rfq-envelope.md): every payload
// with its digest, signed message and a signature under each scheme; signatures, values and
// responses that must be rejected; the ladder arithmetic. Checked by packages/protocol (TS),
// crates/ledger-native (Rust) and the relay (Elixir). The first quote and the attestation
// over two quotes are the draft's worked example (§11).
//
// Also writes relay-job.json: the relay's job-dispatch payload, which is not part of the
// draft but is signed the same way.
//
// Regenerate after `npm run build`: node schemas/test-vectors/generate-rfq-envelope.mjs
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import * as ledger from '@midnightntwrk/ledger-v9';
import {
  attestationPayload,
  checkResponse,
  encodeJobDispatch,
  indicativeWantAmount,
  interpolateLadder,
  ladderFormError,
  ladderPayload,
  messageDigest,
  payloadDigest,
  quoteDigest,
  quoteFormError,
  quotePayload,
  quotesDigest,
  signatureValid,
  signedMessage,
  signingKeyFromSecret,
  signPayload,
} from '../../packages/protocol/dist/src/index.js';

const hex = (b) => Buffer.from(b).toString('hex');
const unhex = (s) => Buffer.from(s, 'hex');
const N = secp256k1.CURVE.n;
const must = (ok, what) => {
  if (!ok) throw new Error(`generator check failed: ${what}`);
};

// ---- keys (test only) ----

const secrets = { solver: '1f'.repeat(32), relay: '2e'.repeat(32), ladderSolver: '3d'.repeat(32) };
const keyOf = (name, scheme) => signingKeyFromSecret(secrets[name], scheme);
const keys = Object.fromEntries(Object.entries(secrets).map(([name, secretHex]) => [name, { secretHex, ecdsa_secp256k1_sha256: keyOf(name, 'ecdsa_secp256k1_sha256').verifyingKey, schnorr_bip340: keyOf(name, 'schnorr_bip340').verifyingKey }]));
const relay = keys.relay.ecdsa_secp256k1_sha256;

// Both schemes, reproducibly: ECDSA is deterministic (RFC 6979); Schnorr takes 32 zero bytes
// of auxiliary randomness here. Each is checked by this package and by the ledger library.
function signatures(payload, who) {
  const h = messageDigest(payload);
  const out = {
    ecdsa_secp256k1_sha256: signPayload(payload, keyOf(who, 'ecdsa_secp256k1_sha256')),
    schnorr_bip340: { scheme: 'schnorr_bip340', signature: hex(schnorr.sign(h, unhex(secrets[who]), new Uint8Array(32))), verifyingKey: keys[who].schnorr_bip340 },
  };
  for (const sig of Object.values(out)) {
    must(signatureValid(payload, sig), `${sig.scheme} signature verifies`);
    const tag = sig.scheme === 'schnorr_bip340' ? 'schnorr' : 'ecdsa';
    must(ledger.verifySignature({ tag, value: sig.verifyingKey }, signedMessage(payload), { tag, value: sig.signature }), `${sig.scheme} signature verifies under the ledger library`);
  }
  return out;
}

const signed = (payload, who) => ({ payloadHex: hex(payload), digest: payloadDigest(payload), messageHex: hex(signedMessage(payload)), h: hex(messageDigest(payload)), signatures: signatures(payload, who) });

// ---- the request and its quotes ----

const give = { token: 'fecaec9f21656685e2c137e9c62058905c58774b848116eb4a1d158e86eaa219', type: 'SHIELDED' };
const want = { token: '00'.repeat(32), type: 'UNSHIELDED' };
const pair = { give, want };
const feeDecl = { token: give, protocolBps: 4, appBps: 12 };
const terms = { network: 'preprod', relay, requestId: 'rq_home-1_0a1b2c3d4e5f', appId: 'example-app', pair, giveAmount: '25000000', feeDecl };

const firm = { ...terms, quoteId: 'maker-1-0a1b2c3d4e-0', solverId: 'maker-1', wantAmount: '498820000', settlement: 'solver_offer', expiresAt: 1793275200000, uses: [], firm: true };
const firmSigned = signed(quotePayload(firm), 'solver');
must(firmSigned.digest === '2938957bf995131eee085155c0203cdbdaa3bec26edf24ea9d9cf0566e440236', 'the first quote is the draft\'s worked example');
must(firmSigned.signatures.ecdsa_secp256k1_sha256.signature.startsWith('8a459c0fb8f19da2'), 'its ECDSA signature is the draft\'s');
const firmQuote = { ...firm, solverSig: firmSigned.signatures.ecdsa_secp256k1_sha256 };

// A matcher's quote: `uses` out of order here, sorted in the payload.
const withUses = { ...terms, quoteId: 'matcher-1-0a1b2c3d4e-0', solverId: 'matcher-1', wantAmount: '498000000', settlement: 'user_offer', expiresAt: 1793275200000, uses: ['b0'.repeat(32), 'a1'.repeat(32)], firm: true };
const withUsesSigned = signed(quotePayload(withUses), 'solver');
must(hex(quotePayload({ ...withUses, uses: [...withUses.uses].reverse() })) === withUsesSigned.payloadHex, 'uses is order-free');

// ---- the ladder and the indicative quote derived from it ----

const ladder = { network: 'preprod', relay, solverId: 'kernel-1', pair, seq: 7, validUntil: 1793275205000, points: [['10000000', '199000000'], ['50000000', '990000000'], ['200000000', '3900000000']] };
const ladderSigned = signed(ladderPayload(ladder), 'ladderSolver');
const outputs = ['1', '5000000', '10000000', '30000000', '50000000', '125000000', '200000000', '200000001'].map((a) => ({ amount: a, out: interpolateLadder(ladder.points, BigInt(a))?.toString() ?? null }));
const feeOnWant = { token: want.type === 'SHIELDED' ? want : { ...want, type: 'SHIELDED' }, protocolBps: 4, appBps: 12 };
const pairWantShielded = { give, want: feeOnWant.token };
const indicativeCases = [
  { name: 'fee token on the give side', giveAmount: terms.giveAmount, pair, feeDecl },
  { name: 'fee token on the want side', giveAmount: terms.giveAmount, pair: pairWantShielded, feeDecl: feeOnWant },
  { name: 'no fees', giveAmount: terms.giveAmount, pair, feeDecl: { token: give, protocolBps: 0, appBps: 0 } },
  { name: 'above the last point', giveAmount: '250000000', pair, feeDecl },
  { name: 'so small that the output rounds to zero', giveAmount: '1', pair: pairWantShielded, feeDecl: { ...feeOnWant, protocolBps: 5000, appBps: 5000 } },
].map((c) => ({ ...c, wantAmount: indicativeWantAmount(ladder.points, BigInt(c.giveAmount), c.pair, c.feeDecl)?.toString() ?? null }));
must(indicativeCases[0].wantAmount === '494834000' && indicativeCases[1].wantAmount === '494833266', 'the ladder arithmetic is the draft\'s');

const indicative = { ...terms, quoteId: 'ld-kernel-1-7-5c9e21a0b3', solverId: 'kernel-1', wantAmount: indicativeCases[0].wantAmount, settlement: 'user_offer', expiresAt: 1793275160000, uses: [], firm: false };
must(quoteDigest(indicative) === 'de2016b8de6d3fb279f785b45a5407a85386d800f3c7b9e05e7d26132f2a62bc', 'the indicative quote is the draft\'s');

// ---- attestations ----

function attest(name, quotes, bestOf, at) {
  const digests = quotes.map(quoteDigest);
  const fields = { network: terms.network, requestId: terms.requestId, appId: terms.appId, pair, giveAmount: terms.giveAmount, feeDecl, quotesReceived: quotes.length, quotesDigest: quotesDigest(digests), best: bestOf ? quoteDigest(bestOf) : null, at };
  const s = signed(attestationPayload(fields), 'relay');
  return { name, quotes, attestation: { ...fields, relaySig: s.signatures.ecdsa_secp256k1_sha256 }, ...s };
}
const expected = { relay, network: terms.network, appId: terms.appId, pair, giveAmount: terms.giveAmount };
const several = attest('several quotes', [firmQuote, indicative], firm, 1793275100000);
must(several.attestation.quotesDigest === 'bf1aa0ef0b7e96663fbe4ae5fc82a655b6690d202718e5d1929afd82aeecacaa', 'the attestation is the draft\'s');
const attestations = [attest('no quotes', [], null, 1793275100000), attest('one quote', [firmQuote], firm, 1793275100000), several];
for (const a of attestations) checkResponse({ quotes: a.quotes, attestation: a.attestation }, expected);

// ---- what must be rejected ----

const P = quotePayload(firm);
const good = firmSigned.signatures.ecdsa_secp256k1_sha256;
const goodSchnorr = firmSigned.signatures.schnorr_bip340;
const r = good.signature.slice(0, 64);
const s = BigInt('0x' + good.signature.slice(64));
const uncompressed = hex(secp256k1.ProjectivePoint.fromHex(good.verifyingKey).toRawBytes(false));
const der = hex(secp256k1.Signature.fromCompact(good.signature).toDERRawBytes());
const bare = secp256k1.sign(createHash('sha256').update(P).digest(), unhex(secrets.solver), { lowS: true, prehash: false }).toCompactHex();
const invalidSignatures = [
  { name: 'a high s (the same signature with n - s)', signature: { ...good, signature: r + (N - s).toString(16).padStart(64, '0') } },
  { name: 'a DER-encoded signature', signature: { ...good, signature: der } },
  { name: 'an uncompressed key', signature: { ...good, verifyingKey: uncompressed } },
  { name: 'uppercase hexadecimal in the signature', signature: { ...good, signature: good.signature.toUpperCase() } },
  { name: 'uppercase hexadecimal in the key', signature: { ...good, verifyingKey: good.verifyingKey.toUpperCase() } },
  { name: 'a signature over the bare payload, without the message prefix', signature: { ...good, signature: bare } },
  { name: 'another key', signature: { ...good, verifyingKey: keys.relay.ecdsa_secp256k1_sha256 } },
  { name: 'an ECDSA signature declared as Schnorr', signature: { scheme: 'schnorr_bip340', signature: good.signature, verifyingKey: goodSchnorr.verifyingKey } },
  { name: 'a Schnorr signature declared as ECDSA', signature: { scheme: 'ecdsa_secp256k1_sha256', signature: goodSchnorr.signature, verifyingKey: good.verifyingKey } },
  { name: 'an unknown scheme', signature: { ...good, scheme: 'ed25519' } },
  { name: 'no scheme', signature: { signature: good.signature, verifyingKey: good.verifyingKey } },
  { name: 'a truncated signature', signature: { ...good, signature: good.signature.slice(0, -2) } },
  { name: 'r of zero', signature: { ...good, signature: '0'.repeat(64) + good.signature.slice(64) } },
  { name: 'a Schnorr signature with one bit flipped', signature: { ...goodSchnorr, signature: goodSchnorr.signature.slice(0, -1) + (goodSchnorr.signature.endsWith('0') ? '1' : '0') } },
];
for (const c of invalidSignatures) must(!signatureValid(P, c.signature), `rejected: ${c.name}`);
// The ledger library agrees on the cases it can be asked about (key and signature of its sizes).
for (const c of invalidSignatures) {
  const sig = c.signature;
  const tag = sig.scheme === 'schnorr_bip340' ? 'schnorr' : sig.scheme === 'ecdsa_secp256k1_sha256' ? 'ecdsa' : null;
  if (!tag || !/^[0-9a-f]{128}$/.test(sig.signature) || !/^[0-9a-f]+$/.test(sig.verifyingKey)) continue;
  let ok = false;
  try {
    ok = ledger.verifySignature({ tag, value: sig.verifyingKey }, signedMessage(P), { tag, value: sig.signature });
  } catch {
    ok = false;
  }
  must(!ok, `the ledger library rejects: ${c.name}`);
}

// One field changed, the valid quote's signature kept: none verifies.
const change = (path, value) => {
  const q = structuredClone(firmQuote);
  let o = q;
  for (const k of path.slice(0, -1)) o = o[k];
  o[path.at(-1)] = value;
  return q;
};
const tampered = [
  ['network', ['network'], 'mainnet'],
  ['relay', ['relay'], keys.ladderSolver.ecdsa_secp256k1_sha256],
  ['requestId', ['requestId'], 'rq_home-1_0a1b2c3d4e60'],
  ['quoteId', ['quoteId'], 'maker-1-0a1b2c3d4e-1'],
  ['solverId', ['solverId'], 'maker-2'],
  ['appId', ['appId'], 'another-app'],
  ['the kind of the give token', ['pair', 'give', 'type'], 'UNSHIELDED'],
  ['the give token', ['pair', 'give', 'token'], 'ab'.repeat(32)],
  ['the kind of the want token', ['pair', 'want', 'type'], 'SHIELDED'],
  ['the want token', ['pair', 'want', 'token'], 'cd'.repeat(32)],
  ['giveAmount', ['giveAmount'], '25000001'],
  ['wantAmount', ['wantAmount'], '498820001'],
  ['settlement', ['settlement'], 'user_offer'],
  ['the fee token', ['feeDecl', 'token'], want],
  ['protocolBps', ['feeDecl', 'protocolBps'], 5],
  ['appBps', ['feeDecl', 'appBps'], 0],
  ['expiresAt', ['expiresAt'], 1793275200001],
  ['uses', ['uses'], ['a1'.repeat(32)]],
].map(([name, path, value]) => ({ name, quote: change(path, value) }));
for (const c of tampered) must(!signatureValid(quotePayload(c.quote), c.quote.solverSig), `tampered ${c.name} does not verify`);
// The same fields under the indicative tag: a firm quote's signature does not carry over.
must(!signatureValid(quotePayload({ ...firm, firm: false }), firmQuote.solverSig), 'a firm signature does not verify an indicative quote');

const invalidQuotes = [
  ['a leading zero in an amount', change(['giveAmount'], '025000000')],
  ['a negative amount', change(['wantAmount'], '-1')],
  ['a zero wantAmount', change(['wantAmount'], '0')],
  ['an amount of 2^128', change(['wantAmount'], (1n << 128n).toString())],
  ['an amount as a number', change(['giveAmount'], 25000000)],
  ['a fraction in a time', change(['expiresAt'], 1793275200000.5)],
  ['a time as a string', change(['expiresAt'], '1793275200000')],
  ['a fraction in a rate', change(['feeDecl', 'protocolBps'], 4.5)],
  ['a rate above 10000', change(['feeDecl', 'appBps'], 10001)],
  ['rates above 10000 together', change(['feeDecl', 'appBps'], 9997)],
  ['a token without its kind', change(['pair', 'give'], { token: give.token })],
  ['a token as a bare string', change(['pair', 'give'], give.token)],
  ['an unknown token kind', change(['pair', 'want', 'type'], 'unshielded')],
  ['uppercase hexadecimal in a token', change(['pair', 'give', 'token'], give.token.toUpperCase())],
  ['the same token on both sides', change(['pair', 'want'], give)],
  ['a fee token outside the pair', change(['feeDecl', 'token'], { token: 'ab'.repeat(32), type: 'SHIELDED' })],
  ['fees in an unshielded token', change(['feeDecl', 'token'], want)],
  ['an unknown settlement', change(['settlement'], 'direct')],
  ['an identifier with a space', change(['quoteId'], 'maker 1')],
  ['an empty identifier', change(['solverId'], '')],
  ['an identifier of 129 characters', change(['requestId'], 'r'.repeat(129))],
  ['a network with an uppercase letter', change(['network'], 'Preprod')],
  ['an uncompressed relay key', change(['relay'], uncompressed)],
  ['an offer id that is not Hex32', change(['uses'], ['b0'])],
  ['the same offer id twice', change(['uses'], ['a1'.repeat(32), 'a1'.repeat(32)])],
  ['a firm quote without a signature', (() => { const q = structuredClone(firmQuote); delete q.solverSig; return q; })()],
  ['an indicative quote with a signature', { ...indicative, solverSig: good }],
  ['an indicative quote that settles by solver_offer', { ...indicative, settlement: 'solver_offer' }],
  ['firm as a string', change(['firm'], 'true')],
].map(([name, quote]) => ({ name, quote }));
for (const c of invalidQuotes) must(quoteFormError(c.quote) !== null, `refused: ${c.name}`);
must(quoteFormError(firmQuote) === null && quoteFormError(indicative) === null, 'the valid quotes are well formed');

const ladderSig = ladderSigned.signatures.ecdsa_secp256k1_sha256;
const invalidLadders = [
  ['no points', { ...ladder, points: [] }],
  ['65 points', { ...ladder, points: Array.from({ length: 65 }, (_, i) => [String(i + 1), String(i + 1)]) }],
  ['a first input of zero', { ...ladder, points: [['0', '1'], ['5', '9']] }],
  ['inputs that do not increase', { ...ladder, points: [['5', '9'], ['5', '10']] }],
  ['a point with a leading zero', { ...ladder, points: [['05', '9']] }],
  ['a point as numbers', { ...ladder, points: [[5, 9]] }],
  ['a negative seq', { ...ladder, seq: -1 }],
  ['a pair of raw token types', { ...ladder, pair: { give: give.token, want: want.token } }],
].map(([name, l]) => ({ name, ladder: { ...l, solverSig: ladderSig } }));
for (const c of invalidLadders) must(ladderFormError(c.ladder) !== null, `refused: ${c.name}`);
must(ladderFormError({ ...ladder, solverSig: ladderSig }) === null, 'the valid ladder is well formed');

// Responses that fail each of the client's checks (§8). `check` is the step that refuses.
const reattest = (quotes, over, best = firm) => {
  const digests = quotes.map(quoteDigest);
  const fields = { ...several.attestation, quotesReceived: quotes.length, quotesDigest: quotesDigest(digests), best: best ? quoteDigest(best) : null, ...over };
  delete fields.relaySig;
  return { ...fields, relaySig: signPayload(attestationPayload(fields), keyOf('relay', 'ecdsa_secp256k1_sha256')) };
};
const otherKeyAttestation = (() => {
  const fields = { ...several.attestation };
  delete fields.relaySig;
  return { ...fields, relaySig: signPayload(attestationPayload(fields), keyOf('ladderSolver', 'ecdsa_secp256k1_sha256')) };
})();
const better = { ...indicative, quoteId: 'ld-kernel-1-7-ffffffffff', wantAmount: '498820001' };
const invalidResponses = [
  { name: 'the attestation is signed by another key', check: 1, quotes: several.quotes, attestation: otherKeyAttestation },
  { name: 'a field of the attestation changed after signing', check: 1, quotes: several.quotes, attestation: { ...several.attestation, at: several.attestation.at + 1 } },
  { name: 'the attestation is for another size', check: 2, quotes: [], attestation: reattest([], { giveAmount: '25000001' }, null) },
  { name: 'the attestation is for another network', check: 2, quotes: [], attestation: reattest([], { network: 'mainnet' }, null) },
  { name: 'the attestation is for another app', check: 2, quotes: [], attestation: reattest([], { appId: 'another-app' }, null) },
  { name: 'a quote for another request', check: 3, quotes: [{ ...firmQuote, requestId: 'rq_home-1_ffffffffffff' }], attestation: reattest([{ ...firm, requestId: 'rq_home-1_ffffffffffff' }], {}, { ...firm, requestId: 'rq_home-1_ffffffffffff' }) },
  { name: 'a firm quote whose signature does not verify', check: 3, quotes: [{ ...firmQuote, wantAmount: '498820001' }], attestation: reattest([{ ...firm, wantAmount: '498820001' }], {}, { ...firm, wantAmount: '498820001' }) },
  { name: 'a quote bound to another relay', check: 3, quotes: [{ ...indicative, relay: keys.ladderSolver.ecdsa_secp256k1_sha256 }], attestation: reattest([{ ...indicative, relay: keys.ladderSolver.ecdsa_secp256k1_sha256 }], {}, { ...indicative, relay: keys.ladderSolver.ecdsa_secp256k1_sha256 }) },
  { name: 'a quote is missing from the response', check: 4, quotes: [firmQuote], attestation: several.attestation },
  { name: 'a quote the attestation does not cover', check: 4, quotes: [firmQuote, indicative, better], attestation: several.attestation },
  { name: 'the count is right and the commitment is not', check: 4, quotes: [firmQuote, better], attestation: several.attestation },
  { name: 'best is not one of the quotes', check: 5, quotes: [firmQuote, indicative], attestation: reattest([firm, indicative], {}, better) },
  { name: 'best is not the greatest wantAmount', check: 5, quotes: [firmQuote, indicative], attestation: reattest([firm, indicative], {}, indicative) },
  { name: 'best is null although there are quotes', check: 5, quotes: [firmQuote], attestation: reattest([firm], {}, null) },
  { name: 'a best quote although there are none', check: 5, quotes: [], attestation: reattest([], {}, firm) },
];
for (const c of invalidResponses) {
  let refused = false;
  try {
    checkResponse({ quotes: c.quotes, attestation: c.attestation }, expected);
  } catch {
    refused = true;
  }
  must(refused, `response refused: ${c.name}`);
}

// Numbers whose JSON text is not a plain integer. A parser that keeps the difference (the
// relay's) refuses them; JavaScript's reads `4.0` and `4e0` as the integer 4.
const invalidJsonText = [
  { name: 'a rate written with a fraction part', json: JSON.stringify({ ...firmQuote, feeDecl: { ...feeDecl, protocolBps: '__N__' } }).replace('"__N__"', '4.0') },
  { name: 'a time written with an exponent', json: JSON.stringify({ ...firmQuote, expiresAt: '__N__' }).replace('"__N__"', '1.7932752e12') },
];

writeFileSync(
  new URL('./rfq-envelope.json', import.meta.url),
  JSON.stringify(
    {
      description: 'RFQ quote envelope vectors (MIP draft). Keys are test keys. `messageHex` is M, `h` is SHA-256(M); `digest` is SHA-256 of the payload.',
      keys,
      expected,
      quote: { fields: firm, ...firmSigned },
      quoteWithUses: { fields: withUses, ...withUsesSigned },
      indicative: { fields: indicative, payloadHex: hex(quotePayload(indicative)), digest: quoteDigest(indicative) },
      ladder: { fields: ladder, ...ladderSigned, outputs, indicative: indicativeCases },
      attestations,
      invalid: { signatures: { payloadHex: hex(P), cases: invalidSignatures }, tampered, quotes: invalidQuotes, ladders: invalidLadders, responses: invalidResponses, jsonText: invalidJsonText },
    },
    null,
    2,
  ) + '\n',
);

// ---- the relay's job dispatch (not part of the draft) ----

// Expected legs out of key order: the encoding sorts them.
const job = {
  jobId: 'jb_home-1_0000000000a1',
  kind: 'fill',
  fillId: 'fl_home-1_0000000000b1',
  requestId: 'rq_home-1_0a1b2c3d4e5f',
  deadline: 1793275300000,
  offer: 'swapoffer1qqqqvector',
  feeOutputs: [
    { label: 'protocol', recipient: `${'aa'.repeat(32)}:${'bb'.repeat(32)}`, token: give.token, amount: '10000' },
    { label: 'app', recipient: `${'cc'.repeat(32)}:${'dd'.repeat(32)}`, token: give.token, amount: '30000' },
  ],
  expectedLegs: { [give.token]: '25000000', [want.token]: '-498820000' },
};
const jobPayload = encodeJobDispatch(job, 'maker-1');
writeFileSync(new URL('./relay-job.json', import.meta.url), JSON.stringify({ description: 'The relay\'s job-dispatch payload (`si:job:v3`), signed as the envelope is. Not part of the MIP draft.', relay: keys.relay, solverId: 'maker-1', fields: job, ...signed(jobPayload, 'relay') }, null, 2) + '\n');

console.log('wrote rfq-envelope.json and relay-job.json');
