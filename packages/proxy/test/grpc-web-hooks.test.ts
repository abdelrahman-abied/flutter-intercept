// v0.19.0 (CONTRACTS §27.5): message breakpoints, mutate, scripts and resend on gRPC-Web calls, as on native ones.
import { randomBytes } from 'crypto';
import { once } from 'events';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as zlib from 'zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Exchange, GrpcProxyCodec, InterceptProxy, Rule } from '../src';
import { decodeGrpcMessage, grpcHookTesting, type GrpcTransformOptions, grpcTransformStats } from '../src/grpc';
import { Base64Stream, grpcWebPath, grpcWebTrailerPayload, GrpcWebTransform, parseGrpcWebTrailers } from '../src/grpc-web';
import { TEST_INTERNALS } from '../src/intercept-proxy';
import { lanIPv4Addresses, lanTesting } from '../src/lan';
import { nextExchange, notesOf, sleep, startProxy } from './helpers';

type Variant = 'binary' | 'text';
const VARIANTS = ['binary', 'text'] as const;
const PAGE = 'http://localhost:5000';
const rule = (id: string, url: string, action: Rule['action'], method?: string): Rule => ({ id, enabled: true, match: { url, ...(method ? { method } : {}) }, action });
const text = (s: string | undefined) => Buffer.from(s ?? '', 'base64').toString();
const b64 = (s: string | Buffer) => Buffer.from(s as string).toString('base64');
const frame = (payload: Buffer | string, flags = 0) => {
  const p = Buffer.from(payload as string);
  const h = Buffer.alloc(5);
  h[0] = flags;
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
};
const trailerFrame = (lines: string) => frame(lines, 0x80);
const typeOf = (v: Variant) => (v === 'text' ? 'application/grpc-web-text+proto' : 'application/grpc-web+proto');
const wire = (v: Variant, b: Buffer) => (v === 'text' ? Buffer.from(b.toString('base64'), 'latin1') : b);

/** Strict: padded groups of 4, several segments allowed (what a -text client reads). Throws on anything else. */
function unbase64(s: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)*$/.test(s)) throw new Error(`not base64: ${s.slice(0, 200)}`);
  return Buffer.concat((s.match(/.{4}/g) ?? []).map((g) => Buffer.from(g, 'base64')));
}

function readFrames(body: Buffer): [number, string][] {
  const out: [number, string][] = [];
  let off = 0;
  while (off + 5 <= body.length) {
    const len = body.readUInt32BE(off + 1);
    out.push([body[off], body.subarray(off + 5, off + 5 + len).toString()]);
    off += 5 + len;
  }
  return out;
}

interface Seen {
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  frames: [number, string][];
  body: Buffer;
}
let seen: Seen[] = [];
let serverConnections = 0;
let gone: string[] = [];
type Respond = (res: http.ServerResponse, v: Variant, first: string, req: http.IncomingMessage) => void | Promise<void>;
const routes: Record<string, Respond> = {
  Unary: (res, v, first) => {
    const body = wire(v, Buffer.concat([frame(`echo:${first}`), trailerFrame('grpc-status: 0\r\nx-t: v\r\n')]));
    res.writeHead(200, { 'content-type': typeOf(v), 'content-length': body.length, 'access-control-allow-origin': '*' }).end(body);
  },
  Stream: async (res, v) => {
    res.writeHead(200, { 'content-type': typeOf(v) });
    for (let i = 0; i < 3; i++) {
      res.write(wire(v, frame(`m${i}`)));
      await sleep(30);
    }
    res.end(wire(v, trailerFrame('grpc-status: 5\r\ngrpc-message: not%20found\r\n')));
  },
  Fail: (res, v, _f, req) => {
    res
      .writeHead(200, {
        'content-type': typeOf(v),
        'content-length': '0',
        'grpc-status': '14',
        'grpc-message': 'down%20for%20now',
        'x-meta': 'm',
        'x-latin': 'caf\u00e9',
        'cache-control': 'no-store',
        ...(req.headers.origin ? { 'access-control-allow-origin': req.headers.origin, 'access-control-expose-headers': 'grpc-status, grpc-message' } : {}),
      })
      .end();
  },
  Html: (res) => void res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>no</h1>'),
};
const on = (name: string, r: Respond) => (routes[name] = r);

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    req.on('error', () => undefined);
    const name = (req.url ?? '').split('?')[0].split('/').pop()!;
    res.on('close', () => res.writableFinished || gone.push(name));
    const chunks: Buffer[] = [];
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      return;
    }
    const body = Buffer.concat(chunks);
    const v: Variant = /grpc-web-text/.test(req.headers['content-type'] ?? '') ? 'text' : 'binary';
    if (req.method === 'OPTIONS') {
      seen.push({ path: req.url!, method: 'OPTIONS', headers: req.headers, frames: [], body });
      return void res.writeHead(204, { 'access-control-allow-origin': '*', 'x-server': 'answered' }).end();
    }
    const frames = readFrames(v === 'text' ? unbase64(body.toString('latin1')) : body);
    seen.push({ path: req.url!, method: req.method!, headers: req.headers, frames, body });
    await (routes[name] ?? routes.Unary)(res, v, frames[0]?.[1] ?? '', req);
  });
  server.on('connection', () => serverConnections++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

let proxy: InterceptProxy;
beforeEach(async () => {
  seen = [];
  gone = [];
  proxy = await startProxy();
});
afterEach(async () => {
  delete grpcHookTesting.hookCap;
  delete grpcHookTesting.heldTotalCap;
  await proxy.stop();
});

interface CallOptions {
  variant?: Variant;
  messages?: (string | Buffer)[];
  /** The request body as it is (else `messages`). */
  body?: Buffer;
  headers?: Record<string, string>;
  /** Written one by one, without a content-length. */
  chunks?: Buffer[];
  port?: number;
}
interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  raw: Buffer;
  frames: [number, string][];
}
interface Running {
  req: http.ClientRequest;
  /** When the head / each body chunk came (ms since the call). */
  headAt?: number;
  chunkAt: number[];
  got: Buffer[];
  done: Promise<Answer>;
}

/** A gRPC-Web call through the proxy (absolute-form HTTP/1.1, like a browser with a proxy). */
function start(path: string, o: CallOptions = {}): Running {
  const v = o.variant ?? 'binary';
  const body = o.body ?? wire(v, Buffer.concat((o.messages ?? ['hi']).map((m) => frame(m))));
  const t0 = performance.now();
  const req = http.request({
    host: '127.0.0.1',
    port: o.port ?? proxy.port,
    method: 'POST',
    path: `${base}${path}`,
    headers: {
      host: new URL(base).host,
      'content-type': typeOf(v),
      'x-grpc-web': '1',
      ...(o.chunks ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(body.length) }),
      ...o.headers,
    },
    agent: false,
  });
  const run: Running = { req, chunkAt: [], got: [], done: undefined as never };
  run.done = new Promise((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      run.headAt = performance.now() - t0;
      res.on('data', (c: Buffer) => {
        run.chunkAt.push(performance.now() - t0);
        run.got.push(c);
      });
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(run.got);
        const isText = /grpc-web-text/.test(res.headers['content-type'] ?? '');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, frames: /grpc-web/.test(res.headers['content-type'] ?? '') ? readFrames(isText ? unbase64(raw.toString('latin1')) : raw) : [] });
      });
    });
  });
  run.done.catch(() => undefined);
  if (o.chunks) {
    void (async () => {
      for (const c of o.chunks!) {
        req.write(c);
        await sleep(5);
      }
      req.end();
    })();
  } else req.end(body);
  return run;
}
const call = (path: string, o?: CallOptions) => start(path, o).done;

