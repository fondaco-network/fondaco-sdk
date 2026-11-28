#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatUnits, isKey, solverKeyFromSecret, type RfqRequestV2, type SolverKey } from '@fondaco/protocol';
import { bootstrapWallet, connectDevnet, parseLots } from './connect.js';
import { MakerSolver } from './maker.js';
import { demoPricer, formatGate, MockRelay, type Flow, type MockRelayEvent, type Side } from './mock-relay.js';
import { midBound, RefPrice, RelayClient, serveQuotes, serveRelay, webhookPricer, type Pricer } from './relay.js';

// `fondaco-solver`: the solver SDK's development commands (docs/devex.md §3).
//
//   fondaco-solver dev [--webhook URL] [--devnet URL | --no-chain] [--flow steady|burst|quiet] [--requests N]
//   fondaco-solver gate-check [--webhook URL] [--requests 50]
//   fondaco-solver relay --public-key HEX [--port 7600]
//   fondaco-solver keys [--id my-solver] [--entity my-entity] [--kind rfq]
//
// Each runs against `MockRelay` on loopback; nothing here reaches a network.

export type Out = (line: string) => void;

const USAGE = `usage:
  fondaco-solver dev [--webhook URL] [--devnet URL | --no-chain] [--flow steady|burst|quiet] [--requests N] [--interval-ms MS] [--sell]
      A solver on the SDK (serveRelay) against an in-process relay; prints each request,
      quote, accept and fill. Fills run on a devnet: --devnet URL (scripts/stack.sh's,
      http://localhost:7300), else one started in this process. --no-chain quotes only.
  fondaco-solver gate-check [--webhook URL] [--requests 50] [--interval-ms 100]
      Replays requests to a dry-run solver and prints the programme's admission checks.
  fondaco-solver relay --public-key HEX [--id ID] [--port 7600] [--flow steady] [--requests N]
      Only the relay, for a solver in another process or language: prints its URL,
      relay key and a token for the solver with that verifying key.
  fondaco-solver keys [--id ID] [--entity ENTITY] [--kind rfq|ladder]
      A new quote signing key and the registration payload for the operator.`;

const fmt = (amount: string | bigint, symbol: string) => `${formatUnits(BigInt(amount), 6)} ${symbol}`;

/** One line per relay event, for a terminal. */
export function printer(relay: MockRelay, out: Out): (e: MockRelayEvent) => void {
  const usdm = relay.pair('buy').give.token;
  const sym = (token: string) => (token === usdm ? 'USDM' : 'NIGHT');
  // Requests overlap, so every line carries its request's number.
  const reqs = new Map<string, { n: number; r: RfqRequestV2 }>();
  const fills = new Map<string, number>();
  const tag = (requestId: string | undefined) => `#${requestId ? (reqs.get(requestId)?.n ?? '?') : '?'}`.padEnd(4);
  const ftag = (fillId: string) => `#${fills.get(fillId) ?? '?'}`.padEnd(4);
  return (e) => {
    switch (e.kind) {
      case 'connected':
      case 'disconnected':
        return out(`${e.kind === 'connected' ? '+' : '-'} ${e.solverId} ${e.kind}`);
      case 'request': {
        const n = reqs.size + 1;
        reqs.set(e.request.requestId, { n, r: e.request });
        return out(`${tag(e.request.requestId)} request  ${fmt(e.request.giveAmount, sym(e.request.pair.give.token))} → ${sym(e.request.pair.want.token)} to ${e.solvers.length} solver${e.solvers.length === 1 ? '' : 's'} (${e.request.requestId})`);
      }
      case 'quote': {
        const r = reqs.get(e.requestId)?.r;
        return out(`${tag(e.requestId)} quote    ${e.solverId}: ${fmt(e.wantAmount, r ? sym(r.pair.want.token) : '')} by ${e.settlement}, ${e.ms} ms`);
      }
      case 'refused':
        return out(`${tag(e.requestId)} REFUSED  ${e.solverId}: ${e.reason}`);
      case 'closed':
        return out(`${tag(e.requestId)} ${e.best ? `best     ${e.best.solverId}${e.dryRun ? ' (dry run: would have won; not accepted)' : ''}` : 'no quote'}`);
      case 'accept':
        fills.set(e.fillId, reqs.get(e.requestId)?.n ?? 0);
        return out(`${ftag(e.fillId)} accept   ${e.fillId} → ${e.solverId}`);
      case 'made':
        return out(`${ftag(e.fillId)} leg      ${e.proveMs !== undefined ? `proved in ${e.proveMs} ms` : 'received'} (${e.checked})`);
      case 'job':
        return out(`${ftag(e.fillId)} job      ${e.job} ${e.state}${e.error ? `: ${e.error.message}` : ''}`);
      case 'fill':
        return out(`${ftag(e.fill.fillId)} ${e.fill.state.toUpperCase().padEnd(8)} ${e.fill.fillId}${e.fill.txId ? ` tx ${e.fill.txId.slice(0, 16)}…` : ''}${e.fill.error ? `: ${e.fill.error.message}` : ''}`);
      case 'ladder':
        return out(`     ladder   ${e.solverId} ${e.ok ? 'ok' : `refused: ${e.reason}`}`);
    }
  };
}

