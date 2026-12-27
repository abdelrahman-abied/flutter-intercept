// CONTRACTS §26.7 / §26.14: a HAR file in the panel — our own export back without loss, other tools' files, hostile ones.
import * as fs from 'fs';
import * as path from 'path';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { buildHar } from '../../src/agent/har';
import { MAX_REQUESTS, OpenFileError, parseHar } from '../../src/opened';
import { screenOf } from '../../src/opened/values';

const FIXTURES = path.join(__dirname, 'fixtures', 'har');
const read = (tool: string) => parseHar(fs.readFileSync(path.join(FIXTURES, `${tool}.har`), 'utf8'), `${tool}.har`, 'f1');
const T0 = Date.UTC(2026, 2, 1, 10, 0, 0);

const live = (over: Partial<Exchange>): Exchange => ({
  id: 'live',
  startedAt: T0,
  durationMs: 20,
  method: 'GET',
  url: 'https://api.example.com/users/42?x=1',
  requestHeaders: { host: 'api.example.com', accept: 'application/json' },
  status: 200,
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: { text: '{"id":42,"price":1.0}', encoding: 'utf8' },
  state: 'completed',
  ...over,
});

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  startedDateTime: '2026-03-01T10:00:00.000Z',
  time: 5,
  request: { method: 'GET', url: 'https://api.example.com/a', headers: [] },
  response: { status: 200, headers: [{ name: 'content-type', value: 'application/json' }], content: { size: 2, mimeType: 'application/json', text: '{}' } },
  timings: { send: 0, wait: 5, receive: 0 },
  ...over,
});
const har = (entries: unknown[], log: Record<string, unknown> = {}) => JSON.stringify({ log: { version: '1.2', creator: { name: 'x', version: '1' }, entries, ...log } });
const open = (entries: unknown[]) => parseHar(har(entries), 'x.har', 'f1');

// ------------------------------------------------------------------ our own export

const OURS: Exchange[] = [
  live({ startedAt: T0 + 1, timings: { requestMs: 2, dnsMs: 3, connectMs: 4, tlsMs: 5, sendMs: 0, waitMs: 5, receiveMs: 1 } }),
  live({ startedAt: T0 + 2, timings: { requestMs: 1, reused: true, sendMs: 0, waitMs: 7, receiveMs: 2 } }),
  live({
    startedAt: T0 + 3,
    method: 'POST',
    requestHeaders: { host: 'api.example.com', 'content-type': 'application/json', 'x-list': ['a', 'b'] },
    requestBody: { text: '{"name":"é ☃"}', encoding: 'utf8' },
    status: 201,
    responseHeaders: { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] },
  }),
  live({ startedAt: T0 + 4, responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: Buffer.from([0x89, 0x50, 0xff, 0]).toString('base64'), encoding: 'base64' } }),
  live({ startedAt: T0 + 5, responseBody: { text: '[1,2', encoding: 'utf8', truncated: true } }),
  live({ startedAt: T0 + 6, status: 204, responseHeaders: {}, responseBody: undefined }),
  live({ startedAt: T0 + 7, status: undefined, responseHeaders: undefined, responseBody: undefined, state: 'error', error: 'connect ECONNREFUSED' }),
  live({ startedAt: T0 + 8, status: undefined, responseHeaders: undefined, responseBody: undefined, state: 'aborted' }),
  live({ startedAt: T0 + 9, status: 403, responseHeaders: { 'content-type': 'text/plain' }, responseBody: { text: 'no', encoding: 'utf8' }, state: 'blocked', matchedRuleId: 'r1' }),
  live({ startedAt: T0 + 10, state: 'mocked', matchedRuleId: 'r2', notes: ['Left out connection headers.'] }),
  live({
    startedAt: T0 + 11,
    method: 'POST',
    url: 'https://api.example.com/graphql',
    requestBody: { text: '[]', encoding: 'utf8' },
    graphql: { operationName: 'GetUser', operationType: 'query', persisted: true, batch: 2 },
  }),
  live({
    startedAt: T0 + 12,
    url: 'wss://live.example.com/feed',
    kind: 'websocket',
    status: 101,
    responseHeaders: { upgrade: 'websocket' },
    responseBody: undefined,
    framesDropped: 3,
    frames: [
      { dir: 'send', at: T0 + 100, kind: 'text', text: '{"a":"é"}', size: 10 },
      { dir: 'receive', at: T0 + 120, kind: 'text', size: 0 },
      { dir: 'receive', at: T0 + 130, kind: 'binary', base64: 'AAH//g==', size: 4 },
      { dir: 'receive', at: T0 + 140, kind: 'ping', text: 'ping', size: 4 },
      { dir: 'send', at: T0 + 141, kind: 'pong', text: 'ping', size: 4 },
      { dir: 'send', at: T0 + 150, kind: 'close', text: 'done', size: 4 },
    ],
  }),
  live({
    startedAt: T0 + 13,
    url: 'https://api.example.com/events',
    kind: 'sse',
    responseHeaders: { 'content-type': 'text/event-stream' },
    responseBody: undefined,
    frames: [
      { dir: 'receive', at: T0 + 200, kind: 'event', text: 'one\ntwo', size: 7 },
      { dir: 'receive', at: T0 + 201, kind: 'event', text: '{}', size: 2, event: 'price', id: '7' },
    ],
  }),
  live({
    startedAt: T0 + 14,
    method: 'POST',
    url: 'https://grpc.example.com/shop.Cart/Add',
    kind: 'grpc',
    requestHeaders: { 'content-type': 'application/grpc' },
    responseHeaders: { 'content-type': 'application/grpc' },
    responseBody: undefined,
    grpc: { service: 'shop.Cart', method: 'Add', statusCode: 5, statusMessage: 'no such cart', requestEncoding: 'gzip', messagesSent: 1, messagesReceived: 700, deadlineMs: 5000 },
    responseTrailers: { 'grpc-status': '5', 'x-trace': ['a', 'b'] },
    framesDropped: 2,
    frames: [
      { dir: 'send', at: T0 + 300, kind: 'message', base64: 'CAE=', size: 2, compressed: true },
      { dir: 'receive', at: T0 + 301, kind: 'message', base64: 'CAI=', size: 90_000, truncated: true },
    ],
  }),
  live({
    startedAt: T0 + 15,
    method: 'CONNECT',
    url: 'https://pinned.example.com:443/',
    kind: 'tunnel',
    requestHeaders: {},
    status: undefined,
    responseHeaders: undefined,
    responseBody: undefined,
    learnedPassthrough: { reason: 'pinned', host: 'pinned.example.com', port: 443 },
    needsClientCertificate: { host: 'pinned.example.com', port: 443 },
  }),
  live({ startedAt: T0 + 16, screen: '/orders/{id}', captured: 'vm-profile', requestHeaders: {} }),
];

