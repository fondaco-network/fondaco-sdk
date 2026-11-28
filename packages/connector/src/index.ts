import type { APIError, ConnectedAPI, DesiredInput, DesiredOutput, InitialAPI } from './dapp-connector-api.js';
import { bech32mDecode } from '@fondaco/protocol/bech32m';

// Thin library over the Midnight dApp connector, pinned to the
// @midnight-ntwrk/dapp-connector-api 4.0.1 surface. The swap uses the lowest common
// subset: connect, addresses, balances, DUST balance, balanceSealedTransaction and
// submitTransaction, and makeIntent for user offers and limit offers. What
// differs between wallets lives in `PROFILES`.

export type { ConnectedAPI, DesiredInput, DesiredOutput, InitialAPI } from './dapp-connector-api.js';

// The package declares this in dist/globals.d.ts, which its exports map does not expose.
declare global {
  interface Window {
    midnight?: { [key: string]: InitialAPI };
  }
}

export const API_MAJOR = 4;

/**
 * Per-wallet adapter settings. `unshieldedSurplus`: the wallet's
 * `balanceSealedTransaction` takes an unshielded surplus as its own output; only then
 * may a ladder offer, which leaves the NIGHT output to the wallet, be used.
 * `feeLessBalance`: `{ payFees: false }` returns a balanced transaction without DUST.
 * `makeIntent`: `makeIntent(…, {intentId: 'random', payFees: false})` makes a
 * user offer (the `user_offer` settlement and limit offers). `unshieldedDeficit`:
 * `balanceSealedTransaction` spends the wallet's NIGHT to cover an unshielded deficit
 * (selling NIGHT against a solver's leg). Unknown wallets get none of these until the
 * wallet regression page confirms them, with one exception that `connect` makes: an
 * untested wallet whose connector has `makeIntent` may make its own offer.
 */
export interface WalletProfile {
  label: string;
  unshieldedSurplus: boolean;
  feeLessBalance: boolean;
  makeIntent: boolean;
  unshieldedDeficit: boolean;
}

export const PROFILES: Record<string, WalletProfile> = {
  'dev.si.devnet-wallet': { label: 'Devnet wallet', unshieldedSurplus: true, feeLessBalance: true, makeIntent: true, unshieldedDeficit: true },
  // The demo wallet on Midnight's wallet SDK (BACKEND=sdk): solver offers, with or without DUST.
  'dev.si.sdk-wallet': { label: 'Demo wallet (wallet SDK)', unshieldedSurplus: false, feeLessBalance: true, makeIntent: false, unshieldedDeficit: false },
};

const DEFAULT_PROFILE: WalletProfile = { label: 'wallet', unshieldedSurplus: false, feeLessBalance: false, makeIntent: false, unshieldedDeficit: false };

/** Profile for a wallet's `rdns` (the conservative default when unknown). */
export const profileOf = (rdns: string): WalletProfile => PROFILES[rdns] ?? DEFAULT_PROFILE;

export interface DetectedWallet {
  /** Key under `window.midnight`. */
  key: string;
  name: string;
  icon: string;
  rdns: string;
  apiVersion: string;
  profile: WalletProfile;
  /** Whether `PROFILES` has this wallet: false until it has been through the regression page. */
  tested: boolean;
  api: InitialAPI;
}

/** Wallets injected under `window.midnight` that implement connector API 4.x. */
export function detectWallets(w: Window = window): DetectedWallet[] {
  return Object.entries(w.midnight ?? {})
    .filter(([, api]) => api && typeof api.connect === 'function' && Number(String(api.apiVersion).split('.')[0]) === API_MAJOR)
    .map(([key, api]) => ({ key, name: String(api.name), icon: String(api.icon), rdns: String(api.rdns), apiVersion: String(api.apiVersion), profile: profileOf(String(api.rdns)), tested: Object.hasOwn(PROFILES, String(api.rdns)), api }));
}

