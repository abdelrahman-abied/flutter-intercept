// CONTRACTS §27.1: what a WebSocket mock may be, and how a recorded connection becomes one. Pure.
import { describe, expect, it } from 'vitest';
import type { Exchange, Frame, Rule, WsMockMessage } from '../src';
import { ruleFromExchange, ruleProblem, wsMockPieces, wsMockProblem, wsMockRuleProblem, type WsMockAction } from '../src/rules';
import { bestOfMs, budget } from './timing';

const KB = 1024;
const mock = (a: Omit<WsMockAction, 'kind'>): WsMockAction => ({ kind: 'wsMock', ...a });
const rule = (action: unknown, url = 'ws://live.example/*'): Rule => ({ id: 'm', enabled: true, match: { url }, action: action as Rule['action'] });
const reply = (text: string, more: object = {}) => mock({ replies: [{ messages: [{ text, ...more }] }] });
const many = <T,>(n: number, v: T): T[] => Array.from({ length: n }, () => v);

describe('what a WebSocket mock may be', () => {
  it.each<[string, Omit<WsMockAction, 'kind'>]>([
    ['nothing at all: it accepts the connection and stays silent', {}],
    ['100 messages, 50 replies', { onOpen: many(100, { text: 'x' }), replies: many(50, { messages: [] }) }],
    ['the largest message, in UTF-8', { onOpen: [{ text: 'é'.repeat(128 * KB) }] }],
    ['the largest binary message', { onOpen: [{ base64: Buffer.alloc(256 * KB).toString('base64') }] }],
    ['1 MB together', { onOpen: many(4, { text: 'x'.repeat(256 * KB) }) }],
    ['the longest times', { onOpen: [{ text: 'x', delayMs: 60_000 }], repeat: { messages: [{ text: 'x' }], everyMs: 3_600_000, times: 1 }, close: { afterMs: 3_600_000, code: 4999, reason: 'é'.repeat(61) } }],
    ['the shortest', { onOpen: [{ text: '', delayMs: 0 }], repeat: { messages: [{ text: 'x' }], everyMs: 50 }, close: { afterMs: 0, code: 1000 } }],
    ['200 characters, 20 values', { replies: [{ contains: 'é'.repeat(200), messages: [{ text: '{{$.a}}'.repeat(20) }], times: 3 }] }],
    ['a subprotocol', { protocol: 'graphql-transport-ws' }],
    ['{{ that names no value', { onOpen: [{ text: '{{name}} {{' }] }],
  ])('%s', (_, a) => {
    expect(wsMockProblem(mock(a))).toBeUndefined();
    expect(ruleProblem(rule(mock(a)))).toBeUndefined();
  });

  it.each<[string, unknown, RegExp]>([
    ['a list', { onOpen: { text: 'x' } }, /onOpen: expected a list/],
    ['101 messages', { onOpen: many(101, { text: 'x' }) }, /onOpen: at most 100 messages/],
    ['51 replies', { replies: many(51, { messages: [] }) }, /at most 50 replies/],
    ['neither text nor base64', { onOpen: [{ text: 'a' }, {}] }, /onOpen, message 2: The message needs text or base64/],
    ['both', { onOpen: [{ text: 'a', base64: 'YQ==' }] }, /either text or base64/],
    ['no base64', { onOpen: [{ base64: 'a b' }] }, /not base64/],
    ['text that is none', { onOpen: [{ text: 5 }] }, /must be text/],
    ['null', { onOpen: [null] }, /message 1 must be an object/],
    ['a message over 256 KB in UTF-8', { onOpen: [{ text: 'é'.repeat(128 * KB + 1) }] }, /over 256 KB/],
    ['a binary message over 256 KB', { onOpen: [{ base64: Buffer.alloc(256 * KB + 1).toString('base64') }] }, /over 256 KB/],
    ['over 1 MB together', { onOpen: many(4, { text: 'x'.repeat(256 * KB) }), repeat: { messages: [{ text: 'x' }], everyMs: 50 } }, /at most 1 MB together/],
    ['a long delay', { onOpen: [{ text: 'x', delayMs: 60_001 }] }, /delayMs must be .* 60000/],
    ['a delay that is no number', { onOpen: [{ text: 'x', delayMs: '5' }] }, /delayMs/],
    ['a negative delay', { onOpen: [{ text: 'x', delayMs: -1 }] }, /delayMs/],
    ['a setting misspelt', { onOpen: [{ text: 'x', delay: 5 }] }, /unknown setting "delay" \(text, base64, delayMs\)/],
    ['a setting misspelt further up', { onopen: [] }, /unknown setting "onopen"/],
    ['a long contains', { replies: [{ contains: 'x'.repeat(201), messages: [] }] }, /Reply 1: contains must be text of at most 200/],
    ['a reply without messages', { replies: [{ contains: 'x' }] }, /Reply 1: expected a list/],
    ['no times', { replies: [{ messages: [], times: 0 }] }, /Reply 1: times/],
    ['repeat too often', { repeat: { messages: [{ text: 'x' }], everyMs: 49 } }, /everyMs must be .* from 50/],
    ['repeat nothing', { repeat: { messages: [], everyMs: 50 } }, /at least one message/],
    ['close too late', { close: { afterMs: 3_600_001 } }, /afterMs/],
    ['a reserved close code', { close: { afterMs: 1, code: 1006 } }, /code must be 1000 or 3000–4999/],
    ['a long reason', { close: { afterMs: 1, reason: 'é'.repeat(62) } }, /at most 123 bytes/],
    ['a subprotocol that is a list', { protocol: 'a, b' }, /name of one subprotocol/],
    ['a line break in it', { protocol: 'a\r\nx-evil: 1' }, /name of one subprotocol/],
    ['a value in onOpen', { onOpen: [{ text: 'id {{$.id}}' }] }, /onOpen, message 1: \{\{\$\.id\}\} .* works in replies only/],
    ['a value in repeat', { repeat: { messages: [{ text: '{{ $.id }}' }], everyMs: 50 } }, /replies only/],
    ['21 values', { replies: [{ messages: [{ text: '{{$.a}}'.repeat(21) }] }] }, /at most 20 values/],
    ['many values with one path', { replies: [{ messages: [{ text: '{{$.a[*]}}' }] }] }, /without \*/],
    ['a path that is none', { replies: [{ messages: [{ text: '{{$.a[}}' }] }] }, /Reply 1, message 1: /],
  ])('not: %s', (_, a, why) => {
    const action = { kind: 'wsMock', ...(a as object) } as WsMockAction;
    expect(wsMockProblem(action)).toMatch(why);
    expect(ruleProblem(rule(action))).toMatch(why); // the same check for the panel, a shared file and an agent
  });

  it('only with a pattern for WebSockets, and never as a step of a sequence', () => {
    for (const url of ['ws://live.example/*', 'WSS://live.example/*', ' wss://*']) expect(wsMockRuleProblem(rule(mock({}), url))).toBeUndefined();
    for (const url of ['*', 'https://live.example/*', '/ws:/', '', '**/feed']) expect(ruleProblem(rule(mock({}), url))).toMatch(/starts with ws:\/\/ or wss:\/\//);
    expect(wsMockRuleProblem(rule({ kind: 'block' }, '*'))).toBeUndefined();
    expect(ruleProblem(rule({ kind: 'sequence', steps: [{ action: mock({}) }] }, '*'))).toMatch(/step 1/i);
  });

  it('a hostile rule is refused quickly', () => {
    const texts = ['{{'.repeat(128 * KB), '{{$'.repeat(80 * KB), '{{$.a}}'.repeat(36 * KB), `{{$${'['.repeat(200 * KB)}}}`];
    for (const text of texts) {
      expect(bestOfMs(() => wsMockProblem(reply(text)))).toBeLessThan(budget(100));
      expect(wsMockPieces(text).filter((_, i) => !(i % 2)).join('').length).toBeLessThanOrEqual(text.length);
    }
    expect(wsMockProblem(JSON.parse('{"kind":"wsMock","__proto__":[],"onOpen":[]}') as WsMockAction)).toMatch(/unknown setting "__proto__"/);
  });
});

it('the values in a text: literal text and paths in turn', () => {
  expect(wsMockPieces('no value')).toEqual(['no value']);
  expect(wsMockPieces('{"id":{{$.id}},"to":"{{ $.user.name }}"}')).toEqual(['{"id":', '$.id', ',"to":"', '$.user.name', '"}']);
  expect(wsMockPieces('{{{$.id}}}')).toEqual(['{', '$.id', '}']);
  expect(wsMockPieces('{{name}} {{$.id')).toEqual(['{{name}} {{$.id']);
  expect(wsMockPieces('')).toEqual(['']);
});

describe('"Mock this" on a recorded WebSocket', () => {
  let clock = 0;
  const f = (dir: 'send' | 'receive', data: string | Buffer, over: Partial<Frame> = {}): Frame => ({
    dir,
    at: (clock += 10),
    ...(typeof data === 'string' ? { kind: 'text', text: data, size: Buffer.byteLength(data) } : { kind: 'binary', base64: data.toString('base64'), size: data.length }),
    ...over,
  });
  const sent = (data: string | Buffer, over?: Partial<Frame>) => f('send', data, over);
  const got = (data: string | Buffer, over?: Partial<Frame>) => f('receive', data, over);
  const ws = (frames: Frame[], over: Partial<Exchange> = {}): Exchange => ({ id: 'e', kind: 'websocket', method: 'GET', url: 'wss://live.example/feed?token=t', requestHeaders: {}, startedAt: 0, state: 'completed', frames, ...over });
  const made = (e: Exchange) => {
    const notes: string[] = [];
    const r = ruleFromExchange(e, 'mock', 'new', (n) => notes.push(n));
    expect(ruleProblem(r)).toBeUndefined();
    return { rule: r, action: r.action as WsMockAction, notes };
  };

  it('the greeting, then an answer for each kind of message; the id becomes a value', () => {
    const { rule: r, action, notes } = made(
      ws([
        got('welcome'),
        sent('{"type":"subscribe","id":7,"topic":"a"}'),
        got('{"type":"subscribed", "id": 7}'),
        got('{"type":"price","value":1}'),
        sent('{"id":"p-1","type":"ping"}'),
        got('{"type":"pong","id":"p-1"}'),
        sent('{"id":"p-2","type":"ping"}'),
        got('{"type":"pong","id":"p-2"}'),
        sent('hello'),
        got('hi'),
      ]),
    );
    expect(r).toMatchObject({ id: 'new', enabled: true, name: 'wsMock GET /feed', match: { method: 'GET', url: 'wss://live.example/feed*' } });
    expect(action).toEqual({
      kind: 'wsMock',
      onOpen: [{ text: 'welcome' }],
      replies: [
        { contains: '"type":"subscribe"', messages: [{ text: '{"type":"subscribed", "id": {{$.id}}}' }, { text: '{"type":"price","value":1}' }] },
        { contains: '"type":"ping"', messages: [{ text: '{"type":"pong","id":"{{$.id}}"}' }] },
        { contains: 'hello', messages: [{ text: 'hi' }] },
      ],
    });
    expect(notes).toEqual([]);
  });

  it('the raw text of the first key that says the kind, as the app writes it', () => {
    const contains = (text: string) => made(ws([sent(text), got('ok')])).action.replies![0].contains;
    expect(contains('{ "op" : "sub", "event" : "x" }')).toBe('"event" : "x"');
    expect(contains('{"type":{"a":1},"cmd":5}')).toBe('"cmd":5'); // an object says no kind
    expect(contains('{"type":null,"a":1}')).toBe('{"type":null,"a":1}');
    expect(contains('{"data":{"type":"inner"}}')).toBe('{"data":{"type":"inner"}}'); // not one further down
    expect(contains('{"type":"a","type":"b"}')).toBe('"type":"b"'); // as every JSON parser reads it
    expect(contains('["type","x"]')).toBe('["type","x"]');
    expect(contains(`{"k":"${'x'.repeat(300)}"}`)).toHaveLength(200);
    expect(contains(`${'x'.repeat(199)}😀`)).toBe('x'.repeat(199)); // never half a character
    expect(contains('{"type":"a\\"}b","x":[{"type":"c"}]}')).toBe('"type":"a\\"}b"');
  });

  it('different answers to one kind come one after the other, the last one goes on; no answer is one too', () => {
    const { action } = made(ws([sent('get'), got('1'), sent('get'), got('1'), sent('get'), sent('get'), got('2'), sent('get'), got('3')]));
    expect(action.replies).toEqual([
      { contains: 'get', messages: [{ text: '1' }], times: 2 },
      { contains: 'get', messages: [], times: 1 },
      { contains: 'get', messages: [{ text: '2' }], times: 1 },
      { contains: 'get', messages: [{ text: '3' }] },
    ]);
  });

  it('the longer text first, since a shorter one can be part of it', () => {
    const { action } = made(ws([sent('ping'), got('a'), sent('ping all'), got('b')]));
    expect(action.replies!.map((r) => r.contains)).toEqual(['ping all', 'ping']);
  });

  it('pauses the server made stay, the time the network took does not', () => {
    clock = 0;
    const { action } = made(ws([got('a'), got('b', { at: (clock += 490) }), sent('x'), got('c')]));
    expect(action.onOpen).toEqual([{ text: 'a' }, { text: 'b', delayMs: 490 }]);
    expect(action.replies![0].messages).toEqual([{ text: 'c' }]);
  });

  it('only binary messages of the app: their order tells them apart', () => {
    const { action, notes } = made(ws([sent(Buffer.from([1])), got(Buffer.from([2])), sent(Buffer.from([3])), got('four')]));
    expect(action.replies).toEqual([{ messages: [{ base64: 'Ag==' }], times: 1 }, { messages: [{ text: 'four' }] }]);
    expect(notes).toEqual([]);
    const mixed = made(ws([sent(Buffer.from([1])), got('a'), sent('x'), got('b')]));
    expect(mixed.action.replies).toEqual([{ contains: 'x', messages: [{ text: 'b' }] }]);
    expect(mixed.notes.join()).toMatch(/1 binary or empty message of the app left out/);
  });

  it('says what it could not take over', () => {
    const { action, notes } = made(
      ws([got('cut', { truncated: true, size: 70_000 }), got('see {{$.x}}'), sent('a'), got('b'), f('receive', '', { kind: 'close', closeCode: 1001 })], { framesDropped: 0 }),
    );
    expect(action).toEqual({ kind: 'wsMock', replies: [{ contains: 'a', messages: [{ text: 'b' }] }] });
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatch(/^1 message left out: not recorded in full/);
    expect(notes[1]).toMatch(/contain \{\{\$…\}\}/);
    expect(notes[2]).toMatch(/server closed this connection \(1001\)/);
    const late = made(ws([got('middle'), sent('a'), got('b')], { framesDropped: 12 }));
    expect(late.action.onOpen).toBeUndefined(); // these came long after the start
    expect(late.notes[0]).toMatch(/first 12 messages/);
  });

  it('stays within the limits, and says so', () => {
    const big = made(ws([...many(120, 0).map(() => got('x')), ...many(60, 0).flatMap((_, i) => [sent(`ask ${i}`), got('y')])]));
    expect(big.action.onOpen).toHaveLength(100);
    expect(big.action.replies).toHaveLength(50);
    expect(big.notes.join()).toMatch(/30 messages left out: a mock has at most 100 messages per list, 50 replies and 1 MB/);
    const heavy = made(ws(many(40, 0).flatMap((_, i) => [sent(`ask ${i}`), got('z'.repeat(60 * KB))])));
    expect(heavy.action.replies).toHaveLength(17);
    expect(heavy.notes.join()).toMatch(/23 messages left out/);
  });

  it('the subprotocol only when the server did not choose the first one', () => {
    const proto = (offered: string, chosen: string) => made(ws([], { requestHeaders: { 'Sec-WebSocket-Protocol': offered }, responseHeaders: { 'sec-websocket-protocol': chosen } })).action.protocol;
    expect(proto('a, b', 'b')).toBe('b');
    expect(proto('a, b', 'a')).toBeUndefined();
    expect(proto('a, b', 'c')).toBeUndefined();
  });

  it('what a mock could not be is refused, in a readable way', () => {
    expect(() => ruleFromExchange(ws([], { url: 'wss://live.example/*/feed' }), 'wsMock', 'x')).toThrow(/has a \* in it/);
    expect(() => ruleFromExchange(ws([], { kind: undefined, url: 'https://live.example/feed' }), 'wsMock', 'x')).toThrow(/does not start with ws/);
    expect(() => ruleFromExchange({ ...ws([]), kind: undefined }, 'wsMock', 'x')).toThrow(/not one/);
    expect(ruleFromExchange(ws([]), 'block', 'x').action.kind).toBe('block');
  });

  it('a long, odd recording is read quickly', () => {
    const odd = [`{"type":"${'\\"'.repeat(30 * KB)}"}`, `{${'"a":[{'.repeat(1)}${'"x":1,'.repeat(9000)}"y":1}],"id":1}`, '{'.repeat(60 * KB)];
    const e = ws(odd.flatMap((t) => many(20, 0).flatMap(() => [sent(t), got(t)])));
    expect(bestOfMs(() => ruleFromExchange(e, 'mock', 'x'))).toBeLessThan(budget(1000));
    const proto = made(ws([sent('{"__proto__":1,"type":"constructor","id":"x"}'), got('{"id":"x"}')]));
    expect(proto.action.replies).toEqual([{ contains: '"type":"constructor"', messages: [{ text: '{"id":"{{$.id}}"}' }] satisfies WsMockMessage[] }]);
  });
});