describe('our own fields, from a file written by hand', () => {
  it('the screen; a cut request and answer', () => {
    const [get, post] = read('flutter-intercept').exchanges;
    expect(get.screen).toBe('/orders/{id}');
    expect(post.screen).toBe('/checkout');
    expect(post.requestBody).toEqual({ text: '{"a":', encoding: 'utf8', truncated: true });
    expect(post.responseBody).toEqual({ text: '[1,2', encoding: 'utf8', truncated: true });
  });

  it('WebSocket messages: whole size, close code, bytes of a ping, and what happened to them here', () => {
    const at = (s: number) => T0 + s * 1000;
    expect(read('flutter-intercept').exchanges[2].frames).toEqual([
      { dir: 'send', at: at(3.1), kind: 'text', text: 'cut', size: 70_000, truncated: true },
      { dir: 'send', at: at(3.2), kind: 'text', text: 'never sent', size: 10, dropped: true },
      { dir: 'receive', at: at(3.3), kind: 'text', text: 'changed', size: 7, edited: true },
      { dir: 'receive', at: at(3.4), kind: 'binary', base64: 'AAE=', size: 2, injected: true },
      { dir: 'send', at: at(3.5), kind: 'ping', base64: '//4=', size: 2 },
      { dir: 'receive', at: at(3.6), kind: 'pong', text: '//4=', size: 4 }, // not marked: a text that looks like base64
      { dir: 'receive', at: at(3.65), kind: 'pong', size: 4, truncated: true }, // redacted
      { dir: 'receive', at: at(3.7), kind: 'close', text: 'bye', size: 5, closeCode: 1001 },
    ]);
  });

  it('gRPC messages: dropped, edited, only the compressed size known', () => {
    expect(read('flutter-intercept').exchanges[3].frames).toEqual([
      { dir: 'send', at: T0 + 4100, kind: 'message', base64: 'CAE=', size: 2, dropped: true },
      { dir: 'send', at: T0 + 4200, kind: 'message', base64: 'CAI=', size: 2, edited: true },
      { dir: 'receive', at: T0 + 4300, kind: 'message', base64: 'CAM=', size: 1, compressed: true, truncated: true, sizeUnknown: true },
    ]);
  });

  const SCREENS: [string, unknown, string | undefined][] = [
    ['an object', { toString: 'x' }, undefined],
    ['a list', ['/a'], undefined],
    ['a number', 7, undefined],
    ['nothing', '', undefined],
    ['only blanks and controls', ' \u0000\u202e\n ', undefined],
    ['only arguments', '#access_token=SECRET', undefined],
    ['a token after #', '/callback#access_token=SECRET&state=1', '/callback'],
    ['a token after ?', '/orders?user=SECRET#x', '/orders'],
    ['control and bidi characters', ' /a\r\n\u001b[31mb\u0085\u2028\u202ec\u2066 ', '/a[31mbc'],
    ['very long', '/'.padEnd(3_000_000, 'x'), '/'.padEnd(200, 'x')],
    ['half a character at the end', `${'x'.repeat(199)}\u{1f600}y`, 'x'.repeat(199)],
    ['a lone surrogate', '/a\ud800', '/a\ufffd'],
  ];
  it.each(SCREENS)('a hostile screen: %s', (_name, screen, shown) => {
    const o = open([entry({ _screen: screen })]);
    expect(o).toMatchObject({ count: 1, skipped: 0, problems: [] });
    expect(o.exchanges[0].screen).toBe(shown);
    expect('screen' in o.exchanges[0]).toBe(shown !== undefined);
  });

  it("the same rules as the proxy's own", () => {
    // not exported by the package; the built file has it
    const { cleanScreen } = require(path.join(__dirname, '../../../proxy/dist/trace.js')) as { cleanScreen(v: unknown): string | undefined };
    for (const [name, screen] of SCREENS) expect(screenOf(screen), name).toBe(cleanScreen(screen));
    for (let c = 0; c < 0x3000; c++) {
      const s = `/a${String.fromCharCode(c)}b`;
      expect(screenOf(s)).toBe(cleanScreen(s));
    }
  });

  it('a short name does not keep a long text in memory', () => {
    // V8 has slices of 13 characters and more point into their parent
    const name = '/a-screen-name-long-enough';
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    gc();
    const before = process.memoryUsage().heapUsed;
    const kept: (string | undefined)[] = [];
    for (let i = 100; i < 200; i++) kept.push(screenOf(JSON.parse(`"${name}?${String(i).repeat(1_000_000)}"`)));
    gc();
    const more = process.memoryUsage().heapUsed - before; // before the names are compared: V8 lets go of the long texts then
    expect(new Set(kept)).toEqual(new Set([name]));
    expect(more).toBeLessThan(30e6); // kept: 300 MB
  });

  it('marks of a message count only as `true`', () => {
    const [e] = open([entry({ _webSocketMessages: [{ type: 'send', opcode: 1, data: 'a', dropped: 'true', edited: 1, injected: {}, sizeUnknown: true }] })]).exchanges;
    expect(e.frames).toEqual([{ dir: 'send', at: T0, kind: 'text', text: 'a', size: 1 }]);
  });
});

