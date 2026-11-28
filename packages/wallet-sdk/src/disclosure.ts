// The disclosure record of a `compliant` fill (docs/privacy-levels.md §6): every fact of the
// fill, which only the client knows in full, sealed to a key the user holds. Until ledger
// viewing keys exist, this record is the disclosure; afterwards it is the index to the
// on-chain one.
//
// Keys. A root of 32 bytes that the app keeps for the user (the dApp connector API derives
// no keys for apps), and one period key per label, derived from it: HKDF-SHA-256 with the
// salt `si:disclosure:v1` and the label as info. A label names a period and a purpose
// (`audit/2026`, `tax/2026-q4`): handing an auditor the key of one label opens the records
// sealed under it and no other, so rotating the label each period keeps later fills closed.
//
// Proof. The record carries the relay's signed receipt of the fill (`si:fill-receipt:v1`,
// @fondaco/protocol/receipt): the fill, its request, the accepted quote's digest, amounts, fees,
// settlement, level and transaction, stated under the relay's key when the fill was
// finalized. An auditor checks it with `checkDisclosure` against the relay's published key:
// the record's readable fields must be the receipt's.
//
// Sealing. AES-256-GCM (WebCrypto: browsers and Node 22 alike) with a random 96-bit nonce
// and, as associated data, the form's tag, the label and the fill id: a record cannot be
// passed off as another fill's or another period's. The sealed form is one URL-safe string,
// `si-disclosure-v1.<label>.<nonce ‖ ciphertext>` (both parts base64url), which is what the
// relay keeps for whoever has the fill id; it cannot read it.

import type { FeeDeclaration, PrivacyLevel, Receiver, Settlement, TokenPair } from '@fondaco/protocol';
import { verifyFillReceipt, type FillReceipt } from '@fondaco/protocol/receipt';

export const DISCLOSURE_TAG = 'si-disclosure-v1';
const SALT = new TextEncoder().encode('si:disclosure:v1');
/** A label: lower case letters, digits and `/ _ -`, at most 64 characters, starting with a letter or digit. */
export const DISCLOSURE_LABEL = /^[a-z0-9][a-z0-9/_-]{0,63}$/;

/** Every fact of one fill, from the attested quote and the final status. */
export interface DisclosureRecord {
  v: 1;
  privacy: PrivacyLevel;
  network: string;
  /** The relay's verifying key. */
  relay: string;
  requestId: string;
  quoteDigest: string;
  fillId: string;
  txId: string | null;
  /** The pair as the quote signs it (raw types and kinds), and the symbols the user named. */
  pair: TokenPair;
  symbols: { give: string; want: string };
  giveAmount: string;
  wantAmount: string;
  feeDecl: FeeDeclaration;
  feeAmounts: { protocol: string; app: string };
  solverId: string;
  settlement: Settlement;
  receiver: Receiver;
  /** Unix ms, as the receipt states it. */
  finalizedAt: number;
  offerId?: string;
  /** The relay's signed receipt of the fill: what makes the fields above checkable. */
  receipt: FillReceipt;
}

/** The record's fields that the receipt states, and must state the same way. */
const RECEIPT_FIELDS = ['network', 'relay', 'fillId', 'requestId', 'quoteDigest', 'pair', 'giveAmount', 'wantAmount', 'feeAmounts', 'settlement', 'solverId', 'privacy', 'finalizedAt'] as const;

/**
 * Why a record does not hold up against the relay key `relayKey` (null when it does): the
 * receipt must be signed by that key, and every field the receipt states must be the
 * record's. What only the user knows (the receiving address, the symbols, an offer id) is
 * the user's word.
 */
export function disclosureError(record: DisclosureRecord, relayKey: string): string | null {
  if (!verifyFillReceipt(record.receipt, relayKey)) return 'the receipt is not signed by this relay key';
  for (const k of RECEIPT_FIELDS) {
    const a = record[k] as unknown;
    const b = record.receipt[k] as unknown;
    if (typeof a === 'object' && a !== null ? !deepEqual(a, b) : a !== b) return `${k} is not the receipt's`;
  }
  if ((record.txId ?? '') !== record.receipt.txId) return 'txId is not the receipt\'s';
  return null;
}

