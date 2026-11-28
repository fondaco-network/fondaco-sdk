// Wallet quickstart, headless: a buy and a sell against the demo relay, with the SDK's
// real checks on. After `npm run build`: `node examples/wallet-quickstart/quickstart.mjs`.
// SCENARIO=fade (or another of DEMO_SCENARIOS) runs an error path; REALTIME=1 runs at
// Preprod's pace (about 35 s a fill).
import { DemoWallet, SwapClient, formatUnits } from './sdk.mjs';

const client = new SwapClient({ mode: 'demo', scenario: process.env.SCENARIO, realtime: process.env.REALTIME === '1' });
const wallet = new DemoWallet({ USDM: 1_000_000_000n, NIGHT: 2_000_000_000n });
const show = (b) => Object.entries(b).map(([s, v]) => `${formatUnits(v, 6)} ${s}`).join(', ');

async function swap(give, want, amount) {
  console.log(`\n${formatUnits(amount, 6)} ${give} → ${want}`);
  const r = await client.swap(wallet.api, {
    give,
    want,
    amount,
    receiver: wallet.receiver(),
    onProgress: (p) => {
      if (p.stage === 'quoted') console.log(`  quoted: ${p.quote.quotes.length} quotes, best ${formatUnits(BigInt(p.best.wantAmount), 6)} ${want} from ${p.best.solverId} (${p.best.settlement}${p.best.firm ? ', firm' : ''})`);
      else if (p.stage === 'status') console.log(`  status: ${p.status.state}${p.status.txId ? ` ${p.status.txId.slice(0, 16)}…` : ''}`);
      else if (p.stage !== 'quoting') console.log(`  ${p.stage}`);
    },
  });
  if (r.status.state !== 'finalized') throw new Error(`fill ${r.status.state}: ${r.status.error?.class}: ${r.status.error?.message}`);
  console.log(`  receipt: ${r.receipt ? 'signed by the relay key, checked' : `not checked (${r.receiptError})`}`);
  return r;
}

console.log(`demo wallet: ${show(wallet.balances())}`);
try {
  await swap('USDM', 'NIGHT', 25_000_000n);
  await swap('NIGHT', 'USDM', 500_000_000n);
  console.log(`\ndemo wallet: ${show(wallet.balances())}`);
} catch (e) {
  console.error(`\n${e.name}: ${e.message}${e.status ? ` (HTTP ${e.status})` : ''}`);
  process.exitCode = 1;
} finally {
  client.demo.close();
}