describe('our own export opens again', () => {
  it('gives back every exchange with all that HAR holds of it', () => {
    const o = parseHar(JSON.stringify(buildHar(OURS, { redact: false })), 'export.har', 'f1');
    expect(o).toMatchObject({ kind: 'har', count: OURS.length, skipped: 0, problems: [] });
    expect(o.exchanges).toEqual(OURS.map((e, i) => ({ ...JSON.parse(JSON.stringify(e)), id: `open-f1-${i + 1}` })));
  });

  it('exports the same file again', () => {
    const once = buildHar(OURS, { redact: false });
    expect(buildHar(parseHar(JSON.stringify(once), 'export.har', 'f1').exchanges, { redact: false })).toEqual(once);
  });

  it('opens a redacted export: what was left out is marked, nothing is skipped', () => {
    const list = [...OURS, live({ startedAt: T0 + 17, url: 'https://user:pw@api.example.com/x?access_token=abcdefghijklmnop', requestHeaders: { authorization: 'Bearer abc' } })];
    const o = parseHar(JSON.stringify(buildHar(list, { redact: true })), 'export.har', 'f1');
    expect(o).toMatchObject({ count: list.length, skipped: 0 });
    const ws = o.exchanges.find((e) => e.kind === 'websocket')!;
    expect(ws.frames![2]).toEqual({ dir: 'receive', at: T0 + 130, kind: 'binary', size: 4, truncated: true });
    expect(o.exchanges.find((e) => e.kind === 'grpc')!.frames![0]).toMatchObject({ kind: 'message', size: 2, truncated: true });
    expect(o.exchanges.at(-1)!.requestHeaders).toEqual({ authorization: '[redacted]' });
    expect(JSON.stringify(o)).not.toContain('abcdefghijklmnop');
  });

  it('a request that was still open is over: nothing in a file can be resumed', () => {
    const open: Exchange[] = (['pending', 'paused-request', 'paused-response'] as const).map((state, i) => live({ startedAt: T0 + i, state, durationMs: undefined, status: undefined, responseHeaders: undefined, responseBody: undefined }));
    const o = parseHar(JSON.stringify(buildHar(open, { redact: false })), 'x.har', 'f1');
    expect(o.exchanges.map((e) => e.state)).toEqual(['aborted', 'aborted', 'aborted']);
    expect(o.exchanges[0].notes).toEqual(['Had no complete answer yet when the file was written.']);
  });

  it('phases a breakpoint and a delay added come back as one (HAR has one place for them)', () => {
    const e = live({ timings: { requestMs: 1, pausedMs: 20, delayMs: 300, sendMs: 0, waitMs: 1, receiveMs: 0 } });
    const o = parseHar(JSON.stringify(buildHar([e], { redact: false })), 'x.har', 'f1');
    expect(o.exchanges[0].timings).toEqual({ requestMs: 321, sendMs: 0, waitMs: 1, receiveMs: 0 });
  });
});

