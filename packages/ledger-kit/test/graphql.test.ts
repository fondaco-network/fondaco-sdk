import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { GraphqlIndexer, IndexerError } from '../src/graphql.js';

// The indexer client against a local server that rate-limits like Blockfrost: a 429 pauses
// every query of the client, then the query is tried again.

async function serve(answer: (n: number) => { status: number; headers?: Record<string, string> }): Promise<{ url: string; times: number[]; server: Server }> {
  const times: number[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const a = answer(times.length);
      times.push(Date.now());
      res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
      res.end(JSON.stringify(a.status === 200 ? { data: { block: { height: times.length } } } : { message: 'Too Many Requests' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, times, server };
}

test('a rate-limited query waits for Retry-After, and the queries beside it wait too', async (t) => {
  const s = await serve((n) => (n === 0 ? { status: 429, headers: { 'retry-after': '1' } } : { status: 200 }));
  t.after(() => s.server.close());
  const ix = new GraphqlIndexer(s.url, 'ws://unused');
  const t0 = Date.now();
  const first = ix.query<{ block: { height: number } }>('{ block { height } }');
  await new Promise((r) => setTimeout(r, 100));
  const beside = ix.query<{ block: { height: number } }>('{ block { height } }');
  // Both wait out the one pause, so either may reach the server first.
  const heights = [(await first).block.height, (await beside).block.height].sort();
  assert.deepEqual(heights, [2, 3]);
  assert.equal(s.times.length, 3);
  assert.ok(s.times.slice(1).every((t) => t - t0 >= 950), 'the retry and the query beside it waited for Retry-After');
});

test('without Retry-After it backs off 1, 2… s, and gives up after `retries`', async (t) => {
  const s = await serve(() => ({ status: 429 }));
  t.after(() => s.server.close());
  const ix = new GraphqlIndexer(s.url, 'ws://unused', 5_000, 1);
  const t0 = Date.now();
  await assert.rejects(ix.query('{ block { height } }'), (e: IndexerError) => e instanceof IndexerError && e.message === 'indexer: HTTP 429');
  assert.equal(s.times.length, 2);
  assert.ok(s.times[1]! - t0 >= 950);
});

test('over the usage limit (HTTP 402) the query fails at once, and the queries after it wait', async (t) => {
  const s = await serve((n) => (n === 0 ? { status: 402 } : { status: 200 }));
  t.after(() => s.server.close());
  const ix = new GraphqlIndexer(s.url, 'ws://unused', 5_000, 5, 500);
  const t0 = Date.now();
  await assert.rejects(ix.query('{ block { height } }'), (e: IndexerError) => e instanceof IndexerError && /HTTP 402/.test(e.message));
  assert.equal(s.times.length, 1, 'not retried');
  assert.equal((await ix.query<{ block: { height: number } }>('{ block { height } }')).block.height, 2);
  assert.ok(s.times[1]! - t0 >= 450, 'the next query waited out the pause');
});

test('a query the indexer fails to serve (HTTP 502) is tried again, and succeeds when the indexer does', async (t) => {
  const s = await serve((n) => (n < 2 ? { status: 502 } : { status: 200 }));
  t.after(() => s.server.close());
  const ix = new GraphqlIndexer(s.url, 'ws://unused', 5_000, 5, 300_000, 40);
  const t0 = Date.now();
  assert.equal((await ix.query<{ block: { height: number } }>('{ block { height } }')).block.height, 3);
  assert.equal(s.times.length, 3);
  assert.ok(s.times[2]! - t0 >= 110, 'it waited 40 ms, then 80 ms');
});

test('past the retries a failing indexer is an error, naming the status', async (t) => {
  for (const status of [500, 502, 503, 504]) {
    const s = await serve(() => ({ status }));
    t.after(() => s.server.close());
    const ix = new GraphqlIndexer(s.url, 'ws://unused', 5_000, 2, 300_000, 10);
    await assert.rejects(ix.query('{ block { height } }'), (e: IndexerError) => e instanceof IndexerError && e.message === `indexer: HTTP ${status}`);
    assert.equal(s.times.length, 3, 'the query and two retries');
  }
});

test('a query that is wrong (HTTP 400) is not tried again', async (t) => {
  const s = await serve(() => ({ status: 400 }));
  t.after(() => s.server.close());
  const ix = new GraphqlIndexer(s.url, 'ws://unused', 5_000, 5, 300_000, 10);
  await assert.rejects(ix.query('{ block { height } }'), (e: IndexerError) => e instanceof IndexerError && e.message === 'indexer: HTTP 400');
  assert.equal(s.times.length, 1);
});

test('an indexer that cannot be reached is tried again, then an error', async (t) => {
  // A server that is closed again: its port refuses connections.
  const s = await serve(() => ({ status: 200 }));
  await new Promise<void>((r) => s.server.close(() => r()));
  const ix = new GraphqlIndexer(s.url, 'ws://unused', 2_000, 2, 300_000, 30);
  const t0 = Date.now();
  await assert.rejects(ix.query('{ block { height } }'), (e: IndexerError) => e instanceof IndexerError && /^indexer unreachable/.test(e.message));
  assert.ok(Date.now() - t0 >= 85, 'it waited 30 ms, then 60 ms, before giving up');
});

