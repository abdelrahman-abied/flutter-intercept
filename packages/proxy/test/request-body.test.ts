// REVIEW 0.19 (packages/proxy): how a request body is forwarded and held: framing towards HTTP/1.1 servers, a page that
// leaves a held call, and the memory of messages sent in tiny pieces.
import { once } from 'events';
import * as http from 'http';
import * as http2 from 'http2';
import * as https from 'https';
import * as net from 'net';
import * as tlsModule from 'tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InterceptProxy, Rule } from '../src';
import { ByteList } from '../src/byte-list';
import { GrpcMessageParser, GrpcMessageTransform, type GrpcTransformOptions } from '../src/grpc';
import { GrpcWebRecorder, GrpcWebTransform } from '../src/grpc-web';
import { TEST_INTERNALS } from '../src/intercept-proxy';
import { selfSignedCert, sleep, startProxy } from './helpers';

const rule = (action: Rule['action']): Rule => ({ id: 'r', enabled: true, match: { url: '*/t.Web/*' }, action });
const frame = (p: Buffer, flags = 0) => {
  const h = Buffer.alloc(5);
  h[0] = flags;
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
};
const trailer = frame(Buffer.from('grpc-status: 0\r\n'), 0x80);

let proxy: InterceptProxy;
beforeEach(async () => {
  proxy = await startProxy();
});
afterEach(() => proxy.stop());

describe('an HTTP/2 request body to an HTTP/1.1 server is never read as a second request', () => {
  const smuggled = Buffer.from('GET /SMUGGLED HTTP/1.1\r\nHost: x\r\n\r\n');
  const breakpoint: Rule['action'] = { kind: 'breakpoint', phase: 'request' };

  async function run(tls: boolean, method: string, o: { action?: Rule['action']; body?: Buffer; length?: boolean; end?: boolean }): Promise<string[]> {
    const seen: string[] = [];
    const onRequest = (q: http.IncomingMessage, r: http.ServerResponse) => {
      let n = 0;
      q.on('data', (c: Buffer) => (n += c.length)).on('end', () => {
        seen.push(`${q.method} ${q.url} ${n} ${q.headers['transfer-encoding'] ?? q.headers['content-length'] ?? 'no body'}`);
        r.end('ok');
      });
    };
    const server = tls ? https.createServer(await selfSignedCert(), onRequest) : http.createServer(onRequest);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const target = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const c = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: target, agent: false });
    c.end();
    const [, raw] = (await once(c, 'connect')) as [unknown, net.Socket];
    const socket = tls ? tlsModule.connect({ socket: raw, ALPNProtocols: ['h2'], rejectUnauthorized: false }) : raw;
    if (tls) await once(socket, 'secureConnect');
    const session = http2.connect(`${tls ? 'https' : 'http'}://${target}`, { createConnection: () => socket });
    session.on('error', () => undefined);
    try {
      proxy.setRules(o.action ? [rule(o.action)] : []);
      const body = o.body ?? Buffer.alloc(0);
      const s = session.request(
        { ':method': method, ':path': '/t.Web/M', 'content-type': 'application/grpc-web', ...(o.length ? { 'content-length': String(body.length) } : {}) },
        { endStream: !!o.end },
      );
      s.on('error', () => undefined);
      s.resume();
      if (!o.end) s.end(body);
      await Promise.race([once(s, 'close'), sleep(5000)]);
      await sleep(50);
      return seen;
    } finally {
      session.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  it('a hook that takes the content-length away puts chunked framing in its place', async () => {
    const body = Buffer.concat([smuggled, Buffer.alloc(5 * 1024 * 1024 + 100, 10)]);
    expect(await run(false, 'GET', { action: breakpoint, body, length: true })).toEqual([`GET /t.Web/M ${body.length} chunked`]);
  });

  it('no rule, no content-length: chunked, over http and TLS', async () => {
    for (const method of ['GET', 'HEAD', 'DELETE']) {
      for (const tls of [false, true]) expect(await run(tls, method, { body: smuggled })).toEqual([`${method} /t.Web/M ${smuggled.length} chunked`]);
    }
  });

  it('requests without a body, or with a length, go out as before', async () => {
    for (const tls of [false, true]) {
      expect(await run(tls, 'GET', { end: true })).toEqual(['GET /t.Web/M 0 no body']);
      expect(await run(tls, 'GET', { body: smuggled, length: true })).toEqual([`GET /t.Web/M ${smuggled.length} ${smuggled.length}`]);
    }
  });
});

