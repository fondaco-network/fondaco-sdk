// Serves the quickstart page on loopback, with the SDK as the relay serves it to the web
// swap: tsc's ES modules and @noble as published, resolved by an import map. No bundler.
// After `npm run build`: `node examples/wallet-quickstart/serve.mjs`, then open the URL.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const port = Number(process.env.PORT ?? 5173);

// URL prefix → directory. Nothing outside these is served.
const mounts = {
  '/pkg/wallet-sdk/': join(root, 'packages/wallet-sdk/dist/src'),
  '/pkg/connector/': join(root, 'packages/connector/dist/src'),
  '/pkg/protocol/': join(root, 'packages/protocol/dist/src'),
  '/pkg/noble-curves/': join(root, 'node_modules/@noble/curves/esm'),
  '/pkg/noble-hashes/': join(root, 'node_modules/@noble/hashes/esm'),
  '/': here,
};

export const importMap = {
  imports: {
    '@fondaco/wallet-sdk': '/pkg/wallet-sdk/index.js',
    '@fondaco/connector': '/pkg/connector/index.js',
    '@fondaco/protocol/bech32m': '/pkg/protocol/bech32m.js',
    '@fondaco/protocol/envelope': '/pkg/protocol/envelope.js',
    '@fondaco/protocol/receipt': '/pkg/protocol/receipt.js',
    // @noble's modules name each other with and without `.js` (as the relay's map says).
    '@noble/curves/': '/pkg/noble-curves/',
    '@noble/curves/secp256k1': '/pkg/noble-curves/secp256k1.js',
    '@noble/hashes/': '/pkg/noble-hashes/',
    '@noble/hashes/crypto': '/pkg/noble-hashes/crypto.js',
    '@noble/hashes/hmac': '/pkg/noble-hashes/hmac.js',
    '@noble/hashes/sha2': '/pkg/noble-hashes/sha2.js',
    '@noble/hashes/utils': '/pkg/noble-hashes/utils.js',
  },
};

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  const [prefix, dir] = Object.entries(mounts).find(([p]) => path.startsWith(p));
  const rel = path === '/' ? 'index.html' : path.slice(prefix.length);
  const file = normalize(join(dir, rel));
  if (file !== dir && !file.startsWith(dir + sep)) return res.writeHead(403).end();
  try {
    let body = await readFile(file);
    if (file.endsWith('index.html')) body = Buffer.from(body.toString('utf8').replace('<!-- importmap -->', `<script type="importmap">${JSON.stringify(importMap)}</script>`));
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`wallet quickstart: http://127.0.0.1:${port}/  (demo relay; ?relay=https://…&app=… for a real one)`));
