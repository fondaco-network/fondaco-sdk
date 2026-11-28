/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bech32mEncode } from '@fondaco/protocol/bech32m';
import { addressNetwork, connect, describeError, detectWallets, makeIntent, mapError, offerTxHex, shieldedAddress, splitShieldedAddress, SwapWalletError, unshieldedHex, type ConnectedAPI, type InitialAPI } from '../src/index.js';

// The connector library against wallets that misbehave or answer oddly: unknown and
// non-Error failures, wallets of another API version or network, addresses of the wrong
// kind or too short.

const apiError = (code: string, reason: string) => Object.assign(new Error(reason), { type: 'DAppConnectorAPIError', code, reason });
const bytes = (n: number, v: number) => new Uint8Array(n).fill(v);
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('errors: wallet failures map to the swap\'s classes; anything else is internal, never a throw', () => {
  const cases: [unknown, string][] = [
    [apiError('Rejected', 'user said no'), 'wallet_rejected'],
    [apiError('PermissionRejected', 'not allowed'), 'wallet_rejected'],
    [apiError('InvalidRequest', 'insufficient funds: need 5'), 'insufficient_funds'],
    [apiError('InvalidRequest', 'Insufficient DUST for fees'), 'no_dust'],
    [apiError('InternalError', 'not enough dust'), 'no_dust'],
    [apiError('InternalError', 'proving failed: timeout'), 'proof_failed'],
    [apiError('InvalidRequest', 'bad transaction'), 'rejected'],
    [apiError('InternalError', 'disk full'), 'internal'],
    [apiError('Disconnected', ''), 'internal'],
    [new Error('Not enough NIGHT'), 'insufficient_funds'],
    [new TypeError('x is undefined'), 'internal'],
    ['a plain string', 'internal'],
    [42, 'internal'],
    [undefined, 'internal'],
    [null, 'internal'],
    [{}, 'internal'],
    [{ type: 'DAppConnectorAPIError' }, 'internal'],
    [{ message: 'insufficient funds' }, 'insufficient_funds'],
  ];
  for (const [e, failure] of cases) {
    const m = mapError(e);
    assert.ok(m instanceof SwapWalletError, String(e));
    assert.equal(m.failure, failure, `${JSON.stringify(e) ?? String(e)}: ${m.message}`);
  }
  const own = new SwapWalletError('no_dust', 'x');
  assert.equal(mapError(own), own, 'already mapped');
  // A rejection never leaks the wallet's own wording.
  assert.equal(mapError(apiError('Rejected', 'secret detail')).message, 'You declined in your wallet.');
});

test('describeError: a failure always says something, wherever the wallet put it', () => {
  // A connector error with nothing in `reason` or `message` still names its code.
  assert.equal(describeError(apiError('InternalError', '')), 'InternalError: the wallet gave no details');
  assert.equal(mapError(apiError('InternalError', '')).message, 'InternalError: the wallet gave no details');
  assert.equal(describeError(apiError('InternalError', 'disk full')), 'InternalError: disk full');
  // The cause is followed where the outer error is empty, and a loop of causes ends.
  assert.equal(describeError(new Error('', { cause: new TypeError('proof server unreachable') })), 'TypeError: proof server unreachable');
  const a: { message: string; cause?: unknown } = { message: 'outer' };
  a.cause = a;
  assert.equal(describeError(a), 'outer');
  // What Lace gave on Preprod without a proof server (28 November 2026), as nested tagged errors.
  const lace = { _tag: 'Fail', message: '', cause: { _tag: 'Wallet.Proving', message: 'Failed to prove transaction', cause: { _tag: 'ClientError' } } };
  assert.equal(describeError(lace), 'Fail: Wallet.Proving: ClientError: Failed to prove transaction');
  assert.equal(mapError(lace).failure, 'proof_failed');
  // The value's other fields are never part of it: they can hold anything.
  assert.equal(describeError({ _tag: 'Wallet.Balance', detail: { address: 'mn_addr_preprod1secret', amount: 5n } }), 'Wallet.Balance: the wallet gave no details');
  // Values that are not errors at all, the empty ones included.
  assert.equal(describeError('a plain string'), 'a plain string');
  for (const nothing of [undefined, null, {}, '', '   ', new Error(''), { message: ' ' }]) assert.equal(describeError(nothing), 'the wallet gave no details', JSON.stringify(nothing));
  assert.equal(mapError('').message, 'the wallet gave no details');
  // One line, bounded.
  assert.equal(describeError(new Error('a\n  b')), 'a b');
  assert.equal(describeError(new Error('x'.repeat(1000))).length, 400);
});

