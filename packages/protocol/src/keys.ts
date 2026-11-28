import { signingKeyFromSecret, type SigningKey } from './envelope.js';

// A solver's (or the relay's) signing key, under the names the code that loads one from
// configuration has always used. Keys, schemes and signatures are in envelope.ts (§4 of
// the MIP draft): a key's `verifyingKey` is what a relay registers and publishes.

export type SolverKey = SigningKey;

export const solverKeyFromSecret = signingKeyFromSecret;