function waitFor(pred: (e: Exchange) => boolean, p = proxy, timeoutMs = 10_000): Promise<Exchange> {
  const have = [...p.getExchanges()].reverse().find(pred);
  return have ? Promise.resolve(have) : nextExchange(p, pred, timeoutMs);
}
const ended = (path: string) => (e: Exchange) => e.kind === 'grpc' && e.url.endsWith(path) && e.state !== 'pending' && !e.state.startsWith('paused');
const finished = (path: string) => waitFor(ended(path));
/** Paused, and not at a pause seen before. */
function pausedAt(kind: 'message' | 'status', index?: number, dir?: 'send' | 'receive'): Promise<Exchange> {
  return waitFor((e) => e.state.startsWith('paused') && e.grpcPause?.kind === kind && (index === undefined || (e.grpcPause as { index?: number }).index === index) && (dir === undefined || (e.grpcPause as { dir?: string }).dir === dir));
}
const internals = () => proxy[TEST_INTERNALS]();
/** Nothing is held or paused any more. */
async function nothingHeld(): Promise<void> {
  for (let i = 0; i < 100 && (internals().grpcHeld || internals().paused.size); i++) await sleep(10);
  expect(internals().grpcHeld).toBe(0);
  expect(internals().paused.size).toBe(0);
}
const preflight = (path: string, headers: Record<string, string> = {}) =>
  new Promise<http.IncomingMessage>((resolve, reject) => {
    const q = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'OPTIONS',
      path: `${base}${path}`,
      headers: { host: new URL(base).host, origin: PAGE, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-grpc-web', ...headers },
      agent: false,
      timeout: 3000,
    });
    q.on('timeout', () => q.destroy(new Error('the preflight was held')));
    q.on('error', reject);
    q.on('response', (r) => {
      r.resume();
      resolve(r);
    });
    q.end();
  });

const codec: GrpcProxyCodec = {
  decode: (path, _dir, bytes) => (path === '/t.Web/Unary' || path === '/t.Web/Stream' ? { text: Buffer.from(bytes).toString() } : undefined),
  encode(_p, _d, json) {
    const j = json as { text?: unknown };
    if (typeof j?.text !== 'string') throw new Error('$.text: expected a string');
    return Buffer.from(j.text);
  },
};

describe('message breakpoints on gRPC-Web calls', () => {
  for (const variant of VARIANTS) {
    it(`${variant}: request, response and end are held one after the other; each can be edited`, async () => {
      proxy.setRules([rule('b', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'both' })]);
      const run = start('/t.Web/Unary', { variant, messages: ['one', 'two'], headers: { origin: PAGE } });
      let ex = await pausedAt('message', 0, 'send');
      expect(ex).toMatchObject({ state: 'paused-request', grpcPause: { base64: b64('one'), size: 3 }, grpc: { web: variant } });
      await sleep(30);
      expect(seen.length).toBe(0); // nothing reaches the server while a message is held
      proxy.resume(ex.id, { message: b64('changed, and longer') });
      ex = await pausedAt('message', 1, 'send');
      proxy.resume(ex.id, { drop: true });
      ex = await pausedAt('message', 0, 'receive');
      expect(seen[0].frames).toEqual([[0, 'changed, and longer']]);
      expect(seen[0].headers['content-length']).toBe(String(seen[0].body.length));
      expect(ex).toMatchObject({ state: 'paused-response', status: 200, grpcPause: { base64: b64('echo:changed, and longer') } });
      for (let i = 0; i < 50 && run.headAt === undefined; i++) await sleep(10);
      expect(run.headAt).toBeDefined(); // the head doesn't wait for the message
      proxy.resume(ex.id, { message: b64('edited') });
      ex = await pausedAt('status');
      expect(ex.grpcPause).toMatchObject({ code: 0, trailers: { 'x-t': 'v' } });
      proxy.resume(ex.id, { status: { code: 9, message: 'nope ✗' }, trailers: { 'x-new': '1' } });
      const r = await run.done;
      expect(r.frames).toEqual([
        [0, 'edited'],
        [0x80, 'grpc-status: 9\r\ngrpc-message: nope %E2%9C%97\r\nx-new: 1\r\n'],
      ]);
      expect(r.headers).toMatchObject({ 'content-type': typeOf(variant), 'access-control-allow-origin': '*' });
      expect(r.headers['content-length']).toBeUndefined();
      const done = await finished('/t.Web/Unary');
      expect(done).toMatchObject({
        state: 'completed',
        matchedRuleId: 'b',
        grpc: { statusCode: 9, statusMessage: 'nope ✗', messagesSent: 2, messagesReceived: 1 },
        responseTrailers: { 'grpc-status': '9', 'x-new': '1' },
      });
      expect(done.frames?.map((f) => [f.dir, text(f.base64), !!f.edited, !!f.dropped])).toEqual([
        ['send', 'changed, and longer', true, false],
        ['send', 'two', false, true],
        ['receive', 'edited', true, false],
      ]);
      await nothingHeld();
    });

    it(`${variant}: resumed without an edit, every byte of the message and the trailer frame is the server's`, async () => {
      proxy.setRules([rule('b', '*/t.Web/Stream', { kind: 'breakpoint', phase: 'both' })]);
      const run = start('/t.Web/Stream', { variant, messages: ['q'] });
      proxy.on('exchange', (e: Exchange) => e.state.startsWith('paused') && setImmediate(() => proxy.resume(e.id)));
      const r = await run.done;
      expect(seen[0].body).toEqual(wire(variant, frame('q')));
      const plain = Buffer.concat([frame('m0'), frame('m1'), frame('m2'), trailerFrame('grpc-status: 5\r\ngrpc-message: not%20found\r\n')]);
      expect(variant === 'text' ? unbase64(r.raw.toString('latin1')) : r.raw).toEqual(plain);
      expect((await finished('/t.Web/Stream')).frames?.length).toBe(4);
    });

    it(`${variant}: a trailers-only answer is held at its head; the edit leaves HTTP and CORS headers alone`, async () => {
      proxy.setRules([rule('b', '*/t.Web/Fail', { kind: 'breakpoint', phase: 'response' })]);
      const run = start('/t.Web/Fail', { variant, headers: { origin: PAGE } });
      const ex = await pausedAt('status');
      expect(ex.grpcPause).toEqual({ kind: 'status', code: 14, message: 'down for now', trailers: { 'x-meta': 'm', 'x-latin': 'caf\u00e9' } });
      expect(run.headAt).toBeUndefined();
      proxy.resume(ex.id, { status: { code: 3, message: 'edited' }, trailers: { 'x-other': '2', 'x-text': 'é€\u010a\u001b', 'x-latin': 'caf\u00e9' } });
      const r = await run.done;
      expect(Buffer.from(String(r.headers['x-text']), 'latin1').toString()).toBe('é€\u010a'); // sendable, as UTF-8
      expect(r.headers['x-latin']).toBe('caf\u00e9'); // its byte, not two
      expect(r.headers).toMatchObject({
        'grpc-status': '3',
        'grpc-message': 'edited',
        'x-other': '2',
        'cache-control': 'no-store',
        'access-control-allow-origin': PAGE,
        'access-control-expose-headers': 'grpc-status, grpc-message, x-other, x-text',
        'content-length': '0',
      });
      expect(r.headers['x-meta']).toBeUndefined();
      expect(await finished('/t.Web/Fail')).toMatchObject({ grpc: { statusCode: 3, statusMessage: 'edited', trailersOnly: true }, responseHeaders: { 'grpc-status': '3' } });
    });
  }

  it('abort: the app’s connection breaks, nothing reaches the server (request) and the server’s answer ends (response)', async () => {
    proxy.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'request' })]);
    let run = start('/t.Web/Unary');
    let ex = await pausedAt('message');
    proxy.abort(ex.id);
    await expect(run.done).rejects.toThrow();
    expect(await finished('/t.Web/Unary')).toMatchObject({ state: 'aborted', error: 'Aborted at a breakpoint.' });
    expect(seen.length).toBe(0);
    proxy.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'response' })]);
    run = start('/t.Web/Stream');
    ex = await pausedAt('message', 0, 'receive');
    proxy.abort(ex.id);
    await expect(run.done).rejects.toThrow();
    expect(await finished('/t.Web/Stream')).toMatchObject({ state: 'aborted', error: 'Aborted at a breakpoint.' });
    await sleep(50);
    expect(gone).toEqual(['Stream']);
    await nothingHeld();
  });

  it('the page goes away while a message / the end is held: released, recorded like a native call', async () => {
    proxy.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'both' })]);
    let run = start('/t.Web/Unary');
    await pausedAt('message');
    expect(internals().grpcHeld).toBeGreaterThan(0);
    run.req.destroy();
    let ex = await finished('/t.Web/Unary');
    expect(ex).toMatchObject({ state: 'aborted', error: 'The app closed the connection before the call ended. (it was paused at a breakpoint)' });
    expect(ex.grpcPause).toBeUndefined();
    await nothingHeld();
    await sleep(30);
    expect(seen.length).toBe(0);
    proxy.setRules([rule('b', '*/t.Web/Fail', { kind: 'breakpoint', phase: 'response' })]);
    run = start('/t.Web/Fail', { headers: { 'grpc-timeout': '100m' } });
    await pausedAt('status');
    await sleep(120);
    run.req.destroy();
    ex = await finished('/t.Web/Fail');
    expect(ex).toMatchObject({ state: 'aborted', error: 'The app cancelled the call when its deadline (100 ms) passed. (it was paused at a breakpoint)' });
    await nothingHeld();
  });

  it('a pause that nobody ends goes on by itself; stop() ends the held ones', async () => {
    const p = await startProxy({ breakpointTimeoutMs: 80 });
    p.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'both' })]);
    const r = await call('/t.Web/Unary', { port: p.port });
    expect(r.frames.map((f) => f[1])).toEqual(['echo:hi', 'grpc-status: 0\r\nx-t: v\r\n']);
    await p.stop();
    proxy.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'request' })]);
    const run = start('/t.Web/Unary');
    await pausedAt('message');
    await proxy.stop();
    await expect(run.done).rejects.toThrow();
  });

  it('an edit of the wrong kind is refused like for a native call, and leaves it held', async () => {
    proxy.setRules([rule('b', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'request' })]);
    const run = start('/t.Web/Unary');
    const { id } = await pausedAt('message');
    expect(() => proxy.resume(id, { status: { code: 1 } })).toThrow(/paused at a message/);
    expect(() => proxy.resume(id, { message: 'no base64!' })).toThrow(/not base64/);
    expect(proxy.getExchange(id)?.state).toBe('paused-request');
    proxy.resume(id);
    expect((await run.done).frames[0][1]).toBe('echo:hi');
  });

  it('a request streamed without a length: its first message is held, then it goes on chunked', async () => {
    proxy.setRules([rule('b', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'request' })]);
    const whole = Buffer.concat([frame('a'), frame('b'), frame('c')]);
    const run = start('/t.Web/Unary', { chunks: Array.from({ length: Math.ceil(whole.length / 4) }, (_x, i) => whole.subarray(i * 4, i * 4 + 4)) });
    let ex = await pausedAt('message', 0);
    proxy.resume(ex.id, { message: b64('A') });
    ex = await pausedAt('message', 1);
    proxy.resume(ex.id);
    ex = await pausedAt('message', 2);
    proxy.resume(ex.id, { message: b64('C') });
    await run.done;
    expect(seen[0].frames.map((f) => f[1])).toEqual(['A', 'b', 'C']);
    expect(seen[0].headers['transfer-encoding']).toBe('chunked');
    await nothingHeld();
  });

  it('latency and pacing of the network profile still apply', async () => {
    proxy.setNetworkProfile({ kind: 'throttle', latencyMs: 150, kbps: 400 });
    on('Slow', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v) }).end(wire(v, Buffer.concat([frame(Buffer.alloc(20_000, 65)), trailerFrame('grpc-status: 0\r\n')]))));
    proxy.setRules([rule('s', '*/t.Web/Slow', { kind: 'script', code: 'function onGrpcMessage() {}' })]);
    const t0 = Date.now();
    const r = await call('/t.Web/Slow');
    expect(Date.now() - t0).toBeGreaterThan(150 + 300); // 20 kB at 50 kB/s
    expect(r.frames.length).toBe(2);
    expect((await finished('/t.Web/Slow')).timings?.delayMs).toBeGreaterThanOrEqual(140);
  });
});

