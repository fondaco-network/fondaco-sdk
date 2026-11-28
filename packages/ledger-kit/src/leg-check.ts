import type { CoinOpening, Token } from '@fondaco/protocol';
import { L } from './ledger.js';
import { fallibleContent, openOffer, wellFormed } from './offers.js';
import { outputCommitments } from './swap.js';

// The client's side of `solver_offer` (§10 of the RFQ envelope draft,
// docs/mip-draft-rfq-envelope.md): a solver's leg is an MIP-0005 offer the user's
// wallet is about to balance, and balancing supplies whatever the leg is short of. So the
// client is the offer's receiver and checks it first, whatever a relay has filtered.

/** What the leg must do for the user: the accepted quote and the user's own address. */
export interface LegExpectation {
  /** The Midnight network the leg must be for. */
  network: string;
  /** What the leg may take from the user: exactly this, and nothing else. */
  give: Token;
  giveAmount: string;
  /** What the leg must pay the user, inside the leg. */
  want: Token;
  wantAmount: string;
  /** Where the user receives: `unshielded` (hex address) or `shielded` ("cpk:epk"). */
  receiver: { unshielded?: string; shielded?: string };
}

export class LegCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegCheckError';
  }
}

export interface LegCheckOptions {
  now?: Date;
  /**
   * Verify the leg's zero-knowledge proofs (default true). The ledger WASM cannot verify
   * the devnet's mock proofs: only there is this turned off.
   */
  verifyProofs?: boolean;
  /**
   * Whether the leg's inputs are unspent on chain (MIP-0005's liveness check), given the
   * nullifiers of its shielded inputs and its unshielded inputs. It needs chain state, so
   * the caller supplies it; without it liveness is not checked here.
   */
  inputsLive?: (inputs: { nullifiers: string[]; utxos: { intentHash: string; outputNo: number }[] }) => boolean | Promise<boolean>;
}

/**
 * Checks a `solver_offer` leg before the wallet balances it. Throws a `LegCheckError`
 * naming the check that failed:
 *
 * - it is a well-formed transaction for this network, with its proofs and signatures
 *   (MIP-0005's receiver validation);
 * - all of it is in the guaranteed section, with no contract call;
 * - its only imbalance is a want of exactly `giveAmount` of the give token;
 * - it pays the user `wantAmount` of the want token at the user's own address: an
 *   unshielded output in the clear, or a shielded output proven by its `receive` opening;
 * - its TTL has not passed.
 */
export async function checkSolverLeg(leg: { tx: string; openings?: CoinOpening[] }, expect: LegExpectation, o: LegCheckOptions = {}): Promise<void> {
  const fail = (why: string): never => {
    throw new LegCheckError(why);
  };
  const now = o.now ?? new Date();
  if (typeof leg.tx !== 'string' || !/^([0-9a-fA-F]{2})+$/.test(leg.tx)) fail('the leg is not a hex-encoded transaction');
  const bytes = Uint8Array.from(Buffer.from(leg.tx, 'hex'));

  const wf = wellFormed(bytes, { networkId: expect.network, now, verifyProofs: o.verifyProofs ?? true });
  if (!wf.ok) fail(`the leg is not a valid offer (${wf.error}): ${wf.message}`);
  const { tx, proofs } = openOffer(bytes);
  // An offer carries its proofs (MIP-0005): a transaction whose proofs were erased has
  // nothing to verify, and passes a verification that finds nothing to check.
  if ((o.verifyProofs ?? true) && proofs === 'erased') fail('the leg carries no proofs');

  const fallible = fallibleContent(tx);
  if (fallible) fail(`the leg has ${fallible}`);
  const intents = tx.intents ? [...tx.intents.values()] : [];
  if (intents.some((it) => it.actions.length > 0)) fail('the leg has a contract call');

  // Its only imbalance: it is short of exactly what the user agreed to give. An offer's
  // imbalance is positive where it gives and negative where it wants.
  const giveTag = expect.give.type === 'UNSHIELDED' ? 'unshielded' : 'shielded';
  let wants = 0n;
  for (const [tt, v] of tx.imbalances(0)) {
    if (v === 0n) continue;
    if (tt.tag === giveTag && tt.raw === expect.give.token) wants = -v;
    else fail(`the leg has another imbalance (${tt.tag === 'dust' ? 'DUST' : `${tt.tag}:${tt.raw.slice(0, 8)}…`})`);
  }
  if (wants !== BigInt(expect.giveAmount)) fail(`the leg takes ${wants} of the give token, not the quoted ${expect.giveAmount}`);

  // It pays the user, inside the leg.
  const value = BigInt(expect.wantAmount);
  if (expect.want.type === 'UNSHIELDED') {
    const to = expect.receiver.unshielded;
    const paid = !!to && intents.some((it) => (it.guaranteedUnshieldedOffer?.outputs ?? []).some((out) => out.owner === to && out.type === expect.want.token && out.value === value));
    if (!paid) fail(`the leg does not pay ${expect.wantAmount} to the user's address`);
  } else {
    const cpk = expect.receiver.shielded?.split(':')[0];
    const opening = (leg.openings ?? []).find((x) => x?.label === 'receive');
    if (!cpk || !opening) fail("no opening of the user's shielded output");
    else {
      if (opening.type !== expect.want.token || opening.value !== expect.wantAmount || opening.coinPublicKey !== cpk) fail("the opening is not of the quoted amount to the user's key");
      let commitment: string;
      try {
        commitment = L.coinCommitment({ type: opening.type, nonce: opening.nonce, value }, opening.coinPublicKey);
      } catch {
        return fail('the opening is malformed');
      }
      if (!outputCommitments(tx).includes(commitment)) fail("the leg does not carry the user's shielded output");
    }
  }

  // An intent's TTL bounds the leg; a leg without one could be completed for as long as its inputs last.
  const ttl = intents.reduce<number | null>((min, it) => (min === null ? it.ttl.getTime() : Math.min(min, it.ttl.getTime())), null);
  if (ttl === null) fail('the leg has no TTL');
  else if (ttl <= now.getTime()) fail('the leg has expired');

  if (o.inputsLive) {
    const zswap = tx.guaranteedOffer;
    const nullifiers = zswap ? [...zswap.inputs.map((i) => i.nullifier), ...zswap.transients.map((t) => t.nullifier)] : [];
    const utxos = intents.flatMap((it) => (it.guaranteedUnshieldedOffer?.inputs ?? []).map((i) => ({ intentHash: i.intentHash, outputNo: i.outputNo })));
    if (!(await o.inputsLive({ nullifiers, utxos }))) fail("the leg's inputs are no longer unspent");
  }
}
