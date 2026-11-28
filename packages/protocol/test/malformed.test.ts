import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
import {
  assertLadderPoints,
  bech32mDecode,
  bech32mEncode,
  CelestiaClient,
  CelestiaError,
  decodeOfferFile,
  encodeFields,
  encodeJobDispatch,
  encodeOfferFile,
  quotePayload,
  feeAmounts,
  formatUnits,
  interpolateLadder,
  legsEqual,
  legsFromWire,
  legsToWire,
  namespaceV0,
  OfferFormatError,
  offerIdOf,
  offerTxFromString,
  signatureValid,
  signJobDispatch,
  signPayload,
  parseUnits,
  solverKeyFromSecret,
  verifyJobDispatch,
  type JobDispatch,
  type SwapFeeOutput,
  type QuoteFields,
} from '../src/index.js';

// Beyond the happy path: what each decoder and guard refuses, at its boundaries, and
// that a refusal is a typed error (or `false`), never a crash or a silent misread.

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('bech32m: BIP-350 invalid vectors are refused', () => {
  const invalid: [string, RegExp][] = [
    ['\x201xj0phk', /hrp character out of range/],
    ['\x7f1g6xzxy', /hrp character out of range/],
    ['\x801vctc34', /hrp character out of range/],
    ['qyrz8wqd2c9m', /missing separator/],
    ['1qyrz8wqd2c9m', /missing separator/],
    ['y1b0jsk6g', /invalid character 'b'/],
    ['lt1igcx5c0', /invalid character 'i'/],
    ['in1muywd', /missing separator or checksum/],
    ['mm1crxm3i', /invalid character 'i'/],
    ['au1s5cgom', /invalid character 'o'/],
    ['M1VUXWEZ', /checksum/],
    ['16plkw9', /missing separator/],
    ['1p2gdwpf', /missing separator/],
    // A bech32 (BIP-173) checksum is not a bech32m one.
    ['a12uel5l', /checksum/],
    ['', /missing separator/],
  ];
  for (const [s, why] of invalid) assert.throws(() => bech32mDecode(s), why, JSON.stringify(s));
  // Encoding refuses what decoding would.
  assert.throws(() => bech32mEncode('', new Uint8Array(1)), /empty hrp/);
  assert.throws(() => bech32mEncode('Swapoffer', new Uint8Array(1)), /lowercase/);
  assert.throws(() => bech32mEncode('swap offer', new Uint8Array(1)), /out of range/);
});

