import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  balanceSealed,
  buildNightMakerLeg,
  buildUserOffer,
  ChainFollower,
  classifyLedgerError,
  completeLeg,
  deserializeSealed,
  fallibleContent,
  hex,
  InsufficientDust,
  InsufficientFunds,
  InsufficientNight,
  mergeAll,
  nightToken,
  offerId as offerIdOf,
  openOffer,
  splitNight,
  sponsorLeg,
  submittable,
  TimeToDismissError,
  unhex,
  utxoKey,
  type ChainBlock,
  type NightUtxo,
  type Sealer,
  type SealedTx,
  type ShieldedRecipient,
  type WalletRuntime,
} from '@fondaco/ledger-kit';
import { encodeOfferFile, type CoinOpening, type FillError, type MakeTerms, type SwapFeeOutput } from '@fondaco/protocol';
import type { MakerInventory, MakerStatus, SwapTerms } from './maker-types.js';
import { InsufficientInventory, NightInventory } from './inventory.js';

export interface MakerConfig {
  solverId: string;
  sealer: Sealer;
  /** NIGHT kept out of fills as the DUST source (the minimum NIGHT reserve), STAR. */
  reserveNight: bigint;
  /**
   * The unshielded token this maker gives (raw type): NIGHT unless stated (tSIT on
   * Preprod). Its lots are coins of that token; the DUST still comes from the wallet's
   * NIGHT, which is then no part of the inventory.
   */
  giveToken?: string;
  /** Shortest intent TTL accepted for a new offer. */
  minOfferMs: number;
  /** Upper bound on the DUST we pay to sponsor one fill, Specks. */
  maxSponsorDust: bigint;
  feeMarginBlocks: number;
  /**
   * Where outstanding offers and their coin locks survive a restart, so their coins stay
   * locked. A file of its own: never the wallet's state file (`connectChain`'s
   * `statePath`), which it would overwrite.
   */
  offersStatePath?: string;
}

export interface MadeOffer {
  swapId: string;
  offer: string;
  offerId: string;
  /** The sealed transaction, hex. */
  tx: string;
  openings: CoinOpening[];
  expiresAt: number;
  proveMs: number;
  bytes: number;
  coins: string[];
}

interface Outstanding {
  swapId: string;
  offerId: string;
  identifiers: string[];
  coins: string[];
  expiresAt: number;
  sponsored?: { txHash: string; dustFee: string; bytes: number };
  /** Own leg spending shielded coins: reverted in the wallet if it never lands. */
  shieldedLeg?: string;
}

/** A completed job: the composite as submitted, and what the relay needs to verify it. */
export interface CompletedJob {
  txHash: string;
  /** The completed transaction, hex (proven on a network, erased on the devnet's mock path). */
  tx: string;
  openings: CoinOpening[];
  dustFee: bigint;
  bytes: number;
}

/**
 * What a job's offers may take from us and must give us, per token, read from the offers'
 * segment-0 imbalances before our fee outputs. A token is keyed by its kind and raw type
 * (`jobTokenKey`): the ledger derives both kinds' raw type the same way, so a shielded and
 * an unshielded token can share one (lean/Model/LegKinds.lean). Every token the offers
 * take must be listed in `pays`: a token that is not may not be taken at all, so a job can
 * never spend a third token the solver happens to hold, nor the other kind of an agreed one.
 */
export interface JobExpect {
  pays: Record<string, bigint>;
  receives?: Record<string, bigint>;
}

/** A token's key in a `JobExpect`: `"shielded:<raw>"` or `"unshielded:<raw>"`. */
export const jobTokenKey = (kind: 'shielded' | 'unshielded', raw: string): string => `${kind}:${raw}`;

/** The `JobExpect` key of a token in the envelope's form (`{ token, type }`). */
export const jobTokenKeyOf = (t: { token: string; type: 'SHIELDED' | 'UNSHIELDED' }): string => jobTokenKey(t.type === 'UNSHIELDED' ? 'unshielded' : 'shielded', t.token);

/** Why a job's merged offers fall outside `expect` (null when they are within it). */
export function expectMismatch(base: Pick<SealedTx, 'imbalances'>, expect: JobExpect): string | null {
  const got = new Map<string, bigint>();
  for (const [tt, v] of base.imbalances(0)) {
    if (tt.tag === 'dust' || v === 0n) continue;
    const key = jobTokenKey(tt.tag, tt.raw);
    if (v > 0n) {
      got.set(key, (got.get(key) ?? 0n) + v);
      continue;
    }
    const max = expect.pays[key];
    if (max === undefined) return `offer takes ${-v} of a token we did not agree to pay (${tt.tag} ${tt.raw.slice(0, 8)}…)`;
    if (-v > max) return `offer takes ${-v} of ${tt.tag} ${tt.raw.slice(0, 8)}…; at most ${max} was agreed`;
  }
  for (const [token, min] of Object.entries(expect.receives ?? {})) {
    if ((got.get(token) ?? 0n) < min) return `offer gives ${got.get(token) ?? 0n} of ${token.slice(0, 8)}…; at least ${min} was agreed`;
  }
  return null;
}

