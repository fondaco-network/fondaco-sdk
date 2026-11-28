import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blockEvents,
  buildUserOffer,
  completeLeg,
  DustWallet,
  ErasingSealer,
  legsOf,
  mergeAll,
  swapTokens,
  SegmentCollision,
  ShieldedWallet,
  Shortfall,
  splitNight,
  submittable,
  testTokens,
  unshieldedInputOwners,
  verifyOpening,
  type ChainBlock,
  type NightUtxo,
  type SealedTx,
} from '@fondaco/ledger-kit';
import { parseUnits } from '@fondaco/protocol';
import { Chain } from '../src/chain.js';

// The `user_offer` transaction shapes at ledger level: user offers made
// the `makeIntent` way and completed by a solver on the job path, both directions;
// the matcher crossing two user offers and a ring of three with no inventory; and a
// wallet balancing a sell-side solver leg by spending its NIGHT.

const NET = 'undeployed';
const { USDM, NIGHT } = swapTokens();
const { tUSD } = testTokens();
const seed = (n: number) => new Uint8Array(32).fill(n);
const sealer = new ErasingSealer();
const STAR = 1_000_000n;
const U = (s: string) => parseUnits(s, 6);

function harness() {
  let t = new Date('2026-10-29T12:00:00Z').getTime();
  const clock = () => new Date(t);
  const advance = (ms: number) => (t += ms);
  const chain = new Chain({ networkId: NET, blockTimeMs: 1000, tokens: [...Object.values(testTokens()), USDM, NIGHT], faucetAmount: U('1000'), clock });
  const params = chain.state.parameters;
  const wallet = (n: number) => ({ shielded: new ShieldedWallet(seed(n)), dust: new DustWallet(seed(n), params) });
  const w = { alice: wallet(1), bob: wallet(2), carol: wallet(3), solver: wallet(4), matcher: wallet(5), protocol: wallet(6), app: wallet(7) };
  const block = (): ChainBlock => {
    advance(6000);
    const b = chain.produceBlock();
    for (const x of Object.values(w)) {
      x.shielded.applyEvents(blockEvents(b));
      x.dust.applyEvents(blockEvents(b));
    }
    return b;
  };
  const utxos = (address: string): NightUtxo[] => chain.nightUtxos(address).map((u) => ({ ...u, value: BigInt(u.value), ctime: new Date(u.ctime) }));
  const nightOf = (address: string) => utxos(address).reduce((s, u) => s + u.value, 0n);
  /** NIGHT for `d`, claimed and registered for DUST generation. */
  const fundNight = (d: DustWallet, amount: bigint) => {
    chain.distributeNight(d.address, amount);
    block();
    chain.submit(d.buildClaim(NET, amount).serialize());
    block();
    advance(3_600_000);
    chain.submit(d.buildRegistration(NET, utxos(d.address), params, clock()).eraseProofs().serialize());
    assert.equal(block().txs[0]?.result, 'success', 'registration applied');
    advance(600_000);
  };
  const pay = (d: DustWallet) => ({ params, dust: d, sealer, feeMarginBlocks: 2 });
  const ttl = () => new Date(clock().getTime() + 600_000);
  const submit = (tx: SealedTx) => {
    chain.submit(submittable(tx, 'erased'));
    const r = block().txs[0];
    assert.equal(r?.result, 'success', r?.error);
    return r!;
  };
  return { chain, clock, advance, params, w, block, utxos, nightOf, fundNight, pay, ttl, submit };
}
type H = ReturnType<typeof harness>;

const fee = (h: H, amount: bigint, bps: { protocol: bigint; app: bigint } = { protocol: 4n, app: 12n }) => [
  { label: 'protocol', token: USDM.raw, amount: (amount * bps.protocol) / 10_000n, to: h.w.protocol.shielded.recipient },
  { label: 'app', token: USDM.raw, amount: (amount * bps.app) / 10_000n, to: h.w.app.shielded.recipient },
];

/** Splits the registered NIGHT of `d` into a reserve and offer-sized coins. */
function lots(h: H, d: DustWallet, sizes: bigint[]) {
  const split = splitNight({ networkId: NET, params: h.params, dust: d, sealer, ttl: h.ttl(), now: h.clock(), feeMarginBlocks: 2, keys: d, utxos: h.utxos(d.address), sizes });
  h.submit(sealer.probe(split.own));
}

