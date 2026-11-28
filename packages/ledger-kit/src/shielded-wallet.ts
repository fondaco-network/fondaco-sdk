import { L, type Event, type QualifiedShieldedCoinInfo, type UnprovenTransaction, type ZswapSecretKeys } from './ledger.js';
import type * as Ledger from '@midnightntwrk/ledger-v9';

type UnprovenOffer = Ledger.ZswapOffer<Ledger.PreProof>;

export interface ShieldedRecipient {
  coinPublicKey: string;
  encryptionPublicKey: string;
}

/**
 * Shielded side of a wallet: keys, the Zswap local state and the two transaction
 * shapes a shielded swap needs. This is what `initSwap` (maker) and `balanceFinalizedTransaction`
 * (taker) do inside the wallet SDK, expressed on ledger primitives so it runs against
 * the devnet without an indexer; the Preprod adapter calls the SDK itself.
 */
export class ShieldedWallet {
  readonly keys: ZswapSecretKeys;
  state: Ledger.ZswapLocalState;

  constructor(seed: Uint8Array, state?: Uint8Array) {
    this.keys = L.ZswapSecretKeys.fromSeed(seed);
    this.state = state ? L.ZswapLocalState.deserialize(state) : new L.ZswapLocalState();
  }

  get recipient(): ShieldedRecipient {
    return { coinPublicKey: this.keys.coinPublicKey, encryptionPublicKey: this.keys.encryptionPublicKey };
  }

  /** Replays chain events in order; returns coins received and spent by this wallet. */
  applyEvents(events: Event[]): { received: QualifiedShieldedCoinInfo[]; spent: QualifiedShieldedCoinInfo[] } {
    const r = this.state.replayEventsWithChanges(this.keys, events);
    this.state = r.state;
    return {
      received: r.changes.flatMap((c) => c.receivedCoins),
      spent: r.changes.flatMap((c) => c.spentCoins),
    };
  }

  /** Spendable balances (coins not reserved by a pending spend). */
  balances(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const c of this.state.coins) out.set(c.type, (out.get(c.type) ?? 0n) + c.value);
    return out;
  }

  pendingSpends(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const [coin] of this.state.pendingSpends.values()) out.set(coin.type, (out.get(coin.type) ?? 0n) + coin.value);
    return out;
  }

  coinsOf(token: string): QualifiedShieldedCoinInfo[] {
    return [...this.state.coins].filter((c) => c.type === token).sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  }

  /** Largest-first selection; throws InsufficientFunds when the coins do not cover `amount`. */
  selectCoins(token: string, amount: bigint): QualifiedShieldedCoinInfo[] {
    const picked: QualifiedShieldedCoinInfo[] = [];
    let sum = 0n;
    for (const c of this.coinsOf(token)) {
      if (sum >= amount) break;
      picked.push(c);
      sum += c.value;
    }
    if (sum < amount) throw new InsufficientFunds(token, amount, sum);
    return picked;
  }

  output(token: string, value: bigint, to: ShieldedRecipient = this.recipient): UnprovenOffer {
    const coin = L.createShieldedCoinInfo(token, value);
    return L.ZswapOffer.fromOutput(L.ZswapOutput.new(coin, 0, to.coinPublicKey, to.encryptionPublicKey));
  }

  /** Spends coins covering `amount` of `token`; returns the input offer including change. */
  spend(token: string, amount: bigint, ttl?: Date): UnprovenOffer {
    const coins = this.selectCoins(token, amount);
    let offer: UnprovenOffer | undefined;
    let total = 0n;
    for (const coin of coins) {
      const [next, input] = this.state.spend(this.keys, coin, 0, ttl);
      this.state = next;
      const o = L.ZswapOffer.fromInput(input);
      offer = offer ? offer.merge(o) : o;
      total += coin.value;
    }
    if (total > amount) offer = offer!.merge(this.output(token, total - amount));
    return offer!;
  }

  /**
   * Maker leg (MIP-0005 offer, shielded only, taker pays fees): give `give.amount`
   * of `give.token`, receive `want.amount` of `want.token`. Imbalances of segment 0
   * are then {give: +amount, want: -amount}.
   */
  buildSwapLeg(args: { networkId: string; give: { token: string; amount: bigint }; want: { token: string; amount: bigint }; ttl?: Date }): UnprovenTransaction {
    const offer = this.spend(args.give.token, args.give.amount, args.ttl).merge(this.output(args.want.token, args.want.amount));
    return L.Transaction.fromParts(args.networkId, offer);
  }

  /**
   * Taker side of the shielded balance: absorbs the maker's surplus (minus the protocol
   * fee, which goes to `fee.to`) and covers the maker's deficit from own coins.
   * `makerLegs` are maker-side imbalances (positive = maker gives).
   */
  buildBalancingOffer(args: {
    makerLegs: Map<string, bigint>;
    fee?: { token: string; amount: bigint; to: ShieldedRecipient };
    ttl?: Date;
  }): UnprovenOffer {
    let offer: UnprovenOffer | undefined;
    const add = (o: UnprovenOffer) => (offer = offer ? offer.merge(o) : o);
    for (const [token, delta] of args.makerLegs) {
      if (delta > 0n) {
        const fee = args.fee && args.fee.token === token ? args.fee.amount : 0n;
        if (fee > delta) throw new Error('protocol fee exceeds the surplus it is taken from');
        if (fee > 0n) add(this.output(token, fee, args.fee!.to));
        if (delta - fee > 0n) add(this.output(token, delta - fee));
      } else if (delta < 0n) {
        add(this.spend(token, -delta, args.ttl));
      }
    }
    if (!offer) throw new Error('nothing to balance');
    return offer;
  }

  revert(tx: Ledger.Transaction<any, any, any>): void {
    this.state = this.state.revertTransaction(tx);
  }

  serialize(): Uint8Array {
    return this.state.serialize();
  }
}

export class InsufficientFunds extends Error {
  constructor(readonly token: string, readonly needed: bigint, readonly available: bigint) {
    super(`insufficient ${token.slice(0, 8)}: need ${needed}, have ${available}`);
    this.name = 'InsufficientFunds';
  }
}
