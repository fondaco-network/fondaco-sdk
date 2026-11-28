// Celestia light-node JSON-RPC client for MIP-0006 open orders. The namespace is a
// version-0 namespace whose 10-byte user id is the ASCII string "mn-swap-v1".
//
// A blob is exactly an MIP-0005 offer's raw transaction bytes (MIP-0006), so its SHA-256
// is the offer id. Answers that are not JSON-RPC, or not of the method's shape, are
// `CelestiaError`s.

export const SWAP_NAMESPACE_ID = 'mn-swap-v1';

export function namespaceV0(id: string): Uint8Array {
  const bytes = new TextEncoder().encode(id);
  if (bytes.length > 10) throw new Error('v0 namespace ids are at most 10 bytes');
  const ns = new Uint8Array(29);
  ns.set(bytes, 29 - bytes.length);
  return ns;
}

export interface CelestiaBlob {
  namespace: string;
  data: string;
  share_version: number;
  commitment: string;
  index?: number;
}

export class CelestiaClient {
  private id = 0;
  readonly namespaceB64: string;

  constructor(readonly url: string, readonly authToken?: string, namespaceId = SWAP_NAMESPACE_ID) {
    this.namespaceB64 = Buffer.from(namespaceV0(namespaceId)).toString('base64');
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
    });
    const text = await res.text();
    let body: { result?: T; error?: { code?: unknown; message?: unknown } };
    try {
      body = JSON.parse(text);
    } catch {
      throw new CelestiaError(res.status, `${method}: HTTP ${res.status}, not JSON-RPC`);
    }
    if (typeof body !== 'object' || body === null) throw new CelestiaError(res.status, `${method}: not a JSON-RPC response`);
    if (body.error) throw new CelestiaError(typeof body.error.code === 'number' ? body.error.code : res.status, typeof body.error.message === 'string' ? body.error.message : JSON.stringify(body.error));
    if (!res.ok) throw new CelestiaError(res.status, `${method}: HTTP ${res.status}`);
    return body.result as T;
  }

  async networkHead(): Promise<number> {
    const h = await this.rpc<{ header?: { height?: unknown } } | null>('header.NetworkHead', []);
    const height = h?.header?.height;
    const n = typeof height === 'string' && /^[0-9]{1,15}$/.test(height) ? Number(height) : typeof height === 'number' ? height : NaN;
    if (!Number.isSafeInteger(n) || n < 0) throw new CelestiaError(-1, `header.NetworkHead: bad height ${JSON.stringify(height)}`);
    return n;
  }

  /** Posts one blob; the maker pays the PayForBlobs fee from its own TIA account. Resolves with the inclusion height. */
  async submit(data: Uint8Array, opts: { gasPrice?: number } = {}): Promise<number> {
    const blob = { namespace: this.namespaceB64, data: Buffer.from(data).toString('base64'), share_version: 0 };
    const height = await this.rpc<unknown>('blob.Submit', [[blob], { gas_price: opts.gasPrice ?? 0.002, is_gas_price_set: opts.gasPrice !== undefined }]);
    if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 0) throw new CelestiaError(-1, `blob.Submit: bad height ${JSON.stringify(height)}`);
    return height;
  }

  async getAll(height: number): Promise<Uint8Array[]> {
    try {
      const blobs = await this.rpc<CelestiaBlob[] | null>('blob.GetAll', [height, [this.namespaceB64]]);
      if (blobs === null || blobs === undefined) return [];
      if (!Array.isArray(blobs)) throw new CelestiaError(-1, 'blob.GetAll: result is not a list');
      // Buffer's base64 decoder skips characters it does not know: check the alphabet first.
      return blobs.map((b) => {
        if (typeof b?.data !== 'string' || b.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b.data)) throw new CelestiaError(-1, 'blob.GetAll: blob data is not base64');
        return new Uint8Array(Buffer.from(b.data, 'base64'));
      });
    } catch (e) {
      if (e instanceof CelestiaError && /not found/i.test(e.message)) return [];
      throw e;
    }
  }
}

export class CelestiaError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = 'CelestiaError';
  }
}
