import { L, type Event, type LedgerParameters } from './ledger.js';
import type { NightUtxo } from './dust-wallet.js';
import type { TokenInfo } from './tokens.js';

// Client for the devnet node + indexer API (packages/devnet). The shapes follow what the
// engine needs from the real indexer: blocks with ordered events for wallet replay,
// transaction status by any identifier, and nullifier liveness.

export interface ChainStatus {
  networkId: string;
  height: number;
  time: number;
  blockTimeMs: number;
  params: string;
  tokens: TokenInfo[];
  explorerUrl: string;
}

export interface ChainTx {
  hash: string;
  identifiers: string[];
  result: 'success' | 'partialSuccess' | 'failure';
  error?: string;
  events: string[];
  sizeBytes: number;
  /** DUST paid by this transaction's spends, in Specks. */
  dustFees: string;
}

export interface ChainBlock {
  height: number;
  hash: string;
  time: number;
  txs: ChainTx[];
  /** The trees' roots after this block (public networks): a wallet checks its state against them. */
  roots?: TreeRoots;
}

/** Merkle roots as 32 little-endian bytes in hex. */
export interface TreeRoots {
  zswap?: string;
  dustCommitment?: string;
  dustGeneration?: string;
}

/**
 * The trees at block `height`, as collapsed updates from index 0: a new wallet owns nothing
 * before it exists, so it starts here and follows blocks from `height + 1`.
 */
export interface TreeSnapshot {
  height: number;
  zswap: Uint8Array | null;
  dustCommitment: Uint8Array | null;
  dustGeneration: Uint8Array | null;
}

export type TxStatus =
  | { status: 'unknown' }
  | { status: 'pending'; submittedAt: number }
  | { status: 'finalized'; height: number; hash: string; result: ChainTx['result']; error?: string; time: number }
  | { status: 'rejected' | 'failed'; error: string; height?: number };

export class SubmitError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SubmitError';
  }
}

/**
 * What wallets and solvers need of a chain: the devnet (`DevnetClient`) or a public
 * network's indexer and node (`IndexerChain` in `@fondaco/solver-sdk`).
 */
export interface ChainClient {
  /** The form of transaction the chain takes: the devnet proof-erased, a network proven. */
  readonly proofs: 'erased' | 'proven';
  status(): Promise<ChainStatus>;
  blocks(from: number, waitMs?: number, limit?: number): Promise<ChainBlock[]>;
  submit(tx: Uint8Array): Promise<{ txHash: string; identifiers: string[] }>;
  tx(id: string): Promise<TxStatus>;
  waitForTx(ids: string[], timeoutMs: number, pollMs?: number): Promise<TxStatus>;
  spentNullifiers(nullifiers: string[]): Promise<string[]>;
  /** Every unshielded output `address` owns: NIGHT, and on a network other tokens too (`type`). */
  nightUtxos(address: string): Promise<NightUtxo[]>;
  /** Devnet only: test NIGHT for `address`. */
  faucetNight?(address: string, amount: bigint): Promise<{ ok: true }>;
  /** Public networks: where a new wallet (unshielded address `address`) starts. */
  snapshot?(address: string): Promise<TreeSnapshot>;
}

export class DevnetClient implements ChainClient {
  readonly proofs = 'erased' as const;

  constructor(readonly baseUrl: string) {}

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    });
    const body = (await res.json()) as any;
    if (!res.ok) throw new SubmitError(body?.code ?? `http_${res.status}`, body?.message ?? res.statusText);
    return body as T;
  }

  status(): Promise<ChainStatus> {
    return this.call('/api/status');
  }

  async params(): Promise<LedgerParameters> {
    const s = await this.status();
    return L.LedgerParameters.deserialize(new Uint8Array(Buffer.from(s.params, 'hex')));
  }

  blocks(from: number, waitMs = 0, limit = 100): Promise<ChainBlock[]> {
    return this.call(`/api/blocks?from=${from}&wait=${waitMs}&limit=${limit}`);
  }

  submit(tx: Uint8Array): Promise<{ txHash: string; identifiers: string[] }> {
    return this.call('/api/tx', { method: 'POST', body: JSON.stringify({ tx: Buffer.from(tx).toString('hex') }) });
  }

  tx(id: string): Promise<TxStatus> {
    return this.call(`/api/tx/${id}`);
  }

  async spentNullifiers(nullifiers: string[]): Promise<string[]> {
    const r = await this.call<{ spent: string[] }>('/api/nullifiers', { method: 'POST', body: JSON.stringify({ nullifiers }) });
    return r.spent;
  }

  async nightUtxos(address: string): Promise<NightUtxo[]> {
    const r = await this.call<any[]>(`/api/utxos/${address}`);
    return r.map((u) => ({ ...u, value: BigInt(u.value), ctime: new Date(u.ctime) }));
  }

  faucetNight(address: string, amount: bigint): Promise<{ ok: true }> {
    return this.call('/api/faucet/night', { method: 'POST', body: JSON.stringify({ address, amount: amount.toString() }) });
  }

  faucetShielded(args: { coinPublicKey: string; encryptionPublicKey: string; token: string; amount?: bigint }): Promise<{ txHash: string }> {
    return this.call('/api/faucet/shielded', { method: 'POST', body: JSON.stringify({ ...args, amount: args.amount?.toString() }) });
  }

  mint(adminKey: string, args: { coinPublicKey: string; encryptionPublicKey: string; token: string; amount: bigint }): Promise<{ txHash: string }> {
    return this.call('/api/admin/mint', {
      method: 'POST',
      headers: { authorization: `Bearer ${adminKey}` },
      body: JSON.stringify({ ...args, amount: args.amount.toString() }),
    });
  }

  /** Waits until any of `ids` is in a block, or the transaction is rejected. */
  async waitForTx(ids: string[], timeoutMs: number, pollMs = 250): Promise<TxStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const id of ids) {
        const s = await this.tx(id);
        if (s.status === 'finalized' || s.status === 'rejected' || s.status === 'failed') return s;
      }
      if (Date.now() > deadline) return { status: 'unknown' };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

/**
 * Follows the chain from `cursor` and hands each block to `onBlock`. `events()` returns a
 * freshly deserialized copy on every call: the WASM replay functions take ownership of
 * the Event objects passed to them, so the Zswap and DUST states each need their own.
 */
export class ChainFollower {
  private stopped = false;
  cursor: number;

  constructor(private readonly client: ChainClient, private readonly onBlock: (block: ChainBlock, events: () => Event[]) => void | Promise<void>, from = 0) {
    this.cursor = from;
  }

  /** Applies all blocks available now; returns the new cursor. */
  async catchUp(): Promise<number> {
    for (;;) {
      const blocks = await this.client.blocks(this.cursor, 0, 200);
      if (blocks.length === 0) return this.cursor;
      for (const b of blocks) await this.apply(b);
    }
  }

  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const blocks = await this.client.blocks(this.cursor, 2000, 200);
        for (const b of blocks) await this.apply(b);
      } catch (e) {
        if (this.stopped) return;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  private async apply(b: ChainBlock): Promise<void> {
    await this.onBlock(b, () => blockEvents(b));
    this.cursor = b.height + 1;
  }
}

export function blockEvents(b: ChainBlock): Event[] {
  return b.txs.flatMap((t) => t.events.map((e) => L.Event.deserialize(new Uint8Array(Buffer.from(e, 'hex')))));
}
