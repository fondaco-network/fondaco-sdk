// Celestia-node JSON-RPC subset used by MIP-0006 readers and posters: header.NetworkHead,
// blob.Submit and blob.GetAll, with namespaces and data base64-encoded as on a real
// light node. Heights advance on their own clock, like a separate DA chain.

export interface Blob {
  namespace: string;
  data: string;
  share_version: number;
  commitment: string;
  index: number;
}

export class CelestiaMock {
  private height = 1;
  private blobs = new Map<number, Blob[]>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly blockMs: number) {}

  start(): void {
    this.timer = setInterval(() => this.height++, this.blockMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  handle(method: string, params: any[]): unknown {
    switch (method) {
      case 'header.NetworkHead':
      case 'header.LocalHead':
        return { header: { height: String(this.height), time: new Date().toISOString(), chain_id: 'mocha-devnet' } };
      case 'blob.Submit': {
        const [blobs] = params as [Array<{ namespace: string; data: string; share_version?: number }>];
        // A submission lands in the next DA block, as with a real PayForBlobs.
        const h = this.height + 1;
        const list = this.blobs.get(h) ?? [];
        for (const b of blobs) {
          list.push({ namespace: b.namespace, data: b.data, share_version: b.share_version ?? 0, commitment: b.data.slice(0, 44), index: list.length });
        }
        this.blobs.set(h, list);
        return h;
      }
      case 'blob.GetAll': {
        const [height, namespaces] = params as [number, string[]];
        const found = (this.blobs.get(Number(height)) ?? []).filter((b) => namespaces.includes(b.namespace));
        if (Number(height) > this.height) throw Object.assign(new Error(`height ${height} from future`), { code: 1 });
        return found.length ? found : null;
      }
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
    }
  }
}
