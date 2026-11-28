import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';

// The RFQ quote envelope of the MIP draft (docs/mip-draft-rfq-envelope.md): value
// forms (§2), payload encoding (§3), MIP-0031 signatures (§4), the quote, ladder and
// attestation objects (§5–§8), the fee and ladder arithmetic (§7, §9) and the client's
// checks of a response (§8). Section numbers below are the draft's.
//
// Runs in browsers and Node: @noble only, no node:crypto. The Elixir relay implements the
// same bytes (`SiRelay.Wire`); schemas/test-vectors/rfq-envelope.json pins both.

// ---- §2 value forms ----

export type TokenTag = 'SHIELDED' | 'UNSHIELDED';

/** A raw token type with its kind (the form of MIP-0006's `TokenLeg`). */
export interface Token {
  /** Hex32: the raw token type. */
  token: string;
  type: TokenTag;
}

export interface TokenPair {
  /** What the user gives. */
  give: Token;
  /** What the user receives. */
  want: Token;
}

export const SETTLEMENTS = ['solver_offer', 'user_offer'] as const;
export type Settlement = (typeof SETTLEMENTS)[number];

export interface FeeDeclaration {
  token: Token;
  protocolBps: number;
  appBps: number;
}

const U128 = 1n << 128n;

export const isIdentifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
/** The shortest decimal of an integer in [0, 2^128). */
export const isAmount = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v) && BigInt(v) < U128;
export const isPositiveAmount = (v: unknown): v is string => isAmount(v) && v !== '0';
/** An integer in [0, 2^53): a Time (Unix milliseconds) or a Count. */
export const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const isRate = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000;
export const isHex32 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const isNetwork = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v);
/** A `verifyingKey` in the wire form of MIP-0031 §5: x-only (Schnorr) or compressed (ECDSA). */
export const isKey = (v: unknown): v is string => typeof v === 'string' && (/^[0-9a-f]{64}$/.test(v) || /^0[23][0-9a-f]{64}$/.test(v));
/**
 * A configured verifying key in the form of §4. A key written in the earlier, uncompressed
 * SEC1 form (`04‖x‖y`) is read as its compressed form, so a key pinned before the envelope
 * changed still names the same relay.
 */
export function normalizeKey(key: string): string {
  const k = key.toLowerCase();
  if (!/^04[0-9a-f]{128}$/.test(k)) return k;
  return (parseInt(k.slice(-1), 16) % 2 === 1 ? '03' : '02') + k.slice(2, 66);
}
export const isToken = (v: unknown): v is Token => isRecord(v) && isHex32(v.token) && (v.type === 'SHIELDED' || v.type === 'UNSHIELDED');
export const isSettlement = (v: unknown): v is Settlement => v === 'solver_offer' || v === 'user_offer';

export const sameToken = (a: Token, b: Token): boolean => a.type === b.type && a.token === b.token;
const samePair = (a: TokenPair, b: TokenPair): boolean => sameToken(a.give, b.give) && sameToken(a.want, b.want);
const sameFees = (a: FeeDeclaration, b: FeeDeclaration): boolean => sameToken(a.token, b.token) && a.protocolBps === b.protocolBps && a.appBps === b.appBps;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isPair = (v: unknown): v is TokenPair => isRecord(v) && isToken(v.give) && isToken(v.want) && !sameToken(v.give, v.want);

/** Why a fee declaration breaks §9 for this pair (null when it holds). */
export function feeDeclError(decl: unknown, pair: TokenPair): string | null {
  if (!isRecord(decl) || !isToken(decl.token) || !isRate(decl.protocolBps) || !isRate(decl.appBps)) return 'malformed fee declaration';
  if (!sameToken(decl.token, pair.give) && !sameToken(decl.token, pair.want)) return 'the fee token is not one of the pair';
  if (decl.protocolBps + decl.appBps > 10_000) return 'the fee rates exceed 10000 bps together';
  if (decl.protocolBps + decl.appBps > 0 && decl.token.type !== 'SHIELDED') return 'fees need a shielded fee token';
  return null;
}

