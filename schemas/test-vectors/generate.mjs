// Regenerates the offer-decoding vectors shared by the TypeScript packages, the Rust crate
// and the Elixir relay. Run after `npm run build`:  node schemas/test-vectors/generate.mjs
import { writeFileSync } from 'node:fs';
import { Chain } from '@fondaco/devnet';
import { decodeOffer, imbalances, mockProveOffer, ShieldedWallet, testTokens, blockEvents } from '@fondaco/ledger-kit';
import { encodeOfferFile, offerTxFromString, parseUnits } from '@fondaco/protocol';

const dir = new URL('.', import.meta.url);

// ---- offers: a mock-proven maker leg on network "undeployed"
const tokens = testTokens();
const chain = new Chain({ networkId: 'undeployed', blockTimeMs: 1000, tokens: Object.values(tokens), faucetAmount: parseUnits('1000', 6) });
const maker = new ShieldedWallet(new Uint8Array(32).fill(1));
chain.faucet(maker.recipient, tokens.tUSD.raw);
maker.applyEvents(blockEvents(chain.produceBlock()));
const ttl = new Date('2026-12-01T00:00:00Z');
const leg = maker.buildSwapLeg({ networkId: 'undeployed', give: { token: tokens.tUSD.raw, amount: parseUnits('100', 6) }, want: { token: tokens.tNGT.raw, amount: parseUnits('249.25', 6) }, ttl });
const offer = encodeOfferFile(mockProveOffer(leg).serialize());
const d = decodeOffer(offer);
writeFileSync(
  new URL('offer-undeployed.json', dir),
  JSON.stringify(
    {
      networkId: 'undeployed',
      offer,
      txHex: Buffer.from(offerTxFromString(offer)).toString('hex'),
      expected: {
        offerId: d.offerId,
        ttl: d.ttl === null ? null : d.ttl / 1000,
        segments: d.segments,
        inputsCount: d.inputsCount,
        outputsCount: d.outputsCount,
        transientsCount: d.transientsCount,
        deltas: d.deltas,
        nullifiers: d.nullifiers,
        sizeBytes: d.sizeBytes,
        imbalances0: imbalances(offer, 0),
      },
    },
    null,
    2,
  ) + '\n',
);
console.log('wrote quote.json and offer-undeployed.json');