test('mapError: the class comes from what the error says, not from what it is called', () => {
  const named = (name: string, message: string) => Object.assign(new Error(message), { name });
  // A name with "Provider" in it, or a field, says nothing about proofs.
  assert.equal(mapError(named('ProviderRpcError', 'timeout')).failure, 'internal');
  assert.equal(mapError({ code: 4001, data: { provider: 'x', proof: 'y' } }).failure, 'internal');
  assert.equal(mapError(named('InsufficientPermissions', 'tab closed')).failure, 'internal');
  // "approve" and "provider" are not proofs; the words for proving are.
  assert.equal(mapError(new Error('the user did not approve in time')).failure, 'internal');
  assert.equal(mapError(new Error('no provider for this network')).failure, 'internal');
  for (const m of ['Failed to prove transaction', 'proving failed: timeout', 'the prover is unreachable', 'invalid proof', 'Proofs rejected']) assert.equal(mapError(new Error(m)).failure, 'proof_failed', m);
  // The words still classify when they are in the cause.
  assert.equal(mapError(new Error('', { cause: new Error('proving failed') })).failure, 'proof_failed');
  assert.equal(mapError(named('ProviderRpcError', 'not enough DUST')).failure, 'no_dust');
  // The message shown keeps the name: only the class ignores it.
  assert.equal(mapError(named('ProviderRpcError', 'timeout')).message, 'ProviderRpcError: timeout');
});

test('addresses: hex or the right bech32m kind; anything else throws', () => {
  const hex = '5a'.repeat(32);
  assert.equal(unshieldedHex(hex), hex);
  assert.equal(unshieldedHex(bech32mEncode('mn_addr_undeployed', bytes(32, 0x5a))), hex);
  assert.throws(() => unshieldedHex(bech32mEncode('mn_shield-addr_undeployed', bytes(64, 1))), /not an unshielded address/);
  for (const s of ['', '5a'.repeat(31), 'zz'.repeat(32), 'mn_addr_undeployed1qqqq']) assert.throws(() => unshieldedHex(s), JSON.stringify(s));

  const addr = bech32mEncode('mn_shield-addr_undeployed', new Uint8Array([...bytes(32, 0xc0), ...bytes(32, 0xe0)]));
  assert.deepEqual(splitShieldedAddress(addr), { coinPublicKey: 'c0'.repeat(32), encryptionPublicKey: 'e0'.repeat(32) });
  assert.throws(() => splitShieldedAddress(bech32mEncode('mn_shield-addr_undeployed', bytes(32, 1))), /too short/);
  assert.throws(() => splitShieldedAddress(bech32mEncode('mn_addr_undeployed', bytes(64, 1))), /not a shielded address/);
  assert.throws(() => splitShieldedAddress('mn_shield-addr_undeployed1'));

  assert.equal(offerTxHex(bech32mEncode('swapoffer', Uint8Array.of(1, 2))), '0102');
  assert.throws(() => offerTxHex(bech32mEncode('zswapoffer', Uint8Array.of(1, 2))), /not an offer file/);
  assert.throws(() => offerTxHex('swapoffer1qqqq'));
});

test('shielded address: keys the wallet returns of the wrong kind fall back to the address itself', async () => {
  const cpk = bytes(32, 0xc1);
  const epk = bytes(32, 0xe1);
  const address = bech32mEncode('mn_shield-addr_undeployed', new Uint8Array([...cpk, ...epk]));
  const wallet = (o: object) => ({ getShieldedAddresses: async () => ({ shieldedAddress: address, ...o }) }) as unknown as ConnectedAPI;
  const want = { bech32: address, receiver: `${toHex(cpk)}:${toHex(epk)}`, coinPublicKey: toHex(cpk), encryptionPublicKey: toHex(epk) };
  assert.deepEqual(await shieldedAddress(wallet({})), want, 'no separate keys');
  assert.deepEqual(await shieldedAddress(wallet({ shieldedCoinPublicKey: bech32mEncode('mn_addr_undeployed', bytes(32, 9)), shieldedEncryptionPublicKey: bech32mEncode('mn_shield-epk_undeployed', epk) })), want, 'a cpk of another kind');
  // A wallet whose address is not a shielded address, and no keys: refused.
  const broken = { getShieldedAddresses: async () => ({ shieldedAddress: bech32mEncode('mn_addr_undeployed', bytes(64, 1)) }) } as unknown as ConnectedAPI;
  await assert.rejects(shieldedAddress(broken), /not a shielded address/);
});