/** The pricer a command runs: the demo one on the relay's mid, or a webhook bounded by the mid. */
function pricer(relay: MockRelay, ref: RefPrice, webhook: string | undefined, available: (token: string) => bigint): Pricer {
  const tokens = { usdm: relay.pair('buy').give.token, night: relay.pair('buy').want.token };
  if (!webhook) return demoPricer(() => (ref.fresh() ? ref.mid : null), tokens);
  // The webhook answers; the SDK signs no more than the mid plus 2 % (and what we hold).
  return webhookPricer(webhook, { bound: midBound(ref, tokens, { toleranceBps: 200, available }), timeoutMs: 250 });
}

export interface KeysResult {
  secret: string;
  verifyingKey: string;
  registration: { id: string; entityId: string; name: string; kind: string; publicKeys: string[] };
}

/** `fondaco-solver keys`: a quote key from 32 random bytes and the operator's registration payload. */
export function keys(o: { id?: string; entity?: string; kind?: string } = {}, out: Out = console.log): KeysResult {
  const secret = randomBytes(32).toString('hex');
  const key = solverKeyFromSecret(secret);
  const id = o.id ?? 'my-solver';
  // The fields of `POST /api/v2/admin/solvers`: the relay issues the bearer token (and
  // stores only its hash), so the payload carries none.
  const registration = { id, entityId: o.entity ?? 'my-entity', name: id, kind: o.kind ?? 'rfq', publicKeys: [key.verifyingKey] };
  out('Quote signing key. Keep the secret where the solver runs; it signs every quote and ladder:');
  out(`  SOLVER_KEY_SECRET=${secret}`);
  out(`  verifying key: ${key.verifyingKey}`);
  out('');
  out('Registration payload: send it to the operator with your KYB documents. The operator');
  out('registers it (POST /api/v2/admin/solvers) and hands you the bearer token the relay issues.');
  out('The solver starts in dry run.');
  out(JSON.stringify(registration, null, 2));
  return { secret, verifyingKey: key.verifyingKey, registration };
}

/**
 * `fondaco-solver gate-check`: a dry-run solver (quotes only: dry-run quotes never win, so it
 * needs no chain) against `requests` requests, then the admission checks.
 */
export async function gateCheck(o: { webhook?: string; requests?: number; intervalMs?: number; key?: SolverKey; quiet?: boolean } = {}, out: Out = console.log) {
  const relay = new MockRelay({ dryRun: true });
  const key = o.key ?? solverKeyFromSecret(randomBytes(32).toString('hex'));
  const token = relay.register({ solverId: 'gate-check', key });
  await relay.start();
  const ref = new RefPrice(relay.url, 1_000);
  const client = new RelayClient({ url: relay.url, token, solverId: 'gate-check', key, log: () => undefined });
  try {
    await ref.start();
    await client.connect();
    serveQuotes(client, { price: pricer(relay, ref, o.webhook, () => 10n ** 30n) });
    if (!o.quiet) relay.on(printer(relay, out));
    const n = o.requests ?? 50;
    out(`Replaying ${n} requests to a solver in dry run${o.webhook ? `, priced by ${o.webhook}` : ' (demo pricer)'}…`);
    await relay.run({ flow: 'steady', requests: n, intervalMs: o.intervalMs ?? 100, sides: ['buy', 'sell'] });
    const report = relay.gate('gate-check');
    out('');
    out(formatGate(report));
    return report;
  } finally {
    ref.stop();
    client.close();
    await relay.stop();
  }
}

