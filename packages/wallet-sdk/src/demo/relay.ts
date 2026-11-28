import { bech32mDecode } from '@fondaco/protocol/bech32m';
import { attestationPayload, feeAmounts, feeBase, quoteDigest, quotesDigest, signingKeyFromSecret, signPayload, signQuote, type AttestationFields, type FeeDeclaration, type QuoteFields, type Token } from '@fondaco/protocol/envelope';
import { signFillReceipt, type FillReceiptFields } from '@fondaco/protocol/receipt';
import type { Accepted, FillStatus, LegChecker, NetworkInfo, NetworkToken, PrivacyLevel, Quote, Settlement } from '../types.js';
import { hex } from '../offer-file.js';
import { DEMO_TOKENS, DemoChain, decodeDemoTx, demoTxId, encodeDemoTx, fillOf, labelHex, randomHex, type DemoAmount, type DemoTx } from './chain.js';

// An in-process Relay 1.0 for demo mode (docs/devex.md §2): `/api/v2` and the client
// status stream behind a `fetch` and a `WebSocket` that `SwapClient` takes in place of
// the global ones. It is a transport, not a server: nothing listens on a port, and it
// imports nothing from `node:`, so it runs in a browser.
//
// What is real: the envelope (quotes signed by a demo solver key, the attestation and the
// fill receipt signed by a demo relay key, every digest), the client's checks of them
// (unchanged: the client cannot tell), the relay's state names, error statuses and
// messages (`SiRelayWeb.Refusals`), and the order of a fill's steps. What is mocked: the
// chain (`DemoChain`), proofs, solvers (two, at the reference mid less a spread), DUST,
// app keys and time (compressed unless `realtime`). Every response carries `demo: true`.

export const DEMO_RELAY_URL = 'https://demo-relay.invalid';

/** The demo relay's and solvers' keys: fixed, published, worthless outside the demo. */
export const DEMO_KEYS = {
  relay: signingKeyFromSecret(labelHex('fondaco-demo/relay')),
  firm: signingKeyFromSecret(labelHex('fondaco-demo/solver/demo-rfq')),
} as const;

/**
 * The error paths a production relay takes, one per scenario, each with the status and
 * message the Elixir relay sends:
 * - `no_quote`: the RFQ closes with no quote (`NoQuoteError`);
 * - `paused`: the kill switch: `/network` says `paused`, an RFQ gets 503 `paused`;
 * - `declined`: the compliance gate declines the request (403 `request declined`);
 * - `fade`: the first fill's solver never delivers: a `solver_offer` accept times out (504),
 *   a `user_offer` fill fails `solver_fade`; a re-request succeeds;
 * - `reserve_race`: the first accept loses to another (409 `a quote was already accepted`);
 * - `ws_refused`: the status socket is refused, so tracking falls back to polling;
 * - `privacy_unavailable`: NIGHT has no shielded form listed, so a shielded level on NIGHT is
 *   refused (by the client, before anything is sent; by the relay with its 400 for a
 *   client that asks anyway).
 */
export const DEMO_SCENARIOS = ['happy', 'no_quote', 'paused', 'declined', 'fade', 'reserve_race', 'ws_refused', 'privacy_unavailable'] as const;
export type DemoScenario = (typeof DEMO_SCENARIOS)[number];

/** How long each step takes, ms. */
export interface DemoTimings {
  /** RFQ open to quotes. */
  quoteMs: number;
  /** A solver proving its leg, or a job. */
  proveMs: number;
  /** Each of the relay's own steps (offer received → dispatched → claimed). */
  stepMs: number;
  /** Submitted to finalized. */
  chainMs: number;
  /** Latency of every other call. */
  callMs: number;
}

/** Compressed: a fill is final in about 3 s. */
export const DEMO_TIMINGS: DemoTimings = { quoteMs: 300, proveMs: 500, stepMs: 150, chainMs: 1500, callMs: 15 };
/** About Preprod's: a fill is final in about 35 s (docs/MEASUREMENTS.md). */
export const REALTIME_TIMINGS: DemoTimings = { quoteMs: 2000, proveMs: 9000, stepMs: 800, chainMs: 20_000, callMs: 120 };

export interface DemoRelayOptions {
  scenario?: DemoScenario;
  /** Preprod's timings instead of compressed ones, to see a UI's progress as it will look. */
  realtime?: boolean;
  timings?: Partial<DemoTimings>;
  /** The network the relay states (`demo`). A real wallet pointed at the demo relay may need its own. */
  networkId?: string;
  chain?: DemoChain;
  /** USDM base units per base unit of each symbol (default: NIGHT and SNIGHT at 0.025). */
  prices?: Record<string, [bigint, bigint]>;
}

interface Req {
  requestId: string;
  clientToken: string;
  body: any;
  quotes: Quote[];
  accepted: boolean;
  at: number;
}

