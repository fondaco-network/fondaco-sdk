import { decodeOffer as decode, openOffer, verifyOpening, wellFormed, type DecodedOffer } from '@fondaco/ledger-kit';
import type { CoinOpening, FillError } from '@fondaco/protocol';
import type { SwapTerms } from './maker-types.js';

export { decode as decodeOffer, type DecodedOffer };

export type Validation = { ok: true; decoded: DecodedOffer } | { ok: false; error: FillError };

/**
 * `validateOffer`: the checks the quote API runs on a maker offer before handing
 * it to a user, and that the relay runs on third-party offers. Structure,
 * network and (when `verifyProofs`) proofs; a TTL long enough for the wallet step; legs
 * exactly as quoted (the user pays `want` USDM in total and nothing else); every fee
 * output present with the quoted amount and recipient, from its disclosed opening.
 * Runs on the ledger WASM; crates/ledger-native implements the same checks for the
 * relay's NIF and the conformance vectors keep them in step.
 */
export function validateOffer(
  offer: string,
  expect: { networkId: string; terms: SwapTerms; openings: CoinOpening[]; minRemainingMs: number; now?: Date; verifyProofs?: boolean },
): Validation {
  const fail = (cls: FillError['class'], message: string): Validation => ({ ok: false, error: { class: cls, message } });
  const now = expect.now ?? new Date();
  let d: DecodedOffer;
  try {
    d = decode(offer);
  } catch (e) {
    return fail('invalid_offer', `undecodable offer: ${(e as Error).message}`);
  }
  const wf = wellFormed(offer, { networkId: expect.networkId, now, verifyProofs: expect.verifyProofs });
  if (!wf.ok) return fail('invalid_offer', `${wf.error}: ${wf.message}`);
  if (d.hasContractActions) return fail('invalid_offer', 'offer contains contract actions');
  if (d.ttl === null || d.ttl - now.getTime() < expect.minRemainingMs) return fail('expired', `offer TTL leaves ${(d.ttl ?? 0) - now.getTime()} ms, need ${expect.minRemainingMs}`);

  const t = expect.terms;
  const wantDeltas = { [t.want.token]: (-BigInt(t.want.amount)).toString() };
  if (JSON.stringify(d.deltas) !== JSON.stringify(wantDeltas)) return fail('imbalance_mismatch', `offer legs ${JSON.stringify(d.deltas)} do not match the quote`);
  // NIGHT to the quoted address inside the leg, or (ladder offers) exactly `give` as a surplus.
  const wantOther = t.giveTo ? {} : { [`unshielded:${t.give.token}`]: t.give.amount };
  if (JSON.stringify(d.otherImbalances) !== JSON.stringify(wantOther)) return fail('imbalance_mismatch', `offer leaves ${JSON.stringify(d.otherImbalances)} for the wallet, expected ${JSON.stringify(wantOther)}`);
  if (t.giveTo) {
    const out = openOffer(offer).tx.intents;
    const pays = [...(out?.values() ?? [])].some((it) => (it.guaranteedUnshieldedOffer?.outputs ?? []).some((o) => o.owner === t.giveTo && o.type === t.give.token && o.value === BigInt(t.give.amount)));
    if (!pays) return fail('imbalance_mismatch', 'offer does not pay NIGHT to the quoted address');
  }

  const tx = openOffer(offer).tx;
  for (const fee of t.fees) {
    const [cpk] = fee.recipient.split(':');
    const o = expect.openings.find((x) => x.label === fee.label);
    if (!o) return fail('invalid_offer', `no opening for the ${fee.label} fee output`);
    if (o.type !== fee.token || o.value !== fee.amount || o.coinPublicKey !== cpk) return fail('invalid_offer', `${fee.label} fee opening does not match the quote`);
    if (!verifyOpening(tx, o)) return fail('invalid_offer', `${fee.label} fee output is not in the offer`);
  }
  return { ok: true, decoded: d };
}
