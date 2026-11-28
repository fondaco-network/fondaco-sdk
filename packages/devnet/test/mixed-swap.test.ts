import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  balanceSealed,
  blockEvents,
  buildNightMakerLeg,
  decodeOffer,
  DustWallet,
  ErasingSealer,
  swapTokens,
  ShieldedWallet,
  sponsorLeg,
  splitNight,
  submittable,
  testTokens,
  verifyOpening,
  wellFormed,
  type ChainBlock,
  type NightUtxo,
} from '@fondaco/ledger-kit';
import { encodeOfferFile, parseUnits } from '@fondaco/protocol';
import { Chain, SubmitRejected } from '../src/chain.js';

// Mixed swaps at ledger level: a solver leg giving
// unshielded NIGHT for shielded USDM, carrying the protocol- and app-fee outputs, is
// balanced by the user's leg; the DUST comes from the user's wallet or from a separate
// intent of ours. The connector-level answers need Gero/Lace on Preprod.

const NET = 'undeployed';
const { USDM, NIGHT } = swapTokens();
const seed = (n: number) => new Uint8Array(32).fill(n);
const sealer = new ErasingSealer();
const STAR = 1_000_000n;

function harness() {
  let t = new Date('2026-10-28T12:00:00Z').getTime();
  const clock = () => new Date(t);
  const advance = (ms: number) => (t += ms);
  const chain = new Chain({ networkId: NET, blockTimeMs: 1000, tokens: [...Object.values(testTokens()), USDM, NIGHT], faucetAmount: parseUnits('1000', 6), clock });
  const params = chain.state.parameters;
  const user = { shielded: new ShieldedWallet(seed(1)), dust: new DustWallet(seed(1), params) };
  const solver = { shielded: new ShieldedWallet(seed(2)), dust: new DustWallet(seed(2), params) };
  const protocol = new ShieldedWallet(seed(3));
  const app = new ShieldedWallet(seed(4));
  const block = (): ChainBlock => {
    advance(6000);
    const b = chain.produceBlock();
    for (const w of [user.shielded, solver.shielded, protocol, app]) w.applyEvents(blockEvents(b));
    for (const d of [user.dust, solver.dust]) d.applyEvents(blockEvents(b));
    return b;
  };
  const utxos = (address: string): NightUtxo[] => chain.nightUtxos(address).map((u) => ({ ...u, value: BigInt(u.value), ctime: new Date(u.ctime) }));
  /** NIGHT for `w`, claimed and registered for DUST generation. */
  const fundNight = (w: DustWallet, amount: bigint) => {
    chain.distributeNight(w.address, amount);
    block();
    chain.submit(w.buildClaim(NET, amount).serialize());
    block();
    // Registration pays its own fee from DUST the UTXO generated since its creation.
    advance(3_600_000);
    chain.submit(w.buildRegistration(NET, utxos(w.address), params, clock()).eraseProofs().serialize());
    assert.equal(block().txs[0]?.result, 'success', 'registration applied');
    advance(600_000);
  };
  const plan = (dust: DustWallet) => ({ networkId: NET, params, dust, sealer, ttl: new Date(clock().getTime() + 300_000), now: clock(), feeMarginBlocks: 2 });
  return { chain, clock, advance, params, user, solver, protocol, app, block, utxos, fundNight, plan };
}

type H = ReturnType<typeof harness>;

/** Solver: 10,000 NIGHT registered; split into a 9,000 reserve and inventory UTXOs. */
function setup(): H {
  const h = harness();
  h.chain.faucet(h.user.shielded.recipient, USDM.raw);
  h.fundNight(h.solver.dust, 10_000n * STAR);
  const split = splitNight({ ...h.plan(h.solver.dust), keys: h.solver.dust, utxos: h.utxos(h.solver.dust.address), sizes: [9_000n * STAR, 100n * STAR, 100n * STAR] });
  h.chain.submit(submittable(sealer.probe(split.own), 'erased'));
  assert.equal(h.block().txs[0]?.result, 'success', 'split applied');
  return h;
}

const FEES = { protocolBps: 4n, appBps: 12n };

function quote(usdmIn: bigint, nightOut: bigint) {
  const protocolFee = (usdmIn * FEES.protocolBps) / 10_000n;
  const appFee = (usdmIn * FEES.appBps) / 10_000n;
  return { usdmIn, nightOut, protocolFee, appFee, solverGets: usdmIn - protocolFee - appFee };
}

