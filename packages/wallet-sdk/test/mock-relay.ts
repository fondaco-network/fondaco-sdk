import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { Duplex } from 'node:stream';
import type { ConnectedAPI } from '@fondaco/connector';
import { attestationPayload, bech32mEncode, feeAmounts, feeBase, quoteDigest, quotesDigest, signFillReceipt, signingKeyFromSecret, signPayload, signQuote, type AttestationFields, type FillReceipt, type FillReceiptFields, type QuoteFields, type Token } from '@fondaco/protocol';
import type { Accepted, FillStatus, Quote, QuoteResponse } from '../src/index.js';
import { unhex } from '../src/index.js';

// A stand-in for Relay 1.0's public API (apps/relay `/api/v2`) on node:http: records
// every request with its headers and body, answers with the relay's shapes, and serves
// the fill-status WebSocket (`/relay/v1/client?fill=`) with a minimal RFC 6455 upgrade
// that pushes text frames. Scenarios set `accepts`, `fills` and `refuseWs`.

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: any;
}

export const USDM = 'aa'.repeat(32);
export const NIGHT = '00'.repeat(32);
export const SNIGHT = '55'.repeat(32);
export const TSSIT = '77'.repeat(32);
export const TSIT = '88'.repeat(32);
export const usdm: Token = { token: USDM, type: 'SHIELDED' };
export const night: Token = { token: NIGHT, type: 'UNSHIELDED' };
/** The tokens the mock lists, beside USDM and NIGHT: SNIGHT (NIGHT's shielded form when `forms` says so), tsSIT, tSIT. */
const TOKENS = [
  { symbol: 'USDM', raw: USDM, decimals: 6, kind: 'shielded' },
  { symbol: 'NIGHT', raw: NIGHT, decimals: 6, kind: 'unshielded' },
  { symbol: 'SNIGHT', raw: SNIGHT, decimals: 6, kind: 'shielded' },
  { symbol: 'tsSIT', raw: TSSIT, decimals: 6, kind: 'shielded' },
  { symbol: 'tSIT', raw: TSIT, decimals: 6, kind: 'unshielded' },
] as const;
const tokenOf = (x: string): Token => {
  const t = TOKENS.find((t) => t.symbol === x || t.raw === x) ?? TOKENS[1];
  return { token: t.raw, type: t.kind === 'shielded' ? 'SHIELDED' : 'UNSHIELDED' };
};

// The mock relay's signing key, and the key of the one solver that signs a firm quote.
export const RELAY_KEY = signingKeyFromSecret('2e'.repeat(32));
export const SOLVER_KEY = signingKeyFromSecret('1f'.repeat(32));

/** What `/network` answers: the relay's key and network, the tokens with their kinds. */
export const networkInfo = (paused = false, forms: Record<string, string> = {}) => ({
  protocol: 'si-relay/2',
  region: 'home-1',
  home: 'home-1',
  relayPublicKey: RELAY_KEY.verifyingKey,
  networkId: 'undeployed',
  tokens: TOKENS.map((t) => (forms[t.symbol] ? { ...t, shieldedForm: forms[t.symbol] } : t)),
  privacyLevels: ['public', 'shielded', 'compliant'],
  fees: { protocol_bps: '4', channel_share_pct: '30', min_payout_usdm: '1' },
  referenceMid: ['2500000', '100000000'],
  ladders: [],
  solversConnected: 2,
  paused,
});

/** How a scenario changes the default response; the result is still a valid, attested one. */
export interface RfqOverrides {
  /** A quote's `wantAmount`, by quoteId (`q-1` the firm quote, `q-2` the indicative one). */
  want?: Record<string, string>;
  /** No quotes at all. */
  none?: boolean;
}

/**
 * The relay's answer to an RFQ, in the envelope's form: an indicative quote (`q-2`, from
 * a ladder, `user_offer`) and a firm one (`q-1`, signed by its solver, `solver_offer`),
 * best first, with the attestation signed by `RELAY_KEY`. Only the settlements the
 * request offers are quoted.
 */