// ------------------------------------------------------------------ other tools

describe('files of other tools', () => {
  it('Chrome', () => {
    const o = read('chrome');
    expect(o).toMatchObject({ name: 'chrome.har', count: 5, skipped: 1 });
    expect(o.problems).toEqual([
      '1 entry was left out: no http(s) or WebSocket address (for example data: or blob:).',
      "The file doesn't hold the body of 1 answer (the tool that wrote it left it out).",
    ]);
    const [list, graphql, ws, image, failed] = o.exchanges;
    expect(list).toEqual({
      id: 'open-f1-1',
      startedAt: T0 + 120,
      durationMs: 84.31500000005849,
      method: 'GET',
      url: 'https://api.example.com/v1/items?page=1',
      requestHeaders: { accept: 'application/json', origin: 'https://app.example.com' }, // no `:authority` and the like
      status: 200,
      responseHeaders: { 'content-type': 'application/json; charset=utf-8', 'set-cookie': ['a=1; Path=/', 'b=2; Path=/'], vary: 'origin' },
      responseBody: { text: '{"items":[{"id":1},{"id":2}]}', encoding: 'utf8' },
      state: 'completed',
      timings: { requestMs: 4.2, dnsMs: 10.1, connectMs: 11.75, tlsMs: 20.5, sendMs: 0.28, waitMs: 30.4, receiveMs: 7.085 },
    });
    expect(graphql).toMatchObject({ graphql: { operationName: 'GetUser', operationType: 'query' }, responseBody: { text: '{"data":{"me":{"id":1}}}', encoding: 'utf8' } });
    expect(ws).toMatchObject({ kind: 'websocket', url: 'wss://live.example.com/feed', status: 101 });
    expect(ws.frames).toEqual([
      { dir: 'send', at: T0 + 610, kind: 'text', text: '{"subscribe":"prices"}', size: 22 },
      { dir: 'receive', at: T0 + 731, kind: 'text', text: '{"price":12.5}', size: 14 },
      { dir: 'receive', at: T0 + 1100, kind: 'binary', base64: 'AAEC/w==', size: 4 },
    ]);
    expect(image.responseBody).toBeUndefined();
    expect(image.notes).toEqual(["The file doesn't hold the body of this answer.", "Answered from the browser's cache."]);
    expect(failed).toMatchObject({ state: 'error', error: 'net::ERR_NAME_NOT_RESOLVED' });
    expect(failed.status).toBeUndefined();
  });

  it('Firefox', () => {
    const [login, bin] = read('firefox').exchanges;
    expect(login).toMatchObject({ startedAt: T0 + 50, status: 204, requestBody: { text: 'user=ann&note=a%20b', encoding: 'utf8' }, responseHeaders: { 'set-cookie': ['s=1', 't=2'] } });
    expect(bin).toMatchObject({ responseBody: { text: 'AAH//g==', encoding: 'base64' }, timings: { connectMs: 9, tlsMs: 12 } });
  });

  it('Safari', () => {
    const [me, gone] = read('safari').exchanges;
    expect(me).toMatchObject({ requestHeaders: { accept: 'application/json' }, responseBody: { text: '{"name":"é"}' }, timings: { connectMs: 12, tlsMs: 18 } });
    expect(gone).toMatchObject({ state: 'error', error: 'The file has no answer for this request.' });
  });

  it('Charles: byte order mark, a tunnel, form fields only, oldest first', () => {
    const o = read('charles');
    expect(o).toMatchObject({ count: 2, skipped: 0 });
    const [tunnel, order] = o.exchanges;
    expect(tunnel).toMatchObject({ id: 'open-f1-1', kind: 'tunnel', method: 'CONNECT', startedAt: T0 - 1000 });
    expect(order).toMatchObject({ id: 'open-f1-2', requestBody: { text: 'sku=A%26B&note=two%20words' }, responseBody: { text: '{"id":7}', encoding: 'utf8' } });
    expect(order.notes).toEqual(["The body was put together from the form's fields in the file."]);
  });

  it('Proxyman: a form whose files are not in the file', () => {
    const [put] = read('proxyman').exchanges;
    expect(put.requestBody).toBeUndefined();
    expect(put.notes).toEqual(["The file lists the form's fields but doesn't hold the body itself."]);
    expect(put.responseBody).toEqual({ text: '{"ok":true}', encoding: 'utf8' });
  });

  it('mitmproxy: microseconds, a WebSocket under its https address', () => {
    const [item, ws] = read('mitmproxy').exchanges;
    expect(item).toMatchObject({ startedAt: T0 + 123, timings: { connectMs: 10.5, tlsMs: 21.5 } });
    expect(ws).toMatchObject({ kind: 'websocket', url: 'wss://live.example.com/socket' });
    expect(ws.frames!.map((f) => [f.dir, f.text])).toEqual([['receive', 'hello'], ['send', 'bye']]);
  });

  it('Postman: next to nothing in it', () => {
    const [e] = read('postman').exchanges;
    expect(e).toMatchObject({ method: 'GET', url: 'http://api.example.com:8080/health%20check', requestHeaders: {}, responseHeaders: { 'content-type': 'application/json' } });
  });

  it('messages with a close code and a size of their own', () => {
    const [e] = open([entry({ _webSocketMessages: [
      { type: 'receive', time: T0 / 1000, opcode: 1, data: 'ab', size: 70_000 },
      { type: 'receive', time: T0, opcode: 8, data: 'bye', closeCode: 1001, size: 5 },
    ] })]).exchanges;
    expect(e.frames).toEqual([
      { dir: 'receive', at: T0, kind: 'text', text: 'ab', size: 70_000, truncated: true },
      { dir: 'receive', at: T0, kind: 'close', text: 'bye', closeCode: 1001, size: 5 },
    ]);
  });
});

