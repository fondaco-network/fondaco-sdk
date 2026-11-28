import type * as Ledger from '@midnightntwrk/ledger-v9';
import { deserializeErased, deserializeProven, L, type LedgerParameters, type UnprovenTransaction } from './ledger.js';
import type { DustWallet, NightUtxo } from './dust-wallet.js';
import type { Prover } from './prover.js';
import type { ShieldedRecipient, ShieldedWallet } from './shielded-wallet.js';
import type { CoinOpening } from '@fondaco/protocol';

// Maker-leg transaction shapes: the solver is the maker and gives unshielded NIGHT for
// shielded USDM, with the protocol- and app-fee outputs in its own leg; the user's
// wallet balances that sealed leg (`balanceSealedTransaction`), and the DUST for the
// whole transaction comes either from the user's wallet or from a separate intent of
// ours ("sponsored").

/**
 * A leg in its final form. On a network that is proven and bound. On the devnet's mock
 * path it is proof-erased straight from the unproven leg: mock-proven legs that carry an
 * intent cannot be erased afterwards (the binding commitment no longer matches), so mock
 * proofs are only used to estimate fees and sizes, never shipped.
 */
export type SealedTx = Ledger.Transaction<Ledger.SignatureEnabled, any, any>;
export type SealMode = 'proven' | 'erased';

export interface Sealer {
  readonly mode: SealMode;
  readonly device: string;
  seal(tx: UnprovenTransaction): Promise<SealedTx>;
  /** A stand-in with the sealed leg's fee-relevant shape, for estimating fees. */
  probe(tx: UnprovenTransaction): SealedTx;
}

/** Devnet mock path: legs are proof-erased; fees are those of the erased transaction. */
export class ErasingSealer implements Sealer {
  readonly mode = 'erased';
  readonly device = 'none';
  async seal(tx: UnprovenTransaction): Promise<SealedTx> {
    return tx.eraseProofs() as unknown as SealedTx;
  }
  probe(tx: UnprovenTransaction): SealedTx {
    return tx.eraseProofs() as unknown as SealedTx;
  }
}

/** A proof server proves each leg; mock proofs stand in while estimating fees. */
export class ProvingSealer implements Sealer {
  readonly mode = 'proven';
  constructor(readonly prover: Prover) {}
  get device(): string {
    return this.prover.device;
  }
  seal(tx: UnprovenTransaction): Promise<SealedTx> {
    return this.prover.prove(tx);
  }
  probe(tx: UnprovenTransaction): SealedTx {
    return tx.mockProve() as SealedTx;
  }
}

export function deserializeSealed(bytes: Uint8Array): { tx: SealedTx; mode: SealMode } {
  try {
    return { tx: deserializeProven(bytes), mode: 'proven' };
  } catch {
    return { tx: deserializeErased(bytes) as unknown as SealedTx, mode: 'erased' };
  }
}

/**
 * The bytes a chain takes (`ChainClient.proofs`): the devnet's proof-erased form (proofs are
 * verified by the parties, not the devnet), or a network's proven one.
 */
export function submittable(tx: SealedTx, mode: SealMode, chain: 'erased' | 'proven' = 'erased'): Uint8Array {
  if (chain === 'erased') return mode === 'proven' ? tx.eraseProofs().serialize() : tx.serialize();
  if (mode !== 'proven') throw new Error('a network takes proven transactions only: prove with PROVER=http');
  return tx.serialize();
}

export interface NightKeys {
  readonly nightSk: Ledger.SigningKey;
  readonly nightVk: Ledger.SignatureVerifyingKey;
  /** Unshielded address (`addressFromKey(nightVk)`). */
  readonly address: string;
}

/** Signs the unshielded inputs of the transaction's single intent and writes it back. */
export function signIntent(tx: UnprovenTransaction, keys: NightKeys): UnprovenTransaction {
  const [seg, it] = [...tx.intents!.entries()][0]!;
  const offer = it.guaranteedUnshieldedOffer;
  if (!offer || offer.inputs.length === 0) return tx;
  const sig = L.signData(keys.nightSk, it.signatureData(seg));
  const offerSig = new L.SignatureEnabled(sig);
  it.guaranteedUnshieldedOffer = offer.addSignatures(offer.inputs.map(() => offerSig));
  // Intents read from `tx.intents` are copies: rebuild the transaction and write it back.
  const out: UnprovenTransaction = L.Transaction.deserialize('signature', 'pre-proof', 'pre-binding', tx.serialize());
  out.intents = out.intents!.set(seg, it);
  return out;
}

