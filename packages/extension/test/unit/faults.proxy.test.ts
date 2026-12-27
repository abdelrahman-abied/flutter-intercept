// CONTRACTS §26.9 and §28.4, end to end: the runner, the real proxy, a small server and a client in the place of the app. Each test gives the
// client what it promises once, and the server sees exactly the requests it should: nothing but the app's own, unchanged.
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import * as zlib from 'zlib';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateCACertificate } from 'mockttp';
import { InterceptProxy, type Exchange, type Rule } from '@flutter-intercept/proxy';
import type { AppError } from '../../src/errors/types';
import { createFaultRunner, FAULT_CASES, isCheckRuleId, type FaultCase, type FaultRunner } from '../../src/faults';
import { BROKEN_JSON } from '../../src/faults/plan';
import { PROBLEMS, RESEND_MS } from '../../src/faults/runner';
import { TIME_SCALE } from './timing';

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** The runner's own waits, shortened: 3 s → 150 ms. Not the 0.5 s for a resent request: a loaded machine needs them. */
const SPEED = 20 / TIME_SCALE;
// The runner's waits grow with FI_TIME_SCALE, so the limit does too (all eight on two endpoints: 4 s, 9 s with 3). A step that
// hangs doesn't wait for it: `until` gives up first and says where the check is.
vi.setConfig({ testTimeout: 5000 * TIME_SCALE });
const USER = { id: 7, name: 'Mona', address: { city: 'Giza' } };
const ITEMS = { items: [{ id: 1, price: 1.5 }, { id: 2, price: 2 }], total: 2 };

/** "GET /users/7 <body>" and the headers that would show a changed request. */
let hits: string[];
let servers: { http: http.Server; https: https.Server };
let base: { http: string; https: string };
let proxy: InterceptProxy;
let runner: FaultRunner;
let ruleNow: Rule | undefined;
/** Ids the proxy announced as used or used up. */
let announced: string[];
let errors: AppError[];
/** Shortens the 35 s of `timeout` for the client that waits for the answer. */
let timeoutMs: number | undefined;
let cert: Promise<{ key: string; cert: string }> | undefined;

const app: http.RequestListener = (req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    hits.push(`${req.method} ${req.url}${body && ` ${body}`} [${req.headers['x-app'] ?? ''}]`);
    const path = new URL(req.url!, 'http://x').pathname;
    const answer = path.startsWith('/users/') ? { ...USER, id: Number(path.slice(7)) } : path === '/items' ? ITEMS : { ok: true };
    const bytes = Buffer.from(JSON.stringify(answer));
    // gzip like most servers: the change has to go through it
    const cached = { etag: '"v1"', 'last-modified': new Date(0).toUTCString(), 'cache-control': 'max-age=600' };
    if (path === '/items') res.writeHead(200, { ...cached, 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip' }).end(zlib.gzipSync(bytes));
    else res.writeHead(200, { ...cached, 'content-type': 'application/json' }).end(bytes);
  });
};

beforeEach(async () => {
  cert ??= generateCACertificate({ subject: { commonName: 'localhost' } });
  const c = await cert;
  servers = { http: http.createServer(app), https: https.createServer({ key: c.key, cert: c.cert }, app) };
  for (const s of [servers.http, servers.https]) await once(s.listen(0, '127.0.0.1'), 'listening');
  base = { http: `http://127.0.0.1:${(servers.http.address() as AddressInfo).port}`, https: `https://127.0.0.1:${(servers.https.address() as AddressInfo).port}` };
  hits = [];
  errors = [];
  announced = [];
  ruleNow = undefined;
  timeoutMs = undefined;
  proxy = new InterceptProxy({ port: 0, ignoreUpstreamCertErrors: true });
  await proxy.start();
  runner = createFaultRunner({
    exchanges: () => proxy.getExchanges(),
    setCheckRule: (r) => {
      ruleNow = r && timeoutMs && r.action.kind === 'mock' && r.action.delayMs ? { ...r, action: { ...r.action, delayMs: timeoutMs } } : r;
      proxy.setCheckRule(ruleNow);
    },
    errors: () => errors,
    release: (id) => proxy.abort(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms <= RESEND_MS ? ms : ms / SPEED),
    clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
  });
  proxy.on('exchange', (e: Exchange) => runner.onExchange(e));
  proxy.on('rule-hit', (id) => announced.push(id));
  proxy.on('rule-spent', (id) => announced.push(id));
});

