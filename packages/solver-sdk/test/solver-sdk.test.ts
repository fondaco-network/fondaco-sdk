import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { defaultDevnetOptions, startDevnet } from '@fondaco/devnet';
import { balanceSealed, buildUserOffer, deserializeErased, DevnetClient, hex, openOffer, swapTokens, ShieldedWallet, unhex, WalletRuntime, type SealedTx } from '@fondaco/ledger-kit';
import { encodeOfferFile, parseUnits } from '@fondaco/protocol';
import { connectDevnet, formatRecipient, jobTokenKey, LadderPublisher, ladderJobExpect, MakerSolver, validateOffer, type RelayClient, type SwapTerms } from '../src/index.js';

// The solver SDK against a live devnet: bootstrap (NIGHT, DUST, reserve and lots), a
// maker offer with fee outputs that passes the quote API's checks, the user's fee-less
// balancing, our sponsorship, settlement, and the inventory rules (locks, expiry).

const { USDM, NIGHT } = swapTokens();
const STAR = 1_000_000n;
const seed = (label: string) => new Uint8Array(createHash('sha256').update(label).digest());

let devnet: Awaited<ReturnType<typeof startDevnet>>;
let solver: MakerSolver;
let user: WalletRuntime;
const protocol = new ShieldedWallet(seed('protocol'));
const app = new ShieldedWallet(seed('app'));

before(async () => {
  devnet = await startDevnet({ ...defaultDevnetOptions({}), port: 0, blockTimeMs: 200, celestiaBlockMs: 1000 });
  const conn = await connectDevnet({ url: devnet.url, seed: seed('sdk-solver'), prover: 'mock' });
  // 1M NIGHT: registration pays its fee from DUST generated in its first seconds.
  await conn.wallet.ensureDust();
  solver = new MakerSolver(conn.wallet, { solverId: 'maker-test', sealer: conn.sealer, reserveNight: 900_000n * STAR, minOfferMs: 60_000, maxSponsorDust: 10n ** 16n, feeMarginBlocks: 2 });
  await solver.start();
  await solver.prepareLots([200n * STAR, 200n * STAR, 200n * STAR], { fromReserve: true });

  const userClient = new DevnetClient(devnet.url);
  user = await WalletRuntime.create(userClient, seed('sdk-user'));
  await userClient.faucetShielded({ ...user.shielded.recipient, token: USDM.raw });
  await user.waitForHeight(await user.chainHeight());
});

after(async () => {
  solver?.stop();
  await devnet?.stop();
});

function terms(swapId: string, usdm: string, night: bigint, ttlMs = 300_000): SwapTerms {
  const want = parseUnits(usdm, 6);
  return {
    swapId,
    give: { token: NIGHT.raw, amount: night.toString() },
    want: { token: USDM.raw, amount: want.toString() },
    fees: [
      { label: 'protocol', token: USDM.raw, amount: ((want * 4n) / 10_000n).toString(), recipient: formatRecipient(protocol.recipient) },
      { label: 'app', token: USDM.raw, amount: ((want * 12n) / 10_000n).toString(), recipient: formatRecipient(app.recipient) },
    ],
    giveTo: user.dust.address,
    expiresAt: Date.now() + ttlMs,
  };
}

test('bootstrap keeps the DUST reserve apart from offer-sized lots', () => {
  const s = solver.snapshot();
  assert.equal(BigInt(s.night.reserve), 900_000n * STAR, 'reserve UTXO in place');
  assert.ok(s.night.lots >= 3, `lots ${s.night.lots}`);
  assert.ok(BigInt(s.dust.balance) > 0n);
  assert.equal(s.proofs, 'erased');
});

