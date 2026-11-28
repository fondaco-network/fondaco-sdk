import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NightUtxo, WalletRuntime } from '@fondaco/ledger-kit';
import type { JobDispatch, RfqRequestV2, TokenPair } from '@fondaco/protocol';
import { JobRunner, LadderPublisher, MakerSolver, serveRelay, type MakerConfig, type RelayClient, type SentQuote } from '../src/index.js';

// What a solver does when it stops, restarts or meets a failure in the background: jobs
// stop with `serveRelay().stop()`, the sponsorship cap is the maker's own, lapsed coin
// locks expire, the offers' state file is its own and written whole, and a failing ladder
// round never becomes an unhandled rejection. The relay and the wallet are stand-ins.

const USDM = 'aa'.repeat(32);
const NIGHT = '00'.repeat(32);
const pair: TokenPair = { give: { token: USDM, type: 'SHIELDED' }, want: { token: NIGHT, type: 'UNSHIELDED' } };
const tick = () => new Promise((r) => setTimeout(r, 20));

/** A stand-in for `RelayClient`: frames are emitted by hand; results and sends are recorded. */
function fakeClient(quotes: Record<string, SentQuote> = {}) {
  const handlers = new Map<string, Set<(f: any) => unknown>>();
  const results: { jobId: string; state: string }[] = [];
  const sent: any[] = [];
  const client = {
    solverId: 'test-solver',
    on(type: string, h: (f: any) => unknown) {
      const set = handlers.get(type) ?? new Set();
      set.add(h);
      handlers.set(type, set);
      return () => set.delete(h);
    },
    jobResult: (jobId: string, state: string) => void results.push({ jobId, state }),
    sendReliably: (f: unknown) => void sent.push(f),
    sentQuote: (id: string) => quotes[id],
    sentQuotesFor: () => [],
    quote: () => true,
    pushLadder: async () => ({ ok: true }),
  };
  const emit = (type: string, f: unknown) => {
    for (const h of handlers.get(type) ?? []) void h(f);
  };
  return { client: client as unknown as RelayClient, raw: client, emit, results, sent, listeners: (type: string) => handlers.get(type)?.size ?? 0 };
}

const dispatch = (jobId: string, fillId = 'fl-1', kind: JobDispatch['kind'] = 'sponsor'): JobDispatch =>
  ({ type: 'job.dispatch', jobId, kind, fillId, requestId: 'rq-1', tx: 'ab', deadline: Date.now() + 60_000 }) as unknown as JobDispatch;

test('a stopped JobRunner takes no new job, and lets go of the client', async () => {
  const f = fakeClient();
  let ran = 0;
  const runner = new JobRunner(f.client, { sponsor: async () => (ran++, { txId: 'tx' }) });
  f.emit('job.dispatch', dispatch('jb-1'));
  await tick();
  assert.equal(ran, 1);
  runner.stop();
  assert.equal(f.listeners('job.dispatch'), 0);
  assert.equal(f.listeners('welcome'), 0);
  f.emit('job.dispatch', dispatch('jb-2'));
  await tick();
  assert.equal(ran, 1, 'no job after stop');
});

test("serveRelay sponsors within the maker's own cap, and its stop() stops the jobs too", async () => {
  const req = { type: 'rfq.request', requestId: 'rq-1', pair, giveAmount: '1000000', feeDecl: { token: pair.give, protocolBps: 0, appBps: 0 } } as unknown as RfqRequestV2;
  const f = fakeClient({ 'q-1': { req, wantAmount: 40_000_000n, settlement: 'solver_offer', expiresAt: Date.now() + 60_000 } });
  const caps: bigint[] = [];
  const solver = {
    cfg: { maxSponsorDust: 5n },
    on: () => () => undefined,
    buildOffer: async () => ({ offer: 'swapoffer1x', tx: 'ab', openings: [], proveMs: 1 }),
    sponsorFees: async (_fill: string, _tx: string, cap: bigint) => (caps.push(cap), { txHash: 'tx-s', dustFee: 1n, bytes: 1 }),
  } as unknown as MakerSolver;
  const served = serveRelay(solver, f.client, { price: () => null });
  // An accept of our quote, on its terms, so the leg is ours to sponsor.
  f.emit('rfq.accept', {
    type: 'rfq.accept',
    requestId: 'rq-1',
    quoteId: 'q-1',
    fillId: 'fl-1',
    jobId: 'jb-make',
    terms: { give: { token: NIGHT, amount: '40000000', kind: 'unshielded' }, want: { token: USDM, amount: '1000000', kind: 'shielded' }, receiver: { unshielded: '5a'.repeat(32) }, fees: [], expiresAt: Date.now() + 120_000 },
  });
  await tick();
  assert.equal(f.sent[0]?.type, 'rfq.made', JSON.stringify(f.results));
  f.emit('job.dispatch', dispatch('jb-s1'));
  await tick();
  assert.deepEqual(caps, [5n], 'the cap is the maker\'s maxSponsorDust, not 10 DUST');
  served.stop();
  f.emit('job.dispatch', dispatch('jb-s2'));
  await tick();
  assert.deepEqual(caps, [5n], 'no sponsorship after stop');
});

