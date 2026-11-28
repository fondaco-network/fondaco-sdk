import type { ConnectedAPI, DesiredInput, DesiredOutput, InitialAPI } from '@fondaco/connector';
import { bech32mDecode, bech32mEncode } from '@fondaco/protocol/bech32m';
import type { Receiver } from '../types.js';
import { hex, unhex } from '../offer-file.js';
import { DEMO_TOKENS, DemoChain, decodeDemoTx, encodeDemoTx, labelHex, randomHex, type DemoOwner, type DemoTx } from './chain.js';

// The subset of the dApp connector API (4.0.1) the SDK calls, over the demo chain:
// addresses, balances, `makeIntent`, `balanceSealedTransaction`, `submitTransaction`, and
// the connection calls `@fondaco/connector`'s `connect` makes. It fails the way wallets fail
// (the connector API's error codes and messages `mapError` classifies), so an app's error
// handling is exercised too. The SDK's own tests use it, so it cannot drift from what the
// SDK needs.

export interface DemoWalletOptions {
  /** Opening balances by symbol (`USDM`, `NIGHT`, `SNIGHT`), base units. */
  balances?: Record<string, bigint>;
  /** Names the wallet's keys: the same label, the same addresses. Random by default. */
  label?: string;
  /** The network its addresses are for (`demo`). */
  networkId?: string;
  chain?: DemoChain;
  /** Every call that asks the user declines (`Rejected`), as a user pressing "cancel" would. */
  decline?: boolean;
  /** The first balance fails with a proving error (the SDK retries it once). */
  proofFailOnce?: boolean;
  /** How long "proving" takes, in ms (default 200; a real wallet takes 5–30 s). */
  proveMs?: number;
}

