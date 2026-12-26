// WebSocket messages (CONTRACTS §26.6): sent from the panel, held at a breakpoint, edited, dropped. Real sockets: a `ws`
// client → the proxy → a `ws` server whose connections the tests drive themselves.
import { once } from 'events';
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import WebSocket, { WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Exchange, Frame, InterceptProxy, InterceptProxyOptions, Rule, RuleAction } from '../src';
import { TEST_INTERNALS } from '../src/intercept-proxy';
import { wsEditProblem, wsOutgoingProblem } from '../src/rules';
import { WsConnection, WS_HELD_OVERHEAD_BYTES } from '../src/ws-messages';
import type { PacedWs } from '../src/flow-types';
import type { ProxyContext } from '../src/proxy-context';
import { notesOf, sleep, startProxy } from './helpers';
import { budget } from './timing';

const MB = 1024 * 1024;

let server: http.Server;
let wss: WebSocketServer;
let base: string;
let proxy: InterceptProxy;
let paths = 0;

beforeAll(async () => {
  server = http.createServer((_q, r) => r.writeHead(200).end('ok'));
  wss = new WebSocketServer({ server });
  wss.setMaxListeners(100); // one per connection being opened
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

const restart = async (o: Partial<InterceptProxyOptions>) => {
  await proxy.stop();
  proxy = await startProxy(o);
};

async function until<T>(what: string, fn: () => T | undefined | false): Promise<T> {
  const end = Date.now() + budget(5000);
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

const textOf = (d: unknown, bin: boolean) => (bin ? `bin:${(d as Buffer).toString('hex')}` : (d as Buffer).toString());

interface Conn {
  app: WebSocket;
  peer: WebSocket;
  id: string;
  /** What each end received, in order. */
  appGot: string[];
  peerGot: string[];
  ex(): Exchange;
  paused(): Promise<Exchange>;
}

const byPath = (path: string) => proxy.getExchanges().find((e) => e.url.endsWith(path));

async function open(path = `/c${paths++}`): Promise<Conn> {
  const peerGot: string[] = [];
  const appGot: string[] = [];
  const accepted = new Promise<WebSocket>((resolve) => {
    const on = (ws: WebSocket, req: http.IncomingMessage) => {
      if (req.url !== path) return;
      wss.off('connection', on);
      ws.on('error', () => undefined);
      ws.on('message', (d, bin) => peerGot.push(textOf(d, bin)));
      resolve(ws);
    };
    wss.on('connection', on);
  });
  const app = new WebSocket(`${base}${path}`, { createConnection: () => net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
  app.on('error', () => undefined);
  app.on('message', (d, bin) => appGot.push(textOf(d, bin)));
  await once(app, 'open');
  const peer = await accepted;
  const { id } = await until('recorded', () => byPath(path));
  const ex = () => proxy.getExchange(id)!;
  return { app, peer, id, appGot, peerGot, ex, paused: () => until('paused', () => (ex().state.startsWith('paused') ? ex() : undefined)) };
}

const rule = (id: string, url: string, action: RuleAction, more: Partial<Rule> = {}): Rule => ({ id, enabled: true, match: { url }, action, ...more });
const pause = (phase: 'request' | 'response' | 'both', more: Partial<Rule> = {}, message?: string): Rule => {
  const r = rule('bp', 'ws://*', { kind: 'breakpoint', phase }, more);
  if (message !== undefined) r.match = { ...r.match, message };
  return r;
};
const show = (f: Frame) =>
  `${f.dir === 'send' ? '>' : '<'} ${f.text ?? f.base64 ?? f.kind}${f.edited ? ' edited' : ''}${f.dropped ? ' dropped' : ''}${f.injected ? ' injected' : ''}`;
const messagesOf = (e: Exchange) => (e.frames ?? []).filter((f) => f.kind === 'text' || f.kind === 'binary').map(show);
/** Payload bytes held, when `messages` of them are (§26.6: each counts 300 bytes more). */
const held = (messages = 0) => proxy[TEST_INTERNALS]().wsHeld - messages * WS_HELD_OVERHEAD_BYTES;
const isPaused = (id: string) => proxy[TEST_INTERNALS]().paused.has(id);

describe('message breakpoints', () => {
  it("phase request: holds the app's message, later ones wait in order; pings and the server's messages go on", async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('one');
    const p = await c.paused();
    expect(p).toMatchObject({ state: 'paused-request', matchedRuleId: 'bp', wsPause: { dir: 'send', index: 0, kind: 'text', text: 'one', size: 3 } });
    expect(p.pauseDeadline! - p.pausedAt!).toBe(5 * 60 * 1000);
    expect(messagesOf(p)).toEqual([]); // recorded when it is delivered
    c.app.send('two');
    c.peer.send('from the server');
    c.app.ping('still there?');
    await once(c.app, 'pong');
    await until('the server message', () => c.appGot.length === 1);
    expect(c.peerGot).toEqual([]);

    proxy.resume(c.id);
    expect(c.ex()).toMatchObject({ state: 'paused-request', wsPause: { index: 1, text: 'two' } }); // it matches too
    await until('one', () => c.peerGot.length === 1);
    proxy.resume(c.id, {});
    const after = c.ex();
    expect(after.state).toBe('pending');
    for (const k of ['wsPause', 'pausedAt', 'pauseDeadline'] as const) expect(after[k]).toBeUndefined();
    await until('two', () => c.peerGot.length === 2);
    expect(c.peerGot).toEqual(['one', 'two']);
    expect(messagesOf(c.ex())).toEqual(['< from the server', '> one', '> two']);
    expect(c.ex().timings?.pausedMs).toBeGreaterThanOrEqual(0);

    proxy.setRules([]);
    c.app.close(4001, 'bye');
    const done = await until('closed', () => (c.ex().state !== 'pending' ? c.ex() : undefined));
    expect(done).toMatchObject({ state: 'completed' });
    expect(done.frames!.at(-1)).toMatchObject({ dir: 'send', kind: 'close', closeCode: 4001 });
    expect(held()).toBe(0);
  });

  it('phase response: edits as text or base64, drops; the frame is what was delivered, one per message', async () => {
    proxy.setRules([pause('response')]);
    const c = await open();
    for (const m of ['a', 'b', 'c', 'same', 'last']) c.peer.send(m);
    c.app.send('never held');
    await until('the app message', () => c.peerGot.length === 1);
    expect(await c.paused()).toMatchObject({ state: 'paused-response', wsPause: { dir: 'receive', index: 0, text: 'a' } });
    proxy.resume(c.id, { text: 'A — changed' });
    proxy.resume(c.id, { base64: 'AQID' });
    proxy.resume(c.id, { drop: true });
    proxy.resume(c.id, { text: 'same' }); // an "edit" that changes nothing
    proxy.resume(c.id, { text: '' });
    await until('all', () => c.appGot.length === 4);
    expect(c.appGot).toEqual(['A — changed', 'bin:010203', 'same', '']);
    const frames = c.ex().frames!.filter((f) => f.dir === 'receive');
    expect(frames.map((f) => [f.text ?? f.base64, f.size, !!f.edited, !!f.dropped])).toEqual([
      ['A — changed', 13, true, false],
      ['AQID', 3, true, false],
      ['c', 1, false, true],
      ['same', 4, false, false],
      [undefined, 0, true, false],
    ]);
    expect(c.ex().state).toBe('pending');
  });

  it('a decision that names another message than the held one does nothing', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.app.send('pay 10 EUR');
    c.app.send('unlock the door');
    const { dir, index } = (await c.paused()).wsPause!;
    await until('both wait', () => held(2) === 25);
    const drop = { drop: true as const, at: { dir, index } };
    proxy.resume(c.id, drop);
    proxy.resume(c.id, drop); // the second click
    proxy.resume(c.id, { text: 'made for the first', at: { dir, index } });
    proxy.resume(c.id, { at: { dir: 'receive', index: 1 } }); // same number, other direction
    expect(c.ex()).toMatchObject({ state: 'paused-request', wsPause: { index: 1, text: 'unlock the door' } });
    expect(() => proxy.resume(c.id, { at: { dir: 'up', index: 1 } } as never)).toThrow(/held message/);
    proxy.resume(c.id, { text: 'knock', at: { dir: 'send', index: 1 } });
    await until('the second', () => c.peerGot.length === 1);
    expect(messagesOf(c.ex())).toEqual(['> pay 10 EUR dropped', '> knock edited']);
  });

  it('binary messages are held as base64 and can be replaced', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send(Buffer.from([1, 2, 3]));
    c.app.send(Buffer.from([4]));
    c.app.send(Buffer.from([5]));
    const p = await c.paused();
    expect(p.wsPause).toEqual({ dir: 'send', index: 0, kind: 'binary', base64: 'AQID', size: 3 });
    await until('three messages', () => held(3) === 5);
    proxy.resume(c.id, { base64: 'AQID' }); // unchanged
    proxy.resume(c.id, { base64: '/w==' });
    proxy.resume(c.id, { text: 'now text' });
    await until('delivered', () => c.peerGot.length === 3);
    expect(c.peerGot).toEqual(['bin:010203', 'bin:ff', 'now text']);
    expect(messagesOf(c.ex())).toEqual(['> AQID', '> /w== edited', '> now text edited']);
  });

  it('match.message: only text messages containing it (UTF-8, case-sensitive); the others go straight on', async () => {
    proxy.setRules([pause('both', {}, '"نوع":"order"')]);
    const c = await open();
    c.app.send('{"نوع":"ORDER"}');
    c.app.send(Buffer.from('{"نوع":"order"}')); // binary: never
    c.peer.send('hello');
    await until('passed', () => c.peerGot.length === 2 && c.appGot.length === 1);
    expect(c.ex().state).toBe('pending');
    c.app.send('{"نوع":"order","id":1}');
    expect((await c.paused()).wsPause).toMatchObject({ index: 2, text: '{"نوع":"order","id":1}' });
    c.app.send('behind it');
    await sleep(30);
    expect(c.peerGot).toHaveLength(2);
    proxy.resume(c.id);
    expect(c.ex().state).toBe('pending'); // what waited doesn't match: it goes on by itself
    await until('both', () => c.peerGot.length === 4);
    expect(c.peerGot.slice(2)).toEqual(['{"نوع":"order","id":1}', 'behind it']);
  });

  it('§27.4: a rule of an agent holds nothing by its text, which would tell what is in the message', async () => {
    proxy.setRules([pause('both', { byAgent: true }, 'hunter')]);
    proxy.setAgentView((_what, text) => text);
    const c = await open();
    c.app.send('{"token":"hunter2"}');
    await until('passed', () => c.peerGot.length === 1);
    expect(c.ex().state).toBe('pending');
  });

  it('several breakpoints: the first one that matches the message and its direction', async () => {
    proxy.setRules([
      { ...pause('request', {}, 'login'), id: 'login' },
      { ...pause('response', {}, 'token'), id: 'token' },
      { ...pause('request', {}, 'x'), id: 'x', enabled: false },
    ]);
    const c = await open();
    expect(c.ex().matchedRuleId).toBe('login'); // like every rule: the first that matches the connection
    c.app.send('x');
    c.app.send('login');
    c.peer.send('login');
    expect((await c.paused()).wsPause).toMatchObject({ dir: 'send', index: 1, text: 'login' });
    proxy.resume(c.id);
    c.peer.send('a token');
    expect(await c.paused()).toMatchObject({ state: 'paused-response', wsPause: { dir: 'receive', index: 1, text: 'a token' } });
    proxy.resume(c.id);
    await until('delivered', () => c.appGot.length === 2 && c.peerGot.length === 2);
  });

  it('phase both: one message is shown at a time; the other direction gets its turn next, each keeps its order', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.app.send('a1');
    await c.paused();
    c.app.send('a2');
    c.peer.send('s1');
    c.peer.send('s2');
    await until('all wait', () => held(4) === 8);
    const shown: string[] = [];
    while (c.ex().state !== 'pending') {
      shown.push(c.ex().wsPause!.text!);
      proxy.resume(c.id);
    }
    expect(shown).toEqual(['a1', 's1', 'a2', 's2']);
    await until('delivered', () => c.appGot.length === 2 && c.peerGot.length === 2);
    expect([c.peerGot, c.appGot]).toEqual([['a1', 'a2'], ['s1', 's2']]);
  });

  it('breakpoints with any other pattern leave WebSockets alone', async () => {
    for (const url of ['*', '', `${base.replace('ws:', 'http:')}/*`, 'https://*', '/^wss?:\\/\\//', '*://127.0.0.1*']) {
      proxy.setRules([rule('other', url, { kind: 'breakpoint', phase: 'both' }, { match: { url } })]);
      const c = await open();
      c.app.send('ping');
      c.peer.send('pong');
      await until(`both pass (${url})`, () => c.peerGot.length === 1 && c.appGot.length === 1);
      expect(c.ex()).toMatchObject({ state: 'pending' });
      expect(c.ex().matchedRuleId).toBeUndefined();
      if (!url.startsWith('http')) expect(notesOf(c.ex())).toMatch(/does not apply to WebSocket connections; passed through/);
      c.app.terminate();
    }
    // …and one for WebSockets leaves HTTP alone.
    proxy.setRules([pause('both')]);
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: proxy.port, path: `${base.replace('ws:', 'http:')}/plain`, agent: false }, resolve).on('error', reject);
    });
    expect(res.statusCode).toBe(200);
    res.resume();
  });

  it('resume with an invalid edit throws and leaves the message held', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('m');
    await c.paused();
    for (const [edit, why] of [
      [{ text: 'a', base64: 'AQ==' }, /not both/],
      [{ text: 'a', drop: true }, /not both/],
      [{ drop: false }, /drop must be true/],
      [{ base64: 'no base64!' }, /not base64/],
      [{ text: 5 }, /must be text/],
      [{ url: 'https://elsewhere' }, /paused at a message/],
      [{ text: 'x'.repeat(8 * MB + 1) }, /over 8 MB/],
    ] as const) {
      expect(() => proxy.resume(c.id, edit as never)).toThrow(why);
      expect(c.ex().state).toBe('paused-request');
    }
    proxy.resume(c.id, { text: undefined, drop: undefined } as never);
    await until('delivered', () => c.peerGot.length === 1);
    expect(messagesOf(c.ex())).toEqual(['> m']);
    proxy.resume(c.id, { drop: true }); // not paused: nothing happens
  });

  it('rules follow an open connection: added, removed, `times` counts paused messages', async () => {
    const spent: string[] = [];
    const hits: number[] = [];
    proxy.on('rule-spent', (id) => spent.push(id));
    proxy.on('rule-hit', (_id, used) => hits.push(used));
    const c = await open();
    c.app.send('before');
    await until('before', () => c.peerGot.length === 1);
    proxy.setRules([pause('request', { times: 2 })]);
    expect(spent).toEqual([]);
    c.app.send('1');
    c.app.send('2');
    c.app.send('3');
    expect(await c.paused()).toMatchObject({ matchedRuleId: 'bp', wsPause: { index: 1, text: '1' } });
    await until('queued', () => held(3) === 3);
    proxy.resume(c.id);
    expect(c.ex().wsPause).toMatchObject({ text: '2' });
    await until('spent', () => spent.length);
    expect([spent, hits]).toEqual([['bp'], [1, 2]]);
    proxy.setRules([]); // what a host does with a spent rule: the message stays held until it is decided
    expect(c.ex().wsPause).toMatchObject({ text: '2' });
    proxy.resume(c.id, { text: 'II' });
    expect(c.ex().state).toBe('pending');
    c.app.send('4');
    await until('all', () => c.peerGot.length === 5);
    expect(c.peerGot).toEqual(['before', '1', 'II', '3', '4']);
    expect(messagesOf(c.ex())).toEqual(['> before', '> 1', '> II edited', '> 3', '> 4']);
  });
});

