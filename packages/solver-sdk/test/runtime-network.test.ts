import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { defaultDevnetOptions, startDevnet } from '@fondaco/devnet';
import { deserializeErased, DevnetClient, ErasingSealer, L, NoNightError, payUnshielded, unhex as fromHex, splitNight, StateDivergedError, submittable, swapTokens, TimeToDismissError, unhex, WalletRuntime, type ChainClient, type SealedTx, type Sealer } from '@fondaco/ledger-kit';
import { MakerSolver, NightInventory } from '../src/index.js';

// The wallet runtime's network behaviour, on the devnet: saved state, a start from a
// snapshot, NIGHT that must be sent rather than claimed, a state that disagrees with the
// chain's roots, the time DUST spends declare, and splits a node would refuse.

const seed = (label: string) => new Uint8Array(createHash('sha256').update(label).digest());
let devnet: Awaited<ReturnType<typeof startDevnet>>;
let client: DevnetClient;
const dir = mkdtempSync(join(tmpdir(), 'si-runtime-'));

before(async () => {
  devnet = await startDevnet({ ...defaultDevnetOptions({}), port: 0, blockTimeMs: 100, celestiaBlockMs: 1000 });
  client = new DevnetClient(devnet.url);
});

after(async () => {
  await devnet?.stop();
});

/** The devnet behind a network's interface: no faucet, and whatever `over` replaces. */
const asNetwork = (over: Partial<ChainClient> = {}): ChainClient => ({
  proofs: client.proofs,
  status: () => client.status(),
  blocks: (from, waitMs, limit) => client.blocks(from, waitMs, limit),
  submit: (tx) => client.submit(tx),
  tx: (id) => client.tx(id),
  waitForTx: (ids, ms, poll) => client.waitForTx(ids, ms, poll),
  spentNullifiers: (n) => client.spentNullifiers(n),
  nightUtxos: (a) => client.nightUtxos(a),
  ...over,
});

test('saved state: a restarted wallet resumes where it stopped, and refuses another seed or network', async () => {
  const statePath = join(dir, 'w.json');
  const w = await WalletRuntime.create(client, seed('rt-saved'), { statePath });
  await w.ensureDust();
  await client.faucetShielded({ ...w.shielded.recipient, token: swapTokens().USDM.raw });
  await w.waitForHeight(await w.chainHeight());
  w.stop();
  const saved = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(saved.cursor, w.cursor);

  const again = await WalletRuntime.create(client, seed('rt-saved'), { statePath });
  assert.equal(again.cursor, w.cursor);
  assert.equal(again.dust.balance(new Date(0)), w.dust.balance(new Date(0)));
  assert.deepEqual(again.shielded.balances(), w.shielded.balances());
  await again.sync(0);

  await assert.rejects(WalletRuntime.create(client, seed('rt-other'), { statePath }), /state of another wallet/);
  writeFileSync(statePath, JSON.stringify({ ...saved, networkId: 'preprod' }));
  await assert.rejects(WalletRuntime.create(client, seed('rt-saved'), { statePath }), /wallet state for preprod/);
});

test('a network wallet starts at the snapshot, and its NIGHT has to be sent to it', async () => {
  const statePath = join(dir, 'fresh.json');
  const head = await client.status();
  let asked = '';
  const net = asNetwork({
    snapshot: async (address) => ((asked = address), { height: head.height, zswap: null, dustCommitment: null, dustGeneration: null }),
  });
  const w = await WalletRuntime.create(net, seed('rt-fresh'), { statePath });
  assert.equal(asked, w.dust.address);
  assert.equal(w.cursor, head.height + 1);
  assert.ok(existsSync(statePath), 'saved at once: a lost state cannot be rebuilt from a later snapshot');
  await assert.rejects(w.ensureDust(), (e: NoNightError) => e instanceof NoNightError && e.address === w.dust.address);
});

test('a wallet whose trees disagree with the chain stops at that block, and undoes it', async () => {
  // Shielded outputs on chain, so a replaying wallet's Zswap tree has a root to compare.
  const maker = await WalletRuntime.create(client, seed('rt-maker'));
  await client.faucetShielded({ ...maker.shielded.recipient, token: swapTokens().USDM.raw });
  await maker.waitForHeight(await maker.chainHeight());

  const net = asNetwork({ blocks: async (from, waitMs, limit) => (await client.blocks(from, waitMs, limit)).map((b) => ({ ...b, roots: { zswap: 'ff'.repeat(32) } })) });
  const w = await WalletRuntime.create(net, seed('rt-diverged'));
  const before = { shielded: w.shielded.state, dust: w.dust.state, cursor: w.cursor };
  await assert.rejects(w.sync(0), (e: StateDivergedError) => e instanceof StateDivergedError && e.tree === 'zswap' && e.height >= 0);
  // The failing block is undone: the state is still that of the cursor, which a save keeps.
  assert.deepEqual({ shielded: w.shielded.state, dust: w.dust.state, cursor: w.cursor }, before);
});

