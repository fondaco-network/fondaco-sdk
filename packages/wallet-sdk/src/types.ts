import type { AcceptApiResponse, ApiQuote, Attestation, CoinOpening, FillStatusV2, Leg, PrivacyLevel, Receiver, RfqApiResponse, Settlement, Token, TokenKind } from '@fondaco/protocol';
import type { DisclosureRecord } from './disclosure.js';
import type { FillReceipt } from '@fondaco/protocol/receipt';

// Relay 1.0 shapes as the relay sends them. Where the Elixir relay differs from the
// declarations in @fondaco/protocol (relay.ts), the difference is declared here, next to the
// type it amends, rather than in the protocol package.

export type { AcceptApiResponse, ApiQuote, Attestation, CoinOpening, FillStateV2, FillStatusV2, Leg, PrivacyLevel, Receiver, RfqApiResponse, Settlement, Token, TokenKind } from '@fondaco/protocol';

export interface NetworkToken {
  symbol: string;
  /** Raw token type, hex (what wallets and the ledger use). */
  raw: string;
  decimals: number;
  kind: TokenKind;
  /**
   * An unshielded token's shielded form (a symbol: SNIGHT for NIGHT), when the relay lists
   * one: what a shielded privacy level names instead.
   */
  shieldedForm?: string;
}

/** `GET /api/v2/network`. */
export interface NetworkInfo {
  protocol: string;
  region: string;
  home: string;
  relayPublicKey: string;
  networkId: string;
  tokens: NetworkToken[];
  /** Fee parameters as strings (`protocol_bps`, `channel_share_pct`, …). */
  fees: Record<string, string>;
  /** USDM per NIGHT as [numerator, denominator] of base units; null before the first price. */
  referenceMid: [string, string] | null;
  ladders: unknown;
  solversConnected: unknown;
  /** The kill switch: no new requests are accepted (fills in flight complete). */
  paused: boolean;
  /** The privacy levels the relay checks; absent from a relay before them. */
  privacyLevels?: PrivacyLevel[];
  /** Demo mode: every response of the demo relay says so. */
  demo?: true;
}

/** A ranked quote: `ApiQuote` plus the spread the relay measures against its reference mid. */
export interface Quote extends ApiQuote {
  /** Spread in bps (after fees) against `referenceMid`; null without a reference price. */
  spreadBps: number | null;
}

/**
 * `POST /api/v2/rfq`, as `SwapClient.quote` returns it: only after the SDK has made the
 * client's checks of the response (the relay's attestation under the relay key this client
 * holds, every quote's terms and signature; §8 of the MIP draft). `quotes` are best first;
 * `attestation.best` is the digest of the best one, `attestation.quotesReceived` their number.
 */
export interface QuoteResponse extends Omit<RfqApiResponse, 'referenceMid' | 'quotes' | 'solversAsked' | 'privacy'> {
  quotes: Quote[];
  attestation: Attestation;
  referenceMid: [string, string] | null;
  solversAsked?: number;
  /** The level this client asked for (`public` by default). */
  privacy: PrivacyLevel;
  /**
   * The pair as asked for, after the level: a shielded level names an unshielded token's
   * shielded form (`want: 'SNIGHT'` for a want of NIGHT). Symbols, or raw types as given.
   */
  resolved: { give: string; want: string };
  /** Demo mode: every response of the demo relay says so. */
  demo?: true;
}

/**
 * What a `solver_offer` leg must do for the user (§10 of the MIP draft): take exactly the
 * quoted amount of the give token and nothing else, and pay the quoted amount of the want
 * token to the user's own address, inside the leg.
 */
export interface LegExpectation {
  network: string;
  give: Token;
  giveAmount: string;
  want: Token;
  wantAmount: string;
  receiver: Receiver;
  /** Shielded levels: the leg must ask the user for no unshielded input and pay no unshielded output. */
  privacy: PrivacyLevel;
}

/**
 * Checks a solver's leg before the wallet balances it, and throws when it fails. The SDK
 * cannot decode a transaction itself (it runs in browsers without the ledger): the app
 * supplies the check, for example `checkSolverLeg` of `@fondaco/ledger-kit`. A client without
 * one does not settle by `solver_offer`.
 */
export type LegChecker = (leg: { tx: string; offer?: string; openings: CoinOpening[] }, expect: LegExpectation) => void | Promise<void>;

/** `POST /api/v2/rfq/:id/accept`. `dustMode` echoes the request's (`auto` by default). */
export interface Accepted extends Omit<AcceptApiResponse, 'dustMode' | 'source' | 'quotesReceived' | 'proveMs'> {
  source?: ApiQuote['source'];
  quotesReceived?: number;
  dustMode?: string;
  proveMs?: number;
  /**
   * Added by `SwapClient.accept`: the request's client token, which the fill's calls
   * (offer, sponsor, events) carry, so an `Accepted` handed to `execute` elsewhere still works.
   */
  clientToken?: string;
  /** Demo mode: every response of the demo relay says so. */
  demo?: true;
}

/** `GET /api/v2/fills/:id` and the `fill.status` frames; absent values come as null. */
export interface FillStatus extends Omit<FillStatusV2, 'txId' | 'explorerUrl' | 'error' | 'source' | 'quotesReceived'> {
  quotesReceived?: number | null;
  source?: ApiQuote['source'];
  txId?: string | null;
  explorerUrl?: string | null;
  error?: { class: string; message: string; attributedTo?: 'user' | 'solver' | 'relay' | 'chain' | null } | null;
  /** Demo mode: every response of the demo relay says so. */
  demo?: true;
}

