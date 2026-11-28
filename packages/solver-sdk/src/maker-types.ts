import type { CoinOpening, FillError, SwapFeeOutput } from '@fondaco/protocol';

// The maker's own types: the terms of a leg it builds, the status events it emits and
// its inventory snapshot.

/** What the solver's maker leg must give and want (`solver_offer`, buy side). */
export interface SwapTerms {
  swapId: string;
  /** Unshielded token and amount the solver gives (NIGHT, in STAR). */
  give: { token: string; amount: string };
  /** Shielded token and the total the user pays (USDM, fee outputs included). */
  want: { token: string; amount: string };
  fees: SwapFeeOutput[];
  /**
   * Unshielded address receiving `give` inside the solver's leg (the quoted, screened
   * user address): the wallet then only covers a shielded deficit. Absent for ladder
   * offers built before the user is known: `give` is then a surplus the user's wallet
   * takes, which needs a wallet that balances unshielded surpluses.
   */
  giveTo?: string;
  /** Intent TTL. */
  expiresAt: number;
}

export type MakerStatus =
  | {
      kind: 'offer';
      swapId: string;
      offer: string;
      offerId: string;
      /** The offer's transaction, hex (what the connector's balanceSealedTransaction takes). */
      tx: string;
      openings: CoinOpening[];
      expiresAt: number;
      proveMs: number;
      bytes: number;
      proofs: 'proven' | 'erased';
      at: number;
    }
  | { kind: 'submitted'; swapId: string; txHash: string; bytes: number; dustFee: string; at: number }
  | { kind: 'settled'; swapId: string; txHash: string; height: number; time: number; bytes: number; dustFee: string; result: string; at: number }
  | { kind: 'expired'; swapId: string; at: number }
  | { kind: 'failed'; swapId: string; stage: 'make' | 'sponsor' | 'settle'; error: FillError; at: number };

/** A maker's inventory and DUST, for its status endpoint. */
export interface MakerInventory {
  solverId: string;
  night: { total: string; reserve: string; available: string; locked: string; utxos: number; lots: number };
  shielded: Record<string, string>;
  dust: { balance: string; perFillEstimate: string; fillsCovered: number };
  outstanding: number;
  proofs: 'proven' | 'erased';
  device: string;
  at: number;
}