describe('with other rules', () => {
  const slow = rule('slow', 'ws://*', { kind: 'throttle', latencyMs: 300 });

  it.each([
    ['breakpoint above throttle', () => [pause('request'), slow], 'bp'],
    ['throttle above breakpoint', () => [slow, pause('request')], 'slow'],
  ])('%s: the pause comes first, then the pacing, in order', async (_name, rules, first) => {
    proxy.setRules(rules());
    const c = await open();
    expect(c.ex()).toMatchObject({ matchedRuleId: first, simulated: '+300 ms' });
    c.app.send('held');
    await c.paused();
    c.app.send('next');
    await sleep(400); // longer than the latency: a paced message would be through by now
    expect(c.peerGot).toEqual([]);
    const t0 = performance.now();
    const arrived: number[] = [];
    c.peer.on('message', () => arrived.push(performance.now() - t0));
    proxy.resume(c.id);
    proxy.resume(c.id);
    await until('both', () => arrived.length === 2);
    expect(arrived[0]).toBeGreaterThanOrEqual(290);
    expect(c.peerGot).toEqual(['held', 'next']);
    // A close still waits behind the paced messages, also behind one let go by the close itself.
    c.app.send('last');
    await c.paused();
    c.app.close(1000);
    await once(c.peer, 'close');
    expect(c.peerGot).toEqual(['held', 'next', 'last']);
  });

  it('with the throttle profile too', async () => {
    proxy.setNetworkProfile({ kind: 'throttle', latencyMs: 200 });
    proxy.setRules([pause('response')]);
    const c = await open();
    c.peer.send('m');
    await c.paused();
    const t0 = performance.now();
    proxy.resume(c.id);
    await until('delivered', () => c.appGot.length === 1);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(190);
  });

  it('the first match wins against block: above it the breakpoint, below it the block', async () => {
    const block = rule('block', 'ws://*', { kind: 'block', mode: 'status' });
    proxy.setRules([pause('request'), block]);
    const c = await open();
    c.app.send('m');
    expect(await c.paused()).toMatchObject({ matchedRuleId: 'bp' });
    proxy.setRules([block, pause('request')]);
    const app = new WebSocket(`${base}/blocked`, { createConnection: () => net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
    app.on('error', () => undefined);
    const [, res] = (await once(app, 'unexpected-response')) as [unknown, http.IncomingMessage];
    expect(res.statusCode).toBe(403);
    app.terminate();
    expect(byPath('/blocked')).toMatchObject({ state: 'blocked', matchedRuleId: 'block' });
  });
});

describe('a held message and the end of the connection', () => {
  it('the app closes: held messages reach the server first, then the close', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('one');
    c.app.send('two');
    await until('queued', () => held(2) === 6);
    const closed = once(c.peer, 'close');
    c.app.close(4000, 'done');
    expect(((await closed) as [number])[0]).toBe(4000);
    expect(c.peerGot).toEqual(['one', 'two']);
    const ex = await until('ended', () => (c.ex().state === 'completed' ? c.ex() : undefined));
    expect(ex.frames!.map(show)).toEqual(['> one', '> two', '> done']);
    expect(ex.wsPause).toBeUndefined();
    expect([held(), isPaused(c.id)]).toEqual([0, false]);
  });

  it('the server closes: messages held on the way to the app arrive before the close, those to the server too', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.peer.send('news');
    c.app.send('late');
    await until('queued', () => held(2) === 8);
    const closed = once(c.app, 'close');
    c.peer.close(4002, 'server bye');
    expect(((await closed) as [number])[0]).toBe(4002);
    expect([c.appGot, c.peerGot]).toEqual([['news'], ['late']]);
    const ex = await until('ended', () => (c.ex().state === 'completed' ? c.ex() : undefined));
    expect(messagesOf(ex).sort()).toEqual(['< news', '> late']);
    expect(ex.frames!.at(-1)).toMatchObject({ dir: 'receive', kind: 'close', closeCode: 4002 });
  });

  it('the app disappears: what was held for it is recorded as never delivered, what it sent goes on', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.peer.send('for nobody');
    c.app.send('its last words');
    await until('queued', () => held(2) === 24);
    c.app.terminate();
    const ex = await until('ended', () => (c.ex().state === 'error' ? c.ex() : undefined));
    expect(ex.error).toMatch(/app.*1006/);
    expect(messagesOf(ex).sort()).toEqual(['< for nobody dropped', '> its last words']);
    expect(notesOf(ex)).toMatch(/never delivered: the connection had closed/);
    await until('delivered', () => c.peerGot.length === 1);
    expect([held(), isPaused(c.id)]).toEqual([0, false]);
  });

  it('the server disappears: the app still gets what was held for it', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.peer.send('the last news');
    c.app.send('too late');
    await until('queued', () => held(2) === 21);
    c.peer.terminate();
    await once(c.app, 'close');
    expect(c.appGot).toEqual(['the last news']);
    const ex = await until('ended', () => (c.ex().state === 'error' ? c.ex() : undefined));
    expect(messagesOf(ex).sort()).toEqual(['< the last news', '> too late dropped']);
  });

  it('a message over the size limit closes the connection (1009) after the held ones went on', async () => {
    proxy.setRules([pause('request', {}, 'hold')]);
    const c = await open();
    c.app.send('hold me');
    await c.paused();
    c.app.send(Buffer.alloc(17 * MB));
    const [code] = (await once(c.peer, 'close')) as [number];
    expect(code).toBe(1009);
    expect(c.peerGot).toEqual(['hold me']);
    expect((await until('ended', () => (c.ex().state === 'error' ? c.ex() : undefined))).error).toMatch(/16 MB limit/);
  });

  it('proxy.stop(): the connection ends, the held messages were never delivered', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('held');
    c.app.send('behind');
    await until('queued', () => held(2) === 10);
    const last: Exchange[] = [];
    proxy.on('exchange', (e) => e.id === c.id && last.push(e));
    const closed = once(c.app, 'close');
    await proxy.stop();
    await closed;
    await sleep(30);
    expect(last.at(-1)).toMatchObject({ state: 'error', error: 'Proxy stopped' });
    expect(messagesOf(last.at(-1)!)).toEqual(['> held dropped', '> behind dropped']);
    expect(last.at(-1)!.wsPause).toBeUndefined();
    expect(c.peerGot).toEqual([]);
    expect([held(), isPaused(c.id)]).toEqual([0, false]);
  });

  it('clear() keeps it: still paused, still resumable', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('kept');
    await c.paused();
    proxy.clear();
    expect(c.ex()).toMatchObject({ state: 'paused-request', wsPause: { text: 'kept' } });
    proxy.resume(c.id, { text: 'kept and changed' });
    await until('delivered', () => c.peerGot.length === 1);
    expect(c.peerGot).toEqual(['kept and changed']);
  });

  it('abort(): both sides are cut, nothing held is delivered', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    proxy.abort(c.id); // not paused: nothing happens
    c.app.send('one');
    c.app.send('two');
    await until('queued', () => held(2) === 6);
    const ends = Promise.all([once(c.app, 'close'), once(c.peer, 'close')]) as Promise<Array<[number]>>;
    proxy.abort(c.id);
    expect(c.ex()).toMatchObject({ state: 'aborted', error: 'Aborted at a breakpoint.' });
    expect(messagesOf(c.ex())).toEqual(['> one dropped', '> two dropped']);
    expect((await ends).map(([code]) => code)).toEqual([1006, 1006]);
    expect(c.peerGot).toEqual([]);
    expect(c.ex().state).toBe('aborted');
    expect(held()).toBe(0);
  });

  it('breakpointTimeoutMs: goes on unchanged by itself; the next message is held anew, with its own time', async () => {
    await restart({ breakpointTimeoutMs: 250 });
    proxy.setRules([pause('request')]);
    const c = await open();
    const t0 = Date.now();
    c.app.send('one');
    c.app.send('two');
    await until('one', () => c.peerGot.length === 1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(240);
    expect(c.ex()).toMatchObject({ state: 'paused-request', wsPause: { text: 'two' } });
    await until('two', () => c.peerGot.length === 2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(490);
    expect(messagesOf(c.ex())).toEqual(['> one', '> two']);
    expect(c.ex().state).toBe('pending');
  });
});

