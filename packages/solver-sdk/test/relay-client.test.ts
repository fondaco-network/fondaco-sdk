import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { signJobDispatch, solverKeyFromSecret, type JobDispatch } from '@fondaco/protocol';
import { JobRunner, RelayClient, SolverError, type JobHandler } from '../src/index.js';
import { parseWsFrames as parseFrames, wsFrame as frame } from '../src/ws-server.js';

// The Relay 1.0 client against a relay that misbehaves: frames that are not JSON, not
// objects or of no known type, job dispatches with missing or wrong signatures, a relay
// that changes its key, acks that never come; and the job runner's failure paths.

const key = (n: number) => solverKeyFromSecret(n.toString(16).padStart(64, '0'));
const RELAY = key(7);

// ---- a minimal RFC 6455 relay on node:http (framing from src/ws-server.ts) ----

interface Conn {
  /** Text frames the client sent, parsed. */
  frames: any[];
  send(frame: unknown): void;
  sendBinary(bytes: Buffer): void;
  /** A server-side close (the client then reconnects). */
  end(): void;
  /** Resolves when the client sent a close frame or the socket closed. */
  closed: Promise<void>;
}

async function wsRelay(onConnect: (c: Conn, n: number) => void, onFrame?: (c: Conn, f: any) => void) {
  const sockets = new Set<Duplex>();
  const conns: Conn[] = [];
  const srv = createServer((_q, res) => res.writeHead(404).end());
  srv.on('upgrade', (req, socket: Duplex) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let markClosed!: () => void;
    const c: Conn = {
      frames: [],
      send: (f) => socket.write(frame(1, Buffer.from(typeof f === 'string' ? f : JSON.stringify(f)))),
      sendBinary: (b) => socket.write(frame(2, b)),
      end: () => {
        socket.write(frame(8, Buffer.from([0x03, 0xe8])));
        socket.end();
      },
      closed: new Promise<void>((r) => (markClosed = r)),
    };
    socket.on('close', () => {
      sockets.delete(socket);
      markClosed();
    });
    let buf = Buffer.alloc(0);
    socket.on('data', (d: Buffer) => {
      const parsed = parseFrames(Buffer.concat([buf, d]));
      buf = Buffer.from(parsed.rest);
      for (const f of parsed.frames) {
        if (f.op === 8) {
          socket.end(frame(8, Buffer.alloc(0)));
          markClosed();
        } else if (f.op === 1) {
          const msg = JSON.parse(f.data.toString('utf8'));
          c.frames.push(msg);
          onFrame?.(c, msg);
        }
      }
    });
    conns.push(c);
    onConnect(c, conns.length);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
    conns,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => srv.close(r));
    },
  };
}

const welcome = (relayPublicKey: string) => ({
  type: 'welcome',
  protocol: 'si-relay/2',
  solverId: 'solver-a',
  status: 'live',
  kind: 'rfq',
  limits: { maxQuoteNotional: '1000000000', openNotional: '0', quoteBudgetPerSec: 10 },
  relayPublicKey,
  network: 'undeployed',
  serverTime: Date.now(),
});

async function until(cond: () => boolean, ms = 3_000, what = 'condition'): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const dispatch = (o: Partial<JobDispatch> = {}): JobDispatch => ({
  type: 'job.dispatch',
  jobId: 'jb-1',
  kind: 'fill',
  fillId: 'fl-1',
  offer: 'swapoffer1xyz',
  expectedLegs: { aa: '5' },
  feeOutputs: [],
  deadline: Date.now() + 60_000,
  // Unsigned until `signed` signs it: a signature of the right shape that verifies nothing.
  relaySig: { scheme: 'ecdsa_secp256k1_sha256', signature: '00'.repeat(64), verifyingKey: RELAY.verifyingKey },
  ...o,
});
const signed = (j: JobDispatch, by = RELAY, solverId = 'solver-a'): JobDispatch => ({ ...j, relaySig: signJobDispatch(j, solverId, by) });