// ---- §3 payload encoding ----

export const QUOTE_TAG = 'midnight:rfq:quote[v1]';
export const INDICATIVE_TAG = 'midnight:rfq:indicative[v1]';
export const LADDER_TAG = 'midnight:rfq:ladder[v1]';
export const ATTESTATION_TAG = 'midnight:rfq:attestation[v1]';

const utf8 = new TextEncoder();

/** Each field as a 4-byte big-endian length and its UTF-8 bytes, in order. */
export function encodeFields(fields: string[]): Uint8Array {
  const parts = fields.map((f) => utf8.encode(f));
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let off = 0;
  for (const p of parts) {
    view.setUint32(off, p.length, false);
    out.set(p, off + 4);
    off += 4 + p.length;
  }
  return out;
}

export function hex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function unhex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const tokenFields = (t: Token): string[] => [t.type, t.token];
const dec = (n: number): string => String(n);

// ---- §5 request terms, §6 quote ----

export interface RequestTerms {
  network: string;
  /** The relay's verifying key. */
  relay: string;
  requestId: string;
  appId: string;
  pair: TokenPair;
  giveAmount: string;
  feeDecl: FeeDeclaration;
  settlements: Settlement[];
}

export interface QuoteFields {
  network: string;
  relay: string;
  requestId: string;
  appId: string;
  pair: TokenPair;
  giveAmount: string;
  feeDecl: FeeDeclaration;
  quoteId: string;
  solverId: string;
  /** What the user receives, after fees. */
  wantAmount: string;
  settlement: Settlement;
  expiresAt: number;
  /** MIP-0005 offer ids the settlement merges besides the user's and the solver's own. */
  uses: string[];
  /** True: signed by the solver and binding. False: derived by the relay from a ladder. */
  firm: boolean;
}

export interface Quote extends QuoteFields {
  /** Present exactly when `firm` is true. */
  solverSig?: Signature;
}

/** `P_quote`: 20 fields (§6). The tag says whether the quote is firm. */
export function quotePayload(q: QuoteFields): Uint8Array {
  return encodeFields([
    q.firm ? QUOTE_TAG : INDICATIVE_TAG,
    q.network,
    q.relay,
    q.requestId,
    q.quoteId,
    q.solverId,
    q.appId,
    ...tokenFields(q.pair.give),
    ...tokenFields(q.pair.want),
    q.giveAmount,
    q.wantAmount,
    q.settlement,
    ...tokenFields(q.feeDecl.token),
    dec(q.feeDecl.protocolBps),
    dec(q.feeDecl.appBps),
    dec(q.expiresAt),
    // Offer ids are lowercase hex, so this order is also the bytewise one.
    [...q.uses].sort().join(','),
  ]);
}

/** SHA-256 of a payload, as Hex32. */
export const payloadDigest = (payload: Uint8Array): string => hex(sha256(payload));

/** The quote digest: SHA-256 of `P_quote` (not of the signed message). */
export const quoteDigest = (q: QuoteFields): string => payloadDigest(quotePayload(q));

/** Why `q` is not a well-formed quote (null when it is). Signatures are checked apart. */
export function quoteFormError(q: unknown): string | null {
  if (!isRecord(q)) return 'a quote is an object';
  if (!isNetwork(q.network)) return 'network';
  if (!isKey(q.relay)) return 'relay';
  for (const k of ['requestId', 'appId', 'quoteId', 'solverId'] as const) if (!isIdentifier(q[k])) return k;
  if (!isPair(q.pair)) return 'pair';
  if (!isPositiveAmount(q.giveAmount)) return 'giveAmount';
  if (!isPositiveAmount(q.wantAmount)) return 'wantAmount';
  if (!isSettlement(q.settlement)) return 'settlement';
  const fees = feeDeclError(q.feeDecl, q.pair);
  if (fees) return fees;
  if (!isCount(q.expiresAt)) return 'expiresAt';
  if (!Array.isArray(q.uses) || !q.uses.every(isHex32) || new Set(q.uses).size !== q.uses.length) return 'uses';
  if (typeof q.firm !== 'boolean') return 'firm';
  if (q.firm !== (q.solverSig !== undefined)) return 'solverSig is present exactly when the quote is firm';
  if (!q.firm && q.settlement !== 'user_offer') return 'an indicative quote settles by user_offer';
  return null;
}

