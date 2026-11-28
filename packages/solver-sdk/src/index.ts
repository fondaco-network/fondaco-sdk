// @fondaco/solver-sdk: everything a solver needs, and everything our own solver uses.

export { decodeOffer, validateOffer, type DecodedOffer, type Validation } from './offers.js';
export { MakerSolver, SolverError, parseRecipient, formatRecipient, expectMismatch, jobTokenKey, jobTokenKeyOf, type MakerConfig, type MadeOffer, type JobExpect } from './maker.js';
export { NightInventory, InsufficientInventory } from './inventory.js';
export { connectChain, connectDevnet, bootstrapWallet, bootstrapDevnet, registerDust, nightAddress, parseLots, type ChainConnection, type DevnetConnection } from './connect.js';
export { IndexerChain, NodeSubmitter, networkFromEnv, type NetworkConfig, type Submitter } from './chain.js';
export { parseUnits, formatUnits } from '@fondaco/protocol';
export type { CoinOpening, SwapFeeOutput } from '@fondaco/protocol';
export type { MakerInventory, MakerStatus, SwapTerms } from './maker-types.js';
// The Relay 1.0 client, jobs, ladders, webhook pricing, the sell side.
export {
  RelayClient,
  RefPrice,
  JobRunner,
  LadderPublisher,
  OnceGuard,
  serveRelay,
  serveQuotes,
  webhookPricer,
  midBound,
  acceptMismatch,
  feesMismatch,
  capDust,
  ladderJobExpect,
  isLoopbackHost,
  isLoopbackUrl,
  devSecret,
  parseMid,
  refPriceBandFromEnv,
  envInt,
  midOutsideBand,
  type RelayClientOptions,
  type RefPriceBand,
  type SentQuote,
  type Pricer,
  type PricedQuote,
  type JobHandler,
} from './relay.js';
export { buyNight, sellNight, skewBps, usdmValue, type Mid } from './pricing.js';
export { ExitPolicy, DEVNET_EXIT_POLICY, type ExitPolicyConfig, type PolicyState, type BidRung } from './exit-policy.js';
export type { CompletedJob } from './maker.js';
export { solverKeyFromSecret, feeAmounts, interpolateLadder, type SolverKey, type RfqRequestV2, type JobDispatch, type MakeTerms, type Pair, type Token, type TokenPair, type Signature, type Settlement, type FeeDecl, type BookOffer, type BookUpdate } from '@fondaco/protocol';
// Demo mode (docs/devex.md §3): an in-process Relay 1.0 to develop and gate-check against.
export {
  MockRelay,
  PROGRAMME_GATE,
  demoPricer,
  flowSchedule,
  formatGate,
  percentile,
  sampleRequests,
  type Checked,
  type Flow,
  type GateCheck,
  type GateReport,
  type MockFill,
  type MockRelayEvent,
  type MockRelayOptions,
  type MockRequest,
  type MockSolver,
  type ReceivedQuote,
  type RequestOutcome,
  type Side,
  type SolverStats,
  type TraceEntry,
} from './mock-relay.js';
export { acceptWs, parseWsFrames, refuseWs, wsFrame, type WsConn } from './ws-server.js';
export { buildUserOffer, completeLeg, mergeAll, legsOf, openOffer, nightToken, swapTokens, testTokens, Shortfall, SegmentCollision, hex, unhex, type ShieldedRecipient, type WalletRuntime } from '@fondaco/ledger-kit';
