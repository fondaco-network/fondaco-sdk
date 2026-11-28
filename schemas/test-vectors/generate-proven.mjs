// The proven offer vector: the maker leg of generate.mjs, proven by a real proof server, so
// PROOF_CHECK=real verification can be tested (a tampered copy must fail). Run after
// `npm run build`, with a proof server 9.0.0:
//   PROOF_SERVER_URL=http://127.0.0.1:6300 node schemas/test-vectors/generate-proven.mjs
import { writeFileSync } from 'node:fs';
import { Chain } from '@fondaco/devnet';
import { blockEvents, decodeOffer, HttpProver, ProvingSealer, ShieldedWallet, testTokens } from '@fondaco/ledger-kit';
import { encodeOfferFile, offerTxFromString, parseUnits } from '@fondaco/protocol';

const dir = new URL('.', import.meta.url);

const tokens = testTokens();
const chain = new Chain({ networkId: 'undeployed', blockTimeMs: 1000, tokens: Object.values(tokens), faucetAmount: parseUnits('1000', 6) });
const maker = new ShieldedWallet(new Uint8Array(32).fill(1));
chain.faucet(maker.recipient, tokens.tUSD.raw);
maker.applyEvents(blockEvents(chain.produceBlock()));
const ttl = new Date('2026-12-01T00:00:00Z');
const leg = maker.buildSwapLeg({ networkId: 'undeployed', give: { token: tokens.tUSD.raw, amount: parseUnits('100', 6) }, want: { token: tokens.tNGT.raw, amount: parseUnits('249.25', 6) }, ttl });
const sealer = new ProvingSealer(new HttpProver(process.env.PROOF_SERVER_URL ?? 'http://127.0.0.1:6300', 'cpu', 300_000));
const t0 = Date.now();
const offer = encodeOfferFile((await sealer.seal(leg)).serialize());
const d = decodeOffer(offer);
writeFileSync(
  new URL('offer-undeployed-proven.json', dir),
  JSON.stringify({ networkId: 'undeployed', offer, txHex: Buffer.from(offerTxFromString(offer)).toString('hex'), expected: { offerId: d.offerId, deltas: d.deltas } }, null, 2) + '\n',
);
console.log(`wrote offer-undeployed-proven.json (proven in ${Date.now() - t0} ms)`);