async function makerOffer(h: H, q: ReturnType<typeof quote>, giveTo?: string) {
  const ttl = new Date(h.clock().getTime() + 300_000);
  const leg = buildNightMakerLeg({
    networkId: NET,
    ttl,
    keys: h.solver.dust,
    utxos: h.utxos(h.solver.dust.address).filter((u) => u.value === 100n * STAR),
    give: q.nightOut,
    giveTo,
    want: { token: USDM.raw, amount: q.solverGets, to: h.solver.shielded.recipient },
    fees: [
      { label: 'protocol', token: USDM.raw, amount: q.protocolFee, to: h.protocol.recipient },
      { label: 'app', token: USDM.raw, amount: q.appFee, to: h.app.recipient },
    ],
  });
  const sealed = await sealer.seal(leg.tx);
  return { ...leg, sealed, ttl, offer: encodeOfferFile(sealed.serialize()) };
}

test('a NIGHT-for-USDM solver leg with fee outputs is a valid, verifiable offer', async () => {
  const h = setup();
  const q = quote(parseUnits('25', 6), (480n * STAR) / 10n);
  const m = await makerOffer(h, q);
  const d = decodeOffer(m.offer);
  assert.equal(d.proofs, 'erased');
  assert.deepEqual(d.deltas, { [USDM.raw]: (-q.usdmIn).toString() }, 'user pays the full USDM amount, fees included');
  assert.deepEqual(d.otherImbalances, { [`unshielded:${NIGHT.raw}`]: q.nightOut.toString() });
  assert.deepEqual(wellFormed(m.offer, { networkId: NET, now: h.clock() }), { ok: true });
  // The API checks the fee outputs from their disclosed openings.
  assert.equal(m.openings.length, 2);
  for (const o of m.openings) assert.ok(verifyOpening(m.sealed, o), `${o.label} fee output present`);
  assert.ok(!verifyOpening(m.sealed, { ...m.openings[0]!, value: (BigInt(m.openings[0]!.value) - 1n).toString() }), 'a different amount does not verify');
  assert.ok(!verifyOpening(m.sealed, { ...m.openings[0]!, coinPublicKey: h.app.recipient.coinPublicKey }), 'a different recipient does not verify');
});

test('sponsored: the user balances without DUST and our intent pays for the whole transaction', async () => {
  const h = setup();
  const q = quote(parseUnits('25', 6), (480n * STAR) / 10n);
  const m = await makerOffer(h, q);
  const base = m.sealed;
  // The user's wallet: balanceSealedTransaction(offer, { payFees: false }).
  const userLeg = balanceSealed({ networkId: NET, base, shielded: h.user.shielded, unshieldedAddress: h.user.dust.address, ttl: m.ttl, now: h.clock() });
  assert.equal(userLeg.dustFee, 0n);
  const balanced = base.merge(await sealer.seal(userLeg.own));
  assert.throws(() => h.chain.submit(submittable(balanced, 'erased')), (e: unknown) => e instanceof SubmitRejected && e.code === 'imbalance', 'fee-less transaction is refused');
  // Ours: a DUST-only intent priced on the composite.
  const dustBefore = h.solver.dust.balance(h.clock());
  const s = sponsorLeg(h.plan(h.solver.dust), balanced);
  const composite = balanced.merge(await sealer.seal(s.own));
  const sub = h.chain.submit(submittable(composite, 'erased'));
  const b = h.block();
  assert.equal(b.txs[0]?.result, 'success', b.txs[0]?.error);
  assert.equal(BigInt(b.txs[0]!.dustFees), s.dustFee);
  assert.ok(s.dustFee >= s.estimatedFee);

  assert.equal(h.utxos(h.user.dust.address).reduce((a, u) => a + u.value, 0n), q.nightOut, 'user receives NIGHT, unshielded');
  assert.equal(h.user.shielded.balances().get(USDM.raw), parseUnits('1000', 6) - q.usdmIn);
  assert.equal(h.solver.shielded.balances().get(USDM.raw), q.solverGets);
  assert.equal(h.protocol.balances().get(USDM.raw), q.protocolFee);
  assert.equal(h.app.balances().get(USDM.raw), q.appFee);
  assert.ok(dustBefore - h.solver.dust.balance(h.clock()) >= s.dustFee, 'our DUST paid the fee');

  // Privacy: the USDM side shows commitments and nullifiers only; the NIGHT side is
  // unshielded and public by design (owner and value of the user's NIGHT output).
  const view = h.chain.publicTx(sub.txHash)!;
  const leaves: string[] = [];
  const walk = (v: unknown): void => void (typeof v === 'object' && v !== null ? Object.values(v).forEach(walk) : leaves.push(String(v)));
  walk({ ...view, unshielded: undefined });
  for (const secret of [q.usdmIn, q.solverGets, q.protocolFee, q.appFee].map(String).concat(h.user.shielded.recipient.coinPublicKey)) {
    assert.ok(!leaves.includes(secret), `shielded part leaks ${secret}`);
  }
  assert.deepEqual(view.unshielded.outputs.find((o) => o.owner === h.user.dust.address), { owner: h.user.dust.address, type: NIGHT.raw, value: q.nightOut.toString() });

  // A leaked offer cannot be filled again: the solver's NIGHT input is spent.
  const again = balanceSealed({ networkId: NET, base, shielded: h.user.shielded, unshieldedAddress: h.user.dust.address, ttl: m.ttl, now: h.clock() });
  const b2 = base.merge(await sealer.seal(again.own));
  const s2 = sponsorLeg(h.plan(h.solver.dust), b2);
  assert.throws(() => h.chain.submit(submittable(b2.merge(sealer.probe(s2.own)), 'erased')), (e: unknown) => e instanceof SubmitRejected);
});

