import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deserializeProven, SubmitError } from '@fondaco/ledger-kit';
import { bech32mEncode } from '@fondaco/protocol';
import type { Indexer, Sink } from '@fondaco/ledger-kit/graphql';
import { IndexerChain, networkFromEnv, nodeEndpoint, nodeMessage, nodeTransport, root, type NetworkConfig, type Submitter } from '../src/chain.js';

// The public-network chain client against a scripted indexer and node. Preprod runs
// ledger 9: its events and transactions are ledger-9 data.

const vector = (name: string) => JSON.parse(readFileSync(new URL(`../../../../schemas/test-vectors/${name}`, import.meta.url), 'utf8'));

// A real Preprod dustSpendProcessed event (ledger 9: a fee of 949330988223544 Specks).
const DUST_SPEND =
  '6d69646e696768743a6576656e745b7631345d3a0400ed0145432db537000bd8f18619b2ef5bd19fac7c54ca7c1dcb442fbf1cd26e31fd9a000001000773931e9b7e63dda2d763ed8844329be32f901f15868bd6e381e54bf0e5a36a7e22610a7302fc4bd7f94683a531f8d85e499fde081c43397d28dc2ade8e4da59d0a6ec6710f38cc5358695f0303e823f26a030024f26a';

class FakeIndexer implements Indexer {
  queries: { query: string; variables: Record<string, unknown> }[] = [];
  onQuery: (query: string, variables: Record<string, unknown>) => unknown = () => ({ block: { height: 100 } });
  onSubscribe: (query: string, variables: Record<string, unknown>, sink: Sink<any>) => void = () => {};

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    this.queries.push({ query, variables });
    return this.onQuery(query, variables) as T;
  }

  subscribe<T>(query: string, variables: Record<string, unknown>, sink: Sink<T>): () => void {
    queueMicrotask(() => this.onSubscribe(query, variables, sink));
    return () => {};
  }

  async close() {}
}

class FakeNode implements Submitter {
  sent: Uint8Array[] = [];
  fail?: string;
  async submit(tx: Uint8Array) {
    if (this.fail) throw new SubmitError('rejected', this.fail);
    this.sent.push(tx);
  }
  async close() {}
}

const cfg: NetworkConfig = { networkId: 'preprod', indexerHttpUrl: 'http://x', indexerWsUrl: 'ws://x', nodeUrl: 'ws://x', tokens: [] };
const chain = (ix: FakeIndexer, node = new FakeNode(), more: Partial<NetworkConfig> = {}) => new IndexerChain({ ...cfg, ...more }, { indexer: ix, submitter: node, timeoutMs: 300 });
const OWNER = 'd6130461d9d46b45ccfbc24933b32af78a8edddaa92cb6a02ce432c4631a5519';
const ADDRESS = bech32mEncode('mn_addr_preprod', Buffer.from(OWNER, 'hex'));

test('settings: none for the devnet, every endpoint for a network, tokens checked', () => {
  assert.equal(networkFromEnv({}), null);
  const env = { NETWORK_ID: 'preprod', INDEXER_HTTP_URL: 'https://i', INDEXER_WS_URL: 'wss://i', NODE_URL: 'wss://n' };
  assert.deepEqual(networkFromEnv({ ...env, SI_TOKENS: `USDM=${'ab'.repeat(32)}`, SYNC_SKIP_HISTORY: '1' }), {
    networkId: 'preprod',
    indexerHttpUrl: 'https://i',
    indexerWsUrl: 'wss://i',
    nodeUrl: 'wss://n',
    tokens: [{ symbol: 'USDM', raw: 'ab'.repeat(32), kind: 'shielded', decimals: 6 }],
    skipHistory: true,
  });
  // One SI_TOKENS line for the relay, the chain view and the solvers: kinds included.
  assert.deepEqual(networkFromEnv({ ...env, SI_TOKENS: `tSIT=${'cd'.repeat(32)}:unshielded,tsSIT=${'ef'.repeat(32)}:shielded`, SYNC_FROM_HEIGHT: '3190690' })!.tokens.map((t) => [t.symbol, t.kind]), [['tSIT', 'unshielded'], ['tsSIT', 'shielded']]);
  assert.equal(networkFromEnv({ ...env, SYNC_FROM_HEIGHT: '3190690' })!.startHeight, 3190690);
  assert.throws(() => networkFromEnv({ ...env, SYNC_FROM_HEIGHT: '-1' }), /SYNC_FROM_HEIGHT/);
  assert.throws(() => networkFromEnv({ ...env, SI_TOKENS: `tSIT=${'cd'.repeat(32)}:fungible` }), /SYMBOL=<64 hex>/);
  for (const drop of ['NETWORK_ID', 'INDEXER_WS_URL', 'NODE_URL']) assert.throws(() => networkFromEnv({ ...env, [drop]: undefined }), new RegExp(drop));
  assert.throws(() => networkFromEnv({ ...env, SI_TOKENS: 'USDM=xyz' }), /SYMBOL=<64 hex>/);
});