describe('mutate and scripts on gRPC-Web calls', () => {
  for (const variant of VARIANTS) {
    it(`${variant}: mutate changes every response message with the codec; no note about JSON bodies`, async () => {
      proxy.setGrpcCodec(codec);
      proxy.setRules([rule('m', '*/t.Web/Stream', { kind: 'mutate', ops: [{ path: '$.text', op: 'set', value: 'mutated ✓' }] })]);
      const r = await call('/t.Web/Stream', { variant });
      expect(r.frames).toEqual([
        [0, 'mutated ✓'],
        [0, 'mutated ✓'],
        [0, 'mutated ✓'],
        [0x80, 'grpc-status: 5\r\ngrpc-message: not%20found\r\n'],
      ]);
      const ex = await finished('/t.Web/Stream');
      expect(ex).toMatchObject({ state: 'completed', simulated: 'Mutated: $.text', grpc: { statusCode: 5, statusMessage: 'not found', messagesSent: 1, messagesReceived: 3 } });
      expect(ex.frames?.map((f) => [f.dir, !!f.edited])).toEqual([['send', false], ['receive', true], ['receive', true], ['receive', true]]);
      expect(notesOf(ex)).toBe('');
      expect(seen[0].frames).toEqual([[0, 'hi']]);
    });

    it(`${variant}: onGrpcMessage and onGrpcStatus run as for a native call`, async () => {
      proxy.setGrpcCodec(codec);
      proxy.setRules([
        rule('s', '*/t.Web/*', {
          kind: 'script',
          code: `
            function onRequest(r, c) { c.log('http hook ran'); }
            function onGrpcMessage(m, c) {
              c.log(m.path, m.dir, m.index, m.size, m.json ? 'json' : 'raw');
              if (m.dir === 'send') return { base64: 'U0NSSVBURUQ=' }; // "SCRIPTED"
              return { json: { text: m.json.text + '!' } };
            }
            function onGrpcStatus(s, c) {
              c.log(s.path, s.code, Object.keys(s.trailers).join(','));
              return { code: 5, message: 'scripted ✓', trailers: { 'x-s': '1' } };
            }`,
        }),
      ]);
      const r = await call('/t.Web/Unary', { variant });
      expect(r.frames).toEqual([
        [0, 'echo:SCRIPTED!'],
        [0x80, 'grpc-status: 5\r\ngrpc-message: scripted %E2%9C%93\r\nx-s: 1\r\n'],
      ]);
      const ex = await finished('/t.Web/Unary');
      expect(ex.scriptLog).toEqual(['/t.Web/Unary send 0 2 json', '/t.Web/Unary receive 0 13 json', '/t.Web/Unary 0 x-t']);
      expect(ex.grpc).toMatchObject({ statusCode: 5, statusMessage: 'scripted ✓' });
      expect(ex.responseTrailers).toEqual({ 'grpc-status': '5', 'grpc-message': 'scripted %E2%9C%93', 'x-s': '1' });
    });

    it(`${variant}: only onGrpcStatus: the messages stream through and are recorded, the end is scripted`, async () => {
      proxy.setRules([rule('s', '*/t.Web/*', { kind: 'script', code: `function onGrpcStatus(s) { return { code: s.code === 14 ? 0 : 1 }; }` })]);
      const r = await call('/t.Web/Stream', { variant });
      expect(r.frames.map((f) => f[1])).toEqual(['m0', 'm1', 'm2', 'grpc-status: 1\r\ngrpc-message: not found\r\n']);
      const ex = await waitFor((e) => ended('/t.Web/Stream')(e) && e.frames?.length === 4);
      expect(ex.grpc).toMatchObject({ statusCode: 1, messagesSent: 1, messagesReceived: 3 });
      expect((await call('/t.Web/Fail', { variant })).headers['grpc-status']).toBe('0');
      expect((await finished('/t.Web/Fail')).grpc).toMatchObject({ statusCode: 0, trailersOnly: true });
    });
  }

  it('a throw, a timeout and a bad return leave the original; a drop leaves the message out', async () => {
    proxy.setRules([
      rule('s', '*/t.Web/Stream', {
        kind: 'script',
        code: `function onGrpcMessage(m) {
          if (m.dir === 'send') throw new Error('boom');
          if (m.index === 0) return { drop: true };
          if (m.index === 1) { for (;;) {} }
          return { what: 1 };
        }`,
      }),
    ]);
    const r = await call('/t.Web/Stream');
    expect(r.frames.map((f) => f[1])).toEqual(['m1', 'm2', 'grpc-status: 5\r\ngrpc-message: not%20found\r\n']);
    expect(seen[0].frames[0][1]).toBe('hi');
    const log = ((await finished('/t.Web/Stream')).scriptLog ?? []).join('\n');
    expect(log).toMatch(/onGrpcMessage: Error: boom; the original message was sent/);
    expect(log).toMatch(/timed out/);
    expect(log).toMatch(/unknown field "what"/);
  });

  it('a script without gRPC hooks, and no schema for mutate: passed through, and a note says so', async () => {
    proxy.setRules([rule('s', '*/t.Web/*', { kind: 'script', code: 'function onRequest() { return { response: { status: 500 } }; }' })]);
    expect((await call('/t.Web/Unary')).frames[0][1]).toBe('echo:hi');
    expect(notesOf(await finished('/t.Web/Unary'))).toMatch(/use onGrpcMessage and onGrpcStatus/);
    proxy.setRules([rule('m', '*/t.Web/*', { kind: 'mutate', ops: [{ path: '$.a', op: 'null' }] })]);
    expect((await call('/t.Web/Stream')).frames.length).toBe(4);
    expect(notesOf(await finished('/t.Web/Stream'))).toMatch(/mutate: no schema for \/t\.Web\/Stream; messages were forwarded unchanged/);
  });

  it('compressed messages are read; a changed one goes out uncompressed, an unchanged one as it came', async () => {
    const z = zlib.gzipSync('zipped');
    on('Gz', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'grpc-encoding': 'gzip' }).end(wire(v, Buffer.concat([frame(z, 1), frame(z, 1), trailerFrame('grpc-status: 0\r\n')]))));
    proxy.setRules([rule('s', '*/t.Web/Gz', { kind: 'script', code: `function onGrpcMessage(m) { if (m.dir === 'receive' && m.index === 0) return { base64: '${b64('new')}' }; }` })]);
    const r = await start('/t.Web/Gz').done;
    expect(r.raw).toEqual(Buffer.concat([frame('new'), frame(z, 1), trailerFrame('grpc-status: 0\r\n')]));
    const ex = await waitFor((e) => ended('/t.Web/Gz')(e) && e.frames?.length === 3);
    expect(ex.frames?.slice(1).map((f) => [text(f.base64), f.size])).toEqual([['new', 3], ['zipped', 6]]);
  });

  it('an HTTP-compressed answer (gzip, br) is hooked too and goes out without content-encoding; an unknown one is left alone', async () => {
    const body = (v: Variant) => wire(v, Buffer.concat([frame('zipped'), trailerFrame('grpc-status: 0\r\n')]));
    on('HttpGz', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'content-encoding': 'gzip' }).end(zlib.gzipSync(body(v))));
    on('HttpBr', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'content-encoding': 'br' }).end(zlib.brotliCompressSync(body(v))));
    on('HttpZz', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'content-encoding': 'zz', 'content-length': '3' }).end('???'));
    proxy.setRules([rule('s', '*/t.Web/*', { kind: 'script', code: `function onGrpcMessage(m) { if (m.dir === 'receive') return { base64: '${b64('new')}' }; }` })]);
    for (const [name, variant] of [['HttpGz', 'binary'], ['HttpGz', 'text'], ['HttpBr', 'text']] as const) {
      const r = await call(`/t.Web/${name}`, { variant });
      expect(r.headers['content-encoding']).toBeUndefined();
      expect(r.frames).toEqual([[0, 'new'], [0x80, 'grpc-status: 0\r\n']]);
    }
    const r = await call('/t.Web/HttpZz');
    expect([r.headers['content-encoding'], r.headers['content-length'], r.raw.toString()]).toEqual(['zz', '3', '???']);
    expect(notesOf(await finished('/t.Web/HttpZz'))).toMatch(/zz-encoded; its messages were forwarded unchanged/);
  });
});

