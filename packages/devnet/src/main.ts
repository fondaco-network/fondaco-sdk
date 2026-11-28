import { swapTokens, testTokens } from '@fondaco/ledger-kit';
import { parseUnits } from '@fondaco/protocol';
import { CelestiaMock } from './celestia.js';
import { Chain } from './chain.js';
import { createDevnetServer } from './server.js';

export { Chain, SubmitRejected, type PublicTxView } from './chain.js';
export { CelestiaMock } from './celestia.js';

export interface DevnetOptions {
  port: number;
  /**
   * The interface to listen on: loopback by default, so nothing beyond this machine reaches
   * the faucet and the mint. `0.0.0.0` (or `::`) where other hosts must reach it, such as
   * the devnet's container in infra/docker-compose.yml.
   */
  host: string;
  networkId: string;
  blockTimeMs: number;
  celestiaBlockMs: number;
  adminKey: string;
  faucetAmount: bigint;
}

export function defaultDevnetOptions(env = process.env): DevnetOptions {
  return {
    port: Number(env.DEVNET_PORT ?? 7300),
    host: env.DEVNET_HOST ?? '127.0.0.1',
    networkId: env.NETWORK_ID ?? 'undeployed',
    blockTimeMs: Number(env.BLOCK_MS ?? 1000),
    celestiaBlockMs: Number(env.CELESTIA_BLOCK_MS ?? 2000),
    adminKey: env.DEVNET_ADMIN_KEY ?? 'devnet-admin',
    faucetAmount: parseUnits(env.FAUCET_AMOUNT ?? '1000', 6),
  };
}

export async function startDevnet(opts: DevnetOptions) {
  const p1 = swapTokens();
  const tokens = [...Object.values(testTokens()), p1.USDM, p1.NIGHT];
  const chain = new Chain({ networkId: opts.networkId, blockTimeMs: opts.blockTimeMs, tokens, faucetAmount: opts.faucetAmount });
  const celestia = new CelestiaMock(opts.celestiaBlockMs);
  // The explorer URL names the port the server got, which differs from `opts.port` when that is 0.
  const server = createDevnetServer(chain, celestia, { adminKey: opts.adminKey, publicUrl: () => url });
  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const port = (server.address() as { port: number }).port;
  const name = opts.host === '0.0.0.0' || opts.host === '::' ? 'localhost' : opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  const url = `http://${name}:${port}`;
  chain.start();
  celestia.start();
  return {
    chain,
    celestia,
    url,
    async stop() {
      chain.stop();
      celestia.stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = defaultDevnetOptions();
  const d = await startDevnet(opts);
  console.log(`devnet ${opts.networkId} on ${d.url} (block ${opts.blockTimeMs} ms); tokens:`);
  for (const t of d.chain.config.tokens) console.log(`  ${t.symbol} ${t.raw}`);
}