export const nightToken = (): string => L.nativeToken().raw;

/** Largest-first NIGHT UTXOs covering `amount`. */
export function selectUtxos(utxos: NightUtxo[], amount: bigint): NightUtxo[] {
  const sorted = [...utxos].sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  const picked: NightUtxo[] = [];
  let sum = 0n;
  for (const u of sorted) {
    if (sum >= amount) break;
    picked.push(u);
    sum += u.value;
  }
  if (sum < amount) throw new InsufficientNight(amount, sum);
  return picked;
}

export class InsufficientNight extends Error {
  constructor(readonly needed: bigint, readonly available: bigint) {
    super(`insufficient NIGHT: need ${needed}, have ${available} unlocked`);
    this.name = 'InsufficientNight';
  }
}

const utxoSpend = (u: NightUtxo, keys: NightKeys): Ledger.UtxoSpend => ({
  value: u.value,
  owner: keys.nightVk,
  type: u.type,
  intentHash: u.intentHash,
  outputNo: u.outputNo,
});

export const utxoKey = (u: { intentHash: string; outputNo: number }): string => `${u.intentHash}:${u.outputNo}`;

/** A shielded output whose opening is disclosed so a third party can verify it. */
export interface FeeOutput {
  label: string;
  token: string;
  amount: bigint;
  to: ShieldedRecipient;
}

export type { CoinOpening } from '@fondaco/protocol';

/** Output commitments of a sealed or unproven transaction, all segments. */
export function outputCommitments(tx: Ledger.Transaction<any, any, any>): string[] {
  const offers = [tx.guaranteedOffer, ...(tx.fallibleOffer ? [...tx.fallibleOffer.values()] : [])].filter((o) => o !== undefined);
  return offers.flatMap((o) => [...o.outputs.map((x) => x.commitment), ...o.transients.map((t) => t.commitment)]);
}

/**
 * Recomputes an opening's commitment; true when the transaction carries it (and, where the
 * opening states a commitment, it is that one).
 */
export function verifyOpening(tx: Ledger.Transaction<any, any, any>, o: CoinOpening): boolean {
  const c = L.coinCommitment({ type: o.type, nonce: o.nonce, value: BigInt(o.value) }, o.coinPublicKey);
  return (o.commitment === undefined || c === o.commitment) && outputCommitments(tx).includes(c);
}

export interface MakerLeg {
  tx: UnprovenTransaction;
  /** Openings of the fee outputs, for the quote API's fee check. */
  openings: CoinOpening[];
  /** NIGHT UTXOs the leg spends; locked until it settles or its TTL passes. */
  spent: NightUtxo[];
}

/**
 * Solver maker leg (the `makeIntent` shape): spends NIGHT UTXOs giving
 * `give` NIGHT (change back to the solver), receives `want` USDM, and carries the fee
 * outputs the taker funds. Pays no DUST: the taker's wallet, or our sponsor intent, does.
 *
 * With `giveTo` the NIGHT output to the user is part of this leg, so the only imbalance
 * left is USDM -(want + Σ fees): the user's wallet covers a shielded deficit and never
 * has to create an unshielded output, and the NIGHT can only go to the address that was
 * quoted and screened. Without it NIGHT is a +give surplus the taker takes.
 */
export function buildNightMakerLeg(args: {
  networkId: string;
  ttl: Date;
  keys: NightKeys;
  utxos: NightUtxo[];
  give: bigint;
  giveTo?: string;
  want: { token: string; amount: bigint; to: ShieldedRecipient };
  fees: FeeOutput[];
  /** The unshielded token given: NIGHT unless stated (tSIT on Preprod). */
  token?: string;
}): MakerLeg {
  const night = args.token ?? nightToken();
  const spent = selectUtxos(args.utxos.filter((u) => u.type === night), args.give);
  const total = spent.reduce((s, u) => s + u.value, 0n);
  const intent = L.Intent.new(args.ttl);
  const outputs: Ledger.UtxoOutput[] = [];
  if (args.giveTo) outputs.push({ value: args.give, owner: args.giveTo, type: night });
  if (total > args.give) outputs.push({ value: total - args.give, owner: args.keys.address, type: night });
  intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new(
    spent.map((u) => utxoSpend(u, args.keys)),
    outputs,
    [],
  );
  const openings: CoinOpening[] = [];
  const shieldedOutput = (token: string, value: bigint, to: ShieldedRecipient, label?: string) => {
    const coin = L.createShieldedCoinInfo(token, value);
    if (label) {
      openings.push({ label, type: coin.type, nonce: coin.nonce, value: value.toString(), coinPublicKey: to.coinPublicKey, commitment: L.coinCommitment(coin, to.coinPublicKey) });
    }
    return L.ZswapOffer.fromOutput(L.ZswapOutput.new(coin, 0, to.coinPublicKey, to.encryptionPublicKey));
  };
  let zswap = shieldedOutput(args.want.token, args.want.amount, args.want.to);
  for (const f of args.fees) if (f.amount > 0n) zswap = zswap.merge(shieldedOutput(f.token, f.amount, f.to, f.label));
  const tx = signIntent(L.Transaction.fromPartsRandomized(args.networkId, zswap, undefined, intent), args.keys);
  return { tx, openings, spent };
}

