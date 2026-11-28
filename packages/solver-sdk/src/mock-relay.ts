import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { balanceSealed, checkSolverLeg, DevnetClient, hex, openOffer, ShieldedWallet, swapTokens, WalletRuntime, type SealedTx } from '@fondaco/ledger-kit';
import {
  feeAmounts,
  feeBase,
  ladderFormError,
  ladderPayload,
  quoteFormError,
  quoteMatchesTerms,
  quotePayload,
  RELAY_PROTOCOL,
  signedBy,
  signingKeyFromSecret,
  signJobDispatch,
  type FeeDeclaration,
  type FillError,
  type JobDispatch,
  type JobKind,
  type LadderFields,
  type MakeTerms,
  type PrivacyLevel,
  type Receiver,
  type RfqRequestV2,
  type Settlement,
  type SigningKey,
  type SolverKind,
  type SwapFeeOutput,
  type Token,
  type TokenPair,
} from '@fondaco/protocol';
import { formatRecipient } from './maker.js';
import { buyNight, sellNight, type Mid } from './pricing.js';
import type { Pricer } from './relay.js';
import { acceptWs, refuseWs, type WsConn } from './ws-server.js';

// An in-process Relay 1.0 for solver development (docs/devex.md §3): the solver WebSocket
// (`/relay/v1/solver`), `/api/v2/network` for the reference mid and `GET /jobs/:id`, on
// loopback. It sends the frames the Elixir relay sends (welcome, rfq.request, rfq.accept,
// job.dispatch signed over the job payload, ack, error, pong) and checks what comes back
// as the relay does (apps/relay `Routing.Request.check_quote`): the envelope's form, the
// request terms repeated, the fee declaration, the binding period, one quote per solver,
// and the signature under a key registered for the solver, never one from the frame. It
// ranks the valid quotes, accepts the best live one, and keeps what the programme's
// admission gate reads (docs/solver-programme.md): response times, bad signatures,
// would-win, fades.
//
// What is real and what is not:
// - signatures, digests, the request terms and the accept terms are the protocol's own
//   (`@fondaco/protocol`), so a quote that passes here passes the relay's form and terms checks;
// - with `chain` (a devnet's URL) a fill runs on that devnet: the leg is checked by
//   `checkSolverLeg` (as a wallet would; proofs are the devnet's mock proofs, not
//   verified), balanced by a demo user's wallet without DUST, dispatched back as a signed
//   `sponsor` job, and finalized when the solver reports its settlement;
// - without `chain` an `rfq.made` is taken as delivered with its bytes unread: the
//   outcome says "not checked on chain";
// - `user_offer` fills and ladder jobs are not dispatched (ladders are signature-checked and
//   acknowledged only), and a sell in chain mode is quoted but not accepted: the demo user's
//   wallet cannot balance an unshielded deficit;
// - no KYB, bond, limits, quote budget or kill switch: the gate report marks those as not
//   simulated.

/** Which way a mock request trades: `buy` gives USDM for NIGHT, `sell` NIGHT for USDM. */
export type Side = 'buy' | 'sell';

export interface MockRequest {
  side?: Side;
  /** What the user gives, in base units of the give token. */
  giveAmount: bigint | string;
  appId?: string;
  settlements?: Settlement[];
  minDeadlineMs?: number;
  privacy?: PrivacyLevel;
}

/** A recorded request flow: each request at `atMs` after the run starts. */
export interface TraceEntry {
  atMs: number;
  request: MockRequest;
}

export type Flow = 'steady' | 'burst' | 'quiet' | TraceEntry[];

export interface MockSolver {
  solverId: string;
  /** Bearer token the solver connects with (generated when left out). */
  token?: string;
  /** Its quote keys (hex verifying keys), or a `SolverKey` whose key is taken. */
  publicKeys?: string[];
  key?: SigningKey;
  kind?: SolverKind;
  /** `dry_run`: quotes recorded, never accepted. Default: the relay's `dryRun` option. */
  status?: 'dry_run' | 'live';
}

export interface MockRelayOptions {
  /** Default `undeployed` (the devnet's). */
  network?: string;
  /** The relay's signing secret (hex). Default: a fixed demo key, so the relay key is stable across runs. */
  relaySecret?: string;
  port?: number;
  /** Every solver in dry run unless registered otherwise (default false). */
  dryRun?: boolean;
  /** USDM per NIGHT, as `/api/v2/network` serves it (default 0.05). */
  referenceMid?: Mid;
  feeDecl?: { protocolBps: number; appBps: number };
  /** The relay waits at least `minWaitMs` and at most `maxWaitMs` for quotes (default 200 and 1 000). */
  minWaitMs?: number;
  maxWaitMs?: number;
  /** How long a quote must bind (default 60 s, the programme's). */
  minDeadlineMs?: number;
  /** No `rfq.made` within this of the accept is a fade (default 30 s). */
  makeTimeoutMs?: number;
  /** A sponsor job not submitted within this is a fade (default 60 s). */
  jobTimeoutMs?: number;
  /** A submitted fill not finalized within this has failed on chain (default 60 s). */
  settleTimeoutMs?: number;
  /** TTL of the leg an accept asks for (default 180 s). */
  offerTtlMs?: number;
  /** Run fills on a devnet (`startDevnet` of `@fondaco/devnet`, or `scripts/stack.sh`'s): see above. */
  chain?: { devnetUrl: string; userSeed?: Uint8Array };
  /** Raw token types; default the devnet's USDM and NIGHT (`swapTokens()`). */
  tokens?: { usdm: string; night: string };
}

