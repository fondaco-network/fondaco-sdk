import type * as Ledger from '@midnightntwrk/ledger-v9';
import { L, type LedgerParameters, type ProvenTx } from './ledger.js';
import type { DustWallet } from './dust-wallet.js';
import type { ShieldedWallet } from './shielded-wallet.js';
import type { SealedTx } from './swap.js';

type UnprovenOffer = Ledger.ZswapOffer<Ledger.PreProof>;

export interface FeePlan {
  networkId: string;
  params: LedgerParameters;
  dust: DustWallet;
  /** TTL of the fee-paying intent. */
  ttl: Date;
  now: Date;
  /** `feesWithMargin` exponent: blocks of price movement to absorb (the DUST margin). */
  feeMarginBlocks: number;
}

export interface PaidTx {
  /** Own leg, unproven: what goes to the proof server outside the devnet. */
  takerTx: Ledger.UnprovenTransaction;
  /** (base ⊕) mock-proven own leg: accurate size and fee as submitted on a network. */
  composite: ProvenTx;
  /** Proof-erased composite accepted by the devnet. */
  erased: Uint8Array;
  /** DUST declared for fees, Specks. */
  dustFee: bigint;
  /** Unmargined fee of the composite, Specks. */
  estimatedFee: bigint;
}

/**
 * Wraps a Zswap offer in an intent whose DUST spend pays for it, together with `base`
 * (the maker's proven offer) when given. The fee is estimated on the mock-proven
 * composite with a nominal spend in place, so the spend's own cost is priced in.
 */
export function payWithDust(plan: FeePlan, offer: UnprovenOffer, base?: ProvenTx): PaidTx {
  const withSpends = (spends: Ledger.DustSpend<Ledger.PreProof>[]) => {
    const intent = L.Intent.new(plan.ttl);
    intent.dustActions = new L.DustActions('signature', 'pre-proof', plan.now, spends, []);
    return L.Transaction.fromPartsRandomized(plan.networkId, offer, undefined, intent);
  };
  const compose = (tx: Ledger.UnprovenTransaction): ProvenTx => {
    const own = tx.mockProve() as ProvenTx;
    return base ? base.merge(own) : own;
  };

  const dustBefore = plan.dust.state;
  const probe = compose(withSpends(plan.dust.spend(1n, plan.now)));
  plan.dust.state = dustBefore;
  const estimatedFee = probe.fees(plan.params);
  const dustFee = probe.feesWithMargin(plan.params, plan.feeMarginBlocks);

  const takerTx = withSpends(plan.dust.spend(dustFee, plan.now));
  const erasedOwn = takerTx.eraseProofs();
  return {
    takerTx,
    composite: compose(takerTx),
    erased: (base ? base.eraseProofs().merge(erasedOwn) : erasedOwn).serialize(),
    dustFee,
    estimatedFee,
  };
}

/**
 * Cancels an outstanding offer by spending its backing coins back to the maker: the only
 * cancellation MIP-0006 has (an offer whose input is spent cannot settle). Reverts the
 * offer locally first so the coins are spendable again.
 */
export function buildCancel(plan: FeePlan & { shielded: ShieldedWallet; offer: SealedTx }): PaidTx {
  const nullifiers = new Set((plan.offer.guaranteedOffer?.inputs ?? []).map((i) => i.nullifier));
  const coins = [...plan.shielded.state.pendingSpends].filter(([nf]) => nullifiers.has(nf)).map(([, [coin]]) => coin);
  if (coins.length === 0) throw new Error('offer has no pending inputs in this wallet');
  plan.shielded.revert(plan.offer);
  let offer: UnprovenOffer | undefined;
  for (const coin of coins) {
    const [next, input] = plan.shielded.state.spend(plan.shielded.keys, coin, 0, plan.ttl);
    plan.shielded.state = next;
    const o = L.ZswapOffer.fromInput(input).merge(plan.shielded.output(coin.type, coin.value));
    offer = offer ? offer.merge(o) : o;
  }
  return payWithDust(plan, offer!);
}

/** Mock-proves a maker leg the way the proof server would prove it (devnet only). */
export function mockProveOffer(tx: Ledger.UnprovenTransaction): ProvenTx {
  return tx.mockProve() as ProvenTx;
}