/** An auditor's check after `openDisclosure`: the record, or an error naming what does not hold. */
export function checkDisclosure(record: DisclosureRecord, relayKey: string): DisclosureRecord {
  const e = disclosureError(record, relayKey);
  if (e) throw new Error(`disclosure record of ${record.fillId}: ${e}`);
  return record;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqual((a as any)[k], (b as any)[k]));
}

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('disclosure records need WebCrypto (crypto.subtle)');
  return s;
};

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})*$/i.test(h)) throw new Error('not hex');
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const bytes = (k: Uint8Array | string, what: string): Uint8Array => {
  const b = typeof k === 'string' ? fromHex(k) : k;
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes`);
  return b;
};
const checkLabel = (label: string) => {
  if (!DISCLOSURE_LABEL.test(label)) throw new Error(`bad disclosure label ${JSON.stringify(label)}: ${DISCLOSURE_LABEL}`);
};
const aad = (label: string, fillId: string) => new TextEncoder().encode(`${DISCLOSURE_TAG}|${label}|${fillId}`);

/** A new random root (32 bytes, hex), for an app that keeps one per user. */
export function newDisclosureRoot(): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/** The default label: the calendar year of `at`, for an auditor (`audit/2026`). */
export function disclosureLabel(at: Date = new Date(), purpose = 'audit'): string {
  const label = `${purpose}/${at.getUTCFullYear()}`;
  checkLabel(label);
  return label;
}

/**
 * The period key of `label` under `root` (hex): what the user hands an auditor to open the
 * records of that label, and nothing else.
 */
export async function disclosureKey(root: Uint8Array | string, label: string): Promise<string> {
  checkLabel(label);
  const ikm = await subtle().importKey('raw', bytes(root, 'a disclosure root') as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new TextEncoder().encode(label) }, ikm, 256);
  return toHex(new Uint8Array(bits));
}

const aesKey = (key: Uint8Array | string, use: KeyUsage) => subtle().importKey('raw', bytes(key, 'a period key') as BufferSource, 'AES-GCM', false, [use]);

/** Seals a record under the period key of `label`: the string to keep or post. */
export async function sealDisclosure(record: DisclosureRecord, root: Uint8Array | string, label: string): Promise<string> {
  const key = await aesKey(await disclosureKey(root, label), 'encrypt');
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(label, record.fillId) }, key, new TextEncoder().encode(JSON.stringify(record))));
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce);
  out.set(ct, nonce.length);
  return `${DISCLOSURE_TAG}.${b64url(new TextEncoder().encode(label))}.${b64url(out)}`;
}

/** The label a sealed record names (in the clear: an auditor knows which key to try). */
export function disclosureLabelOf(sealed: string): string {
  const [tag, label] = sealed.split('.');
  if (tag !== DISCLOSURE_TAG || label === undefined) throw new Error('not a disclosure record');
  return new TextDecoder().decode(unb64url(label));
}

/**
 * Opens a sealed record with the period key of its label (an auditor's side). Throws when
 * the key is another label's, the record is another fill's, or it was altered.
 */
export async function openDisclosure(sealed: string, periodKey: Uint8Array | string, fillId: string): Promise<DisclosureRecord> {
  const parts = sealed.split('.');
  if (parts.length !== 3 || parts[0] !== DISCLOSURE_TAG) throw new Error('not a disclosure record');
  const label = new TextDecoder().decode(unb64url(parts[1]!));
  checkLabel(label);
  const body = unb64url(parts[2]!);
  if (body.length < 12 + 16) throw new Error('disclosure record too short');
  let plain: ArrayBuffer;
  try {
    plain = await subtle().decrypt({ name: 'AES-GCM', iv: body.slice(0, 12), additionalData: aad(label, fillId) }, await aesKey(periodKey, 'decrypt'), body.slice(12));
  } catch {
    throw new Error(`the record does not open with this key for fill ${fillId} (label ${label})`);
  }
  const r = JSON.parse(new TextDecoder().decode(plain)) as DisclosureRecord;
  if (r.v !== 1 || r.fillId !== fillId) throw new Error('the record is not this fill\'s');
  return r;
}
