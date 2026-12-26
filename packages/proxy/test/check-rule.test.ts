// CONTRACTS §26.9: the resilience check's rule (setCheckRule), what its answers say to HTTP caches, and abort(id) of a mock
// that waits out its delayMs. Real sockets: HTTP, HTTPS and HTTP/2 clients → the proxy → a server whose answers are cacheable.
import { once } from 'events';
import * as http from 'http';
import * as http2 from 'http2';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';
import type { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, InterceptProxy, Rule, RuleAction } from '../src';
import { neverCached } from '../src/check-rule';
import { adoptAsLanSocket, fromLanDevice, LAN_USERNAME, lanIPv4Addresses, lanTesting } from '../src/lan';
import { TEST_INTERNALS } from '../src/intercept-proxy';
import { grpcCall, h2cSession, startGrpcServer } from './grpc-helpers';
import { nextExchange, selfSignedCert, sleep, startProxy } from './helpers';
import { budget } from './timing';

const REAL = '{"id":1,"name":"real"}';
const LAN_IP = lanIPv4Addresses()[0];

let plain: http.Server;
let secure: https.Server;
let wss: WebSocketServer;
let httpUrl: string;
let httpsUrl: string;
let lanServer: http.Server | undefined;
let lanUrl = '';
let hits: string[] = [];
let proxy: InterceptProxy;

const serve: http.RequestListener = (req, res) => {
  hits.push(`${req.method} ${req.url}`);
  if (req.method === 'OPTIONS') return void res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'x-from': 'server' }).end();
  if (req.headers['if-none-match']) return void res.writeHead(304, { etag: '"v1"', 'cache-control': 'max-age=3600' }).end();
  res
    .writeHead(200, {
      'content-type': 'application/json',
      'Cache-Control': 'public, max-age=3600',
      ETag: '"v1"',
      'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
      Expires: 'Wed, 01 Jan 2035 00:00:00 GMT',
      Age: '7',
      'x-up': '1',
    })
    .end(REAL);
};

beforeAll(async () => {
  plain = http.createServer(serve);
  wss = new WebSocketServer({ server: plain });
  wss.on('connection', (ws) => ws.on('message', (d) => ws.send(String(d))));
  secure = https.createServer(await selfSignedCert(), serve);
  plain.listen(0, '127.0.0.1');
  secure.listen(0, '127.0.0.1');
  await Promise.all([once(plain, 'listening'), once(secure, 'listening')]);
  httpUrl = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
  httpsUrl = `https://127.0.0.1:${(secure.address() as AddressInfo).port}`;
  if (LAN_IP) {
    lanServer = http.createServer(serve);
    lanServer.listen(0, LAN_IP);
    await once(lanServer, 'listening');
    lanUrl = `http://${LAN_IP}:${(lanServer.address() as AddressInfo).port}`;
  }
});
afterAll(async () => {
  for (const c of wss.clients) c.terminate();
  for (const s of [plain, secure, lanServer]) {
    s?.closeAllConnections();
    if (s) await new Promise((r) => s.close(r));
  }
});
beforeEach(async () => {
  hits = [];
  proxy = await startProxy();
});
afterEach(async () => {
  await proxy.stop();
});

type Via = 'http' | 'https' | 'http2';
const VIAS: Via[] = ['http', 'https', 'http2'];
const urlOf = (via: Via, path: string) => `${via === 'http' ? httpUrl : httpsUrl}${path}`;

interface Got {
  status?: number;
  headers: Record<string, unknown>;
  text: string;
  /** The connection (HTTP/2: the stream) ended without an answer. */
  closed?: string;
}

/** A CONNECT tunnel through the proxy, TLS inside. */
async function tunnel(alpn: string[]): Promise<tls.TLSSocket> {
  const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: new URL(httpsUrl).host, agent: false }).end();
  const [, socket] = (await once(connect, 'connect')) as [unknown, net.Socket];
  const t = tls.connect({ socket, servername: 'localhost', rejectUnauthorized: false, ALPNProtocols: alpn });
  t.on('error', () => undefined);
  await once(t, 'secureConnect');
  return t;
}