interface Fill {
  fillId: string;
  req: Req;
  quote: Quote;
  state: FillStatus['state'];
  timings: Record<string, number>;
  txId: string | null;
  error: FillStatus['error'];
  terms?: NonNullable<Accepted['terms']>;
  leg?: Extract<DemoTx, { t: 'leg' }>;
  fade: boolean;
}

type Handler = (m: RegExpMatchArray, c: Call) => Promise<[number, unknown]> | [number, unknown];
interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: any;
}

const FINAL = ['finalized', 'failed', 'expired'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unref = <T>(t: T): T => ((t as { unref?: () => void }).unref?.(), t);

export class DemoRelay {
  readonly scenario: DemoScenario;
  readonly timings: DemoTimings;
  readonly chain: DemoChain;
  readonly networkId: string;
  /** Every call, in order: what an app sent, for tests and for a "what happened" view. */
  readonly calls: { method: string; path: string; status: number; at: number }[] = [];
  /** `fetch`, for `SwapClient({ fetch })`. */
  readonly fetch: typeof fetch;
  /** `WebSocket`, for `SwapClient({ WebSocket })`. */
  readonly WebSocket: typeof WebSocket;

  private readonly tokens: NetworkToken[];
  private readonly prices: Record<string, [bigint, bigint]>;
  private readonly requests = new Map<string, Req>();
  private readonly fills = new Map<string, Fill>();
  private readonly watchers = new Map<string, Set<(s: FillStatus) => void>>();
  private readonly book = new Map<string, { entry: Record<string, unknown>; cancelToken: string; appId: string }>();
  private readonly disclosures = new Map<string, { record: string; postedAt: number }>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private faded = false;
  private raced = false;
  private seq = 0;
  private readonly unsubscribe: () => void;
  private readonly routes: [string, RegExp, Handler][];

  constructor(o: DemoRelayOptions = {}) {
    this.scenario = o.scenario ?? 'happy';
    if (!DEMO_SCENARIOS.includes(this.scenario)) throw new Error(`unknown demo scenario ${this.scenario} (${DEMO_SCENARIOS.join(', ')})`);
    this.timings = { ...(o.realtime ? REALTIME_TIMINGS : DEMO_TIMINGS), ...o.timings };
    this.chain = o.chain ?? DemoChain.shared;
    this.networkId = o.networkId ?? 'demo';
    this.tokens = DEMO_TOKENS.map((t) => (this.scenario === 'privacy_unavailable' && t.shieldedForm ? (({ shieldedForm: _, ...rest }) => rest)(t) : { ...t }));
    this.prices = { USDM: [1n, 1n], NIGHT: [25n, 1000n], SNIGHT: [25n, 1000n], ...o.prices };
    this.fetch = ((input: RequestInfo | URL, init?: RequestInit) => this.handleFetch(input, init)) as typeof fetch;
    this.WebSocket = demoSocketClass(this);
    // A wallet submits a balanced leg to the chain itself: the relay follows its fills there.
    this.unsubscribe = this.chain.subscribe((ev) => {
      const id = fillOf(ev.tx);
      const f = id ? this.fills.get(id) : undefined;
      if (!f || ev.state !== 'submitted' || f.txId) return;
      this.submitted(f, ev.txId);
    });
    this.routes = [
      ['GET', /^\/api\/v2\/network$/, () => [200, this.networkInfo()]],
      ['POST', /^\/api\/v2\/rfq$/, (_m, c) => this.rfq(c)],
      ['POST', /^\/api\/v2\/rfq\/([^/]+)\/accept$/, (m, c) => this.accept(decodeURIComponent(m[1]!), c)],
      ['POST', /^\/api\/v2\/fills\/([^/]+)\/offer$/, (m, c) => this.offer(m[1]!, c)],
      ['POST', /^\/api\/v2\/fills\/([^/]+)\/sponsor$/, (m, c) => this.sponsor(m[1]!, c)],
      ['POST', /^\/api\/v2\/fills\/([^/]+)\/events$/, (m, c) => this.event(m[1]!, c)],
      ['POST', /^\/api\/v2\/fills\/([^/]+)\/disclosure$/, (m, c) => this.postDisclosure(m[1]!, c)],
      ['GET', /^\/api\/v2\/fills\/([^/]+)\/disclosure$/, (m) => this.getDisclosure(m[1]!)],
      ['GET', /^\/api\/v2\/fills\/([^/]+)$/, (m, c) => this.getFill(m[1]!, c)],
      ['POST', /^\/api\/v2\/offers$/, (_m, c) => this.postOffer(c)],
      ['GET', /^\/api\/v2\/offers$/, () => [200, { offers: [...this.book.values()].map((b) => b.entry), demo: true }]],
      ['DELETE', /^\/api\/v2\/offers\/([^/]+)$/, (m, c) => this.cancelOffer(decodeURIComponent(m[1]!), c)],
    ];
  }

  /** The relay's verifying key: what a client pins (`relayPublicKey`). */
  get relayPublicKey(): string {
    return DEMO_KEYS.relay.verifyingKey;
  }

  /** Stops every pending step and the chain subscription. */
  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.unsubscribe();
  }

  private later(ms: number, f: () => void): void {
    const t = unref(
      setTimeout(() => {
        this.timers.delete(t);
        f();
      }, ms),
    );
    this.timers.add(t);
  }

  // ---- transport ----

  private async handleFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== DEMO_RELAY_URL) throw new TypeError(`fetch failed: the demo relay serves ${DEMO_RELAY_URL} only, not ${url.origin}`);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const raw = typeof init.body === 'string' ? init.body : '';
    let body: any;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      return this.respond(init.method ?? 'GET', url.pathname, 400, { error: 'malformed JSON' });
    }
    const c: Call = { method: (init.method ?? 'GET').toUpperCase(), path: url.pathname, query: url.searchParams, headers, body };
    await sleep(this.timings.callMs);
    for (const [method, re, h] of this.routes) {
      const m = c.method === method ? c.path.match(re) : null;
      if (!m) continue;
      try {
        const [status, out] = await h(m, c);
        return this.respond(c.method, c.path, status, out);
      } catch (e) {
        return this.respond(c.method, c.path, 500, { error: 'internal error', detail: String((e as Error).message ?? e) });
      }
    }
    return this.respond(c.method, c.path, 404, { error: 'not found' });
  }

  private respond(method: string, path: string, status: number, body: unknown): Response {
    this.calls.push({ method, path, status, at: Date.now() });
    return new Response(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), { status, headers: { 'content-type': 'application/json', 'x-fondaco-demo': '1' } });
  }

  /** The status socket's side: current status now, then every change. */
  watch(fillId: string, f: (s: FillStatus) => void): () => void {
    const set = this.watchers.get(fillId) ?? new Set();
    set.add(f);
    this.watchers.set(fillId, set);
    return () => set.delete(f);
  }

  /** A fill's status as the stream sends it (no receipt), or null. */
  status(fillId: string): FillStatus | null {
    const f = this.fills.get(fillId);
    return f ? this.view(f, false) : null;
  }

  // ---- /network ----

  networkInfo(): NetworkInfo & { demo: true } {
    const mid = this.prices.NIGHT!;
    return {
      protocol: 'si-relay/2',
      region: 'demo-1',
      home: 'demo-1',
      relayPublicKey: DEMO_KEYS.relay.verifyingKey,
      networkId: this.networkId,
      tokens: this.tokens.map((t) => ({ ...t })),
      privacyLevels: ['public', 'shielded', 'compliant'],
      fees: { protocol_bps: '4', channel_share_pct: '30', min_payout_usdm: '1' },
      referenceMid: [mid[0].toString(), mid[1].toString()],
      ladders: [],
      solversConnected: 2,
      paused: this.scenario === 'paused',
      demo: true,
    };
  }

  // ---- RFQ ----

  private token(x: unknown): NetworkToken | undefined {
    return typeof x === 'string' ? this.tokens.find((t) => t.symbol === x || t.raw === x) : undefined;
  }

  private async rfq(c: Call): Promise<[number, unknown]> {
    const b = c.body ?? {};
    if (this.scenario === 'paused') return [503, { error: 'paused' }];
    if (!b.pair || typeof b.pair !== 'object') return [400, { error: 'pair required' }];
    const give = this.token(b.pair.give);
    const want = this.token(b.pair.want);
    if (typeof b.pair.give !== 'string' || typeof b.pair.want !== 'string') return [400, { error: 'pair tokens are symbols or raw token types' }];
    if (!give) return [400, { error: `unknown token ${b.pair.give}` }];
    if (!want) return [400, { error: `unknown token ${b.pair.want}` }];
    if (give.raw === want.raw) return [400, { error: 'pair must have two tokens' }];
    if (typeof b.giveAmount !== 'string' || !/^[1-9][0-9]{0,37}$/.test(b.giveAmount)) return [400, { error: 'giveAmount must be a positive base-unit string' }];
    if (b.receiver === undefined || typeof b.receiver !== 'object' || b.receiver === null) return [400, { error: 'receiver must be an object' }];
    const privacy: PrivacyLevel = b.privacy ?? 'public';
    if (!['public', 'shielded', 'compliant'].includes(privacy)) return [400, { error: 'privacy must be one of public, shielded, compliant' }];
    if (privacy !== 'public') {
      const unshielded = (['give', 'want'] as const).filter((s) => (s === 'give' ? give : want).kind === 'unshielded');
      if (unshielded.length) {
        const formOf = (t: NetworkToken) => (t.kind === 'shielded' ? t.symbol : t.shieldedForm);
        const [g, w] = [formOf(give), formOf(want)];
        const shieldedPair = g && w && g !== w ? { give: g, want: w } : null;
        const sides = unshielded.join(' and ');
        return [400, { error: shieldedPair ? `privacy ${privacy} needs shielded tokens: the ${sides} side is unshielded; ask for ${g} → ${w}` : `privacy ${privacy} needs shielded tokens: the ${sides} side is unshielded and has no shielded form here`, code: 'privacy_unavailable', privacy, unshielded, shieldedPair }];
      }
    }
    if (want.kind === 'unshielded' && !/^[0-9a-f]{64}$/.test(b.receiver.unshielded ?? '')) return [400, { error: `receiver.unshielded (hex address) required to receive ${want.symbol}` }];
    if (want.kind === 'shielded' && !/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(b.receiver.shielded ?? '')) return [400, { error: `receiver.shielded ("coinPublicKey:encryptionPublicKey") required to receive ${want.symbol}` }];
    const settlements: Settlement[] = Array.isArray(b.settlements) ? b.settlements.filter((s: unknown) => s === 'solver_offer' || s === 'user_offer') : ['solver_offer', 'user_offer'];
    if (settlements.length === 0) return [400, { error: 'no supported settlement' }];
    if (b.requestId !== undefined && this.requests.has(b.requestId)) return [409, { error: 'duplicate requestId' }];
    if (this.scenario === 'declined') return [403, { error: 'request declined' }];

    await sleep(this.timings.quoteMs);
    const requestId = typeof b.requestId === 'string' ? b.requestId : `rq-demo-1-${randomHex(6)}`;
    const appId = typeof b.appId === 'string' ? b.appId : 'demo';
    const pair = { give: tokenOf(give), want: tokenOf(want) };
    // Fees in the pair's shielded token (§9 needs a shielded fee token), the give side first.
    const feeToken = give.kind === 'shielded' ? pair.give : pair.want;
    const feeDecl: FeeDeclaration = { token: feeToken, protocolBps: 4, appBps: 0 };
    const terms = { network: this.networkId, relay: DEMO_KEYS.relay.verifyingKey, requestId, appId, pair, giveAmount: b.giveAmount as string, feeDecl };
    const now = Date.now();
    const makers: { solverId: string; settlement: Settlement; spreadBps: number; firm: boolean; source: Quote['source']; ttl: number }[] = [
      { solverId: 'demo-rfq', settlement: 'solver_offer', spreadBps: 25, firm: true, source: 'rfq', ttl: 30_000 },
      { solverId: 'demo-ladder', settlement: 'user_offer', spreadBps: 45, firm: false, source: 'ladder', ttl: 60_000 },
    ];
    const quotes: Quote[] = [];
    if (this.scenario !== 'no_quote') {
      for (const m of makers.filter((x) => settlements.includes(x.settlement))) {
        const wantAmount = this.price(give, want, BigInt(b.giveAmount), feeDecl, pair, m.spreadBps);
        if (wantAmount <= 0n || (b.minWantAmount !== undefined && wantAmount < BigInt(b.minWantAmount))) continue;
        const fields: QuoteFields = { ...terms, quoteId: `q-${++this.seq}`, solverId: m.solverId, wantAmount: wantAmount.toString(), settlement: m.settlement, expiresAt: now + m.ttl, uses: [], firm: m.firm };
        const fees = feeAmounts(feeBase(pair, feeDecl, BigInt(fields.giveAmount), wantAmount), feeDecl);
        quotes.push({ ...fields, ...(m.firm ? { solverSig: signQuote(fields, DEMO_KEYS.firm) } : {}), quoteDigest: quoteDigest(fields), source: m.source, fees: { protocol: fees.protocol.toString(), app: fees.app.toString() }, spreadBps: m.spreadBps, best: false });
      }
    }
    quotes.sort((a, z) => (BigInt(z.wantAmount) > BigInt(a.wantAmount) ? 1 : BigInt(z.wantAmount) < BigInt(a.wantAmount) ? -1 : 0));
    quotes.forEach((q, i) => (q.best = i === 0));
    const fields: AttestationFields = { network: terms.network, requestId, appId, pair, giveAmount: terms.giveAmount, feeDecl, quotesReceived: quotes.length, quotesDigest: quotesDigest(quotes.map((q) => q.quoteDigest)), best: quotes[0]?.quoteDigest ?? null, at: now };
    const clientToken = `ct-${randomHex(16)}`;
    this.requests.set(requestId, { requestId, clientToken, body: { ...b, privacy, settlements }, quotes, accepted: false, at: now });
    const mid = this.prices.NIGHT!;
    return [200, { requestId, quotes, attestation: { ...fields, relaySig: signPayload(attestationPayload(fields), DEMO_KEYS.relay) }, solversAsked: 2, referenceMid: [mid[0].toString(), mid[1].toString()], clientToken, privacy, demo: true }];
  }

  /** What a quote pays: the reference mid less the solver's spread, after the fees. */
  private price(give: NetworkToken, want: NetworkToken, giveAmount: bigint, decl: FeeDeclaration, pair: { give: Token }, spreadBps: number): bigint {
    const [gn, gd] = this.prices[give.symbol] ?? [0n, 1n];
    const [wn, wd] = this.prices[want.symbol] ?? [0n, 1n];
    if (gn === 0n || wn === 0n) return 0n;
    const onGive = decl.token.token === pair.give.token && decl.token.type === pair.give.type;
    const net = onGive ? giveAmount - feeAmounts(giveAmount, decl).protocol - feeAmounts(giveAmount, decl).app : giveAmount;
    const gross = (net * gn * wd * BigInt(10_000 - spreadBps)) / (gd * wn * 10_000n);
    return onGive ? gross : gross - feeAmounts(gross, decl).protocol - feeAmounts(gross, decl).app;
  }

  // ---- accept and the wallet's part ----

  private tokenOk(c: Call, req: Req | undefined): boolean {
    return !!req && c.headers['x-si-client-token'] === req.clientToken;
  }

  private async accept(requestId: string, c: Call): Promise<[number, unknown]> {
    const req = this.requests.get(requestId);
    if (!req) return [404, { error: 'unknown request' }];
    if (!this.tokenOk(c, req)) return [403, { error: 'client token required' }];
    const q = req.quotes.find((x) => x.quoteDigest === c.body?.quoteDigest);
    if (!q) return [404, { error: 'unknown quote' }];
    if (this.scenario === 'reserve_race' && !this.raced) {
      this.raced = true;
      return [409, { error: 'a quote was already accepted' }];
    }
    if (req.accepted) return [409, { error: 'a quote was already accepted' }];
    if (q.expiresAt <= Date.now()) return [410, { error: 'quote expired' }];
    req.accepted = true;
    const fade = this.scenario === 'fade' && !this.faded;
    if (fade) this.faded = true;
    const fillId = `fl-demo-1-${randomHex(6)}`;
    const now = Date.now();
    const f: Fill = { fillId, req, quote: q, state: 'accepted', timings: { quoted: req.at, accepted: now }, txId: null, error: null, fade };
    const giveT = this.token(req.body.pair.give)!;
    const wantT = this.token(req.body.pair.want)!;
    const to = wantT.kind === 'unshielded' ? req.body.receiver.unshielded : req.body.receiver.shielded;
    const base = { fillId, requestId, settlement: q.settlement, solverId: q.solverId, source: q.source, quotesReceived: req.quotes.length, expiresAt: q.expiresAt, demo: true };

    if (q.settlement === 'solver_offer') {
      // The relay waits for the solver's leg before it answers the accept.
      await sleep(this.timings.proveMs);
      if (fade) {
        req.accepted = false;
        return [504, { error: "the solver did not deliver its offer in time; re-quote" }];
      }
      const fees = feeAmounts(feeBase(q.pair, q.feeDecl, BigInt(q.giveAmount), BigInt(q.wantAmount)), q.feeDecl);
      f.leg = {
        t: 'leg',
        id: randomHex(16),
        fillId,
        solverId: q.solverId,
        takes: [{ kind: giveT.kind, type: giveT.raw, value: q.giveAmount }],
        gives: [{ kind: wantT.kind, type: wantT.raw, value: q.wantAmount, to }],
        fees: [
          { kind: 'shielded', type: q.feeDecl.token.token, value: fees.protocol.toString(), to: 'protocol' },
          ...(fees.app > 0n ? [{ kind: 'shielded' as const, type: q.feeDecl.token.token, value: fees.app.toString(), to: 'app' }] : []),
        ],
      };
      this.fills.set(fillId, f);
      this.step(f, 'offered');
      return [200, { ...base, tx: encodeDemoTx(f.leg), openings: [], dustMode: c.body?.dustMode ?? 'auto', estimatedDust: '0', proveMs: this.timings.proveMs }];
    }

    f.terms = {
      gives: [{ token: giveT.raw, amount: q.giveAmount, kind: giveT.kind }],
      wants: [{ token: wantT.raw, amount: q.wantAmount, kind: wantT.kind, to }],
      expiresAt: now + 10 * 60_000,
    };
    this.fills.set(fillId, f);
    // `user_offer_timeout`: no offer from the wallet in time.
    this.later(5 * 60_000, () => f.state === 'accepted' && this.fail(f, 'expired', 'no_offer', 'the wallet sent no offer in time', 'user'));
    this.publish(f);
    return [200, { ...base, terms: f.terms }];
  }

  private fillFor(rawId: string, c: Call): Fill | [number, unknown] {
    const f = this.fills.get(decodeURIComponent(rawId));
    if (!f) return [404, { error: 'unknown or finished fill' }];
    if (!this.tokenOk(c, f.req)) return [403, { error: 'client token required' }];
    return f;
  }

  private offer(id: string, c: Call): [number, unknown] {
    const f = this.fillFor(id, c);
    if (Array.isArray(f)) return f;
    if (typeof c.body?.offer !== 'string') return [400, { error: 'offer required' }];
    if (f.quote.settlement !== 'user_offer' || f.state !== 'accepted') return [409, { error: `fill is ${f.state}` }];
    let txHex: string;
    try {
      const d = bech32mDecode(c.body.offer);
      if (d.hrp !== 'swapoffer') throw new Error(d.hrp);
      txHex = hex(d.bytes);
    } catch {
      return [422, { error: 'not an offer file (swapoffer1…)' }];
    }
    const tx = decodeDemoTx(txHex);
    // A demo offer is checked against the terms, as the relay checks a real one. A real
    // wallet's offer cannot be decoded here: it is taken as it is and never settled
    // (the demo has no ledger), and its fill is walked through the states all the same.
    if (tx) {
      const why = tx.t !== 'intent' ? `a ${tx.t}, not an offer` : intentMismatch(tx, f.terms!);
      if (why) return [422, { error: `offer does not match the accepted terms: ${why}` }];
    }
    const offerId = demoTxId(txHex);
    this.step(f, 'offered');
    this.step(f, 'offer_received');
    const t = this.timings;
    this.later(t.stepMs, () => {
      this.step(f, 'dispatched');
      if (f.fade) return this.later(t.stepMs * 4, () => this.fade(f, 'job not claimed in time'));
      this.later(t.stepMs, () => {
        this.step(f, 'claimed');
        this.later(t.stepMs, () => {
          this.step(f, 'proving');
          this.later(t.proveMs, () => {
            if (FINAL.includes(f.state)) return;
            if (tx?.t === 'intent') {
              const done: DemoTx = { t: 'completed', id: randomHex(16), fillId: f.fillId, intent: tx, solverId: f.quote.solverId };
              this.submitted(f, this.chain.submit(encodeDemoTx(done), { owned: true }));
            } else this.submitted(f, randomHex(32));
          });
        });
      });
    });
    return [200, { fillId: f.fillId, jobId: `jb-${randomHex(6)}`, offerId, demo: true }];
  }

  private sponsor(id: string, c: Call): [number, unknown] {
    const f = this.fillFor(id, c);
    if (Array.isArray(f)) return f;
    if (typeof c.body?.tx !== 'string') return [400, { error: 'tx required' }];
    if (f.quote.settlement !== 'solver_offer' || f.state !== 'offered') return [409, { error: `fill is ${f.state}` }];
    const tx = decodeDemoTx(c.body.tx);
    if (!tx || tx.t !== 'balanced' || tx.leg.id !== f.leg?.id) return [403, { error: 'transaction declined' }];
    let txId: string;
    try {
      txId = this.chain.submit(c.body.tx, { owned: true });
    } catch (e) {
      return [502, { error: `sponsorship failed: ${String((e as Error).message ?? e)}` }];
    }
    this.submitted(f, txId);
    return [200, { txId, dustFee: '0', demo: true }];
  }

  private event(id: string, c: Call): [number, unknown] {
    const f = this.fillFor(id, c);
    if (Array.isArray(f)) return f;
    const stage = c.body?.stage;
    if (!FINAL.includes(f.state)) {
      if (stage === 'rejected') this.fail(f, 'failed', 'wallet_rejected', 'the user rejected in the wallet', 'user');
      else if (stage === 'failed') this.fail(f, 'failed', 'wallet_failed', 'the wallet failed to balance or prove', 'user');
    }
    return [200, { ok: true }];
  }

  // ---- the fill's steps ----

  private step(f: Fill, state: FillStatus['state']): void {
    if (FINAL.includes(f.state)) return;
    f.state = state;
    const key = { offer_received: 'offerReceived' }[state as string] ?? state;
    if (['accepted', 'offered', 'offerReceived', 'dispatched', 'submitted', 'finalized', 'failed'].includes(key)) f.timings[key] = Date.now();
    this.publish(f);
  }

  private submitted(f: Fill, txId: string): void {
    // A chain submit is seen twice (the chain's event, and the caller that submitted): once is enough.
    if (FINAL.includes(f.state) || f.txId) return;
    f.txId = txId;
    this.step(f, 'submitted');
    this.later(this.timings.chainMs, () => {
      const r = this.chain.status(txId) === 'unknown' ? { state: 'finalized' as const } : this.chain.finalize(txId);
      if (r.state === 'finalized') this.step(f, 'finalized');
      else this.fail(f, 'failed', 'rejected', `transaction ${txId} failed: ${r.error}`, 'chain');
    });
  }

  private fade(f: Fill, message: string): void {
    this.fail(f, 'failed', 'solver_fade', message, 'solver');
  }

  private fail(f: Fill, state: 'failed' | 'expired', cls: string, message: string, attributedTo: 'user' | 'solver' | 'relay' | 'chain'): void {
    if (FINAL.includes(f.state)) return;
    f.error = { class: cls, message, attributedTo };
    f.state = state;
    f.timings.failed = Date.now();
    this.publish(f);
  }

  private publish(f: Fill): void {
    const v = this.view(f, false);
    for (const w of this.watchers.get(f.fillId) ?? []) w(v);
  }

  /** `SiRelay.Fills.status_view`, plus the receipt for a client that holds the token. */
  private view(f: Fill, withReceipt: boolean): FillStatus & { demo: true } {
    const v = {
      fillId: f.fillId,
      requestId: f.req.requestId,
      state: f.state,
      solverId: f.quote.solverId,
      source: f.quote.source,
      settlement: f.quote.settlement,
      privacy: f.req.body.privacy as PrivacyLevel,
      quotesReceived: f.req.quotes.length,
      txId: f.txId,
      explorerUrl: null,
      error: f.error,
      timings: { ...f.timings },
      demo: true as const,
    };
    if (!withReceipt || f.state !== 'finalized') return v;
    const q = f.quote;
    const fees = feeAmounts(feeBase(q.pair, q.feeDecl, BigInt(q.giveAmount), BigInt(q.wantAmount)), q.feeDecl);
    const fields: FillReceiptFields = {
      network: q.network,
      relay: DEMO_KEYS.relay.verifyingKey,
      fillId: f.fillId,
      requestId: q.requestId,
      quoteDigest: q.quoteDigest,
      pair: q.pair,
      giveAmount: q.giveAmount,
      wantAmount: q.wantAmount,
      feeAmounts: { protocol: fees.protocol.toString(), app: fees.app.toString() },
      settlement: q.settlement,
      solverId: q.solverId,
      privacy: v.privacy,
      txId: f.txId ?? '',
      finalizedAt: f.timings.finalized ?? Date.now(),
    };
    return { ...v, receipt: { ...fields, relaySig: signFillReceipt(fields, DEMO_KEYS.relay) } };
  }

  private getFill(id: string, c: Call): [number, unknown] {
    const f = this.fills.get(decodeURIComponent(id));
    if (!f) return [404, { error: 'unknown or finished fill' }];
    return [200, this.view(f, this.tokenOk(c, f.req))];
  }

  // ---- disclosure records ----

  private postDisclosure(id: string, c: Call): [number, unknown] {
    const f = this.fillFor(id, c);
    if (Array.isArray(f)) return f;
    if (f.req.body.privacy !== 'compliant') return [409, { error: 'a disclosure record is kept only for a compliant fill' }];
    if (f.state !== 'finalized') return [409, { error: 'a disclosure record is posted once the fill is finalized' }];
    const r = c.body?.record;
    if (typeof r !== 'string' || r.length > 4096 || !/^[A-Za-z0-9._-]+$/.test(r)) return [400, { error: 'record must be a base64url string of at most 4096 bytes' }];
    this.disclosures.set(f.fillId, { record: r, postedAt: Date.now() });
    return [200, { fillId: f.fillId, bytes: r.length, sha256: labelHex(r), demo: true }];
  }

  private getDisclosure(id: string): [number, unknown] {
    const fillId = decodeURIComponent(id);
    const d = this.disclosures.get(fillId);
    return d ? [200, { fillId, record: d.record, sha256: labelHex(d.record), postedAt: d.postedAt, demo: true }] : [404, { error: 'no disclosure record for this fill' }];
  }

  // ---- resting offers (the matcher's book; the demo has no matcher, so nothing crosses) ----

  private postOffer(c: Call): [number, unknown] {
    let txHex: string;
    try {
      const d = bech32mDecode(String(c.body?.offer ?? ''));
      if (d.hrp !== 'swapoffer') throw new Error(d.hrp);
      txHex = hex(d.bytes);
    } catch {
      return [400, { error: 'offer required' }];
    }
    const tx = decodeDemoTx(txHex);
    const offerId = demoTxId(txHex);
    const legs: Record<string, string> = {};
    const add = (a: DemoAmount, sign: 1n | -1n) => (legs[`${a.kind}:${a.type}`] = (BigInt(legs[`${a.kind}:${a.type}`] ?? '0') + sign * BigInt(a.value)).toString());
    if (tx?.t === 'intent') {
      tx.inputs.forEach((a) => add(a, 1n));
      tx.outputs.forEach((a) => add(a, -1n));
    }
    const ttl = tx?.t === 'intent' ? tx.ttl : Math.floor(Date.now() / 1000) + 600;
    const appId = String(c.body?.appId ?? 'demo');
    const cancelToken = `cx-${randomHex(12)}`;
    this.book.set(offerId, { entry: { offerId, source: 'relay', appId, legs, ttl, postedAt: Date.now(), status: 'open' }, cancelToken, appId });
    const g = tx?.t === 'intent' ? tx.inputs[0] : undefined;
    const w = tx?.t === 'intent' ? tx.outputs[0] : undefined;
    return [200, { offerId, give: g?.type ?? '', giveAmount: g?.value ?? '0', want: w?.type ?? '', wantAmount: w?.value ?? '0', ttl, cancelToken, demo: true }];
  }

  private cancelOffer(offerId: string, c: Call): [number, unknown] {
    const b = this.book.get(offerId);
    if (!b) return [404, { error: 'unknown offer' }];
    if (c.headers['x-si-client-token'] !== b.cancelToken && c.query.get('appId') !== b.appId) return [401, { error: 'unknown appId' }];
    this.book.delete(offerId);
    return [200, { ok: true }];
  }
}

