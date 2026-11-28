// Vectors for the relay's fill receipt (`si:fill-receipt:v1`, packages/protocol/src/receipt.ts):
// a receipt with its payload, digest and the relay's signature, and copies with one field
// changed, each of which must fail verification under the relay's key. Checked by
// packages/protocol (TS) and the relay (Elixir, SiRelay.Fills.Receipt).
//
// Regenerate after `npm run build`: node schemas/test-vectors/generate-fill-receipt.mjs
import { writeFileSync } from 'node:fs';
import { fillReceiptPayload, hex, payloadDigest, signFillReceipt, signingKeyFromSecret, verifyFillReceipt } from '../../packages/protocol/dist/src/index.js';

// The same development-only relay secret as the envelope vectors' `relay`: public, never a real key.
const relaySecret = '2e'.repeat(32);
const key = signingKeyFromSecret(relaySecret);

const fields = {
  network: 'preprod',
  relay: key.verifyingKey,
  fillId: 'fl_home-1_0a1b2c3d4e5f',
  requestId: 'rq_home-1_0a1b2c3d4e5f',
  quoteDigest: '9c'.repeat(32),
  pair: {
    give: { token: 'fecaec9f21656685e2c137e9c62058905c58774b848116eb4a1d158e86eaa219', type: 'SHIELDED' },
    want: { token: '29fd227d505963e737b480120abe126d6ee5e00e4e5c51fcd331d170bb31bc01', type: 'SHIELDED' },
  },
  giveAmount: '25000000',
  wantAmount: '24910000',
  feeAmounts: { protocol: '10000', app: '30000' },
  settlement: 'user_offer',
  solverId: 'maker-1',
  privacy: 'compliant',
  txId: 'c6740016c4bbcc1d9ebf0e6fde1225209cf00dcc24f030390226963928124b4f',
  finalizedAt: 1795868681833,
};
const receipt = { ...fields, relaySig: signFillReceipt(fields, key) };
if (!verifyFillReceipt(receipt, key.verifyingKey)) throw new Error('the vector does not verify');

// One field changed each: the signature no longer covers the receipt.
const changes = [
  ['fillId', 'fl_home-1_ffffffffffff'],
  ['requestId', 'rq_home-1_ffffffffffff'],
  ['quoteDigest', '9d'.repeat(32)],
  ['wantAmount', '24910001'],
  ['giveAmount', '25000001'],
  ['feeAmounts', { protocol: '10000', app: '0' }],
  ['settlement', 'solver_offer'],
  ['solverId', 'ext-alpha'],
  ['privacy', 'public'],
  ['txId', 'ff'.repeat(32)],
  ['finalizedAt', 1795868681834],
  ['pair', { give: fields.pair.give, want: { ...fields.pair.want, type: 'UNSHIELDED' } }],
  ['network', 'mainnet'],
];
const rejected = changes.map(([field, value]) => {
  const r = { ...receipt, [field]: value };
  if (verifyFillReceipt(r, key.verifyingKey)) throw new Error(`a receipt with ${field} changed still verifies`);
  return { field, receipt: r };
});

const payload = fillReceiptPayload(fields);
writeFileSync(
  new URL('./fill-receipt.json', import.meta.url),
  JSON.stringify({ description: 'The relay\'s fill receipt (`si:fill-receipt:v1`), signed as the envelope is. Not part of the MIP draft.', relaySecret, receipt, payloadHex: hex(payload), digest: payloadDigest(payload), rejected }, null, 2) + '\n',
);
console.log('wrote fill-receipt.json');