// ------------------------------------------------------------------ hostile input

describe('no HAR at all', () => {
  it.each([
    ['', 'the file is empty.'],
    ['  \n', 'the file is empty.'],
    ['SECRET-CANARY not json', 'it is not a HAR file (its content is not valid JSON; an incomplete download looks like that too).'],
    ['{"log":{"entries":[{"SECRET-CANARY":', 'it is not a HAR file (its content is not valid JSON; an incomplete download looks like that too).'],
    ['null', 'it is not a HAR file (it has no list of requests, "log.entries").'],
    ['"SECRET-CANARY"', 'it is not a HAR file (it has no list of requests, "log.entries").'],
    ['[]', 'it is not a HAR file (it has no list of requests, "log.entries").'],
    ['{"log":[]}', 'it is not a HAR file (it has no list of requests, "log.entries").'],
    ['{"log":{"entries":{}}}', 'it is not a HAR file (it has no list of requests, "log.entries").'],
    ['{"version":2,"name":"SECRET-CANARY","entries":[]}', 'it is a Flutter Intercept recording, not a HAR file. Open it from "Recordings".'],
  ])('%j', (text, why) => {
    const go = () => parseHar(text, '/home/ann/a b.har', 'f1');
    expect(go).toThrow(OpenFileError);
    expect(go).toThrow(`"a b.har" can't be opened: ${why}`);
  });

  it('a list without requests is one', () => {
    expect(open([])).toMatchObject({ count: 0, skipped: 0, problems: ['The file holds no requests.'], exchanges: [] });
  });
});