test('job path, buy side: a solver completes a USDM → NIGHT user offer, fees in its leg', async () => {
  const h = harness();
  const { alice, solver } = h.w;
  h.chain.faucet(alice.shielded.recipient, USDM.raw);
  h.fundNight(solver.dust, 10_000n * STAR);
  lots(h, solver.dust, [9_000n * STAR, 500n * STAR]);
  h.block();

  // Alice: makeIntent(gives 25 USDM, wants 480 NIGHT to her address).
  const give = U('25');
  const want = 480n * STAR;
  const offer = buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: alice.shielded, night: { keys: alice.dust, utxos: [] }, gives: [{ token: USDM.raw, amount: give, kind: 'shielded' }], wants: [{ token: NIGHT.raw, amount: want, kind: 'unshielded' }] });
  const sealed = await sealer.seal(offer.tx);
  assert.deepEqual(Object.fromEntries(legsOf(sealed)), { [USDM.raw]: give, [NIGHT.raw]: -want }, 'offer gives USDM, wants NIGHT');
  assert.equal(sealed.intents?.size, 1);

  // Solver: covers the NIGHT deficit from a lot (not the reserve), takes the USDM minus fees, pays DUST.
  const fees = fee(h, give);
  const leg = completeLeg(
    { networkId: NET, base: sealed, shielded: solver.shielded, night: { keys: solver.dust, utxos: h.utxos(solver.dust.address).filter((u) => u.value === 500n * STAR) }, unshieldedAddress: solver.dust.address, ttl: h.ttl(), now: h.clock(), fees },
    h.pay(solver.dust),
  );
  const composite = sealed.merge(await sealer.seal(leg.own));
  for (const o of leg.openings) assert.ok(verifyOpening(composite, o), `${o.label} fee output verifiable`);
  const r = h.submit(composite);
  assert.equal(BigInt(r.dustFees), leg.dustFee);

  assert.equal(h.nightOf(alice.dust.address), want, 'alice received NIGHT');
  assert.equal(alice.shielded.balances().get(USDM.raw), U('1000') - give);
  assert.equal(solver.shielded.balances().get(USDM.raw), give - fees[0]!.amount - fees[1]!.amount);
  assert.equal(h.w.protocol.shielded.balances().get(USDM.raw), fees[0]!.amount);
  assert.equal(h.w.app.shielded.balances().get(USDM.raw), fees[1]!.amount);
  assert.equal(h.nightOf(solver.dust.address), 10_000n * STAR - want, 'NIGHT change back to the solver');
});

test('job path, sell side: a solver completes a NIGHT → USDM user offer from its USDM float', async () => {
  const h = harness();
  const { bob, solver } = h.w;
  h.chain.faucet(solver.shielded.recipient, USDM.raw);
  h.chain.distributeNight(bob.dust.address, 1_000n * STAR);
  h.block();
  h.chain.submit(bob.dust.buildClaim(NET, 1_000n * STAR).serialize());
  h.block();
  h.fundNight(solver.dust, 5_000n * STAR);

  // Bob sells 400 NIGHT for 9.5 USDM; source address is visible for screening.
  const offer = buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: bob.shielded, night: { keys: bob.dust, utxos: h.utxos(bob.dust.address) }, gives: [{ token: NIGHT.raw, amount: 400n * STAR, kind: 'unshielded' }], wants: [{ token: USDM.raw, amount: U('9.5'), kind: 'shielded' }] });
  const sealed = await sealer.seal(offer.tx);
  assert.deepEqual(unshieldedInputOwners(sealed), [bob.dust.address]);
  assert.equal(offer.openings.length, 1, 'the wanted USDM output opening is disclosed');

  // Fees in USDM, paid by the solver on top of what Bob receives (priced into its bid).
  const fees = fee(h, U('9.5'));
  const leg = completeLeg({ networkId: NET, base: sealed, shielded: solver.shielded, unshieldedAddress: solver.dust.address, ttl: h.ttl(), now: h.clock(), fees }, h.pay(solver.dust));
  h.submit(sealed.merge(await sealer.seal(leg.own)));

  assert.equal(bob.shielded.balances().get(USDM.raw), U('9.5'));
  assert.equal(h.nightOf(bob.dust.address), 600n * STAR, 'NIGHT change back to Bob');
  assert.equal(solver.shielded.balances().get(USDM.raw), U('1000') - U('9.5') - fees[0]!.amount - fees[1]!.amount);
  assert.equal(h.nightOf(solver.dust.address), 5_400n * STAR);
});

