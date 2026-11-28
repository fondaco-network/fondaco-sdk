import { createHash } from 'node:crypto';
import { offerTxFromString } from '@fondaco/protocol';
import { L, strictness, type ProvenTx } from './ledger.js';
import { deserializeSealed, outputCommitments, type SealMode } from './swap.js';

// The `ledger-native` API evaluated with the ledger's own WASM. The Rust crate
// (crates/ledger-native) implements the same functions for the relay's NIF; the
// conformance vectors in schemas/test-vectors keep both sides identical.

export interface DecodedOffer {
  offerId: string;
  /** Unix ms: the earliest intent TTL, or null when the offer has no intent (MIP-0005). */
  ttl: number | null;
  segments: number[];
  inputsCount: number;
  outputsCount: number;
  transientsCount: number;
  /** Segment-0 shielded imbalances, maker perspective (positive = maker gives). */
  deltas: Record<string, string>;
  nullifiers: string[];
  sizeBytes: number;
  /** Non-shielded imbalance entries (DUST/unshielded). */
  otherImbalances: Record<string, string>;
  hasContractActions: boolean;
  /** Output commitments (fee-output checks). */
  commitments: string[];
  /** 'erased' only on the devnet mock path (swap.ts). */
  proofs: SealMode;
}

export type WellFormedResult = { ok: true } | { ok: false; error: string; message: string };

export interface OfferHandle {
  tx: ProvenTx;
  /** The raw transaction bytes: the offer file's payload and the MIP-0006 blob. */
  txBytes: Uint8Array;
  proofs: SealMode;
}

export function openOffer(input: Uint8Array | string): OfferHandle {
  const txBytes = typeof input === 'string' ? offerTxFromString(input) : input;
  const { tx, mode } = deserializeSealed(txBytes);
  return { tx: tx as ProvenTx, txBytes, proofs: mode };
}

export function offerId(input: Uint8Array | string): string {
  const txBytes = typeof input === 'string' ? offerTxFromString(input) : input;
  return createHash('sha256').update(txBytes).digest('hex');
}

export function imbalances(input: Uint8Array | string | OfferHandle, segment = 0): Record<string, string> {
  const h = isHandle(input) ? input : openOffer(input);
  const out: Record<string, string> = {};
  for (const [tt, v] of h.tx.imbalances(segment)) {
    if (tt.tag === 'shielded' && v !== 0n) out[tt.raw] = v.toString();
  }
  return out;
}

export function decodeOffer(input: Uint8Array | string): DecodedOffer {
  const h = openOffer(input);
  const g = h.tx.guaranteedOffer;
  const fallible = h.tx.fallibleOffer ? [...h.tx.fallibleOffer.values()] : [];
  const offers = [g, ...fallible].filter((o) => o !== undefined);
  const intents = h.tx.intents ? [...h.tx.intents.entries()] : [];
  const intentTtl = intents.reduce<number | null>((min, [, it]) => (min === null ? it.ttl.getTime() : Math.min(min, it.ttl.getTime())), null);
  const other: Record<string, string> = {};
  for (const [tt, v] of h.tx.imbalances(0)) {
    if (tt.tag !== 'shielded' && v !== 0n) other[tt.tag === 'dust' ? 'dust' : `unshielded:${tt.raw}`] = v.toString();
  }
  return {
    offerId: createHash('sha256').update(h.txBytes).digest('hex'),
    ttl: intentTtl,
    segments: [...(g ? [0] : []), ...(h.tx.fallibleOffer ? [...h.tx.fallibleOffer.keys()] : []), ...intents.map(([s]) => s)],
    inputsCount: offers.reduce((n, o) => n + o.inputs.length, 0),
    outputsCount: offers.reduce((n, o) => n + o.outputs.length, 0),
    transientsCount: offers.reduce((n, o) => n + o.transients.length, 0),
    deltas: imbalances(h, 0),
    nullifiers: offers.flatMap((o) => [...o.inputs.map((i) => i.nullifier), ...o.transients.map((t) => t.nullifier)]),
    sizeBytes: h.txBytes.length,
    otherImbalances: other,
    hasContractActions: intents.some(([, it]) => it.actions.length > 0),
    commitments: outputCommitments(h.tx),
    proofs: h.proofs,
  };
}