describe('bad entries are left out and counted', () => {
  const request = (over: Record<string, unknown>) => entry({ request: { method: 'GET', url: 'https://a.example.com/', headers: [], ...over } });
  it.each<[string, unknown]>([
    ['null', null],
    ['a text', 'SECRET-CANARY'],
    ['a list', [1]],
    ['no request', entry({ request: undefined })],
    ['a method that is none', request({ method: 'GE T' })],
    ['a method that is an object', request({ method: { toUpperCase: 1 } })],
    ['no URL', request({ url: undefined })],
    ['a URL without a host', request({ url: 'https:///SECRET-CANARY' })],
    ['a relative URL', request({ url: '/users' })],
    ['a file URL', request({ url: 'file:///etc/passwd' })],
    ['a script URL', request({ url: 'javascript:alert(1)//https://a.example.com' })],
    ['a URL that is no URL', request({ url: 'https://[SECRET-CANARY' })],
    ['a huge URL', request({ url: `https://a.example.com/${'x'.repeat(70_000)}` })],
    ['no time', entry({ startedDateTime: undefined })],
    ['a time that is none', entry({ startedDateTime: 'yesterday' })],
    ['a number as text (Date.parse takes it)', entry({ startedDateTime: '1' })],
    ['month 13', entry({ startedDateTime: '2026-13-01T10:00:00Z' })],
    ['a time before 1970', entry({ startedDateTime: '1969-12-31T00:00:00Z' })],
  ])('%s', (_name, bad) => {
    const o = open([entry(), bad, entry()]);
    expect(o).toMatchObject({ count: 2, skipped: 1 });
    expect(o.exchanges.map((e) => e.id)).toEqual(['open-f1-1', 'open-f1-2']);
    expect(o.problems).toHaveLength(1);
    expect(JSON.stringify(o)).not.toContain('SECRET-CANARY');
  });
});

