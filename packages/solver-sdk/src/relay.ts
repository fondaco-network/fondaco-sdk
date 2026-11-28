import { createHash } from 'node:crypto';
import { openOffer } from '@fondaco/ledger-kit';
import {
  interpolateLadder,
  normalizeKey,
  sameToken,
  signLadder,
  signQuote,
  type FillError,
  type JobDispatch,
  type JobState,
  type LadderFields,
  type QuoteFields,
  type RfqAcceptV2,
  type RfqRequestV2,
  type Settlement,
  type SolverInbound,
  type SolverKey,
  type SwapFeeOutput,
  type Token,
  type TokenPair,
  type Welcome,
  verifyJobDispatch,
} from '@fondaco/protocol';
import { jobTokenKeyOf, SolverError, type JobExpect, type MakerSolver } from './maker.js';
import type { Mid } from './pricing.js';

// Solver SDK 1.0 transport: the Relay 1.0 WebSocket. One connection per
// solver, bearer token, JSON frames; reconnects with backoff and recovers jobs in
// flight through `GET /jobs/:id`. On top of it:
// - `serveRelay`: an inventory solver answering RFQs (signed, binding quotes), building
//   its leg on accept, sponsoring DUST and executing jobs; our own solver is one;
// - `LadderPublisher`: the ladder side of the ladder-and-job protocol;
// - `JobRunner`: claim → proving → submitted (with the transaction and fee openings)
//   → finalized, the relay's view of a job.

