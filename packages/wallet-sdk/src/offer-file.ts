import { bech32mEncode } from '@fondaco/protocol/bech32m';

// `encodeOfferFile` of @fondaco/protocol without node:crypto: the SDK is bundled for browsers,
// and @fondaco/protocol's entry point (offer ids, signatures) imports node:crypto.
// test/client.test.ts checks the two agree.
//
//   swapoffer1<bech32m(tx)>   (MIP-0005: the raw transaction bytes, nothing added)

export const OFFER_HRP = 'swapoffer';

/** An offer file of a sealed transaction (what `makeIntent` returns, as bytes). */
export function encodeOfferFile(tx: Uint8Array): string {
  return bech32mEncode(OFFER_HRP, tx);
}

export function unhex(s: string): Uint8Array {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new TypeError('not a hex string');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
