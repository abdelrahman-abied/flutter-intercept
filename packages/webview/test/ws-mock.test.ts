// The WebSocket mock in the rule editor (CONTRACTS §27.1): form ↔ action, what is wrong at which field, one-line texts.
import { ruleProblem, wsMockProblem, wsMockRuleProblem } from '@flutter-intercept/proxy/rules';
import { describe, expect, it } from 'vitest';
import type { RuleAction } from '../src/protocol';
import { describeAction, formToRule, ruleToForm, validateRuleForm } from '../src/state';
import {
  appliesToWs, describeWsMock, emptyWsMock, isWsMocked, newWsReply, newWsRow, saysMocked, shortMs, WS_MOCK_LIMITS as L, wsJsonNote, wsMockCheck, type WsMockForm, wsMockFromForm, wsMockToForm,
  wsPeer, type WsRow, wsUrlOf,
} from '../src/wsMock';
import { rule } from './fixtures';
import { TIME_SCALE } from './time-scale';

type Action = Extract<RuleAction, { kind: 'wsMock' }>;
const row = (text: string, over: Partial<WsRow> = {}): WsRow => ({ ...newWsRow(), text, ...over });
const form = (over: Partial<WsMockForm> = {}): WsMockForm => ({ ...emptyWsMock(), ...over });
const reply = (over: Partial<WsMockForm['replies'][number]> = {}) => ({ ...newWsReply(), ...over });

const FULL: Action = {
  kind: 'wsMock', protocol: 'prices.v2',
  onOpen: [{ text: '{"type":"welcome"}' }, { base64: 'AAEC', delayMs: 250 }],
  replies: [
    { contains: '"type":"ping"', messages: [{ text: '{"type":"pong","id":{{$.id}}}' }], times: 2 },
    { contains: ' spaces count ', messages: [] },
    { messages: [{ text: '' }] },
  ],
  repeat: { messages: [{ text: 'tick' }], everyMs: 500, times: 3 },
  close: { afterMs: 0, code: 4001, reason: 'over' },
};

describe('form ↔ action', () => {
  it('everything a rule can say survives the editor', () => {
    expect(wsMockFromForm(wsMockToForm(FULL))).toEqual(FULL);
    expect(wsMockFromForm(wsMockToForm({ kind: 'wsMock' }))).toEqual({ kind: 'wsMock' });
    expect(wsMockCheck(wsMockToForm(FULL)).ok).toBe(true);
    const r = rule({ match: { url: 'wss://live.example.com/*' }, action: FULL });
    expect(formToRule(ruleToForm(r))).toEqual(r);
  });

  it('boxes nobody filled in are not messages; a message that came empty is one', () => {
    expect(wsMockFromForm(emptyWsMock())).toEqual({ kind: 'wsMock' });
    expect(wsMockFromForm(form({ onOpen: [row(''), row('a'), row('', { empty: true })] })).onOpen).toEqual([{ text: 'a' }, { text: '' }]);
    expect(wsMockFromForm(form({ replies: [reply(), reply({ contains: 'x' }), reply({ messages: [] })] })).replies)
      .toEqual([{ contains: 'x', messages: [] }, { messages: [] }]);
    // A period without a message is what the form begins with, not a repeated message.
    expect(wsMockFromForm(form({ repeatEvery: '10', repeatTimes: 'x' })).repeat).toBeUndefined();
    expect(wsMockCheck(form({ repeatEvery: '10', repeatTimes: 'x' })).ok).toBe(true);
  });

  it('base64 may be pasted with line breaks', () => {
    expect(wsMockFromForm(form({ onOpen: [row('AAEC\n AwQF\n', { binary: true })] })).onOpen).toEqual([{ base64: 'AAECAwQF' }]);
  });
});