const apiError = (code: string, reason: string) => Object.assign(new Error(reason), { type: 'DAppConnectorAPIError', code, reason });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DemoWallet {
  readonly chain: DemoChain;
  readonly networkId: string;
  /** 32 bytes hex: the unshielded address. */
  readonly unshieldedHex: string;
  readonly coinPublicKey: string;
  readonly encryptionPublicKey: string;
  /** Everything the SDK asked of the wallet, in order (for tests and for showing the flow). */
  readonly calls: { method: string; args: unknown[] }[] = [];
  private failedOnce = false;

  constructor(balancesOrOptions: Record<string, bigint> | DemoWalletOptions = {}) {
    const o: DemoWalletOptions = isOptions(balancesOrOptions) ? balancesOrOptions : { balances: balancesOrOptions };
    this.opts = o;
    this.chain = o.chain ?? DemoChain.shared;
    this.networkId = o.networkId ?? 'demo';
    const label = o.label ?? randomHex(16);
    this.unshieldedHex = labelHex(`fondaco-demo-wallet/unshielded/${label}`);
    this.coinPublicKey = labelHex(`fondaco-demo-wallet/cpk/${label}`);
    this.encryptionPublicKey = labelHex(`fondaco-demo-wallet/epk/${label}`);
    for (const [symbol, v] of Object.entries(o.balances ?? {})) this.faucet(symbol, v);
  }

  private readonly opts: DemoWalletOptions;

  /** Mints `value` of a demo token (by symbol) into this wallet. */
  faucet(symbol: string, value: bigint): void {
    const t = DEMO_TOKENS.find((x) => x.symbol === symbol);
    if (!t) throw new Error(`unknown demo token ${symbol} (${DEMO_TOKENS.map((x) => x.symbol).join(', ')})`);
    this.chain.credit(t.kind === 'unshielded' ? this.unshieldedHex : this.shieldedReceiver, t.kind, t.raw, value);
  }

  /** `cpk:epk`: what the relay's `receiver.shielded` is. */
  get shieldedReceiver(): string {
    return `${this.coinPublicKey}:${this.encryptionPublicKey}`;
  }

  /** Where this wallet receives, in the form `SwapClient.quote` takes. */
  receiver(): Receiver {
    return { unshielded: this.unshieldedHex, shielded: this.shieldedReceiver };
  }

  get owner(): DemoOwner {
    return { unshielded: this.unshieldedHex, shielded: this.shieldedReceiver };
  }

  /** Balances by symbol, base units. */
  balances(): Record<string, bigint> {
    return Object.fromEntries(DEMO_TOKENS.map((t) => [t.symbol, this.chain.balance(t.kind === 'unshielded' ? this.unshieldedHex : this.shieldedReceiver, t.kind, t.raw)]));
  }

  private hrp = (what: string) => `mn_${what}_${this.networkId}`;

  /** The connected API: what `SwapClient.swap(wallet, …)` and `@fondaco/connector` take. */
  get api(): ConnectedAPI {
    return (this.apiCache ??= this.makeApi());
  }
  private apiCache?: ConnectedAPI;

  /**
   * The injected API (`window.midnight[key]`), for `@fondaco/connector`'s `detectWallets` and
   * `connect`: `installDemoWallet(window, wallet)` puts it there.
   */
  initialAPI(): InitialAPI {
    return {
      name: 'Demo wallet',
      icon: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/%3E',
      rdns: 'network.fondaco.demo-wallet',
      apiVersion: '4.0.1',
      connect: async (networkId: string) => {
        if (networkId !== this.networkId) throw apiError('InvalidRequest', `the demo wallet is on ${this.networkId}, not ${networkId}`);
        return this.api;
      },
    } as unknown as InitialAPI;
  }

  private makeApi(): ConnectedAPI {
    const log = (method: string, ...args: unknown[]) => this.calls.push({ method, args });
    const balancesOf = (kind: 'shielded' | 'unshielded') =>
      Object.fromEntries(DEMO_TOKENS.filter((t) => t.kind === kind).map((t) => [t.raw, this.chain.balance(kind === 'unshielded' ? this.unshieldedHex : this.shieldedReceiver, kind, t.raw)]));
    const api = {
      getConnectionStatus: async () => ({ status: 'connected', networkId: this.networkId }),
      hintUsage: async () => undefined,
      getConfiguration: async () => ({ networkId: this.networkId, indexerUri: 'demo:', indexerWsUri: 'demo:', proverServerUri: 'demo:', substrateNodeUri: 'demo:' }),
      getUnshieldedAddress: async () => (log('getUnshieldedAddress'), { unshieldedAddress: bech32mEncode(this.hrp('addr'), unhex(this.unshieldedHex)) }),
      getShieldedAddresses: async () => (
        log('getShieldedAddresses'),
        {
          shieldedAddress: bech32mEncode(this.hrp('shield-addr'), unhex(this.coinPublicKey + this.encryptionPublicKey)),
          shieldedCoinPublicKey: bech32mEncode(this.hrp('shield-cpk'), unhex(this.coinPublicKey)),
          shieldedEncryptionPublicKey: bech32mEncode(this.hrp('shield-epk'), unhex(this.encryptionPublicKey)),
        }
      ),
      getDustAddress: async () => ({ dustAddress: bech32mEncode(this.hrp('dust'), unhex(this.unshieldedHex)) }),
      getShieldedBalances: async () => balancesOf('shielded'),
      getUnshieldedBalances: async () => balancesOf('unshielded'),
      // The demo has no DUST: fees are not modelled (docs/devex.md, "What is mocked").
      getDustBalance: async () => ({ balance: 10n ** 15n, cap: 10n ** 15n }),
      getTxHistory: async () => [],
      makeIntent: async (inputs: DesiredInput[], outputs: DesiredOutput[], options: { intentId: number | 'random'; payFees: boolean; ttl?: Date }) => {
        log('makeIntent', inputs, outputs, options);
        if (this.opts.decline) throw apiError('Rejected', 'the user declined');
        for (const i of inputs) {
          const have = this.chain.balance(i.kind === 'unshielded' ? this.unshieldedHex : this.shieldedReceiver, i.kind, i.type);
          if (have < i.value) throw apiError('InvalidRequest', `insufficient funds: insufficient ${symbolOf(i.type)}: need ${i.value}, have ${have}`);
        }
        await sleep(this.opts.proveMs ?? 200);
        const tx: DemoTx = {
          t: 'intent',
          id: randomHex(16),
          owner: this.owner,
          inputs: inputs.map((i) => ({ kind: i.kind, type: i.type, value: i.value.toString() })),
          outputs: outputs.map((o) => ({ kind: o.kind, type: o.type, value: o.value.toString(), to: addressOf(o.kind, o.recipient) })),
          // A wallet sets the intent's TTL; the connector API has no parameter for it yet (TODO.md, Upstream).
          ttl: Math.floor(((options.ttl?.getTime() ?? Date.now() + 10 * 60_000)) / 1000),
        };
        return { tx: encodeDemoTx(tx) };
      },
      balanceSealedTransaction: async (txHex: string, options?: { payFees?: boolean }) => {
        log('balanceSealedTransaction', txHex, options);
        if (this.opts.decline) throw apiError('Rejected', 'the user declined');
        const leg = decodeDemoTx(txHex);
        if (!leg || leg.t !== 'leg') throw apiError('InvalidRequest', 'not a transaction the demo wallet can balance (the demo relay\'s legs only)');
        if (this.opts.proofFailOnce && !this.failedOnce) {
          this.failedOnce = true;
          throw apiError('InternalError', 'proving failed: proof server timeout');
        }
        for (const a of leg.takes) {
          const have = this.chain.balance(a.kind === 'unshielded' ? this.unshieldedHex : this.shieldedReceiver, a.kind, a.type);
          if (have < BigInt(a.value)) throw apiError('InvalidRequest', `insufficient funds: insufficient ${symbolOf(a.type)}: need ${a.value}, have ${have}`);
        }
        await sleep(this.opts.proveMs ?? 200);
        return { tx: encodeDemoTx({ t: 'balanced', id: randomHex(16), leg, payer: this.owner, payFees: options?.payFees ?? true }) };
      },
      submitTransaction: async (txHex: string) => {
        log('submitTransaction', txHex);
        try {
          this.chain.submit(txHex);
        } catch (e) {
          throw apiError('InvalidRequest', String((e as Error).message ?? e));
        }
      },
      signData: async () => {
        throw apiError('InternalError', 'signData is not part of the demo wallet');
      },
      getProvingProvider: async () => {
        throw apiError('InternalError', 'the demo wallet proves nothing: its transactions are demo transactions');
      },
    };
    return api as unknown as ConnectedAPI;
  }
}

