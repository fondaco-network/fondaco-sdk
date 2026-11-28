import { createHash } from 'node:crypto';
import { bech32mDecode, bech32mEncode } from './bech32m.js';

// MIP-0005 offer file:
//
//   swapoffer1<bech32m(tx)>   bech32m (BIP-350); the 90-character limit is not enforced
//   tx = the canonical ledger serialization of a proven, imbalanced Transaction
//        (`Transaction.serialize()`: the ledger's own tagged format, nothing added)
//
// offerId = lowercase hex SHA-256 of the raw transaction bytes, never of the string. The
// offer's expiry is in the transaction: the earliest TTL of its intents (and, for
// shielded inputs, the ledger's Merkle-root window). MIP-0006 publishes exactly these
// bytes as the Celestia blob, so a blob's hash is its offer id.
//
// Decoding here checks the HRP and the checksum; deserializing the transaction is
// @fondaco/ledger-kit's (`openOffer`), which needs the ledger WASM.

export const OFFER_HRP = 'swapoffer';

export function encodeOfferFile(tx: Uint8Array): string {
  return bech32mEncode(OFFER_HRP, tx);
}

/** The raw transaction bytes of a `swapoffer1…` string. */
export function offerTxFromString(str: string): Uint8Array {
  let decoded;
  try {
    decoded = bech32mDecode(str);
  } catch (e) {
    throw new OfferFormatError((e as Error).message);
  }
  if (decoded.hrp !== OFFER_HRP) throw new OfferFormatError(`expected hrp '${OFFER_HRP}', got '${decoded.hrp}'`);
  return decoded.bytes;
}

export function decodeOfferFile(str: string): { tx: Uint8Array; offerId: string } {
  const tx = offerTxFromString(str);
  return { tx, offerId: offerIdOf(tx) };
}

export function offerIdOf(tx: Uint8Array): string {
  return createHash('sha256').update(tx).digest('hex');
}

export class OfferFormatError extends Error {
  override name = 'OfferFormatError';
}
