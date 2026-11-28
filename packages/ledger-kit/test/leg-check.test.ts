import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Token } from '@fondaco/protocol';
import { checkSolverLeg, LegCheckError, type LegCheckOptions, type LegExpectation } from '../src/index.js';

// The client's check of a `solver_offer` leg (§10 of the RFQ envelope draft), against the
// maker-leg vector: 25 USDM wanted, 480 NIGHT paid to the user's address inside the leg,
// two fee outputs, an intent with a TTL. Its proofs are erased (the devnet's mock path).

const v = JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/offer-solver-leg-erased.json', import.meta.url), 'utf8'));
const usdm: Token = { token: v.terms.want.token, type: 'SHIELDED' };
const night: Token = { token: v.terms.give.token, type: 'UNSHIELDED' };
const expect: LegExpectation = { network: 'undeployed', give: usdm, giveAmount: '25000000', want: night, wantAmount: '480000000', receiver: { unshielded: v.terms.giveTo } };
// A minute before the leg's TTL.
const now = new Date(v.expected.ttl * 1000 - 60_000);
const opts: LegCheckOptions = { now, verifyProofs: false };
const leg = { tx: v.txHex, openings: v.openings };
const refused = (e: Partial<LegExpectation>, why: RegExp, o: LegCheckOptions = opts, l = leg) => assert.rejects(checkSolverLeg(l, { ...expect, ...e }, o), (err: unknown) => err instanceof LegCheckError && why.test(err.message), String(why));

test('a leg that takes the quoted amount and pays the user passes', async () => {
  await checkSolverLeg(leg, expect, opts);
  // Its inputs are checked for liveness when the client can ask the chain.
  let asked: unknown;
  await checkSolverLeg(leg, expect, { ...opts, inputsLive: (inputs) => ((asked = inputs), true) });
  assert.ok(Array.isArray((asked as { utxos: unknown[] }).utxos) && (asked as { utxos: unknown[] }).utxos.length > 0, 'the leg spends NIGHT');
  await assert.rejects(checkSolverLeg(leg, expect, { ...opts, inputsLive: () => false }), /no longer unspent/);
});

test('a leg that takes more, pays less, pays someone else or another token is refused', async () => {
  // The user agreed to give 24.999999 USDM: this leg takes 25.
  await refused({ giveAmount: '24999999' }, /takes 25000000 of the give token, not the quoted 24999999/);
  await refused({ giveAmount: '25000001' }, /not the quoted/);
  // The same raw type of the other kind is another token: the leg takes none of it.
  await refused({ give: { ...usdm, type: 'UNSHIELDED' } }, /another imbalance/);
  await refused({ give: { token: 'ab'.repeat(32), type: 'SHIELDED' } }, /another imbalance/);
  await refused({ wantAmount: '480000001' }, /does not pay 480000001 to the user's address/);
  await refused({ receiver: { unshielded: 'ee'.repeat(32) } }, /does not pay/);
  await refused({ receiver: {} }, /does not pay/);
  await refused({ want: { token: 'cd'.repeat(32), type: 'UNSHIELDED' } }, /does not pay/);
  // A shielded payment is proven by the opening of the user's output: there is none here.
  await refused({ want: { ...night, type: 'SHIELDED' }, receiver: { shielded: `${'aa'.repeat(32)}:${'bb'.repeat(32)}` } }, /no opening of the user's shielded output/);
});

test('a leg for another network, past its TTL, or that is no transaction is refused', async () => {
  await refused({ network: 'preprod' }, /not a valid offer/);
  await refused({}, /expired|not a valid offer/, { ...opts, now: new Date(v.expected.ttl * 1000 + 1_000) });
  for (const tx of ['', 'zz', 'abc', v.txHex.slice(0, 200), `${v.txHex}00`]) await refused({}, /not a hex-encoded transaction|not a valid offer/, opts, { tx, openings: [] });
  // A leg whose proofs were erased has nothing to verify: only the devnet's mock path takes one.
  await refused({}, /carries no proofs/, { now, verifyProofs: true });
  await refused({}, /carries no proofs/, { now });
});

test('a shielded payment: the opening must be of the quoted amount to the user\'s key, and in the leg', async () => {
  // The vector's protocol-fee output stands in for a payment to a user: 10000 USDM to that key.
  const fee = v.openings[0];
  const receive = { ...fee, label: 'receive' };
  const paid: Partial<LegExpectation> = { want: usdm, wantAmount: fee.value, receiver: { shielded: `${fee.coinPublicKey}:${'bb'.repeat(32)}` } };
  // (This leg takes USDM and would pay USDM: the imbalance check comes first and passes, as the leg still wants 25 USDM.)
  await checkSolverLeg({ tx: v.txHex, openings: [receive] }, { ...expect, ...paid }, opts);
  const bad = (opening: object, e: Partial<LegExpectation>, why: RegExp) => refused({ ...paid, ...e }, why, opts, { tx: v.txHex, openings: [opening] });
  await bad(receive, { wantAmount: '10001' }, /not of the quoted amount/);
  await bad(receive, { receiver: { shielded: `${'aa'.repeat(32)}:${'bb'.repeat(32)}` } }, /not of the quoted amount to the user's key/);
  await bad({ ...receive, nonce: '11'.repeat(32) }, {}, /does not carry the user's shielded output/);
  await bad({ ...receive, nonce: 'zz' }, {}, /malformed|does not carry/);
  await bad({ ...fee, label: 'protocol' }, {}, /no opening of the user's shielded output/);
});