/** Everything the relay sees, as it happens (`fondaco-solver dev` prints these). */
export type MockRelayEvent =
  | { kind: 'connected' | 'disconnected'; solverId: string }
  | { kind: 'request'; request: RfqRequestV2; solvers: string[] }
  | { kind: 'quote'; solverId: string; requestId: string; quoteId: string; wantAmount: string; settlement: Settlement; ms: number }
  | { kind: 'refused'; solverId: string; requestId?: string; reason: string }
  | { kind: 'closed'; requestId: string; quotes: number; best: { solverId: string; quoteId: string; wantAmount: string } | null; winner: string | null; dryRun: boolean }
  | { kind: 'accept'; fillId: string; requestId: string; solverId: string; quoteId: string; terms: MakeTerms }
  | { kind: 'made'; fillId: string; solverId: string; proveMs?: number; checked: Checked }
  | { kind: 'job'; jobId: string; job: JobKind | 'make'; fillId: string; state: string; error?: FillError }
  | { kind: 'fill'; fill: MockFill }
  | { kind: 'ladder'; solverId: string; ok: boolean; reason?: string };

export type Checked = 'on chain' | 'not checked on chain';

export interface MockFill {
  fillId: string;
  requestId: string;
  solverId: string;
  quoteId: string;
  /** `delivered`: a leg arrived and was not checked (no chain). */
  state: 'accepted' | 'made' | 'sponsoring' | 'submitted' | 'finalized' | 'delivered' | 'faded' | 'failed';
  checked: Checked;
  txId?: string;
  error?: { class: string; message: string; attributedTo: 'solver' | 'relay' | 'chain' };
  timings: Record<string, number>;
}

export interface ReceivedQuote {
  solverId: string;
  quoteId: string;
  wantAmount: bigint;
  settlement: Settlement;
  ms: number;
  dryRun: boolean;
}

export interface RequestOutcome {
  request: RfqRequestV2;
  quotes: ReceivedQuote[];
  refused: { solverId: string; reason: string }[];
  /** The best valid quote, a dry-run one included (its solver "would have won"). */
  best: ReceivedQuote | null;
  /** The best live quote, which is accepted. */
  winner: ReceivedQuote | null;
  fill: MockFill | null;
}

export interface SolverStats {
  solverId: string;
  status: 'dry_run' | 'live';
  requests: number;
  quotes: number;
  refused: Record<string, number>;
  badSignatures: number;
  p50Ms: number | null;
  p95Ms: number | null;
  /** Requests where this solver's quote was the best of all valid ones. */
  best: number;
  wouldWin: number;
  wouldWinRate: number;
  accepted: number;
  delivered: number;
  finalized: number;
  fades: number;
  failed: number;
  ladders: number;
  errors: string[];
}

/** The programme's admission thresholds (docs/solver-programme.md, `SiRelay.Programme` defaults). */
export const PROGRAMME_GATE = { dryRunMinQuotes: 50, dryRunP95Ms: 300, dryRunMinMs: 48 * 3_600_000, minBondUsdm: 10_000 } as const;

export interface GateCheck {
  /** The relay's name for the check (`GET /api/v2/admin/solvers/:id/gate`). */
  id: 'kyb_approved' | 'bond' | 'dry_run_duration' | 'dry_run_quotes' | 'dry_run_p95_ms' | 'no_bad_signatures';
  rule: string;
  result: 'pass' | 'fail' | 'not simulated';
  detail: string;
}

export interface GateReport {
  solverId: string;
  checks: GateCheck[];
  /** Every check the mock can run passed (the others are the operator's or need time). */
  ok: boolean;
  stats: SolverStats;
}

const DEMO_RELAY_SECRET = createHash('sha256').update('si:mock-relay:demo').digest('hex');
const label = (s: string) => new Uint8Array(createHash('sha256').update(s).digest());

interface Conn {
  solverId: string;
  ws: WsConn;
}

interface Registered extends Required<Pick<MockSolver, 'solverId' | 'token' | 'kind' | 'status'>> {
  keys: string[];
}

interface OpenRequest {
  req: RfqRequestV2;
  sentAt: number;
  asked: Set<string>;
  answered: Set<string>;
  quoteIds: Set<string>;
  quotes: (ReceivedQuote & { at: number })[];
  refused: { solverId: string; reason: string }[];
  closed: boolean;
  done: () => void;
}

interface Job {
  jobId: string;
  kind: JobKind | 'make';
  fillId: string;
  solverId: string;
  state: string;
  dispatch?: JobDispatch;
}

interface FillCtx {
  fill: MockFill;
  req: RfqRequestV2;
  terms: MakeTerms;
  makeJob: string;
  timer?: NodeJS.Timeout;
  resolve: () => void;
  rollback?: () => Promise<void>;
}

const FINAL = new Set(['finalized', 'delivered', 'faded', 'failed']);

/**
 * JSON with every object's keys sorted: two values decoded from JSON compare equal as the
 * relay compares decoded maps (`q["feeDecl"] !== terms["feeDecl"]`), whatever order a
 * solver in another language writes the keys in, while an extra key or another value
 * still differs.
 */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
}

/** Nearest-rank percentile of `xs` (null when empty). */
export function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
}

/** When each of `n` requests of a flow goes out, ms after the start. */
export function flowSchedule(flow: Exclude<Flow, TraceEntry[]>, n: number, intervalMs?: number): number[] {
  // steady: one a second; quiet: one every 5 s; burst: ten at once, every 5 s.
  if (flow === 'burst') return Array.from({ length: n }, (_, i) => Math.floor(i / 10) * (intervalMs ?? 5_000));
  const every = intervalMs ?? (flow === 'quiet' ? 5_000 : 1_000);
  return Array.from({ length: n }, (_, i) => i * every);
}