afterEach(async () => {
  runner.dispose();
  expect(ruleNow).toBeUndefined();
  expect(announced.filter(isCheckRuleId)).toEqual([]);
  await proxy.stop();
  for (const s of [servers.http, servers.https]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/** One request of the app. Rejects when the connection ends without an answer. */
async function call(url: string, o: { method?: string; body?: string; giveUpAfter?: number } = {}): Promise<Answer> {
  const u = new URL(url);
  const method = o.method ?? 'GET';
  const headers = { host: u.host, 'x-app': 'yes', ...(o.body ? { 'content-length': Buffer.byteLength(o.body) } : {}) };
  let req: http.ClientRequest;
  if (u.protocol === 'http:') req = http.request({ host: '127.0.0.1', port: proxy.port, method, path: url, headers, agent: false });
  else {
    const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: u.host, agent: false });
    connect.end();
    const [, socket] = (await once(connect, 'connect')) as [http.IncomingMessage, import('net').Socket];
    req = http.request({ method, path: u.pathname + u.search, headers, createConnection: () => tls.connect({ socket, rejectUnauthorized: false }) });
  }
  return new Promise((resolve, reject) => {
    const t = o.giveUpAfter && setTimeout(() => req.destroy(new Error('the app gave up')), o.giveUpAfter);
    req.on('error', (e) => {
      if (t) clearTimeout(t);
      reject(e);
    });
    req.on('response', (res) => {
      if (t) clearTimeout(t);
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: String(res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw) });
      });
    });
    req.end(o.body);
  });
}