describe('what is wrong, at its field', () => {
  const at = (over: Partial<WsMockForm>) => wsMockCheck(form(over));

  it('messages: not base64, too long, a value from the app where there is no message of it', () => {
    const c = at({ onOpen: [row('ok'), row('%%', { binary: true }), row('{"id":{{$.id}}}'), row('a', { delayMs: '1.5' })] });
    expect(c.onOpen.map((r) => r.text ?? r.delayMs)).toEqual([
      undefined, 'The binary message is not base64.', '{{$.id}} takes a value from the app\'s message, so it works in replies only.', 'Milliseconds: a whole number from 0 to 60,000.',
    ]);
    expect(c.ok).toBe(false);
    expect(at({ onOpen: [row('x'.repeat(L.messageBytes))] }).ok).toBe(true);
    expect(at({ onOpen: [row('x'.repeat(L.messageBytes + 1))] }).onOpen[0].text).toMatch(/over 256 KB/);
    expect(at({ replies: [reply({ messages: [row('{{$.id}}')] })] }).ok).toBe(true);
    expect(at({ replies: [reply({ messages: [row('{{$..id}}')] })] }).replies[0].messages[0].text).toMatch(/\.\./);
    expect(at({ replies: [reply({ messages: [row('{{$.id}}'.repeat(L.placeholders + 1))] })] }).replies[0].messages[0].text).toMatch(/at most 20 values/i);
  });

  it('replies: how often, the length of what is looked for', () => {
    const c = at({ replies: [reply({ contains: 'x'.repeat(L.containsChars + 1), times: '0' }), reply({ contains: 'x'.repeat(L.containsChars), times: '1' })] });
    expect(c.replies[0]).toMatchObject({ contains: 'At most 200 characters.', times: 'How often: a whole number from 1 to 1,000,000.' });
    expect(c.replies[1].contains ?? c.replies[1].times).toBeUndefined();
    expect(c.more).toBe(false);
  });

  it('under "More": the period, closing, the subprotocol; "more" is set, so it is shown', () => {
    const tick = [row('tick')];
    for (const [over, key] of [
      [{ repeat: tick, repeatEvery: String(L.minEveryMs - 1) }, 'repeatEvery'], [{ repeat: tick, repeatEvery: '' }, 'repeatEvery'], [{ repeat: tick, repeatTimes: '-1' }, 'repeatTimes'],
      [{ closeAfter: 'soon' }, 'closeAfter'], [{ closeCode: '4000' }, 'closeAfter'], [{ closeReason: 'bye' }, 'closeAfter'],
      [{ closeAfter: '1', closeCode: '1006' }, 'closeCode'], [{ closeAfter: '1', closeReason: 'é'.repeat(62) }, 'closeReason'], [{ protocol: 'a, b' }, 'protocol'],
    ] as const) {
      const c = at(over);
      expect([key, typeof c[key], c.more, c.ok]).toEqual([key, 'string', true, false]);
    }
    expect(at({ repeat: tick, repeatEvery: String(L.minEveryMs), closeAfter: '0', closeCode: '3000', closeReason: 'é'.repeat(61), protocol: 'graphql-ws' }).ok).toBe(true);
  });

  it('what no field explains is said about the whole: all messages together, too many of them', () => {
    const big = Array.from({ length: 5 }, () => row('x'.repeat(L.messageBytes)));
    expect(at({ onOpen: big }).all).toMatch(/at most 1 MB together/);
    expect(at({ onOpen: Array.from({ length: L.messages + 1 }, () => row('a')) }).all).toMatch(/at most 100 messages/);
    expect(at({ replies: Array.from({ length: L.replies + 1 }, () => reply({ contains: 'a' })) }).all).toMatch(/at most 50 replies/);
  });

  it('what the editor lets through, the proxy takes, and what it refuses the proxy refuses', () => {
    const tick = [row('tick')];
    const forms: Partial<WsMockForm>[] = [
      {}, { onOpen: [row('a')] }, { onOpen: [row('%%', { binary: true })] }, { onOpen: [row('a', { delayMs: '60000' })] }, { onOpen: [row('a', { delayMs: '60001' })] },
      { replies: [reply({ contains: 'x'.repeat(201) })] }, { replies: [reply({ times: '1000000', messages: [] })] }, { replies: [reply({ times: '1000001', messages: [] })] },
      { repeat: tick, repeatEvery: '49' }, { repeat: tick, repeatEvery: '50' }, { repeat: tick, repeatEvery: '3600000' }, { repeat: tick, repeatEvery: '3600001' },
      { closeAfter: '3600000' }, { closeAfter: '3600001' }, ...['999', '1000', '1001', '2999', '3000', '4999', '5000'].map((closeCode) => ({ closeAfter: '1', closeCode })),
      { closeAfter: '1', closeReason: 'x'.repeat(123) }, { closeAfter: '1', closeReason: 'x'.repeat(124) }, { protocol: 'graphql-ws' }, { protocol: 'a b' }, { protocol: 'x'.repeat(201) },
    ];
    for (const over of forms) {
      const f = form(over);
      expect([over, wsMockCheck(f).ok]).toEqual([over, wsMockProblem(wsMockFromForm(f)) === undefined]);
    }
  });

  it('a mock at its limits is checked fast enough to do it with every key typed', () => {
    const f = form({ onOpen: Array.from({ length: 100 }, () => row('{{'.repeat(2600))), replies: Array.from({ length: 50 }, () => reply({ contains: 'a', messages: Array.from({ length: 100 }, () => row('{{$.a')) })) });
    const start = performance.now();
    wsMockCheck(f);
    expect(performance.now() - start).toBeLessThan(150 * TIME_SCALE);
  });
});

