import type { FillReceipt } from './receipt.js';
import { encodeFields, signPayload, signedBy, type Attestation, type CoinOpening, type FeeDeclaration, type Ladder, type Quote, type RequestTerms, type Settlement, type Signature, type SigningKey } from './envelope.js';

// ---- shared shapes ----

export type TokenType = string;

export interface Pair {
  give: TokenType;
  want: TokenType;
}

export const FAILURE_CLASSES = [
  'expired',
  'input_spent',
  'invalid_offer',
  'imbalance_mismatch',
  'insufficient_inventory',
  'dust_below_floor',
  'dust_error',
  'proving_unavailable',
  'rejected',
  'fallible',
  'solver_fade',
  'internal',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export interface FillError {
  class: FailureClass;
  code?: number | string;
  message: string;
}

export interface SwapFeeOutput {
  /** `matcher`: the matcher's residual. */
  label: 'protocol' | 'app' | 'matcher';
  token: string;
  amount: string;
  /** Shielded recipient as "coinPublicKey:encryptionPublicKey" (hex). */
  recipient: string;
}

// Relay 1.0: the solver WebSocket, the job protocol and the public
// RFQ API. JSON frames `{ "type": …, … }`; amounts are base-unit strings, times unix ms.
// Two ways a fill settles (`Settlement`):
// - `solver_offer`: the winning solver builds a sealed leg (a maker leg) and the user's
//   wallet balances it (`balanceSealedTransaction`);
// - `user_offer`: the user's wallet makes an offer (`makeIntent`) and the relay
//   dispatches it as a job to the winner, which completes and submits it (the
//   ladder-and-job path, and the matcher's).
// What quotes, ladders and attestations sign is the RFQ quote envelope (envelope.ts, the
// MIP draft in docs/mip-draft-rfq-envelope.md): the frames below carry its objects
// as they are. The relay's job dispatch is signed the same way over its own payload.

export const RELAY_PROTOCOL = 'si-relay/2';

/** Fees a quote declares (`FeeDeclaration`, draft §9); a quote repeats the request's. */
export type FeeDecl = FeeDeclaration;

/** Where the user receives: an unshielded address (hex) and/or a shielded "cpk:epk". */
export interface Receiver {
  unshielded?: string;
  shielded?: string;
}

export type TokenKind = 'shielded' | 'unshielded';

export interface Leg {
  token: string;
  amount: string;
  kind: TokenKind;
}

// ---- relay → solver ----

export interface Welcome {
  type: 'welcome';
  protocol: typeof RELAY_PROTOCOL;
  solverId: string;
  status: SolverStatus;
  kind: SolverKind;
  limits: { maxQuoteNotional: string; openNotional: string; quoteBudgetPerSec: number };
  /** The relay's verifying key: its identity, which quotes and ladders bind (draft §4). */
  relayPublicKey: string;
  /** The Midnight network the relay settles on, which quotes and ladders bind too. */
  network: string;
  serverTime: number;
}

/**
 * What the chain may show of the user's legs (docs/privacy-levels.md): `public` (any
 * pair), `shielded` (both tokens of the pair shielded), `compliant` (as `shielded`, plus
 * the client's encrypted disclosure record of the fill). Informative in a request: no
 * payload binds it, the kinds of the pair it constrains are signed in every quote.
 */
export const PRIVACY_LEVELS = ['public', 'shielded', 'compliant'] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];

/**
 * The request terms (draft §5) and what the relay adds for quoting. The user's receiving
 * address is not here: only the solver whose quote is accepted gets it (`rfq.accept`).
 */
export interface RfqRequestV2 extends RequestTerms {
  type: 'rfq.request';
  minWantAmount?: string;
  minWaitMs: number;
  maxWaitMs: number;
  /** A quote must stay binding at least this long after it is issued. */
  minDeadlineMs: number;
  /** USDM-equivalent notional, base units (limits are set in it). */
  notional: string;
  /** True when this solver is in dry run: its quotes are recorded, never shown. */
  dryRun: boolean;
  at: number;
  /** The user's privacy level; informative (a relay before it sends none: `public`). */
  privacy?: PrivacyLevel;
}

export interface MakeTerms {
  /** What the solver's leg gives the user. */
  give: Leg;
  /** What the solver's leg wants from the user (fees included, when paid in that token). */
  want: Leg;
  receiver: Receiver;
  fees: SwapFeeOutput[];
  expiresAt: number;
}

export interface RfqAcceptV2 {
  type: 'rfq.accept';
  requestId: string;
  quoteId: string;
  fillId: string;
  terms: MakeTerms;
}