test('blocks: each transaction with its events in ledger order, its DUST fees, and the trees after the block', async () => {
  const ix = new FakeIndexer();
  ix.onQuery = (q, v) => {
    if (!q.includes('SiBlock')) return { block: { height: 7 } };
    return {
      block: {
        height: v.height,
        hash: 'bb',
        timestamp: 1_700_000_000_000,
        zswapMerkleTreeRoot: '73' + '11'.repeat(32),
        dustCommitmentMerkleTreeRoot: '73' + '22'.repeat(32),
        dustGenerationMerkleTreeRoot: null,
        transactions: [
          { __typename: 'RegularTransaction', hash: 'aa', raw: 'ab'.repeat(500), identifiers: ['i1'], transactionResult: { status: 'PARTIAL_SUCCESS' }, zswapLedgerEvents: [{ id: 3, raw: 'z3' }, { id: 1, raw: 'z1' }], dustLedgerEvents: [{ id: 2, raw: DUST_SPEND }] },
          { __typename: 'SystemTransaction', hash: 'cc', raw: 'ab', zswapLedgerEvents: [], dustLedgerEvents: [] },
        ],
      },
    };
  };
  const c = chain(ix);
  const [b, b2] = await c.blocks(6, 0, 10);
  assert.equal(b2!.height, 7);
  assert.equal(b!.height, 6);
  assert.deepEqual(b!.txs[0], { hash: 'aa', identifiers: ['i1'], result: 'partialSuccess', events: ['z1', DUST_SPEND, 'z3'], sizeBytes: 500, dustFees: '949330988223544' });
  assert.deepEqual(b!.txs[1], { hash: 'cc', identifiers: [], result: 'success', events: [], sizeBytes: 1, dustFees: '0' });
  assert.deepEqual(b!.roots, { zswap: '11'.repeat(32), dustCommitment: '22'.repeat(32) });

  // Past the head: nothing, after waiting.
  const t = Date.now();
  assert.deepEqual(await c.blocks(8, 300), []);
  assert.ok(Date.now() - t >= 250);
  await c.close();
});