describe('only the calls of a rule are touched', () => {
  it('every other call streams as before: the first message comes at once, no transform is made, bytes and headers are the server’s', async () => {
    on('Live', async (res, v) => {
      res.writeHead(200, { 'content-type': typeOf(v), 'x-h': '1' });
      res.write(wire(v, frame('first')));
      await sleep(400);
      res.end(wire(v, trailerFrame('grpc-status: 0\r\n')));
    });
    proxy.setRules([rule('b', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'both' }), rule('m', '*/t.Web/Stream', { kind: 'mutate', ops: [{ path: '$.a', op: 'null' }] })]);
    const held = start('/t.Web/Unary');
    const { id } = await pausedAt('message');
    const created = grpcTransformStats.created;
    for (const variant of VARIANTS) {
      const run = start('/t.Web/Live', { variant });
      const r = await run.done;
      expect(run.chunkAt[0]).toBeLessThan(300);
      expect(run.chunkAt.at(-1)!).toBeGreaterThanOrEqual(350);
      expect(r.raw).toEqual(Buffer.concat([wire(variant, frame('first')), wire(variant, trailerFrame('grpc-status: 0\r\n'))]));
      expect(r.headers['x-h']).toBe('1');
    }
    expect(grpcTransformStats.created).toBe(created);
    // A hooked call too: what isn't held goes on at once.
    proxy.setRules([rule('s', '*/t.Web/Live', { kind: 'script', code: 'function onGrpcMessage() {} function onGrpcStatus() {}' })]);
    const run = start('/t.Web/Live', { variant: 'text' });
    await run.done;
    expect(run.headAt).toBeLessThan(300);
    expect(run.chunkAt[0]).toBeLessThan(300);
    proxy.abort(id);
    await expect(held.done).rejects.toThrow();
  });

  it('request-phase breakpoint: the answer is not touched (its content-length stays)', async () => {
    proxy.setRules([rule('b', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'request' })]);
    const run = start('/t.Web/Unary');
    proxy.resume((await pausedAt('message')).id);
    const r = await run.done;
    expect(r.headers['content-length']).toBe(String(r.raw.length));
    const ex = await waitFor((e) => ended('/t.Web/Unary')(e) && e.grpc?.statusCode !== undefined);
    expect(ex.frames?.map((f) => f.dir)).toEqual(['send', 'receive']);
  });

  it('a rule for a GraphQL operation never matches a gRPC-Web call; the next rule does', async () => {
    proxy.setRules([
      { id: 'g', enabled: true, match: { url: '*/t.Web/Unary', graphqlOperation: 'Op' }, action: { kind: 'breakpoint', phase: 'both' } } as Rule,
      rule('s', '*/t.Web/Unary', { kind: 'script', code: `function onGrpcStatus() { return { code: 7 }; }` }),
    ]);
    expect((await call('/t.Web/Unary')).frames.at(-1)![1]).toMatch(/grpc-status: 7/);
  });

  it('a mutate step of a sequence applies to its call only', async () => {
    proxy.setGrpcCodec(codec);
    proxy.setRules([
      rule('q', '*/t.Web/Unary', {
        kind: 'sequence',
        steps: [{ action: { kind: 'grpcMock', code: 7 } }, { action: { kind: 'mutate', ops: [{ path: '$.text', op: 'set', value: 'step 2' }] } }],
        then: 'passthrough',
      } as Rule['action']),
    ]);
    expect((await call('/t.Web/Unary')).headers['grpc-status']).toBe('7');
    expect((await call('/t.Web/Unary')).frames[0][1]).toBe('step 2');
    expect((await call('/t.Web/Unary')).frames[0][1]).toBe('echo:hi');
  });

  it('an answer that isn’t gRPC-Web (an HTML error page) passes unchanged, with a note', async () => {
    proxy.setRules([rule('b', '*/t.Web/Html', { kind: 'breakpoint', phase: 'response' })]);
    const r = await call('/t.Web/Html');
    expect([r.status, r.raw.toString()]).toEqual([404, '<h1>no</h1>']);
    expect(notesOf(await finished('/t.Web/Html'))).toMatch(/The answer is not gRPC-Web \(text\/html\); it was passed through unchanged/);
  });
});