// A MakerSolver over a stand-in wallet: enough for its state file and its inventory.
const wallet = (statePath?: string) => ({ statePath, client: {}, shielded: { balances: () => new Map() } }) as unknown as WalletRuntime;
const makerCfg = (o: Partial<MakerConfig> = {}): MakerConfig => ({ solverId: 'm', sealer: { mode: 'mock' } as unknown as MakerConfig['sealer'], reserveNight: 0n, minOfferMs: 60_000, maxSponsorDust: 1n, feeMarginBlocks: 2, ...o });

test("the offers' state is a file of its own, written whole; a file that cannot be read stops the start", () => {
  const dir = mkdtempSync(join(tmpdir(), 'maker-state-'));
  const walletFile = join(dir, 'm.wallet.json');
  assert.throws(() => new MakerSolver(wallet(walletFile), makerCfg({ offersStatePath: join(dir, '.', 'm.wallet.json') })), /the wallet's state file/);

  const offers = join(dir, 'm.offers.json');
  const m = new MakerSolver(wallet(walletFile), makerCfg({ offersStatePath: offers })); // no file yet: a first start
  m.release('nothing'); // saves
  assert.deepEqual(JSON.parse(readFileSync(offers, 'utf8')), { outstanding: [], locks: [] });
  assert.equal(existsSync(`${offers}.tmp`), false, 'the temporary file is renamed into place');

  writeFileSync(offers, '{"outstanding": [');
  assert.throws(() => new MakerSolver(wallet(walletFile), makerCfg({ offersStatePath: offers })), /is not readable .* left as it is/);
  assert.equal(readFileSync(offers, 'utf8'), '{"outstanding": [', 'the unreadable file is kept');
});

test('a coin lock past its time is released on the next block', () => {
  const m = new MakerSolver(wallet(), makerCfg());
  const inv = (m as unknown as { inventory: { refresh(u: NightUtxo[]): void; lock(u: NightUtxo, id: string, until: number): void; unlocked(): NightUtxo[] } }).inventory;
  const coin: NightUtxo = { value: 500n, owner: 'o', type: NIGHT, intentHash: 'ih', outputNo: 0, ctime: new Date(), registered: false };
  inv.refresh([coin]);
  inv.lock(coin, 'topup-1', 1_000);
  assert.equal(inv.unlocked().length, 0);
  (m as unknown as { onBlock(b: unknown): void }).onBlock({ height: 1, hash: 'h', time: 999, txs: [] });
  assert.equal(inv.unlocked().length, 0, 'still locked before its time');
  (m as unknown as { onBlock(b: unknown): void }).onBlock({ height: 2, hash: 'h', time: 1_001, txs: [] });
  assert.equal(inv.unlocked().length, 1, 'free again after it');
});

test('a ladder round that throws is logged, not an unhandled rejection; rounds never overlap', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const f = fakeClient();
    const throwing = new LadderPublisher(f.client, [pair], () => {
      throw new Error('pricing source down');
    }, 10);
    throwing.start();
    await new Promise((r) => setTimeout(r, 60));
    throwing.stop();
    assert.deepEqual(unhandled, []);

    // A push that never returns holds its round: no second round starts meanwhile.
    let rounds = 0;
    f.raw.pushLadder = () => new Promise(() => undefined);
    const stuck = new LadderPublisher(f.client, [pair], () => (rounds++, [[1n, 2n]]), 10);
    stuck.start();
    await new Promise((r) => setTimeout(r, 60));
    stuck.stop();
    assert.equal(rounds, 1);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
