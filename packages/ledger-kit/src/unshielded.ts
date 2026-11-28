import { IndexerError, type Indexer } from './graphql.js';

/** An unshielded output as the indexer reports it. */
export interface IndexedUtxo {
  owner: string;
  intentHash: string;
  outputIndex: number;
  tokenType: string;
  value: string;
  /** Creation time, seconds. */
  ctime: number | null;
  registeredForDustGeneration: boolean;
}

const UTXO_FIELDS = 'owner intentHash outputIndex tokenType value ctime registeredForDustGeneration';
const UNSHIELDED = /* GraphQL */ `
  subscription SiUnshielded($address: UnshieldedAddress!) {
    unshieldedTransactions(address: $address) {
      __typename
      ... on UnshieldedTransaction { transaction { id } createdUtxos { ${UTXO_FIELDS} } spentUtxos { ${UTXO_FIELDS} } }
      ... on UnshieldedTransactionsProgress { highestTransactionId }
    }
  }
`;

type UnshieldedEvent =
  | { __typename: 'UnshieldedTransaction'; transaction: { id: number }; createdUtxos: IndexedUtxo[]; spentUtxos: IndexedUtxo[] }
  | { __typename: 'UnshieldedTransactionsProgress'; highestTransactionId: number };

/**
 * One address's unshielded outputs, followed live. The indexer first sends a progress event
 * naming the address's latest transaction, then its history; the set is complete once that
 * transaction has arrived, and stays current from then on.
 */
class Watch {
  readonly live = new Map<string, IndexedUtxo>();
  lastUsed = Date.now();
  /** Whether the address had any transaction when the watch began. */
  hadHistory = false;
  /** When the address first received an output (seconds), spent or not. */
  firstCtime: number | undefined;
  private target: number | null = null;
  private lastId = -1;
  private caught = false;
  private failed: Error | null = null;
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];
  readonly stop: () => void;

  constructor(indexer: Indexer, private readonly address: string, private readonly onEnd: () => void) {
    this.stop = indexer.subscribe<{ unshieldedTransactions: UnshieldedEvent }>(UNSHIELDED, { address }, {
      next: (d) => this.ingest(d.unshieldedTransactions),
      error: (e) => this.end(e),
      complete: () => this.end(new IndexerError('indexer ended the subscription')),
    });
  }

  private ingest(e: UnshieldedEvent): void {
    if (e.__typename === 'UnshieldedTransactionsProgress') {
      if (this.target === null) (this.target = e.highestTransactionId), (this.hadHistory = e.highestTransactionId > 0);
    } else {
      this.lastId = Math.max(this.lastId, e.transaction.id);
      for (const u of e.createdUtxos) {
        if (u.owner !== this.address) continue;
        this.live.set(`${u.intentHash}:${u.outputIndex}`, u);
        if (u.ctime != null && (this.firstCtime === undefined || u.ctime < this.firstCtime)) this.firstCtime = u.ctime;
      }
      for (const u of e.spentUtxos) if (u.owner === this.address) this.live.delete(`${u.intentHash}:${u.outputIndex}`);
    }
    // An address with no history gets progress 0 and nothing else.
    if (!this.caught && this.target !== null && (this.lastId >= this.target || this.target === 0)) {
      this.caught = true;
      for (const w of this.waiters.splice(0)) w.resolve();
    }
  }

  private end(e: Error): void {
    this.failed = e;
    for (const w of this.waiters.splice(0)) w.reject(e);
    this.onEnd();
  }

  ready(timeoutMs: number): Promise<void> {
    this.lastUsed = Date.now();
    if (this.failed) return Promise.reject(this.failed);
    if (this.caught) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const w = {
        resolve: () => (clearTimeout(t), resolve()),
        reject: (e: Error) => (clearTimeout(t), reject(e)),
      };
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new IndexerError(`the indexer did not finish this address's history in ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }
}

/**
 * Unshielded outputs by address (bech32), from the indexer's `unshieldedTransactions`. Each
 * address asked for is followed live, so later lookups answer at once; at most `max` are
 * followed (the least recently asked is dropped first), and one unused for `idleMs` is closed.
 */
export class UnshieldedWatches {
  private readonly watches = new Map<string, Watch>();
  private readonly timeoutMs: number;
  private readonly idleMs: number;
  private readonly max: number;
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly indexer: Indexer, opts: { timeoutMs?: number; idleMs?: number; max?: number } = {}) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.idleMs = opts.idleMs ?? 600_000;
    this.max = opts.max ?? 500;
    this.sweeper = setInterval(() => this.sweep(), 30_000);
    this.sweeper.unref();
  }

  /**
   * The address's unspent outputs once its history is in; `hadHistory`: whether it had any
   * transaction; `firstCtime`: when it first received an output (seconds).
   */
  async utxos(address: string): Promise<{ utxos: IndexedUtxo[]; hadHistory: boolean; firstCtime?: number }> {
    let w = this.watches.get(address);
    if (!w) {
      if (this.watches.size >= this.max) this.closeLeastUsed();
      w = new Watch(this.indexer, address, () => this.watches.delete(address));
      this.watches.set(address, w);
    }
    await w.ready(this.timeoutMs);
    return { utxos: [...w.live.values()], hadHistory: w.hadHistory, ...(w.firstCtime !== undefined ? { firstCtime: w.firstCtime } : {}) };
  }

  get size(): number {
    return this.watches.size;
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const w of this.watches.values()) w.stop();
    this.watches.clear();
  }

  private closeLeastUsed(): void {
    let oldest: [string, Watch] | undefined;
    for (const e of this.watches) if (!oldest || e[1].lastUsed < oldest[1].lastUsed) oldest = e;
    if (oldest) {
      oldest[1].stop();
      this.watches.delete(oldest[0]);
    }
  }

  private sweep(): void {
    const cutoff = Date.now() - this.idleMs;
    for (const [a, w] of this.watches) if (w.lastUsed < cutoff) (w.stop(), this.watches.delete(a));
  }
}
