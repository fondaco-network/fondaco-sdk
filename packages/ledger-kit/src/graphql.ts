import { createClient, type Client } from 'graphql-ws';

/** What the chain view needs of a Midnight indexer: GraphQL queries and subscriptions. */
export interface Indexer {
  query<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
  /** Streams `data` of each event to `next`; returns a function that ends the subscription. */
  subscribe<T>(query: string, variables: Record<string, unknown>, sink: Sink<T>): () => void;
  close(): Promise<void>;
}

export interface Sink<T> {
  next(data: T): void;
  error(e: Error): void;
  complete(): void;
}

export class IndexerError extends Error {
  override name = 'IndexerError';
}

/** Answers that say the indexer failed to serve the query, not that the query is wrong. */
const TRANSIENT = new Set([500, 502, 503, 504]);

/**
 * The indexer's GraphQL API over HTTP and WebSocket (graphql-ws). The URLs carry any
 * access token (Blockfrost: `?project_id=`), so they never appear in errors or logs.
 *
 * A rate-limited query (HTTP 429: Blockfrost allows a burst, then a steady rate) pauses
 * every query of this client for the `Retry-After` the indexer gives, or 1, 2, 4… s, and
 * is tried again, `retries` times at most. A project over its usage limit (HTTP 402:
 * Blockfrost's daily quota) is not retried: the query fails and every query of this client
 * waits `overLimitPauseMs` before the next try, since a project that keeps asking after a
 * 402 can be banned.
 *
 * A query the indexer fails to serve (HTTP 500, 502, 503 or 504: a public indexer's front
 * end answers 502 now and then) or that does not reach it (no connection, no answer in
 * `timeoutMs`) is tried again after `retryBaseMs`, twice that, … up to 16 times it,
 * `retries` times at most. Queries are reads, so a second try changes nothing; only that
 * query waits. Past the retries it fails, as before.
 */
export class GraphqlIndexer implements Indexer {
  private ws?: Client;
  private pausedUntil = 0;

  constructor(
    private readonly httpUrl: string,
    private readonly wsUrl: string,
    private readonly timeoutMs = 15_000,
    private readonly retries = 5,
    private readonly overLimitPauseMs = 300_000,
    private readonly retryBaseMs = 1_000,
  ) {}

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      const pause = this.pausedUntil - Date.now();
      if (pause > 0) await new Promise((r) => setTimeout(r, pause));
      try {
        res = await fetch(this.httpUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (attempt >= this.retries) throw new IndexerError(`indexer unreachable: ${(e as Error).name}`);
        await new Promise((r) => setTimeout(r, this.retryBaseMs * 2 ** Math.min(attempt, 4)));
        continue;
      }
      if (res.status === 402) {
        await res.body?.cancel();
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + this.overLimitPauseMs);
        throw new IndexerError(`indexer: HTTP 402, the access token is over its usage limit; queries wait ${Math.round(this.overLimitPauseMs / 1000)} s`);
      }
      if (TRANSIENT.has(res.status) && attempt < this.retries) {
        await res.body?.cancel();
        await new Promise((r) => setTimeout(r, this.retryBaseMs * 2 ** Math.min(attempt, 4)));
        continue;
      }
      if (res.status !== 429 || attempt >= this.retries) break;
      await res.body?.cancel();
      const after = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 1000 * 2 ** Math.min(attempt, 4);
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
    }
    const body = (await res.json().catch(() => null)) as { data?: T; errors?: { message: string }[] } | null;
    if (body?.errors?.length) throw new IndexerError(`indexer: ${body.errors.map((e) => e.message).join('; ').slice(0, 300)}`);
    if (!res.ok || !body?.data) throw new IndexerError(`indexer: HTTP ${res.status}`);
    return body.data;
  }

  subscribe<T>(query: string, variables: Record<string, unknown>, sink: Sink<T>): () => void {
    this.ws ??= createClient({ url: this.wsUrl, webSocketImpl: WebSocket, lazy: true, retryAttempts: 5 });
    return this.ws.subscribe<T>(
      { query, variables },
      {
        next: (m) => {
          if (m.errors?.length) sink.error(new IndexerError(`indexer: ${m.errors.map((e) => e.message).join('; ').slice(0, 300)}`));
          else if (m.data) sink.next(m.data as T);
        },
        error: (e) => sink.error(new IndexerError(`indexer subscription: ${e instanceof Error ? e.message : 'connection closed'}`)),
        complete: () => sink.complete(),
      },
    );
  }

  async close(): Promise<void> {
    await this.ws?.dispose();
  }
}