/** Whether a quote repeats these request terms unchanged (§6, rule 1 and 2). */
export function quoteMatchesTerms(q: QuoteFields, t: RequestTerms): boolean {
  return q.network === t.network && q.relay === t.relay && q.requestId === t.requestId && q.appId === t.appId && samePair(q.pair, t.pair) && q.giveAmount === t.giveAmount && sameFees(q.feeDecl, t.feeDecl) && t.settlements.includes(q.settlement);
}

// ---- §7 ladder ----

export interface LadderFields {
  network: string;
  relay: string;
  solverId: string;
  pair: TokenPair;
  seq: number;
  validUntil: number;
  /** [input, output]: for `input` of `pair.give` received, the solver pays `output` of `pair.want`, before fees. */
  points: [string, string][];
}

export interface Ladder extends LadderFields {
  solverSig: Signature;
}

/** `P_ladder`: 11 fields (§7). */
export function ladderPayload(l: LadderFields): Uint8Array {
  return encodeFields([LADDER_TAG, l.network, l.relay, l.solverId, ...tokenFields(l.pair.give), ...tokenFields(l.pair.want), dec(l.seq), dec(l.validUntil), l.points.map(([x, y]) => `${x}:${y}`).join(',')]);
}

/** Why `points` is not a ladder's points (null when it is): 1 to 64, inputs increasing from above zero. */
export function ladderPointsError(points: unknown): string | null {
  if (!Array.isArray(points) || points.length === 0 || points.length > 64) return 'ladder: 1 to 64 points';
  let last = 0n;
  for (const p of points) {
    if (!Array.isArray(p) || p.length !== 2 || !isAmount(p[0]) || !isAmount(p[1])) return 'ladder: points are [input, output] base-unit strings';
    if (BigInt(p[0]) <= last) return 'ladder: inputs must increase';
    last = BigInt(p[0]);
  }
  return null;
}

export function assertLadderPoints(points: unknown): asserts points is [string, string][] {
  const e = ladderPointsError(points);
  if (e) throw new TypeError(e);
}

export function ladderFormError(l: unknown): string | null {
  if (!isRecord(l)) return 'a ladder is an object';
  if (!isNetwork(l.network)) return 'network';
  if (!isKey(l.relay)) return 'relay';
  if (!isIdentifier(l.solverId)) return 'solverId';
  if (!isPair(l.pair)) return 'pair';
  if (!isCount(l.seq)) return 'seq';
  if (!isCount(l.validUntil)) return 'validUntil';
  return ladderPointsError(l.points);
}

/**
 * A ladder's output at `amount` (§7): proportional below the first point, linear between
 * points, none above the last. Integer division, truncating toward zero.
 */
export function interpolateLadder(points: [string, string][], amount: bigint): bigint | null {
  const pts = points.map(([i, o]) => [BigInt(i), BigInt(o)] as const);
  if (pts.length === 0 || amount <= 0n) return null;
  const [i0, o0] = pts[0]!;
  if (amount <= i0) return (o0 * amount) / i0;
  for (let k = 1; k < pts.length; k++) {
    const [ia, oa] = pts[k - 1]!;
    const [ib, ob] = pts[k]!;
    if (amount <= ib) return oa + ((ob - oa) * (amount - ia)) / (ib - ia);
  }
  return null;
}

/**
 * What the user would receive from a ladder for a request (§7): fees in the give token come
 * off the input first; fees in the want token come out of the output. Null when the ladder
 * gives nothing at that size.
 */
