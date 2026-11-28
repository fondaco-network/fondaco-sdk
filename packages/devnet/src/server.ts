import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { unhex } from '@fondaco/ledger-kit';
import type { CelestiaMock } from './celestia.js';
import { SubmitRejected, type Chain } from './chain.js';

export interface ServerOptions {
  adminKey: string;
  /** The devnet's own origin, known once it listens. */
  publicUrl: () => string;
}

export function createDevnetServer(chain: Chain, celestia: CelestiaMock, opts: ServerOptions): Server {
  return createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    try {
      await route(chain, celestia, opts, req, res);
    } catch (e) {
      if (e instanceof SubmitRejected) return json(res, 400, { code: e.code, message: e.message });
      json(res, 500, { code: 'internal', message: String((e as Error).message ?? e) });
    }
  });
}

async function route(chain: Chain, celestia: CelestiaMock, opts: ServerOptions, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  const m = req.method;

  if (m === 'GET' && p === '/api/status') return json(res, 200, { ...chain.status(), explorerUrl: `${opts.publicUrl()}/explorer` });
  if (m === 'GET' && p === '/api/blocks') {
    const from = Number(url.searchParams.get('from') ?? 0);
    const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 10_000);
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 500);
    await chain.waitForHeight(from, wait);
    return json(res, 200, chain.blocksFrom(from, limit));
  }
  if (m === 'POST' && p === '/api/tx') {
    const body = await readJson(req);
    return json(res, 200, chain.submit(unhex(body.tx)));
  }
  if (m === 'GET' && p.startsWith('/api/tx/')) return json(res, 200, chain.txStatus(p.slice('/api/tx/'.length)));
  if (m === 'POST' && p === '/api/nullifiers') {
    const body = await readJson(req);
    return json(res, 200, { spent: chain.spent(body.nullifiers ?? []) });
  }
  if (m === 'GET' && p.startsWith('/api/utxos/')) return json(res, 200, chain.nightUtxos(p.slice('/api/utxos/'.length)));
  if (m === 'POST' && p === '/api/faucet/night') {
    const body = await readJson(req);
    chain.distributeNight(body.address, BigInt(body.amount));
    return json(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/faucet/shielded') {
    const body = await readJson(req);
    return json(res, 200, chain.faucet(body, body.token));
  }
  if (m === 'POST' && p === '/api/admin/mint') {
    if (req.headers.authorization !== `Bearer ${opts.adminKey}`) return json(res, 401, { code: 'unauthorized', message: 'mint requires the owner key' });
    const body = await readJson(req);
    return json(res, 200, chain.mint(body, body.token, BigInt(body.amount)));
  }
  if (m === 'POST' && p === '/celestia') {
    const body = await readJson(req);
    try {
      return json(res, 200, { jsonrpc: '2.0', id: body.id, result: celestia.handle(body.method, body.params ?? []) });
    } catch (e: any) {
      return json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: e.code ?? -32000, message: e.message } });
    }
  }
  if (m === 'GET' && p.startsWith('/explorer/tx/')) {
    const view = chain.publicTx(p.slice('/explorer/tx/'.length));
    if (!view) return json(res, 404, { code: 'not_found', message: 'unknown transaction' });
    if (url.searchParams.get('format') === 'json' || req.headers.accept?.includes('application/json')) return json(res, 200, view);
    return html(res, explorerTxPage(view));
  }
  if (m === 'GET' && (p === '/explorer' || p === '/')) return html(res, explorerIndex(chain));
  json(res, 404, { code: 'not_found', message: `${m} ${p}` });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function html(res: ServerResponse, body: string) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function explorerIndex(chain: Chain): string {
  const rows = chain
    .recentTxs(50)
    .map((t) => `<tr><td>${t.height}</td><td><a href="/explorer/tx/${t.hash}">${esc(t.hash.slice(0, 18))}…</a></td><td>${t.result}</td><td>${t.nullifiers.length}</td><td>${t.commitments.length}</td></tr>`)
    .join('');
  return `<!doctype html><meta charset="utf-8"><title>devnet explorer</title><body style="font-family:monospace">
<h1>devnet explorer</h1><p>height ${chain.height}</p>
<table border="1" cellpadding="4"><tr><th>height</th><th>tx</th><th>result</th><th>nullifiers</th><th>commitments</th></tr>${rows}</table></body>`;
}

function explorerTxPage(t: ReturnType<Chain['publicTx']> & {}): string {
  const list = (xs: string[]) => xs.map((x) => `<li>${esc(x)}</li>`).join('');
  const deltas = Object.entries(t.deltas).map(([k, v]) => `<li>${esc(k)}: ${esc(v)}</li>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>tx ${esc(t.hash.slice(0, 12))}</title><body style="font-family:monospace">
<h1>Transaction ${esc(t.hash)}</h1><p>height ${t.height} · ${new Date(t.time).toISOString()} · ${t.result}</p>
<h2>Per-token deltas</h2><ul>${deltas || '<li>none (balanced)</li>'}</ul>
<h2>Nullifiers</h2><ul>${list(t.nullifiers)}</ul>
<h2>Commitments</h2><ul>${list(t.commitments)}</ul>
<h2>DUST spends (fees are public)</h2><ul>${t.dustSpends.map((d) => `<li>fee ${d.vFee} specks</li>`).join('')}</ul>
<h2>Unshielded inputs and outputs (public by design)</h2><ul>${
    [...t.unshielded.inputs.map((u) => `<li>in: ${esc(u.value)} of ${esc(u.type.slice(0, 8))}… from ${esc(u.owner)}</li>`), ...t.unshielded.outputs.map((u) => `<li>out: ${esc(u.value)} of ${esc(u.type.slice(0, 8))}… to ${esc(u.owner)}</li>`)].join('') || '<li>none</li>'
  }</ul>
<p>Shielded amounts, owners and counterparties are not part of the public transaction.</p></body>`;
}