export interface QuoteParams {
  /** Token the user gives: a symbol (`USDM`, `NIGHT`) or a raw type. */
  give: string;
  /** Token the user receives. */
  want: string;
  /** What the user gives, base units. */
  amount: bigint | string;
  /** Where the user receives: `unshielded` (hex) for NIGHT, `shielded` ("cpk:epk") for USDM. */
  receiver: Receiver;
  minWantAmount?: bigint | string;
  /** The funds' unshielded source address (hex), for screening on the sell side. */
  source?: string;
  /** What the wallet can do; both by default. */
  settlements?: Settlement[];
  minWaitMs?: number;
  maxWaitMs?: number;
  minDeadlineMs?: number;
  /** Idempotency key: a repeated `requestId` is refused (409). */
  requestId?: string;
  /**
   * What the chain may show of the user's legs (docs/privacy-levels.md); `public` by
   * default. `shielded` and `compliant` need both tokens shielded: an unshielded token
   * with a shielded form on the relay is asked for as that form (NIGHT → SNIGHT), one
   * without is a `PrivacyUnavailableError` before anything is sent. Under them the client
   * sends no unshielded receiver or source, and needs `receiver.shielded`.
   */
  privacy?: PrivacyLevel;
}

/** Client stages reported to `POST /api/v2/fills/:id/events`. */
export type ClientStage = 'wallet_opened' | 'proved' | 'submitted' | 'rejected' | 'failed';

export interface ExecuteOptions {
  /**
   * `solver_offer` only: true, the wallet pays the DUST and submits; false, the wallet
   * balances without DUST and the solver sponsors and submits (`/fills/:id/sponsor`).
   */
  payFees: boolean;
  /** Each client stage as it happens, plus `offered` when the user's offer reached the relay. */
  onStage?: (stage: ClientStage | 'offered') => void;
}

export interface Executed {
  fillId: string;
  settlement: Settlement;
  /** `solver_offer` with a sponsor: the transaction the solver submitted. */
  txId?: string;
  /** `user_offer`: the offer id (sha256 of the offer's transaction). */
  offerId?: string;
  sponsored: boolean;
}

export type SwapProgress =
  | { stage: 'quoting' }
  | { stage: 'quoted'; quote: QuoteResponse; best: Quote }
  | { stage: 'accepted'; accepted: Accepted }
  | { stage: ClientStage | 'offered' }
  | { stage: 'status'; status: FillStatus };

/** `compliant` only: the user's disclosure root and the label (period) to seal the record under. */
export interface DisclosureOptions {
  /** 32 bytes (hex or bytes) the app keeps for the user; `newDisclosureRoot()` makes one. */
  root: string | Uint8Array;
  /** `audit/<year>` by default (`disclosureLabel`). */
  label?: string;
  /** Leave the sealed record with the relay (`POST /fills/:id/disclosure`); default true. */
  post?: boolean;
}

/** A compliant fill's record: what it says, sealed, and whether the relay keeps it. */
export interface Disclosure {
  record: DisclosureRecord;
  /** `si-disclosure-v1.…`: opens with `disclosureKey(root, label)` (`openDisclosure`). */
  sealed: string;
  label: string;
  posted: boolean;
  /** Why the post failed, when it did: the record is still returned, to keep. */
  postError?: string;
}

/** `GET /api/v2/fills/:id/disclosure`. */
export interface PostedDisclosure {
  fillId: string;
  /** The sealed record. */
  record: string;
  sha256: string;
  postedAt: number;
}

export interface SwapParams extends QuoteParams {
  /** See `ExecuteOptions.payFees` (default true). */
  payFees?: boolean;
  onProgress?: (p: SwapProgress) => void;
  /** Required for `compliant`. */
  disclosure?: DisclosureOptions;
}

export interface SwapResult {
  quote: QuoteResponse;
  best: Quote;
  accepted: Accepted;
  executed: Executed;
  /** The final status: check `state` (`finalized`, `failed` or `expired`). */
  status: FillStatus;
  /** The level the fill was asked and checked for. */
  privacy: PrivacyLevel;
  /** The pair after the level (see `QuoteResponse.resolved`). */
  resolved: { give: string; want: string };
  /** Finalized: the relay's signed receipt of the fill, checked against this client's request and quote. */
  receipt?: FillReceipt;
  /** Finalized, and the receipt is missing or does not hold: why. */
  receiptError?: string;
  /** `compliant` and finalized: the fill's disclosure record. */
  disclosure?: Disclosure;
  /** `compliant` and finalized, and no record could be made: why. */
  disclosureError?: string;
}

export interface LimitSide {
  /** Symbol or raw type. */
  token: string;
  amount: bigint | string;
  /** Looked up from `/network` when absent. */
  kind?: TokenKind;
}

export interface LimitOfferParams {
  give: LimitSide;
  want: LimitSide;
}

/** `POST /api/v2/offers`, plus the offer file that was posted. */
export interface PostedOffer {
  offerId: string;
  give: string;
  giveAmount: string;
  want: string;
  wantAmount: string;
  /** Unix seconds: the offer's intent TTL (set by the wallet). */
  ttl: number;
  offer: string;
  /** What `cancelLimitOffer` needs for an offer posted through the operator's app (no key). */
  cancelToken: string;
}

/** `GET /api/v2/offers`: the public book (offers themselves left out). */
export interface BookEntry {
  offerId: string;
  source: 'relay' | 'namespace';
  appId?: string | null;
  /** Maker-side imbalances: positive = the offer gives, negative = it wants. Keyed
   * `"shielded:<raw>"` or `"unshielded:<raw>"`. */
  legs: Record<string, string>;
  ttl: number | null;
  postedAt: number;
  status: 'open' | 'reserved';
}

/** `terms.wants[i]` of a `user_offer` accept. */
export type WantTerm = Leg & { to: string };