/** One GET of the app. Never rejects: a closed connection is a result here. */
async function get(via: Via, path: string, headers: Record<string, string> = {}, o: { method?: string; body?: string } = {}): Promise<Got> {
  const url = new URL(urlOf(via, path));
  if (via === 'http2') {
    const t = await tunnel(['h2']);
    expect(t.alpnProtocol).toBe('h2');
    const session = http2.connect(url.origin, { createConnection: () => t });
    session.on('error', () => undefined);
    const s = session.request({ ':method': o.method ?? 'GET', ':path': path, ...headers });
    const got = await new Promise<Got>((resolve) => {
      let head: Record<string, unknown> = {};
      let text = '';
      s.on('response', (h) => (head = h));
      s.on('data', (c: Buffer) => (text += c));
      s.on('error', () => undefined);
      s.on('close', () => resolve(head[':status'] ? { status: Number(head[':status']), headers: head, text } : { headers: {}, text, closed: `rst ${s.rstCode}` }));
      s.end(o.body);
    });
    session.destroy();
    return got;
  }
  const req =
    via === 'http'
      ? http.request({ host: '127.0.0.1', port: proxy.port, method: o.method, path: url.href, headers: { host: url.host, ...headers }, agent: false })
      : await tunnel(['http/1.1']).then((t) => http.request({ method: o.method, path, headers: { host: url.host, ...headers }, createConnection: () => t }));
  return new Promise<Got>((resolve) => {
    req.on('error', (e: NodeJS.ErrnoException) => resolve({ headers: {}, text: '', closed: e.code ?? e.message }));
    req.on('response', (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('error', () => undefined);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.end(o.body);
  });
}

const rule = (id: string, action: RuleAction, more: Partial<Rule> = {}): Rule => ({ id, enabled: true, match: { method: 'GET', url: '*/user*' }, action, ...more });
const BAD: RuleAction = { kind: 'mock', status: 500, headers: { 'content-type': 'application/json' }, body: '{"error":"check"}' };
const NULLS: RuleAction = { kind: 'mutate', ops: [{ path: '$[*]', op: 'null' }] };
const bad = (more: Partial<Rule> = {}) => rule('check', BAD, more);

async function until<T>(what: string, fn: () => T | undefined | false): Promise<T> {
  const end = Date.now() + budget(5000);
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}
const find = (id: string, state: Exchange['state']) => proxy.getExchanges().find((e) => e.matchedRuleId === id && e.state === state);
const ruleEvents = () => {
  const seen: unknown[][] = [];
  proxy.on('rule-hit', (...a) => seen.push(['hit', ...a]));
  proxy.on('rule-spent', (...a) => seen.push(['spent', ...a]));
  return seen;
};

describe('setCheckRule', () => {
  it.each(VIAS)("%s: goes before the user's rules, counts its own times, and leaves the user's rule as it was", async (via) => {
    const events = ruleEvents();
    proxy.setRules([rule('mine', { kind: 'mock', status: 200, body: 'mine' }, { times: 2 })]);
    proxy.setCheckRule(bad({ times: 1 }));
    expect(await get(via, '/user')).toMatchObject({ status: 500, text: '{"error":"check"}' });
    expect(await until('recorded', () => find('check', 'mocked'))).toMatchObject({ status: 500, url: urlOf(via, '/user') });
    await sleep(10); // events are emitted on the next tick
    expect(events).toEqual([]); // no hit of either rule

    // used up: the user's rule answers, with both of its uses left
    expect(await get(via, '/user')).toMatchObject({ status: 200, text: 'mine' });
    proxy.setCheckRule(undefined);
    expect(await get(via, '/user')).toMatchObject({ status: 200, text: 'mine' });
    await sleep(10);
    expect(events).toEqual([['hit', 'mine', 1], ['spent', 'mine', 'times'], ['hit', 'mine', 2]]);
    expect(await get(via, '/user')).toMatchObject({ status: 200, text: REAL });
    expect(hits).toEqual(['GET /user']);
  });

  it("removing it counts at once for the next request, the user's cacheable mock is byte for byte the one from before", async () => {
    const mine: RuleAction = { kind: 'mock', status: 200, headers: { 'content-type': 'text/plain', 'cache-control': 'max-age=60', etag: '"m"' }, body: 'mine' };
    proxy.setRules([rule('mine', mine)]);
    const { date: _d, ...before } = (await get('http', '/user')).headers;
    proxy.setCheckRule(bad());
    expect((await get('http', '/user')).status).toBe(500);
    expect((await get('http', '/user')).status).toBe(500); // no `times`: every request
    proxy.setCheckRule(undefined);
    const after = await get('http', '/user');
    const { date: _e, ...headers } = after.headers;
    expect(after).toMatchObject({ status: 200, text: 'mine' });
    expect(headers).toEqual(before);
    expect(headers).toMatchObject({ 'cache-control': 'max-age=60', etag: '"m"' });
  });

  it('a request it already answers goes on when it is removed, also from inside the exchange event', async () => {
    proxy.on('exchange', (e) => {
      if (e.matchedRuleId === 'check') proxy.setCheckRule(undefined); // as the check does
    });
    proxy.setCheckRule(rule('check', { ...BAD, delayMs: 50 } as RuleAction));
    expect((await get('http', '/user')).status).toBe(500);
    expect((await get('http', '/user')).text).toBe(REAL);

    proxy.setCheckRule(rule('check', NULLS));
    expect((await get('https', '/user')).text).toBe('{"id":null,"name":null}');
    expect((await get('https', '/user')).text).toBe(REAL);
  });

  it('a new rule starts its own count, also with the same id; expiresAt and enabled hold', async () => {
    proxy.setCheckRule(bad({ times: 1 }));
    expect((await get('http', '/user')).status).toBe(500);
    expect((await get('http', '/user')).status).toBe(200);
    proxy.setCheckRule(bad({ times: 1 }));
    expect((await get('http', '/user')).status).toBe(500);
    proxy.setCheckRule(bad({ expiresAt: Date.now() - 1 }));
    expect((await get('http', '/user')).status).toBe(200);
    proxy.setCheckRule(bad({ enabled: false }));
    expect((await get('http', '/user')).status).toBe(200);
  });

  it('is not one of the rules: setRules keeps it, refusedRules and events do not know it', async () => {
    proxy.setCheckRule(bad());
    proxy.setRules([]);
    expect(proxy.refusedRules).toEqual([]);
    expect((await get('http', '/user')).status).toBe(500);
    expect((await get('http', '/other')).status).toBe(200); // only what it matches
  });

  it('goes before a replay too, which answers again afterwards', async () => {
    proxy.setReplay([{ method: 'GET', url: `${httpUrl}/user`, status: 200, headers: { 'content-type': 'text/plain' }, body: { text: 'recorded', encoding: 'utf8' } }] as never, { name: 'r', fallback: 'fail' });
    proxy.setCheckRule(bad({ times: 1 }));
    expect((await get('http', '/user')).status).toBe(500);
    expect((await get('http', '/user')).text).toBe('recorded');
    expect(hits).toEqual([]);
  });

  it('one GraphQL operation: from the URL, and from a body it has to wait for', async () => {
    const query = (name: string) => `query ${name} { user { id } }`;
    const gql = (via: Via, name: string) =>
      get(via, '/user', { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify({ query: query(name) }))) }, { method: 'POST', body: JSON.stringify({ query: query(name) }) });
    proxy.setRules([rule('mine', { kind: 'mock', status: 200, body: 'mine' }, { match: { method: 'POST', url: '*/user*' } })]);
    proxy.setCheckRule(rule('check', BAD, { match: { url: '*/user*', graphqlOperation: 'Me' }, times: 2 }));
    expect((await get('http', `/user?query=${encodeURIComponent(query('Other'))}`)).status).toBe(200);
    expect((await get('http', `/user?query=${encodeURIComponent(query('Me'))}`)).status).toBe(500);
    expect((await gql('https', 'Other')).text).toBe('mine');
    const answered = await gql('https', 'Me');
    expect(answered.status).toBe(500);
    expect(answered.headers['cache-control']).toBe('no-store');
    expect((await gql('https', 'Me')).text).toBe('mine'); // both uses gone

    // changed: needs the response hook, which only a deferred request asks for
    proxy.setRules([]);
    proxy.setCheckRule(rule('check', NULLS, { match: { url: '*/user*', graphqlOperation: 'Me' } }));
    expect((await gql('http', 'Me')).text).toBe('{"id":null,"name":null}');
    expect((await gql('http', 'Other')).text).toBe(REAL);
  });

  it('stopping the proxy drops it, and a stopped proxy takes none', async () => {
    proxy.setCheckRule(bad());
    await proxy.stop();
    await proxy.start();
    expect((await get('http', '/user')).status).toBe(200);
    await proxy.stop();
    expect(() => proxy.setCheckRule(bad())).toThrow(/not running/);
    expect(() => proxy.setCheckRule(undefined)).not.toThrow();
  });

  it('refuses what the check has no use for, and then has no rule at all', async () => {
    const no: [RuleAction, RegExp][] = [
      [{ kind: 'breakpoint', phase: 'request' }, /only mock, mutate and fault/],
      [{ kind: 'block' }, /only mock, mutate and fault/],
      [{ kind: 'fault', fault: 'truncate' }, /only mock, mutate and fault/],
      [{ kind: 'mock', status: 101, body: '' }, /1xx/],
      [{ kind: 'mock', status: 200, headers: { 'x-a': 'a\r\nb' }, body: '' }, /can't send/],
    ];
    for (const [action, why] of no) {
      proxy.setCheckRule(bad());
      expect(() => proxy.setCheckRule(rule('check', action))).toThrow(why);
      expect((await get('http', '/user')).status).toBe(200);
    }
    expect(() => proxy.setCheckRule(bad({ match: { url: '/(/' } }))).toThrow(/URL pattern/);
    expect(() => proxy.setCheckRule({ id: 'check' } as never)).toThrow(/Invalid check rule/);
  });
});

describe('a rule that changes the real answer gives way to the rules of the user', () => {
  const NULLED = '{"id":null,"name":null}';
  const theirs: [string, RuleAction, number | undefined][] = [
    ['block', { kind: 'block' }, 403],
    ['mock', { kind: 'mock', status: 200, body: 'mine' }, 200],
    ['reset', { kind: 'fault', fault: 'reset' }, undefined],
  ];
  it.each(theirs)('%s: the request takes it, no server is asked, the check keeps its use', async (_name, action, status) => {
    proxy.setCheckRule(rule('check', NULLS, { times: 1 }));
    // one that paces, one that is off and one for another address are no reason
    const others = [rule('slow', { kind: 'throttle', latencyMs: 1 }), rule('off', { kind: 'block' }, { enabled: false }), rule('else', { kind: 'block' }, { match: { url: '*/other' } })];
    proxy.setRules([rule('mine', action, { times: 1 }), ...others]);
    expect((await get('https', '/user')).status).toBe(status);
    expect(hits).toEqual([]);
    await until('recorded', () => proxy.getExchanges().some((e) => e.matchedRuleId === 'mine' && e.state !== 'pending'));
    expect((await get('http', '/user')).text).toBe(NULLED); // theirs is spent
    expect((await get('http', '/user')).text).toBe(REAL);
  });

  it('mapRemote: only the server the user chose is asked', async () => {
    proxy.setCheckRule(rule('check', NULLS));
    proxy.setRules([rule('map', { kind: 'mapRemote', to: `${httpsUrl}/staging` })]);
    expect((await get('http', '/user')).text).toBe(REAL);
    expect(hits).toEqual(['GET /staging/user']);
  });

  it('answers made here still come first: they ask no server', async () => {
    proxy.setRules([rule('mine', { kind: 'block' })]);
    proxy.setCheckRule(bad());
    expect((await get('http', '/user')).status).toBe(500);
    proxy.setCheckRule(rule('check', { kind: 'fault', fault: 'dns' }));
    expect((await get('http', '/user')).closed).toBeDefined();
  });

  it('a rule for one GraphQL operation: decided from the URL, or once the body is there', async () => {
    const body = (name: string) => JSON.stringify({ query: `query ${name} { a }` });
    const post = (name: string) => get('http', '/user', { 'content-type': 'application/json', 'content-length': String(body(name).length) }, { method: 'POST', body: body(name) });
    proxy.setRules([rule('mine', { kind: 'block' }, { match: { url: '*/user*', graphqlOperation: 'Me' } })]);
    proxy.setCheckRule(rule('check', NULLS, { match: { url: '*/user*' } }));
    expect((await post('Me')).status).toBe(403);
    expect((await get('http', `/user?query=${encodeURIComponent('query Me { a }')}`)).status).toBe(403);
    expect(hits).toEqual([]);
    expect((await post('Other')).text).toBe(NULLED);
    expect((await get('http', '/user')).text).toBe(NULLED);
  });
});

describe("only the app's own traffic", () => {
  it('not send(): the editor and agents get the real answer and use nothing up', async () => {
    proxy.setCheckRule(bad({ times: 1 }));
    for (const initiator of ['editor', 'agent'] as const) {
      const done = nextExchange(proxy, (e) => e.initiator === initiator && e.state === 'completed');
      await proxy.send({ method: 'GET', url: `${httpUrl}/user`, initiator, ...(initiator === 'editor' ? { resentFrom: 'x' } : {}) });
      const e = await done;
      expect(e.status).toBe(200);
      expect(e.matchedRuleId).toBeUndefined();
    }
    expect((await get('http', '/user')).status).toBe(500);
  });

  it("not the browser's own requests in a web session", async () => {
    proxy.setWebSessionActive(true);
    proxy.setRules([rule('google', { kind: 'mock', status: 200, body: 'theirs' }, { match: { url: '*' } })]);
    proxy.setCheckRule(rule('check', BAD, { match: { url: '*' }, times: 1 }));
    const ask = async (headers: Record<string, string>) => {
      const url = 'http://update.googleapis.com/user';
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: url, headers: { host: 'update.googleapis.com', ...headers }, agent: false }).end();
      const [res] = (await once(req, 'response')) as [http.IncomingMessage];
      res.resume();
      return res.statusCode;
    };
    expect(await ask({ 'sec-fetch-site': 'none' })).toBe(200);
    expect(proxy.getExchanges().at(-1)).toMatchObject({ browserInternal: true, matchedRuleId: 'google' });
    expect(await ask({ origin: 'http://localhost:5000' })).toBe(500); // the app's page
  });

  it('with an app: not for requests known to be from another one (CONTRACTS §27.2)', async () => {
    const trace = async (id: string, app?: object) => {
      const body = JSON.stringify({ ...(app ? { app } : {}), traces: [{ id, stack: '#0      f (package:a/a.dart:1:1)' }] });
      const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: 'http://trace.flutter-intercept.invalid/v1/traces', headers: { host: 'trace.flutter-intercept.invalid' }, agent: false }).end(body);
      const [res] = (await once(req, 'response')) as [http.IncomingMessage];
      expect(res.statusCode).toBe(204);
      res.resume();
    };
    await trace('phone1-1', { os: 'android', pid: 7 });
    await trace('emul1a-1', { os: 'android', pid: 8 });
    await trace('older1-1');
    const status = async (id?: string, via: Via = 'http') => (await get(via, '/user', id ? { 'x-fi-id': id } : {})).status;
    proxy.setCheckRule(bad({ times: 5 }), { app: 'android:7' });
    expect(await status('emul1a-2')).toBe(200); // the other app: the real answer, and no `times` used
    expect(await status('emul1a-3', 'https')).toBe(200);
    expect(proxy.getExchanges().at(-1)!.matchedRuleId).toBeUndefined();
    expect(await status('phone1-2')).toBe(500);
    expect(await status('phone1-3', 'http2')).toBe(500);
    expect(await status('older1-2')).toBe(500); // nobody knows whose it is
    expect(await status('unheard-1')).toBe(500);
    expect(await status()).toBe(500);
    expect(await status('phone1-4')).toBe(200); // used up
    proxy.setCheckRule(bad());
    expect(await status('emul1a-4')).toBe(500); // no app asked for: as before
    for (const app of ['', 'android', 'Android:7', 'android:07', 'android:7 ', 5, {}]) {
      expect(() => proxy.setCheckRule(bad(), { app: app as string })).toThrow(/its app is not of the form/);
      expect(await status('phone1-5')).toBe(200); // no rule then
    }
  });

  it('not a CORS preflight, which the server answers as before', async () => {
    proxy.setCheckRule(rule('check', BAD, { match: { url: '*' }, times: 1 }));
    const origin = 'http://localhost:5000';
    const pre = await get('http', '/user', { origin, 'access-control-request-method': 'GET' }, { method: 'OPTIONS' });
    expect(pre).toMatchObject({ status: 204, headers: { 'x-from': 'server' } });
    const res = await get('http', '/user', { origin });
    expect(res).toMatchObject({ status: 500, headers: { 'access-control-allow-origin': origin, 'cache-control': 'no-store' } });
  });

  it('not a WebSocket upgrade', async () => {
    proxy.setCheckRule(rule('check', { kind: 'fault', fault: 'reset' }, { match: { url: '*' } }));
    const ws = new WebSocket(`${httpUrl.replace('http', 'ws')}/live`, { createConnection: () => net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
    await once(ws, 'open');
    ws.send('hello');
    expect(String((await once(ws, 'message'))[0])).toBe('hello');
    ws.terminate();
  });

  it.skipIf(!LAN_IP)('over the LAN: the device in use (the pinned peer) and nobody else', async () => {
    const token = 'T'.repeat(43);
    lanTesting.allowTarget = (ip) => ip === LAN_IP;
    let from = '192.0.2.10';
    lanTesting.peerOf = () => from;
    try {
      const { port } = await proxy.openLan({ host: LAN_IP!, token });
      const authorization = `Basic ${Buffer.from(`${LAN_USERNAME}:${token}`).toString('base64')}`;
      const ask = async () => {
        const req = http.request({ host: LAN_IP, port, path: `${lanUrl}/user`, headers: { host: new URL(lanUrl).host, 'proxy-authorization': authorization }, agent: false }).end();
        const [res] = (await once(req, 'response')) as [http.IncomingMessage];
        res.resume();
        return res.statusCode;
      };
      expect(await ask()).toBe(200);
      expect(proxy.lanPeer).toBe('192.0.2.10');
      proxy.setCheckRule(bad({ times: 1 }));
      from = '192.0.2.11';
      expect(await ask()).toBe(407);
      from = '192.0.2.10';
      expect(await ask()).toBe(500); // still unused
      expect(proxy.getExchanges().at(-1)).toMatchObject({ viaLan: true, matchedRuleId: 'check' });

      // the proxy's own resends carry a gate but are no device
      const gate = proxy[TEST_INTERNALS]().lanGate!;
      const resend = new net.Socket();
      expect(fromLanDevice(resend, gate)).toBeUndefined();
      adoptAsLanSocket(resend, gate);
      expect(fromLanDevice(resend, gate)).toBe(false);
    } finally {
      delete lanTesting.allowTarget;
      delete lanTesting.peerOf;
    }
  });
});

