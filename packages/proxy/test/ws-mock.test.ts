// CONTRACTS §27.1: a WebSocket mock at work. Real sockets: a `ws` client → the proxy, for a host that doesn't exist, so
// nothing here could have come from a server.
import { EventEmitter, once } from 'events';
import dns from 'dns';
import * as http from 'http';
import * as net from 'net';
import * as tls from 'tls';
import type { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Frame, InterceptProxy, Rule, RuleAction } from '../src';
import type { PacedWs } from '../src/flow-types';
import { LAN_USERNAME, lanIPv4Addresses } from '../src/lan';
import type { WsMockAction } from '../src/rules';
import { WsMock } from '../src/ws-mock';
import { notesOf, sleep, startProxy } from './helpers';
import { budget } from './timing';

const KB = 1024;
const LAN_IP = lanIPv4Addresses()[0];
const URL_ = 'ws://live.example/feed';

/** A real server, for connections that a mock must leave alone (and for mapRemote). */
let server: http.Server;
let wss: WebSocketServer;
let real: string;
let proxy: InterceptProxy;

beforeAll(async () => {
  server = http.createServer();
  wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('error', () => undefined);
    ws.send('real');
    ws.on('message', (d) => ws.send(`real ${String(d)}`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  real = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/feed`;
});
afterAll(async () => {
  for (const c of wss.clients) c.terminate();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(async () => {
  proxy = await startProxy();
});
afterEach(async () => {
  await proxy.stop();
});

const rule = (id: string, action: RuleAction, more: Partial<Rule> = {}, url = 'ws://*'): Rule => ({ id, enabled: true, match: { url }, action, ...more });
const mock = (a: Omit<WsMockAction, 'kind'>, more: Partial<Rule> = {}, url?: string): Rule => rule('m', { kind: 'wsMock', ...a }, more, url);

async function until<T>(what: string, fn: () => T | undefined | false): Promise<T> {
  const end = Date.now() + budget(5000);
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

interface Conn {
  app: WebSocket;
  got: string[];
  /** When each message arrived. */
  at: number[];
  closed: Promise<[number, string]>;
  ex(): Exchange;
  /** Wait for `n` messages. */
  has(n: number): Promise<string[]>;
}

const last = () => proxy.getExchanges().at(-1)!;

async function open(url = URL_, o: WebSocket.ClientOptions & { protocols?: string[]; socket?: net.Socket } = {}): Promise<Conn> {
  const { protocols = [], socket, ...options } = o;
  const app = new WebSocket(url, protocols, { ...options, createConnection: () => socket ?? net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
  const got: string[] = [];
  const at: number[] = [];
  app.on('message', (d, bin) => {
    got.push(bin ? `bin:${(d as Buffer).toString('hex')}` : String(d));
    at.push(performance.now());
  });
  const closed = new Promise<[number, string]>((resolve) => app.once('close', (code, reason) => resolve([code, String(reason)])));
  await once(app, 'open');
  app.on('error', () => undefined);
  const { id } = last();
  return { app, got, at, closed, ex: () => proxy.getExchange(id)!, has: (n) => until(`${n} messages`, () => got.length >= n && got) };
}

const show = (f: Frame) => `${f.dir === 'send' ? '>' : '<'} ${f.kind === 'text' ? f.text : f.kind === 'binary' ? f.base64 : f.kind}${f.injected ? ' injected' : ''}${f.dropped ? ' dropped' : ''}${f.edited ? ' edited' : ''}`;
const framesOf = (e: Exchange) => (e.frames ?? []).map(show);
/** The upgrade request as an app writes it, and the head of the answer. */
async function upgrade(headers: string[], path = '/feed'): Promise<{ head: string; socket: net.Socket }> {
  const socket = net.connect(proxy.port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write(`GET ${path} HTTP/1.1\r\nHost: live.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers.join('\r\n')}\r\n\r\n`);
  let text = '';
  socket.on('data', (d) => (text += d.toString('latin1')));
  await until('an answer', () => text.includes('\r\n\r\n') || socket.destroyed);
  return { head: text.split('\r\n\r\n')[0], socket };
}

describe('the server that a mock is', () => {
  it('accepts the connection, greets, answers what fits, and is recorded as mocked; no server is asked', async () => {
    proxy.setRules([
      mock({
        onOpen: [{ text: 'hello' }, { base64: 'AQI=' }],
        replies: [
          { contains: '"type":"sub"', messages: [{ text: 'subscribed' }, { text: 'price 1' }] },
          { contains: 'once', messages: [{ text: 'first' }], times: 1 },
          { contains: 'once', messages: [{ text: 'then' }] },
        ],
      }),
    ]);
    const c = await open();
    expect(await c.has(2)).toEqual(['hello', 'bin:0102']);
    expect(c.ex()).toMatchObject({ kind: 'websocket', state: 'pending', status: 101, matchedRuleId: 'm', simulated: 'WebSocket mock', url: URL_ });
    expect(c.ex().responseHeaders).toMatchObject({ upgrade: 'websocket', 'sec-websocket-accept': expect.any(String) });
    c.app.send('{"type":"sub"}');
    c.app.send('nothing fits this');
    c.app.send('{"type":"SUB"}'); // case-sensitive
    for (let i = 0; i < 3; i++) c.app.send('once');
    c.app.send(Buffer.from('once')); // `contains` is for text messages
    expect((await c.has(7)).slice(2)).toEqual(['subscribed', 'price 1', 'first', 'then', 'then']);
    c.app.close(4001, 'bye');
    expect(await c.closed).toEqual([4001, 'bye']);
    const e = await until('finished', () => c.ex().state === 'mocked' && c.ex());
    expect(framesOf(e)).toEqual(['< hello', '< AQI=', '> {"type":"sub"}', '< subscribed', '< price 1', '> nothing fits this', '> {"type":"SUB"}', '> once', '< first', '> once', '< then', '> once', '< then', '> b25jZQ==', '> close']);
    expect(e.frames!.at(-1)).toMatchObject({ dir: 'send', closeCode: 4001, text: 'bye' });
    expect(e.notes).toBeUndefined();
    expect(e.error).toBeUndefined();
  });

  describe('of an agent (§27.4)', () => {
    const agents = (a: Parameters<typeof mock>[0]) => mock(a, { byAgent: true });
    const view = (what: string, t: string) => (what === 'url' ? t : t.length > 1000 ? undefined : t.replace(/"token":"[^"]*"/, '"token":"[hidden]"'));
    const ask = '{"id":7,"token":"hunter2"}';
    const replies = [{ contains: 'hunter', messages: [{ text: 'a guess' }] }, { contains: '[hidden]', messages: [{ text: '{{$.id}} {{$.token}}' }] }, { messages: [{ text: 'else {{$.id}}' }] }];

    it('its replies are chosen by, and filled from, the message as agents see it', async () => {
      proxy.setAgentView(view);
      proxy.setRules([agents({ replies })]);
      const c = await open();
      c.app.send(ask);
      expect(await c.has(1)).toEqual(['7 [hidden]']);
      c.app.send(`{"id":8,"pad":"${'x'.repeat(1000)}hunter [hidden]"}`); // can't be shown
      c.app.send(Buffer.from('hunter'));
      expect((await c.has(3)).slice(1)).toEqual(['else ', 'else ']);
      expect(JSON.stringify(c.ex().notes)).toMatch(/too long for this mock/);
    });

    it("the user's own is compared with the message itself", async () => {
      proxy.setAgentView(view);
      proxy.setRules([mock({ replies })]);
      const c = await open();
      c.app.send(ask);
      expect(await c.has(1)).toEqual(['a guess']);
    });

    it.each<[string, Parameters<InterceptProxy['setAgentView']>[0]]>([
      ['without a view', undefined],
      ['when it throws', () => { throw new Error('no'); }],
      ['when it gives no text', (() => 5) as never],
    ])('%s nothing fits', async (_n, v) => {
      proxy.setAgentView((what, t) => (what === 'url' ? t : v?.(what, t)));
      proxy.setRules([agents({ replies })]);
      const c = await open();
      c.app.send(ask);
      expect(await c.has(1)).toEqual(['else ']);
      proxy.setAgentView(v);
      proxy.setRules([agents({ onOpen: [{ text: 'mock' }] }), mock({ onOpen: [{ text: 'user' }] })]);
      expect(await (await open()).has(1)).toEqual(['user']);
    });

    it('any of its rules: the pattern is for the URL as agents see it', async () => {
      proxy.setAgentView((_w, t) => t.replace(/reset\/[^/]+/, 'reset/[hidden]'));
      const status = async (url: string) => {
        proxy.setRules([{ ...rule('m', { kind: 'mock', status: 201, body: '' }, {}, url), byAgent: true }, rule('u', { kind: 'mock', status: 202, body: '' }, {}, '*')]);
        const r = http.request({ host: '127.0.0.1', port: proxy.port, path: 'http://live.example/reset/abc123', agent: false });
        r.end();
        const [res] = (await once(r, 'response')) as [http.IncomingMessage];
        res.resume();
        return res.statusCode;
      };
      expect([await status('*/reset/a*'), await status('*/reset/x*'), await status('/abc/'), await status('*/reset/*')]).toEqual([202, 202, 202, 201]);
    });
  });

  it('any message is answered by a reply without contains, also a binary one', async () => {
    proxy.setRules([mock({ replies: [{ contains: 'x', messages: [] }, { messages: [{ base64: 'AA==' }] }] })]);
    const c = await open();
    c.app.send('x'); // this reply says nothing, on purpose
    c.app.send('y');
    c.app.send(Buffer.from([1]));
    c.app.send('');
    expect(await c.has(3)).toEqual(['bin:00', 'bin:00', 'bin:00']);
  });

  it('through TLS, as wss://', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'secret' }] }, {}, 'wss://live.example/*')]);
    const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: 'live.example:443', agent: false });
    connect.end();
    const [, socket] = (await once(connect, 'connect')) as [unknown, net.Socket];
    const c = await open('wss://live.example/feed', { socket: tls.connect({ socket, servername: 'live.example', rejectUnauthorized: false }) });
    expect(await c.has(1)).toEqual(['secret']);
    expect(c.ex().url).toBe('wss://live.example/feed');
    c.app.close();
    await until('finished', () => c.ex().state === 'mocked');
  });

  it('answers pings, and records them', async () => {
    proxy.setRules([mock({})]);
    const c = await open();
    c.app.ping('p1');
    const [data] = await once(c.app, 'pong');
    expect(String(data)).toBe('p1');
    await until('recorded', () => c.ex().frames?.length === 2);
    expect(framesOf(c.ex())).toEqual(['> ping', '< pong']);
  });

  it('each message after its delay, in order, while other replies go out', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'a', delayMs: 120 }, { text: 'b' }, { text: 'c', delayMs: 60 }], replies: [{ messages: [{ text: 'now' }, { text: 'later', delayMs: 40 }] }] })]);
    const c = await open();
    const t = performance.now();
    c.app.send('?');
    expect(await c.has(5)).toEqual(['now', 'later', 'a', 'b', 'c']);
    expect(c.at[4] - c.at[2]).toBeGreaterThan(50);
    expect(c.at[2] - t).toBeGreaterThan(90);
  });

  it('repeats, after onOpen, as often as it should', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'open', delayMs: 30 }], repeat: { messages: [{ text: 'a' }, { text: 'b', delayMs: 5 }], everyMs: 50, times: 3 } })]);
    const c = await open();
    expect(await c.has(7)).toEqual(['open', 'a', 'b', 'a', 'b', 'a', 'b']);
    expect(c.at[1] - c.at[0]).toBeGreaterThan(40);
    expect(c.at[5] - c.at[3]).toBeGreaterThan(40);
    await sleep(150);
    expect(c.got).toHaveLength(7);
  });

  it('a round that is still going out is not started again', async () => {
    proxy.setRules([mock({ repeat: { messages: [{ text: 'a' }, { text: 'b', delayMs: 130 }], everyMs: 50, times: 2 } })]);
    const c = await open();
    expect(await c.has(4)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('closes the connection when it says so', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'x' }, { text: 'never', delayMs: 5000 }], close: { afterMs: 60, code: 4000, reason: 'done' } })]);
    const c = await open();
    expect(await c.closed).toEqual([4000, 'done']);
    const e = await until('finished', () => c.ex().state === 'mocked' && c.ex());
    expect(framesOf(e)).toEqual(['< x', '< close']);
    expect(e.frames![1]).toMatchObject({ dir: 'receive', closeCode: 4000, text: 'done' });
    proxy.setRules([mock({ close: { afterMs: 0 } })]);
    expect(await (await open()).closed).toEqual([1000, '']);
  });

  it('a message over the limit ends the connection, as on every WebSocket', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'got it' }] }] })]);
    const c = await open();
    c.app.send(Buffer.alloc(16 * KB * KB + 1));
    expect((await c.closed)[0]).toBe(1009);
    const e = await until('finished', () => c.ex().state === 'error' && c.ex());
    expect(e.error).toMatch(/message from the app was over the 16 MB limit/);
    expect(c.got).toEqual([]);
  });

  it('an app that is gone without a close frame ends it', async () => {
    proxy.setRules([mock({ repeat: { messages: [{ text: 'tick' }], everyMs: 50 } })]);
    const c = await open();
    await c.has(1);
    c.app.terminate();
    const e = await until('finished', () => c.ex().state !== 'pending' && c.ex());
    expect(e).toMatchObject({ state: 'error', error: expect.stringMatching(/app's connection ended without a close frame/) });
    const n = e.frames!.length;
    await sleep(120);
    expect(c.ex().frames).toHaveLength(n);
  });
});

describe('the handshake', () => {
  const KEY = ['Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13'];

  it('is the one of RFC 6455, without the extensions the app offers', async () => {
    proxy.setRules([mock({})]);
    const { head, socket } = await upgrade([...KEY, 'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits']);
    expect(head).toMatch(/^HTTP\/1\.1 101 /);
    expect(head).toMatch(/Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
    expect(head).not.toMatch(/sec-websocket-(extensions|protocol)/i);
    socket.destroy();
  });

  it.each<[string, string | undefined, string[], string, RegExp | undefined]>([
    ['the first one offered', undefined, ['v2', 'v1'], 'v2', undefined],
    ["the rule's", 'v1', ['v2', 'v1'], 'v1', undefined],
    ['none when the app offers none', undefined, [], '', undefined],
    ["none when the app didn't offer the rule's", 'v3', ['v2'], '', /did not offer the subprotocol "v3"/],
    ['…nor any', 'v3', [], '', /did not offer the subprotocol "v3"/],
  ])('subprotocol: %s', async (_, protocol, offered, chosen, note) => {
    proxy.setRules([mock({ ...(protocol ? { protocol } : {}), onOpen: [{ text: 'x' }] })]);
    if (chosen || !offered.length) {
      const c = await open(URL_, { protocols: offered });
      expect(c.app.protocol).toBe(chosen);
      expect(c.ex().responseHeaders?.['sec-websocket-protocol']).toBe(chosen || undefined);
    } else {
      // The `ws` client gives up on a server that chooses none; other clients go on.
      const { head, socket } = await upgrade([...KEY, `Sec-WebSocket-Protocol: ${offered.join(', ')}`]);
      expect(head).toMatch(/ 101 /);
      expect(head).not.toMatch(/sec-websocket-protocol/i);
      socket.destroy();
    }
    if (note) expect(notesOf(last())).toMatch(note);
    else expect(last().notes).toBeUndefined();
  });

  it('a broken one is refused and recorded', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'x' }] })]);
    const { head } = await upgrade(['Sec-WebSocket-Version: 13']);
    expect(head).toMatch(/^HTTP\/1\.1 400 /);
    const e = await until('finished', () => last().state === 'error' && last());
    expect(e).toMatchObject({ status: 400, matchedRuleId: 'm', error: expect.stringMatching(/upgrade was refused: 400/) });
  });
});

describe("values of the app's message in a reply", () => {
  const answers = async (text: string, ...asks: (string | Buffer)[]) => {
    proxy.setRules([mock({ replies: [{ messages: [{ text }] }] })]);
    const c = await open();
    for (const a of asks) c.app.send(a);
    return { got: await c.has(asks.length), notes: c.ex().notes ?? [] };
  };

  it('a text without its quotes, everything else as JSON, numbers as they were written', async () => {
    const { got, notes } = await answers('{"id":{{$.id}},"n":"{{ $.user.name }}","l":{{$.list[1]}}}', '{"id":12345678901234567890,"user":{"name":"a\\"b\\n"},"list":[0,{"x":1.0}]}');
    expect(got).toEqual(['{"id":12345678901234567890,"n":"a\\"b\\n","l":{"x":1.0}}']);
    expect(notes).toEqual([]);
  });

  it('null and false are values; what is missing is empty, with one note', async () => {
    expect((await answers('[{{$.a}},{{$.b}}]', '{"a":null,"b":false}')).got).toEqual(['[null,false]']);
    const { got, notes } = await answers('<{{$.id}}>', '{"no":1}', 'no JSON', Buffer.from('{"id":1}'), '{"id":2}', '{"__proto__":{"id":3}}');
    expect(got).toEqual(['<>', '<>', '<>', '<2>', '<>']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/uses \{\{\$\.id\}\}, which the app's message doesn't have/);
  });

  it('a reply that gets too long is not sent', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: '{{$.a}}{{$.a}}' }, { text: 'after', delayMs: 1 }] }] })]);
    const c = await open();
    c.app.send(JSON.stringify({ a: 'x'.repeat(130 * KB) }));
    c.app.send(JSON.stringify({ a: 'é'.repeat(70 * KB) })); // in bytes
    c.app.send('{"a":"s"}');
    // Lists run side by side (`say` in src/ws-mock.ts): an `after` may come before the 'ss' of a later message, but each comes once.
    expect((await c.has(4)).sort()).toEqual(['after', 'after', 'after', 'ss']);
    expect(notesOf(c.ex())).toMatch(/not sent: with the values .* over 256 KB/);
  });

  it('many long values cost neither time nor memory', async () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `{{$.l[${i}]}}`);
    proxy.setRules([mock({ replies: [{ messages: Array.from({ length: 100 }, (_, i) => ({ text: paths.slice(i * 10, i * 10 + 10).join('') })) }] })]);
    const c = await open();
    const t = performance.now();
    c.app.send(JSON.stringify({ l: Array.from({ length: 1000 }, () => 'y'.repeat(900)) }));
    await c.has(100);
    c.app.send(`{"l":[${'['.repeat(400)}"${'z'.repeat(900 * KB)}"${']'.repeat(400)}]}`);
    await sleep(20);
    c.app.send('{"l":[1]}');
    await until('the last', () => c.got.includes('1'));
    expect(performance.now() - t).toBeLessThan(budget(3000));
  });
});

describe('the other rules', () => {
  it('the first rule that matches wins', async () => {
    proxy.setRules([rule('b', { kind: 'block', status: 418 }), mock({ onOpen: [{ text: 'x' }] })]);
    await expect(open()).rejects.toThrow(/418/);
    proxy.setRules([rule('f', { kind: 'fault', fault: 'reset' }), mock({ onOpen: [{ text: 'x' }] })]);
    await expect(open()).rejects.toThrow();
    expect(last()).toMatchObject({ state: 'blocked', matchedRuleId: 'f' });
    const host = new URL(real).host;
    proxy.setRules([rule('r', { kind: 'mapRemote', to: `ws://${host}/*` }, {}, 'ws://live.example/*'), mock({ onOpen: [{ text: 'x' }] })]);
    const mapped = await open();
    expect(await mapped.has(1)).toEqual(['real']);
    // …and below it nothing else has a say, not even mapRemote.
    proxy.setRules([mock({ onOpen: [{ text: 'x' }] }), rule('r', { kind: 'mapRemote', to: `ws://${host}/*` }, {}, 'ws://live.example/*'), rule('b', { kind: 'block' })]);
    const c = await open();
    expect(await c.has(1)).toEqual(['x']);
    expect(c.ex()).toMatchObject({ matchedRuleId: 'm', url: URL_ });
  });

  it('is found among many, as without the index', async () => {
    const others = (from: number) => Array.from({ length: 60 }, (_, i) => rule(`o${from + i}`, { kind: 'block' }, {}, `https://h${from + i}.example/*`));
    proxy.setRules([...others(0), mock({ onOpen: [{ text: 'x' }] }, {}, 'ws://live.example/*'), ...others(100)]);
    expect(await (await open()).has(1)).toEqual(['x']);
  });

  it('never an HTTP request, and an HTTP mock never a WebSocket', async () => {
    proxy.setRules([rule('h', { kind: 'mock', status: 200, body: 'http' }, {}, '*'), mock({ onOpen: [{ text: 'x' }] })]);
    const c = await open();
    expect(await c.has(1)).toEqual(['x']);
    const res = await new Promise<http.IncomingMessage>((r) => http.get({ host: '127.0.0.1', port: proxy.port, path: '/feed', headers: { host: 'live.example' } }, r));
    res.resume();
    expect(res.statusCode).toBe(200);
    expect(last().matchedRuleId).toBe('h');
  });

  it('a breakpoint above it holds messages both ways; one below does not', async () => {
    const bp = rule('bp', { kind: 'breakpoint', phase: 'both' });
    proxy.setRules([bp, mock({ replies: [{ contains: 'edited', messages: [{ text: 'answer' }] }] })]);
    const c = await open();
    expect(c.ex().matchedRuleId).toBe('m');
    c.app.send('ask');
    await until('the question is held', () => c.ex().state === 'paused-request');
    proxy.resume(c.ex().id, { text: 'edited' });
    await until('the answer is held', () => c.ex().state === 'paused-response');
    expect(c.got).toEqual([]);
    proxy.resume(c.ex().id, { text: 'changed' });
    expect(await c.has(1)).toEqual(['changed']);
    expect(framesOf(c.ex())).toEqual(['> edited edited', '< changed edited']);
    for (const times of [undefined, 1]) {
      proxy.setRules([mock({ onOpen: [{ text: 'x' }] }, times ? { times } : {}), bp]);
      expect(await (await open()).has(1)).toEqual(['x']);
    }
  });

  it('a throttle rule paces it, above or below; its times count', async () => {
    const slow = rule('t', { kind: 'throttle', latencyMs: 120 }, { times: 2 });
    const m = mock({ replies: [{ messages: [{ text: 'x' }] }] });
    for (const rules of [[slow, m], [m, slow]]) {
      proxy.setRules(rules);
      const c = await open();
      const t = performance.now();
      c.app.send('?');
      await c.has(1);
      expect(performance.now() - t).toBeGreaterThan(220); // there and back
      expect(c.ex()).toMatchObject({ matchedRuleId: 'm', simulated: expect.stringMatching(/120 ms.* · WebSocket mock/) });
    }
    const c = await open(); // used up
    expect(c.ex().simulated).toBe('WebSocket mock');
  });

  it('a throttle rule that drops connections drops these too', async () => {
    proxy.setRules([rule('t', { kind: 'throttle', dropRate: 1 }), mock({})]);
    await expect(open()).rejects.toThrow();
    expect(last().state).toBe('blocked');
  });

  it('answers while the network is off or slow: it needs none', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'x' }] }] })]);
    proxy.setNetworkProfile({ kind: 'offline' });
    const c = await open();
    c.app.send('?');
    expect(await c.has(1)).toEqual(['x']);
    proxy.setNetworkProfile({ kind: 'throttle', latencyMs: 60_000 });
    const d = await open();
    d.app.send('?');
    expect(await d.has(1)).toEqual(['x']);
  });

  it('messages from the panel: to the app, and to the mock, which answers', async () => {
    proxy.setRules([mock({ replies: [{ contains: 'ask', messages: [{ text: 'answer' }] }] })]);
    const c = await open();
    proxy.sendWsMessage(c.ex().id, { to: 'app', text: 'from the panel' });
    proxy.sendWsMessage(c.ex().id, { to: 'server', text: 'ask' });
    expect(await c.has(2)).toEqual(['from the panel', 'answer']);
    expect(framesOf(c.ex())).toEqual(['< from the panel injected', '> ask injected', '< answer']);
  });

  it('abort at a breakpoint ends it', async () => {
    proxy.setRules([rule('bp', { kind: 'breakpoint', phase: 'request' }), mock({ repeat: { messages: [{ text: 't' }], everyMs: 50 } })]);
    const c = await open();
    c.app.send('ask');
    await until('held', () => c.ex().state === 'paused-request');
    proxy.abort(c.ex().id);
    await c.closed;
    expect(c.ex().state).toBe('aborted');
  });
});