describe('a page that leaves a held call whose request nobody reads', () => {
  const internals = () => proxy[TEST_INTERNALS]();

  /** The server answers at once and never reads on; `whole`: its answer is complete. */
  async function leave(phase: 'request' | 'response', size: number, whole: boolean, second = false): Promise<void> {
    const server = net.createServer((k) => {
      k.on('error', () => undefined);
      k.once('data', () => {
        k.pause();
        const m = frame(Buffer.from('m0'));
        const b = Buffer.concat([m, trailer]);
        k.write(`HTTP/1.1 200 OK\r\ncontent-type: application/grpc-web\r\n${whole ? `content-length: ${b.length}\r\n\r\n` : `transfer-encoding: chunked\r\n\r\n${m.length.toString(16)}\r\n`}`);
        k.write(whole ? b : Buffer.concat([m, Buffer.from('\r\n')]));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const host = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      proxy.setRules([rule({ kind: 'breakpoint', phase })]);
      const big = frame(Buffer.alloc(size, 2));
      const body = second ? Buffer.concat([frame(Buffer.from('x')), big]) : big;
      const q = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://${host}/t.Web/M`, headers: { host, 'content-type': 'application/grpc-web', 'content-length': body.length }, agent: false });
      q.on('error', () => undefined);
      q.end(body);
      for (let i = 0; i < 100 && !internals().paused.size; i++) await sleep(20);
      expect(internals().paused.size).toBe(1);
      await sleep(200); // the rest of the request fills every buffer on its way
      q.destroy();
      for (let i = 0; i < 100 && (internals().paused.size || internals().grpcHeld); i++) await sleep(20);
      expect(internals().paused.size).toBe(0);
      expect(internals().grpcHeld).toBe(0);
      expect(proxy.getExchanges().at(-1)).toMatchObject({ state: 'aborted' });
    } finally {
      server.close();
    }
  }

  it('a held answer, more to come: the request is read ahead', () => leave('response', 3_000_000, false));
  it('a held, complete answer: a request over the read-ahead is read and dropped', () => leave('response', 12_000_000, true));
  it('a held request message with more behind it', () => leave('request', 3_000_000, true, true));

  it('nothing of a request is lost when the held answer goes on', async () => {
    let got = 0;
    const server = http.createServer((q, r) => {
      r.writeHead(200, { 'content-type': 'application/grpc-web' });
      r.write(frame(Buffer.from('m0')));
      setTimeout(() => q.on('data', (c: Buffer) => (got += c.length)).on('end', () => r.end(trailer)), 300);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const host = `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      proxy.setRules([rule({ kind: 'breakpoint', phase: 'response' })]);
      proxy.on('exchange', (e) => e.state === 'paused-response' && setTimeout(() => proxy.resume(e.id), 100));
      const body = frame(Buffer.alloc(12_000_000, 2));
      const q = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://${host}/t.Web/M`, headers: { host, 'content-type': 'application/grpc-web', 'content-length': body.length }, agent: false });
      q.end(body);
      const [res] = (await once(q, 'response')) as [http.IncomingMessage];
      res.resume();
      await once(res, 'end');
      expect(got).toBe(body.length);
      expect(internals().grpcHeld).toBe(0);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('a message in tiny pieces takes about its own size', () => {
  /** Buffers alive in the collectors: what `add` keeps, by blocks. */
  const blocksOf = (x: object) => ((x as { parts: ByteList }).parts as unknown as { blocks: Buffer[] }).blocks.length;
  const options: GrpcTransformOptions = { cap: () => 4 * 1024 * 1024, reserve: () => true, release: () => undefined, onMessage: () => ({ kind: 'forward' }), onOversize: () => undefined };
  const N = 200_000;
  const head = frame(Buffer.alloc(N)).subarray(0, 5);

  it('ByteList keeps the bytes and their order, whatever the pieces', () => {
    const l = new ByteList();
    const all: Buffer[] = [];
    for (let i = 0; i < 3000; i++) {
      const b = Buffer.alloc(i % 97 === 0 ? 20_000 : i % 11, i);
      all.push(b);
      l.add(b);
    }
    expect(l.length).toBe(Buffer.concat(all).length);
    expect(l.join().equals(Buffer.concat(all))).toBe(true);
    expect(l.length).toBe(0);
    expect(l.join().length).toBe(0);
  });

  it('hooked: padded base64 segments, and one-byte chunks (binary and native)', async () => {
    const problems: string[] = [];
    const text = new GrpcWebTransform('text', options, { onProblem: (w) => problems.push(w) });
    text.write([...head].map((b) => Buffer.from([b]).toString('base64')).join(''));
    for (let i = 0; i < N - 1; i += 1000) await new Promise((r) => text.write('QQ=='.repeat(Math.min(1000, N - 1 - i)), r));
    expect(blocksOf(text)).toBeLessThan(100);
    const got: Buffer[] = [];
    text.on('data', (c: Buffer) => got.push(c));
    text.end('QQ==');
    await once(text, 'end');
    expect(problems).toEqual([]);
    expect(Buffer.from(Buffer.concat(got).toString(), 'base64').equals(Buffer.concat([head, Buffer.alloc(N, 'A')]))).toBe(true);

    for (const t of [new GrpcMessageTransform(options), new GrpcWebTransform('binary', options, { onProblem: () => undefined })]) {
      t.write(head);
      const one = Buffer.alloc(1);
      for (let i = 0; i < 20_000; i++) t.write(one);
      await new Promise((r) => t.write(one, r));
      expect(blocksOf(t)).toBeLessThan(100);
      t.destroy();
    }
  });

  it('passive readers', () => {
    const one = Buffer.alloc(1);
    const native = new GrpcMessageParser(() => undefined);
    native.push(head);
    for (let i = 0; i < 60_000; i++) native.push(one);
    expect(blocksOf(native)).toBeLessThan(100);
    const sizes: number[] = [];
    const rec = new GrpcWebRecorder('text', { onMessage: (_d, m) => sizes.push(m.size, m.kept.length), onTrailers: () => undefined, onProblem: () => undefined, compressedKeep: 256 * 1024 });
    rec.requestData(Buffer.from(head.toString('base64')));
    for (let i = 0; i < N; i += 1000) rec.requestData(Buffer.from('QQ=='.repeat(1000)));
    rec.requestEnd();
    expect(sizes).toEqual([N, 64 * 1024]);
  });
});
