import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

// The server side of RFC 6455, as much as the solver protocol needs: the upgrade
// handshake, unfragmented text frames (masked from the client), ping, pong and close.
// `MockRelay` serves the solver socket with it and the tests stand up misbehaving relays
// with it, so both speak to `RelayClient` through the same framing. Node 22 has a
// WebSocket client but no server; this keeps the SDK free of a `ws` dependency.

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** One server frame (FIN set, unmasked) with opcode `op`. */
export function wsFrame(op: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head =
    n < 126
      ? Buffer.from([0x80 | op, n])
      : n < 65_536
        ? Buffer.from([0x80 | op, 126, n >> 8, n & 0xff])
        : (() => {
            const b = Buffer.alloc(10);
            b[0] = 0x80 | op;
            b[1] = 127;
            b.writeBigUInt64BE(BigInt(n), 2);
            return b;
          })();
  return Buffer.concat([head, payload]);
}

/** The complete frames at the start of `buf` (unmasked), and the bytes left over. */
export function parseWsFrames(buf: Buffer): { frames: { op: number; data: Buffer }[]; rest: Buffer } {
  const frames: { op: number; data: Buffer }[] = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b1 = buf[off + 1]!;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    const mask = b1 & 0x80 ? buf.subarray(p, p + 4) : null;
    if (mask) p += 4;
    if (buf.length - p < len) break;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < data.length; i++) data[i]! ^= mask[i & 3]!;
    frames.push({ op: buf[off]! & 0x0f, data });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

export interface WsConn {
  /** Sends a JSON text frame (nothing once the socket is gone). */
  send(frame: unknown): void;
  sendText(text: string): void;
  sendBinary(bytes: Buffer): void;
  /** A close frame with `code`, then the socket ends. */
  close(code?: number, reason?: string): void;
  /** Ends the socket without a close frame (a dropped connection). */
  drop(): void;
  onText(h: (text: string) => void): void;
  onClose(h: () => void): void;
  readonly closed: Promise<void>;
  readonly open: boolean;
}

/** Completes the upgrade on `socket` (the `upgrade` event of a node:http server). */
export function acceptWs(req: IncomingMessage, socket: Duplex, head: Buffer = Buffer.alloc(0)): WsConn {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const texts: ((t: string) => void)[] = [];
  const closes: (() => void)[] = [];
  let open = true;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  const gone = () => {
    if (!open) return;
    open = false;
    resolveClosed();
    for (const h of closes) h();
  };
  let buf: Buffer = Buffer.from(head);
  socket.on('data', (chunk: Buffer) => {
    const parsed = parseWsFrames(Buffer.concat([buf, chunk]));
    buf = parsed.rest;
    for (const f of parsed.frames) {
      if (f.op === 1) for (const h of texts) h(f.data.toString('utf8'));
      else if (f.op === 9) socket.write(wsFrame(10, f.data));
      else if (f.op === 8) {
        if (!socket.destroyed) socket.end(wsFrame(8, f.data.subarray(0, 2)));
        gone();
      }
    }
  });
  socket.on('error', () => undefined);
  socket.on('close', gone);
  const write = (b: Buffer) => {
    if (open && !socket.destroyed) socket.write(b);
  };
  return {
    send: (frame) => write(wsFrame(1, Buffer.from(JSON.stringify(frame), 'utf8'))),
    sendText: (text) => write(wsFrame(1, Buffer.from(text, 'utf8'))),
    sendBinary: (bytes) => write(wsFrame(2, bytes)),
    close(code = 1000, reason = '') {
      const p = Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason, 'utf8')]);
      if (!socket.destroyed) socket.end(wsFrame(8, p));
      gone();
    },
    drop() {
      socket.destroy();
      gone();
    },
    onText: (h) => void texts.push(h),
    onClose: (h) => void closes.push(h),
    closed,
    get open() {
      return open;
    },
  };
}

/** Refuses an upgrade with an HTTP status (no WebSocket is opened). */
export function refuseWs(socket: Duplex, status: number, reason: string): void {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}