test('matcher: two crossing user offers settle with no inventory; surplus pays fees and residual', async () => {
  const h = harness();
  const { alice, bob, matcher } = h.w;
  h.chain.faucet(alice.shielded.recipient, USDM.raw);
  h.chain.distributeNight(bob.dust.address, 1_000n * STAR);
  h.block();
  h.chain.submit(bob.dust.buildClaim(NET, 1_000n * STAR).serialize());
  h.block();
  h.fundNight(matcher.dust, 2_000n * STAR);

  // A: gives 25 USDM, wants ≥ 480 NIGHT.  B (resting): gives 500 NIGHT, wants ≥ 24.9 USDM.
  const a = await sealer.seal(buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: alice.shielded, night: { keys: alice.dust, utxos: [] }, gives: [{ token: USDM.raw, amount: U('25'), kind: 'shielded' }], wants: [{ token: NIGHT.raw, amount: 480n * STAR, kind: 'unshielded' }] }).tx);
  const b = await sealer.seal(buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: bob.shielded, night: { keys: bob.dust, utxos: h.utxos(bob.dust.address) }, gives: [{ token: NIGHT.raw, amount: 500n * STAR, kind: 'unshielded' }], wants: [{ token: USDM.raw, amount: U('24.9'), kind: 'shielded' }] }).tx);
  const merged = mergeAll([a, b]);
  assert.deepEqual(Object.fromEntries(legsOf(merged)), { [USDM.raw]: U('0.1'), [NIGHT.raw]: 20n * STAR }, 'X_b ≥ Y_a and X_a ≥ Y_b: only surplus left');

  // Fees on both users' USDM notional (4 + 12 bps of 25 and of 24.9) come out of the surplus.
  const fees = [...fee(h, U('25')), ...fee(h, U('24.9'))];
  const feeSum = fees.reduce((s, f) => s + f.amount, 0n);
  const leg = completeLeg({ networkId: NET, base: merged, shielded: matcher.shielded, unshieldedAddress: matcher.dust.address, ttl: h.ttl(), now: h.clock(), fees, surplusOnly: true }, h.pay(matcher.dust));
  h.submit(merged.merge(await sealer.seal(leg.own)));

  assert.equal(h.nightOf(alice.dust.address), 480n * STAR);
  assert.equal(bob.shielded.balances().get(USDM.raw), U('24.9'));
  assert.equal(matcher.shielded.balances().get(USDM.raw), U('0.1') - feeSum, 'matcher residual');
  assert.equal(h.nightOf(matcher.dust.address), 2_000n * STAR + 20n * STAR, 'NIGHT surplus to the matcher');
  assert.equal(h.w.protocol.shielded.balances().get(USDM.raw), fees[0]!.amount + fees[2]!.amount);

  // The matcher never covers a shortfall from inventory.
  const c = await sealer.seal(buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: alice.shielded, night: { keys: alice.dust, utxos: [] }, gives: [{ token: USDM.raw, amount: U('1'), kind: 'shielded' }], wants: [{ token: NIGHT.raw, amount: 480n * STAR, kind: 'unshielded' }] }).tx);
  assert.throws(() => completeLeg({ networkId: NET, base: c, shielded: matcher.shielded, unshieldedAddress: matcher.dust.address, ttl: h.ttl(), now: h.clock(), surplusOnly: true }), Shortfall);
});

