// Conformance vector: a solver leg for `solver_offer` (NIGHT to the user's address in the
// leg, USDM wanted, protocol- and app-fee outputs) in the devnet's proof-erased form,
// with the openings of its fee outputs. Run after `npm run build`:
//   node schemas/test-vectors/generate-solver-leg.mjs
import { writeFileSync } from 'node:fs';
import { Chain } from '@fondaco/devnet';
import { blockEvents, buildNightMakerLeg, decodeOffer, DustWallet, ErasingSealer, swapTokens, ShieldedWallet } from '@fondaco/ledger-kit';
import { encodeOfferFile, offerTxFromString, parseUnits } from '@fondaco/protocol';

const dir = new URL('.', import.meta.url);
const { USDM, NIGHT } = swapTokens();
const NET = 'undeployed';
const chain = new Chain({ networkId: NET, blockTimeMs: 1000, tokens: [USDM, NIGHT], faucetAmount: parseUnits('1000', 6), clock: () => new Date('2026-10-28T12:00:00Z') });
const solver = new DustWallet(new Uint8Array(32).fill(2), chain.state.parameters);
const solverShielded = new ShieldedWallet(new Uint8Array(32).fill(2));
const user = new DustWallet(new Uint8Array(32).fill(1), chain.state.parameters);
const protocol = new ShieldedWallet(new Uint8Array(32).fill(3));
const app = new ShieldedWallet(new Uint8Array(32).fill(4));
chain.distributeNight(solver.address, 1_000n * 1_000_000n);
chain.produceBlock();
chain.submit(solver.buildClaim(NET, 1_000n * 1_000_000n).serialize());
solver.applyEvents(blockEvents(chain.produceBlock()));
const utxos = chain.nightUtxos(solver.address).map((u) => ({ ...u, value: BigInt(u.value), ctime: new Date(u.ctime) }));

const ttl = new Date('2026-12-01T00:00:00Z');
const usdmIn = parseUnits('25', 6);
const fees = [
  { label: 'protocol', token: USDM.raw, amount: (usdmIn * 4n) / 10_000n, to: protocol.recipient },
  { label: 'app', token: USDM.raw, amount: (usdmIn * 12n) / 10_000n, to: app.recipient },
];
const leg = buildNightMakerLeg({
  networkId: NET,
  ttl,
  keys: solver,
  utxos,
  give: parseUnits('480', 6),
  giveTo: user.address,
  want: { token: USDM.raw, amount: usdmIn - fees[0].amount - fees[1].amount, to: solverShielded.recipient },
  fees,
});
const sealed = await new ErasingSealer().seal(leg.tx);
const offer = encodeOfferFile(sealed.serialize());
const d = decodeOffer(offer);
writeFileSync(
  new URL('offer-solver-leg-erased.json', dir),
  JSON.stringify(
    {
      networkId: NET,
      offer,
      txHex: Buffer.from(offerTxFromString(offer)).toString('hex'),
      openings: leg.openings,
      // The swap terms this leg satisfies, as the decision engine sends them.
      terms: {
        give: { token: NIGHT.raw, amount: parseUnits('480', 6).toString() },
        want: { token: USDM.raw, amount: usdmIn.toString() },
        fees: fees.map((f) => ({ label: f.label, token: f.token, amount: f.amount.toString(), recipient: `${f.to.coinPublicKey}:${f.to.encryptionPublicKey}` })),
        giveTo: user.address,
      },
      expected: {
        offerId: d.offerId,
        ttl: d.ttl === null ? null : d.ttl / 1000,
        proofs: d.proofs,
        deltas: d.deltas,
        otherImbalances: d.otherImbalances,
        commitments: d.commitments,
        outputsCount: d.outputsCount,
        sizeBytes: d.sizeBytes,
      },
    },
    null,
    2,
  ) + '\n',
);
console.log('wrote offer-solver-leg-erased.json');