export const JOB_KINDS = ['fill', 'sponsor', 'match'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface JobDispatch {
  type: 'job.dispatch';
  jobId: string;
  kind: JobKind;
  requestId?: string;
  fillId?: string;
  /** `fill`: the user's offer (`swapoffer1…`). */
  offer?: string;
  /** `match`: every offer to merge, the user's first when there is one. */
  offers?: string[];
  /** `sponsor`: the user's balanced, fee-less transaction (hex). */
  tx?: string;
  /** Solver-side deltas of the offer(s): positive = solver receives. */
  expectedLegs: Record<string, string>;
  /** Shielded outputs the completed transaction must carry, with openings in the result. */
  feeOutputs: SwapFeeOutput[];
  /** Unshielded outputs the transaction must carry (sponsor jobs). */
  requireOutputs?: { owner: string; type: string; value: string }[];
  maxDust?: string;
  deadline: number;
  relaySig: Signature;
}

export interface RefPrice {
  type: 'ref.price';
  pair: Pair;
  /** want per give, as a decimal string (USDM per NIGHT). */
  mid: string;
  sources: number;
  at: number;
}

/** A resting offer in the relay's book (matcher only). */
export interface BookOffer {
  offerId: string;
  offer: string;
  source: 'relay' | 'namespace';
  appId?: string;
  /**
   * Maker-side imbalances: positive = the offer gives, negative = it wants. Keyed by token
   * kind and raw type, `"shielded:<raw>"` or `"unshielded:<raw>"` (a shielded and an
   * unshielded token can share a raw type).
   */
  legs: Record<string, string>;
  ttl: number | null;
  postedAt: number;
  /** Bumped by every change of the offer's status: a matcher keeps only the newest. */
  version?: number;
}

export interface BookUpdate {
  type: 'book.update';
  add: BookOffer[];
  remove: string[];
  /** The version each removal committed at (`remove` ids). */
  versions?: Record<string, number>;
  /**
   * The whole book: on connecting, and again every 30 s. With versions it names every
   * offer the matcher may hold (open in `add`; reserved or recently gone in `remove`), and
   * an offer it does not name left long ago. Without versions it replaces the book.
   */
  snapshot: boolean;
}

// ---- solver → relay ----

/** A firm quote (draft §6): the request terms repeated, the solver's price, its signature. */
export interface RfqQuoteV2 extends Quote {
  type: 'rfq.quote';
  firm: true;
  solverSig: Signature;
}

/** A ladder (draft §7): (solver receives, solver pays out) points before fees; indicative. */
export interface LadderPush extends Ladder {
  type: 'ladder.push';
}

export interface RfqMade {
  type: 'rfq.made';
  requestId: string;
  quoteId: string;
  offer: string;
  /** The sealed leg, hex (what `balanceSealedTransaction` takes). */
  tx: string;
  /** Openings of the fee outputs and, on the sell side, of the user's output. */
  openings: CoinOpening[];
  proveMs?: number;
}

export const JOB_STATES = ['claimed', 'proving', 'submitted', 'finalized', 'failed', 'submit-failed'] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobResult {
  type: 'job.result';
  jobId: string;
  state: JobState;
  txId?: string;
  /** `submitted`: the completed transaction (hex), so the relay can verify the fill. */
  tx?: string;
  openings?: CoinOpening[];
  dustFee?: string;
  bytes?: number;
  error?: FillError;
  at: number;
}

/** A matcher proposing a cross of resting offers (no user request involved). */
export interface MatchPropose {
  type: 'match.propose';
  proposalId: string;
  offerIds: string[];
  feeOutputs: SwapFeeOutput[];
}

export type SolverInbound = Welcome | RfqRequestV2 | RfqAcceptV2 | JobDispatch | RefPrice | BookUpdate | { type: 'error'; message: string; ref?: string } | { type: 'ack'; ref: string; ok: boolean; error?: string; data?: unknown };
export type SolverOutbound = RfqQuoteV2 | LadderPush | RfqMade | JobResult | MatchPropose | { type: 'ping' } | { type: 'policy.publish'; policy: unknown };

// ---- programme ----

export const SOLVER_STATUSES = ['dry_run', 'live', 'suspended', 'retired'] as const;
export type SolverStatus = (typeof SOLVER_STATUSES)[number];
export const SOLVER_KINDS = ['rfq', 'ladder', 'matcher'] as const;
export type SolverKind = (typeof SOLVER_KINDS)[number];

// ---- public RFQ API (wallets and apps) ----

export interface RfqApiRequest {
  appId: string;
  pair: { give: string; want: string };
  giveAmount: string;
  minWantAmount?: string;
  receiver: Receiver;
  /** Source address of the funds (unshielded, hex), for screening. */
  source?: string;
  settlements?: Settlement[];
  minWaitMs?: number;
  maxWaitMs?: number;
  minDeadlineMs?: number;
  /** An app or wallet that referred the user to the operator's front-end (channel share). */
  referrer?: string;
  requestId?: string;
  /** `public` when absent. A shielded level needs both tokens shielded: the relay never rewrites the pair. */
  privacy?: PrivacyLevel;
}

/**
 * A quote as the relay returns it: the draft's `Quote` (firm with the solver's signature,
 * or indicative), and what the relay adds for display. The added fields are not signed.
 */
export interface ApiQuote extends Quote {
  /** SHA-256 of the quote's payload: what `accept` names and the attestation commits to. */
  quoteDigest: string;
  source: 'rfq' | 'ladder' | 'matcher';
  fees: { protocol: string; app: string };
  /** Effective spread vs the reference mid, fees excluded (null without a mid). */
  spreadBps: number | null;
  best: boolean;
}

export interface RfqApiResponse {
  requestId: string;
  /** Every quote the relay ranked, best first. */
  quotes: ApiQuote[];
  /** The relay's attestation (draft §8) of the request, these quotes and the best of them. */
  attestation: Attestation;
  /** Solvers the request was sent to (all regions). */
  solversAsked: number;
  /** Reference mid (USDM per NIGHT) as [numerator, denominator], when the relay has one. */
  referenceMid: [string, string] | null;
  /**
   * The client's capability for this request and its fill, sent back as
   * `x-si-client-token` on accept, the quote view, the offer, sponsor and events. Never
   * fanned out to solvers.
   */
  clientToken: string;
  /** The request's privacy level (not signed: the attested pair's kinds are what it constrains). */
  privacy?: PrivacyLevel;
}

export interface AcceptApiResponse {
  fillId: string;
  requestId: string;
  settlement: Settlement;
  solverId: string;
  source: 'rfq' | 'ladder' | 'matcher';
  quotesReceived: number;
  proveMs?: number;
  /** `solver_offer`: the solver's sealed leg for the wallet to balance. */
  tx?: string;
  offer?: string;
  /** `solver_offer`: the opening of the user's shielded output (`receive`), to check the leg. */
  openings?: CoinOpening[];
  offerId?: string;
  /** `user_offer`: what the wallet's offer must give and want, and its minimum TTL. */
  terms?: { gives: Leg[]; wants: (Leg & { to: string })[]; expiresAt: number };
  /** What the client asked for at accept (`auto` by default); the wallet decides. */
  dustMode?: 'auto' | 'wallet' | 'sponsored';
  estimatedDust?: string;
  expiresAt: number;
}

export const FILL_STATES_V2 = ['accepted', 'offered', 'offer_received', 'dispatched', 'claimed', 'proving', 'submitted', 'finalized', 'failed', 'expired'] as const;
export type FillStateV2 = (typeof FILL_STATES_V2)[number];

export interface FillStatusV2 {
  fillId: string;
  requestId: string;
  state: FillStateV2;
  solverId: string;
  settlement: Settlement;
  source: 'rfq' | 'ladder' | 'matcher';
  /** The request's privacy level; null for a cross of resting offers and fills from before levels. */
  privacy?: PrivacyLevel | null;
  /** Finalized fills of a request: the relay's signed receipt (`receipt.ts`). */
  receipt?: FillReceipt | null;
  quotesReceived: number | null;
  txId: string | null;
  explorerUrl: string | null;
  error: { class: string; message: string; attributedTo: 'user' | 'solver' | 'relay' | 'chain' | null } | null;
  timings: Record<string, number>;
}

// ---- job dispatch ----

export const JOB_DOMAIN = 'si:job:v3';

/** A field of a dispatch: absent (`undefined`, `null`) is `''`, which the solver reads the same. */
const jobField = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
/** A list: its length, then each item's fields (the same number for every item). */
const jobList = <T>(xs: readonly T[], fields: (x: T) => unknown[]): string[] => [String(xs.length), ...xs.flatMap((x) => fields(x).map(jobField))];

/**
 * The payload of the relay's signature on a `job.dispatch`: every field the solver acts on,
 * each one length-prefixed and each list counted, so a dispatch cannot be altered on its way
 * to the solver (lean/Model/JobDispatch.lean proves the payload determines the dispatch).
 * v2 left out `requestId`, by which the solver finds the quote it bounds a fill by, and
 * joined fee outputs into one string, so two of them could be read as one.
 * It is not part of the MIP draft; it is signed the same way (envelope.ts, §4).
 */
export function encodeJobDispatch(j: Pick<JobDispatch, 'jobId' | 'kind' | 'fillId' | 'requestId' | 'offer' | 'offers' | 'tx' | 'maxDust' | 'feeOutputs' | 'expectedLegs' | 'requireOutputs' | 'deadline'>, solverId: string): Uint8Array {
  const legs = j.expectedLegs ?? {};
  return encodeFields([
    JOB_DOMAIN,
    j.jobId,
    j.kind,
    solverId,
    String(j.deadline),
    jobField(j.fillId),
    jobField(j.requestId),
    jobField(j.offer),
    ...jobList(j.offers ?? [], (o) => [o]),
    jobField(j.tx),
    jobField(j.maxDust),
    ...jobList(j.feeOutputs ?? [], (f) => [f.label, f.recipient, f.token, f.amount]),
    // Bytewise order: the keys are lowercase hex.
    ...jobList(Object.keys(legs).sort(), (k) => [k, legs[k]]),
    ...jobList(j.requireOutputs ?? [], (r) => [r.owner, r.type, r.value]),
  ]);
}

export const signJobDispatch = (j: Parameters<typeof encodeJobDispatch>[0], solverId: string, key: SigningKey): Signature => signPayload(encodeJobDispatch(j, solverId), key);

/** Whether a dispatch is signed by `relayKey`, the relay key the solver holds. */
export const verifyJobDispatch = (j: JobDispatch, solverId: string, relayKey: string): boolean => signedBy(encodeJobDispatch(j, solverId), j.relaySig, [relayKey]);