describe('limits', () => {
  it('over 8 MB waiting: everything goes on in order, with a note; the next message is held again', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('first');
    await c.paused();
    for (let i = 0; i < 8; i++) c.app.send(`${i}${'x'.repeat(MB)}`);
    await until('all', () => c.peerGot.length === 9);
    expect(c.peerGot.map((m) => m[0])).toEqual(['f', '0', '1', '2', '3', '4', '5', '6', '7']);
    expect(c.ex().state).toBe('pending');
    expect(notesOf(c.ex())).toMatch(/More than 8 MB of messages waited at a breakpoint; they went on unchanged/);
    expect(held()).toBe(0);
    c.app.send('again');
    expect((await c.paused()).wsPause).toMatchObject({ index: 9, text: 'again' });
  });

  it("one message over 8 MB isn't held", async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    c.app.send('y'.repeat(9 * MB));
    await until('through', () => c.peerGot.length === 1);
    expect(c.peerGot[0]).toHaveLength(9 * MB);
    expect(c.ex()).toMatchObject({ state: 'pending' });
    expect(notesOf(c.ex())).toMatch(/over 8 MB can't be held/);
  });

  it('many connections paused at once: each on its own, 64 MB in all', async () => {
    proxy.setRules([pause('request')]);
    const many = await Promise.all(Array.from({ length: 40 }, () => open()));
    many.forEach((c, i) => c.app.send(`m${i}`));
    await Promise.all(many.map((c) => c.paused()));
    many.forEach((c, i) => i % 2 && proxy.resume(c.id, { text: `edited ${i}` }));
    await until('the odd ones', () => many.every((c, i) => c.peerGot.length === i % 2));
    many.forEach((c, i) => {
      if (i % 2) expect(c.peerGot).toEqual([`edited ${i}`]);
      else expect(c.ex().wsPause!.text).toBe(`m${i}`);
    });
    // 8 × 7 MB more fits in 64 MB, the ninth doesn't: that connection goes on.
    const big = 'z'.repeat(7 * MB);
    const heavy = many.filter((_c, i) => i % 2 === 0).slice(0, 10);
    for (const c of heavy.slice(0, 9)) {
      const before = held();
      c.app.send(big);
      await until('held', () => held(1) === before + big.length);
    }
    heavy[9].app.send(big);
    await until('through', () => heavy[9].peerGot.length === 2);
    expect(notesOf(heavy[9].ex())).toMatch(/More than 64 MB of WebSocket messages are held/);
    expect(heavy[8].ex().state).toBe('paused-request');
    for (const c of many) c.app.terminate();
    await until('all ended', () => held() === 0);
  });

  it('a listener that resumes at once: thousands of waiting messages, no recursion, the order kept', async () => {
    proxy.setRules([pause('request')]);
    const c = await open();
    const N = 5000;
    c.app.send('0');
    await c.paused();
    for (let i = 1; i < N; i++) c.app.send(String(i));
    await until('queued', () => held(N) === 10 + 90 * 2 + 900 * 3 + 4000 * 4);
    proxy.on('exchange', (e) => {
      if (e.id === c.id && e.state === 'paused-request') proxy.resume(c.id);
    });
    proxy.resume(c.id);
    await until('all', () => c.peerGot.length === N);
    expect(c.peerGot.every((m, i) => m === String(i))).toBe(true);
    expect(c.ex().state).toBe('pending');
  });
});

