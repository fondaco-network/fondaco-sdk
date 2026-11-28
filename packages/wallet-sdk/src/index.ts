import { makeIntent, mapError, shieldedAddress, SwapWalletError, unshieldedHex, type ConnectedAPI, type DesiredInput, type DesiredOutput } from '@fondaco/connector';
import { bech32mDecode, bech32mEncode } from '@fondaco/protocol/bech32m';
import { checkResponse, feeAmounts, feeBase, normalizeKey, type Token } from '@fondaco/protocol/envelope';
import { verifyFillReceipt, type FillReceipt } from '@fondaco/protocol/receipt';
import { disclosureLabel, sealDisclosure, type DisclosureRecord } from './disclosure.js';
import { encodeOfferFile, unhex } from './offer-file.js';
import { DEMO_RELAY_URL, DemoRelay, demoCheckLeg, type DemoScenario, type DemoTimings } from './demo/relay.js';
import type {
  Accepted,
  BookEntry,
  ClientStage,
  Disclosure,
  DisclosureOptions,
  Executed,
  ExecuteOptions,
  FillStatus,
  LegChecker,
  LegExpectation,
  LimitOfferParams,
  LimitSide,
  NetworkInfo,
  NetworkToken,
  PostedDisclosure,
  PostedOffer,
  PrivacyLevel,
  Quote,
  QuoteParams,
  QuoteResponse,
  Settlement,
  SwapParams,
  SwapResult,
  TokenKind,
  WantTerm,
} from './types.js';

// Wallet/app SDK 1.0 over Relay 1.0's public API: quote (an RFQ fanned
// out to every solver, all signed quotes back ranked), accept one, let the wallet do its
// part, track the fill to a final state. Both settlements:
// - `solver_offer`: the wallet balances the solver's sealed leg and submits it, or
//   balances it without DUST and the solver sponsors and submits it;
// - `user_offer`: the wallet makes an offer (`makeIntent`) that the relay dispatches to
//   the solver, which completes and submits it.
// Plus resting limit offers for the matcher. Global `fetch` and `WebSocket` only, so it
// runs in browsers and in Node 22.

export * from './types.js';
export * from './disclosure.js';
export * from './demo/index.js';
export { encodeOfferFile, hex, unhex } from './offer-file.js';
export { SwapWalletError } from '@fondaco/connector';

/** What a client needs for a real relay: its origin and the app it speaks for. */
export interface LiveClientOptions extends ClientOptions {
  mode?: 'live';
  /** Relay origin, e.g. `http://localhost:4000` (the API is under /api/v2). */
  relayUrl: string;
  /** The integrating app (`si-web` is the operator's public front-end, no key). */
  appId: string;
}

/**
 * Demo mode (docs/devex.md §2): the relay is in process (`DemoRelay`), signing real
 * quotes, attestations and receipts with fixed demo keys, and the client's checks run
 * unchanged against it. No relay URL, app id or key. A `DemoWallet` settles on the demo
 * chain; a real wallet can be used too, and then settles by `user_offer` only (its
 * transactions are not the demo's, and nothing settles them).
 */
export interface DemoClientOptions extends Partial<ClientOptions> {
  mode: 'demo';
  /** `demo` by default. */
  appId?: string;
  /** The error path the demo relay takes (`happy` by default). */
  scenario?: DemoScenario;
  /** Preprod's timings (a fill takes about 35 s) instead of compressed ones (about 3 s). */
  realtime?: boolean;
  timings?: Partial<DemoTimings>;
  /** A demo relay to share between clients (one is made otherwise; `client.demo` is it). */
  relay?: DemoRelay;
}

export type SwapClientOptions = LiveClientOptions | DemoClientOptions;

/** Everything but where the relay is. */
export interface ClientOptions {
  /** `x-si-app-key`, for apps other than the operator's. */
  apiKey?: string;
  /** An app that referred the user to this front-end (attribution, channel share). */
  referrer?: string;
  /** Status polling interval without a WebSocket (default 1 s); 5× that alongside one. */
  pollMs?: number;
  fetch?: typeof fetch;
  /** The global one by default; null polls only. */
  WebSocket?: typeof WebSocket | null;
  /**
   * The longest TTL the SDK lets a `user_offer` the wallet signs carry (default 15 min):
   * whoever holds the offer can complete it until then.
   */
  maxOfferTtlMs?: number;
  /**
   * The relay's verifying key, which every response's attestation is checked against.
   * Configure it for a relay you do not operate. Left out, the key the relay publishes at
   * `/network` is fetched once, before the first quote, and held from then on: it is never
   * taken from a response being checked.
   */
  relayPublicKey?: string;
  /** The Midnight network the swaps are on (`mainnet`, `preprod`…). Left out: the relay's (`/network`). */
  network?: string;
  /**
   * Checks a `solver_offer` leg before the wallet balances it (`LegChecker`). Without it
   * the client asks for `user_offer` quotes only: balancing a leg nobody on the user's side
   * has checked would pay whatever that leg is short of.
   */
  checkLeg?: LegChecker | null;
  /**
   * Send the relay what the wallet said when its step failed (the failure class and the
   * error's code and message, at most 400 characters), for the operator's log. Off by
   * default: a wallet's message is the user's, and may name an address or an amount. An
   * app that turns it on should say so in its privacy notice. The stage itself (`failed`)
   * is reported either way.
   */
  reportWalletErrors?: boolean;
}

