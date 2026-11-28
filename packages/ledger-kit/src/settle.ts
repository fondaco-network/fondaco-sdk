import type * as Ledger from '@midnightntwrk/ledger-v9';
import { L, type UnprovenTransaction } from './ledger.js';
import type { NightUtxo } from './dust-wallet.js';
import type { ShieldedRecipient, ShieldedWallet } from './shielded-wallet.js';
import { nightToken, payDust, selectUtxos, signIntent, type CoinOpening, type DustPlan, type FeeOutput, type NightKeys, type PaidLeg, type SealedTx } from './swap.js';

// User-offer transaction shapes. A user offer is what a wallet's `makeIntent` produces:
// it gives some tokens and wants others, in one transaction that is not balanced. Three
// parties complete offers, all through `completeLeg`:
// - a solver (job path): covers the offer's deficits from its own coins, takes the
//   surplus, adds the fee outputs and pays the DUST;
// - the matcher: merges crossing offers and takes their joint surplus as fee outputs
//   and residual, paying the DUST;
// - a wallet balancing a solver's sealed leg (`balanceSealedTransaction`), now also when
//   that means spending NIGHT (the sell side).

export type TokenKind = 'shielded' | 'unshielded';

export interface OfferPart {
  token: string;
  amount: bigint;
  kind: TokenKind;
}

export interface WantPart extends OfferPart {
  /** Recipient; the offer maker's own address when absent. */
  to?: string | ShieldedRecipient;
  /** Label of the disclosed opening of a shielded output (`want` by default). */
  label?: string;
}

export interface NightSource {
  keys: NightKeys;
  utxos: NightUtxo[];
}

const spendOf = (u: NightUtxo, keys: NightKeys): Ledger.UtxoSpend => ({ value: u.value, owner: keys.nightVk, type: u.type, intentHash: u.intentHash, outputNo: u.outputNo });

/** NIGHT inputs covering `amount` of `token`, with change back to the owner. */
function unshieldedSpend(src: NightSource, token: string, amount: bigint) {
  const spent = selectUtxos(
    src.utxos.filter((u) => u.type === token),
    amount,
  );
  const total = spent.reduce((s, u) => s + u.value, 0n);
  const outputs: Ledger.UtxoOutput[] = total > amount ? [{ value: total - amount, owner: src.keys.address, type: token }] : [];
  return { spent, inputs: spent.map((u) => spendOf(u, src.keys)), outputs };
}

/**
 * `withTtl`: give the leg an intent even when it has no unshielded part, for the TTL alone
 * (an offer that someone else completes). A Zswap-only transaction has no intent and so no
 * TTL: whoever holds such an offer could complete it at any later time, and the relay
 * refuses one (MIP-0005: an offer's TTL is its intents' earliest). An intent with nothing
 * but its TTL is well formed with real and with erased proofs (checked against proof
 * server 9.0.2); the ledger's `mockProve` does not bind one.
 */
function legTx(networkId: string, ttl: Date, now: Date, parts: { zswap?: Ledger.ZswapOffer<Ledger.PreProof>; inputs: Ledger.UtxoSpend[]; outputs: Ledger.UtxoOutput[]; spends: Ledger.DustSpend<Ledger.PreProof>[] }, keys?: NightKeys, withTtl = false): UnprovenTransaction {
  const hasIntent = withTtl || parts.inputs.length + parts.outputs.length + parts.spends.length > 0;
  if (!hasIntent) {
    if (!parts.zswap) throw new Error('empty leg');
    return L.Transaction.fromParts(networkId, parts.zswap);
  }
  const intent = L.Intent.new(ttl);
  if (parts.inputs.length + parts.outputs.length > 0) intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new(parts.inputs, parts.outputs, []);
  if (parts.spends.length) intent.dustActions = new L.DustActions('signature', 'pre-proof', now, parts.spends, []);
  // A random segment id: offers from different wallets must merge without colliding.
  const tx = L.Transaction.fromPartsRandomized(networkId, parts.zswap, undefined, intent);
  if (parts.inputs.length === 0) return tx;
  if (!keys) throw new Error('unshielded inputs need a signing key');
  return signIntent(tx, keys);
}

/** A shielded output whose opening is kept, so a third party can check it was paid. */
function openedOutput(token: string, value: bigint, to: ShieldedRecipient, label: string): { offer: Ledger.ZswapOffer<Ledger.PreProof>; opening: CoinOpening } {
  const coin = L.createShieldedCoinInfo(token, value);
  return {
    offer: L.ZswapOffer.fromOutput(L.ZswapOutput.new(coin, 0, to.coinPublicKey, to.encryptionPublicKey)),
    opening: { label, type: coin.type, nonce: coin.nonce, value: value.toString(), coinPublicKey: to.coinPublicKey, commitment: L.coinCommitment(coin, to.coinPublicKey) },
  };
}