test('maker offer, user balancing without DUST, sponsorship and settlement', async () => {
  const t = terms('swap-1', '20', 380n * STAR / 10n);
  const made = await solver.buildMakerOffer(t);
  const v = validateOffer(made.offer, { networkId: 'undeployed', terms: t, openings: made.openings, minRemainingMs: 90_000 });
  assert.ok(v.ok, JSON.stringify(!v.ok && v.error));
  assert.equal(solver.snapshot().outstanding, 1);
  assert.ok(BigInt(solver.snapshot().night.locked) >= BigInt(t.give.amount), 'offer coins are locked');

  // The user's wallet: balanceSealedTransaction(offer, { payFees: false }).
  const base = openOffer(made.offer).tx as SealedTx;
  const leg = balanceSealed({ networkId: 'undeployed', base, shielded: user.shielded, unshieldedAddress: user.dust.address, ttl: new Date(t.expiresAt), now: new Date() });
  const balanced = base.merge(leg.own.eraseProofs() as unknown as SealedTx);

  const settled = solver.watchSettlement('swap-1', 20_000);
  const sp = await solver.sponsorFees('swap-1', hex(balanced.serialize()));
  assert.ok(sp.dustFee > 0n);
  const s = await settled;
  assert.equal(s.kind, 'settled', JSON.stringify(s));
  assert.equal(s.kind === 'settled' && s.txHash, sp.txHash);

  await user.waitForHeight(await user.chainHeight());
  const night = (await user.client.nightUtxos(user.dust.address)).reduce((a, u) => a + u.value, 0n);
  assert.equal(night, BigInt(t.give.amount), 'NIGHT went to the quoted address');
  assert.equal(user.shielded.balances().get(USDM.raw), parseUnits('980', 6));
  assert.equal(solver.snapshot().outstanding, 0);

  // Same offer again: nothing outstanding to sponsor.
  await assert.rejects(solver.sponsorFees('swap-1', hex(balanced.serialize())), /no outstanding offer/);
});

test('sponsorship refuses transactions that are not our balanced offer', async () => {
  const t = terms('swap-2', '5', 9n * STAR);
  const made = await solver.buildMakerOffer(t);
  const base = openOffer(made.offer).tx as SealedTx;
  // Unbalanced: the bare offer still wants USDM.
  await assert.rejects(solver.sponsorFees('swap-2', hex(base.serialize())), /not balanced/);
  // Someone else's transaction.
  const other = await solver.buildMakerOffer(terms('swap-3', '5', 9n * STAR));
  await assert.rejects(solver.sponsorFees('swap-2', hex((openOffer(other.offer).tx as SealedTx).serialize())), /does not contain our offer/);
  solver.release('swap-2');
  solver.release('swap-3');
});

test('a ladder job is held to our own ladder: an offer that takes more is refused before any coin moves', async () => {
  const pair = { give: { token: USDM.raw, type: 'SHIELDED' as const }, want: { token: NIGHT.raw, type: 'UNSHIELDED' as const } };
  const ladders = new LadderPublisher({} as RelayClient, [pair], () => null);
  // 25 USDM in (after fees) pays 480 NIGHT on our ladder.
  ladders.record(pair, [[parseUnits('25', 6), 480n * STAR]], Date.now() + 6_000);
  const userOffer = async (give: bigint, want: bigint) => {
    const o = buildUserOffer({ networkId: 'undeployed', ttl: new Date(Date.now() + 300_000), shielded: user.shielded, night: { keys: user.dust, utxos: [] }, gives: [{ token: USDM.raw, amount: give, kind: 'shielded' }], wants: [{ token: NIGHT.raw, amount: want, kind: 'unshielded' }] });
    return encodeOfferFile((await solver.cfg.sealer.seal(o.tx)).serialize());
  };
  const fees = [{ label: 'protocol' as const, token: USDM.raw, amount: ((parseUnits('25.04', 6) * 4n) / 10_000n).toString(), recipient: formatRecipient(protocol.recipient) }];
  const gross = parseUnits('25', 6) + BigInt(fees[0]!.amount);

  // Within the ladder: the bound is our own price for the net input, NIGHT only.
  const fair = await userOffer(gross, 480n * STAR);
  const expect = ladderJobExpect(ladders, pair, fair, fees, { windowMs: 60_000 });
  assert.deepEqual(expect.pays, { [jobTokenKey('unshielded', NIGHT.raw)]: 480n * STAR });

  // A dispatched offer that wants more NIGHT than our ladder pays: refused, nothing locked.
  const greedy = await userOffer(gross, 4_800n * STAR);
  const locked = solver.snapshot().night.locked;
  await assert.rejects(
    solver.completeJob('fl-greedy', [greedy], fees, { expect: ladderJobExpect(ladders, pair, greedy, fees, { windowMs: 60_000 }) }),
    (e: any) => e.error?.class === 'imbalance_mismatch' && /at most/.test(e.message),
  );
  assert.equal(solver.snapshot().night.locked, locked, 'no coin was taken');
  // An expect that lists no NIGHT: the offer may not take any.
  await assert.rejects(solver.completeJob('fl-none', [fair], fees, { expect: { pays: {} } }), /did not agree to pay/);
  // Fees outside the input token, above the cap, or a size no ladder of ours covers.
  assert.throws(() => ladderJobExpect(ladders, pair, fair, [{ ...fees[0]!, token: NIGHT.raw }], { windowMs: 60_000 }), /fee output in a token/);
  assert.throws(() => ladderJobExpect(ladders, pair, fair, [{ ...fees[0]!, amount: parseUnits('5', 6).toString() }], { windowMs: 60_000 }), /exceed/);
  assert.throws(() => ladderJobExpect(new LadderPublisher({} as RelayClient, [pair], () => null), pair, fair, fees, { windowMs: 60_000 }), /no ladder of ours/);
});

