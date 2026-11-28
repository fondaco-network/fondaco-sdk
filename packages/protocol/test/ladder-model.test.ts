import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { indicativeWantAmount, interpolateLadder, ladderPointsError, type FeeDeclaration, type Token, type TokenPair } from '../src/envelope.js';

// The values lean/Model/LadderFees.lean prints for its bounded inputs. The model proves
// interpolateLadder and indicativeWantAmount equal the relay's Elixir functions and bounds
// their fees; these tests tie the model to this code (the relay's side:
// apps/relay/test/si_relay/ladder_fees_model_test.exs).
const v = JSON.parse(readFileSync(new URL('../../../../schemas/test-vectors/ladder-fees-model.json', import.meta.url), 'utf8'));
const big = (s: string | null) => (s === null ? null : BigInt(s));
const tok = (token: string): Token => ({ token, type: 'SHIELDED' });
const pair: TokenPair = { give: tok('g'), want: tok('w') };

test('ladder model: interpolateLadder agrees on every vector', () => {
  for (const c of v.interpolate) assert.equal(interpolateLadder(c.points, BigInt(c.amount)), big(c.out), JSON.stringify(c));
});

test('ladder model: indicativeWantAmount is what the relay keeps of indicative/4', () => {
  assert.equal(v.indicative.length, 1200);
  for (const c of v.indicative) {
    const decl: FeeDeclaration = { token: c.feeInGive ? pair.give : pair.want, protocolBps: c.protocolBps, appBps: c.appBps };
    assert.equal(indicativeWantAmount(c.points, BigInt(c.giveAmount), pair, decl), big(c.kept), JSON.stringify(c));
  }
});

test('ladder model: ladderPointsError agrees on every vector', () => {
  for (const c of v.points) assert.equal(ladderPointsError(c.points) === null, c.ok, JSON.stringify(c.points).slice(0, 200));
});