describe('sendWsMessage', () => {
  it('to the app and to the server, text and binary; recorded with `injected`, the index of real messages unchanged', async () => {
    const c = await open();
    proxy.sendWsMessage(c.id, { to: 'app', text: 'hello app — مرحبا' });
    proxy.sendWsMessage(c.id, { to: 'server', base64: 'AQID' });
    proxy.sendWsMessage(c.id, { to: 'server', text: '' });
    c.app.send('real');
    await until('delivered', () => c.appGot.length === 1 && c.peerGot.length === 3);
    expect(c.appGot).toEqual(['hello app — مرحبا']);
    expect(c.peerGot).toEqual(['bin:010203', '', 'real']);
    const frames = await until('recorded', () => (c.ex().frames!.length === 4 ? c.ex().frames : undefined));
    expect(frames.map((f) => [f.dir, f.kind, f.size, f.injected])).toEqual([
      ['receive', 'text', 24, true],
      ['send', 'binary', 3, true],
      ['send', 'text', 0, true],
      ['send', 'text', 4, undefined],
    ]);
    proxy.setRules([pause('request')]);
    c.app.send('second');
    expect((await c.paused()).wsPause!.index).toBe(1);
  });

  it('goes out at once while a message is held, and is never held itself', async () => {
    proxy.setRules([pause('both')]);
    const c = await open();
    c.app.send('held');
    await c.paused();
    proxy.sendWsMessage(c.id, { to: 'server', text: 'now' });
    proxy.sendWsMessage(c.id, { to: 'app', text: 'you too' });
    await until('delivered', () => c.peerGot.length === 1 && c.appGot.length === 1);
    expect(c.ex().state).toBe('paused-request');
    proxy.resume(c.id);
    await until('held', () => c.peerGot.length === 2);
    expect(c.peerGot).toEqual(['now', 'held']);
    expect(messagesOf(c.ex())).toEqual(['> now injected', '< you too injected', '> held']);
  });

  it('is paced by a throttle, in order with the real messages', async () => {
    proxy.setRules([rule('slow', 'ws://*', { kind: 'throttle', latencyMs: 250 })]);
    const c = await open();
    const t0 = performance.now();
    proxy.sendWsMessage(c.id, { to: 'app', text: '1' });
    proxy.sendWsMessage(c.id, { to: 'app', text: '2' });
    await until('delivered', () => c.appGot.length === 2);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(240);
    expect(c.appGot).toEqual(['1', '2']);
  });

  it('on a replayed connection: to the app, and to the recorded server (which answers with its next reply)', async () => {
    const at = 1_700_000_000_000;
    const f = (dir: Frame['dir'], text: string): Frame => ({ dir, at, kind: 'text', text, size: text.length });
    proxy.setReplay(
      [{ kind: 'websocket', method: 'GET', url: 'ws://127.0.0.1:1/rec', status: 101, headers: {}, frames: [f('receive', 'hi'), f('send', 'q1'), f('receive', 'r1'), f('send', 'q2'), f('receive', 'r2')] }],
      { fallback: 'fail', name: 'rec' },
    );
    const got: string[] = [];
    const app = new WebSocket('ws://127.0.0.1:1/rec', { createConnection: () => net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
    app.on('message', (d) => got.push((d as Buffer).toString()));
    await once(app, 'open');
    await until('opening', () => got.length === 1);
    const { id } = byPath('/rec')!;
    proxy.sendWsMessage(id, { to: 'app', text: 'extra' });
    proxy.sendWsMessage(id, { to: 'server', text: 'as the app' });
    await until('the reply', () => got.length === 3);
    app.send('q2');
    await until('the next reply', () => got.length === 4);
    expect(got).toEqual(['hi', 'extra', 'r1', 'r2']);
    expect(messagesOf(proxy.getExchange(id)!)).toEqual(['< hi', '< extra injected', '> as the app injected', '< r1', '> q2', '< r2']);
    const closed = once(app, 'close');
    app.close(1000);
    await closed;
    await until('ended', () => proxy.getExchange(id)!.state === 'mocked');
    expect(() => proxy.sendWsMessage(id, { to: 'app', text: 'x' })).toThrow(/closed/);
  });

  it('says why it cannot: unknown, not a WebSocket, not ours, closed, invalid, too large', async () => {
    const c = await open();
    const send = (id: string, m: unknown) => () => proxy.sendWsMessage(id, m as never);
    const m = { to: 'app', text: 'x' };
    expect(send('nope', m)).toThrow(/not known any more/);
    const plain = proxy.record({ method: 'GET', url: 'https://a.test/', startedAt: 1, requestHeaders: {}, state: 'completed' });
    expect(send(plain, m)).toThrow(/only be sent on a WebSocket/);
    const native = proxy.record({ method: 'GET', url: 'wss://a.test/', startedAt: 1, requestHeaders: {}, state: 'pending', kind: 'websocket' });
    expect(send(native, m)).toThrow(/does not go through the proxy/);
    expect(send(c.id, { to: 'server' })).toThrow(/needs text or base64/);
    expect(send(c.id, { to: 'server', text: 'a', base64: 'AQ==' })).toThrow(/not both/);
    expect(send(c.id, { to: 'everyone', text: 'a' })).toThrow(/"app" or to "server"/);
    expect(send(c.id, { to: 'server', base64: '*' })).toThrow(/not base64/);
    expect(send(c.id, { to: 'server', text: 'é'.repeat(MB / 2 + 1) })).toThrow(/over 1 MB/);
    expect(send(c.id, { to: 'server', text: 'é'.repeat(MB / 2) })).not.toThrow();
    await until('1 MB', () => c.peerGot.length === 1);
    c.app.close();
    await until('ended', () => c.ex().state === 'completed');
    expect(send(c.id, m)).toThrow(/closed/);
  });

  it('not before the upgrade is answered', async () => {
    const held = http.createServer();
    const sockets: net.Socket[] = [];
    held.on('upgrade', (_q, s: net.Socket) => sockets.push(s));
    held.listen(0, '127.0.0.1');
    await once(held, 'listening');
    const app = new WebSocket(`ws://127.0.0.1:${(held.address() as AddressInfo).port}/slow`, { createConnection: () => net.connect(proxy.port, '127.0.0.1') } as WebSocket.ClientOptions);
    app.on('error', () => undefined);
    const ex = await until('recorded', () => byPath('/slow'));
    expect(() => proxy.sendWsMessage(ex.id, { to: 'app', text: 'x' })).toThrow(/not open yet/);
    app.terminate();
    for (const s of sockets) s.destroy();
    await new Promise((r) => held.close(r));
  });
});

describe('units', () => {
  it('edit and message checks', () => {
    expect(wsEditProblem(undefined)).toBeUndefined();
    expect(wsEditProblem({})).toBeUndefined();
    expect(wsEditProblem([])).toMatch(/object/);
    expect(wsEditProblem({ base64: 'QQ==', drop: undefined })).toBeUndefined();
    expect(wsEditProblem({ status: 200 })).toMatch(/paused at a message/);
    for (const at of [{ dir: 'send', index: 0 }, { dir: 'receive', index: 7 }]) for (const e of [{ at }, { at, drop: true }, { at, text: 'x' }]) expect(wsEditProblem(e)).toBeUndefined();
    for (const at of [null, 1, [], {}, { dir: 'up', index: 0 }, { dir: 'send' }, { dir: 'send', index: -1 }, { dir: 'send', index: 0.5 }, { dir: 'send', index: '0' }]) {
      expect(wsEditProblem({ at, drop: true })).toMatch(/at must name a held message/);
    }
    expect(wsOutgoingProblem(null)).toMatch(/object/);
    expect(wsOutgoingProblem({ to: 'app', base64: Buffer.alloc(MB).toString('base64') })).toBeUndefined();
    expect(wsOutgoingProblem({ to: 'app', base64: Buffer.alloc(MB + 1).toString('base64') })).toMatch(/over 1 MB/);
  });

  // The sockets' own methods run for connections no breakpoint asks for: nothing is wrapped, before or after.
  const fake = () => {
    const calls: string[] = [];
    class Sock {
      readyState = 1;
      send(d: unknown) {
        calls.push(String(d));
      }
      close() {
        this.readyState = 3;
      }
      ping() {}
      pong() {}
      once() {}
    }
    const app = new Sock() as unknown as PacedWs;
    const srv = new Sock() as unknown as PacedWs;
    const ex = { id: 'x', state: 'pending', frames: [], method: 'GET', url: 'ws://a/' } as unknown as Exchange;
    const frames: Frame[] = [];
    const px = {
      breakpointTimeoutMs: 60_000,
      paused: new Map(),
      ruleSpent: () => false,
      countHit: () => undefined,
      book: { addFrame: (_e: Exchange, f: Frame) => frames.push(f), emitChange: () => undefined, addNote: (e: Exchange, t: string) => (e.notes ??= []).push(t), addPhase: () => undefined },
    } as unknown as ProxyContext;
    const held = { bytes: 0 };
    const conn = new WsConnection(px, ex, { app, server: srv, kill: () => undefined }, held);
    const own = () => [app, srv].map((s) => ['send', 'close'].filter((k) => Object.prototype.hasOwnProperty.call(s, k)).join());
    /** What mockttp's pipe does with one message from the app. */
    const fromApp = (m: string) => {
      const d = Buffer.from(m);
      conn.arrived('send', d, false);
      if (srv.readyState === 1) srv.send(d, { binary: false });
    };
    return { conn, ex, px, frames, calls, own, fromApp, held, srv };
  };

  it('no breakpoint: the sockets keep their own send and close; gates come and go with the rules', () => {
    const t = fake();
    t.conn.setBreakpoints([]);
    expect(t.own()).toEqual(['', '']);
    t.fromApp('plain');
    t.conn.setBreakpoints([pause('request')]);
    expect(t.own()).toEqual(['', 'send,close']);
    t.fromApp('held');
    t.conn.setBreakpoints([]);
    expect(t.own()).toEqual(['', 'send,close']); // something waits in it
    t.px.paused.get('x')!.settle({ kind: 'resume' });
    expect(t.own()).toEqual(['', '']);
    expect(t.calls).toEqual(['plain', 'held']);
    expect(t.frames).toHaveLength(2);
  });

  it('small messages count what they cost, not only their payload; one message alone may have the full 8 MB', () => {
    const t = fake();
    t.conn.setBreakpoints([pause('request')]);
    const fit = Math.floor((8 * MB) / (WS_HELD_OVERHEAD_BYTES + 1));
    for (let i = 0; i < fit; i++) t.fromApp('x');
    expect([t.ex.state, t.calls.length, t.held.bytes]).toEqual(['paused-request', 0, fit * (WS_HELD_OVERHEAD_BYTES + 1)]);
    t.fromApp('x');
    expect([t.ex.state, t.calls.length]).toEqual(['pending', fit + 1]);
    expect(t.ex.notes!.join()).toMatch(/More than 8 MB of messages waited/);
    expect(t.held.bytes).toBe(0);

    t.fromApp('y'.repeat(8 * MB));
    expect(t.ex.state).toBe('paused-request');
    t.fromApp('');
    expect(t.ex.state).toBe('pending');
    expect(t.held.bytes).toBe(0);
  });

  it('the total over all connections counts them the same way', () => {
    const t = fake();
    t.conn.setBreakpoints([pause('request')]);
    t.held.bytes = 64 * MB - WS_HELD_OVERHEAD_BYTES; // held by others
    t.fromApp('');
    expect(t.ex.state).toBe('paused-request');
    t.fromApp('');
    expect(t.ex.state).toBe('pending');
    expect(t.held.bytes).toBe(64 * MB - WS_HELD_OVERHEAD_BYTES);
  });
});
