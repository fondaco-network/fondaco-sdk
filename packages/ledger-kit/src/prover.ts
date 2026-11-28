import { L, type ProvenTx, type UnprovenTransaction } from './ledger.js';

/** Proves the taker leg. Proof servers are local to the process owning the witness. */
export interface Prover {
  readonly device: string;
  prove(tx: UnprovenTransaction): Promise<ProvenTx>;
}

export class ProvingUnavailable extends Error {
  override name = 'ProvingUnavailable';
}

/** Devnet: mock proofs with realistic sizes, so fees and byte counts are right. */
export class MockProver implements Prover {
  readonly device = 'mock';
  async prove(tx: UnprovenTransaction): Promise<ProvenTx> {
    return tx.mockProve() as ProvenTx;
  }
}

/**
 * Proof server over HTTP (CPU proof-server image or the nocy GPU server): the ledger
 * drives `Transaction.prove` and calls /prove and /check per proof. Times out and
 * retries once.
 */
export class HttpProver implements Prover {
  constructor(readonly url: string, readonly device: string, private readonly timeoutMs: number) {}

  async prove(tx: UnprovenTransaction): Promise<ProvenTx> {
    try {
      return await this.attempt(tx);
    } catch (e) {
      if (!(e instanceof ProvingUnavailable)) throw e;
      return await this.attempt(tx);
    }
  }

  private async attempt(tx: UnprovenTransaction): Promise<ProvenTx> {
    const post = async (path: string, body: Uint8Array): Promise<Uint8Array> => {
      let res: Response;
      try {
        res = await fetch(new URL(path, this.url), { method: 'POST', body: body as unknown as BodyInit, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (e) {
        throw new ProvingUnavailable(`proof server ${this.url} unreachable: ${(e as Error).message}`);
      }
      if (res.status >= 500) throw new ProvingUnavailable(`proof server ${this.url} returned ${res.status}`);
      if (!res.ok) throw new Error(`proof server rejected ${path}: ${res.status} ${await res.text()}`);
      return new Uint8Array(await res.arrayBuffer());
    };
    const provider = {
      check: async (preimage: Uint8Array, _keyLocation: string) => L.parseCheckResult(await post('/check', L.createCheckPayload(preimage))),
      prove: (preimage: Uint8Array, _keyLocation: string, overwriteBindingInput?: bigint) =>
        post('/prove', L.createProvingPayload(preimage, overwriteBindingInput)),
      // The ledger asks the provider for key material; the Zswap circuits' keys live in the
      // proof server, so there is nothing to supply.
      lookupKey: async (_keyLocation: string) => undefined,
    };
    const proven = await tx.prove(provider, L.CostModel.initialCostModel());
    return proven.bind() as unknown as ProvenTx;
  }
}

export function makeProver(kind: 'mock' | 'http', url: string, device: string, timeoutMs: number): Prover {
  return kind === 'http' ? new HttpProver(url, device, timeoutMs) : new MockProver();
}
