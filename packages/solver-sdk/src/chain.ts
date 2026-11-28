import { createHash } from 'node:crypto';
import { ApiPromise, HttpProvider, WsProvider } from '@polkadot/api';
import {
  deserializeSealed,
  L,
  SubmitError,
  unhex,
  type ChainBlock,
  type ChainClient,
  type ChainStatus,
  type ChainTx,
  type NightUtxo,
  parseSiTokens,
  type TokenInfo,
  type TreeSnapshot,
  type TxStatus,
} from '@fondaco/ledger-kit';
import { bech32mDecode, bech32mEncode } from '@fondaco/protocol';
import { GraphqlIndexer, IndexerError, type Indexer } from '@fondaco/ledger-kit/graphql';
import { UnshieldedWatches } from '@fondaco/ledger-kit/unshielded';

/** A public network: its indexer (Preprod: Blockfrost), node RPC and token types. */
export interface NetworkConfig {
  networkId: string;
  indexerHttpUrl: string;
  indexerWsUrl: string;
  /** Node RPC, for submission (http(s); a ws(s) URL is taken as the same host over HTTP). */
  nodeUrl: string;
  /** Tokens beside NIGHT (on Preprod the sit-token contract's tSIT and tsSIT), with their kinds. */
  tokens: TokenInfo[];
  /** Bech32m prefix of unshielded addresses: `mn_addr_<network>`, plain `mn_addr` on mainnet. */
  addressHrp?: string;
  explorerUrl?: string;
  /**
   * Start a wallet without saved state at the head even when its address has history. Its
   * older coins and DUST then stay unseen: for a wallet known to hold nothing.
   */
  skipHistory?: boolean;
  /**
   * Start a wallet without saved state from the trees at this block instead of the head,
   * and follow from the next: for a wallet that was sent coins before it first ran.
   */
  startHeight?: number;
}

/**
 * Network settings from the environment, or null for the devnet: NETWORK_ID,
 * INDEXER_HTTP_URL, INDEXER_WS_URL, NODE_URL (all required once INDEXER_HTTP_URL is set),
 * SI_TOKENS ("USDM=<raw hex>[:kind],…", as the relay reads it), UNSHIELDED_HRP, EXPLORER_TX_URL,
 * SYNC_SKIP_HISTORY=1, SYNC_FROM_HEIGHT.
 */