export class SolverError extends Error {
  constructor(readonly error: FillError) {
    super(error.message);
    this.name = 'SolverError';
  }
}

export const parseRecipient = (s: string): ShieldedRecipient => {
  const [coinPublicKey, encryptionPublicKey] = s.split(':');
  if (!coinPublicKey || !encryptionPublicKey) throw new TypeError(`shielded recipient must be "coinPublicKey:encryptionPublicKey": ${s}`);
  return { coinPublicKey, encryptionPublicKey };
};

export const formatRecipient = (r: ShieldedRecipient): string => `${r.coinPublicKey}:${r.encryptionPublicKey}`;

/**
 * A maker solver over a wallet runtime: builds and proves maker offers from
 * distinct NIGHT coins, completes counterparty offers, sponsors DUST for balanced fills,
 * watches settlement and reports inventory. Everything our own solver does goes through
 * this class (no private hooks).
 */
export class MakerSolver {
  readonly inventory: NightInventory;
  private outstanding = new Map<string, Outstanding>();
  private listeners = new Set<(s: MakerStatus) => void>();
  private sponsoredFees: bigint[] = [];
  private follower?: ChainFollower;
  // Proof scheduling: latency-critical proofs (an offer a user is waiting for, a sponsor
  // leg) go first; background ones (ladder refills, lot top-ups) run one at a time and
  // only while no critical proof is in flight. A proof server has few workers.
  private critical = 0;
  private background: Promise<unknown> = Promise.resolve();

  /** The unshielded token given (`MakerConfig.giveToken`). */
  readonly giveToken: string;

  constructor(readonly wallet: WalletRuntime, readonly cfg: MakerConfig) {
    this.giveToken = cfg.giveToken ?? nightToken();
    this.inventory = new NightInventory(this.giveToken === nightToken() ? cfg.reserveNight : null);
    if (cfg.offersStatePath && wallet.statePath && resolve(cfg.offersStatePath) === resolve(wallet.statePath))
      throw new Error(`offersStatePath is the wallet's state file (${wallet.statePath}): give the offers a file of their own`);
    this.load();
  }

  get networkId(): string {
    return this.wallet.networkId;
  }

  /** Follows the chain and reports settlements and expiries to `on(...)` listeners. */
  async start(): Promise<void> {
    await this.wallet.sync(0);
    await this.refreshInventory();
    // Settlement is read from blocks by a follower of its own: the wallet's sync waits while
    // a leg is being proved (it holds the wallet), and settlements must not wait with it.
    this.follower = new ChainFollower(this.wallet.client, (b) => this.onBlock(b), this.wallet.cursor);
    void this.follower.run();
    this.wallet.start(250);
  }

  stop(): void {
    this.follower?.stop();
    this.wallet.stop();
  }