/** A deterministic request mix (sizes in whole tokens, 6 decimals), so two runs are comparable. */
export function sampleRequests(n: number, o: { sides?: Side[]; seed?: number } = {}): MockRequest[] {
  const sides = o.sides ?? ['buy'];
  let x = (o.seed ?? 1) >>> 0 || 1;
  // An LCG's low bits cycle; its high bits are the usable ones.
  const next = () => ((x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0), x >>> 16);
  const buys = [1n, 2n, 5n, 10n, 20n];
  const sells = [20n, 50n, 100n, 200n];
  return Array.from({ length: n }, () => {
    const side = sides[next() % sides.length]!;
    const sizes = side === 'buy' ? buys : sells;
    return { side, giveAmount: sizes[next() % sizes.length]! * 1_000_000n };
  });
}

export class MockRelay {
  readonly key: SigningKey;
  readonly network: string;
  url = '';
  private server?: Server;
  private readonly sockets = new Set<Duplex>();
  private readonly solvers = new Map<string, Registered>();
  private readonly conns = new Map<string, Conn>();
  private readonly open = new Map<string, OpenRequest>();
  private readonly jobs = new Map<string, Job>();
  private readonly fills = new Map<string, FillCtx>();
  private readonly stat = new Map<string, { latencies: number[] } & Omit<SolverStats, 'p50Ms' | 'p95Ms' | 'wouldWinRate' | 'solverId' | 'status'>>();
  private readonly listeners = new Set<(e: MockRelayEvent) => void>();
  private seq = 0;
  private readonly usdm: Token;
  private readonly night: Token;
  private readonly protocolFee = new ShieldedWallet(label('si:mock-relay:protocol-fee'));
  // Without a chain the receiver is a fixed address: nothing is paid to it.
  private receiver: Receiver = { unshielded: '5a'.repeat(32), shielded: formatRecipient(new ShieldedWallet(label('si:mock-relay:user')).recipient) };
  private user?: WalletRuntime;
  private userLock: Promise<unknown> = Promise.resolve();

  constructor(readonly opts: MockRelayOptions = {}) {
    this.key = signingKeyFromSecret(opts.relaySecret ?? DEMO_RELAY_SECRET);
    this.network = opts.network ?? 'undeployed';
    const t = opts.tokens ?? (({ USDM, NIGHT }) => ({ usdm: USDM.raw, night: NIGHT.raw }))(swapTokens());
    this.usdm = { token: t.usdm, type: 'SHIELDED' };
    this.night = { token: t.night, type: 'UNSHIELDED' };
  }

  get relayPublicKey(): string {
    return this.key.verifyingKey;
  }

  get mid(): Mid {
    return this.opts.referenceMid ?? { num: 5_000_000n, den: 100_000_000n };
  }

  get checked(): Checked {
    return this.opts.chain ? 'on chain' : 'not checked on chain';
  }

  /** The pair of a side, with each token's kind. */
  pair(side: Side): TokenPair {
    return side === 'buy' ? { give: this.usdm, want: this.night } : { give: this.night, want: this.usdm };
  }

  on(h: (e: MockRelayEvent) => void): () => void {
    this.listeners.add(h);
    return () => this.listeners.delete(h);
  }

  /** Registers a solver (the admin API's `POST /api/v2/admin/solvers`); returns its token. */
  register(s: MockSolver): string {
    const keys = [...(s.publicKeys ?? []), ...(s.key ? [s.key.verifyingKey] : [])];
    if (keys.length === 0) throw new Error(`solver ${s.solverId}: a quote key is required`);
    const token = s.token ?? randomBytes(24).toString('hex');
    this.solvers.set(s.solverId, { solverId: s.solverId, token, kind: s.kind ?? 'rfq', status: s.status ?? (this.opts.dryRun ? 'dry_run' : 'live'), keys });
    return token;
  }

