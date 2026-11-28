import { createHash } from 'node:crypto';
import {
  classifyLedgerError,
  deserializeErased,
  hex,
  L,
  secs,
  strictness,
  type ChainBlock,
  type ChainTx,
  type ErasedTx,
  type LedgerState,
  type TokenInfo,
  type TxStatus,
} from '@fondaco/ledger-kit';

// A single-node chain over the ledger WASM. Everything the ledger checks (Zswap
// balancing, DUST fees, signatures, binding, nullifier uniqueness, Merkle roots, TTLs) is
// enforced exactly as on a node; what is simulated is consensus (one producer, finality
// at inclusion), proofs (erased: the wallet and engine mock-prove for sizes and fees) and
// minting (privileged unbalanced outputs standing in for the test-token contract).

export interface ChainConfig {
  networkId: string;
  blockTimeMs: number;
  tokens: TokenInfo[];
  faucetAmount: bigint;
  /** Chain clock; tests inject a manual one. */
  clock?: () => Date;
}

interface PendingTx {
  tx: ErasedTx;
  hash: string;
  identifiers: string[];
  sizeBytes: number;
  submittedAt: number;
  privileged: boolean;
}

export interface PublicTxView {
  hash: string;
  identifiers: string[];
  height: number;
  time: number;
  result: ChainTx['result'];
  nullifiers: string[];
  commitments: string[];
  deltas: Record<string, string>;
  dustSpends: { vFee: string; nullifier: string }[];
  /** Unshielded inputs and outputs are public on Midnight: owners and values included. */
  unshielded: { inputs: { owner: string; type: string; value: string }[]; outputs: { owner: string; type: string; value: string }[] };
}

export class SubmitRejected extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export class Chain {
  state: LedgerState;
  readonly blocks: ChainBlock[] = [];
  private mempool: PendingTx[] = [];
  private txIndex = new Map<string, TxStatus>();
  private publicViews = new Map<string, PublicTxView>();
  private spentNullifiers = new Map<string, number>();
  private faucetClaims = new Set<string>();
  private lastBlockTime: Date;
  private prevHash = '00'.repeat(32);
  private waiters: (() => void)[] = [];
  private timer?: NodeJS.Timeout;

  constructor(readonly config: ChainConfig) {
    this.state = L.LedgerState.blank(config.networkId);
    this.clock = config.clock ?? (() => new Date());
    this.lastBlockTime = this.clock();
  }

  private readonly clock: () => Date;

  now(): Date {
    return this.clock();
  }

  get height(): number {
    return this.blocks.length;
  }