/** Puts a demo wallet where wallets inject themselves (`window.midnight.demo`), for `detectWallets`. */
export function installDemoWallet(w: { midnight?: Record<string, unknown> }, wallet: DemoWallet, key = 'demo'): void {
  w.midnight ??= {};
  w.midnight[key] = wallet.initialAPI();
}

const isOptions = (v: object): v is DemoWalletOptions =>
  ['balances', 'label', 'networkId', 'chain', 'decline', 'proofFailOnce', 'proveMs'].some((k) => k in v) || Object.keys(v).length === 0;

const symbolOf = (raw: string) => DEMO_TOKENS.find((t) => t.raw === raw)?.symbol ?? `${raw.slice(0, 8)}…`;

/** A bech32m recipient to the demo chain's address form (hex, or `cpk:epk`). */
function addressOf(kind: 'shielded' | 'unshielded', recipient: string): string {
  const { hrp, bytes } = bech32mDecode(recipient);
  if (kind === 'unshielded') {
    if (!hrp.startsWith('mn_addr')) throw apiError('InvalidRequest', `not an unshielded address: ${hrp}`);
    return hex(bytes);
  }
  if (!hrp.startsWith('mn_shield-addr') || bytes.length !== 64) throw apiError('InvalidRequest', `not a shielded address: ${hrp}`);
  return `${hex(bytes.subarray(0, 32))}:${hex(bytes.subarray(32))}`;
}