  async start(): Promise<{ url: string; relayPublicKey: string }> {
    if (this.opts.chain) await this.startUser(this.opts.chain);
    const server = createServer((req, res) => void this.http(req).then(([code, body]) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body))));
    server.on('upgrade', (req, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head));
    await new Promise<void>((r) => server.listen(this.opts.port ?? 0, '127.0.0.1', r));
    this.server = server;
    this.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { url: this.url, relayPublicKey: this.relayPublicKey };
  }

  async stop(): Promise<void> {
    for (const f of this.fills.values()) clearTimeout(f.timer);
    for (const o of this.open.values()) o.done();
    for (const c of this.conns.values()) c.ws.close(1001, 'relay stopping');
    for (const s of this.sockets) s.destroy();
    this.user?.stop();
    if (this.server) {
      this.server.closeAllConnections();
      await new Promise((r) => this.server!.close(r));
    }
  }

  /** Waits until `solverId` is connected (welcome sent). */
  async connected(solverId: string, timeoutMs = 10_000): Promise<void> {
    const t0 = Date.now();
    while (!this.conns.has(solverId)) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`solver ${solverId} did not connect`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  // ---- the demo user (chain mode) ----

  private async startUser(chain: NonNullable<MockRelayOptions['chain']>): Promise<void> {
    const client = new DevnetClient(chain.devnetUrl);
    const user = await WalletRuntime.create(client, chain.userSeed ?? label('si:mock-relay:user'));
    // One drip per recipient (1 000 USDM on a default devnet; the flows' buys are 1 to 20).
    // A devnet that outlives a run (scripts/stack.sh's) already paid this user: its
    // wallet, replayed from genesis, still holds what is left.
    await client.faucetShielded({ ...user.shielded.recipient, token: this.usdm.token }).catch((e: Error) => {
      if (!/already used/.test(e.message)) throw e;
    });
    await user.waitForHeight(await user.chainHeight());
    user.start(250);
    this.user = user;
    this.receiver = { unshielded: user.dust.address, shielded: formatRecipient(user.shielded.recipient) };
  }

  /** The demo user's balances, by raw token (chain mode). */
  userBalances(): Map<string, bigint> | null {
    return this.user ? this.user.shielded.balances() : null;
  }

  // ---- requests ----

  /** The request terms and quoting window a mock request becomes (what each solver is sent). */
  requestFrame(m: MockRequest): RfqRequestV2 {
    const side = m.side ?? 'buy';
    const pair = this.pair(side);
    const giveAmount = BigInt(m.giveAmount);
    const feeDecl: FeeDeclaration = { token: this.usdm, protocolBps: this.opts.feeDecl?.protocolBps ?? 4, appBps: this.opts.feeDecl?.appBps ?? 0 };
    return {
      type: 'rfq.request',
      network: this.network,
      relay: this.relayPublicKey,
      requestId: `rq-mock-${Date.now().toString(36)}-${(this.seq++).toString(36)}`,
      appId: m.appId ?? 'mock-app',
      pair,
      giveAmount: giveAmount.toString(),
      feeDecl,
      settlements: m.settlements ?? ['solver_offer'],
      minWaitMs: this.opts.minWaitMs ?? 200,
      maxWaitMs: this.opts.maxWaitMs ?? 1_000,
      minDeadlineMs: m.minDeadlineMs ?? this.opts.minDeadlineMs ?? 60_000,
      notional: (side === 'buy' ? giveAmount : (giveAmount * this.mid.num) / this.mid.den).toString(),
      dryRun: false,
      at: Date.now(),
      ...(m.privacy ? { privacy: m.privacy } : {}),
    };
  }

  /**
   * One request, as the relay runs it: fanned out to every connected `rfq` solver, quotes
   * collected for at least `minWaitMs` (less when every solver answered) and at most
   * `maxWaitMs`, the best live one accepted and its fill followed to a final state.
   */
  async request(m: MockRequest): Promise<RequestOutcome> {
    const base = this.requestFrame(m);
    const asked = [...this.conns.keys()].filter((id) => this.solvers.get(id)?.kind === 'rfq');
    let done!: () => void;
    const closed = new Promise<void>((r) => (done = r));
    const o: OpenRequest = { req: base, sentAt: Date.now(), asked: new Set(asked), answered: new Set(), quoteIds: new Set(), quotes: [], refused: [], closed: false, done };
    this.open.set(base.requestId, o);
    this.emit({ kind: 'request', request: base, solvers: asked });
    for (const id of asked) {
      this.stats(id).requests++;
      this.conns.get(id)!.ws.send({ ...base, dryRun: this.solvers.get(id)!.status === 'dry_run' });
    }
    const minT = setTimeout(() => o.answered.size >= o.asked.size && done(), base.minWaitMs);
    const maxT = setTimeout(done, base.maxWaitMs);
    o.done = () => {
      clearTimeout(minT);
      clearTimeout(maxT);
      done();
    };
    await closed;
    o.closed = true;
    // Ties go to the earlier quote (the matcher and reputation come first on the relay; neither exists here).
    const rank = (qs: typeof o.quotes) => [...qs].sort((a, b) => (b.wantAmount > a.wantAmount ? 1 : b.wantAmount < a.wantAmount ? -1 : a.at - b.at))[0] ?? null;
    const best = rank(o.quotes);
    const winner = rank(o.quotes.filter((q) => !q.dryRun));
    if (best) {
      this.stats(best.solverId).best++;
      if (best.dryRun) this.stats(best.solverId).wouldWin++;
    }
    const strip = (q: (typeof o.quotes)[number] | null): ReceivedQuote | null => (q ? (({ at, ...r }) => r)(q) : null);
    this.emit({ kind: 'closed', requestId: base.requestId, quotes: o.quotes.length, best: best && { solverId: best.solverId, quoteId: best.quoteId, wantAmount: best.wantAmount.toString() }, winner: winner?.solverId ?? null, dryRun: !!best && !winner });
    // Late quotes are refused as the relay's closed request process refuses them; the
    // entry lingers a little so they are reported as late, not unknown.
    setTimeout(() => this.open.delete(base.requestId), 30_000).unref();
    let fill: MockFill | null = null;
    const side = m.side ?? 'buy';
    if (winner && winner.settlement === 'solver_offer' && !(this.opts.chain && side === 'sell')) fill = await this.accept(base, winner);
    return { request: base, quotes: o.quotes.map((q) => strip(q)!), refused: o.refused, best: strip(best), winner: strip(winner), fill };
  }

  /** Requests on a schedule (`flow`), all of them followed to the end. */
  async run(o: { flow?: Flow; requests?: number; intervalMs?: number; sides?: Side[]; seed?: number } = {}): Promise<{ outcomes: RequestOutcome[]; stats: SolverStats[]; checked: Checked }> {
    const flow = o.flow ?? 'steady';
    const trace: TraceEntry[] = Array.isArray(flow)
      ? flow
      : (() => {
          const n = o.requests ?? 20;
          const at = flowSchedule(flow, n, o.intervalMs);
          return sampleRequests(n, { sides: o.sides, seed: o.seed }).map((request, i) => ({ atMs: at[i]!, request }));
        })();
    const t0 = Date.now();
    const outcomes = await Promise.all(
      trace.map(async (e) => {
        const wait = t0 + e.atMs - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        return this.request(e.request);
      }),
    );
    return { outcomes, stats: [...this.solvers.keys()].map((id) => this.solverStats(id)), checked: this.checked };
  }

  // ---- quotes ----

  // apps/relay `Routing.Request.check_quote`, in its order: the first failing check names the refusal.
  private checkQuote(solverId: string, q: any): string | null {
    const sv = this.solvers.get(solverId)!;
    const o = this.open.get(q?.requestId);
    if (!o) return 'unknown request';
    if (o.closed) return 'late: the request has closed';
    const form = quoteFormError(q);
    if (form) return `malformed quote: ${form}`;
    if (q.firm !== true) return "a solver's quote is firm";
    if (q.solverId !== solverId) return 'solverId does not match the connection';
    if (!o.asked.has(solverId)) return 'this solver was not asked';
    if (o.answered.has(solverId)) return 'duplicate quote';
    if (o.quoteIds.has(q.quoteId)) return 'duplicate quoteId';
    if (!o.req.settlements.includes(q.settlement)) return 'settlement not accepted by the wallet';
    if (canonical(q.feeDecl) !== canonical(o.req.feeDecl)) return "feeDecl does not match the request's fees";
    if (!quoteMatchesTerms(q, o.req)) return 'the quote does not repeat the request terms';
    if (o.req.minWantAmount && BigInt(q.wantAmount) < BigInt(o.req.minWantAmount)) return 'below minWantAmount';
    if (q.expiresAt < Date.now() + o.req.minDeadlineMs - 2_000) return 'quote must be binding for minDeadlineMs';
    if (q.uses.length > 0 && sv.kind !== 'matcher') return 'only the matcher consumes resting offers';
    if (!signedBy(quotePayload(q), q.solverSig, sv.keys)) return 'bad signature';
    return null;
  }

  private onQuote(c: Conn, f: any): string | null {
    const why = this.checkQuote(c.solverId, f);
    const o = this.open.get(f?.requestId);
    const st = this.stats(c.solverId);
    if (why) {
      st.refused[why] = (st.refused[why] ?? 0) + 1;
      if (why === 'bad signature') st.badSignatures++;
      o?.refused.push({ solverId: c.solverId, reason: why });
      this.emit({ kind: 'refused', solverId: c.solverId, requestId: typeof f?.requestId === 'string' ? f.requestId : undefined, reason: why });
      return why;
    }
    const at = Date.now();
    const ms = at - o!.sentAt;
    st.quotes++;
    st.latencies.push(ms);
    o!.answered.add(c.solverId);
    o!.quoteIds.add(f.quoteId);
    o!.quotes.push({ solverId: c.solverId, quoteId: f.quoteId, wantAmount: BigInt(f.wantAmount), settlement: f.settlement, ms, dryRun: this.solvers.get(c.solverId)!.status === 'dry_run', at });
    this.emit({ kind: 'quote', solverId: c.solverId, requestId: f.requestId, quoteId: f.quoteId, wantAmount: f.wantAmount, settlement: f.settlement, ms });
    if (o!.answered.size >= o!.asked.size && at - o!.sentAt >= o!.req.minWaitMs) o!.done();
    return null;
  }

  private onLadder(c: Conn, f: any): string | null {
    const { type: _t, ref: _r, solverSig, ...l } = f ?? {};
    const sv = this.solvers.get(c.solverId)!;
    const why =
      ladderFormError(l) ??
      (l.solverId !== c.solverId ? 'solverId does not match the connection' : null) ??
      (l.network !== this.network || l.relay !== this.relayPublicKey ? 'ladder for another relay or network' : null) ??
      (!signedBy(ladderPayload(l as LadderFields), solverSig, sv.keys) ? 'bad signature' : null);
    const st = this.stats(c.solverId);
    if (why === 'bad signature') st.badSignatures++;
    if (!why) st.ladders++;
    this.emit({ kind: 'ladder', solverId: c.solverId, ok: !why, ...(why ? { reason: why } : {}) });
    return why;
  }

  // ---- fills ----

  private accept(req: RfqRequestV2, q: ReceivedQuote): Promise<MockFill> {
    const n = (this.seq++).toString(36);
    const fillId = `fl-mock-${n}`;
    const makeJob = `jb-make-${n}`;
    const want = q.wantAmount;
    const give = BigInt(req.giveAmount);
    const fee = feeAmounts(feeBase(req.pair, req.feeDecl, give, want), req.feeDecl);
    const fees: SwapFeeOutput[] = fee.protocol > 0n ? [{ label: 'protocol', token: req.feeDecl.token.token, amount: fee.protocol.toString(), recipient: formatRecipient(this.protocolFee.recipient) }] : [];
    const kind = (t: Token) => (t.type === 'UNSHIELDED' ? 'unshielded' : 'shielded') as 'unshielded' | 'shielded';
    // apps/relay `Fills.Terms.solver_leg`: the solver's leg gives what the user wants and
    // wants what the user gives; the user's addresses come with the accept alone.
    const terms: MakeTerms = {
      give: { token: req.pair.want.token, amount: want.toString(), kind: kind(req.pair.want) },
      want: { token: req.pair.give.token, amount: req.giveAmount, kind: kind(req.pair.give) },
      receiver: this.receiver,
      fees,
      expiresAt: Date.now() + (this.opts.offerTtlMs ?? 180_000),
    };
    const fill: MockFill = { fillId, requestId: req.requestId, solverId: q.solverId, quoteId: q.quoteId, state: 'accepted', checked: this.checked, timings: { accepted: Date.now() } };
    return new Promise<MockFill>((resolve) => {
      const ctx: FillCtx = { fill, req, terms, makeJob, resolve: () => resolve(fill) };
      this.fills.set(fillId, ctx);
      this.jobs.set(makeJob, { jobId: makeJob, kind: 'make', fillId, solverId: q.solverId, state: 'accepted' });
      this.stats(q.solverId).accepted++;
      this.emit({ kind: 'accept', fillId, requestId: req.requestId, solverId: q.solverId, quoteId: q.quoteId, terms });
      const conn = this.conns.get(q.solverId);
      if (!conn) return this.end(ctx, 'faded', { class: 'solver_fade', message: 'solver disconnected before the accept', attributedTo: 'solver' });
      conn.ws.send({ type: 'rfq.accept', requestId: req.requestId, quoteId: q.quoteId, fillId, jobId: makeJob, terms });
      this.arm(ctx, this.opts.makeTimeoutMs ?? 30_000, 'no leg before the make timeout');
    });
  }

  private arm(ctx: FillCtx, ms: number, why: string, cls: 'solver' | 'chain' = 'solver'): void {
    clearTimeout(ctx.timer);
    ctx.timer = setTimeout(() => this.end(ctx, cls === 'solver' ? 'faded' : 'failed', { class: cls === 'solver' ? 'solver_fade' : 'expired', message: why, attributedTo: cls }), ms);
  }

  private end(ctx: FillCtx, state: MockFill['state'], error?: MockFill['error']): void {
    if (FINAL.has(ctx.fill.state)) return;
    clearTimeout(ctx.timer);
    ctx.fill.state = state;
    ctx.fill.timings[state] = Date.now();
    if (error) ctx.fill.error = error;
    const st = this.stats(ctx.fill.solverId);
    if (state === 'faded') st.fades++;
    if (state === 'failed') st.failed++;
    if (state === 'finalized') st.finalized++;
    if (state === 'delivered') st.delivered++;
    if ((state === 'faded' || state === 'failed') && ctx.rollback) void ctx.rollback().catch(() => undefined);
    this.emit({ kind: 'fill', fill: { ...ctx.fill } });
    ctx.resolve();
  }

  private async onMade(c: Conn, f: any): Promise<string | null> {
    const ctx = this.fills.get(f?.fillId);
    if (!ctx || ctx.fill.solverId !== c.solverId || ctx.fill.quoteId !== f.quoteId) return 'rfq.made for no fill of this solver';
    if (ctx.fill.state !== 'accepted') return `rfq.made for a fill that is ${ctx.fill.state}`;
    if (typeof f.tx !== 'string' || typeof f.offer !== 'string') return 'rfq.made without offer and tx';
    ctx.fill.state = 'made';
    ctx.fill.timings.made = Date.now();
    // The leg arrived: the make timeout is met. What follows is the relay's own work, and
    // the sponsor job gets a deadline of its own once it is dispatched.
    clearTimeout(ctx.timer);
    this.emit({ kind: 'made', fillId: ctx.fill.fillId, solverId: c.solverId, proveMs: f.proveMs, checked: this.checked });
    if (!this.user) {
      this.end(ctx, 'delivered');
      return null;
    }
    // The wallet's side: check the leg, balance it without DUST, hand it back to be sponsored.
    // Each await may outlive the fill (a failed job the solver reports, `stop()`): a fill
    // that ended meanwhile stays ended, and gives back what balancing took.
    const { req, terms } = ctx;
    try {
      await checkSolverLeg({ tx: f.tx, openings: f.openings }, { network: this.network, give: req.pair.give, giveAmount: req.giveAmount, want: req.pair.want, wantAmount: terms.give.amount, receiver: terms.receiver }, { verifyProofs: false });
    } catch (e) {
      this.end(ctx, 'faded', { class: 'solver_fade', message: `the leg fails verification: ${(e as Error).message}`, attributedTo: 'solver' });
      return null;
    }
    if (FINAL.has(ctx.fill.state)) return null;
    let balanced: SealedTx;
    try {
      balanced = await this.asUser(async (user) => {
        const base = openOffer(f.offer).tx as SealedTx;
        const leg = balanceSealed({ networkId: this.network, base, shielded: user.shielded, unshieldedAddress: user.dust.address, ttl: new Date(terms.expiresAt), now: new Date() });
        const own = leg.own.eraseProofs() as unknown as SealedTx;
        // Balancing marked our coins spent. A fill that never lands gives back this leg's
        // coins alone (a checkpoint would also undo the fills balanced after it).
        // Once only: `end` and the check after this await may both ask for it.
        let reverted = false;
        ctx.rollback = async () => {
          if (reverted) return;
          reverted = true;
          await user.exclusive(() => user.shielded.revert(own));
        };
        return base.merge(own);
      });
    } catch (e) {
      this.end(ctx, 'failed', { class: 'internal', message: `the demo user could not balance the leg: ${(e as Error).message}`, attributedTo: 'relay' });
      return null;
    }
    if (FINAL.has(ctx.fill.state)) {
      // Ended while we balanced: `end` ran before the rollback existed, so give the coins back here.
      await ctx.rollback?.().catch(() => undefined);
      return null;
    }
    ctx.fill.state = 'sponsoring';
    const jobId = `jb-sponsor-${(this.seq++).toString(36)}`;
    const unsigned = {
      type: 'job.dispatch' as const,
      jobId,
      kind: 'sponsor' as const,
      fillId: ctx.fill.fillId,
      requestId: req.requestId,
      tx: hex(balanced.serialize()),
      expectedLegs: {},
      feeOutputs: [],
      maxDust: (10n ** 16n).toString(),
      deadline: Date.now() + (this.opts.jobTimeoutMs ?? 60_000),
    };
    const dispatch: JobDispatch = { ...unsigned, relaySig: signJobDispatch(unsigned, c.solverId, this.key) };
    this.jobs.set(jobId, { jobId, kind: 'sponsor', fillId: ctx.fill.fillId, solverId: c.solverId, state: 'dispatched', dispatch });
    c.ws.send(dispatch);
    this.emit({ kind: 'job', jobId, job: 'sponsor', fillId: ctx.fill.fillId, state: 'dispatched' });
    this.arm(ctx, this.opts.jobTimeoutMs ?? 60_000, 'sponsor job not submitted before its deadline');
    return null;
  }

  private onJobResult(c: Conn, f: any): string | null {
    const job = this.jobs.get(f?.jobId);
    if (!job || job.solverId !== c.solverId) return 'job.result for no job of this solver';
    if (typeof f.state !== 'string') return 'job.result without a state';
    job.state = f.state;
    this.emit({ kind: 'job', jobId: job.jobId, job: job.kind, fillId: job.fillId, state: f.state, ...(f.error ? { error: f.error } : {}) });
    const ctx = this.fills.get(job.fillId);
    if (!ctx) return null;
    if (f.state === 'failed' || f.state === 'submit-failed') {
      // A failed job the solver reports is its own (the relay attributes by class; every
      // class a solver sends is the solver's here, `rejected` by the chain aside).
      const chain = f.error?.class === 'rejected';
      this.end(ctx, chain ? 'failed' : 'faded', { class: chain ? 'rejected' : 'solver_fade', message: `${job.kind} job ${f.state}: ${f.error?.message ?? 'no reason'}`, attributedTo: chain ? 'chain' : 'solver' });
    } else if (f.state === 'submitted' && job.kind === 'sponsor') {
      ctx.fill.state = 'submitted';
      ctx.fill.txId = f.txId;
      ctx.fill.timings.submitted = Date.now();
      this.arm(ctx, this.opts.settleTimeoutMs ?? 60_000, 'not finalized before the settle timeout', 'chain');
    } else if (f.state === 'finalized' && job.kind === 'make' && this.user) {
      ctx.fill.txId ??= f.txId;
      this.end(ctx, 'finalized');
    }
    return null;
  }

  private asUser<T>(fn: (user: WalletRuntime) => Promise<T> | T): Promise<T> {
    const user = this.user!;
    const run = this.userLock.then(() => user.exclusive(() => fn(user)));
    this.userLock = run.catch(() => undefined);
    return run;
  }

  // ---- transport ----

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== '/relay/v1/solver') return refuseWs(socket, 404, 'Not Found');
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const sv = [...this.solvers.values()].find((s) => s.token === token);
    if (!sv) return refuseWs(socket, 401, 'Unauthorized');
    const ws = acceptWs(req, socket, head);
    const c: Conn = { solverId: sv.solverId, ws };
    // A second connection replaces the first, as on the relay.
    this.conns.get(sv.solverId)?.ws.close(1000, 'replaced by a new connection');
    this.conns.set(sv.solverId, c);
    ws.onClose(() => {
      if (this.conns.get(sv.solverId) === c) {
        this.conns.delete(sv.solverId);
        this.emit({ kind: 'disconnected', solverId: sv.solverId });
      }
    });
    ws.onText((text) => void this.frame(c, text));
    ws.send({
      type: 'welcome',
      protocol: RELAY_PROTOCOL,
      solverId: sv.solverId,
      status: sv.status,
      kind: sv.kind,
      region: 'mock-1',
      limits: { maxQuoteNotional: 'unlimited', openNotional: 'unlimited', quoteBudgetPerSec: 600 },
      relayPublicKey: this.relayPublicKey,
      network: this.network,
      serverTime: Date.now(),
    });
    this.stats(sv.solverId);
    this.emit({ kind: 'connected', solverId: sv.solverId });
  }

  private async frame(c: Conn, text: string): Promise<void> {
    let f: any;
    try {
      f = JSON.parse(text);
    } catch {
      f = null;
    }
    if (typeof f !== 'object' || f === null || typeof f.type !== 'string') return c.ws.send({ type: 'error', message: 'frames are JSON objects with a type' });
    if (f.type === 'ping') return c.ws.send({ type: 'pong' });
    let why: string | null;
    try {
      why =
        f.type === 'rfq.quote'
          ? this.onQuote(c, f)
          : f.type === 'ladder.push'
            ? this.onLadder(c, f)
            : f.type === 'rfq.made'
              ? await this.onMade(c, f)
              : f.type === 'job.result'
                ? this.onJobResult(c, f)
                : `unknown frame type ${String(f.type).slice(0, 64)}`;
    } catch (e) {
      why = `malformed ${f.type}: ${(e as Error).message}`;
    }
    if (why && !why.startsWith('malformed rfq.quote') && f.type !== 'rfq.quote') this.stats(c.solverId).errors.push(`${f.type}: ${why}`);
    // As solver_ws.ex replies: an ack for a frame with a ref, else an error frame on failure.
    if (typeof f.ref === 'string') c.ws.send(why ? { type: 'ack', ref: f.ref, ok: false, error: why } : { type: 'ack', ref: f.ref, ok: true });
    else if (why) c.ws.send({ type: 'error', message: why });
  }

  private async http(req: IncomingMessage): Promise<[number, unknown]> {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/api/v2/network')
      return [
        200,
        {
          protocol: 'si-relay/2',
          region: 'mock-1',
          relayPublicKey: this.relayPublicKey,
          networkId: this.network,
          tokens: [
            { symbol: 'USDM', raw: this.usdm.token, decimals: 6, kind: 'shielded' },
            { symbol: 'NIGHT', raw: this.night.token, decimals: 6, kind: 'unshielded' },
          ],
          fees: { protocol_bps: String(this.opts.feeDecl?.protocolBps ?? 4) },
          referenceMid: [this.mid.num.toString(), this.mid.den.toString()],
          solversConnected: this.conns.size,
          paused: false,
          mock: true,
        },
      ];
    const m = /^\/jobs\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const sv = [...this.solvers.values()].find((s) => s.token === token);
      const j = this.jobs.get(decodeURIComponent(m[1]!));
      if (!sv) return [401, { error: 'unauthorized' }];
      if (!j || j.solverId !== sv.solverId) return [404, { error: 'unknown job' }];
      return [200, { jobId: j.jobId, kind: j.kind, state: j.state, fillId: j.fillId, dispatch: j.dispatch ?? null }];
    }
    return [404, { error: 'no route' }];
  }

  // ---- stats and the gate ----

  private stats(id: string) {
    let s = this.stat.get(id);
    if (!s) {
      s = { latencies: [], requests: 0, quotes: 0, refused: {}, badSignatures: 0, best: 0, wouldWin: 0, accepted: 0, delivered: 0, finalized: 0, fades: 0, failed: 0, ladders: 0, errors: [] };
      this.stat.set(id, s);
    }
    return s;
  }

  solverStats(solverId: string): SolverStats {
    const { latencies, ...s } = this.stats(solverId);
    return { solverId, status: this.solvers.get(solverId)?.status ?? 'dry_run', ...s, p50Ms: percentile(latencies, 0.5), p95Ms: percentile(latencies, 0.95), wouldWinRate: s.requests === 0 ? 0 : s.best / s.requests };
  }

  /**
   * The admission gate (`Programme.admission_gate`) over what this relay saw, with the
   * programme's thresholds: what it can see passes or fails; KYB, the bond and the 48-hour
   * dry run are not simulated (the operator records the first two, and time is time).
   */
  gate(solverId: string): GateReport {
    const s = this.solverStats(solverId);
    const g = PROGRAMME_GATE;
    const checks: GateCheck[] = [
      { id: 'kyb_approved', rule: 'KYB of the operating entity approved, its legal name screened clear', result: 'not simulated', detail: 'recorded by the operator from your documents' },
      { id: 'bond', rule: `bond ≥ ${g.minBondUsdm.toLocaleString('en')} USDM`, result: 'not simulated', detail: 'a deposit to the published escrow, recorded by the operator' },
      { id: 'dry_run_duration', rule: 'dry run ≥ 48 h', result: 'not simulated', detail: 'cannot be simulated: the relay counts it from your first dry-run connection' },
      { id: 'dry_run_quotes', rule: `≥ ${g.dryRunMinQuotes} dry-run quotes`, result: s.quotes >= g.dryRunMinQuotes ? 'pass' : 'fail', detail: `${s.quotes} valid quotes to ${s.requests} requests` },
      { id: 'dry_run_p95_ms', rule: `p95 response ≤ ${g.dryRunP95Ms} ms`, result: s.p95Ms !== null && s.p95Ms <= g.dryRunP95Ms ? 'pass' : 'fail', detail: s.p95Ms === null ? 'no quotes' : `p50 ${s.p50Ms} ms, p95 ${s.p95Ms} ms (on loopback: the relay adds your network's round trip)` },
      { id: 'no_bad_signatures', rule: 'no bad signatures', result: s.badSignatures === 0 ? 'pass' : 'fail', detail: `${s.badSignatures} bad signatures` },
    ];
    return { solverId, checks, ok: checks.every((c) => c.result !== 'fail'), stats: s };
  }

  private emit(e: MockRelayEvent): void {
    for (const h of this.listeners) {
      try {
        h(e);
      } catch {
        /* a listener's failure is not the relay's */
      }
    }
  }
}

