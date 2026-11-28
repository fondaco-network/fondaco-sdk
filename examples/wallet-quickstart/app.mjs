// The quickstart page. Demo mode by default: the relay, the chain and the wallet are in
// this page, and the SDK's checks run as they do against a real relay. With
// `?relay=<origin>&app=<appId>` (and `&key=<apiKey>` for an app with a key) it swaps
// through that relay with the first Midnight wallet the page finds.
import { connect, detectWallets, shieldedAddress } from '@fondaco/connector';
import { DEMO_SCENARIOS, DemoWallet, NoQuoteError, PrivacyUnavailableError, RelayError, SwapClient, SwapWalletError } from '@fondaco/wallet-sdk';
import { formatUnits, parseUnits } from './sdk.mjs';

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const live = q.get('relay') && q.get('app');

let client;
let wallet; // the connected API
let receiver;
let demoWallet;

function log(text, cls) {
  const li = document.createElement('li');
  li.textContent = text;
  if (cls) li.className = cls;
  $('log').append(li);
}

async function showBalances() {
  if (demoWallet) {
    $('balances').textContent = Object.entries(demoWallet.balances()).map(([s, v]) => `${formatUnits(v, 6)} ${s}`).join(' · ');
    return;
  }
  const n = await client.network();
  const [sh, un] = [await wallet.getShieldedBalances(), await wallet.getUnshieldedBalances()];
  $('balances').textContent = n.tokens.map((t) => `${formatUnits((t.kind === 'shielded' ? sh : un)[t.raw] ?? 0n, t.decimals)} ${t.symbol}`).join(' · ');
}

function makeDemoClient(scenario) {
  client?.demo?.close();
  client = new SwapClient({ mode: 'demo', scenario });
}

async function start() {
  if (live) {
    $('mode').textContent = `Relay ${q.get('relay')} as app ${q.get('app')}.`;
    $('scenario').closest('form').querySelector('[for=scenario]').remove();
    $('scenario').remove();
    client = new SwapClient({ relayUrl: q.get('relay'), appId: q.get('app'), ...(q.get('key') ? { apiKey: q.get('key') } : {}) });
    const found = detectWallets()[0];
    if (!found) throw new Error('no Midnight wallet found in this browser (dApp connector API 4)');
    const c = await connect(found, (await client.network()).networkId);
    wallet = c.api;
    receiver = { unshielded: c.address, shielded: (await shieldedAddress(c)).receiver };
    log(`connected ${found.name}${found.tested ? '' : ' (untested wallet)'}`);
  } else {
    $('mode').textContent = 'Demo mode: an in-page relay, chain and wallet. Quotes, attestations and receipts are signed and checked for real; proofs, the chain and the solvers are mocked.';
    for (const s of DEMO_SCENARIOS) $('scenario').append(new Option(s, s));
    $('scenario').addEventListener('change', () => makeDemoClient($('scenario').value));
    makeDemoClient('happy');
    demoWallet = new DemoWallet({ USDM: 1_000_000_000n, NIGHT: 2_000_000_000n, SNIGHT: 2_000_000_000n });
    wallet = demoWallet.api;
    receiver = demoWallet.receiver();
  }
  await showBalances();
}

$('swap').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('log').replaceChildren();
  const button = ev.target.querySelector('button');
  button.disabled = true;
  const buy = $('side').value === 'buy';
  const [give, want] = buy ? ['USDM', 'NIGHT'] : ['NIGHT', 'USDM'];
  try {
    const r = await client.swap(wallet, {
      give,
      want,
      amount: parseUnits($('amount').value, 6),
      receiver,
      privacy: $('privacy').value,
      onProgress: (p) => {
        if (p.stage === 'quoted') log(`${p.quote.quotes.length} quotes; best ${formatUnits(BigInt(p.best.wantAmount), 6)} ${p.quote.resolved.want} from ${p.best.solverId} (${p.best.settlement})`);
        else if (p.stage === 'status') log(`status: ${p.status.state}`);
        else if (p.stage !== 'quoting') log(p.stage);
      },
    });
    if (r.status.state === 'finalized') log(`done; receipt ${r.receipt ? 'checked' : `not checked: ${r.receiptError}`}`, 'ok');
    else log(`${r.status.state}: ${r.status.error?.class} — ${r.status.error?.message}`, 'err');
  } catch (e) {
    // Each error class is something an app shows differently (docs/wallet-sdk.md).
    if (e instanceof NoQuoteError) log('No solver quoted. Try another amount.', 'err');
    else if (e instanceof PrivacyUnavailableError) log(e.message, 'err');
    else if (e instanceof SwapWalletError) log(`Wallet: ${e.message} (${e.failure})`, 'err');
    else if (e instanceof RelayError) log(`Relay ${e.status}: ${e.message}`, 'err');
    else log(String(e), 'err');
  } finally {
    button.disabled = false;
    await showBalances().catch(() => undefined);
  }
});

start().catch((e) => log(String(e.message ?? e), 'err'));
