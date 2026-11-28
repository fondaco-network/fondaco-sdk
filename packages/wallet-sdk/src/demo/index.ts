// Demo mode (docs/devex.md §2): an in-process relay, chain and wallet, browser-safe.
export { DemoRelay, DEMO_RELAY_URL, DEMO_KEYS, DEMO_SCENARIOS, DEMO_TIMINGS, REALTIME_TIMINGS, demoCheckLeg, type DemoScenario, type DemoTimings, type DemoRelayOptions } from './relay.js';
export { DemoWallet, installDemoWallet, type DemoWalletOptions } from './wallet.js';
export { DemoChain, DemoChainError, DEMO_TOKENS, DEMO_TX_PREFIX, decodeDemoTx, encodeDemoTx, demoTxId, type DemoTx, type DemoAmount, type DemoOwner } from './chain.js';