describe('while connections are open', () => {
  it('`times` counts connections; they go on when the host then takes the rule away', async () => {
    const spent: string[] = [];
    proxy.on('rule-spent', (id) => {
      spent.push(id);
      proxy.setRules([]); // as the extension does
    });
    proxy.setRules([mock({ onOpen: [{ text: 'x' }], replies: [{ messages: [{ text: 'still here' }] }] }, { times: 2 })]);
    const a = await open();
    const b = await open();
    await until('spent', () => spent.length === 1);
    for (const c of [a, b]) c.app.send('?');
    expect(await a.has(2)).toEqual(['x', 'still here']);
    expect(await b.has(2)).toEqual(['x', 'still here']);
    proxy.setRules([]);
    a.app.send('?');
    await a.has(3);
    expect(a.ex().notes).toBeUndefined();
  });

  it('a changed rule is for the next connection', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'old' }] }] })]);
    const a = await open();
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'new' }] }] })]);
    const b = await open();
    for (const c of [a, b]) c.app.send('?');
    expect([await a.has(1), await b.has(1)]).toEqual([['old'], ['new']]);
  });

  it.each<[string, () => void]>([
    ['removed', () => proxy.setRules([])],
    ['turned off', () => proxy.setRules([mock({ onOpen: [] }, { enabled: false })])],
    ['no longer valid', () => proxy.setRules([mock({ protocol: 'a b' })])],
  ])('a rule that is %s: its timers end, the connection stays, nobody answers', async (_, change) => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'now' }, { text: 'late', delayMs: 80 }] }], repeat: { messages: [{ text: 'tick' }], everyMs: 50 } })]);
    const c = await open();
    await c.has(1);
    c.app.send('?');
    await until('answered', () => c.got.includes('now'));
    change();
    const n = c.got.length;
    c.app.send('?');
    await sleep(150);
    expect(c.got).toHaveLength(n);
    expect(c.app.readyState).toBe(WebSocket.OPEN);
    expect(notesOf(c.ex())).toMatch(/was removed or turned off: this connection stays open/);
    expect(framesOf(c.ex()).at(-1)).toBe('> ?');
    c.app.close();
    await until('finished', () => c.ex().state === 'mocked');
  });

  it('a rule whose time is over ends too', async () => {
    proxy.setRules([mock({ repeat: { messages: [{ text: 'tick' }], everyMs: 50 } }, { expiresAt: Date.now() + 200 })]);
    const c = await open();
    await c.has(1);
    await until('the note', () => /removed or turned off/.test(notesOf(c.ex())));
    const n = c.got.length;
    await sleep(120);
    expect(c.got).toHaveLength(n);
  });

  it('the proxy stops: the connection ends, no timer is left', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'x' }, { text: 'late', delayMs: 100 }], repeat: { messages: [{ text: 'tick' }], everyMs: 50 } })]);
    const c = await open();
    await c.has(1);
    await proxy.stop();
    await c.closed;
    expect(c.ex()).toMatchObject({ state: 'error', error: 'Proxy stopped' });
    const n = c.ex().frames!.length;
    await sleep(150);
    expect(c.ex().frames).toHaveLength(n);
  });

  it('an app that asks faster than the answers go out is let go', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'late', delayMs: 60_000 }] }] })]);
    const c = await open();
    for (let i = 0; i < 1000; i++) c.app.send('?');
    c.app.ping();
    await once(c.app, 'pong');
    expect(c.app.readyState).toBe(WebSocket.OPEN); // 1000 may wait
    c.app.send('?');
    expect((await c.closed)[0]).toBe(1013);
    const e = await until('finished', () => c.ex().state === 'mocked' && c.ex());
    expect(notesOf(e)).toMatch(/faster than the WebSocket mock could answer \(over 1000 replies or 8 MB waiting\)/);
  });

  it('…also when it does not read them', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ base64: Buffer.alloc(256 * KB).toString('base64') }] }] })]);
    const c = await open();
    c.app.pause();
    for (let i = 0; i < 200; i++) c.app.send('?'); // 50 MB of answers
    await until('let go', () => /8 MB waiting/.test(notesOf(c.ex())));
    c.app.terminate();
  });

  it('quick answers never count as waiting, however many', async () => {
    proxy.setRules([mock({ replies: [{ messages: [{ text: 'a' }, { text: 'b', delayMs: 1 }] }] })]);
    const c = await open();
    for (let k = 0; k < 6; k++) {
      for (let i = 0; i < 500; i++) c.app.send('?');
      await c.has((k + 1) * 1000);
    }
    expect(c.app.readyState).toBe(WebSocket.OPEN);
  });
});

