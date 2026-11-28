import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { defaultDevnetOptions, startDevnet } from '../src/main.js';

// Where the devnet listens: loopback unless told otherwise (its faucet and mint answer
// anyone who reaches it), and the URLs it hands out name the port it actually got.

test('the devnet listens on loopback by default and names the port it got', async () => {
  const d = await startDevnet({ ...defaultDevnetOptions({}), port: 0, blockTimeMs: 200, celestiaBlockMs: 1_000 });
  try {
    const port = Number(new URL(d.url).port);
    assert.ok(port > 0);
    assert.equal(new URL(d.url).hostname, '127.0.0.1');
    const status = (await (await fetch(`${d.url}/api/status`)).json()) as { explorerUrl: string };
    assert.equal(status.explorerUrl, `http://127.0.0.1:${port}/explorer`);
    // A clients' usual name for it, `localhost`, still reaches it.
    assert.equal((await fetch(`http://localhost:${port}/api/status`)).status, 200);
    // Not on another interface of this machine.
    const other = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (other) await assert.rejects(fetch(`http://${other.address}:${port}/api/status`, { signal: AbortSignal.timeout(2_000) }));
  } finally {
    await d.stop();
  }
});