// An independent bech32m checksum over raw 5-bit groups, to build strings the encoder
// would never produce.
function checksummed(hrp: string, data: number[]): string {
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const polymod = (values: number[]) => {
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
    }
    return chk >>> 0;
  };
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const mod = polymod([...exp, ...data, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  const ck = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...ck].map((d) => CHARSET[d]).join('')}`;
}

test('bech32m: non-zero or excess padding bits are refused', () => {
  // The helper agrees with the encoder: 0xff is the groups [31, 28] (2 zero padding bits).
  assert.equal(checksummed('x', [31, 28]), bech32mEncode('x', Uint8Array.of(0xff)));
  assert.deepEqual(bech32mDecode(checksummed('x', [31, 28])).bytes, Uint8Array.of(0xff));
  // The same with its padding bits set: a valid checksum, but not a canonical encoding.
  assert.throws(() => bech32mDecode(checksummed('x', [31, 31])), /invalid padding/);
  // A whole group of padding (5 bits that carry no byte).
  assert.throws(() => bech32mDecode(checksummed('x', [0])), /invalid padding/);
  assert.throws(() => bech32mDecode(checksummed('x', [31, 28, 0])), /invalid padding/);
  // An offer file built that way is an OfferFormatError, not a second id for one offer.
  assert.throws(() => decodeOfferFile(checksummed('swapoffer', [31, 31])), OfferFormatError);
});

test('offer files: every malformed string is an OfferFormatError', () => {
  const tx = new TextEncoder().encode('midnight:transaction[v9]:payload');
  const file = encodeOfferFile(tx);
  const bad = [
    '',
    'swapoffer1',
    'swapoffer',
    file.slice(0, -1),
    file.slice(0, 20),
    file.replace('swapoffer1', 'swapoffer1b'),
    file.slice(0, 15) + 'O' + file.slice(16),
    `${file.slice(0, 12).toUpperCase()}${file.slice(12)}`,
    `${file} `,
    ` ${file}`,
    `${file}\n`,
    encodeOfferFile(tx).replace(/^swapoffer/, 'swapofer'),
  ];
  for (const s of bad) assert.throws(() => decodeOfferFile(s), OfferFormatError, JSON.stringify(s.slice(0, 30)));
  // Another HRP with a valid checksum: refused by name.
  assert.throws(() => offerTxFromString(bech32mEncode('mn_addr_undeployed', tx)), /expected hrp 'swapoffer', got 'mn_addr_undeployed'/);
});

test('offer files: all-uppercase is the same offer; the id is of the bytes, never the string', () => {
  const tx = Uint8Array.from({ length: 300 }, (_, i) => (i * 13) & 0xff);
  const file = encodeOfferFile(tx);
  const upper = decodeOfferFile(file.toUpperCase());
  assert.deepEqual(upper.tx, tx);
  assert.equal(upper.offerId, decodeOfferFile(file).offerId);
  assert.equal(upper.offerId, createHash('sha256').update(tx).digest('hex'));
  assert.notEqual(upper.offerId, createHash('sha256').update(file).digest('hex'));
  assert.match(upper.offerId, /^[0-9a-f]{64}$/);
  // An empty payload is a well-formed file: what it holds is the ledger's to judge.
  assert.equal(decodeOfferFile(encodeOfferFile(new Uint8Array())).offerId, offerIdOf(new Uint8Array()));
  // One bit apart, two different ids.
  const flipped = tx.slice();
  flipped[150]! ^= 1;
  assert.notEqual(offerIdOf(flipped), offerIdOf(tx));
});

test('amounts: parseUnits refuses anything but an unsigned decimal', () => {
  for (const s of ['', ' ', '.', '.5', '-1', '+1', '1e6', '1E6', '0x10', '1,5', '1 000', '1..2', '1.2.3', 'NaN', 'Infinity', '١', '1_000', '0b1']) {
    assert.throws(() => parseUnits(s, 6), /not a decimal amount/, JSON.stringify(s));
  }
  assert.throws(() => parseUnits('1.0000001', 6), /more than 6 decimals/);
  assert.throws(() => parseUnits('5.0', 0), /more than 0 decimals/);
  // Boundaries that are accepted.
  assert.equal(parseUnits('0', 6), 0n);
  assert.equal(parseUnits('0.000001', 6), 1n);
  assert.equal(parseUnits('1.', 6), 1_000_000n);
  assert.equal(parseUnits('007.5', 6), 7_500_000n);
  assert.equal(parseUnits(' 2.5\t', 6), 2_500_000n);
  assert.equal(parseUnits('5', 0), 5n);
  // Exact far beyond Number.MAX_SAFE_INTEGER (no float on value paths).
  assert.equal(parseUnits('123456789012345678901234567890.123456', 6), 123456789012345678901234567890123456n);
});

test('amounts: formatUnits at the edges round-trips', () => {
  assert.equal(formatUnits(0n, 6), '0.000000');
  assert.equal(formatUnits(1n, 6), '0.000001');
  assert.equal(formatUnits(-1_000_000n, 6), '-1.000000');
  assert.equal(formatUnits(42n, 0), '42');
  for (const v of [0n, 1n, 999_999n, 1_000_000n, 10n ** 30n + 7n]) assert.equal(parseUnits(formatUnits(v, 6), 6), v);
});

test('legs: the wire form takes signed base-unit integers only', () => {
  assert.deepEqual(legsFromWire({ a: '5', b: '-3', c: '0' }), new Map([['a', 5n], ['b', -3n], ['c', 0n]]));
  for (const v of ['', ' 5', '5 ', '0x10', '1e3', '1.5', '--1', '+1', 'abc']) {
    assert.throws(() => legsFromWire({ t: v }), /not a base-unit integer/, JSON.stringify(v));
  }
  assert.throws(() => legsFromWire({ t: 5 as unknown as string }), /not a base-unit integer/);
  assert.deepEqual(legsFromWire(legsToWire(new Map([['x', -(10n ** 40n)]]))), new Map([['x', -(10n ** 40n)]]));
  // Zero entries are equal to absent ones, both ways; signs matter.
  assert.ok(legsEqual(new Map([['a', 0n]]), new Map()));
  assert.ok(legsEqual(new Map(), new Map([['a', 0n]])));
  assert.ok(!legsEqual(new Map([['a', 1n]]), new Map([['a', -1n]])));
  assert.ok(!legsEqual(new Map([['a', 1n]]), new Map([['b', 1n]])));
});

test('solver keys: exactly 32 bytes of hex, a valid secp256k1 scalar', () => {
  const k = solverKeyFromSecret('01'.repeat(32));
  assert.match(k.verifyingKey, /^0[23][0-9a-f]{64}$/, 'ECDSA keys are compressed');
  assert.match(solverKeyFromSecret('01'.repeat(32), 'schnorr_bip340').verifyingKey, /^[0-9a-f]{64}$/, 'Schnorr keys are x-only');
  assert.equal(solverKeyFromSecret('AB'.repeat(32)).verifyingKey, solverKeyFromSecret('ab'.repeat(32)).verifyingKey);
  for (const s of ['', '01'.repeat(31), '01'.repeat(33), `${'01'.repeat(32)}a`, `${'01'.repeat(31)}0`, 'zz'.repeat(32), ` ${'01'.repeat(31)}0`, `0x${'01'.repeat(31)}`]) {
    assert.throws(() => solverKeyFromSecret(s), /32-byte secret/, JSON.stringify(s));
  }
  // Zero and the curve order are not scalars.
  assert.throws(() => solverKeyFromSecret('00'.repeat(32)));
  assert.throws(() => solverKeyFromSecret('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'));
  assert.doesNotThrow(() => solverKeyFromSecret('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140'));
});

test('signatures: signatureValid is false, never a throw, for any malformed key or signature', () => {
  const key = solverKeyFromSecret('07'.repeat(32));
  const other = solverKeyFromSecret('08'.repeat(32));
  const bytes = new TextEncoder().encode('si:test');
  const sig = signPayload(bytes, key);
  assert.ok(signatureValid(bytes, sig));
  const pub = key.verifyingKey;
  for (const [why, s, p] of [
    ['empty signature', '', pub],
    ['non-hex signature', 'zz'.repeat(64), pub],
    ['truncated signature', sig.signature.slice(0, -2), pub],
    ['signature with a trailing byte', `${sig.signature}00`, pub],
    ['another key', sig.signature, other.verifyingKey],
    ['short key', sig.signature, pub.slice(0, -2)],
    ['empty key', sig.signature, ''],
    ['non-hex key', sig.signature, 'zz'.repeat(33)],
    ['point not on the curve', sig.signature, `02${'00'.repeat(32)}`],
    ['bad prefix', sig.signature, `05${pub.slice(2)}`],
    ['uncompressed prefix', sig.signature, `04${pub.slice(2)}`],
  ] as const) {
    assert.equal(signatureValid(bytes, { scheme: 'ecdsa_secp256k1_sha256', signature: s, verifyingKey: p }), false, why);
  }
  assert.equal(signatureValid(new TextEncoder().encode('si:tesT'), sig), false, 'other bytes');
});

test('canonical encodings: length-prefixed, so no two field lists collide', () => {
  assert.notEqual(hex(encodeFields(['ab', 'c'])), hex(encodeFields(['a', 'bc'])));
  assert.notEqual(hex(encodeFields(['a,b'])), hex(encodeFields(['a', 'b'])));
  assert.equal(hex(encodeFields([])), '');
  assert.equal(hex(encodeFields([''])), '00000000');
  // UTF-8 bytes are counted, not UTF-16 units.
  assert.equal(hex(encodeFields(['é'])), '00000002c3a9');
});

test('quote encoding: every bound field changes the bytes', () => {
  const give = { token: 'aa'.repeat(32), type: 'SHIELDED' as const };
  const want = { token: 'bb'.repeat(32), type: 'UNSHIELDED' as const };
  const q: QuoteFields = {
    network: 'undeployed',
    relay: solverKeyFromSecret('09'.repeat(32)).verifyingKey,
    requestId: 'rq-1',
    appId: 'app',
    pair: { give, want },
    giveAmount: '100',
    feeDecl: { token: give, protocolBps: 4, appBps: 12 },
    quoteId: 'q-1',
    solverId: 's-1',
    wantAmount: '200',
    settlement: 'solver_offer',
    expiresAt: 1_700_000_000_000,
    uses: ['02'.repeat(32), '01'.repeat(32)],
    firm: true,
  };
  const base = hex(quotePayload(q));
  const variants: [string, QuoteFields][] = [
    ['network', { ...q, network: 'preprod' }],
    ['relay', { ...q, relay: solverKeyFromSecret('0a'.repeat(32)).verifyingKey }],
    ['requestId', { ...q, requestId: 'rq-2' }],
    ['quoteId', { ...q, quoteId: 'q-2' }],
    ['solverId', { ...q, solverId: 's-2' }],
    ['appId', { ...q, appId: 'app2' }],
    ['pair swapped', { ...q, pair: { give: want, want: give } }],
    ['kind of the give token', { ...q, pair: { give: { ...give, type: 'UNSHIELDED' }, want } }],
    ['kind of the want token', { ...q, pair: { give, want: { ...want, type: 'SHIELDED' } } }],
    ['giveAmount', { ...q, giveAmount: '101' }],
    ['wantAmount', { ...q, wantAmount: '201' }],
    ['settlement', { ...q, settlement: 'user_offer' }],
    ['fee token', { ...q, feeDecl: { ...q.feeDecl, token: want } }],
    ['protocolBps', { ...q, feeDecl: { ...q.feeDecl, protocolBps: 5 } }],
    ['expiresAt', { ...q, expiresAt: q.expiresAt + 1 }],
    ['uses', { ...q, uses: ['01'.repeat(32)] }],
    ['no uses', { ...q, uses: [] }],
    ['indicative', { ...q, firm: false }],
  ];
  for (const [why, v] of variants) assert.notEqual(hex(quotePayload(v)), base, why);
  // Swapping protocol and app bps is a different declaration.
  assert.notEqual(hex(quotePayload({ ...q, feeDecl: { ...q.feeDecl, protocolBps: 12, appBps: 4 } })), base);
  // The order of `uses` does not matter.
  assert.equal(hex(quotePayload({ ...q, uses: [...q.uses].reverse() })), base);
});

test('job dispatch: the signature covers every field the solver acts on; legs are order-free', () => {
  const relay = solverKeyFromSecret('09'.repeat(32));
  const job: JobDispatch = {
    type: 'job.dispatch',
    jobId: 'jb-1',
    kind: 'fill',
    fillId: 'fl-1',
    requestId: 'rq-1',
    offer: 'swapoffer1abc',
    expectedLegs: { aa: '5', bb: '-7' },
    feeOutputs: [
      { label: 'protocol', token: 'aa', amount: '1', recipient: 'c:e' },
      { label: 'app', token: 'aa', amount: '3', recipient: 'd:f' },
    ],
    maxDust: '100',
    deadline: 1_700_000_000_000,
    relaySig: { scheme: 'ecdsa_secp256k1_sha256', signature: '', verifyingKey: '' },
  };
  job.relaySig = signJobDispatch(job, 's-1', relay);
  const ok = (j: JobDispatch, solver = 's-1') => verifyJobDispatch(j, solver, relay.verifyingKey);
  assert.ok(ok(job));
  assert.ok(ok({ ...job, expectedLegs: { bb: '-7', aa: '5' } }), 'leg order');
  const sponsor: JobDispatch = { ...job, requestId: undefined };
  sponsor.relaySig = signJobDispatch(sponsor, 's-1', relay);
  assert.ok(ok({ ...sponsor, requestId: null as unknown as string }), 'absent and null (JSON) read the same');
  const [protocolFee, appFee] = job.feeOutputs as [SwapFeeOutput, SwapFeeOutput];
  const tampered: [string, JobDispatch][] = [
    ['jobId', { ...job, jobId: 'jb-2' }],
    ['kind', { ...job, kind: 'match' }],
    ['fillId', { ...job, fillId: 'fl-2' }],
    ['no fillId', { ...job, fillId: undefined }],
    // v2 signed neither of these (lean/Model/JobDispatch.lean).
    ['requestId', { ...job, requestId: 'rq-2' }],
    ['no requestId', { ...job, requestId: undefined }],
    ['two fee outputs read as one', { ...job, feeOutputs: [{ ...appFee, label: `${protocolFee.label}|${protocolFee.recipient}|${protocolFee.token}|${protocolFee.amount},${appFee.label}` as SwapFeeOutput['label'] }] }],
    ['offer as a one-element list', { ...job, offer: undefined, offers: ['swapoffer1abc'] }],
    ['required output', { ...job, requireOutputs: [{ owner: 'o', type: 't', value: '1' }] }],
    ['offer', { ...job, offer: 'swapoffer1abd' }],
    ['extra offer', { ...job, offer: undefined, offers: ['swapoffer1abc', 'swapoffer1x'] }],
    ['tx', { ...job, tx: 'ab' }],
    ['maxDust', { ...job, maxDust: '1000' }],
    ['no maxDust', { ...job, maxDust: undefined }],
    ['fee amount', { ...job, feeOutputs: [{ ...job.feeOutputs[0]!, amount: '2' }] }],
    ['fee recipient', { ...job, feeOutputs: [{ ...job.feeOutputs[0]!, recipient: 'c:f' }] }],
    ['fee label', { ...job, feeOutputs: [{ ...job.feeOutputs[0]!, label: 'app' }] }],
    ['fee dropped', { ...job, feeOutputs: [appFee] }],
    ['fees swapped', { ...job, feeOutputs: [appFee, protocolFee] }],
    ['leg amount', { ...job, expectedLegs: { aa: '5', bb: '-8' } }],
    ['leg added', { ...job, expectedLegs: { aa: '5', bb: '-7', cc: '1' } }],
    ['deadline', { ...job, deadline: job.deadline + 1 }],
    ['no signature', { ...job, relaySig: undefined as unknown as JobDispatch['relaySig'] }],
    ['a signature as a string', { ...job, relaySig: job.relaySig.signature as unknown as JobDispatch['relaySig'] }],
    ['garbage signature', { ...job, relaySig: { ...job.relaySig, signature: 'not hex' } }],
    ['a signature under another key', { ...job, relaySig: signJobDispatch(job, 's-1', solverKeyFromSecret('0b'.repeat(32))) }],
  ];
  for (const [why, j] of tampered) assert.ok(!ok(j), why);
  assert.ok(!ok(job, 's-2'), 'another solver');
});

test('ladders: guards refuse malformed points; interpolation at its edges', () => {
  const bad: [string, unknown][] = [
    ['not a list', 'x'],
    ['null', null],
    ['empty', []],
    ['65 points', Array.from({ length: 65 }, (_, i) => [String(i + 1), String(i + 1)])],
    ['a point is not a pair', [['1']]],
    ['three-element point', [['1', '2', '3']]],
    ['numbers, not strings', [[1, 2]]],
    ['negative', [['-1', '2']]],
    ['decimal', [['1.5', '2']]],
    ['hex', [['0x1', '2']]],
    ['empty string', [['', '2']]],
    ['zero input', [['0', '2']]],
    ['equal inputs', [['1', '2'], ['1', '3']]],
    ['decreasing inputs', [['2', '2'], ['1', '3']]],
    ['bad output', [['1', 'x']]],
  ];
  for (const [why, pts] of bad) assert.throws(() => assertLadderPoints(pts), TypeError, why);
  assert.doesNotThrow(() => assertLadderPoints(Array.from({ length: 64 }, (_, i) => [String(i + 1), '0'])));

  const pts: [string, string][] = [
    ['100', '1000'],
    ['200', '1900'],
  ];
  assert.equal(interpolateLadder([], 5n), null);
  assert.equal(interpolateLadder(pts, 0n), null);
  assert.equal(interpolateLadder(pts, -5n), null);
  assert.equal(interpolateLadder(pts, 1n), 10n, 'below the first point at its rate');
  assert.equal(interpolateLadder(pts, 100n), 1000n);
  assert.equal(interpolateLadder(pts, 150n), 1450n);
  assert.equal(interpolateLadder(pts, 199n), 1891n, 'rounded down');
  assert.equal(interpolateLadder(pts, 200n), 1900n);
  assert.equal(interpolateLadder(pts, 201n), null, 'above the last point: none');
  assert.equal(interpolateLadder([['3', '10']], 2n), 6n, 'one point');
});

test('fees: floor per output; zero bps or zero base is zero', () => {
  assert.deepEqual(feeAmounts(9_999n, { protocolBps: 1, appBps: 1 }), { protocol: 0n, app: 0n });
  assert.deepEqual(feeAmounts(10_000n, { protocolBps: 1, appBps: 0 }), { protocol: 1n, app: 0n });
  assert.deepEqual(feeAmounts(0n, { protocolBps: 4, appBps: 12 }), { protocol: 0n, app: 0n });
  assert.deepEqual(feeAmounts(10n ** 30n, { protocolBps: 10_000, appBps: 0 }), { protocol: 10n ** 30n, app: 0n });
});

test('namespace (MIP-0006): version 0, 18 zero bytes, then the 10-byte id', () => {
  const ns = namespaceV0('mn-swap-v1');
  assert.equal(hex(ns), `00${'00'.repeat(18)}6d6e2d737761702d7631`);
  assert.equal(hex(namespaceV0('ab')), `${'00'.repeat(27)}6162`, 'short ids are left-padded');
  assert.throws(() => namespaceV0('mn-swap-v10'), /at most 10 bytes/);
  // Bytes, not characters: five two-byte characters fit, six do not.
  assert.equal(namespaceV0('ééééé').length, 29);
  assert.throws(() => namespaceV0('éééééé'), /at most 10 bytes/);
});

// ---- the Celestia client against a light node that answers badly ----

async function lightNode(answer: (body: any, req: IncomingMessage) => [number, string]) {
  const seen: { body: any; auth?: string }[] = [];
  const srv = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ body, auth: req.headers.authorization });
    const [status, text] = answer(body, req);
    res.writeHead(status, { 'content-type': 'application/json' }).end(text);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}

const rpcResult = (id: number, result: unknown): [number, string] => [200, JSON.stringify({ jsonrpc: '2.0', id, result })];

test('celestia: requests carry the namespace, the token and the gas settings', async () => {
  const node = await lightNode((b) => rpcResult(b.id, b.method === 'blob.Submit' ? 42 : { header: { height: '7' } }));
  try {
    const c = new CelestiaClient(node.url, 'tok');
    assert.equal(await c.networkHead(), 7);
    assert.equal(await c.submit(Uint8Array.of(1, 2, 3), { gasPrice: 0.01 }), 42);
    const submit = node.seen[1]!;
    assert.equal(submit.auth, 'Bearer tok');
    assert.equal(submit.body.method, 'blob.Submit');
    assert.deepEqual(submit.body.params, [[{ namespace: Buffer.from(namespaceV0('mn-swap-v1')).toString('base64'), data: 'AQID', share_version: 0 }], { gas_price: 0.01, is_gas_price_set: true }]);
    assert.ok(node.seen[0]!.body.id < submit.body.id, 'ids increase');
    await new CelestiaClient(node.url).submit(Uint8Array.of(1));
    assert.equal(node.seen[2]!.auth, undefined, 'no token, no header');
    assert.deepEqual(node.seen[2]!.body.params[1], { gas_price: 0.002, is_gas_price_set: false });
  } finally {
    await node.close();
  }
});

test('celestia: blob reads — none, not found, decoded blobs', async () => {
  const blob = (bytes: number[]) => ({ namespace: 'x', data: Buffer.from(bytes).toString('base64'), share_version: 0, commitment: 'c' });
  let answer: (id: number) => [number, string] = (id) => rpcResult(id, null);
  const node = await lightNode((b) => answer(b.id));
  try {
    const c = new CelestiaClient(node.url);
    assert.deepEqual(await c.getAll(5), []);
    answer = (id) => [200, JSON.stringify({ jsonrpc: '2.0', id, error: { code: 1, message: 'blob: not found' } })];
    assert.deepEqual(await c.getAll(5), [], 'not found is no blob');
    answer = (id) => rpcResult(id, [blob([1, 2]), blob([])]);
    assert.deepEqual(await c.getAll(5), [Uint8Array.of(1, 2), new Uint8Array()]);
  } finally {
    await node.close();
  }
});

test('celestia: malformed answers are CelestiaErrors, never a TypeError or a NaN', async () => {
  let answer: (id: number) => [number, string] = () => [200, ''];
  const node = await lightNode((b) => answer(b.id));
  const c = new CelestiaClient(node.url);
  const refused = async (why: string, a: typeof answer, call: () => Promise<unknown>, msg?: RegExp) => {
    answer = a;
    await assert.rejects(call(), (e: unknown) => e instanceof CelestiaError && (!msg || msg.test(e.message)), why);
  };
  try {
    await refused('an HTML 502', () => [502, '<html>bad gateway</html>'], () => c.networkHead(), /HTTP 502/);
    await refused('an empty body', () => [200, ''], () => c.networkHead(), /not JSON-RPC/);
    await refused('JSON null', () => [200, 'null'], () => c.networkHead());
    await refused('a 500 without an error object', (id) => [500, JSON.stringify({ jsonrpc: '2.0', id })], () => c.networkHead(), /HTTP 500/);
    await refused('a JSON-RPC error', (id) => [200, JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } })], () => c.networkHead(), /method not found/);
    await refused('an error without a message', (id) => [200, JSON.stringify({ jsonrpc: '2.0', id, error: { code: 'x' } })], () => c.networkHead());
    await refused('no header', (id) => rpcResult(id, {}), () => c.networkHead(), /bad height/);
    await refused('a null result', (id) => rpcResult(id, null), () => c.networkHead(), /bad height/);
    await refused('a non-numeric height', (id) => rpcResult(id, { header: { height: 'abc' } }), () => c.networkHead(), /bad height/);
    await refused('a negative height', (id) => rpcResult(id, { header: { height: '-1' } }), () => c.networkHead(), /bad height/);
    await refused('a fractional height', (id) => rpcResult(id, { header: { height: 1.5 } }), () => c.networkHead(), /bad height/);
    await refused('an object for a list', (id) => rpcResult(id, { data: 'AQ==' }), () => c.getAll(1), /not a list/);
    await refused('blob data that is not base64', (id) => rpcResult(id, [{ data: 'AQ*=' }]), () => c.getAll(1), /not base64/);
    await refused('blob data of a bad length', (id) => rpcResult(id, [{ data: 'AQI' }]), () => c.getAll(1), /not base64/);
    await refused('a blob without data', (id) => rpcResult(id, [{}]), () => c.getAll(1), /not base64/);
    await refused('a null blob', (id) => rpcResult(id, [null]), () => c.getAll(1), /not base64/);
    await refused('a submit without a height', (id) => rpcResult(id, 'ok'), () => c.submit(Uint8Array.of(1)), /bad height/);
    await refused('another error on read', (id) => [200, JSON.stringify({ jsonrpc: '2.0', id, error: { code: 1, message: 'height 9 from future' } })], () => c.getAll(9), /from future/);
  } finally {
    await node.close();
  }
});

test('celestia: an unreachable node rejects (no hang, no silent empty read)', async () => {
  const node = await lightNode(() => [200, '']);
  const url = node.url;
  await node.close();
  await assert.rejects(new CelestiaClient(url).getAll(1));
});