describe('an upgrade that leads back to the proxy is refused, not passed on for ever', () => {
  const refused = async (url: string, o: Parameters<typeof open>[1] = {}, upgrades = 1) => {
    const before = proxy.getExchanges().length;
    await expect(open(url, o)).rejects.toThrow();
    await until('ended', () => proxy.getExchanges().every((e) => e.state !== 'pending'));
    await sleep(50);
    const made = proxy.getExchanges().slice(before);
    expect(made).toHaveLength(upgrades);
    expect(made.some((e) => /leads back to Flutter Intercept itself/.test(e.error ?? ''))).toBe(true);
  };
  afterEach(() => vi.restoreAllMocks());

  it.each(['127.0.0.1', 'localhost', '[::1]', '10.0.2.2', '0.0.0.0'])('named %s', async (host) => {
    await refused(`ws://${host}:${proxy.port}/x`);
  });

  it('whatever rule, profile or recording lets it pass', async () => {
    const url = `ws://127.0.0.1:${proxy.port}/x`;
    for (const rules of [[rule('t', { kind: 'throttle', latencyMs: 1 })], [rule('b', { kind: 'breakpoint', phase: 'both' })]]) {
      proxy.setRules(rules);
      await refused(url);
    }
    proxy.setRules([]);
    proxy.setReplay([{ kind: 'websocket', method: 'GET', url: URL_, status: 101, headers: {}, frames: [] }], { fallback: 'passthrough' });
    await refused(url);
    proxy.setRules([rule('r', { kind: 'mapRemote', to: url }, {}, 'ws://live.example/*')]);
    await refused(URL_);
  });

  it('inside a tunnel to the proxy, under another Host', async () => {
    const connect = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: `127.0.0.1:${proxy.port}`, agent: false });
    connect.end();
    const [, socket] = (await once(connect, 'connect')) as [unknown, net.Socket];
    await refused(URL_, { socket });
  });

  it('under a host name that turns out to be this machine: after one round', async () => {
    const lookup = dns.lookup;
    vi.spyOn(dns, 'lookup').mockImplementation(((name: string, o: unknown, cb: unknown) => (lookup as (...a: unknown[]) => unknown)(name === 'rebound.example' ? '127.0.0.1' : name, o, cb)) as never);
    await refused(`ws://rebound.example:${proxy.port}/x`, {}, 2);
  });

  it('connections to servers on this machine still pass', async () => {
    for (let i = 0; i < 3; i++) expect(await (await open(real)).has(1)).toEqual(['real']);
  });

  it('an app connection with the same local port as one of ours to a server is not a loop', async () => {
    // Linux gives one local port to connections that go to different places. Here: the app's port, as if ours had it too.
    const socket = net.connect(proxy.port, '127.0.0.1');
    await once(socket, 'connect');
    const ours = Object.assign(new EventEmitter(), { localAddress: '127.0.0.1', localPort: socket.localPort, remoteAddress: '127.0.0.1', remotePort: Number(new URL(real).port) });
    (proxy as unknown as { ws: { dialing(s: unknown): void } }).ws.dialing(ours);
    ours.emit('connect');
    expect(await (await open(real, { socket })).has(1)).toEqual(['real']);
    ours.emit('close');
  });
});