/** A non-2xx answer from the relay (`{error}` bodies). */
export class RelayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly path: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'RelayError';
  }
}

/** The RFQ ended without a quote (no solver answered in time, or none within `minWantAmount`). */
export class NoQuoteError extends Error {
  constructor(readonly response: QuoteResponse) {
    super(`no quote (${response.attestation.quotesReceived} received)`);
    this.name = 'NoQuoteError';
  }
}

/**
 * The privacy level cannot be had for this pair (docs/privacy-levels.md): a token of it is
 * unshielded and has no shielded form on this relay, or the relay refused the level.
 * `shieldedPair` is the pair that would satisfy it, when there is one.
 */
export class PrivacyUnavailableError extends Error {
  constructor(
    readonly privacy: PrivacyLevel,
    readonly pair: { give: string; want: string },
    readonly unshielded: ('give' | 'want')[],
    readonly shieldedPair: { give: string; want: string } | null,
  ) {
    super(`privacy ${privacy} is not available for ${pair.give} → ${pair.want}: the ${unshielded.join(' and ')} side is unshielded${shieldedPair ? `; ${shieldedPair.give} → ${shieldedPair.want} would do` : ' and has no shielded form'}`);
    this.name = 'PrivacyUnavailableError';
  }
}

/** The privacy levels, weakest first (PRIVACY_LEVELS of @fondaco/protocol, whose entry point is not browser-safe). */
export const PRIVACY_LEVELS: readonly PrivacyLevel[] = ['public', 'shielded', 'compliant'];
const shieldedLevel = (l: PrivacyLevel) => l !== 'public';

export const FINAL_STATES = ['finalized', 'failed', 'expired'] as const;
const isFinal = (s: string) => (FINAL_STATES as readonly string[]).includes(s);
// FILL_STATES_V2 order (kept here: @fondaco/protocol's entry point is not browser-safe).
const ORDER = ['accepted', 'offered', 'offer_received', 'dispatched', 'claimed', 'proving', 'submitted', 'finalized', 'failed', 'expired'];
const str = (v: bigint | string) => (typeof v === 'bigint' ? v.toString() : v);
/** A token of `/network` in the envelope's form: its raw type and its kind. */
const tokenOf = (t: NetworkToken): Token => ({ token: t.raw, type: t.kind === 'unshielded' ? 'UNSHIELDED' : 'SHIELDED' });

/** The options a client runs on, with demo mode resolved to its relay. */
type Resolved = ClientOptions & { relayUrl: string; appId: string };

export class SwapClient {
  readonly relayUrl: string;
  readonly opts: Resolved;
  /** Demo mode: the in-process relay (its calls, its scenario, `close()`). */
  readonly demo?: DemoRelay;
  private readonly fetchFn: typeof fetch;
  private readonly WS: typeof WebSocket | undefined;
  private infoCache?: Promise<NetworkInfo>;
  /** The relay key this client was configured with, in the envelope's form. */
  private readonly pinnedKey: string | undefined;
  // What this client asked for and was quoted, by requestId, and which quote each fill
  // accepted: the client token goes back to the relay, and the terms are checked against
  // the request and the quote before the wallet signs anything (review A3).
  // `params` hold the pair after the privacy level (`resolved`), which is what was asked.
  // `relayKey`: the key the response was checked against, which a fill's receipt must be signed by.
  private readonly requests = new Map<string, { token: string; params: QuoteParams; response: QuoteResponse; privacy: PrivacyLevel; relayKey: string }>();
  private readonly fills = new Map<string, { token: string; requestId: string; quoteDigest: string }>();

  constructor(options: SwapClientOptions) {
    let opts: Resolved;
    if (options.mode === 'demo') {
      const { mode: _m, scenario, realtime, timings, relay, ...rest } = options;
      this.demo = relay ?? new DemoRelay({ scenario, realtime, timings });
      // The demo's own transport and leg check, unless the caller brings its own;
      // `checkLeg: null` settles by user_offer only (a real wallet against the demo).
      opts = { ...rest, relayUrl: DEMO_RELAY_URL, appId: rest.appId ?? 'demo', fetch: rest.fetch ?? this.demo.fetch, WebSocket: rest.WebSocket === null ? null : (rest.WebSocket ?? this.demo.WebSocket), checkLeg: rest.checkLeg === undefined ? demoCheckLeg : rest.checkLeg };
    } else {
      const { mode: _m, ...rest } = options;
      opts = rest;
    }
    this.opts = opts;
    this.relayUrl = opts.relayUrl.replace(/\/+$/, '');
    this.pinnedKey = opts.relayPublicKey === undefined ? undefined : normalizeKey(opts.relayPublicKey);
    // Unbound, browsers throw "Illegal invocation".
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.WS = opts.WebSocket === null ? undefined : (opts.WebSocket ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket);
  }

  get appId(): string {
    return this.opts.appId;
  }