/**
 * A stand-in pricer for development: the mid less `spreadBps` on either side of the
 * USDM/NIGHT pair (`buyNight`, `sellNight`), settled by `solver_offer`, no quote for any
 * other pair or without a mid. Replace it with your own (or `webhookPricer`).
 */
export function demoPricer(mid: () => Mid | null, tokens: { usdm: string; night: string }, spreadBps = 50): Pricer {
  return (req) => {
    const m = mid();
    if (!m || !req.settlements.includes('solver_offer')) return null;
    const give = BigInt(req.giveAmount);
    if (req.pair.give.token === tokens.usdm && req.pair.want.token === tokens.night) return { wantAmount: buyNight(give, req.feeDecl, m, spreadBps), settlement: 'solver_offer' };
    if (req.pair.give.token === tokens.night && req.pair.want.token === tokens.usdm) return { wantAmount: sellNight(give, req.feeDecl, m, spreadBps), settlement: 'solver_offer' };
    return null;
  };
}

/** The gate report as the CLI prints it. */
export function formatGate(r: GateReport): string {
  const mark = { pass: 'PASS', fail: 'FAIL', 'not simulated': ' -- ' } as const;
  const s = r.stats;
  const refused = Object.entries(s.refused).map(([k, v]) => `${v}× ${k}`);
  return [
    `Admission gate for ${r.solverId} (docs/solver-programme.md):`,
    ...r.checks.map((c) => `  [${mark[c.result]}] ${c.rule}: ${c.detail}`),
    `  would-win: ${s.best} of ${s.requests} requests${s.status === 'dry_run' ? ' (dry run: quotes never win)' : ''}`,
    ...(refused.length ? [`  refused quotes: ${refused.join(', ')}`] : []),
    ...(s.accepted ? [`  fills: ${s.accepted} accepted, ${s.finalized} finalized, ${s.delivered} delivered (not checked on chain), ${s.fades} fades, ${s.failed} failed`] : []),
    r.ok ? 'Every check the mock can run passes. The rest is the operator’s, and 48 h of dry run on the relay.' : 'Not admissible yet: fix the FAIL lines.',
  ].join('\n');
}