describe('who may use it', () => {
  it("in a web session: the app's page, not another site in that browser", async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'mocked' }] }, { times: 5 })]);
    proxy.setWebSessionActive(true);
    const c = await open(real, { origin: 'http://localhost:5000' });
    expect(await c.has(1)).toEqual(['mocked']);
    const other = await open(real, { origin: 'https://news.example' });
    expect(await other.has(1)).toEqual(['real']);
    expect(notesOf(other.ex())).toMatch(/not used: the connection comes from a web page that is not the app's/);
    expect(other.ex().matchedRuleId).toBeUndefined();
    // A native app may send any Origin: its requests carry the id of the generated entry.
    const native = await open(real, { origin: 'https://live.example', headers: { 'x-fi-id': 'abcdefgh-1' } });
    expect(await native.has(1)).toEqual(['mocked']);
    proxy.setWebSessionActive(false);
    expect(await (await open(real, { origin: 'https://live.example' })).has(1)).toEqual(['mocked']);
  });

  it('without a session: not a foreign page that names our own port, under any host name', async () => {
    proxy.setRules([mock({ onOpen: [{ text: 'mocked' }] })]);
    for (const host of ['127.0.0.1', 'localhost']) {
      const url = `ws://${host}:${proxy.port}/x`;
      await expect(open(url, { origin: 'https://news.example' })).rejects.toThrow(/502/);
      expect(notesOf(last())).toMatch(/not used: the connection comes from a web page/);
      expect(await (await open(url, { origin: 'http://localhost:5000' })).has(1)).toEqual(['mocked']);
      expect(await (await open(url)).has(1)).toEqual(['mocked']);
    }
    proxy.setNetworkProfile({ kind: 'offline' }); // nothing is dialed for the name
    await expect(open(`ws://rebound.example:${proxy.port}/x`, { origin: 'http://rebound.example' })).rejects.toThrow();
    // A native app's Origin, on its way to its server.
    expect(await (await open(URL_, { origin: 'https://live.example' })).has(1)).toEqual(['mocked']);
  });

  it('a recording is not for a foreign page either', async () => {
    proxy.setReplay([{ kind: 'websocket', method: 'GET', url: real, status: 101, headers: {}, frames: [{ at: 1, dir: 'receive', kind: 'text', text: 'recorded', size: 8 }] }], { name: 'rec' });
    proxy.setWebSessionActive(true);
    const page = await open(real, { origin: 'https://news.example' });
    expect(await page.has(1)).toEqual(['real']);
    expect(notesOf(page.ex())).toMatch(/recording was not used/);
    expect(await (await open(real, { origin: 'http://localhost:5000' })).has(1)).toEqual(['recorded']);
    proxy.setWebSessionActive(false);
    expect(await (await open(real, { origin: 'https://live.example' })).has(1)).toEqual(['recorded']);
  });

  it.skipIf(!LAN_IP)('on the LAN only with the token', async () => {
    const token = 'k3Jr7QW1yFv0dE2s9pX8aB4cN6mZ5tLhGqUoRiYeWnA';
    proxy.setRules([mock({ onOpen: [{ text: 'x' }] })]);
    const { port } = await proxy.openLan({ host: LAN_IP!, token });
    const connect = async (auth?: string) => {
      const socket = net.connect(port, LAN_IP!);
      socket.on('error', () => undefined);
      socket.write(`CONNECT live.example:80 HTTP/1.1\r\nHost: live.example:80\r\n${auth ? `Proxy-Authorization: Basic ${Buffer.from(`${LAN_USERNAME}:${auth}`).toString('base64')}\r\n` : ''}\r\n`);
      const [d] = (await once(socket, 'data')) as [Buffer];
      return { socket, head: d.toString('latin1').split('\r\n')[0] };
    };
    expect((await connect()).head).toMatch(/ 407 /);
    const ok = await connect(token);
    expect(ok.head).toMatch(/ 200 /);
    const c = await open(URL_, { socket: ok.socket });
    expect(await c.has(1)).toEqual(['x']);
    expect(c.ex().viaLan).toBe(true);
  });
});