const tokenOf = (t: NetworkToken): Token => ({ token: t.raw, type: t.kind === 'unshielded' ? 'UNSHIELDED' : 'SHIELDED' });

/** Why a demo offer does not do what the accept's terms say (null when it does). */
function intentMismatch(tx: Extract<DemoTx, { t: 'intent' }>, terms: NonNullable<Accepted['terms']>): string | null {
  if (tx.inputs.length !== terms.gives.length || tx.outputs.length !== terms.wants.length) return 'another number of gives or wants';
  for (const g of terms.gives) if (!tx.inputs.some((i) => i.type === g.token && i.kind === g.kind && i.value === g.amount)) return `the give of ${g.amount} ${g.token.slice(0, 8)}…`;
  for (const w of terms.wants) if (!tx.outputs.some((o) => o.type === w.token && o.kind === w.kind && BigInt(o.value) >= BigInt(w.amount) && o.to === w.to)) return `the want of ${w.amount} ${w.token.slice(0, 8)}… to ${w.to.slice(0, 8)}…`;
  if (tx.ttl * 1000 <= Date.now()) return 'the offer expired';
  return null;
}

/**
 * The leg check for demo legs (`SwapClient`'s `checkLeg`): the same rule as
 * `checkSolverLeg` of `@fondaco/ledger-kit` (§10 of the MIP draft), over a demo leg: it takes
 * exactly the quoted give and nothing else, pays at least the quoted want to the user's
 * receiver, and under a shielded level touches nothing unshielded. A real leg is refused:
 * in demo mode only the demo relay's legs are checked.
 */