describe('preflights and CORS', () => {
  it('a preflight of a gRPC-Web call is never held, scripted or counted; the server answers it', async () => {
    const seq = { kind: 'sequence', steps: [{ action: { kind: 'mutate', ops: [{ path: '$.a', op: 'null' }] } }], then: 'passthrough' } as Rule['action'];
    const actions: Rule['action'][] = [{ kind: 'breakpoint', phase: 'both' }, { kind: 'mutate', ops: [{ path: '$.a', op: 'null' }] }, { kind: 'script', code: 'function onGrpcMessage() {}' }, seq];
    const hits: unknown[] = [];
    proxy.on('rule-hit', (...a: unknown[]) => hits.push(a));
    for (const action of actions) {
      proxy.setRules([{ ...rule('r', '*/t.Web/Unary', action), times: 1 }]);
      const res = await preflight('/t.Web/Unary');
      expect([res.statusCode, res.headers['x-server']]).toEqual([204, 'answered']);
    }
    expect(hits).toEqual([]);
    // …and its one use is left for the call.
    proxy.setRules([{ ...rule('r', '*/t.Web/Unary', { kind: 'breakpoint', phase: 'request' }), times: 1 }]);
    await preflight('/t.Web/Unary', { 'content-type': 'application/grpc-web' });
    const run = start('/t.Web/Unary');
    proxy.resume((await pausedAt('message')).id);
    await run.done;
    expect(hits).toEqual([['r', 1]]);
  });

  it('a page of another origin gets what the server gave it, nothing added; the app’s gets the new names exposed', async () => {
    proxy.setRules([rule('s', '*/t.Web/Fail', { kind: 'script', code: `function onGrpcStatus() { return { code: 1, message: 'm', trailers: { 'x-other': '1', 'access-control-allow-origin': '*' } }; }` })]);
    let r = await call('/t.Web/Fail', { headers: { origin: 'https://evil.example' } });
    expect(r.headers).toMatchObject({ 'grpc-status': '1', 'access-control-allow-origin': 'https://evil.example', 'access-control-expose-headers': 'grpc-status, grpc-message', 'x-other': '1' });
    r = await call('/t.Web/Fail', { headers: { origin: PAGE } });
    expect(r.headers).toMatchObject({ 'access-control-allow-origin': PAGE, 'access-control-expose-headers': 'grpc-status, grpc-message, x-other' });
    expect(notesOf(await finished('/t.Web/Fail'))).toMatch(/"access-control-allow-origin" can't be set here/);
    on('NoCors', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'grpc-status': '14', 'content-length': '0' }).end());
    proxy.setRules([rule('s', '*/t.Web/NoCors', { kind: 'script', code: `function onGrpcStatus() { return { code: 1 }; }` })]);
    r = await call('/t.Web/NoCors', { headers: { origin: PAGE } }); // the server's own CORS problem stays visible
    expect(r.headers['grpc-status']).toBe('1');
    expect(Object.keys(r.headers).filter((k) => k.startsWith('access-control'))).toEqual([]);
  });
});