test('malformed frames neither crash the solver nor reach its handlers; only signed dispatches do', async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  const relay = await wsRelay((c) => c.send(welcome(RELAY.verifyingKey)));
  const logs: string[] = [];
  const client = new RelayClient({ url: relay.url, token: 't', solverId: 'solver-a', key: key(1), relayPublicKey: RELAY.verifyingKey, log: (m) => logs.push(m) });
  const got: { type: string; jobId?: string }[] = [];
  for (const t of ['job.dispatch', 'rfq.request', 'ack', 'unknown.type']) client.on(t, (f) => void got.push({ type: t, jobId: f.jobId }));
  try {
    await client.connect();
    const c = relay.conns.at(-1)!;
    for (const f of ['not json', 'null', '42', '"text"', '[]', '{}', '{"type":7}', '{"type":null}', '{"type":"unknown.type"}', '{"type":"ack","ref":"nobody-asked","ok":true}']) c.send(f);
    c.sendBinary(Buffer.from('{"type":"rfq.request"}'));
    const job = dispatch();
    c.send({ ...job, relaySig: undefined });
    c.send({ ...job, jobId: 'jb-empty-sig' });
    c.send({ ...job, jobId: 'jb-garbage-sig', relaySig: 'zz' });
    c.send(signed({ ...job, jobId: 'jb-other-key' }, key(8)));
    c.send(signed({ ...job, jobId: 'jb-other-solver' }, RELAY, 'solver-b'));
    // Signed, then altered on the way: another offer under the same signature.
    c.send({ ...signed({ ...job, jobId: 'jb-altered' }), offer: 'swapoffer1other' });
    c.send(signed({ ...job, jobId: 'jb-good' }));
    // A sentinel: everything before it has been handled once it arrives.
    c.send({ type: 'rfq.request', requestId: 'sentinel' });
    await until(() => got.some((g) => g.type === 'rfq.request'), 3_000, 'the sentinel');
  } finally {
    process.off('uncaughtException', onUncaught);
    client.close();
    await relay.close();
  }
  assert.deepEqual(uncaught, [], 'nothing thrown inside the socket listener');
  assert.deepEqual(
    got.filter((g) => g.type === 'job.dispatch').map((g) => g.jobId),
    ['jb-good'],
  );
  assert.deepEqual(got.filter((g) => g.type === 'unknown.type').length, 1, 'an unknown type reaches only its own (absent) handlers');
  assert.equal(got.filter((g) => g.type === 'rfq.request').length, 1, 'the binary frame was not read as a request');
  assert.equal(got.filter((g) => g.type === 'ack').length, 1, 'an ack nobody waits for is just a frame');
  assert.equal(logs.filter((m) => /job.dispatch refused/.test(m)).length, 6);
});

test('a relay that presents another key than the configured one is dropped before anything is handled', async () => {
  const relay = await wsRelay((c) => {
    c.send(welcome(key(9).verifyingKey));
    c.send(signed(dispatch({ jobId: 'jb-1' }), key(9)));
  });
  const logs: string[] = [];
  const client = new RelayClient({ url: relay.url, token: 't', solverId: 'solver-a', key: key(1), relayPublicKey: RELAY.verifyingKey, log: (m) => logs.push(m) });
  const jobs: string[] = [];
  client.on('job.dispatch', (j) => void jobs.push(j.jobId));
  try {
    void client.connect();
    await until(() => relay.conns.length === 1, 3_000, 'a connection');
    await relay.conns[0]!.closed;
    assert.equal(client.welcome, undefined);
    assert.equal(client.relayPublicKey, RELAY.verifyingKey);
    assert.deepEqual(jobs, []);
    assert.ok(logs.some((m) => /another signing key/.test(m)));
    // Closed for good: no reconnect follows.
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(relay.conns.length, 1);
  } finally {
    client.close();
    await relay.close();
  }
});

test('on loopback without a configured key, the first key is pinned: a reconnect with another is refused', async () => {
  const relay = await wsRelay((c, n) => {
    c.send(welcome(n === 1 ? RELAY.verifyingKey : key(9).verifyingKey));
    if (n === 1) setTimeout(() => c.end(), 20);
  });
  const logs: string[] = [];
  const client = new RelayClient({ url: relay.url, token: 't', solverId: 'solver-a', key: key(1), log: (m) => logs.push(m) });
  try {
    await client.connect();
    assert.equal(client.relayPublicKey, RELAY.verifyingKey);
    await until(() => relay.conns.length === 2, 3_000, 'the reconnect');
    await relay.conns[1]!.closed;
    assert.equal(client.relayPublicKey, RELAY.verifyingKey, 'still the first key');
    assert.ok(logs.some((m) => /another signing key/.test(m)));
  } finally {
    client.close();
    await relay.close();
  }
});

test('requests: an ack for another ref does not answer; none at all is a timeout, not a hang', async () => {
  const relay = await wsRelay(
    (c) => c.send(welcome(RELAY.verifyingKey)),
    (c, f) => {
      if (f.type === 'answer-me') c.send({ type: 'ack', ref: f.ref, ok: false, error: 'refused' });
      if (f.type === 'answer-wrong') c.send({ type: 'ack', ref: `${f.ref}-x`, ok: true });
    },
  );
  const client = new RelayClient({ url: relay.url, token: 't', solverId: 'solver-a', key: key(1), relayPublicKey: RELAY.verifyingKey, log: () => undefined });
  try {
    await client.connect();
    assert.deepEqual(await client.request({ type: 'answer-me' }, 2_000), { type: 'ack', ref: relay.conns[0]!.frames.at(-1)!.ref, ok: false, error: 'refused' });
    assert.deepEqual(await client.request({ type: 'answer-wrong' }, 200), { ok: false, error: 'ack timeout' });
    assert.deepEqual(await client.request({ type: 'silence' }, 100), { ok: false, error: 'ack timeout' });
    // Refs are unique per request.
    const refs = relay.conns[0]!.frames.map((f) => f.ref);
    assert.equal(new Set(refs).size, refs.length);
  } finally {
    client.close();
    await relay.close();
  }
});