export function rfqResponse(body: any, over: RfqOverrides = {}): Omit<QuoteResponse, 'privacy' | 'resolved'> & { privacy?: string } {
  const pair = { give: tokenOf(body.pair.give), want: tokenOf(body.pair.want) };
  const feeDecl = { token: usdm, protocolBps: 4, appBps: 0 };
  const terms = { network: 'undeployed', relay: RELAY_KEY.verifyingKey, requestId: 'rq-home-1-abc', appId: body.appId as string, pair, giveAmount: body.giveAmount as string, feeDecl };
  const offered: string[] = body.settlements ?? ['solver_offer', 'user_offer'];
  const all: (QuoteFields & { source: Quote['source']; spreadBps: number })[] = [
    { ...terms, quoteId: 'q-2', solverId: 'solver-b', wantAmount: over.want?.['q-2'] ?? '480000000', settlement: 'user_offer', expiresAt: Date.now() + 60_000, uses: [], firm: false, source: 'ladder', spreadBps: 32 },
    { ...terms, quoteId: 'q-1', solverId: 'solver-a', wantAmount: over.want?.['q-1'] ?? '470000000', settlement: 'solver_offer', expiresAt: Date.now() + 30_000, uses: [], firm: true, source: 'rfq', spreadBps: 240 },
  ];
  const ranked = (over.none ? [] : all.filter((q) => offered.includes(q.settlement))).sort((a, b) => (BigInt(b.wantAmount) > BigInt(a.wantAmount) ? 1 : -1));
  const quotes: Quote[] = ranked.map(({ source, spreadBps, ...q }, i) => ({ ...q, ...(q.firm ? { solverSig: signQuote(q, SOLVER_KEY) } : {}), quoteDigest: quoteDigest(q), source, fees: { protocol: '10000', app: '0' }, spreadBps, best: i === 0 }));
  const fields: AttestationFields = { network: terms.network, requestId: terms.requestId, appId: terms.appId, pair, giveAmount: terms.giveAmount, feeDecl, quotesReceived: quotes.length, quotesDigest: quotesDigest(quotes.map((q) => q.quoteDigest)), best: quotes[0]?.quoteDigest ?? null, at: Date.now() };
  return { requestId: terms.requestId, quotes, attestation: { ...fields, relaySig: signPayload(attestationPayload(fields), RELAY_KEY) }, solversAsked: 3, referenceMid: ['2500000', '100000000'], clientToken: 'ct-1', privacy: body.privacy ?? 'public' };
}

export interface MockFill {
  states: Partial<FillStatus>[];
  /** Index of the current state; GETs advance it when there is no socket. */
  i: number;
}