  on(fn: (s: MakerStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(s: MakerStatus): void {
    for (const l of this.listeners) l(s);
  }

  async refreshInventory(): Promise<void> {
    this.inventory.refresh(await this.wallet.unshieldedUtxos(this.giveToken));
  }

  /**
   * Splits NIGHT into offer-sized coins (the ladder's distinct coins). Normally only coins
   * outside the reserve are split; `fromReserve` (bootstrap, when the reserve is the only
   * coin) re-outputs the reserve in full beside the lots, restarting its DUST generation.
   * Up to two lots per transaction, each waiting for the previous; fewer when a node would
   * refuse the split as too slow to check for its size (see `fittedSplit`).
   */
  async prepareLots(sizes: bigint[], opts: { fromReserve?: boolean; timeoutMs?: number } = {}): Promise<{ txHashes: string[] }> {
    const txHashes: string[] = [];
    let first = opts.fromReserve ?? false;
    for (let i = 0; i < sizes.length; ) {
      await this.refreshInventory();
      const utxos = first ? this.inventory.unlocked() : this.inventory.lots();
      const head = first && this.inventory.reserve !== null ? [this.cfg.reserveNight] : [];
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const { txHash, made } = await this.wallet.exclusive(async () => {
        const cp = this.wallet.checkpoint();
        try {
          const { paid, made } = this.fittedSplit(now, utxos, [...head, ...sizes.slice(i, i + 2)], Math.max(head.length, 1));
          const sealed = await this.cfg.sealer.seal(paid.own);
          const txHash = (await this.wallet.client.submit(submittable(sealed, this.cfg.sealer.mode, this.wallet.client.proofs))).txHash;
          return { txHash, made: made - head.length };
        } catch (e) {
          this.wallet.shielded.state = cp.shielded;
          this.wallet.dust.state = cp.dust;
          throw e;
        }
      });
      first = false;
      i += made;
      const st = await this.wallet.client.waitForTx([txHash], opts.timeoutMs ?? 60_000);
      if (st.status !== 'finalized') throw new Error(`lot split ${txHash} did not land: ${JSON.stringify(st)}`);
      await this.wallet.waitForHeight(st.height);
      txHashes.push(txHash);
    }
    await this.refreshInventory();
    return { txHashes };
  }

  /**
   * `splitNight` with as many of `sizes` as one transaction carries: each unshielded output
   * adds about 2.5 ms to the node's check, and a small transaction may take 15 ms at most
   * (Preprod), so one input with its DUST spend carries three outputs, change included.
   * Drops sizes from the end until the split fits, keeping the first `keep`.
   */
  private fittedSplit(now: Date, utxos: NightUtxo[], sizes: bigint[], keep: number) {
    const before = this.wallet.dust.state;
    for (let n = sizes.length; ; n--) {
      try {
        return { paid: splitNight({ ...this.dustPlan(now, 600_000), keys: this.wallet.dust, utxos, sizes: sizes.slice(0, n), token: this.giveToken }), made: n };
      } catch (e) {
        this.wallet.dust.state = before;
        if (!(e instanceof TimeToDismissError) || n <= keep) throw e;
      }
    }
  }

  /**
   * Keeps offer-sized coins available (replenishment): each fill spends a coin and
   * returns only its change, so free coins of each target size run out unless the large
   * remainder is split again. Splits at most two coins per call; call it periodically.
   */
  async topUpLots(targets: { size: bigint; count: number }[]): Promise<string | null> {
    await this.refreshInventory();
    const plan = this.inventory.shortfall(targets);
    if (!plan) return null;
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    // The coin being split is locked so no offer takes it meanwhile; its lock goes when
    // it leaves the UTXO set, or after two minutes if the split does not land.
    const lockId = `topup-${now.getTime()}`;
    this.inventory.lock(plan.from, lockId, now.getTime() + 120_000);
    return this.wallet.exclusive(async () => {
      const cp = this.wallet.checkpoint();
      try {
        const { paid } = this.fittedSplit(now, [plan.from], plan.sizes, 1);
        const sealed = await this.seal(paid.own, true);
        return (await this.wallet.client.submit(submittable(sealed, this.cfg.sealer.mode, this.wallet.client.proofs))).txHash;
      } catch (e) {
        this.wallet.shielded.state = cp.shielded;
        this.wallet.dust.state = cp.dust;
        this.inventory.release(lockId);
        throw e;
      }
    });
  }

  private async seal(tx: Parameters<Sealer['seal']>[0], background: boolean): Promise<SealedTx> {
    if (!background) {
      this.critical++;
      try {
        return await this.cfg.sealer.seal(tx);
      } finally {
        this.critical--;
      }
    }
    const run = this.background.then(async () => {
      while (this.critical > 0) await new Promise((r) => setTimeout(r, 100));
      return this.cfg.sealer.seal(tx);
    });
    this.background = run.catch(() => undefined);
    return run;
  }

  private dustPlan(now: Date, ttlMs: number) {
    return {
      networkId: this.networkId,
      params: this.wallet.params,
      dust: this.wallet.dust,
      sealer: this.cfg.sealer,
      ttl: new Date(now.getTime() + ttlMs),
      now: this.wallet.dustTime(now),
      feeMarginBlocks: this.cfg.feeMarginBlocks,
    };
  }

  /**
   * `buildMakerOffer` (the initSwap → finalizeRecipe shape): a proven leg giving
   * `terms.give` NIGHT to `terms.giveTo` and wanting `terms.want` USDM, of which the fee
   * outputs are part. Its coins stay locked until it settles or its TTL passes.
   */
  async buildMakerOffer(terms: SwapTerms, opts: { background?: boolean } = {}): Promise<MadeOffer> {
    const now = Date.now();
    if (terms.expiresAt - now < this.cfg.minOfferMs) throw new SolverError({ class: 'expired', message: `offer TTL ${terms.expiresAt - now} ms is below ${this.cfg.minOfferMs} ms` });
    if (terms.give.token !== this.giveToken) throw new SolverError({ class: 'invalid_offer', message: `this maker gives ${this.giveToken === nightToken() ? 'NIGHT' : this.giveToken.slice(0, 8)} only` });
    const give = BigInt(terms.give.amount);
    const want = BigInt(terms.want.amount);
    const fees = terms.fees.map((f) => ({ label: f.label, token: f.token, amount: BigInt(f.amount), to: parseRecipient(f.recipient) }));
    const feeSum = fees.reduce((s, f) => s + f.amount, 0n);
    if (fees.some((f) => f.token !== terms.want.token) || feeSum >= want) throw new SolverError({ class: 'invalid_offer', message: 'fee outputs must be in the wanted token and below the total' });

    await this.refreshInventory();
    let coins;
    try {
      coins = this.inventory.take(give, terms.swapId, terms.expiresAt);
    } catch (e) {
      if (e instanceof InsufficientInventory) throw new SolverError({ class: 'insufficient_inventory', message: e.message });
      throw e;
    }
    try {
      const leg = buildNightMakerLeg({
        networkId: this.networkId,
        ttl: new Date(terms.expiresAt),
        keys: this.wallet.dust,
        utxos: coins,
        give,
        giveTo: terms.giveTo || undefined,
        want: { token: terms.want.token, amount: want - feeSum, to: this.wallet.shielded.recipient },
        fees,
        token: this.giveToken,
      });
      const t0 = performance.now();
      const sealed = await this.seal(leg.tx, opts.background ?? false);
      const proveMs = Math.round(performance.now() - t0);
      const bytes = sealed.serialize();
      const offer = encodeOfferFile(bytes);
      const offerId = offerIdOf(offer);
      const o: Outstanding = { swapId: terms.swapId, offerId, identifiers: sealed.identifiers(), coins: coins.map(utxoKey), expiresAt: terms.expiresAt };
      this.outstanding.set(terms.swapId, o);
      this.save();
      return { swapId: terms.swapId, offer, offerId, tx: Buffer.from(bytes).toString('hex'), openings: leg.openings, expiresAt: terms.expiresAt, proveMs, bytes: bytes.length, coins: o.coins };
    } catch (e) {
      this.inventory.release(terms.swapId);
      if (e instanceof SolverError) throw e;
      throw new SolverError({ class: /proof server|unreachable/i.test(String(e)) ? 'proving_unavailable' : 'internal', message: String((e as Error).message ?? e) });
    }
  }

  /**
   * Sponsorship: the user's wallet balanced our offer without paying fees; add a
   * DUST-only intent priced on the whole transaction and submit. Refuses transactions
   * that do not contain an outstanding offer of ours, are not otherwise balanced, or
   * would cost more than `maxDust`.
   */
  async sponsorFees(
    swapId: string,
    txHex: string,
    maxDust = this.cfg.maxSponsorDust,
    requireOutputs: { owner: string; type: string; value: string }[] = [],
  ): Promise<{ txHash: string; dustFee: bigint; bytes: number }> {
    const o = this.outstanding.get(swapId);
    if (!o) throw new SolverError({ class: 'invalid_offer', message: `no outstanding offer for ${swapId}` });
    if (o.sponsored) return { txHash: o.sponsored.txHash, dustFee: BigInt(o.sponsored.dustFee), bytes: o.sponsored.bytes };
    let base: SealedTx;
    try {
      const d = deserializeSealed(unhex(txHex));
      if (d.mode !== this.cfg.sealer.mode) throw new Error(`expected a ${this.cfg.sealer.mode} transaction, got ${d.mode}`);
      base = d.tx;
    } catch (e) {
      throw new SolverError({ class: 'invalid_offer', message: `undecodable transaction: ${(e as Error).message}` });
    }
    const ids = new Set(base.identifiers());
    if (!o.identifiers.every((i) => ids.has(i))) throw new SolverError({ class: 'invalid_offer', message: 'transaction does not contain our offer' });
    for (const [tt, v] of base.imbalances(0)) {
      if (tt.tag !== 'dust' && v < 0n) throw new SolverError({ class: 'imbalance_mismatch', message: 'transaction is not balanced apart from fees' });
    }
    const intents = [...(base.intents?.values() ?? [])];
    if (intents.some((it) => it.actions.length > 0)) throw new SolverError({ class: 'invalid_offer', message: 'contract calls are not sponsored' });
    const outputs = intents.flatMap((it) => it.guaranteedUnshieldedOffer?.outputs ?? []);
    for (const r of requireOutputs) {
      if (!outputs.some((o) => o.owner === r.owner && o.type === r.type && o.value === BigInt(r.value))) {
        throw new SolverError({ class: 'invalid_offer', message: `transaction does not pay ${r.value} to the quoted address` });
      }
    }

    return this.wallet.exclusive(async () => {
      const cp = this.wallet.checkpoint();
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      try {
        const paid = sponsorLeg(this.dustPlan(now, Math.max(60_000, o.expiresAt - now.getTime())), base);
        if (paid.dustFee > maxDust) throw new SolverError({ class: 'dust_below_floor', message: `fill needs ${paid.dustFee} Specks, above the ${maxDust} sponsorship cap` });
        const composite = base.merge(await this.seal(paid.own, false));
        const bytes = submittable(composite, this.cfg.sealer.mode, this.wallet.client.proofs);
        // Every submitted transaction is logged with size and DUST before submission.
        // `bytes` is the transaction as a network carries it; the devnet takes it proof-erased.
        console.log(JSON.stringify({ msg: 'submit', solverId: this.cfg.solverId, swapId, bytes: composite.serialize().length, devnetBytes: bytes.length, dustFee: paid.dustFee.toString(), estimatedFee: paid.estimatedFee.toString() }));
        const r = await this.wallet.client.submit(bytes);
        o.sponsored = { txHash: r.txHash, dustFee: paid.dustFee.toString(), bytes: bytes.length };
        this.save();
        this.sponsoredFees.push(paid.dustFee);
        if (this.sponsoredFees.length > 50) this.sponsoredFees.shift();
        this.emit({ kind: 'submitted', swapId, txHash: r.txHash, bytes: bytes.length, dustFee: paid.dustFee.toString(), at: Date.now() });
        return { txHash: r.txHash, dustFee: paid.dustFee, bytes: bytes.length };
      } catch (e) {
        this.wallet.shielded.state = cp.shielded;
        this.wallet.dust.state = cp.dust;
        if (e instanceof SolverError) throw e;
        if (e instanceof InsufficientDust) throw new SolverError({ class: 'dust_below_floor', message: e.message });
        const message = String((e as Error).message ?? e);
        const cls = classifyLedgerError(message);
        throw new SolverError({ class: cls === 'input_spent' ? 'input_spent' : cls === 'expired' ? 'expired' : 'rejected', code: cls, message });
      }
    });
  }

  /**
   * `completeOffer` (balanceFinalizedTransaction → finalizeRecipe → submit): fills a
   * counterparty's offer from our inventory, paying the DUST, optionally taking a fee
   * output from the surplus. The taker flow.
   */
  async completeOffer(offer: string, opts: { fee?: { token: string; amount: bigint; to: ShieldedRecipient }; ttlMs?: number } = {}): Promise<{ txHash: string; dustFee: bigint; bytes: number }> {
    const h = openOffer(offer);
    if (h.proofs !== this.cfg.sealer.mode) throw new SolverError({ class: 'invalid_offer', message: `offer is ${h.proofs}, this solver seals ${this.cfg.sealer.mode}` });
    return this.wallet.exclusive(async () => {
      const cp = this.wallet.checkpoint();
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const plan = this.dustPlan(now, opts.ttlMs ?? 300_000);
      try {
        const leg = balanceSealed(
          { networkId: this.networkId, base: h.tx as SealedTx, shielded: this.wallet.shielded, unshieldedAddress: this.wallet.dust.address, ttl: plan.ttl, now: plan.now, fee: opts.fee },
          plan,
        );
        const composite = (h.tx as SealedTx).merge(await this.cfg.sealer.seal(leg.own));
        const bytes = submittable(composite, this.cfg.sealer.mode, this.wallet.client.proofs);
        const r = await this.wallet.client.submit(bytes);
        return { txHash: r.txHash, dustFee: leg.dustFee, bytes: bytes.length };
      } catch (e) {
        this.wallet.shielded.state = cp.shielded;
        this.wallet.dust.state = cp.dust;
        throw e;
      }
    });
  }

  /**
   * `rfq.accept` (solver_offer): the leg for the accepted quote. Buy side (the
   * user receives NIGHT): the maker leg with the NIGHT output to the quoted
   * address. Sell side (the user receives USDM): a leg spending our USDM into the user's
   * shielded output and the fee outputs, wanting the base to us; the wallet covers that
   * deficit (`balanceSealedTransaction` spending its NIGHT, or its coins of a shielded
   * base).
   */
  async buildOffer(fillId: string, terms: MakeTerms, opts: { background?: boolean } = {}): Promise<MadeOffer> {
    if (terms.give.kind === 'unshielded') {
      if (!terms.receiver.unshielded) throw new SolverError({ class: 'invalid_offer', message: 'receiver.unshielded required' });
      return this.buildMakerOffer(
        { swapId: fillId, give: { token: terms.give.token, amount: terms.give.amount }, want: { token: terms.want.token, amount: terms.want.amount }, fees: terms.fees, giveTo: terms.receiver.unshielded, expiresAt: terms.expiresAt },
        opts,
      );
    }
    return this.buildSellLeg(fillId, terms, opts);
  }

  private async buildSellLeg(fillId: string, terms: MakeTerms, opts: { background?: boolean }): Promise<MadeOffer> {
    const now = Date.now();
    if (terms.expiresAt - now < this.cfg.minOfferMs) throw new SolverError({ class: 'expired', message: `offer TTL ${terms.expiresAt - now} ms is below ${this.cfg.minOfferMs} ms` });
    if (!terms.receiver.shielded) throw new SolverError({ class: 'invalid_offer', message: 'receiver.shielded required' });
    const give = BigInt(terms.give.amount);
    const fees = terms.fees.map((f) => ({ ...f, amount: BigInt(f.amount) }));
    if (fees.some((f) => f.token !== terms.give.token)) throw new SolverError({ class: 'invalid_offer', message: 'fee outputs must be in the token we pay out' });
    const total = give + fees.reduce((s, f) => s + f.amount, 0n);
    return this.wallet.exclusive(async () => {
      const cp = this.wallet.checkpoint();
      try {
        const leg = buildUserOffer({
          networkId: this.networkId,
          ttl: new Date(terms.expiresAt),
          shielded: this.wallet.shielded,
          gives: [{ token: terms.give.token, amount: total, kind: 'shielded' }],
          wants: [
            { token: terms.give.token, amount: give, kind: 'shielded', to: parseRecipient(terms.receiver.shielded!), label: 'receive' },
            ...fees.filter((f) => f.amount > 0n).map((f) => ({ token: f.token, amount: f.amount, kind: 'shielded' as const, to: parseRecipient(f.recipient), label: f.label })),
            // What the user pays us: to our unshielded address, or, for a shielded token (a
            // shielded pair, as a shielded privacy level asks), to our own shielded address.
            { token: terms.want.token, amount: BigInt(terms.want.amount), kind: terms.want.kind, ...(terms.want.kind === 'unshielded' ? { to: this.wallet.dust.address } : {}) },
          ],
        });
        const t0 = performance.now();
        const sealed = await this.seal(leg.tx, opts.background ?? false);
        const proveMs = Math.round(performance.now() - t0);
        const bytes = sealed.serialize();
        const offer = encodeOfferFile(bytes);
        const offerId = offerIdOf(offer);
        this.outstanding.set(fillId, { swapId: fillId, offerId, identifiers: sealed.identifiers(), coins: [], expiresAt: terms.expiresAt, shieldedLeg: hex(bytes) });
        this.save();
        return { swapId: fillId, offer, offerId, tx: hex(bytes), openings: leg.openings, expiresAt: terms.expiresAt, proveMs, bytes: bytes.length, coins: [] };
      } catch (e) {
        this.wallet.shielded.state = cp.shielded;
        this.wallet.dust.state = cp.dust;
        if (e instanceof InsufficientFunds) throw new SolverError({ class: 'insufficient_inventory', message: e.message });
        if (e instanceof SolverError) throw e;
        throw new SolverError({ class: /proof server|unreachable/i.test(String(e)) ? 'proving_unavailable' : 'internal', message: String((e as Error).message ?? e) });
      }
    });
  }

  /**
   * A job (`fill` or `match`): completes user offers with one own leg (deficits
   * from our coins, surplus to us, the fee outputs with their openings, the DUST), and
   * submits. NIGHT is taken from offer-sized lots, never the DUST reserve. With
   * `surplusOnly` (the matcher) nothing of ours is spent but DUST.
   */
  /**
   * Completes the offers of a job with our leg. `expect` bounds what the offers may take
   * from us per token (see `JobExpect`: the quote's or the ladder's terms); an offer
   * outside it, or one that does not settle entirely in its guaranteed section, is
   * refused before any coin is taken. Without `expect` (and without `surplusOnly`) a job
   * could spend anything we hold: callers that pay out pass one.
   */
  async completeJob(fillId: string, offers: string[], fees: SwapFeeOutput[], opts: { surplusOnly?: boolean; ttlMs?: number; maxDust?: bigint; expect?: JobExpect } = {}): Promise<CompletedJob> {
    const handles = offers.map((o) => openOffer(o));
    for (const h of handles) if (h.proofs !== this.cfg.sealer.mode) throw new SolverError({ class: 'invalid_offer', message: `offer is ${h.proofs}, this solver seals ${this.cfg.sealer.mode}` });
    let base: SealedTx;
    try {
      base = mergeAll(handles.map((h) => h.tx as SealedTx));
    } catch (e) {
      throw new SolverError({ class: 'invalid_offer', message: String((e as Error).message) });
    }
    const fallible = fallibleContent(base);
    if (fallible) throw new SolverError({ class: 'invalid_offer', message: `offer has ${fallible}: only guaranteed sections are completed` });
    const night = this.giveToken;
    let nightNeed = 0n;
    for (const [tt, v] of base.imbalances(0)) if (tt.tag === 'unshielded' && tt.raw === night && v < 0n) nightNeed = -v;
    if (opts.expect) {
      const why = expectMismatch(base, opts.expect);
      if (why) throw new SolverError({ class: 'imbalance_mismatch', message: why });
    }
    const ttlMs = opts.ttlMs ?? 300_000;
    let coins: ReturnType<NightInventory['take']> = [];
    if (nightNeed > 0n && !opts.surplusOnly) {
      await this.refreshInventory();
      try {
        coins = this.inventory.take(nightNeed, fillId, Date.now() + ttlMs);
      } catch (e) {
        if (e instanceof InsufficientInventory) throw new SolverError({ class: 'insufficient_inventory', message: e.message });
        throw e;
      }
    }
    return this.wallet.exclusive(async () => {
      const cp = this.wallet.checkpoint();
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const plan = this.dustPlan(now, ttlMs);
      try {
        const leg = completeLeg(
          {
            networkId: this.networkId,
            base,
            shielded: this.wallet.shielded,
            night: { keys: this.wallet.dust, utxos: coins },
            unshieldedAddress: this.wallet.dust.address,
            ttl: plan.ttl,
            // The DUST spends' time: the last block applied (`dustTime`), not the clock.
            now: plan.now,
            fees: fees.map((f) => ({ label: f.label, token: f.token, amount: BigInt(f.amount), to: parseRecipient(f.recipient) })),
            surplusOnly: opts.surplusOnly,
          },
          plan,
        );
        if (opts.maxDust !== undefined && leg.dustFee > opts.maxDust) throw new SolverError({ class: 'dust_below_floor', message: `fill needs ${leg.dustFee} Specks, above the ${opts.maxDust} budget` });
        const composite = base.merge(await this.seal(leg.own, false));
        const bytes = submittable(composite, this.cfg.sealer.mode, this.wallet.client.proofs);
        console.log(JSON.stringify({ msg: 'submit', solverId: this.cfg.solverId, fillId, bytes: composite.serialize().length, devnetBytes: bytes.length, dustFee: leg.dustFee.toString() }));
        const r = await this.wallet.client.submit(bytes);
        this.outstanding.set(fillId, { swapId: fillId, offerId: fillId, identifiers: composite.identifiers(), coins: coins.map(utxoKey), expiresAt: Date.now() + ttlMs });
        this.save();
        return { txHash: r.txHash, tx: hex(composite.serialize()), openings: leg.openings, dustFee: leg.dustFee, bytes: bytes.length };
      } catch (e) {
        this.wallet.shielded.state = cp.shielded;
        this.wallet.dust.state = cp.dust;
        this.inventory.release(fillId);
        if (e instanceof SolverError) throw e;
        if (e instanceof InsufficientDust) throw new SolverError({ class: 'dust_below_floor', message: e.message });
        if (e instanceof InsufficientFunds || e instanceof InsufficientNight) throw new SolverError({ class: 'insufficient_inventory', message: e.message });
        const message = String((e as Error).message ?? e);
        const cls = classifyLedgerError(message);
        throw new SolverError({ class: cls === 'input_spent' ? 'input_spent' : cls === 'expired' ? 'expired' : 'rejected', code: cls, message });
      }
    });
  }

  /** `estimateFee`: Specks for a sealed transaction (accurate for proven ones). */
  estimateFee(tx: SealedTx | string): bigint {
    const t = typeof tx === 'string' ? deserializeSealed(unhex(tx)).tx : tx;
    return t.fees(this.wallet.params);
  }

  /** `dustBudget`: DUST on hand against the recent sponsored cost per fill. */
  dustBudget(): { balance: bigint; perFillEstimate: bigint; fillsCovered: number } {
    const balance = this.wallet.dust.balance(new Date());
    const recent = this.sponsoredFees;
    const perFill = recent.length ? recent.reduce((s, v) => s + v, 0n) / BigInt(recent.length) : 3n * 10n ** 15n;
    return { balance, perFillEstimate: perFill, fillsCovered: Number(balance / (perFill || 1n)) };
  }

  /** `watchSettlement`: resolves when the offer settles, expires or fails on chain. */
  watchSettlement(swapId: string, timeoutMs = 600_000): Promise<MakerStatus> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        off();
        resolve({ kind: 'failed', swapId, stage: 'settle', error: { class: 'internal', message: 'settlement watch timed out' }, at: Date.now() });
      }, timeoutMs);
      const off = this.on((s) => {
        if (s.swapId !== swapId || (s.kind !== 'settled' && s.kind !== 'expired' && s.kind !== 'failed')) return;
        clearTimeout(t);
        off();
        resolve(s);
      });
    });
  }

  release(swapId: string): void {
    this.inventory.release(swapId);
    this.outstanding.delete(swapId);
    this.save();
  }

  outstandingCount(): number {
    return this.outstanding.size;
  }

  snapshot(): MakerInventory {
    const n = this.inventory.snapshot();
    const d = this.dustBudget();
    const shielded: Record<string, string> = {};
    for (const [k, v] of this.wallet.shielded.balances()) shielded[k] = v.toString();
    return {
      solverId: this.cfg.solverId,
      night: { total: n.total.toString(), reserve: n.reserve.toString(), available: n.available.toString(), locked: n.locked.toString(), utxos: n.utxos, lots: n.lots },
      shielded,
      dust: { balance: d.balance.toString(), perFillEstimate: d.perFillEstimate.toString(), fillsCovered: d.fillsCovered },
      outstanding: this.outstanding.size,
      proofs: this.cfg.sealer.mode,
      device: this.cfg.sealer.device,
      at: Date.now(),
    };
  }

  private onBlock(b: ChainBlock): void {
    for (const tx of b.txs) {
      const ids = new Set(tx.identifiers);
      for (const o of this.outstanding.values()) {
        if (!o.identifiers.some((i) => ids.has(i))) continue;
        this.outstanding.delete(o.swapId);
        this.inventory.release(o.swapId);
        if (tx.result === 'failure') {
          this.emit({ kind: 'failed', swapId: o.swapId, stage: 'settle', error: { class: 'fallible', message: tx.error ?? 'transaction failed on chain' }, at: Date.now() });
        } else {
          this.emit({ kind: 'settled', swapId: o.swapId, txHash: tx.hash, height: b.height, time: b.time, bytes: tx.sizeBytes, dustFee: tx.dustFees, result: tx.result, at: Date.now() });
        }
      }
    }
    for (const o of [...this.outstanding.values()]) {
      if (o.expiresAt < b.time) {
        this.outstanding.delete(o.swapId);
        this.inventory.release(o.swapId);
        // In the background (a block is not held up by it), so a failure is caught here:
        // an unhandled rejection would end the process.
        if (o.shieldedLeg)
          void this.wallet
            .exclusive(() => this.wallet.shielded.revert(deserializeSealed(unhex(o.shieldedLeg!)).tx))
            .catch((e) => console.log(JSON.stringify({ msg: 'revert of an expired leg failed', solverId: this.cfg.solverId, swapId: o.swapId, error: String((e as Error)?.message ?? e) })));
        this.emit({ kind: 'expired', swapId: o.swapId, at: Date.now() });
      }
    }
    // Locks held past their time (a lot split that never landed): its coin is free again.
    this.inventory.expire(b.time);
    this.save();
    void this.refreshInventory().catch(() => undefined);
  }

  // Written whole and renamed into place: a crash mid-write leaves the previous file, never half of one.
  private save(): void {
    const path = this.cfg.offersStatePath;
    if (!path) return;
    writeFileSync(`${path}.tmp`, JSON.stringify({ outstanding: [...this.outstanding.values()], locks: this.inventory.dump() }));
    renameSync(`${path}.tmp`, path);
  }

  // No file is a first start. A file that cannot be read stops the solver instead: starting
  // without its locks would offer coins that open offers may still spend.
  private load(): void {
    const path = this.cfg.offersStatePath;
    if (!path) return;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error(`the offers state ${path} could not be read: ${(e as Error).message}`, { cause: e });
    }
    try {
      const s = JSON.parse(text);
      for (const o of s.outstanding ?? []) this.outstanding.set(o.swapId, o);
      this.inventory.restore(s.locks ?? []);
    } catch (e) {
      throw new Error(`the offers state ${path} is not readable (${(e as Error).message}); it is left as it is: move it aside to start without its locks`, { cause: e });
    }
  }
}