test('frames that must arrive are queued while the socket is down and sent, in order, after welcome', async () => {
  const relay = await wsRelay((c) => setTimeout(() => c.send(welcome(RELAY.verifyingKey)), 30));
  const client = new RelayClient({ url: relay.url, token: 't', solverId: 'solver-a', key: key(1), relayPublicKey: RELAY.verifyingKey, log: () => undefined });
  try {
    client.jobResult('jb-1', 'claimed');
    client.jobResult('jb-1', 'failed', { error: { class: 'internal', message: 'x' } });
    // A plain send while down is dropped, not queued.
    client.send({ type: 'ping' });
    await client.connect();
    await until(() => relay.conns[0]!.frames.length >= 2, 3_000, 'the queued frames');
    assert.deepEqual(
      relay.conns[0]!.frames.map((f) => [f.type, f.jobId, f.state]),
      [
        ['job.result', 'jb-1', 'claimed'],
        ['job.result', 'jb-1', 'failed'],
      ],
    );
  } finally {
    client.close();
    await relay.close();
  }
});

// ---- the job runner, against a stub client ----

function stubClient() {
  const handlers = new Map<string, (f: any) => void>();
  const results: { jobId: string; state: string; extra: any }[] = [];
  const client = {
    on: (t: string, h: (f: any) => void) => {
      handlers.set(t, h);
      return () => undefined;
    },
    jobResult: (jobId: string, state: string, extra: any = {}) => void results.push({ jobId, state, extra }),
    getJob: async () => null,
  } as unknown as RelayClient;
  return { client, results, dispatch: (j: JobDispatch) => handlers.get('job.dispatch')!(j) };
}

test('job runner: unknown kinds, late jobs, failures and redispatches', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fill: JobHandler = async (job, progress) => {
    if (job.jobId === 'jb-throws') throw new Error('boom');
    if (job.jobId === 'jb-throws-string') throw 'plain string';
    if (job.jobId === 'jb-rejected') throw new SolverError({ class: 'rejected', message: 'the node refused it' });
    if (job.jobId === 'jb-invalid') throw new SolverError({ class: 'invalid_offer', message: 'not our terms' });
    progress('proving');
    if (job.jobId === 'jb-slow') await gate;
    return { txId: `tx-${job.jobId}`, dustFee: 7n, bytes: 100 };
  };
  const s = stubClient();
  const submitted: string[] = [];
  new JobRunner(s.client, { fill }, (_j, txId) => void submitted.push(txId));
  const states = (id: string) => s.results.filter((r) => r.jobId === id).map((r) => r.state);
  const settle = () => new Promise((r) => setTimeout(r, 20));

  s.dispatch(dispatch({ jobId: 'jb-sponsor', kind: 'sponsor' }));
  assert.deepEqual(states('jb-sponsor'), ['failed']);
  assert.equal(s.results.find((r) => r.jobId === 'jb-sponsor')!.extra.error.class, 'invalid_offer');

  s.dispatch(dispatch({ jobId: 'jb-late', deadline: Date.now() - 1 }));
  assert.deepEqual(states('jb-late'), [], 'a job past its deadline is not started');

  for (const id of ['jb-ok', 'jb-throws', 'jb-throws-string', 'jb-rejected', 'jb-invalid']) s.dispatch(dispatch({ jobId: id }));
  await settle();
  assert.deepEqual(states('jb-ok'), ['claimed', 'proving', 'submitted']);
  assert.deepEqual(s.results.find((r) => r.jobId === 'jb-ok' && r.state === 'submitted')!.extra, { txId: 'tx-jb-ok', tx: undefined, openings: undefined, dustFee: '7', bytes: 100 });
  assert.deepEqual(submitted, ['tx-jb-ok']);
  assert.deepEqual(states('jb-throws'), ['claimed', 'failed']);
  assert.deepEqual(s.results.find((r) => r.jobId === 'jb-throws' && r.state === 'failed')!.extra.error, { class: 'internal', message: 'boom' });
  assert.deepEqual(s.results.find((r) => r.jobId === 'jb-throws-string' && r.state === 'failed')!.extra.error, { class: 'internal', message: 'plain string' });
  assert.deepEqual(states('jb-rejected'), ['claimed', 'submit-failed'], 'a node rejection is submit-failed');
  assert.deepEqual(states('jb-invalid'), ['claimed', 'failed']);

  // A redispatch while running, and after it finished, is not run again.
  s.dispatch(dispatch({ jobId: 'jb-slow' }));
  s.dispatch(dispatch({ jobId: 'jb-slow' }));
  release();
  await settle();
  s.dispatch(dispatch({ jobId: 'jb-slow' }));
  s.dispatch(dispatch({ jobId: 'jb-ok' }));
  await settle();
  assert.deepEqual(states('jb-slow'), ['claimed', 'proving', 'submitted']);
  assert.deepEqual(states('jb-ok'), ['claimed', 'proving', 'submitted']);
});