  // ---- HTTP ----

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, clientToken?: string): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.opts.apiKey) headers['x-si-app-key'] = this.opts.apiKey;
    if (clientToken) headers['x-si-client-token'] = clientToken;
    const res = await this.fetchFn(`${this.relayUrl}/api/v2${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // A proxy's error page, or anything else that is not the relay's JSON.
      if (res.ok) throw new RelayError(502, 'the relay answered with something that is not JSON', path, text);
      json = { error: text };
    }
    if (!res.ok) throw new RelayError(res.status, typeof json?.error === 'string' ? json.error : res.statusText || `HTTP ${res.status}`, path, json);
    if (typeof json !== 'object' || json === null) throw new RelayError(502, 'the relay answered with something that is not a JSON object', path, json);
    return json as T;
  }

  network(): Promise<NetworkInfo> {
    return this.call<NetworkInfo>('GET', '/network');
  }

  /**
   * `/network`, fetched once and held: the tokens, the network and the relay's verifying
   * key. A configured key (`relayPublicKey`) must be the one the relay publishes.
   */
  private info(): Promise<NetworkInfo> {
    this.infoCache ??= this.network().then(
      (n) => {
        if (!Array.isArray(n.tokens)) throw new RelayError(502, 'the network response lists no tokens', '/network', n);
        if (typeof n.relayPublicKey !== 'string' || typeof n.networkId !== 'string') throw new RelayError(502, 'the network response names no relay key or network', '/network', n);
        if (this.pinnedKey && n.relayPublicKey !== this.pinnedKey) throw new RelayError(502, 'the relay publishes another key than the one this client holds', '/network', n);
        if (this.opts.network && n.networkId !== this.opts.network) throw new RelayError(502, `the relay is on ${n.networkId}, not ${this.opts.network}`, '/network', n);
        return n;
      },
      (e) => {
        this.infoCache = undefined;
        throw e;
      },
    );
    return this.infoCache;
  }

  /** A token by symbol or raw type (from `/network`, cached). */
  async token(symbolOrRaw: string): Promise<NetworkToken> {
    const t = (await this.info()).tokens.find((x) => x.symbol === symbolOrRaw || x.raw === symbolOrRaw);
    if (!t) throw new Error(`unknown token ${symbolOrRaw}`);
    return t;
  }

  /**
   * The pair a request names under a privacy level: unchanged for `public`; for `shielded`
   * and `compliant`, each unshielded token replaced by its shielded form from `/network`, or
   * a `PrivacyUnavailableError` when one has none. Nothing is sent to the relay.
   */
  async resolve(p: { give: string; want: string; privacy?: PrivacyLevel }): Promise<{ privacy: PrivacyLevel; give: string; want: string }> {
    const privacy = p.privacy ?? 'public';
    if (!PRIVACY_LEVELS.includes(privacy)) throw new Error(`unknown privacy level ${JSON.stringify(privacy)}`);
    if (!shieldedLevel(privacy)) return { privacy, give: p.give, want: p.want };
    const [give, want] = [await this.token(p.give), await this.token(p.want)];
    const unshielded = (['give', 'want'] as const).filter((side) => (side === 'give' ? give : want).kind === 'unshielded');
    if (unshielded.length === 0) return { privacy, give: p.give, want: p.want };
    const formOf = async (t: NetworkToken) => {
      if (t.kind !== 'unshielded') return t.symbol;
      const f = t.shieldedForm && (await this.token(t.shieldedForm).catch(() => undefined));
      return f && f.kind !== 'unshielded' ? f.symbol : undefined;
    };
    const [g, w] = [await formOf(give), await formOf(want)];
    if (!g || !w || g === w) throw new PrivacyUnavailableError(privacy, { give: p.give, want: p.want }, [...unshielded], null);
    return { privacy, give: g, want: w };
  }

  /** The settlements this client can make: `solver_offer` only with a leg checker (draft §10). */
  settlements(asked: Settlement[] = ['solver_offer', 'user_offer']): Settlement[] {
    return this.opts.checkLeg ? asked : asked.filter((s) => s !== 'solver_offer');
  }

  // ---- quote, accept ----

  /**
   * `POST /api/v2/rfq`: every quote, best first, and the relay's attestation of them.
   * The response is returned only after the client's checks of it (§8 of the MIP draft):
   * the attestation is signed with the relay key this client holds and states what was
   * asked for; every quote repeats those terms and, when firm, carries a valid signature;
   * the attestation commits to exactly these quotes, and the one it calls best pays the
   * most. A response that fails any of them is a `RelayError` (502).
   */
  async quote(p: QuoteParams): Promise<QuoteResponse> {
    const settlements = this.settlements(p.settlements);
    if (settlements.length === 0) throw new Error("this client settles by user_offer only: it has no check for a solver's leg (checkLeg)");
    // Held before the exchange: the relay's key, the network, the tokens with their kinds.
    const info = await this.info();
    // The level decides the pair before anything is sent: never the relay's rewrite of it.
    const named = { give: p.give, want: p.want };
    const { privacy, give: g, want: w } = await this.resolve(p);
    const [give, want] = [await this.token(g), await this.token(w)];
    const shielded = shieldedLevel(privacy);
    if (shielded && (give.kind === 'unshielded' || want.kind === 'unshielded')) throw new PrivacyUnavailableError(privacy, named, give.kind === 'unshielded' ? ['give'] : ['want'], null);
    // A shielded level sends no unshielded address: nothing is paid to or taken from one.
    if (shielded && !p.receiver.shielded) throw new Error(`privacy ${privacy} needs a shielded receiver (receiver.shielded)`);
    const receiver = shielded ? { shielded: p.receiver.shielded } : p.receiver;
    const body: Record<string, unknown> = {
      appId: this.opts.appId,
      pair: { give: g, want: w },
      giveAmount: str(p.amount),
      receiver,
      settlements,
    };
    if (p.privacy !== undefined) body.privacy = privacy;
    if (p.minWantAmount !== undefined) body.minWantAmount = str(p.minWantAmount);
    if (p.source && !shielded) body.source = p.source;
    if (p.minWaitMs !== undefined) body.minWaitMs = Math.round(p.minWaitMs);
    if (p.maxWaitMs !== undefined) body.maxWaitMs = Math.round(p.maxWaitMs);
    if (p.minDeadlineMs !== undefined) body.minDeadlineMs = Math.round(p.minDeadlineMs);
    if (this.opts.referrer) body.referrer = this.opts.referrer;
    if (p.requestId) body.requestId = p.requestId;
    let r: QuoteResponse;
    try {
      r = await this.call<QuoteResponse>('POST', '/rfq', body);
    } catch (e) {
      // The relay's own check of the level (its tokens may be newer than ours).
      const b = e instanceof RelayError ? (e.body as { code?: string; unshielded?: ('give' | 'want')[]; shieldedPair?: { give: string; want: string } | null }) : undefined;
      if (b?.code === 'privacy_unavailable') throw new PrivacyUnavailableError(privacy, named, b.unshielded ?? [], b.shieldedPair ?? null);
      throw e;
    }
    // Relay 1.0 always returns the request's client token: without it nothing this
    // client does later could be tied to what it asked for (review A3).
    if (typeof r.clientToken !== 'string' || !r.clientToken) throw new RelayError(502, 'the relay returned no client token', '/rfq', r);
    if (typeof r.requestId !== 'string' || !r.requestId || !Array.isArray(r.quotes)) throw new RelayError(502, 'the quote response has no request id or quote list', '/rfq', r);
    const relayKey = this.pinnedKey ?? info.relayPublicKey;
    try {
      const checked = checkResponse(r, { relay: relayKey, network: this.opts.network ?? info.networkId, appId: this.opts.appId, pair: { give: tokenOf(give), want: tokenOf(want) }, giveAmount: str(p.amount) });
      if (checked.attestation.requestId !== r.requestId) throw new Error('the attestation is for another request');
      if (r.quotes.some((q) => !settlements.includes(q.settlement))) throw new Error('a quote settles in a way this client did not offer');
      // The digest the relay states beside a quote is a convenience: the one checked is ours.
      if (r.quotes.some((q, i) => q.quoteDigest !== checked.quotes[i]!.quoteDigest)) throw new Error('a quote carries a digest that is not its own');
    } catch (e) {
      throw new RelayError(502, `the relay's response failed its checks: ${String((e as Error).message ?? e)}`, '/rfq', r);
    }
    const resolved = { give: g, want: w };
    const checked: QuoteResponse = { ...r, privacy, resolved };
    this.requests.set(r.requestId, { token: r.clientToken, params: { ...p, give: g, want: w, receiver }, response: checked, privacy, relayKey });
    return checked;
  }

  /** The quote the relay ranked best (null without quotes): the one the attestation names. */
  static best(q: QuoteResponse): Quote | null {
    return q.quotes.find((x) => x.quoteDigest === q.attestation.best) ?? null;
  }

  /**
   * `POST /api/v2/rfq/:id/accept`: reserves the quote with this digest (`quoteDigest` of a
   * returned quote). For `solver_offer` the response waits for the solver's sealed leg
   * (`tx`); for `user_offer` it carries the `terms`.
   */
  async accept(requestId: string, quoteDigest: string, o: { dustMode?: 'wallet' | 'sponsored' } = {}): Promise<Accepted> {
    const token = this.requests.get(requestId)?.token;
    const a = await this.call<Accepted>('POST', `/rfq/${encodeURIComponent(requestId)}/accept`, { quoteDigest, ...(o.dustMode ? { dustMode: o.dustMode } : {}) }, token);
    if (!token) return a;
    if (typeof a.fillId !== 'string' || !a.fillId) throw new RelayError(502, 'accept response carries no fill id', `/rfq/${requestId}/accept`, a);
    this.fills.set(a.fillId, { token, requestId, quoteDigest });
    return { ...a, clientToken: token };
  }

  // ---- the wallet's part ----

  /** Reports a client stage; best effort (status tracking does not depend on it). */
  async event(fillId: string, stage: ClientStage, clientToken = this.fills.get(fillId)?.token, detail?: string): Promise<void> {
    // `detail`: what the wallet said when its step failed, for the operator's log, sent
    // only by a client with `reportWalletErrors` (the relay keeps printable characters
    // only, and cuts it short).
    await this.call('POST', `/fills/${encodeURIComponent(fillId)}/events`, { stage, ...(detail ? { detail: detail.slice(0, 400) } : {}) }, clientToken).catch(() => undefined);
  }

  /**
   * An accepted fill against what this client asked for and was quoted, before the wallet
   * signs anything (review A3). It fails closed: a fill this client did not accept itself
   * (no stored request, quote and token) is refused.
   *
   * Both settlements: the same request, quote, solver and settlement. `user_offer` also:
   * the wallet gives exactly the requested amount of the requested token (of that token's
   * kind) and receives at least the accepted quote (and `minWantAmount`) of the requested
   * token at the requested receiver, with an offer TTL in the future and at most
   * `maxOfferTtlMs` away. Tokens are compared with what the user named, resolved through
   * `/network`, never with the relay's echo of the pair.
   *
   * A `solver_offer` leg (`accepted.tx`) is a sealed transaction this browser-safe SDK
   * cannot decode: `execute` hands it to the app's leg check (`checkLeg`) before the
   * wallet balances it, and refuses to go on without one.
   */
  private async checkAccepted(accepted: Accepted): Promise<void> {
    const bad = (why: string) => new SwapWalletError('rejected', `the relay's terms do not match the quote: ${why}`);
    const fill = this.fills.get(accepted.fillId);
    const req = fill && this.requests.get(fill.requestId);
    if (!fill || !req) throw bad('not a fill this client accepted');
    const q = req.response.quotes.find((x) => x.quoteDigest === fill.quoteDigest);
    if (!q) throw bad('unknown quote');
    if (accepted.requestId !== fill.requestId) throw bad('another request');
    if (accepted.solverId !== q.solverId) throw bad('another solver');
    if (accepted.settlement !== q.settlement) throw bad('another settlement');
    // A shielded level, fail closed: the quote's signed kinds (checked against the tokens
    // resolved through /network when it was quoted), again, before the wallet signs.
    if (shieldedLevel(req.privacy) && (q.pair.give.type !== 'SHIELDED' || q.pair.want.type !== 'SHIELDED')) throw bad(`an unshielded token under privacy ${req.privacy}`);
    if (accepted.settlement === 'solver_offer') return;

    const terms = accepted.terms;
    if (!terms) throw new RelayError(502, 'accept response carries no terms', `/rfq/${accepted.requestId}/accept`, accepted);
    const [give, ...moreGives] = terms.gives;
    const [want, ...moreWants] = terms.wants;
    if (!give || !want || moreGives.length || moreWants.length) throw bad('one give and one want expected');
    if (shieldedLevel(req.privacy) && (give.kind !== 'shielded' || want.kind !== 'shielded')) throw bad(`an unshielded leg under privacy ${req.privacy}`);
    if (![give.amount, want.amount].every((a) => typeof a === 'string' && /^[0-9]{1,40}$/.test(a))) throw bad('malformed amount');
    const asked = { give: await this.token(req.params.give), want: await this.token(req.params.want) };
    if (give.token !== asked.give.raw || give.kind !== asked.give.kind || BigInt(give.amount) !== BigInt(str(req.params.amount))) throw bad('give');
    if (want.token !== asked.want.raw || want.kind !== asked.want.kind || BigInt(want.amount) < BigInt(q.wantAmount)) throw bad('want');
    if (req.params.minWantAmount !== undefined && BigInt(want.amount) < BigInt(str(req.params.minWantAmount))) throw bad('below minWantAmount');
    const to = want.kind === 'unshielded' ? req.params.receiver.unshielded : req.params.receiver.shielded;
    if (!to || want.to !== to) throw bad('receiver');
    const now = Date.now();
    if (!Number.isFinite(terms.expiresAt) || terms.expiresAt <= now || terms.expiresAt > now + (this.opts.maxOfferTtlMs ?? 900_000)) throw bad('offer TTL out of range');
  }

  /** What the accepted quote's leg must do for the user: from the quote and this client's own request. */
  private legExpectation(accepted: Accepted): LegExpectation {
    const fill = this.fills.get(accepted.fillId)!;
    const req = this.requests.get(fill.requestId)!;
    const q = req.response.quotes.find((x) => x.quoteDigest === fill.quoteDigest)!;
    return { network: q.network, give: q.pair.give, giveAmount: q.giveAmount, want: q.pair.want, wantAmount: q.wantAmount, receiver: req.params.receiver, privacy: req.privacy };
  }

  /**
   * The wallet's part of an accepted fill. Wallet failures are thrown as
   * `SwapWalletError` (`failure`: wallet_rejected, insufficient_funds, no_dust,
   * proof_failed, …) after the relay is told (`rejected` or `failed`); relay refusals as
   * `RelayError`.
   */
  async execute(wallet: ConnectedAPI, accepted: Accepted, o: ExecuteOptions): Promise<Executed> {
    const id = accepted.fillId;
    const token = accepted.clientToken ?? this.fills.get(id)?.token;
    const stage = async (s: ClientStage | 'offered', detail?: string) => {
      o.onStage?.(s);
      if (s !== 'offered') await this.event(id, s, token, detail);
    };
    const walletFailed = async (e: unknown): Promise<never> => {
      const err = mapError(e);
      if (err.failure === 'wallet_rejected') await stage('rejected');
      else await stage('failed', this.opts.reportWalletErrors ? `${err.failure}: ${err.message}` : undefined);
      throw err;
    };
    const relayFailed = async (e: unknown): Promise<never> => {
      await stage('failed');
      throw e;
    };
    try {
      await this.checkAccepted(accepted);
    } catch (e) {
      return e instanceof RelayError ? relayFailed(e) : walletFailed(e);
    }

    if (accepted.settlement === 'solver_offer') {
      if (!accepted.tx) return relayFailed(new RelayError(502, 'accept response carries no transaction', `/rfq/${accepted.requestId}/accept`, accepted));
      // The client is the leg's receiver (MIP-0005): balancing pays whatever the leg is
      // short of, so the leg is checked against the accepted quote first (draft §10).
      try {
        if (!this.opts.checkLeg) throw new Error('this client has no check for a solver\'s leg (checkLeg)');
        await this.opts.checkLeg({ tx: accepted.tx, ...(accepted.offer ? { offer: accepted.offer } : {}), openings: Array.isArray(accepted.openings) ? accepted.openings : [] }, this.legExpectation(accepted));
      } catch (e) {
        return walletFailed(new SwapWalletError('rejected', `the solver's leg failed its check: ${String((e as Error).message ?? e)}`));
      }
      await stage('wallet_opened');
      let balanced: string | undefined;
      // A failed proof is retried once.
      for (let attempt = 0; balanced === undefined; attempt++) {
        try {
          balanced = (await wallet.balanceSealedTransaction(accepted.tx, { payFees: o.payFees })).tx;
        } catch (e) {
          if (attempt === 0 && mapError(e).failure === 'proof_failed') continue;
          return walletFailed(e);
        }
      }
      await stage('proved');
      if (o.payFees) {
        try {
          await wallet.submitTransaction(balanced);
        } catch (e) {
          return walletFailed(e);
        }
        await stage('submitted');
        return { fillId: id, settlement: 'solver_offer', sponsored: false };
      }
      const r = await this.call<{ txId?: string }>('POST', `/fills/${encodeURIComponent(id)}/sponsor`, { tx: balanced }, token).catch(relayFailed);
      await stage('submitted');
      return { fillId: id, settlement: 'solver_offer', sponsored: true, ...(r.txId ? { txId: r.txId } : {}) };
    }

    const terms = accepted.terms!;
    await stage('wallet_opened');
    let tx: string;
    try {
      const inputs: DesiredInput[] = terms.gives.map((g) => ({ kind: g.kind, type: g.token, value: BigInt(g.amount) }));
      const outputs: DesiredOutput[] = [];
      for (const w of terms.wants) outputs.push({ kind: w.kind, type: w.token, value: BigInt(w.amount), recipient: await recipient(wallet, w) });
      tx = await makeIntent(wallet, inputs, outputs);
    } catch (e) {
      return walletFailed(e);
    }
    await stage('proved');
    const offer = encodeOfferFile(unhex(tx));
    const r = await this.call<{ offerId?: string }>('POST', `/fills/${encodeURIComponent(id)}/offer`, { offer }, token).catch(relayFailed);
    await stage('offered');
    return { fillId: id, settlement: 'user_offer', sponsored: false, ...(r.offerId ? { offerId: r.offerId } : {}) };
  }

  // ---- status ----

  /**
   * `GET /api/v2/fills/:id`. For a fill this client accepted it sends the request's client
   * token, which is what the relay serves a finalized fill's receipt to.
   */
  fill(fillId: string): Promise<FillStatus> {
    return this.call<FillStatus>('GET', `/fills/${encodeURIComponent(fillId)}`, undefined, this.fills.get(fillId)?.token);
  }

  /**
   * A finalized status with its receipt: the status stream carries none (anyone with the
   * fill id may follow it), so the fill is read once more with the client token.
   */
  private async withReceipt(fillId: string, status: FillStatus): Promise<FillStatus> {
    if (status.state !== 'finalized' || status.receipt || !this.fills.has(fillId)) return status;
    const st = await this.fill(fillId).catch(() => status);
    return st.state === 'finalized' ? st : status;
  }

  /**
   * Follows a fill until `finalized`, `failed` or `expired` and resolves with that
   * status. The relay's WebSocket pushes every change; polling backs it up (slowly while
   * the socket is open, every `pollMs` without one). `onStatus` sees each new state.
   */
  track(fillId: string, onStatus?: (s: FillStatus) => void, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<FillStatus> {
    const pollMs = this.opts.pollMs ?? 1000;
    return new Promise<FillStatus>((resolve, reject) => {
      let done = false;
      let ws: WebSocket | undefined;
      let wsOpen = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let last = '';
      let rank = -1;
      const finish = (st: FillStatus | null, err?: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(pollTimer);
        clearTimeout(deadline);
        o.signal?.removeEventListener('abort', onAbort);
        try {
          ws?.close();
        } catch {
          /* already closed */
        }
        if (st) resolve(st);
        else reject(err);
      };
      const seen = (st: FillStatus) => {
        if (done || st.fillId !== fillId) return;
        // The socket and the poll race: never step back to an earlier state. A state this
        // SDK does not know is not passed on.
        const r = ORDER.indexOf(st.state);
        if (r === -1 || (r < rank && !isFinal(st.state))) return;
        rank = Math.max(rank, r);
        const key = `${st.state}|${st.txId ?? ''}|${st.error?.class ?? ''}`;
        if (key !== last) {
          last = key;
          onStatus?.(st);
        }
        if (isFinal(st.state)) finish(st);
      };
      const schedule = (ms: number) => {
        clearTimeout(pollTimer);
        if (!done) pollTimer = setTimeout(() => void poll(), ms);
      };
      const poll = async () => {
        try {
          seen(await this.fill(fillId));
        } catch {
          /* unknown yet, or the relay is unreachable: try again */
        }
        schedule(wsOpen ? pollMs * 5 : pollMs);
      };
      const deadline = setTimeout(() => finish(null, new Error(`fill ${fillId} not final after ${o.timeoutMs ?? 600_000} ms`)), o.timeoutMs ?? 600_000);
      const onAbort = () => finish(null, o.signal?.reason ?? new Error('aborted'));
      o.signal?.addEventListener('abort', onAbort);
      // A signal that was aborted before the call fires no event.
      if (o.signal?.aborted) {
        onAbort();
        return;
      }

      if (this.WS) {
        try {
          ws = new this.WS(`${this.relayUrl.replace(/^http/, 'ws')}/relay/v1/client?fill=${encodeURIComponent(fillId)}`);
          ws.onopen = () => {
            wsOpen = true;
          };
          ws.onmessage = (ev) => {
            if (typeof ev.data !== 'string' || ev.data === 'pong') return;
            try {
              const msg = JSON.parse(ev.data);
              if (msg?.type === 'fill.status') seen(msg as FillStatus);
            } catch {
              /* not JSON */
            }
          };
          // Socket gone (refused, dropped): poll at the full rate from now on.
          ws.onclose = () => {
            wsOpen = false;
            ws = undefined;
            schedule(0);
          };
          ws.onerror = () => undefined;
        } catch {
          ws = undefined;
        }
      }
      // A first look right away also catches a fill that was final before we connected.
      schedule(ws ? pollMs : 0);
    });
  }

  // ---- disclosure (compliant) ----

  /**
   * The relay's receipt of a finalized fill this client accepted, checked: signed by the
   * relay key this client holds (the one its quotes were checked against), and stating this
   * client's request, the quote it accepted (by digest), the amounts the quote set, its
   * settlement and solver, the level asked for, and the transaction the status names.
   * Throws when there is none or it does not hold.
   */
  checkReceipt(fillId: string, status: FillStatus): FillReceipt {
    const fill = this.fills.get(fillId);
    const req = fill && this.requests.get(fill.requestId);
    const q = req?.response.quotes.find((x) => x.quoteDigest === fill!.quoteDigest);
    if (!fill || !req || !q) throw new Error(`fill ${fillId} was not accepted by this client`);
    if (status.fillId !== fillId || status.state !== 'finalized') throw new Error(`fill ${fillId} is not finalized`);
    const r = status.receipt;
    const bad = (why: string) => new Error(`the relay's receipt of fill ${fillId} ${why}`);
    if (!r) throw bad('is missing');
    if (!verifyFillReceipt(r, req.relayKey)) throw bad('is not signed by the relay key this client holds');
    const expect: [string, unknown, unknown][] = [
      ['fillId', r.fillId, fillId],
      ['requestId', r.requestId, fill.requestId],
      ['quoteDigest', r.quoteDigest, fill.quoteDigest],
      ['network', r.network, q.network],
      ['pair', JSON.stringify([r.pair.give.type, r.pair.give.token, r.pair.want.type, r.pair.want.token]), JSON.stringify([q.pair.give.type, q.pair.give.token, q.pair.want.type, q.pair.want.token])],
      ['giveAmount', r.giveAmount, q.giveAmount],
      ['wantAmount', r.wantAmount, q.wantAmount],
      ['settlement', r.settlement, q.settlement],
      ['solverId', r.solverId, q.solverId],
      ['privacy', r.privacy, req.privacy],
    ];
    for (const [k, got, want] of expect) if (got !== want) throw bad(`states another ${k}`);
    // The fees the quote's signed terms make, never the relay's display of them.
    const fees = feeAmounts(feeBase(q.pair, q.feeDecl, BigInt(q.giveAmount), BigInt(q.wantAmount)), q.feeDecl);
    if (r.feeAmounts.protocol !== fees.protocol.toString() || r.feeAmounts.app !== fees.app.toString()) throw bad('states other fees');
    if (status.txId && r.txId !== status.txId) throw bad('names another transaction');
    return r;
  }

  /**
   * The disclosure record of a fill this client accepted: the relay's checked receipt of it
   * (`checkReceipt`), the facts it states in readable form, and what only this client knows:
   * the receiving address, the symbols asked for, an offer id (docs/privacy-levels.md §6).
   */
  disclosureRecord(fillId: string, status: FillStatus, executed?: Executed): DisclosureRecord {
    const receipt = this.checkReceipt(fillId, status);
    const fill = this.fills.get(fillId)!;
    const req = this.requests.get(fill.requestId)!;
    const q = req.response.quotes.find((x) => x.quoteDigest === fill.quoteDigest)!;
    return {
      v: 1,
      privacy: req.privacy,
      network: q.network,
      relay: q.relay,
      requestId: q.requestId,
      quoteDigest: q.quoteDigest,
      fillId,
      txId: receipt.txId || null,
      pair: q.pair,
      symbols: { give: req.params.give, want: req.params.want },
      giveAmount: q.giveAmount,
      wantAmount: q.wantAmount,
      feeDecl: q.feeDecl,
      feeAmounts: receipt.feeAmounts,
      solverId: q.solverId,
      settlement: q.settlement,
      receiver: req.params.receiver,
      finalizedAt: receipt.finalizedAt,
      ...(executed?.offerId ? { offerId: executed.offerId } : {}),
      receipt,
    };
  }

  /**
   * Seals a finalized fill's record under `o.label` (`audit/<year>` by default) and, unless
   * `o.post` is false, leaves it with the relay. A failed post still returns the record.
   */
  async disclose(fillId: string, status: FillStatus, o: DisclosureOptions, executed?: Executed): Promise<Disclosure> {
    const record = this.disclosureRecord(fillId, await this.withReceipt(fillId, status), executed);
    const label = o.label ?? disclosureLabel(new Date(record.finalizedAt));
    const sealed = await sealDisclosure(record, o.root, label);
    if (o.post === false) return { record, sealed, label, posted: false };
    try {
      await this.call('POST', `/fills/${encodeURIComponent(fillId)}/disclosure`, { record: sealed }, this.fills.get(fillId)?.token);
      return { record, sealed, label, posted: true };
    } catch (e) {
      return { record, sealed, label, posted: false, postError: String((e as Error).message ?? e) };
    }
  }

  /** `GET /api/v2/fills/:id/disclosure`: the sealed record left for a fill (an auditor's call). */
  disclosure(fillId: string): Promise<PostedDisclosure> {
    return this.call<PostedDisclosure>('GET', `/fills/${encodeURIComponent(fillId)}/disclosure`);
  }

  // ---- one call ----

  /**
   * Quote, accept the best quote, the wallet's part, and track to a final state. Under a
   * shielded level with no `receiver.shielded`, the wallet's own shielded address is used;
   * `compliant` also seals the fill's disclosure record once it is finalized.
   */
  async swap(wallet: ConnectedAPI, p: SwapParams): Promise<SwapResult> {
    const payFees = p.payFees ?? true;
    if (p.privacy === 'compliant' && !p.disclosure) throw new Error('privacy compliant needs disclosure options (a root to seal the record to)');
    if (p.privacy && shieldedLevel(p.privacy) && !p.receiver.shielded) {
      try {
        p = { ...p, receiver: { ...p.receiver, shielded: (await shieldedAddress(wallet)).receiver } };
      } catch (e) {
        throw mapError(e);
      }
    }
    p.onProgress?.({ stage: 'quoting' });
    const quote = await this.quote(p);
    const best = SwapClient.best(quote);
    if (!best) throw new NoQuoteError(quote);
    p.onProgress?.({ stage: 'quoted', quote, best });
    const accepted = await this.accept(quote.requestId, best.quoteDigest, best.settlement === 'solver_offer' ? { dustMode: payFees ? 'wallet' : 'sponsored' } : {});
    p.onProgress?.({ stage: 'accepted', accepted });
    const executed = await this.execute(wallet, accepted, { payFees, onStage: (stage) => p.onProgress?.({ stage }) });
    const status = await this.withReceipt(accepted.fillId, await this.track(accepted.fillId, (status) => p.onProgress?.({ stage: 'status', status })));
    const result: SwapResult = { quote, best, accepted, executed, status, privacy: quote.privacy, resolved: quote.resolved };
    if (status.state !== 'finalized') return result;
    // The fill is final whatever the receipt says: a receipt that does not hold is reported, not thrown.
    try {
      result.receipt = this.checkReceipt(accepted.fillId, status);
    } catch (e) {
      result.receiptError = String((e as Error).message ?? e);
    }
    if (quote.privacy === 'compliant') {
      if (result.receipt) result.disclosure = await this.disclose(accepted.fillId, status, p.disclosure!, executed);
      else result.disclosureError = `no disclosure record without the relay's receipt: ${result.receiptError}`;
    }
    return result;
  }

  // ---- limit offers (the matcher's book) ----

  /**
   * Rests an offer in the relay's book: the wallet makes it (`makeIntent`, the wanted
   * tokens to its own address) and the relay screens and lists it for the matcher. The
   * offer lasts until its intent's TTL, which the wallet sets (MIP-0005).
   */
  async postLimitOffer(wallet: ConnectedAPI, p: LimitOfferParams): Promise<PostedOffer> {
    const side = async (s: LimitSide) => {
      const t = s.kind && /^[0-9a-f]{64,}$/.test(s.token) ? { raw: s.token, kind: s.kind } : await this.token(s.token);
      return { raw: t.raw, kind: (s.kind ?? t.kind) as TokenKind, value: BigInt(s.amount) };
    };
    const give = await side(p.give);
    const want = await side(p.want);
    let tx: string;
    try {
      tx = await makeIntent(wallet, [{ kind: give.kind, type: give.raw, value: give.value }], [{ kind: want.kind, type: want.raw, value: want.value, recipient: await recipient(wallet, { kind: want.kind }) }]);
    } catch (e) {
      throw mapError(e);
    }
    const offer = encodeOfferFile(unhex(tx));
    const r = await this.call<Omit<PostedOffer, 'offer'>>('POST', '/offers', { appId: this.opts.appId, offer });
    return { ...r, offer };
  }

  /** Cancels a resting offer: by the app's key, or by the `cancelToken` its post returned. */
  async cancelLimitOffer(offerId: string, cancelToken?: string): Promise<void> {
    await this.call('DELETE', `/offers/${encodeURIComponent(offerId)}?appId=${encodeURIComponent(this.opts.appId)}`, undefined, cancelToken);
  }

  async book(): Promise<BookEntry[]> {
    return (await this.call<{ offers: BookEntry[] }>('GET', '/offers')).offers;
  }
}

/**
 * The bech32m recipient a wanted output goes to: the wallet's own address, or, when the
 * terms name another receiver, that one in the wallet's address format.
 */
async function recipient(wallet: ConnectedAPI, w: Pick<WantTerm, 'kind'> & { to?: string }): Promise<string> {
  if (w.kind === 'unshielded') {
    const own = (await wallet.getUnshieldedAddress()).unshieldedAddress;
    if (!w.to || unshieldedHex(own) === w.to) return own;
    return bech32mEncode(bech32mDecode(own).hrp, unhex(w.to));
  }
  const own = await shieldedAddress(wallet);
  if (!w.to || own.receiver === w.to) return own.bech32;
  const [cpk, epk] = w.to.split(':');
  if (!cpk || !epk) throw new SwapWalletError('rejected', `bad shielded receiver ${w.to}`);
  return bech32mEncode(bech32mDecode(own.bech32).hrp, unhex(cpk + epk));
}