test('a completed job declares the DUST time of the last block the wallet applied, not the clock', async () => {
  // Hold the wallet at a block over a second old: its DUST trees are that block's, and a
  // node checks the spend against the trees at the time it declares (Preprod: 170).
  const w = solver.wallet;
  w.stop();
  try {
    await w.sync(0);
    const last = w.lastBlock!.time;
    while (Date.now() < Math.floor(last / 1000) * 1000 + 1_500) await new Promise((r) => setTimeout(r, 100));
    const want = 40n * STAR;
    const fees = [{ label: 'protocol' as const, token: USDM.raw, amount: '800', recipient: formatRecipient(protocol.recipient) }];
    const o = buildUserOffer({ networkId: 'undeployed', ttl: new Date(Date.now() + 300_000), shielded: user.shielded, night: { keys: user.dust, utxos: [] }, gives: [{ token: USDM.raw, amount: parseUnits('2', 6), kind: 'shielded' }], wants: [{ token: NIGHT.raw, amount: want, kind: 'unshielded' }] });
    const offer = encodeOfferFile((await solver.cfg.sealer.seal(o.tx)).serialize());
    const job = await solver.completeJob('fl-dust-time', [offer], fees, { expect: { pays: { [jobTokenKey('unshielded', NIGHT.raw)]: want } } });
    const ctimes = [...(deserializeErased(unhex(job.tx)).intents?.values() ?? [])].flatMap((it) => (it.dustActions ? [it.dustActions.ctime.getTime()] : []));
    assert.deepEqual(ctimes, [Math.floor(last / 1000) * 1000]);
    assert.ok(ctimes[0]! < Math.floor(Date.now() / 1000) * 1000, 'not the clock');
  } finally {
    w.start(250);
  }
});

test('distinct coins per offer; inventory exhaustion is a typed failure; locks lapse at the TTL', async () => {
  const before = solver.snapshot();
  const a = await solver.buildMakerOffer(terms('lot-a', '1', 150n * STAR, 61_000));
  const b = await solver.buildMakerOffer(terms('lot-b', '1', 150n * STAR, 61_000));
  assert.equal(a.coins.filter((c) => b.coins.includes(c)).length, 0, 'no shared coins');
  await assert.rejects(solver.buildMakerOffer(terms('lot-c', '1', BigInt(before.night.available) + STAR)), (e: any) => e.error?.class === 'insufficient_inventory');
  // Expiry releases the coins (the chain passes the intent TTL).
  const expired = solver.watchSettlement('lot-a', 90_000);
  const lockedBefore = BigInt(solver.snapshot().night.locked);
  const r = await expired;
  assert.equal(r.kind, 'expired');
  assert.ok(BigInt(solver.snapshot().night.locked) < lockedBefore, 'expired offer coins unlocked');
  solver.release('lot-b');
});