export const demoCheckLeg: LegChecker = (leg, expect) => {
  const tx = decodeDemoTx(leg.tx);
  if (!tx || tx.t !== 'leg') throw new Error('not a demo leg: demo mode checks only the demo relay\'s legs (use checkSolverLeg of @fondaco/ledger-kit for real ones)');
  const kindOf = (t: Token) => (t.type === 'SHIELDED' ? 'shielded' : 'unshielded');
  const [take, ...more] = tx.takes;
  if (!take || more.length) throw new Error('the leg asks the wallet for more than the give');
  if (take.type !== expect.give.token || take.kind !== kindOf(expect.give) || take.value !== expect.giveAmount) throw new Error('the leg takes another give than the quote');
  const to = kindOf(expect.want) === 'unshielded' ? expect.receiver.unshielded : expect.receiver.shielded;
  if (!tx.gives.some((g) => g.type === expect.want.token && g.kind === kindOf(expect.want) && BigInt(g.value) >= BigInt(expect.wantAmount) && g.to === to)) throw new Error('the leg does not pay the quoted want to the receiver');
  if (expect.privacy !== 'public' && [...tx.takes, ...tx.gives].some((a) => a.kind === 'unshielded')) throw new Error(`an unshielded leg under privacy ${expect.privacy}`);
};

