import * as V9 from '@midnightntwrk/ledger-v9';

// The ledger WASM: ledger 9. The @midnightntwrk scope is the one the wallet SDK and Midnight.js load,
// so a process holds one ledger WASM (the root package.json pins it).
export type Ledger = typeof V9;
export const L: Ledger = V9;

export type {
  CoinPublicKey,
  DustSecretKey,
  EncPublicKey,
  Event,
  FinalizedTransaction,
  LedgerParameters,
  LedgerState,
  Nullifier,
  ProofErasedTransaction,
  QualifiedShieldedCoinInfo,
  RawTokenType,
  Transaction,
  UnprovenTransaction,
  ZswapSecretKeys,
} from '@midnightntwrk/ledger-v9';

/** A maker offer as it travels: proven (or mock-proven on devnet) and bound. */
export type ProvenTx = V9.Transaction<V9.SignatureEnabled, V9.Proof, V9.Binding>;
export type ErasedTx = V9.Transaction<V9.Signaturish, V9.NoProof, V9.NoBinding>;

export const deserializeProven = (bytes: Uint8Array): ProvenTx => L.Transaction.deserialize('signature', 'proof', 'binding', bytes);
export const deserializeUnproven = (bytes: Uint8Array): V9.UnprovenTransaction =>
  L.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', bytes);
export const deserializeErased = (bytes: Uint8Array): ErasedTx => L.Transaction.deserialize('signature', 'no-proof', 'no-binding', bytes) as ErasedTx;

export function strictness(opts: { balancing?: boolean; proofs?: boolean } = {}): V9.WellFormedStrictness {
  const s = new L.WellFormedStrictness();
  s.enforceBalancing = opts.balancing ?? true;
  s.verifyNativeProofs = opts.proofs ?? false;
  s.verifyContractProofs = opts.proofs ?? false;
  return s;
}

export const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
export const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
export const secs = (d: Date) => BigInt(Math.floor(d.getTime() / 1000));