export interface Connection {
  wallet: DetectedWallet;
  api: ConnectedAPI;
  networkId: string;
  /** Unshielded receiving address, hex (the swap API's `address`). */
  address: string;
  addressBech32: string;
  caps: string[];
}

const has = (api: ConnectedAPI, method: keyof ConnectedAPI) => typeof (api as Partial<ConnectedAPI>)[method] === 'function';

/**
 * Connects, checks the network, hints the methods the swap uses, reads the address.
 *
 * Wallets that say "4.x" do not all have every 4.0.1 method, so the two calls the swap can
 * do without are made only where they exist: `getConnectionStatus` and `hintUsage` (a
 * hint). The network is checked either way: the wallet's unshielded address names it
 * (`addressNetwork`), so a wallet on another network is refused with or without a status
 * call. A wallet without `getUnshieldedAddress` cannot be used, and the error says so.
 *
 * The returned `wallet.profile` is the one to act on. For an untested wallet it has
 * `makeIntent` when the connector has that method: the wallet then builds its own offer,
 * so nothing it signs comes from this page, and an offer it makes differently is refused
 * by the relay before anything moves. The other flags need a transaction to confirm and
 * stay off.
 */
export async function connect(wallet: DetectedWallet, networkId: string): Promise<Connection> {
  const api = await wallet.api.connect(networkId);
  if (has(api, 'getConnectionStatus')) {
    const status = await api.getConnectionStatus();
    if (status.status !== 'connected' || status.networkId !== networkId) {
      throw new SwapWalletError('rejected', `wallet is on ${status.status === 'connected' ? status.networkId : 'no network'}, this page on ${networkId}`);
    }
  }
  if (!has(api, 'getUnshieldedAddress')) throw new SwapWalletError('internal', `${wallet.name} has no getUnshieldedAddress (dApp connector API ${wallet.apiVersion}): it cannot be used here`);
  const p: WalletProfile = wallet.tested ? wallet.profile : { ...wallet.profile, makeIntent: has(api, 'makeIntent') };
  if (has(api, 'hintUsage')) {
    await api.hintUsage([
      'getUnshieldedAddress',
      'getShieldedAddresses',
      'getShieldedBalances',
      'getUnshieldedBalances',
      'getDustBalance',
      'balanceSealedTransaction',
      'submitTransaction',
      ...(p.makeIntent ? (['makeIntent'] as const) : []),
    ]);
  }
  const { unshieldedAddress } = await api.getUnshieldedAddress();
  const on = addressNetwork(unshieldedAddress);
  if (on !== undefined && on !== networkId) throw new SwapWalletError('rejected', `wallet is on ${on}, this page on ${networkId}`);
  const caps = [
    ...(p.unshieldedSurplus ? ['unshielded_surplus'] : []),
    ...(p.feeLessBalance ? ['fee_less_balance'] : []),
    ...(p.makeIntent ? ['make_intent'] : []),
    ...(p.unshieldedDeficit ? ['unshielded_deficit'] : []),
  ];
  return { wallet: { ...wallet, profile: p }, api, networkId, address: unshieldedHex(unshieldedAddress), addressBech32: unshieldedAddress, caps };
}

const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The network an unshielded address is for, from its Bech32m prefix: `mn_addr_<network>`,
 * plain `mn_addr` on mainnet. Undefined for an address given as hex, which names none.
 */
export function addressNetwork(address: string): string | undefined {
  if (/^[0-9a-f]{64}$/.test(address)) return undefined;
  const { hrp } = bech32mDecode(address);
  if (hrp === 'mn_addr') return 'mainnet';
  return hrp.startsWith('mn_addr_') ? hrp.slice('mn_addr_'.length) : undefined;
}

/** `mn_addr_<network>1…` (Bech32m) to the 32-byte address in hex. */
export function unshieldedHex(address: string): string {
  if (/^[0-9a-f]{64}$/.test(address)) return address;
  const { hrp, bytes } = bech32mDecode(address);
  if (!hrp.startsWith('mn_addr')) throw new Error(`not an unshielded address: ${hrp}`);
  return toHex(bytes);
}