async function until(what: () => boolean): Promise<void> {
  const end = Date.now() + 3000 * TIME_SCALE;
  while (!what()) {
    if (Date.now() > end) throw new Error(`waited too long: ${JSON.stringify(runner.run())}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** The proxy records an answer a moment after the app has it. */
async function keyOf(route: string): Promise<string> {
  await until(() => runner.candidates().some((c) => c.route === route));
  return runner.candidates().find((c) => c.route === route)!.key;
}
const result = (c: FaultCase, i = 0) => runner.run()!.endpoints[i].cases[c]!;
const over = () => until(() => runner.run()!.state !== 'running');
/** No cache of the app may keep a bad answer. */
const uncached = (a: Answer) => {
  expect(a.headers['cache-control']).toBe('no-store');
  expect([a.headers.etag, a.headers['last-modified']]).toEqual([undefined, undefined]);
  return a;
};
const real = (id: number) => JSON.stringify({ ...USER, id });

/** What the app gets in each test. */
const expected: Record<FaultCase, (get: (o?: { giveUpAfter?: number }) => Promise<Answer>) => Promise<void>> = {
  'error-500': async (get) => {
    const a = uncached(await get());
    expect(a).toMatchObject({ status: 500, headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(a.text)).toMatchObject({ error: 'Internal Server Error' });
  },
  unauthorized: async (get) => expect(uncached(await get())).toMatchObject({ status: 401, headers: { 'www-authenticate': 'Bearer' } }),
  timeout: async (get) => {
    const t0 = Date.now();
    await expect(get({ giveUpAfter: 300 })).rejects.toThrow('the app gave up'); // no answer, no closed connection before that
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
  },
  offline: async (get) => {
    const t0 = Date.now();
    await expect(get({ giveUpAfter: 5000 * TIME_SCALE })).rejects.toThrow(/socket hang up|ECONNRESET/);
    expect(Date.now() - t0).toBeLessThan(5000 * TIME_SCALE);
  },
  empty: async (get) => expect(uncached(await get())).toMatchObject({ status: 200, text: '{}' }),
  'null-fields': async (get) => {
    const a = uncached(await get());
    expect(a.status).toBe(200);
    expect(JSON.parse(a.text)).toEqual({ id: null, name: null, address: null });
  },
  'wrong-types': async (get) => expect(uncached(await get())).toMatchObject({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"id":"text","name":1,"address":[]}' }),
  'broken-json': async (get) => {
    const a = uncached(await get());
    expect(a).toMatchObject({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, text: '{"resilienceCheck": [1, 2,' });
    expect(a.headers['content-length'] ?? '26').toBe('26'); // the text ends too early, not the connection
  },
};
/** Only these need the real answer. */
const asksServer = (c: FaultCase) => c === 'empty' || c === 'null-fields' || c === 'wrong-types';

for (const scheme of ['http', 'https'] as const) {
  describe(scheme, () => {
    it.each(FAULT_CASES)('%s', async (c) => {
      const url = `${base[scheme]}/users/7?full=1`;
      await call(url);
      await call(`${base[scheme]}/items`);
      hits.length = 0;
      runner.start({ endpoints: [await keyOf('/users/{id}')], cases: [c], restart: false });

      // none of these is the chosen endpoint
      expect((await call(`${base[scheme]}/items`)).text).toBe(JSON.stringify(ITEMS));
      expect((await call(url, { method: 'POST', body: '{"a":1}' })).text).toBe(real(7));
      expect((await call(`${base[scheme]}/users/7/photos`)).status).toBe(200);
      expect(result(c)).toEqual({ state: 'testing' });
      expect(hits).toEqual(['GET /items [yes]', 'POST /users/7?full=1 {"a":1} [yes]', 'GET /users/7/photos [yes]']);

      hits.length = 0;
      await expected[c]((o) => call(`${base[scheme]}/users/8?full=1`, o));
      expect(hits).toEqual(asksServer(c) ? ['GET /users/8?full=1 [yes]'] : []);

      hits.length = 0;
      if (c === 'offline') await until(() => !ruleNow); // stays a moment for a browser's own second try
      expect((await call(`${base[scheme]}/users/8?full=1`)).text).toBe(real(8)); // the retry is not a test any more
      expect(hits).toEqual(['GET /users/8?full=1 [yes]']);
      await over();
      expect(runner.run()!.state).toBe('done');
      expect(result(c).state).toBe('ok');
      const bad = proxy.getExchange(result(c).exchangeId!)!;
      expect(bad.url).toBe(`${base[scheme]}/users/8?full=1`);
      expect(isCheckRuleId(bad.matchedRuleId)).toBe(true);
      expect(bad.status).toBe({ 'error-500': 500, unauthorized: 401, timeout: undefined, offline: undefined, empty: 200, 'null-fields': 200, 'wrong-types': 200, 'broken-json': 200 }[c]);
      expect(proxy.getExchanges().filter((e) => isCheckRuleId(e.matchedRuleId))).toHaveLength(1);
      expect(await call(url)).toMatchObject({ text: real(7), headers: { etag: '"v1"', 'cache-control': 'max-age=600' } });
    });
  });
}

it('all eight in one run, two endpoints, each bad answer once; one leads to an error', async () => {
  timeoutMs = 100;
  await call(`${base.http}/users/7`);
  await call(`${base.http}/items`);
  hits.length = 0;
  runner.start({ endpoints: [await keyOf('/users/{id}'), await keyOf('/items')], cases: [...FAULT_CASES], restart: false });
  const got: string[] = [];
  const taken = () => runner.run()!.endpoints.some((e) => Object.values(e.cases).some((r) => r.state === 'testing' && r.exchangeId));
  for (;;) {
    await until(() => runner.run()!.state !== 'running' || (!!ruleNow && !taken())); // one test's 3 s at most
    if (runner.run()!.state !== 'running') break;
    const a = ruleNow!;
    const path = a.match.url!.includes('items') ? '/items' : '/users/7';
    const answer = await call(`${base.http}${path}`).then((r) => `${r.status} ${r.status === 200 ? r.text : ''}`.trim(), () => 'closed');
    got.push(`${path} ${answer}`);
    if (answer.startsWith('200') && path === '/items' && answer.includes('null')) {
      await until(() => Object.values(runner.run()!.endpoints[1].cases).some((r) => r.state === 'testing' && r.exchangeId));
      const exchangeId = result('null-fields', 1).exchangeId!;
      errors.push({ id: 'err-1', at: Date.now(), lastAt: Date.now(), count: 1, sessionId: 's', source: 'unhandled', message: "type 'Null' is not a subtype of type 'List<dynamic>'", frames: [], links: [{ exchangeId, confidence: 'likely', evidence: [] }] });
      runner.onAppErrors();
    }
  }
  expect(got).toEqual([
    '/users/7 500',
    '/users/7 504',
    '/users/7 closed',
    '/users/7 200 {}',
    '/users/7 200 {"id":null,"name":null,"address":null}',
    '/users/7 200 {"id":"text","name":1,"address":[]}',
    '/users/7 200 {"resilienceCheck": [1, 2,',
    '/items 500',
    '/items 504',
    '/items closed',
    '/items 200 {"items":[],"total":2}',
    '/items 200 {"items":null,"total":null}',
    '/items 200 {"items":{},"total":"text"}',
    '/items 200 {"resilienceCheck": [1, 2,',
    '/users/7 401',
    '/items 401',
  ]);
  expect(hits).toEqual([...Array(3).fill('GET /users/7 [yes]'), ...Array(3).fill('GET /items [yes]')]); // empty, null-fields and wrong-types
  expect(Object.values(runner.run()!.endpoints[0].cases).map((r) => r.state)).toEqual(Array(8).fill('ok'));
  expect(Object.entries(runner.run()!.endpoints[1].cases).filter(([, r]) => r.state === 'error').map(([c, r]) => [c, r.errorId])).toEqual([['null-fields', 'err-1']]);
});

it('wrong types: numbers the check leaves alone stay as the server wrote them, and so do null and nested fields', async () => {
  const bodies = ['{"id":1.0,"code":"A","note":"x","at":null,"o":{"n":1.50}}', '{"id":2.0,"code":12345678901234567890,"note":"y","at":null,"o":{"n":1.50}}'];
  const server = http.createServer((_, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(bodies.length > 1 ? bodies.shift() : bodies[0]));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/stock`;
  try {
    for (let i = 0; i < 2; i++) await call(url);
    await until(() => proxy.getExchanges().filter((e) => e.state === 'completed').length === 2);
    runner.start({ endpoints: [await keyOf('/stock')], cases: ['wrong-types'], restart: false });
    // `code` was a text and then a number: left alone
    expect((await call(url)).text).toBe('{"id":"text","code":12345678901234567890,"note":1,"at":null,"o":[]}');
    await over();
    expect(result('wrong-types').state).toBe('ok');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('comes before the rules of the user, and only once', async () => {
  proxy.setRules([{ id: 'mine', enabled: true, match: { method: 'GET', url: `${base.http}/users/*` }, action: { kind: 'mock', status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":1.0,"name":"mocked"}' } }]);
  await call(`${base.http}/users/7`);
  for (const [c, text] of [['null-fields', '{"id":null,"name":null}'], ['wrong-types', '{"id":"text","name":1}'], ['broken-json', BROKEN_JSON]] as const) {
    runner.start({ endpoints: [await keyOf('/users/{id}')], cases: [c], restart: false });
    expect((await call(`${base.http}/users/7`)).text).toBe(text); // a mocked answer is changed without asking a server
    expect((await call(`${base.http}/users/7`)).text).toBe('{"id":1.0,"name":"mocked"}');
    await over();
    expect(result(c).state).toBe('ok');
  }
  expect(hits).toEqual([]);
});

it('an endpoint the user maps to another server: the original one is never asked', async () => {
  const original = 'http://production.invalid/users/7'; // asking it gives a 502
  proxy.setRules([{ id: 'staging', enabled: true, match: { url: 'http://production.invalid/*' }, action: { kind: 'mapRemote', to: base.http } }]);
  expect((await call(original)).text).toBe(real(7));
  for (const c of ['empty', 'null-fields', 'wrong-types'] as const) {
    hits.length = 0;
    runner.start({ endpoints: [await keyOf('/users/{id}')], cases: [c], restart: false });
    const a = await call(original);
    expect(a.status).toBe(200);
    if (c === 'wrong-types') expect(a.text).toBe('{"id":"text","name":1,"address":[]}');
    else expect(Object.values(JSON.parse(a.text)).filter((v) => v !== null)).toEqual([]);
    expect(hits).toEqual([]);
    await over();
    expect(result(c).state).toBe('ok');
  }
});

it.each<[string, () => Rule['action']]>([
  ['block', () => ({ kind: 'block', mode: 'status', status: 403 }) as Rule['action']],
  ['mapRemote', () => ({ kind: 'mapRemote', to: `${base.http}/mapped` })],
  ['mock', () => ({ kind: 'mock', status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":1}' })],
])('a rule of the user added before or during the check (%s): the server it keeps out is not asked', async (_name, action) => {
  const url = `${base.http}/users/7`;
  await call(url);
  for (const during of [false, true]) {
    proxy.setRules([]);
    await call(url); // the newest answer is the server's own
    const add = () => proxy.setRules([{ id: 'mine', enabled: true, match: { url: `${base.http}/users/*` }, action: action() }]);
    const endpoints = [await keyOf('/users/{id}')];
    await until(() => proxy.getExchanges().every((e) => e.state !== 'pending'));
    if (!during) add();
    runner.start({ endpoints, cases: ['empty', 'null-fields', 'wrong-types'], restart: false });
    if (during) add();
    hits.length = 0;
    await call(url); // the user's rule answers
    await until(() => ruleNow?.action.kind === 'mock');
    expect((await call(url)).text).toBe('{}');
    await until(() => result('null-fields').state === 'testing');
    expect(Object.values(JSON.parse((await call(url)).text)).every((v) => v === null)).toBe(true);
    await until(() => result('wrong-types').state === 'testing');
    expect(JSON.parse((await call(url)).text)).toMatchObject({ id: 'text' });
    await over();
    expect([result('empty').state, result('null-fields').state, result('wrong-types').state]).toEqual(['ok', 'ok', 'ok']);
    expect(hits.filter((h) => h.startsWith('GET /users/7 '))).toEqual([]);
  }
});

it('a request from the editor gets the real answer, and the app still its bad one', async () => {
  await call(`${base.http}/users/7`);
  hits.length = 0;
  runner.start({ endpoints: [await keyOf('/users/{id}')], cases: ['error-500'], restart: false });
  await proxy.send({ method: 'GET', url: `${base.http}/users/7`, headers: {}, initiator: 'editor' });
  await until(() => proxy.getExchanges().some((e) => e.initiator === 'editor' && e.state !== 'pending'));
  expect(proxy.getExchanges().find((e) => e.initiator === 'editor')).toMatchObject({ state: 'completed', status: 200 });
  expect(hits).toHaveLength(1);
  expect(result('error-500')).toEqual({ state: 'testing' });
  expect((await call(`${base.http}/users/7`)).status).toBe(500);
  await over();
  expect(result('error-500').state).toBe('ok');
});

it('requests at the same moment: one gets the bad answer, the others the real one', async () => {
  await call(`${base.http}/users/7`);
  hits.length = 0;
  runner.start({ endpoints: [await keyOf('/users/{id}')], cases: ['error-500'], restart: false });
  const all = await Promise.all(Array.from({ length: 8 }, () => call(`${base.http}/users/7`)));
  expect(all.map((a) => a.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 500]);
  expect(hits).toHaveLength(7);
});

it('offline: a second request right after the first (a browser resends by itself) gets no answer either', async () => {
  await call(`${base.http}/users/7`);
  hits.length = 0;
  runner.start({ endpoints: [await keyOf('/users/{id}')], cases: ['offline'], restart: false });
  await expect(call(`${base.http}/users/7`)).rejects.toThrow();
  await expect(call(`${base.http}/users/7`)).rejects.toThrow();
  expect(hits).toEqual([]);
  expect((await call(`${base.http}/users/7`)).text).toBe(real(7));
  await over();
  expect(result('offline').state).toBe('ok');
});

it.each(['http', 'https'] as const)('Stop during `timeout` ends the waiting request at once (%s)', async (scheme) => {
  const url = `${base[scheme]}/users/7`;
  await call(url);
  hits.length = 0;
  runner.start({ endpoints: [await keyOf('/users/{id}')], cases: ['timeout'], restart: false });
  let ended = false;
  const waiting = call(url).then(
    (a) => `answered ${a.status}`,
    () => 'closed',
  );
  void waiting.then(() => (ended = true));
  await until(() => !!result('timeout').exchangeId);
  const { exchangeId } = result('timeout');
  await new Promise((r) => setTimeout(r, 200));
  expect(ended).toBe(false);
  runner.stop();
  await until(() => ended); // not the 35 s of the 504
  expect(await waiting).toBe('closed');
  await until(() => proxy.getExchange(exchangeId!)!.state === 'aborted');
  expect(runner.run()).toMatchObject({ state: 'stopped', endpoints: [{ cases: { timeout: { state: 'waiting' } } }] });
  expect(runner.run()).not.toHaveProperty('problem');
  expect(hits).toEqual([]);
  expect((await call(url)).text).toBe(real(7));
});

it('a proxy that stopped takes no rule: the check says it could not start', async () => {
  await call(`${base.http}/users/7`);
  const endpoints = [await keyOf('/users/{id}')];
  await proxy.stop();
  expect(() => runner.start({ endpoints, cases: ['offline'], restart: false })).toThrow(`The resilience check could not start. ${PROBLEMS.set}`);
  expect(runner.run()).toBeUndefined();
});

describe('however it ends, the app has its real answers back at once', () => {
  it.each<[string, () => unknown]>([
    ['stop', () => runner.stop()],
    ['session end', () => runner.sessionEnded()],
    ['dispose', () => runner.dispose()],
  ])('%s', async (_name, end) => {
    await call(`${base.http}/users/7`);
    for (const c of FAULT_CASES) {
      if (_name === 'dispose' && c !== 'offline') continue; // there is only one
      hits.length = 0;
      runner.start({ endpoints: [await keyOf('/users/{id}')], cases: [c], restart: false });
      end();
      expect((await call(`${base.http}/users/7`)).text).toBe(real(7));
      expect(hits).toEqual(['GET /users/7 [yes]']);
    }
  });
});