/** An in-process devnet (`@fondaco/devnet`), imported only when one is started. */
async function startDevnet(out: Out): Promise<{ url: string; stop(): Promise<void> }> {
  out('Starting an in-process devnet (the ledger WASM, mock proofs)…');
  const { startDevnet: start, defaultDevnetOptions } = await import('@fondaco/devnet');
  return start({ ...defaultDevnetOptions({}), port: 0, blockTimeMs: 500, celestiaBlockMs: 2_000 });
}

/**
 * `fondaco-solver dev`: a solver on the SDK against `MockRelay`. With a chain (a devnet) it is
 * the whole `serveRelay` solver: legs built and proven (mock proofs), checked and balanced
 * by the relay's demo user, sponsored and settled. With `noChain` it only quotes.
 */
export async function dev(
  o: { webhook?: string; devnet?: string; noChain?: boolean; flow?: Flow; requests?: number; intervalMs?: number; sides?: Side[]; out?: Out; lots?: string } = {},
): Promise<{ relay: MockRelay; stats: ReturnType<MockRelay['solverStats']> }> {
  const out = o.out ?? console.log;
  const key = solverKeyFromSecret(createHash('sha256').update('si:quote-key:dev-solver').digest('hex'));
  let devnet: { url: string; stop(): Promise<void> } | undefined;
  const cleanup: (() => unknown)[] = [];
  try {
    const devnetUrl = o.noChain ? undefined : (o.devnet ?? (devnet = await startDevnet(out)).url);
    const relay = new MockRelay({ dryRun: !devnetUrl, ...(devnetUrl ? { chain: { devnetUrl } } : {}) });
    const token = relay.register({ solverId: 'dev-solver', key });
    await relay.start();
    cleanup.push(() => relay.stop());
    out(`Mock relay at ${relay.url} (relay key ${relay.relayPublicKey.slice(0, 16)}…)${devnetUrl ? `, fills on ${devnetUrl}` : ', quotes only (dry run, no chain)'}`);
    const ref = new RefPrice(relay.url, 1_000);
    await ref.start();
    cleanup.push(() => ref.stop());
    const client = new RelayClient({ url: relay.url, token, solverId: 'dev-solver', key, log: () => undefined });
    cleanup.push(() => client.close());
    relay.on(printer(relay, out));
    if (devnetUrl) {
      out('Bootstrapping the solver wallet: NIGHT from the faucet, DUST, offer-sized lots…');
      const conn = await connectDevnet({ url: devnetUrl, seed: new Uint8Array(createHash('sha256').update(`si:dev-solver:${Date.now()}`).digest()), prover: 'mock' });
      const solver = new MakerSolver(conn.wallet, { solverId: 'dev-solver', sealer: conn.sealer, reserveNight: 900_000n * 1_000_000n, minOfferMs: 60_000, maxSponsorDust: 10n ** 16n, feeMarginBlocks: 2 });
      await solver.start();
      cleanup.push(() => solver.stop());
      await bootstrapWallet(solver, conn, { night: 1_000_000n * 1_000_000n, lots: parseLots(o.lots ?? '500x20') });
      await client.connect();
      const available = (token: string) => (token === relay.pair('buy').want.token ? BigInt(solver.snapshot().night.available) : 0n);
      serveRelay(solver, client, { price: pricer(relay, ref, o.webhook, available) });
    } else {
      await client.connect();
      serveQuotes(client, { price: pricer(relay, ref, o.webhook, () => 10n ** 30n) });
    }
    const run = await relay.run({ flow: o.flow ?? 'steady', requests: o.requests ?? 10, intervalMs: o.intervalMs, sides: o.sides ?? ['buy'] });
    const stats = relay.solverStats('dev-solver');
    if (run.outcomes.some((x) => /insufficient DUST|double-spend/.test(x.fill?.error?.message ?? '')))
      out("\nSome fills faded on DUST: a sponsorship spends the wallet's DUST and its change is spendable only once that fill lands, so one wallet sponsors about one fill per block. Space the requests (--flow steady), or let the wallet pay through more DUST-registered NIGHT coins.");
    out('');
    out(`dev-solver: ${stats.quotes}/${stats.requests} quoted (p50 ${stats.p50Ms} ms, p95 ${stats.p95Ms} ms), ${stats.accepted} accepted, ${stats.finalized} finalized, ${stats.delivered} delivered, ${stats.fades} fades, ${stats.failed} failed${stats.badSignatures ? `, ${stats.badSignatures} bad signatures` : ''}`);
    return { relay, stats };
  } finally {
    for (const c of cleanup.reverse()) await c();
    await devnet?.stop();
  }
}