/** A connection or a bare ConnectedAPI (the wallet SDK takes the latter). */
type Api = Connection | ConnectedAPI;
const apiOf = (c: Api): ConnectedAPI => ('api' in c && 'wallet' in c ? c.api : (c as ConnectedAPI));

export interface ShieldedAddress {
  /** `mn_shield-addr_<network>1…`: what `makeIntent` and `makeTransfer` take as a recipient. */
  bech32: string;
  /** `"coinPublicKeyHex:encryptionPublicKeyHex"`: the relay's `receiver.shielded`. */
  receiver: string;
  coinPublicKey: string;
  encryptionPublicKey: string;
}

/**
 * The wallet's shielded address in both forms. The keys come from the separately
 * returned cpk/epk when the wallet provides them; else the address payload is split
 * (coin public key, 32 bytes, then the encryption public key).
 */
export async function shieldedAddress(c: Api): Promise<ShieldedAddress> {
  const a = await apiOf(c).getShieldedAddresses();
  const key = (bech32: string | undefined, prefix: string) => {
    if (!bech32) return undefined;
    const { hrp, bytes } = bech32mDecode(bech32);
    return hrp.startsWith(prefix) ? toHex(bytes) : undefined;
  };
  let cpk = key(a.shieldedCoinPublicKey, 'mn_shield-cpk');
  let epk = key(a.shieldedEncryptionPublicKey, 'mn_shield-epk');
  if (!cpk || !epk) ({ coinPublicKey: cpk, encryptionPublicKey: epk } = splitShieldedAddress(a.shieldedAddress));
  return { bech32: a.shieldedAddress, receiver: `${cpk}:${epk}`, coinPublicKey: cpk, encryptionPublicKey: epk };
}

/** `mn_shield-addr_<network>1…` to its coin and encryption public keys, hex. */
export function splitShieldedAddress(address: string): { coinPublicKey: string; encryptionPublicKey: string } {
  const { hrp, bytes } = bech32mDecode(address);
  if (!hrp.startsWith('mn_shield-addr')) throw new Error(`not a shielded address: ${hrp}`);
  if (bytes.length <= 32) throw new Error('shielded address payload too short');
  return { coinPublicKey: toHex(bytes.subarray(0, 32)), encryptionPublicKey: toHex(bytes.subarray(32)) };
}

/** Shielded balance of one token type, base units. */
export async function shieldedBalance(c: Connection, tokenType: string): Promise<bigint> {
  return (await c.api.getShieldedBalances())[tokenType] ?? 0n;
}

/** Unshielded balance of one token type (NIGHT), base units. */
export async function unshieldedBalance(c: Connection, tokenType: string): Promise<bigint> {
  return (await c.api.getUnshieldedBalances())[tokenType] ?? 0n;
}

export async function dustBalance(c: Connection): Promise<bigint> {
  return (await c.api.getDustBalance()).balance;
}

/**
 * The wallet step: balance the solver's sealed, proven offer from the user's coins and
 * prove the user's leg. `payFees: false` leaves the DUST to the swap backend.
 */
export async function balanceOffer(c: Connection, txHex: string, payFees: boolean): Promise<string> {
  try {
    return (await c.api.balanceSealedTransaction(txHex, { payFees })).tx;
  } catch (e) {
    throw mapError(e);
  }
}

/**
 * A user offer: an unbalanced transaction giving `inputs` and wanting
 * `outputs` (bech32m recipients), at a random intent segment so it merges with others,
 * without DUST (the completing solver pays it). Returns the sealed transaction, hex.
 */
export async function makeIntent(c: Api, inputs: DesiredInput[], outputs: DesiredOutput[]): Promise<string> {
  try {
    return (await apiOf(c).makeIntent(inputs, outputs, { intentId: 'random', payFees: false })).tx;
  } catch (e) {
    throw mapError(e);
  }
}