test('a network takes proven transactions only', async () => {
  const w = await WalletRuntime.create(client, seed('rt-seal'));
  const sealed = await new ErasingSealer().seal(w.dust.buildRegistration(w.networkId, [{ value: 1n, owner: w.dust.address, type: '00'.repeat(32), intentHash: '00'.repeat(32), outputNo: 0, ctime: new Date(0), registered: false }], w.params));
  assert.throws(() => submittable(sealed, 'erased', 'proven'), /proven transactions only/);
  assert.ok(submittable(sealed, 'erased', 'erased').length > 0);
});

test('DUST spends declare the last block the wallet applied, not the clock', async () => {
  const w = await WalletRuntime.create(client, seed('rt-time'));
  assert.equal(w.dustTime(new Date(1_700_000_000_500)).getTime(), 1_700_000_000_000, 'before any block: the clock, in whole seconds');
  await w.sync(0);
  assert.ok(w.lastBlock);
  assert.equal(w.dustTime(new Date(0)).getTime(), Math.floor(w.lastBlock.time / 1000) * 1000);
});

test('a wallet without DUST registers its largest NIGHT UTXO alone; its others, lots among them, stay as they are', async () => {
  const STAR = 1_000_000n;
  const a = await WalletRuntime.create(client, seed('rt-reg-a'));
  await a.ensureDust();
  // Unregistered UTXOs, as a fork that cleared the registrations leaves a wallet's.
  const b = await WalletRuntime.create(asNetwork(), seed('rt-reg-b'));
  const plan = { networkId: a.networkId, params: a.params, dust: a.dust, sealer: new ErasingSealer(), ttl: new Date(Date.now() + 600_000), now: a.dustTime(), feeMarginBlocks: 2 };
  const sizes = [300_000n * STAR, 400_000n * STAR, 200n * STAR];
  const paid = payUnshielded({ ...plan, keys: a.dust, utxos: await a.nightUtxos(), payments: sizes.map((value) => ({ value, to: b.dust.address })) });
  const { txHash } = await client.submit(submittable(await plan.sealer.seal(paid.own), 'erased'));
  assert.equal((await client.waitForTx([txHash], 30_000)).status, 'finalized');

  await b.ensureDust();
  const utxos = await b.nightUtxos();
  assert.deepEqual(utxos.filter((u) => u.registered).map((u) => u.value), [400_000n * STAR]);
  assert.deepEqual(utxos.filter((u) => !u.registered).map((u) => u.value).sort((x, y) => (x < y ? -1 : 1)), [200n * STAR, 300_000n * STAR]);
  assert.ok(b.dust.state.utxos.length > 0);
});