describe('odd values cost the value, not the request', () => {
  const one = (over: Record<string, unknown>) => {
    const o = open([entry(over)]);
    expect(o).toMatchObject({ count: 1, skipped: 0 });
    return o.exchanges[0];
  };
  const response = (over: Record<string, unknown>) => one({ response: { status: 200, headers: [{ name: 'a', value: 'b' }], content: {}, ...over } });

  it('header names of the prototype, pseudo headers, wrong types, line breaks, other case', () => {
    const headers = [
      { name: '__proto__', value: 'evil' },
      { name: 'constructor', value: 'evil' },
      { name: 'prototype', value: 'evil' },
      { name: ':path', value: '/x' },
      { name: 'X-A', value: 'one' },
      { name: 'x-a', value: 'two\r\nx-injected: 1' },
      { name: 'Content-Length', value: 12 },
      { name: 'x-obj', value: { a: 1 } },
      { name: 'x bad', value: '1' },
      { name: '', value: '1' },
      { name: 7, value: '1' },
      null,
      'x: y',
    ];
    const e = one({ request: { method: 'GET', url: 'https://a.example.com/', headers } });
    expect(e.requestHeaders).toEqual({ 'x-a': ['one', 'two x-injected: 1'], 'content-length': '12' });
    expect(Object.getPrototypeOf(e.requestHeaders)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).evil).toBeUndefined();
  });

  it('own keys called __proto__ anywhere change nothing', () => {
    const text = har([entry()]).replace('"timings"', '"__proto__":{"_state":"mocked","_error":"evil"},"timings"');
    expect(parseHar(text, 'x', 'f1').exchanges[0]).toMatchObject({ state: 'completed' });
    expect(parseHar(text, 'x', 'f1').exchanges[0].error).toBeUndefined();
  });

  it('negative and absurd numbers', () => {
    const e = one({ time: -1, timings: { blocked: -1, dns: -5, connect: 1e300, ssl: '3', send: null, wait: -0.5, receive: 2 } });
    expect(e.durationMs).toBeUndefined();
    expect(e.timings).toEqual({ receiveMs: 2 });
    expect(one({ timings: 'x' }).timings).toBeUndefined();
  });

  it.each([0, -1, 99, 1000, 200.5, '200', null, undefined])('status %j is no answer', (status) => {
    const e = response({ status });
    expect(e.status).toBeUndefined();
    expect(e.state).toBe('error');
  });

  it('a response that is missing or something else', () => {
    for (const r of [undefined, null, [], 'x', 5]) expect(one({ response: r })).toMatchObject({ state: 'error', requestHeaders: {} });
  });

  it('base64 that is none is shown as text, with a note; with line breaks it is one', () => {
    const o = open([entry({ response: { status: 200, headers: [], content: { text: 'not base64!', encoding: 'base64' } } })]);
    expect(o.exchanges[0]).toMatchObject({ responseBody: { text: 'not base64!', encoding: 'utf8' }, notes: ['A body is marked as base64 in the file but is not; shown as text.'] });
    expect(o.problems).toEqual(["1 body is marked as base64 but isn't; shown as text."]);
    expect(response({ content: { text: 'eyJp\r\nZCI6\nN30=', encoding: 'BASE64' } }).responseBody).toEqual({ text: '{"id":7}', encoding: 'utf8' });
    for (const text of ['abc', 'ab=c', '=abc', 'a===', '\u00e9\u00e9\u00e9\u00e9']) expect(response({ content: { text, encoding: 'base64' } }).responseBody).toEqual({ text, encoding: 'utf8' });
  });

  it('a body over 5 MB is cut at a character and marked, text and binary', () => {
    const cap = 5 * 1024 * 1024;
    const text = response({ content: { text: 'é'.repeat(cap / 2 + 10) } }).responseBody!;
    expect(text.truncated).toBe(true);
    expect(Buffer.byteLength(text.text)).toBe(cap);
    const odd = response({ content: { text: `a${'é'.repeat(cap / 2 + 10)}` } }).responseBody!;
    expect(Buffer.byteLength(odd.text)).toBe(cap - 1);
    expect(odd.text.endsWith('é')).toBe(true);
    const bin = response({ content: { text: Buffer.alloc(cap + 9, 0xff).toString('base64'), encoding: 'base64' } }).responseBody!;
    expect([bin.encoding, bin.truncated, Buffer.from(bin.text, 'base64').length]).toEqual(['base64', true, cap]);
    expect(response({ content: { text: 'a'.repeat(cap) } }).responseBody!.truncated).toBeUndefined();
  });

  it('messages: only the newest 500, each at most 64 KB, unknown kinds left out', () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ type: 'receive', time: T0 / 1000 + i, opcode: 1, data: String(i) }));
    const e = one({ _webSocketMessages: [...many, { type: 'error', opcode: -1, data: 'x' }, { type: 'send', opcode: 77, data: 'x' }, 5, null] });
    expect(e.frames!.length + e.framesDropped!).toBeGreaterThanOrEqual(1200);
    expect(e.frames!.length).toBeLessThanOrEqual(500);
    expect(e.frames!.at(-1)!.text).toBe('1199');
    const big = one({ _webSocketMessages: [{ type: 'send', opcode: 1, data: 'x'.repeat(100_000) }, { type: 'send', opcode: 2, data: Buffer.alloc(100_000, 1).toString('base64') }, { type: 'send', opcode: 2, data: '???' }] });
    expect(big.frames![0]).toMatchObject({ size: 100_000, truncated: true, at: T0 });
    expect(big.frames![0].text).toHaveLength(65_536);
    expect(Buffer.from(big.frames![1].base64!, 'base64')).toHaveLength(65_536);
    expect(big.frames![2]).toEqual({ dir: 'send', at: T0, kind: 'text', text: '???', size: 3 });
  });

  it('our own fields with wrong values', () => {
    const e = one({
      _state: 'paused', _matchedRuleId: { a: 1 }, _error: 5, _framesDropped: -4, _graphql: 'x', _captured: 'other', _notes: [1, 'ok', 'x'.repeat(5000), '\u0007'],
      _learnedPassthrough: { reason: 'evil', host: 'a', port: 1 }, _needsClientCertificate: { host: 'a', port: 99999 }, _grpc: 'x', _eventSourceMessages: 'x',
    });
    expect(e).toEqual({
      id: 'open-f1-1', startedAt: T0, durationMs: 5, method: 'GET', url: 'https://api.example.com/a', requestHeaders: {}, status: 200,
      responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{}', encoding: 'utf8' }, state: 'completed',
      timings: { sendMs: 0, waitMs: 5, receiveMs: 0 }, notes: ['ok', 'x'.repeat(300)],
    });
  });
});