test('matcher: a ring of three offers (USDM → NIGHT → tUSD → USDM)', async () => {
  const h = harness();
  const { alice, bob, carol, matcher } = h.w;
  h.chain.faucet(alice.shielded.recipient, USDM.raw);
  h.chain.faucet(carol.shielded.recipient, tUSD.raw);
  h.chain.distributeNight(bob.dust.address, 1_000n * STAR);
  h.block();
  h.chain.submit(bob.dust.buildClaim(NET, 1_000n * STAR).serialize());
  h.block();
  h.fundNight(matcher.dust, 2_000n * STAR);

  const mk = (who: typeof alice, night: NightUtxo[], give: [string, bigint, 'shielded' | 'unshielded'], want: [string, bigint, 'shielded' | 'unshielded']) =>
    sealer.seal(buildUserOffer({ networkId: NET, ttl: h.ttl(), shielded: who.shielded, night: { keys: who.dust, utxos: night }, gives: [{ token: give[0], amount: give[1], kind: give[2] }], wants: [{ token: want[0], amount: want[1], kind: want[2] }] }).tx);
  const a = await mk(alice, [], [USDM.raw, U('10'), 'shielded'], [NIGHT.raw, 200n * STAR, 'unshielded']);
  const b = await mk(bob, h.utxos(bob.dust.address), [NIGHT.raw, 200n * STAR, 'unshielded'], [tUSD.raw, U('9.9'), 'shielded']);
  const c = await mk(carol, [], [tUSD.raw, U('10'), 'shielded'], [USDM.raw, U('9.95'), 'shielded']);
  const merged = mergeAll([a, b, c]);
  assert.deepEqual(Object.fromEntries(legsOf(merged)), { [USDM.raw]: U('0.05'), [tUSD.raw]: U('0.1') });
  const fees = fee(h, U('10'));
  const leg = completeLeg({ networkId: NET, base: merged, shielded: matcher.shielded, unshieldedAddress: matcher.dust.address, ttl: h.ttl(), now: h.clock(), fees, surplusOnly: true }, h.pay(matcher.dust));
  h.submit(merged.merge(await sealer.seal(leg.own)));
  assert.equal(h.nightOf(alice.dust.address), 200n * STAR);
  assert.equal(bob.shielded.balances().get(tUSD.raw), U('9.9'));
  assert.equal(carol.shielded.balances().get(USDM.raw), U('9.95'));
  assert.equal(matcher.shielded.balances().get(tUSD.raw), U('0.1'));

  // Merging the same offer twice is refused before the ledger sees it.
  assert.throws(() => mergeAll([a, a]), SegmentCollision);
});

test('sell side, solver-offer path: the wallet balances an unshielded NIGHT deficit', async () => {
  const h = harness();
  const { bob, solver } = h.w;
  h.chain.faucet(solver.shielded.recipient, USDM.raw);
  h.fundNight(bob.dust, 1_000n * STAR);
  h.fundNight(solver.dust, 1_000n * STAR);

  // Solver leg: pays 9.5 USDM to Bob's shielded address and the fees, wants 400 NIGHT.
  const fees = fee(h, U('9.5'));
  const legTx = buildUserOffer({
    networkId: NET,
    ttl: h.ttl(),
    shielded: solver.shielded,
    gives: [{ token: USDM.raw, amount: U('9.5') + fees[0]!.amount + fees[1]!.amount, kind: 'shielded' }],
    wants: [
      { token: USDM.raw, amount: U('9.5'), kind: 'shielded', to: bob.shielded.recipient },
      ...fees.map((f) => ({ token: f.token, amount: f.amount, kind: 'shielded' as const, to: f.to })),
      { token: NIGHT.raw, amount: 400n * STAR, kind: 'unshielded', to: solver.dust.address },
    ],
  });
  const sealed = await sealer.seal(legTx.tx);
  assert.deepEqual(Object.fromEntries(legsOf(sealed)), { [NIGHT.raw]: -400n * STAR }, 'only the NIGHT deficit is left for the wallet');

  // Bob's wallet: balanceSealedTransaction, spending NIGHT and paying its own DUST.
  const leg = completeLeg({ networkId: NET, base: sealed, shielded: bob.shielded, night: { keys: bob.dust, utxos: h.utxos(bob.dust.address) }, unshieldedAddress: bob.dust.address, ttl: h.ttl(), now: h.clock() }, h.pay(bob.dust));
  assert.equal(leg.spent.length, 1);
  h.submit(sealed.merge(await sealer.seal(leg.own)));
  assert.equal(bob.shielded.balances().get(USDM.raw), U('9.5'));
  assert.equal(h.nightOf(bob.dust.address), 600n * STAR);
  assert.equal(h.nightOf(solver.dust.address), 1_400n * STAR);
});
