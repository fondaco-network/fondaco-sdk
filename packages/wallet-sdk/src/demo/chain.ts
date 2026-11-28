import { payloadDigest } from '@fondaco/protocol/envelope';
import type { NetworkToken, TokenKind } from '../types.js';
import { hex, unhex } from '../offer-file.js';

// The demo's chain: balances by address and token, and the demo transactions that move
// them. Nothing here is a ledger: a demo transaction is JSON behind a fixed prefix, and
// "proving" it is encoding it. What the demo keeps real is everything around it: the
// envelope, the signatures, the checks and the relay's state names (docs/devex.md).
//
// A demo transaction is hex of UTF-8 `fondaco-demo-tx/1:` + JSON, so it travels where a sealed
// transaction does (offer files, `balanceSealedTransaction`, `/sponsor`) unchanged.

export const DEMO_TX_PREFIX = 'fondaco-demo-tx/1:';

/** The demo network's tokens: USDM, NIGHT and NIGHT's shielded form, all 6 decimals. */
export const DEMO_TOKENS: readonly NetworkToken[] = [
  { symbol: 'USDM', raw: 'd0'.repeat(32), decimals: 6, kind: 'shielded' },
  { symbol: 'NIGHT', raw: '00'.repeat(32), decimals: 6, kind: 'unshielded', shieldedForm: 'SNIGHT' },
  { symbol: 'SNIGHT', raw: 'd1'.repeat(32), decimals: 6, kind: 'shielded' },
];

/** A coin movement: `value` of the token of `type` (raw) and `kind`. */
export interface DemoAmount {
  kind: TokenKind;
  type: string;
  value: string;
}

/** A demo address: an unshielded one is 32 bytes hex, a shielded one `cpk:epk`. */
export type DemoAddress = string;

export type DemoTx =
  /** A user's offer (`makeIntent`): takes `inputs` from `owner`, pays `outputs`. */
  | { t: 'intent'; id: string; owner: DemoOwner; inputs: DemoAmount[]; outputs: (DemoAmount & { to: DemoAddress })[]; ttl: number }
  /** A solver's leg for a fill: pays `gives` (to the user), asks the balancing wallet for `takes`. */
  | { t: 'leg'; id: string; fillId: string; solverId: string; gives: (DemoAmount & { to: DemoAddress })[]; takes: DemoAmount[]; fees: (DemoAmount & { to: string })[] }
  /** A leg balanced by a wallet: the leg plus who pays its `takes`, and whether DUST was paid. */
  | { t: 'balanced'; id: string; leg: Extract<DemoTx, { t: 'leg' }>; payer: DemoOwner; payFees: boolean }
  /** A user offer completed by a solver. */
  | { t: 'completed'; id: string; fillId: string; intent: Extract<DemoTx, { t: 'intent' }>; solverId: string };

/** Whose coins a transaction spends: an unshielded and a shielded address of one wallet. */
export interface DemoOwner {
  unshielded: DemoAddress;
  shielded: DemoAddress;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeDemoTx(tx: DemoTx): string {
  return hex(enc.encode(DEMO_TX_PREFIX + JSON.stringify(tx)));
}

/** The demo transaction behind `txHex`, or null for anything else (a real wallet's transaction). */
export function decodeDemoTx(txHex: string): DemoTx | null {
  try {
    const s = dec.decode(unhex(txHex));
    if (!s.startsWith(DEMO_TX_PREFIX)) return null;
    const tx = JSON.parse(s.slice(DEMO_TX_PREFIX.length));
    return tx && typeof tx === 'object' && typeof tx.t === 'string' ? (tx as DemoTx) : null;
  } catch {
    return null;
  }
}

/** A transaction's id: SHA-256 of its bytes, as a chain would name it. */
export const demoTxId = (txHex: string): string => payloadDigest(unhex(txHex));

/** Short random ids (WebCrypto: browsers and Node 22). */
export const randomHex = (bytes: number): string => hex(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));

/** 32 bytes from a label (the demo's deterministic keys and addresses). */
export const labelHex = (label: string): string => payloadDigest(enc.encode(label));

export class DemoChainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoChainError';
  }
}

type Listener = (ev: { txId: string; tx: DemoTx; state: 'submitted' | 'finalized' | 'failed'; error?: string }) => void;

/**
 * Balances and the demo transactions that move them. A wallet's submit and the relay's
 * own submits land here; the relay finalizes the transactions of its fills on its own
 * clock (`finalize`), and anything else is final after `blockMs`.
 */
export class DemoChain {
  /** The chain a `DemoWallet` and a `DemoRelay` share when neither is given one. */
  static readonly shared = new DemoChain();

  private readonly balances = new Map<DemoAddress, Map<string, bigint>>();
  private readonly pending = new Map<string, DemoTx>();
  private readonly done = new Map<string, 'finalized' | 'failed'>();
  private readonly listeners = new Set<Listener>();
  /** Spent intent and leg ids: a demo transaction settles once, as a real one would. */
  private readonly spent = new Set<string>();

  constructor(readonly blockMs = 1000) {}

  private key = (kind: TokenKind, type: string) => `${kind}:${type}`;

  balance(addr: DemoAddress, kind: TokenKind, type: string): bigint {
    return this.balances.get(addr)?.get(this.key(kind, type)) ?? 0n;
  }