test('a split too slow to check for its size (a node refuses it) is cut to fewer lots', async () => {
  const STAR = 1_000_000n;
  const preprod = L.LedgerParameters.deserialize(unhex(JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/preprod-ledger-params.json', import.meta.url), 'utf8')).paramsHex));
  const w = await WalletRuntime.create(client, seed('rt-split'));
  await w.ensureDust();
  // Submitted proof-erased (the devnet) and priced as proven (mock proofs), with the time to
  // check it taken under Preprod's cost model, not the devnet's.
  const asPreprod = (tx: SealedTx): SealedTx =>
    new Proxy(tx, { get: (t, k) => (k === 'cost' ? (p: unknown, enforce?: boolean) => t.cost(enforce ? preprod : (p as typeof preprod), enforce) : typeof (t as any)[k] === 'function' ? (t as any)[k].bind(t) : (t as any)[k]) });
  const sealer: Sealer = { mode: 'erased', device: 'none', seal: async (tx) => tx.eraseProofs() as unknown as SealedTx, probe: (tx) => asPreprod(tx.mockProve() as SealedTx) };

  // One input, the reserve, two lots and the change: four unshielded outputs take Preprod's
  // nodes longer to check than their size allows. Three outputs fit.
  const plan = { networkId: w.networkId, params: w.params, dust: w.dust, sealer, ttl: new Date(Date.now() + 600_000), now: w.dustTime(), feeMarginBlocks: 2 };
  const utxos = await w.nightUtxos();
  const cp = w.checkpoint();
  assert.throws(() => splitNight({ ...plan, keys: w.dust, utxos, sizes: [900_000n * STAR, 200n * STAR, 200n * STAR] }), TimeToDismissError);
  w.dust.state = cp.dust;
  splitNight({ ...plan, keys: w.dust, utxos, sizes: [900_000n * STAR, 200n * STAR] });
  w.dust.state = cp.dust;

  const solver = new MakerSolver(w, { solverId: 'rt-split', sealer, reserveNight: 900_000n * STAR, minOfferMs: 60_000, maxSponsorDust: 10n ** 16n, feeMarginBlocks: 2 });
  const { txHashes } = await solver.prepareLots([200n * STAR, 200n * STAR], { fromReserve: true });
  assert.equal(txHashes.length, 2, 'the reserve and one lot, then the second lot');
  const values = (await w.nightUtxos()).map((u) => u.value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(values.slice(0, 2), [200n * STAR, 200n * STAR]);
  assert.ok(values.includes(900_000n * STAR));
  assert.equal(values.reduce((a, b) => a + b, 0n), 1_000_000n * STAR);
});

test('NIGHT is the NIGHT among a wallet\'s unshielded outputs; payments go to another wallet', async () => {
  const STAR = 1_000_000n;
  const a = await WalletRuntime.create(client, seed('rt-pay-a'));
  await a.ensureDust();
  const b = await WalletRuntime.create(client, seed('rt-pay-b'));
  const plan = { networkId: a.networkId, params: a.params, dust: a.dust, sealer: new ErasingSealer(), ttl: new Date(Date.now() + 600_000), now: a.dustTime(), feeMarginBlocks: 2 };
  const paid = payUnshielded({ ...plan, keys: a.dust, utxos: await a.nightUtxos(), payments: [{ value: 1_000n * STAR, to: b.dust.address }] });
  const { txHash } = await client.submit(submittable(await plan.sealer.seal(paid.own), 'erased'));
  const st = await client.waitForTx([txHash], 30_000);
  assert.equal(st.status, 'finalized');
  assert.deepEqual((await b.nightUtxos()).map((u) => u.value), [1_000n * STAR]);
  assert.equal((await a.nightUtxos()).reduce((s, u) => s + u.value, 0n), 999_000n * STAR);

  // A network wallet may own other unshielded tokens (tSIT): they are not NIGHT.
  const TSIT = 'cd'.repeat(32);
  const other = { value: 5n, owner: b.dust.address, type: TSIT, intentHash: 'ab'.repeat(32), outputNo: 0, ctime: new Date(0), registered: false };
  const net = asNetwork({ nightUtxos: async (addr) => [...(await client.nightUtxos(addr)), other] });
  const b2 = await WalletRuntime.create(net, seed('rt-pay-b'));
  assert.deepEqual((await b2.nightUtxos()).map((u) => u.type), [L.nativeToken().raw]);
  assert.deepEqual((await b2.unshieldedUtxos(TSIT)).map((u) => u.value), [5n]);
  assert.equal((await b2.unshieldedUtxos()).length, 2);
});

test('a maker giving another unshielded token (tSIT): its lots are that token, with no reserve', async () => {
  const STAR = 1_000_000n;
  const TSIT = 'cd'.repeat(32);
  // Inventories: NIGHT keeps its largest coin as the DUST reserve, another token none.
  const coin = (value: bigint, n: number) => ({ value, owner: 'aa'.repeat(32), type: TSIT, intentHash: n.toString(16).padStart(64, '0'), outputNo: 0, ctime: new Date(0), registered: false });
  const night = new NightInventory(100n);
  night.refresh([coin(500n, 1), coin(200n, 2)]);
  assert.deepEqual(night.lots().map((u) => u.value), [200n]);
  const other = new NightInventory(null);
  other.refresh([coin(500n, 1), coin(200n, 2)]);
  assert.deepEqual(other.lots().map((u) => u.value), [500n, 200n]);
  assert.equal(other.snapshot().reserve, 0n);

  const w = await WalletRuntime.create(client, seed('rt-tsit-maker'));
  const lot = { ...coin(1_000n * STAR, 3), owner: w.dust.address };
  const net = asNetwork({ nightUtxos: async (a) => [...(await client.nightUtxos(a)), lot] });
  const w2 = await WalletRuntime.create(net, seed('rt-tsit-maker'));
  const solver = new MakerSolver(w2, { solverId: 'rt-tsit', sealer: new ErasingSealer(), giveToken: TSIT, reserveNight: 1_000n * STAR, minOfferMs: 60_000, maxSponsorDust: 10n ** 16n, feeMarginBlocks: 2 });
  await solver.refreshInventory();
  assert.deepEqual(solver.inventory.snapshot(), { total: 1_000n * STAR, reserve: 0n, available: 1_000n * STAR, locked: 0n, utxos: 1, lots: 1, reserveShort: false });
  const usdm = swapTokens().USDM.raw;
  const terms = (give: string) => ({ swapId: `tsit-${give.slice(0, 4)}`, give: { token: give, amount: (300n * STAR).toString() }, want: { token: usdm, amount: (300n * STAR).toString() }, fees: [], giveTo: 'bb'.repeat(32), expiresAt: Date.now() + 120_000 });
  const made = await solver.buildMakerOffer(terms(TSIT));
  const outs = [...deserializeErased(fromHex(made.tx)).intents!.values()].flatMap((it) => it.guaranteedUnshieldedOffer?.outputs ?? []);
  assert.deepEqual(outs.map((o) => [o.owner, o.type, o.value]), [['bb'.repeat(32), TSIT, 300n * STAR], [w.dust.address, TSIT, 700n * STAR]]);
  await assert.rejects(solver.buildMakerOffer(terms(L.nativeToken().raw)), /gives cdcdcdcd only/);
});
