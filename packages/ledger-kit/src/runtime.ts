import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type * as Ledger from '@midnightntwrk/ledger-v9';
import { blockEvents, type ChainBlock, type ChainClient, type TreeRoots } from './devnet-client.js';
import { DustWallet, type NightUtxo } from './dust-wallet.js';
import { hex, L, unhex, type LedgerParameters, type UnprovenTransaction } from './ledger.js';
import { ShieldedWallet } from './shielded-wallet.js';

export interface Checkpoint {
  shielded: Ledger.ZswapLocalState;
  dust: Ledger.DustLocalState;
  cursor: number;
}

export interface RuntimeOptions {
  /**
   * Where the wallet's state is kept between runs. On a network a wallet starts at the head
   * (`ChainClient.snapshot`) and must not lose what it has seen since: it cannot rebuild
   * its coins from a later snapshot.
   */
  statePath?: string;
}

/** No NIGHT to register for DUST: on a network, fund `address` (hex) from the tNIGHT faucet. */
export class NoNightError extends Error {
  constructor(readonly address: string) {
    super(`no NIGHT at ${address} to register for DUST: fund it from the network's tNIGHT faucet`);
    this.name = 'NoNightError';
  }
}

/** The wallet's trees disagree with the chain's: building on them would fail on chain. */
export class StateDivergedError extends Error {
  constructor(readonly height: number, readonly tree: keyof TreeRoots) {
    super(`wallet state diverged from the chain at height ${height} (${tree} tree root)`);
    this.name = 'StateDivergedError';
  }
}

interface SavedState {
  v: 1;
  networkId: string;
  address: string;
  cursor: number;
  shielded: string;
  dust: string;
}

const SAVE_EVERY_MS = 15_000;

/** A Merkle root as the indexer writes it: 32 little-endian bytes. */
const leHex = (n: bigint | undefined) => (n === undefined ? undefined : Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse().toString('hex'));

/** Serializes async sections; the WASM states are values, but the cursor is shared. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * A wallet following a chain (the devnet, or a network through its indexer): shielded
 * and DUST state kept in step with the chain, with checkpoints so a transaction that
 * does not land can be rolled back and the blocks since replayed. Used by the solvers,
 * the treasury and the demo wallet.
 */
export class WalletRuntime {
  readonly shielded: ShieldedWallet;
  readonly dust: DustWallet;
  cursor = 0;
  lastBlock?: ChainBlock;
  /** The last sync failure (a chain that does not answer, or a diverged state). */
  lastError?: Error;
  private readonly lock = new Mutex();
  private timer?: NodeJS.Timeout;
  private running = false;
  private listeners = new Set<(b: ChainBlock) => void>();
  private savedAt = 0;

  private constructor(
    readonly client: ChainClient,
    readonly networkId: string,
    readonly params: LedgerParameters,
    seed: Uint8Array,
    private readonly opts: RuntimeOptions,
  ) {
    this.shielded = new ShieldedWallet(seed);
    this.dust = new DustWallet(seed, params);
  }

  /** Where this wallet's state is kept (`RuntimeOptions.statePath`), if anywhere. */
  get statePath(): string | undefined {
    return this.opts.statePath;
  }

  /**
   * Opens a wallet: from its saved state when there is one; otherwise, on a network, at the
   * chain's head (a new wallet owns nothing older); on the devnet from genesis.
   */
  static async create(client: ChainClient, seed: Uint8Array, opts: RuntimeOptions = {}): Promise<WalletRuntime> {
    const status = await client.status();
    const params = L.LedgerParameters.deserialize(new Uint8Array(Buffer.from(status.params, 'hex')));
    const w = new WalletRuntime(client, status.networkId, params, seed, opts);
    if (opts.statePath && existsSync(opts.statePath)) w.load(opts.statePath);
    else if (client.snapshot) {
      const snap = await client.snapshot(w.dust.address);
      if (snap.zswap) w.shielded.state = w.shielded.state.applyCollapsedUpdate(L.MerkleTreeCollapsedUpdate.deserialize(snap.zswap));
      if (snap.dustCommitment) w.dust.state = w.dust.state.applyCommitmentCollapsedUpdate(L.DustStateMerkleTreeCollapsedUpdate.deserialize(snap.dustCommitment));
      if (snap.dustGeneration) w.dust.state = w.dust.state.applyGenerationCollapsedUpdate(L.DustStateMerkleTreeCollapsedUpdate.deserialize(snap.dustGeneration));
      w.cursor = snap.height + 1;
      w.save();
    }
    return w;
  }