export interface UserOffer {
  tx: UnprovenTransaction;
  /** NIGHT UTXOs the offer spends (pending until it settles or expires). */
  spent: NightUtxo[];
  /** Openings of the shielded outputs the maker wants, so a relay can show what it is owed. */
  openings: CoinOpening[];
}

/**
 * `makeIntent(desiredInputs, desiredOutputs, {intentId: 'random', payFees: false})`:
 * an offer giving `gives` and wanting `wants`, unbalanced by exactly those amounts. It has
 * one intent at a random segment, holding any unshielded part (signed when it spends
 * NIGHT), whose TTL is the offer's (MIP-0005). A shielded-only offer (a shielded pair, as
 * a shielded privacy level asks) gets an intent for its TTL alone.
 */
export function buildUserOffer(args: { networkId: string; ttl: Date; shielded: ShieldedWallet; night?: NightSource; gives: OfferPart[]; wants: WantPart[] }): UserOffer {
  let zswap: Ledger.ZswapOffer<Ledger.PreProof> | undefined;
  const add = (o: Ledger.ZswapOffer<Ledger.PreProof>) => (zswap = zswap ? zswap.merge(o) : o);
  const inputs: Ledger.UtxoSpend[] = [];
  const outputs: Ledger.UtxoOutput[] = [];
  const spent: NightUtxo[] = [];
  const openings: CoinOpening[] = [];
  for (const g of args.gives) {
    if (g.amount <= 0n) throw new Error('give amounts must be positive');
    if (g.kind === 'shielded') add(args.shielded.spend(g.token, g.amount, args.ttl));
    else {
      if (!args.night) throw new Error('giving an unshielded token needs NIGHT keys and UTXOs');
      const s = unshieldedSpend(args.night, g.token, g.amount);
      inputs.push(...s.inputs);
      outputs.push(...s.outputs);
      spent.push(...s.spent);
    }
  }
  for (const w of args.wants) {
    if (w.amount <= 0n) throw new Error('want amounts must be positive');
    if (w.kind === 'shielded') {
      const to = (w.to as ShieldedRecipient | undefined) ?? args.shielded.recipient;
      const o = openedOutput(w.token, w.amount, to, w.label ?? 'want');
      add(o.offer);
      openings.push(o.opening);
    } else {
      const owner = (w.to as string | undefined) ?? args.night?.keys.address;
      if (!owner) throw new Error('wanting an unshielded token needs an address');
      outputs.push({ value: w.amount, owner, type: w.token });
    }
  }
  const tx = legTx(args.networkId, args.ttl, new Date(), { zswap, inputs, outputs, spends: [] }, args.night?.keys, true);
  return { tx, spent, openings };
}

export interface CompleteArgs {
  networkId: string;
  /** The offer(s) being completed, merged and sealed. */
  base: SealedTx;
  /** Own shielded coins cover shielded deficits; the shielded residual comes back here. */
  shielded: ShieldedWallet;
  /** Own NIGHT covers unshielded deficits. */
  night?: NightSource;
  /** Receives any unshielded surplus. */
  unshieldedAddress: string;
  ttl: Date;
  now: Date;
  /** Shielded outputs with disclosed openings: protocol fee, app fee, matcher residual. */
  fees?: FeeOutput[];
  /** Where the shielded residual goes (default: `shielded`'s own address). */
  residualTo?: ShieldedRecipient;
  /** Refuse to spend own coins: the leg may only redistribute `base`'s surplus (the matcher). */
  surplusOnly?: boolean;
}

export interface CompletedLeg extends PaidLeg {
  openings: CoinOpening[];
  spent: NightUtxo[];
}

export class Shortfall extends Error {
  constructor(readonly token: string, readonly missing: bigint) {
    super(`surplus short by ${missing} of ${token.slice(0, 8)}`);
    this.name = 'Shortfall';
  }
}

/**
 * Completes `base` (segment-0 imbalances: positive = surplus, negative = deficit) with
 * one own leg:
 * - shielded: each token's surplus minus the fee outputs in that token goes to the
 *   residual address; a shortfall is spent from own coins (refused with `surplusOnly`);
 * - unshielded: surpluses to `unshieldedAddress`; deficits from own NIGHT, signed;
 * - DUST for the composite, when `pay` is given.
 */