  /** All balances of an address, keyed `kind:raw`. */
  balancesOf(addr: DemoAddress): Map<string, bigint> {
    return new Map(this.balances.get(addr) ?? []);
  }

  /** Mints into an address: the demo's faucet. */
  credit(addr: DemoAddress, kind: TokenKind, type: string, value: bigint): void {
    if (value < 0n) throw new DemoChainError('negative credit');
    const m = this.balances.get(addr) ?? new Map<string, bigint>();
    m.set(this.key(kind, type), (m.get(this.key(kind, type)) ?? 0n) + value);
    this.balances.set(addr, m);
  }

  private debit(addr: DemoAddress, a: DemoAmount): void {
    const have = this.balance(addr, a.kind, a.type);
    if (have < BigInt(a.value)) throw new DemoChainError(`insufficient ${a.kind} ${a.type.slice(0, 8)}…: need ${a.value}, have ${have}`);
    this.balances.get(addr)!.set(this.key(a.kind, a.type), have - BigInt(a.value));
  }

  /** Every submit, finalization and failure, for the relay that follows its fills. */
  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit(ev: Parameters<Listener>[0]) {
    for (const l of this.listeners) l(ev);
  }

  /**
   * Takes a transaction into the mempool. A listener that owns it (the relay, by fill id)
   * finalizes it; one nobody claims is final after `blockMs`.
   */
  submit(txHex: string, o: { owned?: boolean } = {}): string {
    const tx = decodeDemoTx(txHex);
    if (!tx) throw new DemoChainError('not a demo transaction: the demo chain takes only what the demo wallet and relay make');
    if (tx.t === 'intent' || tx.t === 'leg') throw new DemoChainError(`an unbalanced ${tx.t} cannot be submitted on its own`);
    const txId = demoTxId(txHex);
    if (this.pending.has(txId) || this.done.has(txId)) return txId;
    this.pending.set(txId, tx);
    this.emit({ txId, tx, state: 'submitted' });
    if (!o.owned && !fillOf(tx)) setTimeout(() => this.finalize(txId), this.blockMs);
    return txId;
  }

  /** Applies a pending transaction; a failed one moves nothing. Returns the outcome. */
  finalize(txId: string): { state: 'finalized' | 'failed'; error?: string } {
    const prior = this.done.get(txId);
    if (prior) return { state: prior };
    const tx = this.pending.get(txId);
    if (!tx) return { state: 'failed', error: 'unknown transaction' };
    this.pending.delete(txId);
    try {
      this.apply(tx);
      this.done.set(txId, 'finalized');
      this.emit({ txId, tx, state: 'finalized' });
      return { state: 'finalized' };
    } catch (e) {
      const error = String((e as Error).message ?? e);
      this.done.set(txId, 'failed');
      this.emit({ txId, tx, state: 'failed', error });
      return { state: 'failed', error };
    }
  }

  status(txId: string): 'pending' | 'finalized' | 'failed' | 'unknown' {
    return this.done.get(txId) ?? (this.pending.has(txId) ? 'pending' : 'unknown');
  }

  // All or nothing: every debit is checked before any balance moves.
  private apply(tx: DemoTx): void {
    const moves: { from?: DemoAddress; to?: DemoAddress; a: DemoAmount }[] = [];
    let once: string;
    if (tx.t === 'balanced') {
      once = tx.leg.id;
      for (const a of tx.leg.takes) moves.push({ from: a.kind === 'unshielded' ? tx.payer.unshielded : tx.payer.shielded, a });
      for (const g of tx.leg.gives) moves.push({ to: g.to, a: g });
    } else if (tx.t === 'completed') {
      once = tx.intent.id;
      if (tx.intent.ttl * 1000 < Date.now()) throw new DemoChainError('the offer expired');
      for (const a of tx.intent.inputs) moves.push({ from: a.kind === 'unshielded' ? tx.intent.owner.unshielded : tx.intent.owner.shielded, a });
      for (const o of tx.intent.outputs) moves.push({ to: o.to, a: o });
    } else throw new DemoChainError(`cannot apply ${tx.t}`);
    if (this.spent.has(once)) throw new DemoChainError('input already spent');
    // Check every debit, summed per address and token, before moving anything.
    const need = new Map<string, bigint>();
    for (const m of moves) if (m.from) need.set(`${m.from}|${m.a.kind}|${m.a.type}`, (need.get(`${m.from}|${m.a.kind}|${m.a.type}`) ?? 0n) + BigInt(m.a.value));
    for (const [k, v] of need) {
      const [addr, kind, type] = k.split('|') as [string, TokenKind, string];
      if (this.balance(addr, kind, type) < v) throw new DemoChainError(`insufficient ${kind} ${type.slice(0, 8)}…: need ${v}, have ${this.balance(addr, kind, type)}`);
    }
    for (const m of moves) if (m.from) this.debit(m.from, m.a);
    // The solver's side (its inventory, the fee outputs) is outside the demo's books: only users hold balances here.
    for (const m of moves) if (m.to) this.credit(m.to, m.a.kind, m.a.type, BigInt(m.a.value));
    this.spent.add(once);
  }
}

/** The fill a demo transaction belongs to, when it belongs to one. */
export function fillOf(tx: DemoTx): string | undefined {
  return tx.t === 'balanced' ? tx.leg.fillId : tx.t === 'completed' ? tx.fillId : tx.t === 'leg' ? tx.fillId : undefined;
}