describe('answers of the check are never cached', () => {
  const GONE = ['etag', 'last-modified', 'expires', 'age'];
  const cacheable: RuleAction = {
    kind: 'mock',
    status: 200,
    headers: { 'content-type': 'application/json', 'CACHE-CONTROL': 'max-age=60', ETag: '"m"', 'Last-Modified': 'x', expires: 'y', AGE: '1', 'x-keep': 'k' },
    body: '[]',
  };

  it.each(VIAS.flatMap((via) => [[via, 'made up', cacheable, '[]', 'x-keep', 'k'] as const, [via, 'changed', NULLS, '{"id":null,"name":null}', 'x-up', '1'] as const]))(
    '%s, %s: no-store, no validators; on the wire and in the record',
    async (via, _what, action, body, kept, value) => {
      const { status, headers, text } = await (proxy.setCheckRule(rule('check', action)), get(via, '/user'));
      expect({ status, text }).toEqual({ status: 200, text: body });
      const e = await until('recorded', () => find('check', action.kind === 'mock' ? 'mocked' : 'completed'));
      const recorded = Object.fromEntries(Object.entries(e.responseHeaders!).map(([k, v]) => [k.toLowerCase(), v]));
      for (const h of [headers, recorded]) {
        expect(h['cache-control']).toBe('no-store');
        expect(h[kept]).toBe(value);
        for (const k of GONE) expect(h).not.toHaveProperty(k);
      }

      // the same action as a rule of the user changes none of them
      proxy.setCheckRule(undefined);
      proxy.setRules([rule('mine', action)]);
      const mine = await get(via, '/user');
      expect(mine.text).toBe(body);
      expect(mine.headers['cache-control']).toMatch(/max-age/);
      for (const k of GONE) expect(mine.headers).toHaveProperty(k);
    },
  );

  it('an answer it could not change is the real one, with its own headers', async () => {
    proxy.setCheckRule(rule('check', NULLS));
    const res = await get('http', '/user', { 'if-none-match': '"v1"' });
    expect(res).toMatchObject({ status: 304, headers: { etag: '"v1"', 'cache-control': 'max-age=3600' } });
  });

  it('neverCached: every spelling, once', () => {
    const h: Record<string, string | string[]> = { 'Cache-Control': 'a', 'cache-control': 'b', ETAG: 'c', etag: 'd', vary: 'v' };
    neverCached(h);
    expect(h).toEqual({ 'cache-control': 'no-store', vary: 'v' });
  });
});