export function indicativeWantAmount(points: [string, string][], giveAmount: bigint, pair: TokenPair, decl: FeeDeclaration): bigint | null {
  const p = BigInt(decl.protocolBps);
  const a = BigInt(decl.appBps);
  let w: bigint | null;
  if (sameToken(decl.token, pair.give)) w = interpolateLadder(points, giveAmount - (giveAmount * p) / 10_000n - (giveAmount * a) / 10_000n);
  else {
    const gross = interpolateLadder(points, giveAmount);
    w = gross === null ? null : (gross * 10_000n) / (10_000n + p + a);
  }
  return w === null || w <= 0n ? null : w;
}

// ---- §9 fees ----

/** The fee base: the fee-token side of the fill. */
export function feeBase(pair: TokenPair, decl: FeeDeclaration, giveAmount: bigint, wantAmount: bigint): bigint {
  return sameToken(decl.token, pair.give) ? giveAmount : wantAmount;
}

/** Each fee is floor(base × rate / 10 000). */
export function feeAmounts(base: bigint, decl: Pick<FeeDeclaration, 'protocolBps' | 'appBps'>): { protocol: bigint; app: bigint } {
  return { protocol: (base * BigInt(decl.protocolBps)) / 10_000n, app: (base * BigInt(decl.appBps)) / 10_000n };
}

/** A shielded output's opening (§9). The verifier computes the commitment. */
export interface CoinOpening {
  label: string;
  /** Hex32: the raw token type. */
  type: string;
  nonce: string;
  value: string;
  coinPublicKey: string;
  /** What the solver computed; a verifier recomputes it and never relies on this. */
  commitment?: string;
}

// ---- §8 attestation ----

export interface AttestationFields {
  network: string;
  requestId: string;
  appId: string;
  pair: TokenPair;
  giveAmount: string;
  feeDecl: FeeDeclaration;
  quotesReceived: number;
  quotesDigest: string;
  /** The digest of the quote ranked first; null when there are no quotes. */
  best: string | null;
  at: number;
}

export interface Attestation extends AttestationFields {
  relaySig: Signature;
}

/** `P_attestation`: 17 fields (§8). */
export function attestationPayload(a: AttestationFields): Uint8Array {
  return encodeFields([
    ATTESTATION_TAG,
    a.network,
    a.requestId,
    a.appId,
    ...tokenFields(a.pair.give),
    ...tokenFields(a.pair.want),
    a.giveAmount,
    ...tokenFields(a.feeDecl.token),
    dec(a.feeDecl.protocolBps),
    dec(a.feeDecl.appBps),
    dec(a.quotesReceived),
    a.quotesDigest,
    a.best ?? '',
    dec(a.at),
  ]);
}

/** SHA-256 of the quotes' 32-byte digests, concatenated in ascending bytewise order. */
export function quotesDigest(digests: string[]): string {
  const sorted = [...digests].sort();
  const all = new Uint8Array(32 * sorted.length);
  sorted.forEach((d, i) => all.set(unhex(d), 32 * i));
  return hex(sha256(all));
}

export function attestationFormError(a: unknown): string | null {
  if (!isRecord(a)) return 'an attestation is an object';
  if (!isNetwork(a.network)) return 'network';
  if (!isIdentifier(a.requestId)) return 'requestId';
  if (!isIdentifier(a.appId)) return 'appId';
  if (!isPair(a.pair)) return 'pair';
  if (!isPositiveAmount(a.giveAmount)) return 'giveAmount';
  const fees = feeDeclError(a.feeDecl, a.pair);
  if (fees) return fees;
  if (!isCount(a.quotesReceived)) return 'quotesReceived';
  if (!isHex32(a.quotesDigest)) return 'quotesDigest';
  if (a.best !== null && !isHex32(a.best)) return 'best';
  if (!isCount(a.at)) return 'at';
  return null;
}

// ---- §4 signatures ----

export type SignatureScheme = 'schnorr_bip340' | 'ecdsa_secp256k1_sha256';