export interface DustPlan {
  networkId: string;
  params: LedgerParameters;
  dust: DustWallet;
  sealer: Sealer;
  ttl: Date;
  now: Date;
  /** `feesWithMargin` exponent (blocks of fee movement absorbed). */
  feeMarginBlocks: number;
}

export interface PaidLeg {
  /** Own leg with its DUST spends, unproven. */
  own: UnprovenTransaction;
  dustFee: bigint;
  estimatedFee: bigint;
}

/**
 * Builds an own leg whose DUST spends pay for `base ⊕ own`. `build` makes the leg for a
 * given set of spends. The fee depends on the leg's shape and the shape on the fee (a
 * larger fee may need a second DUST UTXO, hence a second spend), so the estimate is
 * repeated on the leg as it will be until the declared fee covers it. Mutates the DUST
 * state.
 */
export function payDust(plan: DustPlan, build: (spends: Ledger.DustSpend<Ledger.PreProof>[]) => UnprovenTransaction, base?: SealedTx): PaidLeg {
  const before = plan.dust.state;
  const price = (own: UnprovenTransaction) => {
    const probeOwn = plan.sealer.probe(own);
    const probe = base ? base.merge(probeOwn) : probeOwn;
    return { fee: probe.fees(plan.params), withMargin: probe.feesWithMargin(plan.params, plan.feeMarginBlocks) };
  };
  let p = price(build(plan.dust.spend(1n, plan.now)));
  for (let round = 0; round < 4; round++) {
    plan.dust.state = before;
    const own = build(plan.dust.spend(p.withMargin, plan.now));
    const shaped = price(own);
    if (shaped.fee <= p.withMargin) return { own, dustFee: p.withMargin, estimatedFee: shaped.fee };
    p = shaped;
  }
  plan.dust.state = before;
  throw new Error('DUST fee did not converge');
}

function intentLeg(networkId: string, ttl: Date, now: Date, parts: { zswap?: Ledger.ZswapOffer<Ledger.PreProof>; outputs?: Ledger.UtxoOutput[]; inputs?: Ledger.UtxoSpend[]; spends?: Ledger.DustSpend<Ledger.PreProof>[] }) {
  const hasIntent = (parts.outputs?.length ?? 0) + (parts.inputs?.length ?? 0) + (parts.spends?.length ?? 0) > 0;
  if (!hasIntent) return L.Transaction.fromParts(networkId, parts.zswap);
  const intent = L.Intent.new(ttl);
  if ((parts.outputs?.length ?? 0) + (parts.inputs?.length ?? 0) > 0) {
    intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new(parts.inputs ?? [], parts.outputs ?? [], []);
  }
  if (parts.spends?.length) intent.dustActions = new L.DustActions('signature', 'pre-proof', now, parts.spends, []);
  return L.Transaction.fromPartsRandomized(networkId, parts.zswap, undefined, intent);
}

export interface BalanceArgs {
  networkId: string;
  base: SealedTx;
  shielded: ShieldedWallet;
  /** Own unshielded address, receiving any unshielded surplus of `base`. */
  unshieldedAddress: string;
  ttl: Date;
  now: Date;
  /** Taker-side fee output taken from a shielded surplus (the protocol fee). */
  fee?: { token: string; amount: bigint; to: ShieldedRecipient };
}

/**
 * The wallet side of `balanceSealedTransaction`: covers `base`'s shielded deficits from
 * own coins, takes its shielded and unshielded surpluses as own outputs, and (when
 * `pay` is given) pays the DUST for the composite. Returns the own leg, unproven.
 * Spending NIGHT to cover an unshielded deficit is the sell side (settle.ts): refused here.
 */