describe('limits and texts', () => {
  it('20 000 requests; the rest is counted and said', () => {
    const small = { startedDateTime: '2026-03-01T10:00:00Z', request: { method: 'GET', url: 'https://a.example.com/' } };
    const o = open(Array.from({ length: MAX_REQUESTS + 7 }, () => small));
    expect(o).toMatchObject({ count: MAX_REQUESTS, skipped: 7 });
    expect(o.problems).toContain('Only the first 20,000 requests are shown; 7 more are in the file.');
    expect(o.exchanges.at(-1)!.id).toBe(`open-f1-${MAX_REQUESTS}`);
  });

  it('at most 5 problems, and never a word of the file', () => {
    const c = 'SECRET-CANARY';
    const bad = [
      c,
      entry({ startedDateTime: c }),
      entry({ request: { method: 'GET', url: `blob:${c}` } }),
      entry({ response: { status: 200, content: { size: 9, mimeType: c } } }),
      entry({ response: { status: 200, content: { text: `${c}!`, encoding: 'base64' } } }),
      entry({ response: { status: 200, content: { text: c.repeat(500_000) } } }),
      entry({ request: { method: c.repeat(9), url: 'https://a.example.com' } }),
    ];
    const o = open(bad);
    expect(o.problems).toHaveLength(5);
    expect(o.problems.join()).not.toContain(c);
  });

  it('oldest first; the same time keeps the order of the file', () => {
    const at = (s: number, p: string) => entry({ startedDateTime: `2026-03-01T10:00:0${s}Z`, request: { method: 'GET', url: `https://a.example.com/${p}` } });
    expect(open([at(3, 'c'), at(1, 'a1'), at(1, 'a2'), at(2, 'b')]).exchanges.map((e) => e.url.split('/').pop())).toEqual(['a1', 'a2', 'b', 'c']);
  });

  it('the shown name is one line without folders', () => {
    const name = (n: string) => parseHar(har([]), n, 'f1').name;
    expect(name('/Users/x/My traffic.har')).toBe('My traffic.har');
    expect(name('C:\\tmp\\a\u0000\nb.har')).toBe('a b.har');
    expect(name('')).toBe('HAR file');
    expect(name('n'.repeat(5000))).toHaveLength(200);
  });
});

describe('any file', () => {
  /** What the panel and the host rely on, whatever the file says. */
  function check(e: Exchange, i: number): void {
    expect(e.id).toBe(`open-f1-${i + 1}`);
    expect(Number.isFinite(e.startedAt) && e.startedAt >= 0).toBe(true);
    expect(e.durationMs === undefined || (Number.isFinite(e.durationMs) && e.durationMs >= 0)).toBe(true);
    expect(e.method).toMatch(/^[!-~]{1,32}$/);
    expect(['http:', 'https:', 'ws:', 'wss:']).toContain(new URL(e.url).protocol);
    expect(['completed', 'mocked', 'blocked', 'aborted', 'error']).toContain(e.state);
    expect(e.status === undefined || (Number.isInteger(e.status) && e.status >= 100)).toBe(true);
    for (const h of [e.requestHeaders, e.responseHeaders ?? {}, e.responseTrailers ?? {}]) {
      for (const v of Object.values(h).flat()) expect(typeof v === 'string' && !/[\r\n]/.test(v)).toBe(true);
    }
    for (const b of [e.requestBody, e.responseBody]) if (b) expect([typeof b.text, ['utf8', 'base64'].includes(b.encoding)]).toEqual(['string', true]);
    for (const f of e.frames ?? []) expect([Number.isFinite(f.at), Number.isSafeInteger(f.size), f.dir === 'send' || f.dir === 'receive']).toEqual([true, true, true]);
    for (const v of Object.values(e.timings ?? {})) expect(v === true || (typeof v === 'number' && v >= 0)).toBe(true);
  }

  it('valid files with random values put in random places never throw and never give a broken exchange', () => {
    let seed = 20261225;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const junk: unknown[] = [null, true, 0, -1, 1e308, '', 'x', '__proto__', '\u0000\r\n', '\ud800', [], {}, [[]], { name: 'a' }, { __proto__: null, toString: 1 }, 'https://b.example.com/%', 'a'.repeat(2000), -0.1, 2 ** 53];
    const base = [
      ...(buildHar(OURS, { redact: false }) as { log: { entries: unknown[] } }).log.entries,
      ...['chrome', 'firefox', 'proxyman'].flatMap((t) => (JSON.parse(fs.readFileSync(path.join(FIXTURES, `${t}.har`), 'utf8')) as { log: { entries: unknown[] } }).log.entries),
    ];
    const mutate = (v: unknown): void => {
      if (typeof v !== 'object' || v === null) return;
      const keys = Object.keys(v);
      if (!keys.length) return;
      const k = keys[rnd(keys.length)];
      const o = v as Record<string, unknown>;
      if (rnd(3) === 0 || typeof o[k] !== 'object' || o[k] === null) o[k] = junk[rnd(junk.length)];
      else mutate(o[k]);
    };
    for (let round = 0; round < 300; round++) {
      const entries = JSON.parse(JSON.stringify(base)) as unknown[];
      for (const e of entries) for (let n = rnd(4); n >= 0; n--) mutate(e);
      const o = open(entries);
      expect(o.count + o.skipped).toBe(entries.length);
      expect(o.problems.length).toBeLessThanOrEqual(5);
      o.exchanges.forEach(check);
    }
    expect(Object.keys(Object.prototype)).toEqual([]);
  });
});