test('detection: only connector API 4.x entries with a connect function', () => {
  const api = (apiVersion: unknown, o: object = {}) => ({ rdns: 'x.y', name: 'W', icon: 'i', apiVersion, connect: async () => ({}), ...o });
  const w = {
    midnight: {
      good: api('4.0.1'),
      later: api('4.9.0', { rdns: 'dev.si.devnet-wallet' }),
      old: api('3.2.0'),
      next: api('5.0.0'),
      noVersion: api(undefined),
      prefixed: api('v4.0.0'),
      noConnect: api('4.0.1', { connect: 'yes' }),
      nothing: null,
      text: 'wallet',
    },
  } as unknown as Window;
  const found = detectWallets(w);
  assert.deepEqual(found.map((d) => d.key), ['good', 'later']);
  assert.equal(found[0]!.profile.makeIntent, false, 'an unknown wallet gets the conservative profile');
  assert.equal(found[0]!.tested, false);
  assert.equal(found[1]!.profile.makeIntent, true);
  assert.equal(found[1]!.tested, true);
  assert.deepEqual(detectWallets({} as Window), []);
});

test('connect: a wallet on another network, or not connected, is refused before anything else', async () => {
  const hinted: string[][] = [];
  const wallet = (status: unknown) => ({
    key: 'k',
    name: 'W',
    icon: '',
    rdns: 'x.y',
    apiVersion: '4.0.1',
    profile: { label: 'wallet', unshieldedSurplus: false, feeLessBalance: false, makeIntent: false, unshieldedDeficit: false },
    tested: true,
    api: {
      connect: async () => ({
        getConnectionStatus: async () => status,
        hintUsage: async (m: string[]) => void hinted.push(m),
        getUnshieldedAddress: async () => ({ unshieldedAddress: bech32mEncode('mn_addr_undeployed', bytes(32, 0x5a)) }),
      }),
    } as unknown as InitialAPI,
  });
  await assert.rejects(connect(wallet({ status: 'connected', networkId: 'preprod' }), 'undeployed'), (e: unknown) => e instanceof SwapWalletError && e.failure === 'rejected' && /wallet is on preprod/.test(e.message));
  await assert.rejects(connect(wallet({ status: 'disconnected' }), 'undeployed'), /wallet is on no network/);
  assert.equal(hinted.length, 0, 'no hints to a wallet that was refused');
  const c = await connect(wallet({ status: 'connected', networkId: 'undeployed' }), 'undeployed');
  assert.equal(c.address, '5a'.repeat(32));
  assert.deepEqual(c.caps, []);
  assert.ok(!hinted[0]!.includes('makeIntent'), 'makeIntent is hinted only where the profile has it');
});