describe('limits and failures', () => {
  for (const variant of VARIANTS) {
    it(`${variant}: a message over the limit is not held but streams on, with the native note; later ones are held`, async () => {
      grpcHookTesting.hookCap = 1024 * 1024;
      const big = randomBytes(1024 * 1024 + 1);
      on('Big', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v) }).end(wire(v, Buffer.concat([frame(big), frame('small'), trailerFrame('grpc-status: 0\r\n')]))));
      proxy.setRules([rule('b', '*/t.Web/Big', { kind: 'breakpoint', phase: 'response' })]);
      const run = start('/t.Web/Big', { variant });
      const ex = await pausedAt('message', 1);
      proxy.resume(ex.id, { message: b64('SMALL') });
      proxy.resume((await pausedAt('status')).id);
      const r = await run.done;
      const raw = variant === 'text' ? unbase64(r.raw.toString('latin1')) : r.raw;
      expect(raw.equals(Buffer.concat([frame(big), frame('SMALL'), trailerFrame('grpc-status: 0\r\n')]))).toBe(true);
      const done = await finished('/t.Web/Big');
      expect(notesOf(done)).toMatch(/A message over 1 MB was forwarded unchanged \(not paused \/ not mutated\)/);
      expect(done.frames?.filter((f) => f.dir === 'receive').map((f) => [f.size, !!f.edited])).toEqual([[big.length, false], [5, true]]);
      await nothingHeld();
    });
  }

  it('the budget for held bytes is shared with native calls: over it, messages go on with a note', async () => {
    grpcHookTesting.heldTotalCap = 100;
    proxy.setRules([rule('b', '*/t.Web/*', { kind: 'breakpoint', phase: 'request' })]);
    const first = start('/t.Web/Unary', { messages: ['x'.repeat(40)] }); // 40 + its base64 copy (56) = 96
    const { id } = await pausedAt('message');
    expect(internals().grpcHeld).toBeGreaterThanOrEqual(96);
    const r = await call('/t.Web/Stream', { messages: ['y'.repeat(40)] });
    expect(r.frames.length).toBe(4);
    expect(notesOf(await finished('/t.Web/Stream'))).toMatch(/too much gRPC data is held right now/);
    proxy.resume(id);
    await first.done;
    await nothingHeld();
  });

  it('many small messages turned into large ones are not collected without end: the request goes out chunked', async () => {
    proxy.setRules([rule('s', '*/t.Web/Unary', { kind: 'script', code: `var big = 'QUFB'.repeat(200000); function onGrpcMessage(m) { if (m.dir === 'send') return { base64: big }; }` })]);
    for (const [cap, n] of [[3, 8], [64, 12]]) { // over what all calls may hold together (4.8 of 3 MB); over 5 MB (7.2)
      grpcHookTesting.heldTotalCap = cap * 1024 * 1024;
      seen = [];
      await call('/t.Web/Unary', { messages: Array.from({ length: n }, () => 'a') }); // n × 600 kB
      expect(seen[0].headers['transfer-encoding']).toBe('chunked');
      expect(seen[0].headers['content-length']).toBeUndefined();
      expect(seen[0].frames.map((f) => f[1].length)).toEqual(Array.from({ length: n }, () => 600_000));
      await nothingHeld();
    }
  });

  it('the server can’t be reached: 502 as on every route; it breaks off mid-answer: so does the app’s answer', async () => {
    const free = http.createServer().listen(0, '127.0.0.1');
    await once(free, 'listening');
    const { port } = free.address() as AddressInfo;
    await new Promise((r) => free.close(r));
    proxy.setRules([rule('s', '*/t.Web/*', { kind: 'script', code: 'function onGrpcMessage() {} function onGrpcStatus() {}' })]);
    const r = await new Promise<number>((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${port}/t.Web/Dead`, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/grpc-web', 'content-length': '7' }, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      q.on('error', reject);
      q.end(frame('ab'));
    });
    expect(r).toBe(502);
    expect(await finished('/t.Web/Dead')).toMatchObject({ state: 'error', error: expect.stringMatching(/ECONNREFUSED/) });
    on('Break', async (res, v) => {
      res.writeHead(200, { 'content-type': typeOf(v) });
      res.write(wire(v, frame('one')));
      await sleep(50);
      res.destroy();
    });
    const run = start('/t.Web/Break');
    await expect(run.done).rejects.toThrow();
    expect(readFrames(Buffer.concat(run.got))).toEqual([[0, 'one']]);
    expect(await finished('/t.Web/Break')).toMatchObject({ state: 'error', error: expect.stringMatching(/^The connection to the server failed/) });
    // …also while a message is held, and a trailers-only head.
    proxy.setRules([rule('b', '*/t.Web/Break', { kind: 'breakpoint', phase: 'response' })]);
    await expect(call('/t.Web/Break')).rejects.toThrow();
    expect((await finished('/t.Web/Break')).grpcPause).toBeUndefined();
    await nothingHeld();
  });

  it('a server that answers before it has read the request: what is still held is let go, the call completes', async () => {
    const early = http.createServer((_q, res) => void res.writeHead(200, { 'content-type': 'application/grpc-web' }).end(trailerFrame('grpc-status: 8\r\n')));
    early.listen(0, '127.0.0.1');
    await once(early, 'listening');
    try {
      proxy.setRules([rule('b', '*/t.Web/Early', { kind: 'breakpoint', phase: 'request' })]);
      const port = (early.address() as AddressInfo).port;
      const q = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${port}/t.Web/Early`, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/grpc-web', 'transfer-encoding': 'chunked' }, agent: false });
      const got = new Promise<Buffer>((resolve, reject) => {
        q.on('error', reject);
        q.on('response', (res) => {
          const c: Buffer[] = [];
          res.on('data', (d: Buffer) => c.push(d)).on('end', () => resolve(Buffer.concat(c)));
        });
      });
      q.write(Buffer.concat([frame('a'), frame('b')]));
      proxy.resume((await pausedAt('message', 0)).id);
      expect(readFrames(await got)).toEqual([[0x80, 'grpc-status: 8\r\n']]);
      expect(await finished('/t.Web/Early')).toMatchObject({ state: 'completed' });
      await nothingHeld();
      q.destroy();
    } finally {
      early.closeAllConnections();
      await new Promise((r) => early.close(r));
    }
  });

  it('a page that leaves a call no rule touches: recorded as ended, not pending for ever; a timeout fault lets go', async () => {
    let run = start('/t.Web/Stream', { headers: { 'grpc-timeout': '5S' } });
    for (let i = 0; i < 100 && !run.got.length; i++) await sleep(5);
    run.req.destroy();
    expect(await finished('/t.Web/Stream')).toMatchObject({ state: 'aborted', error: 'The app closed the connection before the call ended.' });
    proxy.setRules([rule('f', '*/t.Web/Unary', { kind: 'fault', fault: 'timeout' })]);
    run = start('/t.Web/Unary');
    await waitFor((e) => e.url.endsWith('/t.Web/Unary') && e.state === 'pending');
    run.req.destroy();
    expect(await finished('/t.Web/Unary')).toMatchObject({ state: 'blocked', simulated: expect.stringMatching(/the app gave up/) });
  });
});