export async function mockRelay() {
  const calls: Recorded[] = [];
  const accepts = new Map<string, Accepted>();
  const fills = new Map<string, MockFill>();
  const sockets = new Set<Duplex>();
  // `wsPrefix`: raw text frames the status socket sends before the fill's states;
  // `eventsFail`: client stage reports get a 500.
  // `over`: changes to the default RFQ response (still valid); `rfqResponse`: a response
  // served as it is, valid or not.
  // `forms`: shielded forms `/network` lists; `refusePrivacy`: the relay's own
  // `privacy_unavailable` for every shielded request; `disclosures`: records left by fill id.
  const state = { paused: false, refuseWs: false, wsPushMs: 15, rfqResponse: undefined as unknown, over: {} as RfqOverrides, wsPrefix: [] as string[], eventsFail: false, forms: {} as Record<string, string>, refusePrivacy: undefined as undefined | { shieldedPair: { give: string; want: string } | null }, disclosureFail: false };
  const disclosures = new Map<string, string>();
  // Receipts: on by default for every finalized fill accepted here. `receiptFields` changes
  // the fields before they are signed (a valid signature over other terms), `receiptAfter`
  // the receipt after (a signature that no longer covers it), `receipts: false` sends none.
  const receiptHooks = { receipts: true, receiptFields: (f: FillReceiptFields) => f, receiptAfter: (r: FillReceipt) => r };

  // The receipt comes with a GET that carries the client token, never on the status stream.
  const status = (fillId: string, s: Partial<FillStatus>, withReceipt = false): FillStatus => {
    const st: FillStatus = {
      fillId,
      requestId: 'rq-home-1-abc',
      state: 'accepted',
      solverId: 'solver-a',
      settlement: 'solver_offer',
      quotesReceived: 2,
      txId: null,
      explorerUrl: null,
      error: null,
      timings: {},
      ...s,
    };
    const acc = acceptedQuotes.get(fillId);
    if (st.state !== 'finalized' || !acc || !withReceipt || !receiptHooks.receipts || 'receipt' in s) return st;
    const { q, body } = acc;
    const fields = receiptHooks.receiptFields({
      network: q.network,
      relay: RELAY_KEY.verifyingKey,
      fillId,
      requestId: q.requestId,
      quoteDigest: q.quoteDigest,
      pair: q.pair,
      giveAmount: q.giveAmount,
      wantAmount: q.wantAmount,
      feeAmounts: (({ protocol, app }) => ({ protocol: protocol.toString(), app: app.toString() }))(feeAmounts(feeBase(q.pair, q.feeDecl, BigInt(q.giveAmount), BigInt(q.wantAmount)), q.feeDecl)),
      settlement: q.settlement,
      solverId: q.solverId,
      privacy: body.privacy ?? 'public',
      txId: st.txId ?? '',
      finalizedAt: st.timings.finalized ?? 1_790_000_000_000,
    });
    return { ...st, receipt: receiptHooks.receiptAfter({ ...fields, relaySig: signFillReceipt(fields, RELAY_KEY) }) };
  };

  // Accepts are scripted by quoteId; the client names a quote by its digest.
  const quoteIds = new Map<string, string>();
  // Every quote served, by digest, with its request; and the quote each fill accepted.
  const served = new Map<string, { q: Quote; body: any }>();
  const acceptedQuotes = new Map<string, { q: Quote; body: any }>();
  const quoteResponse = (body: any) => {
    const r = rfqResponse(body, state.over);
    for (const q of r.quotes) {
      quoteIds.set(q.quoteDigest, q.quoteId);
      served.set(q.quoteDigest, { q, body });
    }
    return r;
  };

  const route = (c: Recorded): [number, unknown] => {
    const m = `${c.method} ${c.path}`;
    let x: RegExpMatchArray | null;
    if (m === 'GET /api/v2/network') return [200, networkInfo(state.paused, state.forms)];
    if (m === 'POST /api/v2/rfq') {
      if (state.paused) return [503, { error: 'paused' }];
      if (state.refusePrivacy && ['shielded', 'compliant'].includes(c.body.privacy)) return [400, { error: 'privacy needs shielded tokens', code: 'privacy_unavailable', privacy: c.body.privacy, unshielded: ['want'], shieldedPair: state.refusePrivacy.shieldedPair }];
      if (c.headers['x-si-app-key'] === undefined && c.body.appId !== 'si-web') return [401, { error: 'app key required' }];
      return [200, state.rfqResponse ?? quoteResponse(c.body)];
    }
    // Like the relay: the request's client token, or 403.
    if (/^POST \/api\/v2\/(rfq\/[^/]+\/accept|fills\/[^/]+\/(offer|sponsor|events|disclosure))$/.test(m) && c.headers['x-si-client-token'] !== 'ct-1')
      return [403, { error: 'client token required' }];
    if ((x = m.match(/^POST \/api\/v2\/rfq\/([^/]+)\/accept$/))) {
      const a = accepts.get(quoteIds.get(c.body.quoteDigest) ?? '');
      const sv = served.get(c.body.quoteDigest);
      if (a && sv) acceptedQuotes.set(a.fillId, sv);
      return a ? [200, a] : [404, { error: 'unknown quote' }];
    }
    if ((x = m.match(/^POST \/api\/v2\/fills\/([^/]+)\/disclosure$/))) {
      if (state.disclosureFail) return [409, { error: 'a disclosure record is posted once the fill is finalized' }];
      disclosures.set(decodeURIComponent(x[1]!), c.body.record);
      return [200, { fillId: x[1], bytes: c.body.record.length, sha256: createHash('sha256').update(c.body.record).digest('hex') }];
    }
    if ((x = m.match(/^GET \/api\/v2\/fills\/([^/]+)\/disclosure$/))) {
      const r = disclosures.get(decodeURIComponent(x[1]!));
      return r ? [200, { fillId: x[1], record: r, sha256: createHash('sha256').update(r).digest('hex'), postedAt: 1 }] : [404, { error: 'no disclosure record for this fill' }];
    }
    if ((x = m.match(/^POST \/api\/v2\/fills\/([^/]+)\/events$/))) return state.eventsFail ? [500, { error: 'events down' }] : [200, { ok: true }];
    if ((x = m.match(/^POST \/api\/v2\/fills\/([^/]+)\/sponsor$/))) return typeof c.body.tx === 'string' ? [200, { txId: 'tx-sponsored', dustFee: '1000' }] : [400, { error: 'tx required' }];
    if ((x = m.match(/^POST \/api\/v2\/fills\/([^/]+)\/offer$/))) return typeof c.body.offer === 'string' ? [200, { fillId: x[1], jobId: 'jb-1', offerId: 'of-1' }] : [400, { error: 'offer required' }];
    if ((x = m.match(/^GET \/api\/v2\/fills\/([^/]+)$/))) {
      const f = fills.get(decodeURIComponent(x[1]!));
      if (!f) return [404, { error: 'unknown fill' }];
      const s = f.states[Math.min(f.i, f.states.length - 1)]!;
      if (state.refuseWs) f.i++;
      return [200, status(decodeURIComponent(x[1]!), s, c.headers['x-si-client-token'] === 'ct-1')];
    }
    if (m === 'POST /api/v2/offers') return [200, { offerId: 'of-rest-1', give: NIGHT, giveAmount: '100000000', want: USDM, wantAmount: '3000000', ttl: Math.floor(Date.now() / 1000) + 600, cancelToken: 'cx-1' }];
    if (m === 'GET /api/v2/offers') return [200, { offers: [{ offerId: 'of-rest-1', source: 'relay', appId: 'app-x', legs: { [NIGHT]: '100000000', [USDM]: '-3000000' }, ttl: 1, postedAt: 1, status: 'open' }] }];
    if ((x = m.match(/^DELETE \/api\/v2\/offers\/([^/]+)$/))) return c.query.get('appId') ? [200, { ok: true }] : [401, { error: 'unknown appId' }];
    return [404, { error: 'no route' }];
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const c: Recorded = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    calls.push(c);
    const [code, body] = route(c);
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });

  // The client status stream: handshake, then one text frame per state.
  server.on('upgrade', (req, socket: Duplex) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    const url = new URL(req.url ?? '/', 'http://x');
    calls.push({ method: 'WS', path: url.pathname, query: url.searchParams, headers: req.headers, body: undefined });
    if (state.refuseWs || url.pathname !== '/relay/v1/client') {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const fillId = url.searchParams.get('fill') ?? '';
    for (const raw of state.wsPrefix) socket.write(textFrame(raw));
    const f = fills.get(fillId);
    if (!f) return;
    const push = () => {
      if (socket.destroyed || f.i >= f.states.length) return;
      socket.write(textFrame(JSON.stringify({ ...status(fillId, f.states[f.i]!), type: 'fill.status' })));
      f.i++;
      setTimeout(push, state.wsPushMs);
    };
    push();
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    calls,
    accepts,
    fills,
    state,
    disclosures,
    receiptHooks,
    /** Requests to `path` (exact), in order. */
    to: (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path),
    stages: (fillId: string) => calls.filter((c) => c.path === `/api/v2/fills/${fillId}/events`).map((c) => c.body.stage as string),
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

function textFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x81, 127]), (() => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return b;
  })()]);
  return Buffer.concat([head, payload]);
}