export function completeLeg(args: CompleteArgs, pay?: Omit<DustPlan, 'networkId' | 'ttl' | 'now'>): CompletedLeg {
  const shielded = new Map<string, bigint>();
  const unshielded = new Map<string, bigint>();
  for (const [tt, v] of args.base.imbalances(0)) {
    if (v === 0n) continue;
    if (tt.tag === 'shielded') shielded.set(tt.raw, v);
    else if (tt.tag === 'unshielded') unshielded.set(tt.raw, v);
  }
  let zswap: Ledger.ZswapOffer<Ledger.PreProof> | undefined;
  const add = (o: Ledger.ZswapOffer<Ledger.PreProof>) => (zswap = zswap ? zswap.merge(o) : o);
  const openings: CoinOpening[] = [];
  const feeByToken = new Map<string, bigint>();
  for (const f of args.fees ?? []) {
    if (f.amount <= 0n) continue;
    const o = openedOutput(f.token, f.amount, f.to, f.label);
    add(o.offer);
    openings.push(o.opening);
    feeByToken.set(f.token, (feeByToken.get(f.token) ?? 0n) + f.amount);
  }
  for (const token of new Set([...shielded.keys(), ...feeByToken.keys()])) {
    const net = (shielded.get(token) ?? 0n) - (feeByToken.get(token) ?? 0n);
    if (net > 0n) add(args.shielded.output(token, net, args.residualTo ?? args.shielded.recipient));
    else if (net < 0n) {
      if (args.surplusOnly) throw new Shortfall(token, -net);
      add(args.shielded.spend(token, -net, args.ttl));
    }
  }
  const inputs: Ledger.UtxoSpend[] = [];
  const outputs: Ledger.UtxoOutput[] = [];
  const spent: NightUtxo[] = [];
  for (const [token, v] of unshielded) {
    if (v > 0n) outputs.push({ value: v, owner: args.unshieldedAddress, type: token });
    else {
      if (args.surplusOnly) throw new Shortfall(token, -v);
      if (!args.night) throw new Error(`unshielded deficit of ${-v} ${token.slice(0, 8)} and no NIGHT to cover it`);
      const s = unshieldedSpend(args.night, token, -v);
      inputs.push(...s.inputs);
      outputs.push(...s.outputs);
      spent.push(...s.spent);
    }
  }
  const build = (spends: Ledger.DustSpend<Ledger.PreProof>[]) => legTx(args.networkId, args.ttl, args.now, { zswap, inputs, outputs, spends }, args.night?.keys);
  if (!pay) return { own: build([]), dustFee: 0n, estimatedFee: 0n, openings, spent };
  return { ...payDust({ ...pay, networkId: args.networkId, ttl: args.ttl, now: args.now }, build, args.base), openings, spent };
}

export class SegmentCollision extends Error {
  constructor(readonly segment: number) {
    super(`two offers use intent segment ${segment}`);
    this.name = 'SegmentCollision';
  }
}

/** Merges sealed offers; refuses two intents in the same segment (the ledger would too). */
export function mergeAll(txs: SealedTx[]): SealedTx {
  if (txs.length === 0) throw new Error('nothing to merge');
  const seen = new Set<number>();
  for (const t of txs) {
    for (const seg of t.intents?.keys() ?? []) {
      if (seen.has(seg)) throw new SegmentCollision(seg);
      seen.add(seg);
    }
  }
  return txs.slice(1).reduce((acc, t) => acc.merge(t), txs[0]!);
}

/** Segment-0 imbalances by raw token type (positive = surplus), DUST excluded. */
export function legsOf(tx: SealedTx | UnprovenTransaction): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const [tt, v] of tx.imbalances(0)) if (tt.tag !== 'dust' && v !== 0n) out.set(tt.raw, v);
  return out;
}

/** Unshielded outputs of every intent: who receives what in the clear. */
export function unshieldedOutputs(tx: SealedTx | UnprovenTransaction): { owner: string; type: string; value: bigint }[] {
  return [...(tx.intents?.values() ?? [])].flatMap((it) => (it.guaranteedUnshieldedOffer?.outputs ?? []).map((o) => ({ owner: o.owner, type: o.type, value: o.value })));
}

/** Owners of the unshielded inputs (source addresses a relay can screen). */
export function unshieldedInputOwners(tx: SealedTx | UnprovenTransaction): string[] {
  return [...(tx.intents?.values() ?? [])].flatMap((it) => (it.guaranteedUnshieldedOffer?.inputs ?? []).map((i) => L.addressFromKey(i.owner)));
}

export const isNight = (token: string): boolean => token === nightToken();
