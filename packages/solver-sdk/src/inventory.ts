import { utxoKey, type NightUtxo } from '@fondaco/ledger-kit';

/**
 * The solver's NIGHT (or the unshielded token it gives) as coins. Every outstanding offer
 * locks its own UTXOs (two offers sharing a coin cannot both settle, and merging them
 * throws), and the DUST-generating reserve is never spent: spending a registered UTXO
 * stops its generation and its DUST decays. The reserve is the largest UTXO worth at
 * least `reserve`; a token other than NIGHT generates no DUST and has none (`null`).
 */
export class NightInventory {
  private utxos: NightUtxo[] = [];
  private locks = new Map<string, { swapId: string; until: number }>();

  constructor(readonly reserve: bigint | null) {}

  refresh(utxos: NightUtxo[]): void {
    this.utxos = utxos;
    const live = new Set(utxos.map(utxoKey));
    // A locked coin that left the UTXO set was spent (settled); its lock goes with it.
    for (const k of this.locks.keys()) if (!live.has(k)) this.locks.delete(k);
  }

  private reserveUtxo(): NightUtxo | undefined {
    if (this.reserve === null) return undefined;
    const big = [...this.utxos].sort((a, b) => (b.value > a.value ? 1 : -1))[0];
    return big && big.value >= this.reserve ? big : undefined;
  }

  /** Every unlocked coin, the reserve included. */
  unlocked(): NightUtxo[] {
    return this.utxos.filter((u) => !this.locks.has(utxoKey(u)));
  }

  /** Unlocked coins that may back an offer. */
  lots(): NightUtxo[] {
    const r = this.reserveUtxo();
    return this.utxos.filter((u) => u !== r && !this.locks.has(utxoKey(u)));
  }

  /**
   * Picks coins for `amount` and locks them until `until`. Prefers the smallest coin
   * that covers it without tying up more than `maxOver` × `amount` (least NIGHT locked
   * by an offer that may never be taken), then a combination of such coins, and only
   * then a larger coin.
   */
  take(amount: bigint, swapId: string, until: number, maxOver = 4n): NightUtxo[] {
    const lots = this.lots().sort((a, b) => (a.value > b.value ? 1 : a.value < b.value ? -1 : 0));
    const fits = lots.filter((u) => u.value <= amount * maxOver);
    let picked: NightUtxo[] | undefined;
    const single = fits.find((u) => u.value >= amount);
    if (single) picked = [single];
    else {
      const acc: NightUtxo[] = [];
      let sum = 0n;
      for (const u of [...fits].reverse()) {
        if (sum >= amount) break;
        acc.push(u);
        sum += u.value;
      }
      if (sum >= amount && acc.length <= 4) picked = acc;
    }
    picked ??= lots.filter((u) => u.value >= amount).slice(0, 1);
    if (picked.length === 0) throw new InsufficientInventory(amount, lots.reduce((s, u) => s + u.value, 0n));
    for (const u of picked) this.locks.set(utxoKey(u), { swapId, until });
    return picked;
  }

  /**
   * What a top-up should split, if anything: for each target size with fewer free coins
   * of about that size (within 2×) than wanted, one more coin; taken from the largest
   * free coin outside the reserve when it is big enough to leave change.
   */
  shortfall(targets: { size: bigint; count: number }[]): { from: NightUtxo; sizes: bigint[] } | null {
    const free = this.lots();
    const sizes: bigint[] = [];
    for (const t of targets) {
      const have = free.filter((u) => u.value >= t.size && u.value < t.size * 2n).length;
      for (let i = have; i < t.count && sizes.length < 2; i++) sizes.push(t.size);
    }
    if (sizes.length === 0) return null;
    const big = [...free].sort((a, b) => (b.value > a.value ? 1 : -1))[0];
    const need = sizes.reduce((s, v) => s + v, 0n);
    if (!big || big.value <= need) return null;
    return { from: big, sizes };
  }

  lock(u: NightUtxo, swapId: string, until: number): void {
    this.locks.set(utxoKey(u), { swapId, until });
  }

  release(swapId: string): void {
    for (const [k, l] of this.locks) if (l.swapId === swapId) this.locks.delete(k);
  }

  /** Releases locks whose offers can no longer be included; returns their swap ids. */
  expire(now: number): string[] {
    const out = new Set<string>();
    for (const [k, l] of this.locks) {
      if (l.until < now) {
        this.locks.delete(k);
        out.add(l.swapId);
      }
    }
    return [...out];
  }

  restore(locks: [string, { swapId: string; until: number }][]): void {
    for (const [k, l] of locks) this.locks.set(k, l);
  }

  dump(): [string, { swapId: string; until: number }][] {
    return [...this.locks];
  }

  snapshot() {
    const r = this.reserveUtxo();
    const sum = (xs: NightUtxo[]) => xs.reduce((s, u) => s + u.value, 0n);
    const locked = this.utxos.filter((u) => this.locks.has(utxoKey(u)));
    const lots = this.lots();
    return {
      total: sum(this.utxos),
      reserve: r?.value ?? 0n,
      available: sum(lots),
      locked: sum(locked),
      utxos: this.utxos.length,
      lots: lots.length,
      // Short of a reserve only where one is kept (NIGHT).
      reserveShort: this.reserve !== null && r === undefined,
    };
  }
}

export class InsufficientInventory extends Error {
  constructor(readonly needed: bigint, readonly available: bigint) {
    super(`insufficient NIGHT inventory: need ${needed}, ${available} available outside the reserve`);
    this.name = 'InsufficientInventory';
  }
}
