// The fill receipt: what the relay states, under its key, when a fill is finalized. It ties
// the fill to its request and to the quote the user accepted (by digest), with the amounts,
// the fees, the settlement, the privacy level and the transaction. A quote's signature and
// the attestation are made before anything is accepted; this is the one signed statement
// that a fill happened on those terms. A compliant fill's disclosure record carries it, so
// an auditor checks one signature against the relay's published key.
//
// Not part of the MIP draft; signed the same way (envelope.ts, §4), under its own domain.
// Browser-safe: it needs only the envelope. Pinned by schemas/test-vectors/fill-receipt.json.

import { encodeFields, isAmount, isCount, isIdentifier, isKey, isNetwork, isPositiveAmount, isSettlement, isToken, signedBy, signPayload, type Settlement, type Signature, type SigningKey, type TokenPair } from './envelope.js';

export const RECEIPT_DOMAIN = 'si:fill-receipt:v1';

export interface FillReceiptFields {
  network: string;
  /** The relay's verifying key: the key that signs the receipt. */
  relay: string;
  fillId: string;
  requestId: string;
  /** The digest of the accepted quote (its payload's SHA-256), as the attestation commits to it. */
  quoteDigest: string;
  pair: TokenPair;
  giveAmount: string;
  wantAmount: string;
  feeAmounts: { protocol: string; app: string };
  settlement: Settlement;
  solverId: string;
  /** `public`, `shielded` or `compliant`; `''` for a request from before privacy levels. */
  privacy: string;
  /** `''` when the relay did not learn it. */
  txId: string;
  /** Unix milliseconds. */
  finalizedAt: number;
}

export interface FillReceipt extends FillReceiptFields {
  relaySig: Signature;
}

/** The signed payload: every field, length-prefixed, in this order. */
export function fillReceiptPayload(r: FillReceiptFields): Uint8Array {
  return encodeFields([
    RECEIPT_DOMAIN,
    r.network,
    r.relay,
    r.fillId,
    r.requestId,
    r.quoteDigest,
    r.pair.give.type,
    r.pair.give.token,
    r.pair.want.type,
    r.pair.want.token,
    r.giveAmount,
    r.wantAmount,
    r.feeAmounts.protocol,
    r.feeAmounts.app,
    r.settlement,
    r.solverId,
    r.privacy,
    r.txId,
    String(r.finalizedAt),
  ]);
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why `r` is not a well-formed receipt (null when it is). The signature is checked apart. */
export function fillReceiptFormError(r: unknown): string | null {
  if (!isRecord(r)) return 'not an object';
  if (!isNetwork(r.network)) return 'network';
  if (!isKey(r.relay)) return 'relay';
  for (const k of ['fillId', 'requestId', 'solverId'] as const) if (!isIdentifier(r[k])) return k;
  if (typeof r.quoteDigest !== 'string' || !/^[0-9a-f]{64}$/.test(r.quoteDigest)) return 'quoteDigest';
  if (!isRecord(r.pair) || !isToken(r.pair.give) || !isToken(r.pair.want)) return 'pair';
  if (!isPositiveAmount(r.giveAmount)) return 'giveAmount';
  if (!isPositiveAmount(r.wantAmount)) return 'wantAmount';
  if (!isRecord(r.feeAmounts) || !isAmount(r.feeAmounts.protocol) || !isAmount(r.feeAmounts.app)) return 'feeAmounts';
  if (!isSettlement(r.settlement)) return 'settlement';
  if (!['', 'public', 'shielded', 'compliant'].includes(r.privacy)) return 'privacy';
  if (typeof r.txId !== 'string' || r.txId.length > 256) return 'txId';
  if (!isCount(r.finalizedAt)) return 'finalizedAt';
  if (!isRecord(r.relaySig)) return 'relaySig';
  return null;
}

/** Signs a receipt (the relay's side; tests and vectors). */
export const signFillReceipt = (r: FillReceiptFields, key: SigningKey): Signature => signPayload(fillReceiptPayload(r), key);

/**
 * Whether `r` is a well-formed receipt signed by `relayKey`, the relay key the checker
 * holds (never the key the receipt names: that must be the same key).
 */
export function verifyFillReceipt(r: unknown, relayKey: string): r is FillReceipt {
  if (fillReceiptFormError(r) !== null) return false;
  const x = r as FillReceipt;
  return x.relay === relayKey && signedBy(fillReceiptPayload(x), x.relaySig, [relayKey]);
}
