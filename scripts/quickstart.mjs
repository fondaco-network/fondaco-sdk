#!/usr/bin/env node
// Both quickstarts, headless, as CI runs them (docs/devex.md §7): the wallet's demo swap,
// then the solver's 50 dry-run quotes through the Python pricer, graded by the admission
// checks. Needs `npm run build` and python3. Exits non-zero when either fails.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = process.env.PRICER_PORT ?? '18080';

function run(label, cmd, args, env = {}) {
  console.log(`\n== ${label}: ${cmd} ${args.join(' ')}`);
  const p = spawn(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
  return once(p, 'exit').then(([code]) => {
    if (code !== 0) throw new Error(`${label} exited ${code}`);
  });
}

async function waitForPricer(url, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      // Any HTTP answer means it listens (it serves POST only).
      await fetch(url, { method: 'GET' });
      return;
    } catch {
      if (Date.now() > end) throw new Error(`the pricer did not start on ${url}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

let pricer;
try {
  await run('wallet quickstart', process.execPath, ['examples/wallet-quickstart/quickstart.mjs']);

  pricer = spawn('python3', ['examples/solver-quickstart/pricer.py'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, PORT: port } });
  pricer.on('error', (e) => console.error(`python3: ${e.message}`));
  const url = `http://127.0.0.1:${port}/price`;
  await waitForPricer(url);
  await run('solver quickstart', process.execPath, ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', 'examples/solver-quickstart/solver.ts'], { PRICER_URL: url });
  console.log('\nBoth quickstarts passed.');
} catch (e) {
  console.error(`\n${e.message}`);
  process.exitCode = 1;
} finally {
  pricer?.kill();
}