it('setRules refuses a mock that cannot work, and names why', async () => {
  proxy.setRules([mock({ close: { afterMs: 1, code: 1005 } }), { ...mock({ onOpen: [{ text: 'x' }] }), id: 'n', match: { url: '*' } }, { ...mock({ onOpen: [{ text: 'ok' }] }), id: 'fine' }]);
  expect(proxy.refusedRules).toEqual([
    { id: 'm', problem: expect.stringMatching(/code must be 1000/) },
    { id: 'n', problem: expect.stringMatching(/starts with ws:\/\//) },
  ]);
  const c = await open();
  expect(await c.has(1)).toEqual(['ok']);
  expect(c.ex().matchedRuleId).toBe('fine');
});

describe('WsMock on its own', () => {
  const app = (send: PacedWs['send']) => ({ readyState: WebSocket.OPEN, bufferedAmount: 0, send, close: () => undefined, ping: () => undefined, pong: () => undefined, once: () => undefined }) as unknown as PacedWs & { bufferedAmount: number };
  const start = (a: PacedWs, action: Omit<WsMockAction, 'kind'>, notes: string[] = []) => {
    const m = new WsMock(a, { kind: 'wsMock', ...action }, (n) => notes.push(n));
    m.start();
    return m;
  };

  it('rounds wait for an app that has not got the last one', async () => {
    const waiting: (() => void)[] = [];
    let n = 0;
    const m = start(app((_d, _o, cb) => (n++, void waiting.push(cb as () => void))), { repeat: { messages: [{ text: 'tick' }], everyMs: 50 } });
    await sleep(220);
    expect(n).toBe(1);
    waiting.shift()!();
    await until('the next round', () => n === 2);
    m.end();
    await sleep(120);
    expect(n).toBe(2);
  });

  it('pongs that pile up count too', () => {
    const notes: string[] = [];
    const a = app(() => undefined);
    const m = start(a, {}, notes);
    a.bufferedAmount = 8 * KB * KB;
    m.checkBuffered();
    expect(m.readyState).toBe(WebSocket.OPEN);
    a.bufferedAmount++;
    m.checkBuffered();
    expect(m.readyState).toBe(WebSocket.CLOSED);
    expect(notes).toHaveLength(1);
  });

  it('is quick when a rule wants many parts of one long message', () => {
    const notes: string[] = [];
    const texts = Array.from({ length: 35 }, (_, i) => ({ text: Array.from({ length: 20 }, (_, k) => `{{$${'[0]'.repeat(1 + i * 20 + k)}}}`).join('') }));
    const m = start(app((_d, _o, cb) => (cb as () => void)()), { replies: [{ messages: texts }] }, notes);
    const ask = Buffer.from(`${'['.repeat(700)}${'1,'.repeat(150_000)}1${']'.repeat(700)}`);
    const t = performance.now();
    m.send(ask);
    expect(performance.now() - t).toBeLessThan(budget(1000));
    expect(notes).toHaveLength(1);
    m.end();
  });

  it('is quick with the most replies and long messages', () => {
    const m = start(app((_d, _o, cb) => (cb as () => void)()), { replies: Array.from({ length: 50 }, (_, i) => ({ contains: `${'a'.repeat(190)}${i}`, messages: [{ text: 'x' }] })) });
    const ask = Buffer.alloc(KB * KB, 'a');
    const t = performance.now();
    for (let i = 0; i < 5; i++) m.send(ask);
    expect(performance.now() - t).toBeLessThan(budget(2000));
    m.end();
  });
});