/** `fondaco-solver relay`: the mock relay alone, for a solver in another process. */
export async function relayOnly(o: { port?: number; publicKey: string; id?: string; flow?: Flow; requests?: number; out?: Out }): Promise<MockRelay> {
  const out = o.out ?? console.log;
  const id = o.id ?? 'my-solver';
  const relay = new MockRelay({ port: o.port ?? 7600, dryRun: true });
  // Like the operator, the relay holds only the verifying key (`fondaco-solver keys` prints it).
  const token = relay.register({ solverId: id, publicKeys: [o.publicKey] });
  await relay.start();
  relay.on(printer(relay, out));
  out(`Mock relay (dry run) at ${relay.url}. Point your solver at it with:`);
  out(`  RELAY_URL=${relay.url}`);
  out(`  RELAY_PUBLIC_KEY=${relay.relayPublicKey}`);
  out(`  SOLVER_ID=${id}`);
  out(`  SOLVER_TOKEN=${token}`);
  out(`The flow starts when ${id} connects.`);
  await relay.connected(id, 3_600_000);
  await relay.run({ flow: o.flow ?? 'steady', requests: o.requests ?? 50 });
  out('');
  out(formatGate(relay.gate(id)));
  return relay;
}

export async function main(argv: string[], out: Out = console.log): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values: v } = parseArgs({
    args: rest,
    options: {
      webhook: { type: 'string' },
      devnet: { type: 'string' },
      'no-chain': { type: 'boolean' },
      flow: { type: 'string' },
      requests: { type: 'string' },
      'interval-ms': { type: 'string' },
      sell: { type: 'boolean' },
      lots: { type: 'string' },
      port: { type: 'string' },
      'public-key': { type: 'string' },
      id: { type: 'string' },
      entity: { type: 'string' },
      kind: { type: 'string' },
    },
    strict: true,
  });
  const int = (s: string | undefined, name: string) => {
    if (s === undefined) return undefined;
    if (!/^[0-9]{1,7}$/.test(s)) throw new Error(`--${name} is a whole number`);
    return Number(s);
  };
  const flow = v.flow as Flow | undefined;
  if (flow !== undefined && !['steady', 'burst', 'quiet'].includes(flow as string)) throw new Error('--flow is steady, burst or quiet');
  switch (cmd) {
    case 'keys':
      keys({ id: v.id, entity: v.entity, kind: v.kind }, out);
      return 0;
    case 'gate-check':
      return (await gateCheck({ webhook: v.webhook, requests: int(v.requests, 'requests'), intervalMs: int(v['interval-ms'], 'interval-ms') }, out)).ok ? 0 : 1;
    case 'dev':
      await dev({ webhook: v.webhook, devnet: v.devnet, noChain: v['no-chain'], flow, requests: int(v.requests, 'requests'), intervalMs: int(v['interval-ms'], 'interval-ms'), sides: v.sell ? ['buy', 'sell'] : ['buy'], lots: v.lots, out });
      return 0;
    case 'relay':
      if (!v['public-key'] || !isKey(v['public-key'])) throw new Error('--public-key is your quote verifying key (hex; fondaco-solver keys prints one)');
      await (await relayOnly({ port: int(v.port, 'port'), publicKey: v['public-key'], id: v.id, flow, requests: int(v.requests, 'requests'), out })).stop();
      return 0;
    default:
      out(USAGE);
      return cmd === undefined || cmd === 'help' || cmd === '--help' ? 0 : 2;
  }
}

// Run when executed (also through the `fondaco-solver` link npm makes in node_modules/.bin).
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`fondaco-solver: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