describe('hostile input', () => {
  /** One direction's transform over these chunks: what came out, piece by piece, and why it stopped reading. */
  async function through(variant: Variant, chunks: Buffer[], o: { hook?: GrpcTransformOptions['onMessage']; cap?: number; trailers?: (raw: Buffer) => Promise<Buffer | undefined>; request?: boolean } = {}) {
    const why: string[] = [];
    let held = 0;
    const messages: string[] = [];
    const t = new GrpcWebTransform(
      variant,
      {
        cap: () => o.cap ?? 4 * 1024 * 1024,
        reserve: (n) => ((held += n), true),
        release: (n) => void (held -= n),
        onMessage: (m) => {
          messages.push(m.payload.toString());
          return o.hook ? o.hook(m) : { kind: 'forward' };
        },
        onOversize: () => undefined,
      },
      { ...(o.request ? {} : { onTrailers: o.trailers ?? (async (raw) => raw) }), onProblem: (w) => why.push(w) },
    );
    const pieces: Buffer[] = [];
    t.on('data', (c: Buffer) => pieces.push(c));
    for (const c of chunks) t.write(c);
    t.end();
    await once(t, 'end');
    expect(held).toBe(0);
    return { pieces, out: Buffer.concat(pieces), why, messages };
  }
  const cut = (b: Buffer, sizes: number[]) => {
    const out: Buffer[] = [];
    for (let i = 0, k = 0; i < b.length; k++) {
      const n = Math.max(1, sizes[k % sizes.length]);
      out.push(b.subarray(i, i + n));
      i += n;
    }
    return out;
  };
  const LAST = trailerFrame('grpc-status: 0\r\n');

  it('any chunk borders, any base64 segments, white space: unchanged messages keep their bytes, every -text piece is base64', async () => {
    const messages = ['', 'a', 'bc', 'def', 'x'.repeat(1000)].map((m) => frame(m));
    const plain = Buffer.concat([...messages, LAST]);
    const bodies: Buffer[] = [
      wire('text', plain), // one segment
      Buffer.from([...messages, LAST].map((m) => m.toString('base64')).join('')), // one per frame, padded
      Buffer.from(plain.toString('base64').replace(/(.{7})/g, '$1\r\n')), // lines
      Buffer.from(plain.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')), // URL-safe, not padded
    ];
    for (const sizes of [[1], [2], [3, 1], [4], [5, 7], [1000]]) {
      const bin = await through('binary', cut(plain, sizes));
      expect(bin.out).toEqual(plain);
      for (const body of bodies) {
        const r = await through('text', cut(body, sizes));
        expect(r.why).toEqual([]);
        expect(r.messages).toEqual(['', 'a', 'bc', 'def', 'x'.repeat(1000)]);
        for (const p of r.pieces) unbase64(p.toString('latin1'));
        expect(unbase64(r.out.toString('latin1'))).toEqual(plain);
      }
    }
    const changed = await through('text', cut(bodies[1], [5]), { hook: (m) => (m.index === 1 ? { kind: 'drop' } : m.index === 2 ? { kind: 'replace', payload: Buffer.from('new') } : { kind: 'forward' }) });
    for (const p of changed.pieces) unbase64(p.toString('latin1'));
    expect(readFrames(unbase64(changed.out.toString('latin1'))).map((f) => f[1])).toEqual(['', 'new', 'def', 'x'.repeat(1000), 'grpc-status: 0\r\n']);
  });

  it('what can’t be read passes as it came from there on', async () => {
    const good = frame('good');
    const huge = Buffer.concat([Buffer.from([0, 0xff, 0xff, 0xff, 0xff]), Buffer.from('only this')]);
    const cases: [string, Buffer, string[], RegExp | undefined][] = [
      ['a bad flag', Buffer.concat([good, frame('x', 0x42), frame('y')]), ['good'], /flags 0x42/],
      ['a length over the limit, never delivered', Buffer.concat([good, huge]), ['good'], undefined],
      ['a cut header', Buffer.concat([good, Buffer.from([0, 0])]), ['good'], undefined],
      ['a cut message', Buffer.concat([good, frame('cut off').subarray(0, 8)]), ['good'], undefined],
      ['a cut trailer frame', Buffer.concat([good, LAST.subarray(0, 9)]), ['good'], undefined],
      ['trailers in the middle', Buffer.concat([good, LAST, frame('late'), LAST]), ['good'], /frames after the trailer frame/],
      ['a trailer frame over 16 KB', Buffer.concat([good, trailerFrame('a:b\n'.repeat(5000))]), ['good'], /trailer frame over 16 KB/],
      ['no trailers', good, ['good'], undefined],
      ['nothing', Buffer.alloc(0), [], undefined],
      ['too many frames', Buffer.concat(Array.from({ length: 10_050 }, () => frame(''))), Array.from({ length: 10_000 }, () => ''), /more than 10000 frames/],
    ];
    for (const [name, body, messages, why] of cases) {
      for (const sizes of [[3], [1 << 20]]) {
        const bin = await through('binary', cut(body, sizes));
        expect([name, bin.out.equals(body), bin.messages.length]).toEqual([name, true, messages.length]);
        const txt = await through('text', cut(wire('text', body), sizes));
        for (const p of txt.pieces) unbase64(p.toString('latin1'));
        expect([name, unbase64(txt.out.toString('latin1')).equals(body)]).toEqual([name, true]);
        for (const r of [bin, txt]) {
          expect(r.why.length).toBe(why ? 1 : 0);
          if (why) expect(r.why[0]).toMatch(why);
        }
      }
    }
    // A request has no trailer frame.
    const r = await through('binary', [Buffer.concat([good, LAST])], { request: true });
    expect([r.out.equals(Buffer.concat([good, LAST])), r.why]).toEqual([true, ['not gRPC-Web framing (flags 0x80)']]);
  });

  it('broken base64: the messages before it are read, the rest is the server’s text', async () => {
    const good = Buffer.concat([frame('ab'), frame('cd')]).toString('base64'); // 14 bytes: "…=="? padded at its end
    for (const tail of ['=AAA', 'A===', 'AA=A', 'AAAA*rest', 'A']) {
      for (const sizes of [[1], [6], [1000]]) {
        const r = await through('text', cut(Buffer.from(good + tail), sizes));
        const s = r.out.toString('latin1');
        expect([tail, r.why.length]).toEqual([tail, 1]);
        // What was decoded before the bad place comes first, and the bad place itself is there as it came.
        expect(s.endsWith(tail.slice(-1))).toBe(true);
        const bad = s.lastIndexOf(tail);
        expect([tail, bad >= 0]).toEqual([tail, true]);
        expect(readFrames(unbase64(s.slice(0, bad))).length === 2 || s.includes(good)).toBe(true);
      }
    }
    const got: string[] = [];
    const bad: string[] = [];
    const d = new Base64Stream((b) => got.push(b.toString()), (why, rest) => bad.push(why, rest));
    for (const c of ['YQ', '=', '=', 'Y', 'mM=', 'ZA']) d.push(Buffer.from(c));
    d.end();
    expect([got, bad]).toEqual([['a', 'bc', 'd'], []]);
  });

  it('trailers: values can’t add lines or control characters, whatever characters they have; unsafe names are left out', async () => {
    const raw = grpcWebTrailerPayload({ 'grpc-status': '0', 'x-a': 'a\r\nx-injected: 1', 'x-b': 'b\u010ax-injected: 2\u010d', 'x-c': ['1', '2'], 'x-d': 'caf\u00e9' });
    expect(raw.toString('latin1').split('\r\n').map((l) => l.split(':')[0])).toEqual(['grpc-status', 'x-a', 'x-b', 'x-c', 'x-c', 'x-d', '']);
    expect(parseGrpcWebTrailers(raw)).toMatchObject({ 'x-c': ['1', '2'], 'x-d': 'caf\u00e9' });
    const t = await through('binary', [Buffer.concat([frame('m'), trailerFrame('__proto__: 1\r\ngrpc-status: 0\r\n')])], { trailers: async (p) => grpcWebTrailerPayload({ ...parseGrpcWebTrailers(p), 'x-n': 'v' }) });
    expect(readFrames(t.out)).toEqual([[0, 'm'], [0x80, 'grpc-status: 0\r\nx-n: v\r\n']]);
  });

  it('through the proxy: no trailers → the end isn’t held; a compressed flag without an encoding → a note, the bytes as they were', async () => {
    on('NoTrailers', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v) }).end(wire(v, Buffer.concat([frame('packed?', 1), frame('m')]))));
    proxy.setRules([rule('b', '*/t.Web/NoTrailers', { kind: 'breakpoint', phase: 'response' })]);
    const run = start('/t.Web/NoTrailers');
    proxy.resume((await pausedAt('message', 1)).id);
    expect((await run.done).raw).toEqual(Buffer.concat([frame('packed?', 1), frame('m')]));
    const ex = await finished('/t.Web/NoTrailers');
    expect(notesOf(ex)).toMatch(/A message compressed with an unknown encoding can't be read; it was forwarded unchanged/);
    expect(ex.grpc?.statusCode).toBeUndefined();
  });

  it('a decoding bomb in a hooked answer: bounded memory, reading stops at the frame limit', async () => {
    const bomb = zlib.brotliCompressSync(Buffer.alloc(64 * 1024 * 1024));
    on('Bomb', (res, v) => void res.writeHead(200, { 'content-type': typeOf(v), 'content-encoding': 'br' }).end(bomb));
    proxy.setRules([rule('s', '*/t.Web/Bomb', { kind: 'script', code: 'function onGrpcStatus() {}' })]);
    const before = process.memoryUsage().arrayBuffers;
    let peak = 0;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - before)), 2);
    const bytes = await new Promise<number>((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `${base}/t.Web/Bomb`, headers: { host: new URL(base).host, 'content-type': 'application/grpc-web', 'content-length': '0' }, agent: false }, (res) => {
        let n = 0;
        res.on('data', (c: Buffer) => (n += c.length)).on('end', () => resolve(n));
      });
      q.on('error', reject);
      q.end();
    });
    clearInterval(timer);
    expect(bytes).toBe(64 * 1024 * 1024);
    expect(peak / 1024 / 1024).toBeLessThan(48);
    expect(notesOf(await finished('/t.Web/Bomb'))).toMatch(/more than 10000 frames/);
  });
});