  private load(path: string): void {
    const s = JSON.parse(readFileSync(path, 'utf8')) as SavedState;
    if (s.v !== 1 || s.networkId !== this.networkId) throw new Error(`${path} is a wallet state for ${s.networkId}, not ${this.networkId}`);
    if (s.address !== this.dust.address) throw new Error(`${path} is the state of another wallet (another seed)`);
    this.shielded.state = L.ZswapLocalState.deserialize(unhex(s.shielded));
    this.dust.state = L.DustLocalState.deserialize(unhex(s.dust));
    this.cursor = s.cursor;
  }

  /** Writes the state now (atomically; readable by this user only). Called as blocks are applied and on `stop`. */
  save(): void {
    const path = this.opts.statePath;
    if (!path) return;
    const s: SavedState = { v: 1, networkId: this.networkId, address: this.dust.address, cursor: this.cursor, shielded: hex(this.shielded.serialize()), dust: hex(this.dust.serialize()) };
    writeFileSync(`${path}.tmp`, JSON.stringify(s), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    this.savedAt = Date.now();
  }

  // The Zswap and DUST commitment trees only grow, so after every block their roots must be
  // the chain's. The generation tree's entries also change in place (dtime updates), and a
  // snapshot already carries changes from blocks after its height: it agrees again once
  // those blocks are replayed, so it is checked only at the head.
  private verify(b: ChainBlock, atHead: boolean): void {
    const r = b.roots;
    if (!r) return;
    const mine: TreeRoots = { zswap: leHex(this.shielded.state.merkleTreeRoot), dustCommitment: leHex(this.dust.state.commitmentTreeRoot()) };
    if (atHead) mine.dustGeneration = leHex(this.dust.state.generatingTreeRoot());
    for (const tree of Object.keys(mine) as (keyof TreeRoots)[]) {
      if (r[tree] !== undefined && mine[tree] !== undefined && r[tree] !== mine[tree]) throw new StateDivergedError(b.height, tree);
    }
  }

  onBlock(fn: (b: ChainBlock) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  sync(waitMs = 0): Promise<number> {
    return this.lock.run(async () => {
      for (;;) {
        const blocks = await this.client.blocks(this.cursor, waitMs, 200);
        if (blocks.length === 0) {
          if (this.lastBlock) this.verify(this.lastBlock, true);
          if (Date.now() - this.savedAt > SAVE_EVERY_MS) this.save();
          return this.cursor;
        }
        for (const b of blocks) {
          // A block that fails is undone, so the state stays that of the cursor (and a
          // later save does not keep half of it).
          const cp = this.checkpoint();
          try {
            this.shielded.applyEvents(blockEvents(b));
            this.dust.applyEvents(blockEvents(b));
            this.verify(b, false);
          } catch (e) {
            this.shielded.state = cp.shielded;
            this.dust.state = cp.dust;
            throw e;
          }
          this.cursor = b.height + 1;
          this.lastBlock = b;
          for (const l of this.listeners) l(b);
        }
        waitMs = 0;
      }
    });
  }

  start(intervalMs = 500): void {
    this.running = true;
    const loop = async () => {
      try {
        await this.sync(0);
        this.lastError = undefined;
      } catch (e) {
        // A chain that does not answer is retried on the next tick; a diverged state is
        // retried too, but reported once: nothing built on it would land.
        if (e instanceof StateDivergedError && this.lastError?.message !== e.message) console.error(JSON.stringify({ msg: 'wallet', error: e.message }));
        this.lastError = e as Error;
      }
      if (this.running) this.timer = setTimeout(loop, intervalMs);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.save();
  }

  /** Runs `fn` with sync paused; `fn` may build transactions against a stable state. */
  exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.lock.run(fn);
  }

  checkpoint(): Checkpoint {
    return { shielded: this.shielded.state, dust: this.dust.state, cursor: this.cursor };
  }

  /** Restores a checkpoint and replays every block since it. */
  async rollback(cp: Checkpoint): Promise<void> {
    await this.lock.run(() => {
      this.shielded.state = cp.shielded;
      this.dust.state = cp.dust;
      this.cursor = cp.cursor;
    });
    await this.sync(0);
  }

  /** Blocks until the chain is past `height` and this wallet has applied it. */
  async waitForHeight(height: number, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.cursor <= height) {
      if (Date.now() > deadline) throw new Error(`timeout waiting for height ${height}`);
      await this.sync(1000);
    }
  }

  async chainHeight(): Promise<number> {
    return (await this.client.status()).height;
  }

  isRegistered(u: NightUtxo): boolean {
    const nonce = L.dustInitialNonce(BigInt(u.outputNo), u.intentHash);
    return this.dust.state.utxos.some((d) => d.backingNight === nonce);
  }

  /** This wallet's NIGHT, each with whether it generates DUST for it. */
  async nightUtxos(): Promise<NightUtxo[]> {
    const night = L.nativeToken().raw;
    const utxos = await this.client.nightUtxos(this.dust.address);
    return utxos.filter((u) => u.type === night).map((u) => ({ ...u, registered: this.isRegistered(u) }));
  }

  /** This wallet's unshielded outputs of `token`, or of every token (NIGHT among them). */
  async unshieldedUtxos(token?: string): Promise<NightUtxo[]> {
    const utxos = await this.client.nightUtxos(this.dust.address);
    return token === undefined ? utxos : utxos.filter((u) => u.type === token);
  }

  /**
   * The time a DUST spend declares: the last block this wallet applied, in whole seconds
   * (`fallback`, the wall clock, before any). A node checks the spend against its DUST
   * trees as they were at that time, and this wallet's trees are those after that block;
   * a later time fails (InvalidDustSpendProof) once anyone's DUST changes in between, and
   * on a network the indexer serves only finalized blocks, some behind the node. Times
   * back to the ledger's grace period (3 h on Preprod) are accepted.
   */
  dustTime(fallback = new Date()): Date {
    return new Date(Math.floor((this.lastBlock?.time ?? fallback.getTime()) / 1000) * 1000);
  }

  /**
   * DUST for fees: NIGHT registered for DUST generation, if the wallet has no DUST. On the
   * devnet the NIGHT comes from the faucet and is claimed; on a network it must already be
   * there (the tNIGHT faucet), and the registration is proven by `seal` (bytes as the chain
   * takes them).
   *
   * Only the largest unregistered UTXO is registered. A registration re-outputs its inputs
   * as one UTXO, so registering all of a wallet's would undo a maker's lots; and under
   * ledger 9's costs a registration of two inputs already takes the node longer to check
   * than its size allows (17.9 ms in 644 bytes against Preprod's 15 ms: FeeCalculation,
   * 231). A wallet whose registrations a fork cleared has several, its
   * lots among them.
   */
  async ensureDust(nightAmount = 1_000_000_000_000n, opts: { seal?: (tx: UnprovenTransaction) => Promise<Uint8Array> } = {}): Promise<void> {
    await this.sync(0);
    if (this.dust.state.utxos.length > 0) return;
    let utxos = await this.nightUtxos();
    if (utxos.length === 0) {
      if (!this.client.faucetNight) throw new NoNightError(this.dust.address);
      await this.client.faucetNight(this.dust.address, nightAmount);
      const claim = this.dust.buildClaim(this.networkId, nightAmount);
      await this.client.submit(claim.serialize());
      await this.waitForHeight(await this.chainHeight());
      utxos = await this.nightUtxos();
      if (utxos.length === 0) throw new Error('NIGHT claim did not produce a UTXO');
    }
    const unregistered = utxos.filter((u) => !u.registered).sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0)).slice(0, 1);
    if (unregistered.length > 0) {
      // Registration pays its fee from DUST the UTXO generated since creation. The ledger
      // counts in whole seconds, so let a few pass and declare a whole-second ctime.
      const newest = Math.max(...unregistered.map((u) => u.ctime.getTime()));
      const wait = newest + 3000 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const now = new Date(Math.floor(Date.now() / 1000) * 1000);
      const reg = this.dust.buildRegistration(this.networkId, unregistered, this.params, now);
      const { txHash } = await this.client.submit(opts.seal ? await opts.seal(reg) : reg.eraseProofs().serialize());
      const st = await this.client.waitForTx([txHash], 180_000);
      if (st.status !== 'finalized') throw new Error(`DUST registration ${txHash}: ${st.status}${'error' in st ? ` (${st.error})` : ''}`);
      await this.waitForHeight(st.height);
    }
    if (this.dust.state.utxos.length === 0) throw new Error('DUST registration did not produce DUST');
  }
}