describe('JSON is a hint, never an error', () => {
  it('says where, only for a text that begins like JSON', () => {
    expect(wsJsonNote(row('{"a":1}'))).toBe('');
    expect(wsJsonNote(row('hello'))).toBe('');
    expect(wsJsonNote(row(''))).toBe('');
    expect(wsJsonNote(row('{"a":}'))).toMatch(/^Not valid JSON \(line 1, column 6\): .*It is sent as it is\.$/);
    expect(wsMockCheck(form({ onOpen: [row('{"a":}')] })).ok).toBe(true);
    expect(wsJsonNote(row('{"a":}', { binary: true }))).toBe('');
  });

  it('a value from the app\'s message counts as one, in quotes and without', () => {
    expect(wsJsonNote(row('{"id":{{$.id}},"name":"{{$.name}}"}'))).toBe('');
    expect(wsJsonNote(row('{"id":{{$.id}}'))).toMatch(/^Not valid JSON: /);
  });

  it('a long text isn\'t looked at', () => {
    expect(wsJsonNote(row(`{${' '.repeat(200_000)}`))).toBe('');
  });
});

describe('URL patterns', () => {
  const check = (url: string, over: Partial<ReturnType<typeof ruleToForm>> = {}) => validateRuleForm({ ...ruleToForm(rule({ match: { url }, action: { kind: 'wsMock' } })), ...over });

  it('a mock of a WebSocket needs ws:// or wss://, as the proxy says', () => {
    for (const url of ['wss://live.example.com/*', 'ws://localhost:8080', ' WSS://live.example.com/a', 'https://live.example.com/*', '*', '/wss:.*/', '*://live.example.com']) {
      expect([url, check(url).errors.url === undefined]).toEqual([url, wsMockRuleProblem({ match: { url }, action: { kind: 'wsMock' } }) === undefined]);
    }
    expect(check('https://live.example.com/*').errors.url).toBe('A WebSocket mock needs a URL that starts with ws:// or wss://, e.g. wss://api.example.com/live*.');
    expect([wsUrlOf(' https://a.example.com/x'), wsUrlOf('HTTP://a.example.com'), wsUrlOf('*'), wsUrlOf('/https:/')]).toEqual(['wss://a.example.com/x', 'ws://a.example.com', undefined, undefined]);
  });

  it('a GraphQL operation left over from another kind isn\'t sent with it, nor in the way', () => {
    const f = { ...ruleToForm(rule({ match: { url: 'wss://a.example.com/graphql' }, action: { kind: 'wsMock' } })), graphqlOperation: 'OnPrice' };
    expect(validateRuleForm(f).errors).toEqual({});
    expect(formToRule(f).match).toEqual({ url: 'wss://a.example.com/graphql' });
    expect(ruleProblem(formToRule(f))).toBeUndefined();
  });

  it('which kinds do something on a WebSocket is the proxy\'s list, and a breakpoint', () => {
    expect((['mock', 'wsMock', 'breakpoint', 'block', 'throttle', 'fault', 'mapRemote', 'mutate', 'script', 'rewrite', 'cors', 'sequence', 'grpcMock'] as const).filter(appliesToWs))
      .toEqual(['wsMock', 'breakpoint', 'block', 'throttle', 'fault', 'mapRemote']);
  });
});

describe('texts', () => {
  it('the rules list says what the mock does in one line', () => {
    expect(describeAction(FULL)).toBe('WebSocket mock: 2 messages at the start, 3 replies, 1 message every 500 ms (3×), closes after 0 ms');
    expect(describeWsMock({ kind: 'wsMock', onOpen: [{ text: 'a' }], replies: [{ messages: [] }] })).toBe('WebSocket mock: 1 message at the start, 1 reply');
    expect(describeWsMock({ kind: 'wsMock' })).toBe('WebSocket mock: opens and says nothing');
    expect([999, 1500, 60_000, 61_000, 120_000].map(shortMs)).toEqual(['999 ms', '1.5 s', '1 min', '61 s', '2 min']);
  });

  it('a mocked connection is known from the start, also through a throttle, and by nothing else', () => {
    const ws = { kind: 'websocket' as const };
    expect(isWsMocked({ ...ws, simulated: 'WebSocket mock' })).toBe(true);
    expect(isWsMocked({ ...ws, simulated: 'Slow 3G · WebSocket mock' })).toBe(true);
    expect(isWsMocked({ ...ws, simulated: 'Slow 3G' })).toBe(false);
    expect(isWsMocked({ simulated: 'WebSocket mock' })).toBe(false);
    expect([wsPeer({ ...ws, simulated: 'WebSocket mock' }), wsPeer(ws)]).toEqual(['mock', 'server']);
    // "mocked" and "sim" would say the same twice; with a throttle, or after a failure, the second says something.
    expect(saysMocked({ simulated: 'WebSocket mock', state: 'pending' })).toBe(true);
    expect(saysMocked({ simulated: 'Slow 3G · WebSocket mock', state: 'pending' })).toBe(false);
    expect(saysMocked({ simulated: 'WebSocket mock', state: 'error' })).toBe(false);
  });
});