describe('resend of a gRPC-Web call', () => {
  const resend = async (url: string, messages: string[], o: { from?: string; headers?: Record<string, string>; p?: InterceptProxy } = {}) => {
    const p = o.p ?? proxy;
    const { id } = await p.send({ method: 'POST', url, initiator: 'agent', headers: o.headers, ...(o.from ? { resentFrom: o.from } : {}), grpc: { messages: messages.map(b64) } });
    return waitFor((e) => e.id === id && e.state !== 'pending' && !e.state.startsWith('paused') && (e.state !== 'completed' || e.grpc?.statusCode !== undefined), p);
  };

  for (const variant of VARIANTS) {
    it(`${variant}: goes out as the same kind of call to the same address, with the edited messages`, async () => {
      await call('/api/t.Web/Unary?v=1', { variant, messages: ['first'], headers: { 'x-meta': 'm', origin: PAGE } });
      const orig = await waitFor((e) => ended('?v=1')(e) && e.grpc?.statusCode !== undefined);
      expect(orig.grpc).toMatchObject({ service: 't.Web', method: 'Unary' }); // below a gateway's path
      const headers = Object.fromEntries(Object.entries(orig.requestHeaders).map(([k, v]) => [k, String(v)]));
      delete headers['content-type']; // the original's is used
      const ex = await resend(orig.url, ['edited', 'and more'], { from: orig.id, headers });
      expect(ex).toMatchObject({
        kind: 'grpc',
        state: 'completed',
        url: orig.url,
        initiator: 'agent',
        resentFrom: orig.id,
        grpc: { web: variant, statusCode: 0, messagesSent: 2, messagesReceived: 1, deadlineMs: 60_000 },
        responseTrailers: { 'x-t': 'v' },
      });
      expect(ex.frames?.map((f) => [f.dir, text(f.base64)])).toEqual([['send', 'edited'], ['send', 'and more'], ['receive', 'echo:edited']]);
      expect(JSON.stringify(ex.requestHeaders)).not.toMatch(/x-fi-|flutter-intercept|:path|:authority/i);
      const got = seen.at(-1)!;
      expect(got).toMatchObject({ path: '/api/t.Web/Unary?v=1', method: 'POST', frames: [[0, 'edited'], [0, 'and more']] });
      expect(got.headers).toMatchObject({ host: new URL(base).host, 'content-type': typeOf(variant), 'x-grpc-web': '1', 'x-meta': 'm', 'grpc-timeout': '60S', 'content-length': String(got.body.length) });
      expect(JSON.stringify(got.headers)).not.toMatch(/x-fi-|flutter-intercept/i);
    });
  }

  it('without an original, by its content type; rules hold and change a sent call too', async () => {
    proxy.setRules([rule('b', '*/t.Web/Stream', { kind: 'breakpoint', phase: 'both' }), rule('s', '*/t.Web/Unary', { kind: 'script', code: `function onGrpcStatus() { return { code: 2 }; }` })]);
    const sent = resend(`${base}/t.Web/Stream`, ['q'], { headers: { 'content-type': 'application/grpc-web-text' } });
    let ex = await pausedAt('message', 0, 'send');
    proxy.resume(ex.id, { message: b64('held') });
    ex = await pausedAt('message', 0, 'receive');
    proxy.resume(ex.id, { message: b64('M0') });
    for (const i of [1, 2]) proxy.resume((await pausedAt('message', i, 'receive')).id);
    proxy.resume((await pausedAt('status')).id);
    expect((await sent).frames?.map((f) => text(f.base64))).toEqual(['held', 'M0', 'm1', 'm2']);
    expect(seen[0]).toMatchObject({ frames: [[0, 'held']], headers: { 'content-type': 'application/grpc-web-text' } });
    expect((await resend(`${base}/t.Web/Unary`, [], { headers: { 'content-type': 'application/grpc-web+proto' } })).grpc).toMatchObject({ statusCode: 2, messagesSent: 0, web: 'binary' });
    expect(seen.at(-1)!.body.length).toBe(0);
  });

  it('its deadline ends it like the app’s own would', async () => {
    on('Never', () => undefined);
    const ex = await resend(`${base}/t.Web/Never`, ['x'], { headers: { 'content-type': 'application/grpc-web', 'grpc-timeout': '150m' } });
    expect(ex).toMatchObject({ state: 'aborted', error: 'The app cancelled the call when its deadline (150 ms) passed.' });
    await sleep(50);
    expect(gone).toEqual(['Never']);
  });

  it('refusals are those of a native call', async () => {
    const headers = { 'content-type': 'application/grpc-web' };
    const send = (o: object) => proxy.send({ method: 'POST', url: `${base}/t.Web/Unary`, initiator: 'agent', headers, grpc: { messages: [] }, ...o } as never);
    await expect(send({ grpc: { messages: Array.from({ length: 101 }, () => '') } })).rejects.toThrow(/At most 100 messages/);
    await expect(send({ grpc: { messages: [Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64')] } })).rejects.toThrow(/over 4 MB/);
    await expect(send({ grpc: { messages: ['not base64!'] } })).rejects.toThrow(/not base64/);
    await expect(send({ grpc: { messagesJson: [{}] } })).rejects.toThrow(/encoded by the host/);
    await expect(send({ url: `${base}/nope` })).rejects.toThrow(/Not a gRPC method URL/);
    await expect(send({ method: 'GET' })).rejects.toThrow(/POST/);
    await expect(send({ resentFrom: 'unknown' })).rejects.toThrow(/no longer recorded/);
    expect(seen.length).toBe(0);
  });
});

const LAN_IP = lanIPv4Addresses()[0];

describe.skipIf(!LAN_IP)('gRPC-Web calls of a LAN device', () => {
  it('the LAN guard comes before the rules; a resend keeps it, and needs LAN mode', async () => {
    const token = randomBytes(32).toString('base64url');
    const auth = `Basic ${Buffer.from(`flutter-intercept:${token}`).toString('base64')}`;
    const up = http.createServer((q, res) => {
      const c: Buffer[] = [];
      q.on('data', (d: Buffer) => c.push(d)).on('end', () => res.writeHead(200, { 'content-type': 'application/grpc-web' }).end(Buffer.concat([...c, trailerFrame('grpc-status: 0\r\n')])));
    });
    up.listen(0, LAN_IP);
    await once(up, 'listening');
    const upPort = (up.address() as AddressInfo).port;
    lanTesting.allowTarget = (ip, port) => ip === LAN_IP && port === upPort;
    try {
      const lanPort = (await proxy.openLan({ host: LAN_IP!, token })).port;
      proxy.setRules([rule('s', '*/t.Web/*', { kind: 'script', code: 'function onGrpcMessage() {}' })]);
      const post = (url: string) =>
        new Promise<number>((resolve, reject) => {
          const q = http.request({ host: LAN_IP, port: lanPort, method: 'POST', path: url, headers: { host: new URL(url).host, 'proxy-authorization': auth, 'content-type': 'application/grpc-web', 'content-length': '7' }, agent: false }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode!));
          });
          q.on('error', reject);
          q.end(frame('ab'));
        });
      expect(await post(`${base}/t.Web/Unary`)).toBe(403); // this machine's loopback
      expect(seen.length).toBe(0);
      const url = `http://${LAN_IP}:${upPort}/t.Web/Echo`;
      expect(await post(url)).toBe(200);
      const orig = await finished('/t.Web/Echo');
      expect(orig.viaLan).toBe(true);
      const send = (to: string) => proxy.send({ method: 'POST', url: to, initiator: 'agent', resentFrom: orig.id, grpc: { messages: [b64('again')] } });
      await expect(send(`${base}/t.Web/Unary`)).rejects.toThrow(/blocked a LAN client/);
      const { id } = await send(url);
      const ex = await waitFor((e) => e.id === id && e.state !== 'pending');
      expect(ex).toMatchObject({ state: 'completed', viaLan: true, grpc: { web: 'binary', messagesReceived: 1 } });
      await proxy.closeLan();
      await expect(send(url)).rejects.toThrow(/LAN mode is off/);
      expect(seen.length).toBe(0);
    } finally {
      delete lanTesting.allowTarget;
      up.closeAllConnections();
      await new Promise((r) => up.close(r));
    }
  });
});