test('connect: an untested wallet without the optional calls still connects, and may make its own offers', async () => {
  const hinted: string[][] = [];
  const address = { getUnshieldedAddress: async () => ({ unshieldedAddress: bech32mEncode('mn_addr_preprod', bytes(32, 0x5a)) }) };
  const wallet = (connected: object, tested = false) => ({
    key: 'k',
    name: 'W',
    icon: '',
    rdns: 'x.y',
    apiVersion: '4.0.0',
    profile: { label: 'wallet', unshieldedSurplus: false, feeLessBalance: false, makeIntent: false, unshieldedDeficit: false },
    tested,
    api: { connect: async () => connected } as unknown as InitialAPI,
  });

  // No hintUsage and no getConnectionStatus (a 4.x wallet short of 4.0.1), with makeIntent.
  const c = await connect(wallet({ ...address, makeIntent: async () => ({ tx: '' }) }), 'preprod');
  assert.equal(c.address, '5a'.repeat(32));
  assert.equal(c.wallet.profile.makeIntent, true, 'the connector has makeIntent');
  assert.deepEqual(c.caps, ['make_intent']);
  assert.equal(c.wallet.profile.unshieldedDeficit, false, 'what needs a transaction to confirm stays off');
  assert.equal(c.wallet.profile.feeLessBalance, false);

  // Without makeIntent the profile stays as it was; with hintUsage, makeIntent is hinted only where it exists.
  const none = await connect(wallet({ ...address, hintUsage: async (m: string[]) => void hinted.push(m) }), 'preprod');
  assert.equal(none.wallet.profile.makeIntent, false);
  assert.deepEqual(none.caps, []);
  assert.ok(!hinted[0]!.includes('makeIntent'));
  await connect(wallet({ ...address, makeIntent: async () => ({ tx: '' }), hintUsage: async (m: string[]) => void hinted.push(m) }), 'preprod');
  assert.ok(hinted[1]!.includes('makeIntent'));

  // A tested wallet keeps its recorded profile, whatever its connector has.
  const known = await connect(wallet({ ...address, makeIntent: async () => ({ tx: '' }) }, true), 'preprod');
  assert.equal(known.wallet.profile.makeIntent, false);

  // With no status call, the address still says which network the wallet is on.
  const elsewhere = { getUnshieldedAddress: async () => ({ unshieldedAddress: bech32mEncode('mn_addr_preview', bytes(32, 0x5a)) }) };
  await assert.rejects(connect(wallet(elsewhere), 'preprod'), (e: unknown) => e instanceof SwapWalletError && e.failure === 'rejected' && /wallet is on preview, this page on preprod/.test(e.message));
  const main = { getUnshieldedAddress: async () => ({ unshieldedAddress: bech32mEncode('mn_addr', bytes(32, 0x5a)) }) };
  await assert.rejects(connect(wallet(main), 'preprod'), /wallet is on mainnet, this page on preprod/);
  assert.equal((await connect(wallet(main), 'mainnet')).address, '5a'.repeat(32));
  // A wallet whose status says one network and whose address another is refused too.
  await assert.rejects(connect(wallet({ ...elsewhere, getConnectionStatus: async () => ({ status: 'connected', networkId: 'preprod' }) }), 'preprod'), /wallet is on preview/);
  // An address given as hex names no network, and passes.
  assert.equal((await connect(wallet({ getUnshieldedAddress: async () => ({ unshieldedAddress: '5a'.repeat(32) }) }), 'preprod')).address, '5a'.repeat(32));

  // A wallet that refuses the hint (the user declined the permissions) is not connected.
  await assert.rejects(connect(wallet({ ...address, hintUsage: async () => Promise.reject(new Error('declined')) }), 'preprod'), /declined/);
  // Without an address call there is nothing to swap with, and the error names what is missing.
  await assert.rejects(connect(wallet({ makeIntent: async () => ({ tx: '' }) }), 'preprod'), (e: unknown) => e instanceof SwapWalletError && /no getUnshieldedAddress/.test(e.message));
});

test('addressNetwork: the network an unshielded address is for', () => {
  assert.equal(addressNetwork(bech32mEncode('mn_addr_preprod', bytes(32, 1))), 'preprod');
  assert.equal(addressNetwork(bech32mEncode('mn_addr_undeployed', bytes(32, 1))), 'undeployed');
  assert.equal(addressNetwork(bech32mEncode('mn_addr', bytes(32, 1))), 'mainnet');
  assert.equal(addressNetwork('ab'.repeat(32)), undefined);
  assert.equal(addressNetwork(bech32mEncode('mn_shield-addr_preprod', bytes(64, 1))), undefined, 'not an unshielded address');
});

test('wallet calls: a failure surfaces as a mapped SwapWalletError', async () => {
  const api = { makeIntent: async () => Promise.reject(apiError('Rejected', 'no')) } as unknown as ConnectedAPI;
  await assert.rejects(makeIntent(api, [], []), (e: unknown) => e instanceof SwapWalletError && e.failure === 'wallet_rejected');
  const odd = { makeIntent: async () => Promise.reject('just a string') } as unknown as ConnectedAPI;
  await assert.rejects(makeIntent(odd, [], []), (e: unknown) => e instanceof SwapWalletError && e.failure === 'internal');
});