// ---- the status socket ----

/** A `WebSocket` class whose sockets are the demo relay's client status stream. */
function demoSocketClass(relay: DemoRelay): typeof WebSocket {
  class DemoSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    private stop?: () => void;

    constructor(readonly url: string) {
      const u = new URL(url);
      const fillId = u.searchParams.get('fill') ?? '';
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (relay.scenario === 'ws_refused' || u.pathname !== '/relay/v1/client' || `https://${u.host}` !== DEMO_RELAY_URL) {
          this.readyState = 3;
          this.onerror?.({ type: 'error' });
          this.onclose?.({ code: 1006, reason: 'refused' });
          return;
        }
        this.readyState = 1;
        this.onopen?.({ type: 'open' });
        const send = (s: FillStatus) => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify({ ...s, type: 'fill.status' }) });
        this.stop = relay.watch(fillId, send);
        const now = relay.status(fillId);
        if (now) send(now);
      }, 0);
    }

    send(data: string): void {
      if (data === 'ping' && this.readyState === 1) setTimeout(() => this.onmessage?.({ data: 'pong' }), 0);
    }

    close(): void {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      this.stop?.();
      setTimeout(() => this.onclose?.({ code: 1000, reason: '' }), 0);
    }
  }
  return DemoSocket as unknown as typeof WebSocket;
}