// ---- a stub wallet behind ConnectedAPI ----

export const WALLET = {
  unshieldedHex: '5a'.repeat(32),
  cpk: 'c0'.repeat(32),
  epk: 'e0'.repeat(32),
};
export const walletUnshielded = bech32mEncode('mn_addr_undeployed', unhex(WALLET.unshieldedHex));
export const walletShielded = bech32mEncode('mn_shield-addr_undeployed', unhex(WALLET.cpk + WALLET.epk));

export interface StubOptions {
  reject?: boolean;
  /** The first balanceSealedTransaction fails with a proving error. */
  proofFailOnce?: boolean;
  insufficient?: boolean;
}

export function stubWallet(o: StubOptions = {}) {
  const calls = { balance: [] as { tx: string; options: unknown }[], submit: [] as string[], intent: [] as { inputs: any[]; outputs: any[]; options: any }[] };
  const apiError = (code: string, reason: string) => Object.assign(new Error(reason), { type: 'DAppConnectorAPIError', code, reason });
  let failedOnce = false;
  const api = {
    getUnshieldedAddress: async () => ({ unshieldedAddress: walletUnshielded }),
    getShieldedAddresses: async () => ({
      shieldedAddress: walletShielded,
      shieldedCoinPublicKey: bech32mEncode('mn_shield-cpk_undeployed', unhex(WALLET.cpk)),
      shieldedEncryptionPublicKey: bech32mEncode('mn_shield-epk_undeployed', unhex(WALLET.epk)),
    }),
    balanceSealedTransaction: async (tx: string, options?: unknown) => {
      calls.balance.push({ tx, options });
      if (o.reject) throw apiError('Rejected', 'the user declined');
      if (o.proofFailOnce && !failedOnce) {
        failedOnce = true;
        throw apiError('InternalError', 'proving failed: proof server timeout');
      }
      return { tx: `${tx}ff` };
    },
    submitTransaction: async (tx: string) => {
      calls.submit.push(tx);
    },
    makeIntent: async (inputs: any[], outputs: any[], options: any) => {
      calls.intent.push({ inputs, outputs, options });
      if (o.reject) throw apiError('Rejected', 'the user declined');
      if (o.insufficient) throw apiError('InvalidRequest', 'insufficient funds: insufficient NIGHT: need 5, have 0 unlocked');
      return { tx: 'deadbeef' };
    },
  };
  return { api: api as unknown as ConnectedAPI, calls };
}