/** MIP-0031's `Signature` without `data`: the payload is rebuilt from the object signed. */
export interface Signature {
  scheme: SignatureScheme;
  /** 128 hex characters. */
  signature: string;
  /** 64 hex characters (Schnorr, x-only) or 66 (ECDSA, compressed). */
  verifyingKey: string;
}

/** `M = "midnight_signed_message:" ‖ dec(len(P)) ‖ ":" ‖ P` (MIP-0031 §1). */
export function signedMessage(payload: Uint8Array): Uint8Array {
  const prefix = utf8.encode(`midnight_signed_message:${payload.length}:`);
  const m = new Uint8Array(prefix.length + payload.length);
  m.set(prefix);
  m.set(payload, prefix.length);
  return m;
}

/** `h = SHA-256(M)`: what both schemes sign (MIP-0031 §3). */
export const messageDigest = (payload: Uint8Array): Uint8Array => sha256(signedMessage(payload));

export interface SigningKey {
  scheme: SignatureScheme;
  secretHex: string;
  /** The key as it appears in a `Signature` and as a relay's or solver's identity. */
  verifyingKey: string;
}

/** A signing key from a 32-byte secret (64 hex characters). ECDSA unless told otherwise. */
export function signingKeyFromSecret(secretHex: string, scheme: SignatureScheme = 'ecdsa_secp256k1_sha256'): SigningKey {
  // A short or padded secret would be read as another scalar: 32 bytes exactly.
  if (!/^[0-9a-fA-F]{64}$/.test(secretHex)) throw new Error('signing key: expected a 32-byte secret, 64 hex characters');
  const secret = unhex(secretHex.toLowerCase());
  const verifyingKey = scheme === 'schnorr_bip340' ? hex(schnorr.getPublicKey(secret)) : hex(secp256k1.getPublicKey(secret, true));
  return { scheme, secretHex: secretHex.toLowerCase(), verifyingKey };
}

/** Signs a payload as §4 says: ECDSA with RFC 6979 and a low `s`, or BIP-340. */
export function signPayload(payload: Uint8Array, key: SigningKey): Signature {
  const h = messageDigest(payload);
  const secret = unhex(key.secretHex);
  const signature = key.scheme === 'schnorr_bip340' ? hex(schnorr.sign(h, secret)) : secp256k1.sign(h, secret, { lowS: true, prehash: false }).toCompactHex();
  return { scheme: key.scheme, signature, verifyingKey: key.verifyingKey };
}

/** Whether `sig` has the wire form of its scheme (MIP-0031 §5). */
export function signatureFormOk(sig: unknown): sig is Signature {
  if (!isRecord(sig) || typeof sig.signature !== 'string' || typeof sig.verifyingKey !== 'string') return false;
  if (!/^[0-9a-f]{128}$/.test(sig.signature)) return false;
  if (sig.scheme === 'schnorr_bip340') return /^[0-9a-f]{64}$/.test(sig.verifyingKey);
  if (sig.scheme === 'ecdsa_secp256k1_sha256') return /^0[23][0-9a-f]{64}$/.test(sig.verifyingKey);
  return false;
}

/**
 * Whether `sig` is valid for `payload` (§4): the wire form, then the scheme's verification
 * over `h`, rejecting an ECDSA signature with a high `s`. It says nothing about whose key
 * `verifyingKey` is: compare it with a key held from elsewhere.
 */
export function signatureValid(payload: Uint8Array, sig: unknown): sig is Signature {
  if (!signatureFormOk(sig)) return false;
  try {
    const h = messageDigest(payload);
    if (sig.scheme === 'schnorr_bip340') return schnorr.verify(unhex(sig.signature), h, unhex(sig.verifyingKey));
    return secp256k1.verify(unhex(sig.signature), h, unhex(sig.verifyingKey), { lowS: true, prehash: false });
  } catch {
    return false;
  }
}