test("snapshot: the trees at the head, refused for an address with history unless told to skip it", async () => {
  const ix = new FakeIndexer();
  let history = 0;
  ix.onSubscribe = (_q, v, sink) => {
    assert.equal(v.address, ADDRESS);
    sink.next({ unshieldedTransactions: { __typename: 'UnshieldedTransactionsProgress', highestTransactionId: history } });
    if (history) sink.next({ unshieldedTransactions: { __typename: 'UnshieldedTransaction', transaction: { id: history }, createdUtxos: [], spentUtxos: [] } });
  };
  ix.onQuery = (q, v) => {
    if (q.includes('zswapEndIndex')) return { block: { height: 50, zswapEndIndex: 10, dustCommitmentEndIndex: 0, dustGenerationEndIndex: 4 } };
    const field = /\{ (\w+)\(startIndex/.exec(q)![1]!;
    return { [field]: { update: (v.e as number).toString(16).padStart(2, '0') } };
  };
  const s = await chain(ix).snapshot(OWNER);
  assert.equal(s.height, 50);
  assert.deepEqual([...s.zswap!], [9]);
  assert.equal(s.dustCommitment, null);
  assert.deepEqual([...s.dustGeneration!], [3]);

  history = 12;
  await assert.rejects(chain(ix).snapshot(OWNER), /has history on preprod but this wallet has no saved state/);
  assert.equal((await chain(ix, new FakeNode(), { skipHistory: true }).snapshot(OWNER)).height, 50);
});

test('snapshot at a height: the trees of that block, refused when the address received outputs before it', async () => {
  const ix = new FakeIndexer();
  let ctime = 1_700_000_100; // seconds
  ix.onSubscribe = (_q, _v, sink) => {
    sink.next({ unshieldedTransactions: { __typename: 'UnshieldedTransactionsProgress', highestTransactionId: 3 } });
    sink.next({ unshieldedTransactions: { __typename: 'UnshieldedTransaction', transaction: { id: 3 }, createdUtxos: [{ owner: ADDRESS, intentHash: 'ee', outputIndex: 0, tokenType: 'cd'.repeat(32), value: '1', ctime, registeredForDustGeneration: false }], spentUtxos: [] } });
  };
  ix.onQuery = (q, v) => {
    if (q.includes('SiEnds')) return { block: { height: v.height, timestamp: 1_700_000_000_000, zswapEndIndex: 4, dustCommitmentEndIndex: 0, dustGenerationEndIndex: 0 } };
    const field = /\{ (\w+)\(startIndex/.exec(q)![1]!;
    return { [field]: { update: (v.e as number).toString(16).padStart(2, '0') } };
  };
  const s = await chain(ix, new FakeNode(), { startHeight: 40 }).snapshot(OWNER);
  assert.equal(s.height, 40);
  assert.deepEqual([...s.zswap!], [3]);
  ctime = 1_699_999_990;
  await assert.rejects(chain(ix, new FakeNode(), { startHeight: 40 }).snapshot(OWNER), /received outputs before block 40/);
});

test('submit: proven transactions only, hashed as the indexer hashes them; a node refusal is a SubmitError', async () => {
  const proven = Buffer.from(vector('offer-undeployed-proven.json').txHex, 'hex');
  const erased = deserializeProven(proven).eraseProofs().serialize();
  const node = new FakeNode();
  const c = chain(new FakeIndexer(), node);
  const r = await c.submit(proven);
  assert.equal(r.txHash, createHash('sha256').update(proven).digest('hex'));
  assert.equal(r.txHash, vector('offer-undeployed-proven.json').expected.offerId);
  assert.ok(r.identifiers.length > 0);
  assert.equal(node.sent.length, 1);

  await assert.rejects(c.submit(erased), (e: SubmitError) => e.code === 'not_proven');
  node.fail = 'invalid transaction';
  await assert.rejects(c.submit(proven), (e: SubmitError) => e.code === 'rejected' && e.message === 'invalid transaction');
  assert.equal(node.sent.length, 1);
});

test('transactions: status by hash or identifier; NIGHT by address; spent nullifiers', async () => {
  const ix = new FakeIndexer();
  const H = 'a1'.repeat(32);
  const ID = '00' + 'cd'.repeat(32);
  ix.onQuery = (q, v: any) => {
    if (q.includes('SiTx')) {
      const hit = v.offset.hash === H || v.offset.identifier === ID;
      return { transactions: hit ? [{ hash: H, block: { height: 9, timestamp: 90 }, transactionResult: { status: 'SUCCESS' } }] : [] };
    }
    return { block: { height: 100 } };
  };
  ix.onSubscribe = (q, v, sink) => {
    if (q.includes('SiSpent')) {
      assert.deepEqual(v, { prefixes: ['11'.repeat(32), '22'.repeat(32)], to: 100 });
      sink.next({ shieldedNullifierTransactions: { nullifier: '22'.repeat(32) } });
      return sink.complete();
    }
    sink.next({ unshieldedTransactions: { __typename: 'UnshieldedTransactionsProgress', highestTransactionId: 1 } });
    sink.next({
      unshieldedTransactions: {
        __typename: 'UnshieldedTransaction',
        transaction: { id: 1 },
        createdUtxos: [{ owner: ADDRESS, intentHash: 'ee', outputIndex: 2, tokenType: '00'.repeat(32), value: '5000000000', ctime: 1_700_000_000, registeredForDustGeneration: false }],
        spentUtxos: [],
      },
    });
  };
  const c = chain(ix);
  assert.deepEqual(await c.tx(H), { status: 'finalized', height: 9, hash: H, result: 'success', time: 90 });
  assert.equal((await c.tx(ID)).status, 'finalized');
  assert.deepEqual(ix.queries.at(-1)!.variables, { offset: { identifier: ID } });
  assert.deepEqual(await c.tx('b2'.repeat(32)), { status: 'unknown' });
  assert.deepEqual(await c.waitForTx(['b2'.repeat(32)], 0, 1), { status: 'unknown' });

  assert.deepEqual(await c.nightUtxos(OWNER), [
    { value: 5_000_000_000n, owner: OWNER, type: '00'.repeat(32), intentHash: 'ee', outputNo: 2, ctime: new Date(1_700_000_000_000), registered: false },
  ]);
  assert.deepEqual(await c.spentNullifiers(['11'.repeat(32), '22'.repeat(32), '11'.repeat(32)]), ['22'.repeat(32)]);
  assert.deepEqual(await c.spentNullifiers([]), []);
  assert.equal(c.address(OWNER), ADDRESS);
  await c.close();
});

test('node: JSON-RPC over HTTP with the access token in a header; its reason without the request or a URL', () => {
  assert.deepEqual(nodeEndpoint('wss://rpc.example/?project_id=tok123&x=1'), { url: 'https://rpc.example/?x=1', headers: { project_id: 'tok123' } });
  assert.deepEqual(nodeEndpoint('ws://127.0.0.1:9944'), { url: 'http://127.0.0.1:9944/', headers: {} });
  assert.deepEqual(nodeEndpoint('https://rpc.example/rpc'), { url: 'https://rpc.example/rpc', headers: {} });
  // A token goes over HTTP in a header; a WebSocket URL without one stays a WebSocket (a
  // public node's HTTP front end can refuse a large body: Preview's does above about 8 kB).
  assert.deepEqual(nodeTransport('wss://rpc.example/?project_id=tok123'), { kind: 'http', url: 'https://rpc.example/', headers: { project_id: 'tok123' } });
  assert.deepEqual(nodeTransport('wss://rpc.preview.example'), { kind: 'ws', url: 'wss://rpc.preview.example/' });
  assert.deepEqual(nodeTransport('ws://127.0.0.1:9944'), { kind: 'ws', url: 'ws://127.0.0.1:9944/' });
  assert.deepEqual(nodeTransport('https://rpc.example/rpc'), { kind: 'http', url: 'https://rpc.example/rpc', headers: {} });

  const rpc = new Error('1010: Invalid Transaction: Custom error: 170\nFailed HTTP Request: {"method":"author_submitExtrinsic","params":["0x3d3a"]}');
  assert.equal(nodeMessage(rpc), '1010: Invalid Transaction: Custom error: 170');
  const wrapped = new Error('Transaction submission failed', { cause: new Error('disconnected from wss://rpc.example/?project_id=tok123: 1006') });
  assert.equal(nodeMessage(wrapped), 'Transaction submission failed: disconnected from <node> 1006');
  assert.ok(!nodeMessage(wrapped).includes('tok123'));
});

test('roots: the indexer drops zero high bytes, so a root is 32 or fewer bytes after its tag', () => {
  // Preprod's DUST commitment roots at blocks 3190271 (32 bytes) and 3190272 (31: its high
  // byte is zero), as the indexer served them.
  assert.equal(root('7356b6a6340e5e696dd620bc3d8f2d534a21c1740ce8252099b9be84ecbb410e47'), '56b6a6340e5e696dd620bc3d8f2d534a21c1740ce8252099b9be84ecbb410e47');
  assert.equal(root('6f6765ff1f224b1373c5c90fb0bec84d8310805f576d764f3d10b57797a1cd75'), '6765ff1f224b1373c5c90fb0bec84d8310805f576d764f3d10b57797a1cd7500');
  assert.equal(root(null), undefined);
});

test('far behind, blocks come 30 a query, and only those with transactions are read in full', async () => {
  const ix = new FakeIndexer();
  ix.onQuery = (query, variables) => {
    if (query.includes('b0: block(')) {
      const out: Record<string, unknown> = {};
      for (const m of query.matchAll(/b(\d+): block\(offset: \{ height: (\d+) \}\)/g)) {
        const h = Number(m[2]);
        out[`b${m[1]}`] = { height: h, hash: `h${h}`, timestamp: h * 6000, transactions: h === 510 ? [{ hash: 't510' }] : [] };
      }
      return out;
    }
    if (variables.height !== undefined) {
      const h = variables.height as number;
      return { block: { height: h, hash: `h${h}`, timestamp: h * 6000, zswapMerkleTreeRoot: null, dustCommitmentMerkleTreeRoot: null, dustGenerationMerkleTreeRoot: null, transactions: [{ __typename: 'RegularTransaction', hash: 't510', raw: 'aabb', identifiers: ['i510'], transactionResult: { status: 'SUCCESS' }, zswapLedgerEvents: [], dustLedgerEvents: [] }] } };
    }
    return { block: { height: 1000 } };
  };
  const blocks = await chain(ix).blocks(500, 0, 200);
  assert.deepEqual(blocks.map((b) => b.height), Array.from({ length: 30 }, (_, i) => 500 + i));
  assert.deepEqual(blocks.find((b) => b.height === 510)!.txs.map((t) => t.hash), ['t510']);
  assert.ok(blocks.filter((b) => b.height !== 510).every((b) => b.txs.length === 0 && b.time === b.height * 6000));
  assert.equal(ix.queries.filter((q) => q.query.includes('b0: block(')).length, 1, 'one light query for 30 blocks');
  assert.deepEqual(ix.queries.filter((q) => q.variables.height !== undefined).map((q) => q.variables.height), [510], 'only the block with a transaction in full');

  // Near the head every block is read in full, so the head's roots are checked.
  ix.queries = [];
  await chain(ix).blocks(960, 0, 200);
  assert.equal(ix.queries.filter((q) => q.query.includes('b0: block(')).length, 0);
  assert.equal(ix.queries.filter((q) => q.variables.height !== undefined).length, 41);
});