export function networkFromEnv(env: NodeJS.ProcessEnv = process.env): NetworkConfig | null {
  if (!env.INDEXER_HTTP_URL) return null;
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is required with INDEXER_HTTP_URL (a public network)`);
    return v;
  };
  const tokens = parseSiTokens(env.SI_TOKENS ?? '', env);
  return {
    networkId: need('NETWORK_ID'),
    indexerHttpUrl: need('INDEXER_HTTP_URL'),
    indexerWsUrl: need('INDEXER_WS_URL'),
    nodeUrl: need('NODE_URL'),
    tokens,
    ...(env.UNSHIELDED_HRP ? { addressHrp: env.UNSHIELDED_HRP } : {}),
    ...(env.EXPLORER_TX_URL ? { explorerUrl: env.EXPLORER_TX_URL } : {}),
    ...(env.SYNC_SKIP_HISTORY === '1' ? { skipHistory: true } : {}),
    ...(env.SYNC_FROM_HEIGHT ? { startHeight: blockHeight(env.SYNC_FROM_HEIGHT) } : {}),
  };
}

function blockHeight(s: string): number {
  if (!/^[0-9]{1,10}$/.test(s)) throw new Error(`SYNC_FROM_HEIGHT must be a block height, got ${JSON.stringify(s)}`);
  return Number(s);
}

/** Submits serialized transactions to a node. */
export interface Submitter {
  submit(tx: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/**
 * Submission through the node's JSON-RPC (`author_submitExtrinsic` of
 * `midnight.sendMnTransaction`): the node checks the transaction and takes it into its
 * pool, or refuses it with its reason. The transport is `nodeTransport`'s: HTTP for a URL
 * with an access token, the WebSocket for a `ws(s)://` URL without one.
 */
export class NodeSubmitter implements Submitter {
  private api?: Promise<ApiPromise>;

  constructor(private readonly nodeUrl: string) {}

  async submit(tx: Uint8Array): Promise<void> {
    this.api ??= this.connect();
    let api: ApiPromise;
    try {
      api = await this.api;
    } catch (e) {
      this.api = undefined;
      throw new SubmitError('unavailable', `node: ${nodeMessage(e)}`);
    }
    try {
      await api.tx.midnight!.sendMnTransaction!(`0x${Buffer.from(tx).toString('hex')}`).send();
    } catch (e) {
      throw new SubmitError('rejected', nodeMessage(e));
    }
  }

  /**
   * One connection for every submission. A WebSocket provider connects as it is made and
   * keeps reconnecting, so it is made only here, and closed when the connection fails.
   */
  private async connect(): Promise<ApiPromise> {
    const t = nodeTransport(this.nodeUrl);
    const provider = t.kind === 'ws' ? new WsProvider(t.url) : new HttpProvider(t.url, t.headers);
    try {
      return await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
    } catch (e) {
      await provider.disconnect().catch(() => undefined);
      throw e;
    }
  }

  async close(): Promise<void> {
    const api = this.api;
    this.api = undefined;
    await (await api?.catch(() => null))?.disconnect();
  }
}

/** The node's JSON-RPC over HTTP, with a `project_id` in the URL moved to a header. */
export function nodeEndpoint(nodeUrl: string): { url: string; headers: Record<string, string> } {
  const u = new URL(nodeUrl);
  u.protocol = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
  const id = u.searchParams.get('project_id');
  u.searchParams.delete('project_id');
  return { url: u.toString(), headers: id ? { project_id: id } : {} };
}

/**
 * How a transaction reaches the node at `nodeUrl`.
 *
 * - A `project_id` in the URL (Blockfrost) goes over HTTP, as a header: the access token is
 *   then in no URL that a library logs, and Node's WebSocket could not send the header.
 * - A `ws://` or `wss://` URL without one goes over the WebSocket. A public node's HTTP
 *   front end can refuse a large request: Midnight's Preview node answers 403 to a body
 *   over about 8 kB, less than a contract deployment or a fill. A frame has no such limit,
 *   and the URL holds nothing secret.
 * - An `http(s)://` URL goes over HTTP.
 */
export function nodeTransport(nodeUrl: string): { kind: 'ws'; url: string } | { kind: 'http'; url: string; headers: Record<string, string> } {
  const u = new URL(nodeUrl);
  if ((u.protocol === 'ws:' || u.protocol === 'wss:') && !u.searchParams.has('project_id')) return { kind: 'ws', url: u.toString() };
  return { kind: 'http', ...nodeEndpoint(nodeUrl) };
}

/**
 * The node's reason (an RPC error such as "1010: Invalid Transaction: Custom error: 170")
 * with any causes, the first line of each (polkadot appends the request, the whole
 * transaction); never a URL, which could carry the access token.
 */
export function nodeMessage(e: unknown): string {
  const parts: string[] = [];
  for (let c: unknown = e, i = 0; c && i < 4; c = (c as { cause?: unknown }).cause, i++) {
    const m = (c instanceof Error ? c.message : String((c as { message?: unknown })?.message ?? c)).split('\n')[0]!.trim();
    if (m && !parts.includes(m)) parts.push(m);
  }
  return parts.join(': ').replace(/[a-z]+:\/\/\S+/gi, '<node>').slice(0, 300);
}

const HEX32 = /^[0-9a-f]{64}$/;

const HEAD = /* GraphQL */ `{ block { height timestamp ledgerParameters } }`;

/** A wallet this far behind catches up in light batches (`IndexerChain.blocks`). */
const CATCH_UP_GAP = 100;
/** Blocks per light query: the indexer refuses 40 aliased blocks as too complex. */
const LIGHT_BATCH = 30;

/** Heights `hs` in one query: each block's hash, time and transaction hashes. */
const lightBlocks = (hs: number[]) =>
  `{ ${hs.map((h, i) => `b${i}: block(offset: { height: ${h} }) { height hash timestamp transactions { hash } }`).join(' ')} }`;

const BLOCK = /* GraphQL */ `
  query SiBlock($height: Int!) {
    block(offset: { height: $height }) {
      height
      hash
      timestamp
      zswapMerkleTreeRoot
      dustCommitmentMerkleTreeRoot
      dustGenerationMerkleTreeRoot
      transactions {
        __typename
        hash
        raw
        zswapLedgerEvents { id raw }
        dustLedgerEvents { id raw }
        ... on RegularTransaction { identifiers transactionResult { status } }
      }
    }
  }
`;

const ENDS = /* GraphQL */ `{ block { height timestamp zswapEndIndex dustCommitmentEndIndex dustGenerationEndIndex } }`;
const ENDS_AT = /* GraphQL */ `query SiEnds($height: Int!) { block(offset: { height: $height }) { height timestamp zswapEndIndex dustCommitmentEndIndex dustGenerationEndIndex } }`;

const TX = /* GraphQL */ `
  query SiTx($offset: TransactionOffset!) {
    transactions(offset: $offset) {
      __typename
      hash
      block { height timestamp }
      ... on RegularTransaction { transactionResult { status } }
    }
  }
`;

const NULLIFIERS = /* GraphQL */ `
  subscription SiSpent($prefixes: [HexEncoded!]!, $to: Int) {
    shieldedNullifierTransactions(nullifierPrefixes: $prefixes, fromBlock: 0, toBlock: $to) {
      ... on ShieldedNullifierTransaction { nullifier }
    }
  }
`;

type Status = 'SUCCESS' | 'PARTIAL_SUCCESS' | 'FAILURE';
const RESULT: Record<Status, ChainTx['result']> = { SUCCESS: 'success', PARTIAL_SUCCESS: 'partialSuccess', FAILURE: 'failure' };

interface IndexedBlock {
  height: number;
  hash: string;
  timestamp: number;
  zswapMerkleTreeRoot: string;
  dustCommitmentMerkleTreeRoot: string | null;
  dustGenerationMerkleTreeRoot: string | null;
  transactions: {
    __typename: string;
    hash: string;
    raw: string;
    zswapLedgerEvents: { id: number; raw: string }[];
    dustLedgerEvents: { id: number; raw: string }[];
    identifiers?: string[];
    transactionResult?: { status: Status };
  }[];
}

/**
 * The indexer writes a root as a tag byte and the field element's little-endian bytes,
 * without the high bytes that are zero: usually 32 bytes (tag 73), one block in 256 or so
 * 31 (tag 6f). As 32 bytes, little-endian.
 */
export const root = (r: string | null | undefined): string | undefined => (r ? r.slice(2).padEnd(64, '0') : undefined);

/**
 * A public network as a `ChainClient`, for the wallets the solvers, matcher and treasury
 * build on: blocks with their transactions' ledger events (in event order) and the trees'
 * roots after each, transaction status, NIGHT UTXOs and spent nullifiers from the indexer;
 * submission through the node. A new wallet starts at the head (`snapshot`): replaying
 * Preprod's history takes the ledger's WASM about a millisecond an event, over a million
 * of them.
 */
export class IndexerChain implements ChainClient {
  readonly proofs = 'proven' as const;
  readonly hrp: string;
  private readonly indexer: Indexer;
  private readonly submitter: Submitter;
  private readonly unshielded: UnshieldedWatches;
  private head?: { height: number; at: number };

  constructor(
    readonly cfg: NetworkConfig,
    opts: { indexer?: Indexer; submitter?: Submitter; timeoutMs?: number } = {},
  ) {
    this.indexer = opts.indexer ?? new GraphqlIndexer(cfg.indexerHttpUrl, cfg.indexerWsUrl);
    this.submitter = opts.submitter ?? new NodeSubmitter(cfg.nodeUrl);
    this.unshielded = new UnshieldedWatches(this.indexer, { timeoutMs: opts.timeoutMs ?? 30_000, max: 50 });
    this.hrp = cfg.addressHrp ?? (cfg.networkId === 'mainnet' ? 'mn_addr' : `mn_addr_${cfg.networkId}`);
  }

  /** An unshielded address (32 bytes, hex) as the network writes it. */
  address(hex: string): string {
    return bech32mEncode(this.hrp, unhex(hex));
  }

  async status(): Promise<ChainStatus> {
    const { block } = await this.indexer.query<{ block: { height: number; timestamp: number; ledgerParameters: string } }>(HEAD);
    this.head = { height: block.height, at: Date.now() };
    return {
      networkId: this.cfg.networkId,
      height: block.height,
      time: block.timestamp,
      blockTimeMs: 6_000,
      params: block.ledgerParameters,
      tokens: [{ symbol: 'NIGHT', raw: '00'.repeat(32), kind: 'unshielded', decimals: 6 }, ...this.cfg.tokens],
      explorerUrl: this.cfg.explorerUrl ?? '',
    };
  }

  private async headHeight(): Promise<number> {
    if (this.head && Date.now() - this.head.at < 1_000) return this.head.height;
    const { block } = await this.indexer.query<{ block: { height: number } }>('{ block { height } }');
    this.head = { height: block.height, at: Date.now() };
    return block.height;
  }

  /**
   * Finalized blocks from `from`: at most `limit` (and 50) at a time, waiting up to `waitMs`
   * for the next one. A wallet `CATCH_UP_GAP` or more behind gets `LIGHT_BATCH` blocks for
   * one light query, and only those with transactions are read in full: most of Preprod's
   * blocks are empty, and a block a request would cost a day's quota over a week of history.
   * An empty block changes no tree, so it carries no roots to check.
   */
  async blocks(from: number, waitMs = 0, limit = 100): Promise<ChainBlock[]> {
    const deadline = Date.now() + waitMs;
    let head = await this.headHeight();
    while (head < from && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(1_000, Math.max(0, deadline - Date.now()))));
      head = await this.headHeight();
    }
    if (head < from) return [];
    if (head - from >= CATCH_UP_GAP) return this.catchUp(from, Math.min(limit, LIGHT_BATCH));
    const heights = Array.from({ length: Math.min(head - from + 1, limit, 50) }, (_, i) => from + i);
    const out: ChainBlock[] = [];
    for (let i = 0; i < heights.length; i += 10) out.push(...(await Promise.all(heights.slice(i, i + 10).map((h) => this.block(h)))));
    return out;
  }

  private async catchUp(from: number, count: number): Promise<ChainBlock[]> {
    const heights = Array.from({ length: count }, (_, i) => from + i);
    const light = await this.indexer.query<Record<string, { height: number; hash: string; timestamp: number; transactions: unknown[] } | null>>(lightBlocks(heights));
    const out: ChainBlock[] = [];
    for (let i = 0; i < heights.length; i++) {
      const b = light[`b${i}`];
      if (!b) throw new IndexerError(`indexer has no block ${heights[i]}`);
      out.push(b.transactions.length === 0 ? { height: b.height, hash: b.hash, time: b.timestamp, txs: [], roots: {} } : await this.block(b.height));
    }
    return out;
  }

  private async block(height: number): Promise<ChainBlock> {
    const { block: b } = await this.indexer.query<{ block: IndexedBlock | null }>(BLOCK, { height });
    if (!b) throw new IndexerError(`indexer has no block ${height}`);
    return {
      height: b.height,
      hash: b.hash,
      time: b.timestamp,
      txs: b.transactions.map((t) => {
        const events = [...t.zswapLedgerEvents, ...t.dustLedgerEvents].sort((x, y) => x.id - y.id);
        let dustFees = 0n;
        for (const e of t.dustLedgerEvents) {
          const c = L.Event.deserialize(unhex(e.raw)).content as { tag: string; vFee?: bigint };
          if (c.tag === 'dustSpendProcessed' && c.vFee !== undefined) dustFees += c.vFee;
        }
        return {
          hash: t.hash,
          identifiers: t.identifiers ?? [],
          result: RESULT[t.transactionResult?.status ?? 'SUCCESS'],
          events: events.map((e) => e.raw),
          sizeBytes: t.raw.length / 2,
          dustFees: dustFees.toString(),
        };
      }),
      roots: {
        ...(root(b.zswapMerkleTreeRoot) ? { zswap: root(b.zswapMerkleTreeRoot) } : {}),
        ...(root(b.dustCommitmentMerkleTreeRoot) ? { dustCommitment: root(b.dustCommitmentMerkleTreeRoot) } : {}),
        ...(root(b.dustGenerationMerkleTreeRoot) ? { dustGeneration: root(b.dustGenerationMerkleTreeRoot) } : {}),
      },
    };
  }

  /**
   * The trees at the head (or at `startHeight`), for a wallet with no saved state. Refused
   * when the wallet's address already has history (received outputs before `startHeight`),
   * unless `skipHistory`: what it received before would not be seen.
   */
  async snapshot(addressHex: string): Promise<TreeSnapshot> {
    const address = this.address(addressHex);
    const start = this.cfg.startHeight;
    type Ends = { block: { height: number; timestamp: number; zswapEndIndex: number; dustCommitmentEndIndex: number; dustGenerationEndIndex: number } | null };
    const { block } = start === undefined ? await this.indexer.query<Ends>(ENDS) : await this.indexer.query<Ends>(ENDS_AT, { height: start });
    if (!block) throw new Error(`no block ${start} on ${this.cfg.networkId}`);
    const { hadHistory, firstCtime } = await this.unshielded.utxos(address);
    const before = start === undefined ? hadHistory : firstCtime !== undefined && firstCtime * 1000 < block.timestamp;
    if (before && !this.cfg.skipHistory)
      throw new Error(
        start === undefined
          ? `${address} has history on ${this.cfg.networkId} but this wallet has no saved state: restore its state file, start before its first coins with SYNC_FROM_HEIGHT, or at the head with SYNC_SKIP_HISTORY=1 (what it received before stays unseen)`
          : `${address} received outputs before block ${start}: start earlier`,
      );
    const update = async (field: string, end: number) => {
      if (end <= 0) return null;
      const d = await this.indexer.query<Record<string, { update: string }>>(`query($e: Int!) { ${field}(startIndex: 0, endIndex: $e) { update } }`, { e: end - 1 });
      return unhex(d[field]!.update);
    };
    return {
      height: block.height,
      zswap: await update('zswapMerkleTreeCollapsedUpdate', block.zswapEndIndex),
      dustCommitment: await update('dustCommitmentMerkleTreeUpdate', block.dustCommitmentEndIndex),
      dustGeneration: await update('dustGenerationMerkleTreeUpdate', block.dustGenerationEndIndex),
    };
  }

  /** Submits a proven transaction; its hash is the hash of these bytes, as the indexer reports it. */
  async submit(tx: Uint8Array): Promise<{ txHash: string; identifiers: string[] }> {
    const { tx: sealed, mode } = deserializeSealed(tx);
    if (mode !== 'proven') throw new SubmitError('not_proven', 'a network takes proven transactions only');
    const identifiers = sealed.identifiers();
    await this.submitter.submit(tx);
    return { txHash: createHash('sha256').update(tx).digest('hex'), identifiers };
  }

  async tx(id: string): Promise<TxStatus> {
    // The indexer refuses anything but 32 bytes as a hash; identifiers are longer.
    for (const offset of HEX32.test(id) ? [{ hash: id }, { identifier: id }] : [{ identifier: id }]) {
      const { transactions } = await this.indexer.query<{ transactions: { hash: string; block: { height: number; timestamp: number }; transactionResult?: { status: Status } }[] }>(TX, { offset });
      const t = transactions[0];
      if (!t) continue;
      const result = RESULT[t.transactionResult?.status ?? 'SUCCESS'];
      return result === 'failure'
        ? { status: 'failed', error: 'failure', height: t.block.height }
        : { status: 'finalized', height: t.block.height, hash: t.hash, result, time: t.block.timestamp };
    }
    return { status: 'unknown' };
  }

  /** Waits until any of `ids` is finalized or failed (the indexer has finalized blocks only). */
  async waitForTx(ids: string[], timeoutMs: number, pollMs = 2_000): Promise<TxStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const id of ids) {
        const s = await this.tx(id).catch(() => ({ status: 'unknown' }) as const);
        if (s.status === 'finalized' || s.status === 'failed') return s;
      }
      if (Date.now() > deadline) return { status: 'unknown' };
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async spentNullifiers(nullifiers: string[]): Promise<string[]> {
    const asked = [...new Set(nullifiers)];
    if (asked.length === 0) return [];
    const head = await this.headHeight();
    const found = new Set<string>();
    await new Promise<void>((resolve, reject) => {
      let stop = () => {};
      const t = setTimeout(() => (stop(), reject(new IndexerError('nullifier lookup timed out'))), 30_000);
      stop = this.indexer.subscribe<{ shieldedNullifierTransactions: { nullifier: string } }>(NULLIFIERS, { prefixes: asked, to: head }, {
        next: (d) => found.add(d.shieldedNullifierTransactions.nullifier),
        error: (e) => (clearTimeout(t), reject(e)),
        complete: () => (clearTimeout(t), resolve()),
      });
    });
    return asked.filter((n) => found.has(n));
  }

  /** NIGHT (and other unshielded outputs) of an address given as 32 bytes of hex. */
  async nightUtxos(addressHex: string): Promise<NightUtxo[]> {
    const { utxos } = await this.unshielded.utxos(this.address(addressHex));
    return utxos.map((u) => ({
      value: BigInt(u.value),
      owner: Buffer.from(bech32mDecode(u.owner).bytes).toString('hex'),
      type: u.tokenType,
      intentHash: u.intentHash,
      outputNo: u.outputIndex,
      ctime: new Date((u.ctime ?? 0) * 1_000),
      registered: u.registeredForDustGeneration,
    }));
  }

  async close(): Promise<void> {
    this.unshielded.close();
    await this.indexer.close();
    await this.submitter.close();
  }
}