test('a user with DUST pays the fee from their own wallet', async () => {
  const h = setup();
  h.fundNight(h.user.dust, 1_000n * STAR);
  const q = quote(parseUnits('10', 6), (190n * STAR) / 10n);
  const m = await makerOffer(h, q);
  const leg = balanceSealed(
    { networkId: NET, base: m.sealed, shielded: h.user.shielded, unshieldedAddress: h.user.dust.address, ttl: m.ttl, now: h.clock() },
    { params: h.params, dust: h.user.dust, sealer, feeMarginBlocks: 2 },
  );
  assert.ok(leg.dustFee > 0n);
  const composite = m.sealed.merge(await sealer.seal(leg.own));
  h.chain.submit(submittable(composite, 'erased'));
  const b = h.block();
  assert.equal(b.txs[0]?.result, 'success', b.txs[0]?.error);
  assert.equal(BigInt(b.txs[0]!.dustFees), leg.dustFee);
  assert.equal(h.utxos(h.user.dust.address).reduce((a, u) => a + u.value, 0n), 1_000n * STAR + q.nightOut);
});

test('variant A with the NIGHT output in the solver leg: the wallet only covers a shielded deficit', async () => {
  const h = setup();
  const q = quote(parseUnits('25', 6), (480n * STAR) / 10n);
  const m = await makerOffer(h, q, h.user.dust.address);
  const d = decodeOffer(m.offer);
  assert.deepEqual(d.deltas, { [USDM.raw]: (-q.usdmIn).toString() });
  assert.deepEqual(d.otherImbalances, {}, 'no unshielded imbalance left for the wallet');
  // The wallet's leg is Zswap only (no intent): a USDM spend and change.
  const leg = balanceSealed({ networkId: NET, base: m.sealed, shielded: h.user.shielded, unshieldedAddress: 'unused', ttl: m.ttl, now: h.clock() });
  assert.equal(leg.own.intents, undefined);
  const balanced = m.sealed.merge(await sealer.seal(leg.own));
  const s = sponsorLeg(h.plan(h.solver.dust), balanced);
  h.chain.submit(submittable(balanced.merge(await sealer.seal(s.own)), 'erased'));
  const b = h.block();
  assert.equal(b.txs[0]?.result, 'success', b.txs[0]?.error);
  assert.equal(h.utxos(h.user.dust.address).reduce((a, u) => a + u.value, 0n), q.nightOut);
  assert.equal(h.app.balances().get(USDM.raw), q.appFee);
});

test('DUST: spending a registered NIGHT UTXO stops its generation, so the reserve stays out of fills', async () => {
  const h = setup();
  const reserve = h.utxos(h.solver.dust.address).find((u) => u.value === 9_000n * STAR)!;
  const m = await makerOffer(h, quote(parseUnits('5', 6), (95n * STAR) / 10n));
  assert.ok(!m.spent.some((u) => u.intentHash === reserve.intentHash && u.outputNo === reserve.outputNo), 'fill spends inventory, not the reserve');
  const leg = balanceSealed({ networkId: NET, base: m.sealed, shielded: h.user.shielded, unshieldedAddress: h.user.dust.address, ttl: m.ttl, now: h.clock() });
  const balanced = m.sealed.merge(await sealer.seal(leg.own));
  const s = sponsorLeg(h.plan(h.solver.dust), balanced);
  h.chain.submit(submittable(balanced.merge(await sealer.seal(s.own)), 'erased'));
  assert.equal(h.block().txs[0]?.result, 'success');
  const gens = [...h.solver.dust.state.utxos].map((u) => h.solver.dust.state.generationInfo(u)!);
  assert.ok(gens.some((g) => g.value === 100n * STAR && g.dtime !== undefined), 'the spent inventory UTXO stopped generating (its DUST decays)');
  assert.ok(gens.some((g) => g.value === 9_000n * STAR && g.dtime === undefined), 'the reserve keeps generating');
  assert.ok(gens.some((g) => g.value === 100n * STAR - (95n * STAR) / 10n && g.dtime === undefined), 'the change UTXO starts generating from zero');
});