export function balanceSealed(args: BalanceArgs, pay?: Omit<DustPlan, 'networkId' | 'ttl' | 'now'>): PaidLeg {
  const shieldedLegs = new Map<string, bigint>();
  const outputs: Ledger.UtxoOutput[] = [];
  for (const [tt, v] of args.base.imbalances(0)) {
    if (v === 0n) continue;
    if (tt.tag === 'shielded') shieldedLegs.set(tt.raw, v);
    else if (tt.tag === 'unshielded') {
      if (v < 0n) throw new Error(`unshielded deficit of ${-v} ${tt.raw.slice(0, 8)}: spending NIGHT is not supported`);
      outputs.push({ value: v, owner: args.unshieldedAddress, type: tt.raw });
    }
  }
  const zswap = shieldedLegs.size > 0 ? args.shielded.buildBalancingOffer({ makerLegs: shieldedLegs, fee: args.fee, ttl: args.ttl }) : undefined;
  const build = (spends: Ledger.DustSpend<Ledger.PreProof>[]) => intentLeg(args.networkId, args.ttl, args.now, { zswap, outputs, spends });
  if (!pay) return { own: build([]), dustFee: 0n, estimatedFee: 0n };
  return payDust({ ...pay, networkId: args.networkId, ttl: args.ttl, now: args.now }, build, args.base);
}

/** Sponsorship: a DUST-only intent of ours paying for an otherwise balanced `base`. */
export function sponsorLeg(plan: DustPlan, base: SealedTx): PaidLeg {
  return payDust(plan, (spends) => intentLeg(plan.networkId, plan.ttl, plan.now, { spends }), base);
}

/**
 * A transaction a node refuses because checking it would take longer than its size allows:
 * the ledger's `min_time_to_dismiss`, or `time_to_dismiss_per_byte` for each byte once that
 * is more (15 ms, and 2 µs a byte, on Preprod). A swap's proofs make it large enough; a
 * small transaction of unshielded outputs, about 2.5 ms each, is not.
 */
export class TimeToDismissError extends Error {
  override name = 'TimeToDismissError';
}

/** The node's check (fees with `enforceTimeToDismiss`) on a transaction that is submitted as it is. */
export function checkTimeToDismiss(tx: SealedTx, params: LedgerParameters): void {
  try {
    tx.cost(params, true);
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    throw /time to dismiss/.test(message) ? new TimeToDismissError(message) : e;
  }
}

/**
 * Re-outputs NIGHT UTXOs to the owner in the given sizes (plus change), paying its DUST
 * itself. The ladder needs distinct coins per outstanding offer (merging offers that
 * share a coin throws), and the DUST-generating reserve must stay out of fills. Throws
 * `TimeToDismissError` for more outputs than one transaction can carry, with the DUST
 * state spent as on any failure (callers roll back).
 */
export function splitNight(plan: DustPlan & { keys: NightKeys; utxos: NightUtxo[]; sizes: bigint[]; token?: string }): PaidLeg & { spent: NightUtxo[] } {
  return payUnshielded({ ...plan, payments: plan.sizes.map((value) => ({ value, to: plan.keys.address })) });
}

/**
 * Pays unshielded outputs (`token`, NIGHT by default) from the owner's UTXOs of that token,
 * the change back to the owner, the DUST paid by the owner. Throws `TimeToDismissError`
 * like `splitNight`, with the DUST state spent (callers roll back).
 */
export function payUnshielded(plan: DustPlan & { keys: NightKeys; utxos: NightUtxo[]; payments: { value: bigint; to: string }[]; token?: string }): PaidLeg & { spent: NightUtxo[] } {
  const token = plan.token ?? nightToken();
  const need = plan.payments.reduce((s, p) => s + p.value, 0n);
  const spent = selectUtxos(plan.utxos.filter((u) => u.type === token), need);
  const total = spent.reduce((s, u) => s + u.value, 0n);
  const outputs = plan.payments.map((p) => ({ value: p.value, owner: p.to, type: token }));
  if (total > need) outputs.push({ value: total - need, owner: plan.keys.address, type: token });
  const inputs = spent.map((u) => utxoSpend(u, plan.keys));
  const paid = payDust(plan, (spends) => signIntent(intentLeg(plan.networkId, plan.ttl, plan.now, { inputs, outputs, spends }), plan.keys));
  checkTimeToDismiss(plan.sealer.probe(paid.own), plan.params);
  return { ...paid, spent };
}
