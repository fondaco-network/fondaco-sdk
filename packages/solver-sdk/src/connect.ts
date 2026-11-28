import { DevnetClient, ErasingSealer, HttpProver, NoNightError, ProvingSealer, submittable, WalletRuntime, type ChainClient, type Sealer } from '@fondaco/ledger-kit';
import { parseUnits } from '@fondaco/protocol';
import { IndexerChain, type NetworkConfig } from './chain.js';
import type { MakerSolver } from './maker.js';

export interface ChainConnection {
  client: ChainClient;
  wallet: WalletRuntime;
  sealer: Sealer;
}

/** @deprecated The devnet is one chain among others: `ChainConnection`. */
export type DevnetConnection = ChainConnection;

/**
 * A solver wallet on the devnet (`devnetUrl`) or on a public network (`network`, from
 * `networkFromEnv`). `prover: 'mock'` ships proof-erased legs (devnet only: fast, fees of
 * the erased form); `'http'` proves every leg on a proof server, as a network requires.
 * On a network the wallet's state is kept at `statePath`: a new wallet starts at the head,
 * and one that loses its state cannot see its older coins again.
 */
export async function connectChain(opts: {
  seed: Uint8Array;
  prover: 'mock' | 'http';
  proofServerUrl?: string;
  proveTimeoutMs?: number;
  devnetUrl?: string;
  network?: NetworkConfig | null;
  statePath?: string;
}): Promise<ChainConnection> {
  if (opts.network && opts.prover !== 'http') throw new Error(`${opts.network.networkId} takes proven transactions only: set PROVER=http and a proof server`);
  const client: ChainClient = opts.network ? new IndexerChain(opts.network) : new DevnetClient(opts.devnetUrl ?? 'http://localhost:7300');
  const wallet = await WalletRuntime.create(client, opts.seed, opts.statePath ? { statePath: opts.statePath } : {});
  const sealer: Sealer =
    opts.prover === 'http'
      ? new ProvingSealer(new HttpProver(opts.proofServerUrl ?? 'http://127.0.0.1:6300', 'cpu', opts.proveTimeoutMs ?? 300_000))
      : new ErasingSealer();
  return { client, wallet, sealer };
}

/** A devnet wallet (`connectChain` with `devnetUrl`), its client with the devnet's faucets. */
export async function connectDevnet(opts: { url: string; seed: Uint8Array; prover: 'mock' | 'http'; proofServerUrl?: string; proveTimeoutMs?: number }): Promise<ChainConnection & { client: DevnetClient }> {
  const { url, ...rest } = opts;
  return (await connectChain({ ...rest, devnetUrl: url })) as ChainConnection & { client: DevnetClient };
}

/** The wallet's NIGHT address as its chain writes it (bech32m on a network, hex on the devnet). */
export function nightAddress(conn: ChainConnection): string {
  return conn.client instanceof IndexerChain ? conn.client.address(conn.wallet.dust.address) : conn.wallet.dust.address;
}

/**
 * DUST for the wallet's fees: its NIGHT registered for DUST generation, unless it has DUST
 * already. A new wallet has none, and neither has one whose registrations were cleared (a
 * network fork can clear them), so it registers again. On the devnet NIGHT the wallet
 * lacks comes from the faucet; on a network it throws NoNightError. A proven chain takes the registration proven.
 */
export function registerDust(conn: ChainConnection, night?: bigint): Promise<void> {
  const proven = conn.client.proofs === 'proven';
  return conn.wallet.ensureDust(night, proven ? { seal: async (tx) => submittable(await conn.sealer.seal(tx), conn.sealer.mode, 'proven') } : {});
}

/**
 * DUST, then the reserve and the offer-sized lots (of the token the maker gives). On the
 * devnet the NIGHT comes from the faucet; on a network it must be sent to the wallet (the
 * tNIGHT faucet on Preprod): until it arrives this logs the address every `pollMs` and
 * waits. Idempotent: does nothing once lots exist.
 */
export async function bootstrapWallet(
  solver: MakerSolver,
  conn: ChainConnection,
  opts: { night: bigint; lots: bigint[]; pollMs?: number; log?: (msg: string, f: Record<string, unknown>) => void },
): Promise<void> {
  const proven = conn.client.proofs === 'proven';
  for (;;) {
    try {
      await registerDust(conn, opts.night);
      break;
    } catch (e) {
      if (!(e instanceof NoNightError) || !proven) throw e;
      opts.log?.('no NIGHT yet: send tNIGHT to this address', { address: nightAddress(conn) });
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 30_000));
    }
  }
  await solver.refreshInventory();
  const s = solver.inventory.snapshot();
  // NIGHT: the reserve is the only coin until lots exist. Another token (tSIT) has no
  // reserve: a single coin, as it was minted, is split.
  const reserve = solver.inventory.reserve !== null;
  if (opts.lots.length > 0 && (reserve ? s.lots === 0 : s.utxos <= 1)) await solver.prepareLots(opts.lots, { fromReserve: reserve });
}

/** @deprecated `bootstrapWallet`. */
export const bootstrapDevnet = (solver: MakerSolver, conn: ChainConnection, opts: { night: bigint; lots: bigint[] }) => bootstrapWallet(solver, conn, opts);

/**
 * Offer-sized lots for `bootstrapWallet` (`LOTS`): "200x4,500" is four 200-NIGHT lots and
 * one of 500, in base units; at most 1000. Anything else throws (a bad count would
 * otherwise be NaN, which is no lot at all, or a huge one, which is out of memory).
 */
export function parseLots(spec: string): bigint[] {
  const lots = spec
    .split(',')
    .filter(Boolean)
    .flatMap((part) => {
      const m = /^\s*([0-9]+(?:\.[0-9]+)?)(?:x([0-9]{1,4}))?\s*$/.exec(part);
      if (!m) throw new Error(`LOTS: "${part}" is not <NIGHT>[x<count>]`);
      const size = parseUnits(m[1]!, 6);
      if (size === 0n) throw new Error(`LOTS: "${part}" is a lot of 0 NIGHT`);
      return Array.from({ length: Number(m[2] ?? 1) }, () => size);
    });
  if (lots.length > 1_000) throw new Error(`LOTS: ${lots.length} lots, at most 1000`);
  return lots;
}