export interface RelayClientOptions {
  /** Relay base URL (http[s]://host:port). Off loopback only https:// (wss://). */
  url: string;
  token: string;
  solverId: string;
  key: SolverKey;
  /**
   * The relay's verifying key (hex, as `welcome.relayPublicKey`): the relay our quotes and
   * ladders are bound to, and the key every `job.dispatch` is verified against. Required
   * off loopback. On loopback (the devnet stack) it may be left out: the key of the first
   * `welcome` is then pinned for this process (trust on first use), and a reconnect that
   * presents another key is refused.
   */
  relayPublicKey?: string;
  /**
   * The Midnight network we quote on (`mainnet`, `preprod`, `undeployed`…): quotes and
   * ladders are bound to it. Left out, the relay's own word (`welcome.network`) is taken;
   * given, a relay or a request on another network gets nothing signed.
   */
  network?: string;
  /**
   * The longest a quote of ours binds (default 120 s), whatever the request's
   * `minDeadlineMs`: a request that asks for longer gets no quote.
   */
  maxQuoteTtlMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** `localhost`, 127.0.0.0/8 and ::1 (also IPv4-mapped): a host only this machine reaches. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^(::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * A secret from the environment (`env[name]`), or, only while the relay is on loopback
 * (the devnet stack), a development value derived from a public label. Off loopback a
 * label-derived seed, quote key or token is one anyone can compute, so it is refused.
 */
export function devSecret(env: Record<string, string | undefined>, name: string, label: string, relayUrl: string | undefined): string {
  const v = env[name];
  if (v) return v;
  if (relayUrl && !isLoopbackUrl(relayUrl)) throw new Error(`${name} is required for a relay that is not on loopback (the development default is derived from a public label)`);
  return createHash('sha256').update(label).digest('hex');
}

/** A quote this solver sent, kept until well after it expires (accept and job checks). */
export interface SentQuote {
  req: RfqRequestV2;
  wantAmount: bigint;
  settlement: Settlement;
  expiresAt: number;
}

// Results that matter for settlement (the relay fades a solver whose result it never
// saw): kept per job and resent after a reconnect while the relay's record differs.
const KEPT_RESULTS: JobState[] = ['submitted', 'finalized', 'failed', 'submit-failed'];

type Handler = (frame: any) => void | Promise<void>;

export class RelayClient {
  welcome?: Welcome;
  private ws?: WebSocket;
  private handlers = new Map<string, Set<Handler>>();
  private acks = new Map<string, { resolve: (v: any) => void; timer: NodeJS.Timeout }>();
  private closed = false;
  private backoff = 500;
  private seq = 0;
  private ready?: Promise<Welcome>;
  private pinger?: NodeJS.Timeout;
  private relayKey?: string;
  private readonly sent = new Map<string, SentQuote>();
  // Frames that must reach the relay: queued while the socket is down (review S-C3).
  private pending: Record<string, unknown>[] = [];
  private readonly results = new Map<string, { frame: Record<string, unknown>; at: number }>();

  constructor(readonly opts: RelayClientOptions) {
    const u = new URL(opts.url);
    if (!isLoopbackHost(u.hostname)) {
      // Off this machine the token and every frame need TLS, and the dispatch key is pinned
      // from configuration: a first `welcome` from whoever answers is not a trust anchor.
      if (u.protocol !== 'https:' && u.protocol !== 'wss:') throw new Error(`relay ${u.host}: only https:// (wss://) is allowed off loopback`);
      if (!opts.relayPublicKey) throw new Error(`relay ${u.host}: relayPublicKey is required off loopback`);
    }
    // A key pinned in the earlier, uncompressed form names the same relay.
    this.relayKey = opts.relayPublicKey === undefined ? undefined : normalizeKey(opts.relayPublicKey);
  }

  get maxQuoteTtlMs(): number {
    return this.opts.maxQuoteTtlMs ?? 120_000;
  }

  /** The relay key job dispatches are checked against (configured or pinned). */
  get relayPublicKey(): string | undefined {
    return this.relayKey;
  }

  /** A quote this client sent, by quoteId. */
  sentQuote(quoteId: string): SentQuote | undefined {
    return this.sent.get(quoteId);
  }

  /** The quotes this client sent for a request. */
  sentQuotesFor(requestId: string | undefined): SentQuote[] {
    return requestId ? [...this.sent.values()].filter((s) => s.req.requestId === requestId) : [];
  }

  get solverId(): string {
    return this.opts.solverId;
  }

  /** Connects and resolves on `welcome`; keeps reconnecting until `close()`. */
  connect(): Promise<Welcome> {
    this.ready = new Promise<Welcome>((resolve) => {
      const once = (w: Welcome) => {
        this.off('welcome', once);
        resolve(w);
      };
      this.on('welcome', once);
    });
    this.open();
    return this.ready;
  }

  private open(): void {
    const u = new URL('/relay/v1/solver', this.opts.url);
    u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
    // The token goes in the Authorization header (Node's WebSocket takes headers), not in
    // the URL, which proxies and access logs keep.
    const ws = new (WebSocket as unknown as new (url: URL, init: { headers: Record<string, string> }) => WebSocket)(u, { headers: { authorization: `Bearer ${this.opts.token}` } });
    this.ws = ws;
    ws.addEventListener('open', () => {
      this.backoff = 500;
      clearInterval(this.pinger);
      this.pinger = setInterval(() => this.send({ type: 'ping' }), 20_000);
    });
    ws.addEventListener('message', (ev) => {
      let f: SolverInbound;
      try {
        f = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      // `null`, a number or a typeless object would throw below, inside the socket's
      // listener, where nothing catches it: the process would exit.
      if (typeof f !== 'object' || f === null || typeof (f as { type?: unknown }).type !== 'string') return;
      if (f.type === 'welcome') {
        if (this.relayKey && f.relayPublicKey !== this.relayKey) {
          this.log('relay presented another signing key; disconnecting', { expected: this.relayKey, got: f.relayPublicKey });
          this.close();
          return;
        }
        if (this.opts.network && f.network && f.network !== this.opts.network) {
          this.log('relay is on another network; disconnecting', { expected: this.opts.network, got: f.network });
          this.close();
          return;
        }
        this.relayKey ??= f.relayPublicKey;
        this.welcome = f;
        this.flush();
      }
      if (f.type === 'job.dispatch' && !this.dispatchOk(f)) return;
      if (f.type === 'ack' && this.acks.has(f.ref)) {
        const a = this.acks.get(f.ref)!;
        clearTimeout(a.timer);
        this.acks.delete(f.ref);
        a.resolve(f);
      }
      for (const h of this.handlers.get(f.type) ?? []) {
        void Promise.resolve(h(f)).catch((e) => this.log('handler failed', { type: f.type, error: String(e?.message ?? e) }));
      }
    });
    // Node's WebSocket reports a failed connection attempt with `error` and no `close`:
    // either one schedules the (single) reconnect for this socket.
    let retried = false;
    const retry = (why: Record<string, unknown>) => {
      clearInterval(this.pinger);
      if (this.closed || retried || this.ws !== ws) return;
      retried = true;
      this.log('relay connection lost; reconnecting', { ...why, inMs: this.backoff });
      setTimeout(() => this.open(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 10_000);
    };
    ws.addEventListener('close', (ev) => retry({ code: ev.code, reason: ev.reason }));
    ws.addEventListener('error', () => {
      if (ws.readyState !== WebSocket.OPEN) retry({ error: 'connect failed' });
    });
  }

  on(type: string, h: Handler): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
    return () => this.off(type, h);
  }

  off(type: string, h: Handler): void {
    this.handlers.get(type)?.delete(h);
  }

  send(frame: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /** Sends now, or after the next `welcome` when the socket is down (bounded queue). */
  sendReliably(frame: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN && this.welcome) this.ws.send(JSON.stringify(frame));
    else if (this.pending.length < 1_000) this.pending.push(frame);
    else this.log('frame dropped: queue full', { type: frame.type });
  }

  private flush(): void {
    const q = this.pending;
    this.pending = [];
    for (const f of q) this.send(f);
    // Results the relay may have missed when the last socket died: resend each one whose
    // job the relay does not record in that state.
    const cutoff = Date.now() - 600_000;
    for (const [jobId, r] of this.results) {
      if (r.at < cutoff) {
        this.results.delete(jobId);
        continue;
      }
      void this.getJob(jobId)
        .then((j) => {
          if (j && j.state !== r.frame.state) this.send(r.frame);
        })
        .catch(() => undefined);
    }
  }

  /** The network our quotes and ladders are bound to: ours when configured, else the relay's. */
  get network(): string | undefined {
    return this.opts.network ?? this.welcome?.network;
  }

  // A dispatch must be signed by the relay over its payload (review A2).
  private dispatchOk(j: JobDispatch): boolean {
    const ok = !!this.relayKey && verifyJobDispatch(j, this.opts.solverId, this.relayKey);
    if (!ok) this.log('job.dispatch refused: bad relay signature', { jobId: j.jobId });
    return ok;
  }

  /** Sends a frame with a `ref` and waits for the relay's `ack`. */
  request(frame: Record<string, unknown>, timeoutMs = 10_000): Promise<{ ok: boolean; error?: string; data?: any }> {
    const ref = `${this.opts.solverId}-${Date.now().toString(36)}-${(this.seq++).toString(36)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.acks.delete(ref);
        resolve({ ok: false, error: 'ack timeout' });
      }, timeoutMs);
      this.acks.set(ref, { resolve, timer });
      this.send({ ...frame, ref });
    });
  }

  /**
   * Signs and sends a firm quote (the envelope's `Quote`, MIP draft §6): the request terms
   * repeated, our price, a signature that binds them to this relay and network. The quote
   * binds at most `maxQuoteTtlMs`; when the request asks for longer (`minDeadlineMs`)
   * nothing is sent and the result is false. Nothing is signed either for a request that
   * names another relay or network than the ones we hold.
   */
  quote(req: RfqRequestV2, q: { wantAmount: bigint; settlement: Settlement; expiresAt: number; uses?: string[]; quoteId?: string }): boolean {
    const now = Date.now();
    const expiresAt = Math.min(q.expiresAt, now + this.maxQuoteTtlMs);
    if (!Number.isFinite(req.minDeadlineMs) || expiresAt < now + req.minDeadlineMs) {
      this.log('quote withheld: the request asks for a binding period over maxQuoteTtlMs', { requestId: req.requestId, minDeadlineMs: req.minDeadlineMs, maxQuoteTtlMs: this.maxQuoteTtlMs });
      return false;
    }
    // The relay key is the one we hold, never the frame's word; so is the network.
    if (!this.relayKey || req.relay !== this.relayKey || !this.network || req.network !== this.network) {
      this.log('quote withheld: the request is for another relay or network', { requestId: req.requestId, relay: req.relay, network: req.network });
      return false;
    }
    q = { ...q, expiresAt };
    const quoteId = q.quoteId ?? `${this.opts.solverId}-${req.requestId.slice(-10)}-${(this.seq++).toString(36)}`;
    const fields: QuoteFields = {
      network: req.network,
      relay: req.relay,
      requestId: req.requestId,
      appId: req.appId,
      pair: req.pair,
      giveAmount: req.giveAmount,
      feeDecl: req.feeDecl,
      quoteId,
      solverId: this.opts.solverId,
      wantAmount: q.wantAmount.toString(),
      settlement: q.settlement,
      expiresAt: q.expiresAt,
      uses: q.uses ?? [],
      firm: true,
    };
    for (const [id, s] of this.sent) if (s.expiresAt < now - 900_000) this.sent.delete(id);
    this.sent.set(quoteId, { req, wantAmount: q.wantAmount, settlement: q.settlement, expiresAt: q.expiresAt });
    this.send({ type: 'rfq.quote', ...fields, solverSig: signQuote(fields, this.opts.key) });
    return true;
  }

  /** Signs and pushes a ladder (the envelope's `Ladder`, MIP draft §7) for this relay and network. */
  pushLadder(pair: TokenPair, points: [bigint, bigint][], validUntil: number, seq: number): Promise<{ ok: boolean; error?: string }> {
    if (!this.relayKey || !this.network) return Promise.resolve({ ok: false, error: 'no relay key or network yet' });
    const l: LadderFields = { network: this.network, relay: this.relayKey, solverId: this.opts.solverId, pair, points: points.map(([i, o]) => [i.toString(), o.toString()]), seq, validUntil };
    return this.request({ type: 'ladder.push', ...l, solverSig: signLadder(l, this.opts.key) });
  }

  jobResult(jobId: string, state: JobState, extra: { txId?: string; tx?: string; openings?: unknown[]; dustFee?: string; bytes?: number; error?: FillError } = {}): void {
    const frame = { type: 'job.result', jobId, state, ...extra, at: Date.now() };
    if (KEPT_RESULTS.includes(state)) this.results.set(jobId, { frame, at: Date.now() });
    this.sendReliably(frame);
  }

  /** `GET /jobs/:id`: a job's durable record (recovery after a reconnect or restart). */
  async getJob(jobId: string): Promise<{ jobId: string; kind: string; state: string; fillId: string; dispatch: JobDispatch } | null> {
    const r = await fetch(new URL(`/jobs/${encodeURIComponent(jobId)}`, this.opts.url), { headers: { authorization: `Bearer ${this.opts.token}` }, signal: AbortSignal.timeout(10_000) });
    return r.ok ? r.json() : null;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.pinger);
    this.ws?.close();
  }

  private log(msg: string, extra?: Record<string, unknown>): void {
    (this.opts.log ?? ((m, e) => console.log(JSON.stringify({ msg: m, solverId: this.opts.solverId, ...e }))))(msg, extra);
  }
}

// ---- reference price (the relay's data feed) ----

/**
 * Bounds on the relay's mid, which is unsigned data: a mid outside `[min, max]` (USDM per
 * NIGHT) or that moved more than `maxMoveBps` since the last one taken is refused, and
 * quoting stops until a sane one arrives.
 */
export interface RefPriceBand {
  min?: Mid;
  max?: Mid;
  /** Largest move between two mids taken (default 500 bps). */
  maxMoveBps?: number;
  /**
   * A larger move is taken once the new mid has held (within `maxMoveBps` of itself) for
   * this many polls in a row (default 15, 30 s at the default poll): a real market move
   * resumes quoting, a single bad value does not. `min`/`max` still bound it.
   */
  confirmPolls?: number;
}

/** A decimal ("0.05") as an exact ratio. */
export function parseMid(s: string): Mid {
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(s.trim());
  if (!m) throw new Error(`not a decimal price: ${s}`);
  const frac = m[2] ?? '';
  return { num: BigInt(m[1]! + frac), den: 10n ** BigInt(frac.length) };
}

/**
 * REF_PRICE_MIN, REF_PRICE_MAX (decimal USDM per NIGHT), REF_PRICE_MAX_MOVE_BPS and
 * REF_PRICE_CONFIRM_POLLS. A value that does not parse throws: a NaN bound would stop
 * quoting (or never confirm a move) without saying why.
 */
export function refPriceBandFromEnv(env: Record<string, string | undefined>): RefPriceBand {
  const band: RefPriceBand = {
    ...(env.REF_PRICE_MIN ? { min: parseMid(env.REF_PRICE_MIN) } : {}),
    ...(env.REF_PRICE_MAX ? { max: parseMid(env.REF_PRICE_MAX) } : {}),
    ...(env.REF_PRICE_MAX_MOVE_BPS ? { maxMoveBps: envInt(env, 'REF_PRICE_MAX_MOVE_BPS', 0, { min: 1 }) } : {}),
    ...(env.REF_PRICE_CONFIRM_POLLS ? { confirmPolls: envInt(env, 'REF_PRICE_CONFIRM_POLLS', 0, { min: 1 }) } : {}),
  };
  if (band.min && band.min.num === 0n) throw new Error('REF_PRICE_MIN must be above 0');
  if (band.min && band.max && lt(band.max, band.min)) throw new Error('REF_PRICE_MIN is above REF_PRICE_MAX');
  return band;
}

/**
 * An integer setting (`env[name]`, else `fallback`). Throws on anything but digits (an
 * optional leading minus when `min` allows it) or a value outside `[min, max]`:
 * `Number("abc")` is NaN and `Number("")` is 0, both silently wrong for a setting.
 */
export function envInt(env: Record<string, string | undefined>, name: string, fallback: number, o: { min?: number; max?: number } = {}): number {
  const raw = env[name];
  const v = raw === undefined || raw === '' ? fallback : /^-?[0-9]{1,15}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  const min = o.min ?? 0;
  const max = o.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  return v;
}

const lt = (a: Mid, b: Mid) => a.num * b.den < b.num * a.den;

/** Why `mid` is outside the band (null when it is inside), given the last mid taken. */
export function midOutsideBand(mid: Mid, band: RefPriceBand, last: Mid | null): string | null {
  if (mid.num <= 0n || mid.den <= 0n) return 'not a positive price';
  if (band.min && lt(mid, band.min)) return 'below REF_PRICE_MIN';
  if (band.max && lt(band.max, mid)) return 'above REF_PRICE_MAX';
  if (last) {
    // |mid - last| / last in bps, cross-multiplied.
    const diff = mid.num * last.den - last.num * mid.den;
    const abs = diff < 0n ? -diff : diff;
    if (abs * 10_000n > BigInt(band.maxMoveBps ?? 500) * last.num * mid.den) return `moved more than ${band.maxMoveBps ?? 500} bps`;
  }
  return null;
}

/**
 * The relay's reference mid (`/api/v2/network`), USDM per NIGHT as a ratio, polled and
 * checked against a band (`RefPriceBand`). Off loopback the band needs `min` and `max`.
 */
export class RefPrice {
  mid: Mid | null = null;
  at = 0;
  /** Why the last mid was refused, until one is taken again. */
  refused: string | null = null;
  private last: Mid | null = null;
  /** A level that jumped from `last`, and for how many polls in a row it has held. */
  private pending: { mid: Mid; polls: number } | null = null;
  private timer?: NodeJS.Timeout;
  constructor(
    readonly relayUrl: string,
    readonly everyMs = 2_000,
    readonly band: RefPriceBand = {},
  ) {
    if (!isLoopbackUrl(relayUrl) && (!band.min || !band.max)) throw new Error('RefPrice: a relay off loopback needs a price band (REF_PRICE_MIN and REF_PRICE_MAX)');
  }

  async start(): Promise<void> {
    await this.poll();
    this.timer = setInterval(() => void this.poll(), this.everyMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Takes or refuses a mid (the poll's step, public for tests). */
  offer(mid: Mid): boolean {
    let why = midOutsideBand(mid, this.band, this.last);
    if (why?.startsWith('moved')) {
      // A jump from the last mid taken: count how long the new level holds.
      const p = this.pending;
      const steady = p !== null && midOutsideBand(mid, { maxMoveBps: this.band.maxMoveBps }, p.mid) === null;
      this.pending = steady ? { mid: p.mid, polls: p.polls + 1 } : { mid, polls: 1 };
      if (this.pending.polls >= (this.band.confirmPolls ?? 15)) why = null;
    } else if (why) {
      this.pending = null;
    }
    if (why) {
      if (this.refused !== why) console.log(JSON.stringify({ msg: 'reference mid refused; not quoting', why, mid: `${mid.num}/${mid.den}` }));
      this.refused = why;
      this.mid = null;
      return false;
    }
    this.refused = null;
    this.pending = null;
    this.mid = mid;
    this.last = mid;
    this.at = Date.now();
    return true;
  }

  private async poll(): Promise<void> {
    try {
      const n = await (await fetch(new URL('/api/v2/network', this.relayUrl), { signal: AbortSignal.timeout(5_000) })).json();
      if (Array.isArray(n.referenceMid)) this.offer({ num: BigInt(n.referenceMid[0]), den: BigInt(n.referenceMid[1]) });
    } catch {
      /* keep the last mid; quoting stops when it gets old */
    }
  }

  fresh(maxAgeMs = 30_000): boolean {
    return this.mid !== null && Date.now() - this.at < maxAgeMs;
  }
}

// ---- jobs ----

export type JobHandler = (job: JobDispatch, progress: (state: JobState) => void) => Promise<{ txId: string; tx?: string; openings?: unknown[]; dustFee?: bigint; bytes?: number }>;

/**
 * Runs dispatched jobs once each: `claimed` at once, then `proving`, then `submitted`
 * with the transaction; `finalized` comes from the settlement watch. Redispatches of a
 * job already running are ignored; a reconnect re-reads unfinished jobs from the relay.
 */
export class JobRunner {
  private running = new Map<string, Promise<void>>();
  private done = new Set<string>();
  private readonly offs: (() => void)[];
  private stopped = false;

  constructor(
    readonly client: RelayClient,
    readonly handlers: Partial<Record<JobDispatch['kind'], JobHandler>>,
    readonly onSubmitted?: (job: JobDispatch, txId: string) => void,
  ) {
    this.offs = [client.on('job.dispatch', (j: JobDispatch) => this.run(j)), client.on('welcome', () => void this.recover())];
  }

  /**
   * Takes no new job from now on. Jobs already running finish and report: their
   * transactions may already be on their way to the chain.
   */
  stop(): void {
    this.stopped = true;
    for (const off of this.offs) off();
  }

  private run(job: JobDispatch): void {
    if (this.stopped || this.running.has(job.jobId) || this.done.has(job.jobId)) return;
    const h = this.handlers[job.kind];
    if (!h) {
      this.client.jobResult(job.jobId, 'failed', { error: { class: 'invalid_offer', message: `this solver does not take ${job.kind} jobs` } });
      return;
    }
    if (job.deadline < Date.now()) return;
    this.client.jobResult(job.jobId, 'claimed');
    const p = h(job, (state) => this.client.jobResult(job.jobId, state))
      .then((r) => {
        this.client.jobResult(job.jobId, 'submitted', { txId: r.txId, tx: r.tx, openings: r.openings, dustFee: r.dustFee?.toString(), bytes: r.bytes });
        this.onSubmitted?.(job, r.txId);
      })
      .catch((e) => {
        const error: FillError = e instanceof SolverError ? e.error : { class: 'internal', message: String(e?.message ?? e) };
        this.client.jobResult(job.jobId, error.class === 'rejected' ? 'submit-failed' : 'failed', { error });
      })
      .finally(() => {
        this.running.delete(job.jobId);
        this.done.add(job.jobId);
      });
    this.running.set(job.jobId, p);
  }

  private async recover(): Promise<void> {
    for (const id of this.running.keys()) {
      const j = await this.client.getJob(id).catch(() => null);
      if (j && ['failed', 'finalized'].includes(j.state)) this.running.delete(id);
    }
  }
}

// ---- an inventory solver on Relay 1.0 ----

export type Pricer = (req: RfqRequestV2) => Promise<PricedQuote | null> | PricedQuote | null;

export interface PricedQuote {
  wantAmount: bigint;
  settlement: Settlement;
  /** How long the quote binds; at least the request's minDeadlineMs. */
  ttlMs?: number;
  uses?: string[];
}

/**
 * Serves a `MakerSolver` on Relay 1.0: prices each `rfq.request` with `price`
 * and sends a signed, binding quote; on `rfq.accept` builds and proves the leg and
 * answers `rfq.made`; takes `sponsor` jobs (our DUST on the user's balanced
 * transaction) and `fill` jobs (completing a user's offer); reports settlement of its
 * legs as `job.result finalized`. Dry-run solvers run the same code: the relay only
 * records their quotes.
 */
/**
 * Each key (a quote, a request, a fill) is acted on once: `begin` is false while it runs
 * or after it succeeded; a failure frees it for a retry. Entries lapse after an hour.
 */
export class OnceGuard {
  private readonly m = new Map<string, { done: boolean; at: number }>();
  begin(key: string): boolean {
    const now = Date.now();
    for (const [k, v] of this.m) if (v.at < now - 3_600_000) this.m.delete(k);
    if (this.m.has(key)) return false;
    this.m.set(key, { done: false, at: now });
    return true;
  }
  done(key: string): void {
    this.m.set(key, { done: true, at: Date.now() });
  }
  fail(key: string): void {
    if (this.m.get(key)?.done === false) this.m.delete(key);
  }
}

/**
 * The quoting half of `serveRelay`: prices each `rfq.request` and sends a signed,
 * binding quote. Alone it is a solver that quotes and builds nothing, which is all a
 * solver in dry run is asked to do (its quotes never win): `fondaco-solver gate-check` runs it
 * without a chain. A solver that is accepted needs `serveRelay`.
 */
export function serveQuotes(client: RelayClient, opts: { price: Pricer; onQuote?: (req: RfqRequestV2, q: PricedQuote | null, ms: number) => void }): { stop(): void } {
  return {
    stop: client.on('rfq.request', async (req: RfqRequestV2) => {
      const t0 = performance.now();
      let q: PricedQuote | null = null;
      try {
        q = await opts.price(req);
      } catch {
        q = null;
      }
      opts.onQuote?.(req, q, Math.round(performance.now() - t0));
      if (!q || q.wantAmount <= 0n) return;
      client.quote(req, { wantAmount: q.wantAmount, settlement: q.settlement, uses: q.uses, expiresAt: Date.now() + Math.max(req.minDeadlineMs + 5_000, q.ttlMs ?? 0) });
    }),
  };
}

// A user offer reaches us as a fill job some time after the quote it fills was accepted:
// the job is refused once the quote expired longer ago than this.
const FILL_JOB_GRACE_MS = 90_000;

export function serveRelay(
  solver: MakerSolver,
  client: RelayClient,
  opts: {
    price: Pricer;
    /** Most DUST one sponsorship may cost us (default: the maker's `maxSponsorDust`). */
    maxSponsorDust?: bigint;
    /** Most DUST one fill job may cost us (default: the sponsorship cap). */
    maxFillDust?: bigint;
    onQuote?: (req: RfqRequestV2, q: PricedQuote | null, ms: number) => void;
    /** A quote of ours became a fill (accept or job): fill id → request id. */
    onFill?: (fillId: string, requestId: string) => void;
    /** Return false to ignore an accept (fade drills only: the relay penalises it). */
    acceptFilter?: (a: RfqAcceptV2) => boolean;
  },
): { stop(): void } {
  const makeJobs = new Map<string, string>();
  const offs: (() => void)[] = [];
  const once = new OnceGuard();

  offs.push(serveQuotes(client, opts).stop);

  offs.push(
    client.on('rfq.accept', async (a: RfqAcceptV2 & { jobId: string }) => {
      if (opts.acceptFilter && !opts.acceptFilter(a)) return;
      // The terms must be the quote we signed (review A2): a relay cannot make us pay more,
      // receive less, pay someone else, or carry more fees than the request declared.
      const bad = acceptMismatch(a, client.sentQuote(a.quoteId));
      if (bad) {
        console.log(JSON.stringify({ msg: 'rfq.accept refused: terms do not match our quote', solverId: client.solverId, fillId: a.fillId, why: bad }));
        client.jobResult(a.jobId, 'failed', { error: { class: 'invalid_offer', message: `terms do not match our quote: ${bad}` } });
        return;
      }
      // One leg per quote: a second accept of it (a replay, or another fill) builds nothing.
      const key = `quote:${a.quoteId}`;
      if (!once.begin(key)) {
        console.log(JSON.stringify({ msg: 'rfq.accept ignored: quote already accepted', solverId: client.solverId, fillId: a.fillId, quoteId: a.quoteId }));
        return;
      }
      makeJobs.set(a.fillId, a.jobId);
      opts.onFill?.(a.fillId, a.requestId);
      client.jobResult(a.jobId, 'claimed');
      try {
        client.jobResult(a.jobId, 'proving');
        const o = await solver.buildOffer(a.fillId, a.terms);
        once.done(key);
        client.sendReliably({ type: 'rfq.made', requestId: a.requestId, quoteId: a.quoteId, fillId: a.fillId, offer: o.offer, tx: o.tx, openings: o.openings, proveMs: o.proveMs });
      } catch (e) {
        once.fail(key);
        const error: FillError = e instanceof SolverError ? e.error : { class: 'internal', message: String((e as Error).message ?? e) };
        client.jobResult(a.jobId, 'failed', { error });
      }
    }),
  );

  // Settlement of a leg the wallet submitted (or we sponsored): report on the make job.
  offs.push(
    solver.on((s) => {
      const jobId = makeJobs.get(s.swapId);
      if (!jobId) return;
      if (s.kind === 'settled') {
        client.jobResult(jobId, 'finalized', { txId: s.txHash, bytes: s.bytes, dustFee: s.dustFee });
        makeJobs.delete(s.swapId);
      } else if (s.kind === 'expired') makeJobs.delete(s.swapId);
    }),
  );

  const sponsorCap = opts.maxSponsorDust ?? solver.cfg.maxSponsorDust;
  const fillDustCap = opts.maxFillDust ?? sponsorCap;
  const runner = new JobRunner(client, {
    // Only for a leg we made, and never above our own cap (review S-P2).
    sponsor: async (job) => {
      if (!job.fillId || !makeJobs.has(job.fillId)) throw new SolverError({ class: 'invalid_offer', message: 'sponsor job for a fill we did not make' });
      const r = await solver.sponsorFees(job.fillId, job.tx!, capDust(job.maxDust, sponsorCap), job.requireOutputs ?? []);
      return { txId: r.txHash, dustFee: r.dustFee, bytes: r.bytes };
    },
    // The user's offer must be the one our quote priced: we pay out at most the quoted
    // amount and receive at least the request's (review A2), once per request, while the
    // quote is still live, within our DUST cap.
    fill: async (job, progress) => {
      const q = client.sentQuotesFor(job.requestId).find((s) => s.settlement === 'user_offer');
      if (!q) throw new SolverError({ class: 'invalid_offer', message: 'fill job for a request we did not quote' });
      if (q.expiresAt + FILL_JOB_GRACE_MS < Date.now()) throw new SolverError({ class: 'invalid_offer', message: 'fill job for a quote that has expired' });
      const fees = feesMismatch(job.feeOutputs ?? [], q);
      if (fees) throw new SolverError({ class: 'invalid_offer', message: fees });
      const key = `request:${q.req.requestId}`;
      if (!once.begin(key)) throw new SolverError({ class: 'invalid_offer', message: 'this request is already being filled, or was' });
      try {
        if (job.requestId) opts.onFill?.(job.fillId!, job.requestId);
        progress('proving');
        const r = await solver.completeJob(job.fillId!, [job.offer!], job.feeOutputs, {
          ttlMs: Math.max(60_000, job.deadline - Date.now()),
          maxDust: capDust(job.maxDust, fillDustCap),
          expect: { pays: { [jobTokenKeyOf(q.req.pair.want)]: q.wantAmount }, receives: { [jobTokenKeyOf(q.req.pair.give)]: BigInt(q.req.giveAmount) } },
        });
        once.done(key);
        return { txId: r.txHash, tx: r.tx, openings: r.openings, dustFee: r.dustFee, bytes: r.bytes };
      } catch (e) {
        once.fail(key);
        throw e;
      }
    },
  });
  offs.push(() => runner.stop());

  return {
    stop() {
      for (const o of offs) o();
    },
  };
}

/** A base-unit amount on the wire: an unsigned decimal integer string. */
const isAmount = (v: unknown): v is string => typeof v === 'string' && /^[0-9]{1,40}$/.test(v);

/** The lower of the DUST a job asks for and our own cap (the cap when it asks nothing). */
export function capDust(asked: string | undefined, cap: bigint): bigint {
  if (asked === undefined || !/^[0-9]{1,40}$/.test(asked)) return cap;
  const a = BigInt(asked);
  return a < cap ? a : cap;
}

/** Why an accept's terms differ from the quote we sent (null when they match). */
export function acceptMismatch(a: RfqAcceptV2, q: SentQuote | undefined): string | null {
  if (!q) return 'not a quote of ours';
  if (q.expiresAt <= Date.now()) return 'our quote has expired';
  const t = a.terms;
  // `BigInt` alone takes " 5", "0x10" and "", and throws on the rest.
  if (!t || !t.give || !t.want || !t.receiver || !Array.isArray(t.fees) || !isAmount(t.give.amount) || !isAmount(t.want.amount)) return 'malformed terms';
  if (q.req.requestId !== a.requestId) return 'another request';
  if (q.settlement !== 'solver_offer') return 'not a solver_offer quote';
  if (!legIs(t.give, q.req.pair.want) || BigInt(t.give.amount) !== q.wantAmount) return 'give differs from the quote';
  if (!legIs(t.want, q.req.pair.give) || BigInt(t.want.amount) !== BigInt(q.req.giveAmount)) return 'want differs from the request';
  // The user's address comes with the accept alone (the request does not carry it): it
  // must be of the kind the token we pay is received at. Whether it is the user's own is
  // the user's to check, on the leg.
  const to = q.req.pair.want.type === 'UNSHIELDED' ? t.receiver.unshielded : t.receiver.shielded;
  if (typeof to !== 'string' || to === '') return 'no receiver for the token we pay';
  if (!(t.expiresAt > Date.now() && t.expiresAt <= Date.now() + 3_600_000)) return 'expiry out of range';
  return feesMismatch(t.fees, q);
}

/** Whether a leg of an accept's terms (raw type and lowercase kind) is this token. */
const legIs = (leg: { token: string; kind: string }, t: Token): boolean => leg.token === t.token && leg.kind === (t.type === 'UNSHIELDED' ? 'unshielded' : 'shielded');

/**
 * Fee outputs within the request's declaration: in the pair's tokens only, and per token
 * at most `protocolBps + appBps` of the leg in that token (plus one unit per output for
 * rounding).
 */
export function feesMismatch(fees: { token: string; amount: string }[], q: SentQuote): string | null {
  const bps = BigInt(q.req.feeDecl.protocolBps + q.req.feeDecl.appBps);
  const leg: Record<string, bigint> = { [q.req.pair.give.token]: BigInt(q.req.giveAmount), [q.req.pair.want.token]: q.wantAmount };
  const total: Record<string, bigint> = {};
  for (const f of fees) {
    // A negative amount would offset another fee in the sum below.
    if (!isAmount(f?.amount)) return 'malformed fee amount';
    if (!(f.token in leg)) return `fee in a token outside the pair (${String(f.token).slice(0, 8)}…)`;
    total[f.token] = (total[f.token] ?? 0n) + BigInt(f.amount);
  }
  for (const [tok, sum] of Object.entries(total)) {
    const n = BigInt(fees.filter((f) => f.token === tok).length);
    if (sum > (leg[tok]! * bps) / 10_000n + n) return `fees of ${sum} exceed the declared ${bps} bps`;
  }
  return null;
}

// ---- ladders ----

/**
 * The ladder side of the ladder-and-job protocol: every `everyMs` push a full ladder per
 * pair, computed by `points(pair)` as (solver receives, solver pays out) before fees.
 */
export class LadderPublisher {
  private seq = Date.now();
  private timer?: NodeJS.Timeout;
  // What we published, for bounding the jobs dispatched against it (newest last).
  private readonly published: { pair: TokenPair; points: [string, string][]; validUntil: number }[] = [];

  constructor(readonly client: RelayClient, readonly pairs: TokenPair[], readonly points: (pair: TokenPair) => [bigint, bigint][] | null, readonly everyMs = 2_000, readonly validMs = 6_000) {}

  start(): void {
    const push = async () => {
      for (const pair of this.pairs) {
        const pts = this.points(pair);
        if (!pts || pts.length === 0) continue;
        const validUntil = Date.now() + this.validMs;
        // Recorded before the push: a job may follow the relay's ack before we see it.
        this.record(pair, pts, validUntil);
        const r = await this.client.pushLadder(pair, pts, validUntil, ++this.seq);
        if (!r.ok) console.log(JSON.stringify({ msg: 'ladder refused', solverId: this.client.solverId, error: r.error }));
      }
    };
    // One round at a time: a push may wait for its ack (10 s while the relay is away)
    // longer than `everyMs`. A failed round (the caller's `points` throwing, say) is
    // logged, never left as an unhandled rejection, which would end the process.
    let busy = false;
    const tick = () => {
      if (busy) return;
      busy = true;
      push()
        .catch((e) => console.log(JSON.stringify({ msg: 'ladder round failed', solverId: this.client.solverId, error: String((e as Error)?.message ?? e) })))
        .finally(() => (busy = false));
    };
    tick();
    this.timer = setInterval(tick, this.everyMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** @internal Records a ladder as published (`start` does; tests call it directly). */
  record(pair: TokenPair, points: [bigint, bigint][], validUntil: number): void {
    this.published.push({ pair, points: points.map(([i, o]) => [i.toString(), o.toString()]), validUntil });
    const cutoff = Date.now() - 3_600_000;
    while (this.published.length > 0 && (this.published[0]!.validUntil < cutoff || this.published.length > 2_000)) this.published.shift();
  }

  /**
   * The most any of our ladders for `pair` that were live within the last `windowMs`
   * pays out for `amountIn` (null when none covers it): the bound a dispatched job is
   * held to, since the relay quoted the user from one of them.
   */
  maxOutput(pair: TokenPair, amountIn: bigint, windowMs: number): bigint | null {
    const since = Date.now() - windowMs;
    let best: bigint | null = null;
    for (const l of this.published) {
      if (l.validUntil < since || !sameToken(l.pair.give, pair.give) || !sameToken(l.pair.want, pair.want)) continue;
      const out = interpolateLadder(l.points, amountIn);
      if (out !== null && (best === null || out > best)) best = out;
    }
    return best;
  }
}

/**
 * The bound for a ladder fill job (ladders carry no per-request quote): the user's offer
 * gives `pair.give` (fees in that token come off it first, at most `maxFeeBps` of it) and
 * may take at most what our own recent ladders pay for the net input, and nothing else
 * (review A2). Throws a `SolverError` when the job is outside our ladders.
 */
export function ladderJobExpect(ladders: LadderPublisher, pair: TokenPair, offer: string, fees: SwapFeeOutput[], o: { windowMs: number; maxFeeBps?: number }): JobExpect {
  const refuse = (message: string) => new SolverError({ class: 'invalid_offer', message });
  // A negative fee would lower the total and raise the net input the ladder pays for.
  if (fees.some((f) => !isAmount(f.amount))) throw refuse('malformed fee amount');
  let gives = 0n;
  try {
    // The give token of its kind: the same raw type of the other kind is another token.
    const tag = pair.give.type === 'UNSHIELDED' ? 'unshielded' : 'shielded';
    for (const [tt, v] of openOffer(offer).tx.imbalances(0)) if (tt.tag === tag && tt.raw === pair.give.token && v > 0n) gives += v;
  } catch (e) {
    throw refuse(`offer does not decode: ${String((e as Error).message ?? e)}`);
  }
  if (gives <= 0n) throw refuse('offer gives nothing in the ladder pair');
  let feeTotal = 0n;
  for (const f of fees) {
    if (f.token !== pair.give.token) throw refuse(`fee output in a token other than ${pair.give.token.slice(0, 8)}…`);
    feeTotal += BigInt(f.amount);
  }
  const maxFee = (gives * BigInt(o.maxFeeBps ?? 100)) / 10_000n + BigInt(fees.length);
  if (feeTotal > maxFee) throw refuse(`fees of ${feeTotal} exceed ${o.maxFeeBps ?? 100} bps of the input`);
  const net = gives - feeTotal;
  const out = net > 0n ? ladders.maxOutput(pair, net, o.windowMs) : null;
  if (out === null || out <= 0n) throw refuse('no ladder of ours covers this size');
  return { pays: { [jobTokenKeyOf(pair.want)]: out }, receives: { [jobTokenKeyOf(pair.give)]: gives } };
}

// ---- webhook adapter ----

/**
 * A pricer for bots and agents: the price comes from an HTTP endpoint
 * that never touches ledger logic. It receives the request (pair, size, fees, notional)
 * and answers `{ "wantAmount": "…" }` or `{ "decline": true }`; the SDK signs the quote
 * and does everything after acceptance.
 *
 * `bound` is the most we will pay out for a request (`midBound` gives one from the
 * reference mid and our inventory; null declines): a webhook bug, or anyone between us
 * and an http:// webhook, cannot make the SDK sign a quote above it.
 */
export function webhookPricer(url: string, opts: { bound: (req: RfqRequestV2) => bigint | null; timeoutMs?: number; settlement?: Settlement }): Pricer {
  return async (req) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 250);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: req.requestId, pair: req.pair, giveAmount: req.giveAmount, minWantAmount: req.minWantAmount, feeDecl: req.feeDecl, notional: req.notional, settlements: req.settlements }),
        signal: ctl.signal,
      });
      const b = await r.json();
      if (!r.ok || b.decline || typeof b.wantAmount !== 'string' || !/^[0-9]{1,40}$/.test(b.wantAmount)) return null;
      const settlement = opts.settlement ?? (req.settlements.includes('solver_offer') ? 'solver_offer' : 'user_offer');
      if (!req.settlements.includes(settlement)) return null;
      const want = BigInt(b.wantAmount);
      const max = opts.bound(req);
      if (want <= 0n || max === null || want > max) {
        if (max !== null && want > max) console.log(JSON.stringify({ msg: 'webhook price refused: above our bound', requestId: req.requestId, wantAmount: b.wantAmount, bound: max.toString() }));
        return null;
      }
      return { wantAmount: want, settlement };
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };
}

/**
 * A `webhookPricer` bound: what the reference mid pays for the request plus
 * `toleranceBps`, and never more than `available(token)` of what we pay out. Null (no
 * quote) without a fresh mid or outside the USDM/NIGHT pair.
 */
export function midBound(ref: RefPrice, tokens: { usdm: string; night: string }, o: { toleranceBps: number; available: (token: string) => bigint }): (req: RfqRequestV2) => bigint | null {
  return (req) => {
    if (!ref.fresh() || !ref.mid) return null;
    const { num, den } = ref.mid;
    const give = BigInt(req.giveAmount);
    const up = (x: bigint) => (x * BigInt(10_000 + o.toleranceBps)) / 10_000n;
    let atMid: bigint;
    if (req.pair.give.token === tokens.usdm && req.pair.want.token === tokens.night) atMid = (give * den) / num;
    else if (req.pair.give.token === tokens.night && req.pair.want.token === tokens.usdm) atMid = (give * num) / den;
    else return null;
    const cap = up(atMid);
    const avail = o.available(req.pair.want.token);
    return cap < avail ? cap : avail;
  };
}