/** Whether `sig` is valid for `payload` under one of `keys` (keys held from elsewhere). */
export const signedBy = (payload: Uint8Array, sig: unknown, keys: readonly string[]): sig is Signature => signatureFormOk(sig) && keys.includes(sig.verifyingKey) && signatureValid(payload, sig);

export const signQuote = (q: QuoteFields, key: SigningKey): Signature => signPayload(quotePayload(q), key);
export const signLadder = (l: LadderFields, key: SigningKey): Signature => signPayload(ladderPayload(l), key);
export const signAttestation = (a: AttestationFields, key: SigningKey): Signature => signPayload(attestationPayload(a), key);

// ---- §8 the client's checks ----

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

export interface ResponseExpectation {
  /** The relay's verifying key, held before the exchange (never taken from the response). */
  relay: string;
  network: string;
  appId: string;
  pair: TokenPair;
  giveAmount: string;
}

export interface CheckedQuote extends Quote {
  quoteDigest: string;
}

/**
 * The five checks a client makes of a response before relying on it (§8). Returns the
 * quotes with their digests and the one the relay ranked best; throws an `EnvelopeError`
 * that says which check failed.
 */
export function checkResponse(response: { quotes: unknown; attestation: unknown }, expected: ResponseExpectation): { quotes: CheckedQuote[]; best: CheckedQuote | null; attestation: Attestation } {
  const fail = (why: string): never => {
    throw new EnvelopeError(why);
  };
  const a = response.attestation as Attestation;
  const form = attestationFormError(a);
  if (form) fail(`attestation: ${form}`);

  // 1. The relay's signature, under the key held before the exchange.
  if (!signedBy(attestationPayload(a), a.relaySig, [expected.relay])) fail('attestation: not signed by the relay key this client holds');

  // 2. What was asked for; the fees satisfy §9 (checked by the form above).
  if (a.network !== expected.network) fail('attestation: another network');
  if (a.appId !== expected.appId) fail('attestation: another app');
  if (!samePair(a.pair, expected.pair)) fail('attestation: another pair');
  if (a.giveAmount !== expected.giveAmount) fail('attestation: another size');

  // 3. Every quote repeats those terms; firm quotes are signed, indicative ones are not.
  if (!Array.isArray(response.quotes)) fail('quotes: a list is expected');
  const quotes: CheckedQuote[] = [];
  for (const raw of response.quotes as unknown[]) {
    const q = raw as Quote;
    const e = quoteFormError(q);
    if (e) fail(`quote: ${e}`);
    if (q.relay !== expected.relay) fail('quote: another relay');
    if (q.network !== a.network || q.requestId !== a.requestId || q.appId !== a.appId || !samePair(q.pair, a.pair) || q.giveAmount !== a.giveAmount || !sameFees(q.feeDecl, a.feeDecl)) fail('quote: its request terms differ from the attestation');
    const payload = quotePayload(q);
    if (q.firm && !signatureValid(payload, q.solverSig)) fail('quote: a firm quote without a valid signature');
    quotes.push({ ...q, quoteDigest: payloadDigest(payload) });
  }

  // 4. The attestation commits to exactly these quotes.
  const digests = quotes.map((q) => q.quoteDigest);
  if (new Set(digests).size !== digests.length) fail('quotes: the same quote twice');
  if (quotes.length !== a.quotesReceived) fail('attestation: quotesReceived differs from the quotes returned');
  if (quotesDigest(digests) !== a.quotesDigest) fail('attestation: quotesDigest differs from the quotes returned');

  // 5. `best` is one of them and none pays the user more.
  if (quotes.length === 0) {
    if (a.best !== null) fail('attestation: a best quote with no quotes');
    return { quotes, best: null, attestation: a };
  }
  const best = quotes.find((q) => q.quoteDigest === a.best);
  if (!best) return fail('attestation: best is not one of the quotes returned');
  if (quotes.some((q) => BigInt(q.wantAmount) > BigInt(best.wantAmount))) fail('attestation: a quote pays more than the one named best');
  return { quotes, best, attestation: a };
}