export async function submit(c: Connection, txHex: string): Promise<void> {
  try {
    await c.api.submitTransaction(txHex);
  } catch (e) {
    throw mapError(e);
  }
}

export type WalletFailure = 'wallet_rejected' | 'insufficient_funds' | 'no_dust' | 'proof_failed' | 'rejected' | 'internal';

export class SwapWalletError extends Error {
  constructor(readonly failure: WalletFailure | 'rejected', message: string) {
    super(message);
    this.name = 'SwapWalletError';
  }
}

const isApiError = (e: unknown): e is APIError => typeof e === 'object' && e !== null && (e as { type?: unknown }).type === 'DAppConnectorAPIError';

/**
 * What a thrown value says about itself. Wallets differ in where they put it: a connector
 * error has `code` and `reason`, some leave `message` empty and keep the cause in `cause`,
 * some throw a plain object or a string. `labels` are what kind of error it calls itself
 * (`code`, `_tag`, a `name` other than "Error"); `says` are its own words (`reason`,
 * `message`, a thrown string), down the chain of causes. Its other fields are left alone:
 * they can hold anything, and the page logs the value itself to the console.
 */
function errorParts(e: unknown): { labels: string[]; says: string[] } {
  const labels: string[] = [];
  const says: string[] = [];
  const add = (to: string[], v: unknown) => {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : typeof v === 'number' ? String(v) : '';
    if (t && !labels.includes(t) && !says.includes(t)) to.push(t);
  };
  const seen = new Set<unknown>();
  for (let cur: unknown = e, depth = 0; depth < 4 && cur !== undefined && cur !== null && !seen.has(cur); depth++) {
    seen.add(cur);
    if (typeof cur !== 'object') {
      add(says, String(cur));
      break;
    }
    const o = cur as Record<string, unknown>;
    add(labels, o.code);
    add(labels, o._tag);
    if (o.name !== 'Error') add(labels, o.name);
    add(says, o.reason);
    add(says, o.message);
    cur = o.cause ?? o.error;
  }
  return { labels, says };
}

/** A thrown value on one line: its labels, then its words. Never empty, at most 400 characters. */
export function describeError(e: unknown): string {
  const { labels, says } = errorParts(e);
  return [...labels, ...(says.length > 0 ? says : ['the wallet gave no details'])].join(': ').slice(0, 400);
}

/**
 * Connector errors to the swap's client-side failure classes. The class comes from the
 * error's own words only: a name such as `ProviderRpcError` says nothing about proofs.
 */
export function mapError(e: unknown): SwapWalletError {
  if (e instanceof SwapWalletError) return e;
  const reason = describeError(e);
  const said = errorParts(e).says.join(' ');
  if (isApiError(e) && (e.code === 'Rejected' || e.code === 'PermissionRejected')) return new SwapWalletError('wallet_rejected', 'You declined in your wallet.');
  if (/insufficient.*dust|dust.*insufficient|not enough dust/i.test(said)) return new SwapWalletError('no_dust', reason);
  if (/insufficient|not enough/i.test(said)) return new SwapWalletError('insufficient_funds', reason);
  // "prove", "proving", "prover", "proof": as words, so that "approve" and "provider" are not proofs.
  if (/\b(prov(e|ed|es|ing|er)|proofs?)\b/i.test(said)) return new SwapWalletError('proof_failed', reason);
  if (isApiError(e) && e.code === 'InvalidRequest') return new SwapWalletError('rejected', reason);
  return new SwapWalletError('internal', reason);
}

/** Tx bytes of a `swapoffer1…` offer file (MIP-0005), hex: what `balanceSealedTransaction` takes. */
export function offerTxHex(offer: string): string {
  const { hrp, bytes } = bech32mDecode(offer);
  if (hrp !== 'swapoffer') throw new Error('not an offer file');
  return toHex(bytes);
}