/**
 * Context-free well-formedness: network id, structure, Pedersen binding, byte limits and
 * (when `verifyProofs`) Zswap proofs. Balancing is not enforced, an offer is unbalanced by
 * construction. Merkle-root and nullifier checks need chain state and belong to the
 * receiver's liveness check (MIP-0005 receiver duties).
 *
 * Proof verification: devnet offers are mock-proven, which the ledger WASM cannot
 * verify, so the WASM path erases proofs and checks the rest. Proofs are verified by the
 * NIF (`mock-verify` on devnet, real on Preprod) and by the proof-checking adapter.
 */
export function wellFormed(input: Uint8Array | string, params: { networkId: string; now?: Date; verifyProofs?: boolean }): WellFormedResult {
  let h: OfferHandle;
  try {
    h = openOffer(input);
  } catch (e) {
    return { ok: false, error: 'decode', message: String((e as Error).message ?? e) };
  }
  try {
    const ref = L.LedgerState.blank(params.networkId);
    const tx = params.verifyProofs || h.proofs === 'erased' ? h.tx : h.tx.eraseProofs();
    tx.wellFormed(ref, strictness({ balancing: false, proofs: params.verifyProofs ?? false }), params.now ?? new Date());
    return { ok: true };
  } catch (e) {
    const message = String((e as Error).message ?? e);
    return { ok: false, error: classifyLedgerError(message), message };
  }
}

/**
 * Why a transaction does not settle entirely in its guaranteed section (null when it
 * does): a fallible Zswap offer, a fallible unshielded offer with inputs or outputs, or a
 * non-DUST imbalance in a segment other than 0. A counterparty could otherwise put its
 * side in a section it then makes fail while ours lands (review S-C1).
 */
export function fallibleContent(tx: Pick<ProvenTx, 'fallibleOffer' | 'intents' | 'imbalances'>): string | null {
  if (tx.fallibleOffer && tx.fallibleOffer.size > 0) return 'a fallible zswap section';
  const segments = new Set<number>([...(tx.fallibleOffer?.keys() ?? [])]);
  for (const [seg, it] of tx.intents ?? []) {
    const f = it.fallibleUnshieldedOffer;
    if (f && (f.inputs.length > 0 || f.outputs.length > 0)) return `a fallible unshielded section in segment ${seg}`;
    segments.add(seg);
  }
  for (const seg of segments) {
    if (seg === 0) continue;
    for (const [tt, v] of tx.imbalances(seg)) if (tt.tag !== 'dust' && v !== 0n) return `an unbalanced segment ${seg}`;
  }
  return null;
}

export function classifyLedgerError(message: string): string {
  if (/network ID/i.test(message)) return 'network_mismatch';
  if (/nullifier|double ?spend|already spent/i.test(message) && !/dust/i.test(message)) return 'input_spent';
  if (/dust/i.test(message) && /double ?spend|nullifier/i.test(message)) return 'dust_double_spend';
  if (/proof/i.test(message)) return 'invalid_proof';
  if (/binding/i.test(message)) return 'invalid_binding';
  if (/too large|byte limit/i.test(message)) return 'too_large';
  if (/signature/i.test(message)) return 'invalid_signature';
  if (/ttl|expired/i.test(message)) return 'expired';
  if (/balance/i.test(message)) return 'imbalance';
  if (/deserializ|header tag/i.test(message)) return 'decode';
  return 'malformed';
}

function isHandle(x: unknown): x is OfferHandle {
  return typeof x === 'object' && x !== null && 'tx' in x && 'txBytes' in x;
}