  start(): void {
    this.timer = setInterval(() => this.produceBlock(), this.config.blockTimeMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  status() {
    return {
      networkId: this.config.networkId,
      height: this.height,
      time: this.lastBlockTime.getTime(),
      blockTimeMs: this.config.blockTimeMs,
      params: hex(this.state.parameters.serialize()),
      tokens: this.config.tokens,
    };
  }

  /** Admission: full well-formedness against the current state, as the node's mempool does. */
  submit(bytes: Uint8Array, opts: { privileged?: boolean } = {}): { txHash: string; identifiers: string[] } {
    let tx: ErasedTx;
    try {
      tx = deserializeErased(bytes);
    } catch (e) {
      throw new SubmitRejected('decode', String((e as Error).message));
    }
    // Like a node's mempool: well-formed against the current state, then a trial
    // application (discarded) so double spends and stale roots are refused up front.
    try {
      const now = this.clock();
      const verified = tx.wellFormed(this.state, strictness({ balancing: !opts.privileged }), now);
      const [, trial] = this.state.apply(verified, this.context(now));
      if (trial.type === 'failure') throw new Error(trial.error ?? 'transaction application failed');
    } catch (e) {
      const message = String((e as Error).message);
      throw new SubmitRejected(classifyLedgerError(message), message);
    }
    // The ledger only hashes proven, bound transactions; the devnet names its erased
    // transactions by the hash of their bytes. Identifiers are the ledger's own.
    const hash = createHash('sha256').update(bytes).digest('hex');
    const identifiers = tx.identifiers();
    const pending: TxStatus = { status: 'pending', submittedAt: Date.now() };
    for (const id of [hash, ...identifiers]) this.txIndex.set(id, pending);
    this.mempool.push({ tx, hash, identifiers, sizeBytes: bytes.length, submittedAt: Date.now(), privileged: !!opts.privileged });
    return { txHash: hash, identifiers };
  }

  produceBlock(): ChainBlock {
    const now = new Date(Math.max(this.clock().getTime(), this.lastBlockTime.getTime() + 1));
    const block: ChainBlock = { height: this.height, hash: '', time: now.getTime(), txs: [] };
    const batch = this.mempool;
    this.mempool = [];
    for (const p of batch) {
      const record = (status: TxStatus) => {
        for (const id of [p.hash, ...p.identifiers]) this.txIndex.set(id, status);
      };
      try {
        const verified = p.tx.wellFormed(this.state, strictness({ balancing: !p.privileged }), now);
        const [next, res] = this.state.apply(verified, this.context(now));
        if (res.type === 'failure') {
          record({ status: 'failed', error: res.error ?? 'failure', height: block.height });
          continue;
        }
        this.state = next;
        const events = res.events;
        let dustFees = 0n;
        const nullifiers: string[] = [];
        for (const e of events) {
          const c = e.content as any;
          if (c.tag === 'zswapInput') {
            this.spentNullifiers.set(c.nullifier, block.height);
            nullifiers.push(c.nullifier);
          }
          if (c.tag === 'dustSpendProcessed') dustFees += BigInt(c.vFee);
        }
        const chainTx: ChainTx = {
          hash: p.hash,
          identifiers: p.identifiers,
          result: res.type,
          ...(res.error ? { error: res.error } : {}),
          events: events.map((e) => hex(e.serialize())),
          sizeBytes: p.sizeBytes,
          dustFees: dustFees.toString(),
        };
        block.txs.push(chainTx);
        this.publicViews.set(p.hash, this.publicView(p, block, res.type));
        record({ status: 'finalized', height: block.height, hash: p.hash, result: res.type, ...(res.error ? { error: res.error } : {}), time: block.time });
      } catch (e) {
        const message = String((e as Error).message);
        record({ status: 'failed', error: message, height: block.height });
      }
    }
    this.state = this.state.postBlockUpdate(now);
    block.hash = createHash('sha256')
      .update(this.prevHash)
      .update(String(block.height))
      .update(block.txs.map((t) => t.hash).join(','))
      .digest('hex');
    this.prevHash = block.hash;
    this.lastBlockTime = now;
    this.blocks.push(block);
    for (const w of this.waiters.splice(0)) w();
    return block;
  }

  private context(now: Date) {
    return new L.TransactionContext(this.state, {
      secondsSinceEpoch: secs(now),
      secondsSinceEpochErr: 30,
      parentBlockHash: this.prevHash,
      lastBlockTime: secs(this.lastBlockTime),
    });
  }

  blocksFrom(from: number, limit: number): ChainBlock[] {
    return this.blocks.slice(from, from + limit);
  }

  /** Resolves when a block at or beyond `height` exists, or after `waitMs`. */
  waitForHeight(height: number, waitMs: number): Promise<void> {
    if (this.height > height || waitMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve();
      }, waitMs);
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      this.waiters.push(done);
    });
  }

  txStatus(id: string): TxStatus {
    return this.txIndex.get(id) ?? { status: 'unknown' };
  }

  spent(nullifiers: string[]): string[] {
    return nullifiers.filter((n) => this.spentNullifiers.has(n));
  }

  publicTx(id: string): PublicTxView | undefined {
    const s = this.txIndex.get(id);
    const hash = s && s.status === 'finalized' ? s.hash : id;
    return this.publicViews.get(hash);
  }

  recentTxs(n: number): PublicTxView[] {
    return [...this.publicViews.values()].slice(-n).reverse();
  }

  nightUtxos(address: string) {
    return [...this.state.utxo.filter(address)].map((u) => ({
      value: u.value.toString(),
      owner: u.owner,
      type: u.type,
      intentHash: u.intentHash,
      outputNo: u.outputNo,
      ctime: (this.state.utxo.lookupMeta(u)?.ctime ?? this.lastBlockTime).getTime(),
      registered: false,
    }));
  }

  distributeNight(address: string, amount: bigint): void {
    this.state = this.state.testingDistributeNight(address, amount, this.clock());
  }

  /** Stand-in for the test-token contract's mint circuit: a privileged output-only tx. */
  mint(recipient: { coinPublicKey: string; encryptionPublicKey: string }, token: string, amount: bigint): { txHash: string } {
    if (!this.config.tokens.some((t) => t.raw === token && t.kind !== 'unshielded')) throw new SubmitRejected('unknown_token', `unknown shielded token ${token}`);
    const coin = L.createShieldedCoinInfo(token, amount);
    const offer = L.ZswapOffer.fromOutput(L.ZswapOutput.new(coin, 0, recipient.coinPublicKey, recipient.encryptionPublicKey));
    const tx = L.Transaction.fromParts(this.config.networkId, offer).eraseProofs();
    return { txHash: this.submit(tx.serialize(), { privileged: true }).txHash };
  }

  /** The test-token contract's `faucet()`: a fixed amount, once per recipient and token. */
  faucet(recipient: { coinPublicKey: string; encryptionPublicKey: string }, token: string): { txHash: string } {
    const key = `${recipient.coinPublicKey}:${token}`;
    if (this.faucetClaims.has(key)) throw new SubmitRejected('faucet_used', 'faucet already used for this recipient and token');
    const r = this.mint(recipient, token, this.config.faucetAmount);
    this.faucetClaims.add(key);
    return r;
  }

  private publicView(p: PendingTx, block: ChainBlock, result: ChainTx['result']): PublicTxView {
    const offers = [p.tx.guaranteedOffer, ...(p.tx.fallibleOffer ? [...p.tx.fallibleOffer.values()] : [])].filter((o) => o !== undefined);
    const deltas: Record<string, string> = {};
    for (const o of offers) for (const [t, v] of o.deltas) deltas[t] = (BigInt(deltas[t] ?? '0') + v).toString();
    const intents = [...(p.tx.intents?.values() ?? [])];
    const dustSpends = intents.flatMap((it) => (it.dustActions?.spends ?? []).map((s) => ({ vFee: s.vFee.toString(), nullifier: s.oldNullifier.toString(16) })));
    const unshieldedOffers = intents.flatMap((it) => [it.guaranteedUnshieldedOffer, it.fallibleUnshieldedOffer].filter((o) => o !== undefined));
    const unshielded = {
      inputs: unshieldedOffers.flatMap((o) => o.inputs.map((i) => ({ owner: L.addressFromKey(i.owner), type: i.type, value: i.value.toString() }))),
      outputs: unshieldedOffers.flatMap((o) => o.outputs.map((x) => ({ owner: x.owner, type: x.type, value: x.value.toString() }))),
    };
    return {
      hash: p.hash,
      identifiers: p.identifiers,
      height: block.height,
      time: block.time,
      result,
      nullifiers: offers.flatMap((o) => [...o.inputs.map((i) => i.nullifier), ...o.transients.map((t) => t.nullifier)]),
      commitments: offers.flatMap((o) => [...o.outputs.map((x) => x.commitment), ...o.transients.map((t) => t.commitment)]),
      deltas,
      dustSpends,
      unshielded,
    };
  }
}