describe('abort(id) of a mock that waits out its delayMs', () => {
  /** An unusual number, to find the mock's own timer among all others. */
  const DELAY = 34_567;
  let made: NodeJS.Timeout[] = [];
  let cleared: unknown[] = [];
  beforeEach(() => {
    made = [];
    cleared = [];
    const set = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => {
      const t = set(fn, ms, ...a);
      if (ms === DELAY) made.push(t);
      return t;
    }) as never);
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((t: NodeJS.Timeout) => {
      cleared.push(t);
      clear(t);
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const noTimerLeft = () => {
    expect(made).toHaveLength(1);
    expect(cleared).toContain(made[0]);
  };
  const slow = { ...BAD, delayMs: DELAY } as RuleAction;

  it.each(VIAS.flatMap((via) => [[via, 'the check'] as const, [via, 'a rule'] as const]))('%s, %s: the app sees a closed connection, state aborted', async (via, whose) => {
    if (whose === 'the check') proxy.setCheckRule(rule('m', slow));
    else proxy.setRules([rule('m', slow)]);
    const events: string[] = [];
    proxy.on('exchange', (e) => events.push(e.state));
    const answer = get(via, '/user');
    const { id } = await until('waiting', () => find('m', 'pending'));
    proxy.setCheckRule(undefined); // it is answering already: not over with its rule
    await sleep(20);
    expect(proxy.getExchange(id)?.state).toBe('pending');
    proxy.abort(id);
    const got = await answer;
    expect(got.status).toBeUndefined();
    expect(got.closed).toBe(via === 'http2' ? `rst ${http2.constants.NGHTTP2_INTERNAL_ERROR}` : 'ECONNRESET');
    noTimerLeft();
    const e = proxy.getExchange(id)!;
    expect(e.state).toBe('aborted');
    expect(e.status).toBeUndefined();
    expect(e.durationMs).toBeLessThan(budget(5000));
    expect(e.timings?.delayMs).toBeLessThanOrEqual(e.durationMs! + 1);
    await sleep(20);
    proxy.abort(id); // over: nothing happens
    expect(proxy.getExchange(id)?.state).toBe('aborted');
    expect(events).toEqual(['pending', 'aborted']); // nothing follows the end
    expect(hits).toEqual([]);
  });

  it('a sequence step, a stateful mock and its example', async () => {
    proxy.setHandler('slow', () => ({ status: 200, body: 'x', delayMs: DELAY }));
    const actions: RuleAction[] = [
      { kind: 'sequence', steps: [{ action: slow as never }], after: 'last' } as never,
      { kind: 'handler', handlerId: 'slow' },
      { kind: 'handler', handlerId: 'none', fallback: slow as never },
    ];
    for (const [i, action] of actions.entries()) {
      made = [];
      proxy.setRules([rule(`m${i}`, action)]);
      const answer = get('http', '/user');
      const { id } = await until('waiting', () => made.length === 1 && find(`m${i}`, 'pending'));
      proxy.abort(id);
      expect((await answer).closed).toBe('ECONNRESET');
      expect(proxy.getExchange(id)?.state).toBe('aborted');
      noTimerLeft();
    }
  });

  it('a gRPC-Web mock', async () => {
    proxy.setRules([rule('w', { kind: 'grpcMock', messages: ['AQI='], delayMs: DELAY }, { match: { url: '*/t.Echo/Unary' } })]);
    const answer = get('http', '/t.Echo/Unary', { 'content-type': 'application/grpc-web+proto', 'content-length': '5' }, { method: 'POST', body: '\0\0\0\0\0' });
    const { id } = await until('waiting', () => made.length === 1 && find('w', 'pending'));
    proxy.abort(id);
    expect((await answer).closed).toBe('ECONNRESET');
    expect(proxy.getExchange(id)?.state).toBe('aborted');
    noTimerLeft();
  });

  it('a gRPC mock: the call is cancelled', async () => {
    const up = await startGrpcServer();
    const session = await h2cSession(proxy.port, `127.0.0.1:${up.port}`);
    try {
      proxy.setRules([rule('g', { kind: 'grpcMock', messages: ['AQI='], delayMs: DELAY }, { match: { url: '*/t.Echo/Unary' } })]);
      const call = grpcCall(session, '/t.Echo/Unary', ['q']).catch((e) => e);
      const { id } = await until('waiting', () => made.length === 1 && find('g', 'pending'));
      proxy.abort(id);
      await call;
      expect(proxy.getExchange(id)).toMatchObject({ state: 'aborted', error: 'Aborted before the mock answered.' });
      noTimerLeft();
      expect(up.events.filter((e) => e.startsWith('call'))).toEqual([]);
    } finally {
      session.destroy();
      await up.close();
    }
  });

  it('the app leaves first, or the proxy stops: the timer goes with the exchange', async () => {
    proxy.setRules([rule('m', slow)]);
    const url = `${httpUrl}/user`;
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: url, headers: { host: new URL(url).host }, agent: false });
    req.on('error', () => undefined);
    req.end();
    const { id } = await until('waiting', () => find('m', 'pending'));
    req.destroy();
    await until('the end', () => proxy.getExchange(id)?.state === 'error');
    noTimerLeft();
    proxy.abort(id);
    expect(proxy.getExchange(id)?.state).toBe('error');

    made = [];
    const answer = get('http', '/user');
    const second = await until('waiting', () => find('m', 'pending'));
    await proxy.stop();
    expect((await answer).status).toBeUndefined();
    noTimerLeft();
    expect(proxy.getExchange(second.id)).toMatchObject({ state: 'error', error: 'Proxy stopped' });
  });

  it('without an abort the mock answers after its delay, as before', async () => {
    proxy.setRules([rule('m', { ...BAD, delayMs: 60 } as RuleAction)]);
    expect((await get('http', '/user')).status).toBe(500);
    const e = await until('recorded', () => find('m', 'mocked'));
    expect(e.timings?.delayMs).toBeGreaterThanOrEqual(55);
  });
});
