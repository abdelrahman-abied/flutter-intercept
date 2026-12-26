// CONTRACTS §27.1: a WebSocket mock as a rule of the host: what the panel, an agent or a file may write, and what may get into the
// shared file. "Mock this" keeps messages as they were recorded, so a token in one must be found here.
import { describe, expect, it } from 'vitest';
import type { Rule, RuleAction } from '@flutter-intercept/proxy';
import { WS_MOCK_LIMITS } from '@flutter-intercept/proxy/rules';
import { SharedRulesCore } from '../../src/rules/core';
import { approvalReasons, secretProblem } from '../../src/rules/policy';
import { validateRule } from '../../src/ui/controller';
import { FakeFs, FakeMemento, FILE, ROOT } from './rules.fakes';

type WsMock = Extract<RuleAction, { kind: 'wsMock' }>;
const rule = (action: Partial<WsMock> | Record<string, unknown> = {}, over: object = {}) => ({ id: 'r', enabled: true, name: 'Chat', match: { url: 'wss://rt.example.com/socket*' }, action: { kind: 'wsMock', ...action }, ...over }) as Rule;
const FULL: WsMock = {
  kind: 'wsMock',
  onOpen: [{ text: 'hello' }, { base64: 'AAEC', delayMs: 100 }],
  replies: [{ contains: '"type":"ask"', messages: [{ text: '{"id":{{$.id}}}' }], times: 2 }, { messages: [] }],
  repeat: { messages: [{ text: 'tick' }], everyMs: 1000, times: 5 },
  close: { afterMs: 60_000, code: 4000, reason: 'bye' },
  protocol: 'graphql-ws',
};
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const OPAQUE = ['Xq8Lm2Rt7Vb4', 'Nz9Kc5Hw3Jp6', 'Fd1Gs0Ya'].join('');
const b64 = (s: string | Uint8Array) => Buffer.from(s as string).toString('base64');

describe('validateRule', () => {
  it('takes every field, as a copy', () => {
    const r = rule(FULL);
    const out = validateRule(r);
    expect(out).toEqual(r);
    const a = out.action as WsMock;
    expect(a).not.toBe(r.action);
    expect(a.onOpen![0]).not.toBe(FULL.onOpen![0]);
    expect(validateRule(rule())).toEqual(rule());
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['an unknown field', { onopen: [] }, /unknown setting "onopen"/],
    ['one in a message', { onOpen: [{ text: 'a', delay: 1 }] }, /onOpen, message 1 has an unknown setting "delay"/],
    ['a prototype key', JSON.parse('{"replies":[{"messages":[],"__proto__":{"times":1}}]}') as object as Record<string, unknown>, /unknown setting "__proto__"/],
    ['text and base64', { onOpen: [{ text: 'a', base64: 'AA==' }] }, /not both/],
    ['nothing to say', { onOpen: [{}] }, /needs text or base64/],
    ['no base64', { onOpen: [{ base64: 'a b' }] }, /not base64/],
    ['too many messages', { onOpen: Array.from({ length: WS_MOCK_LIMITS.messages + 1 }, () => ({ text: '' })) }, /at most 100 messages/],
    ['a message that is too big', { onOpen: [{ text: 'x'.repeat(WS_MOCK_LIMITS.messageBytes + 1) }] }, /over 256 KB/],
    ['a value of the app where there is none', { onOpen: [{ text: '{{$.id}}' }] }, /works in replies only/],
    ['no list', { replies: {} }, /replies must be a list/],
    ['repeat too fast', { repeat: { messages: [{ text: 'a' }], everyMs: 1 } }, /everyMs/],
    ['a close code of the protocol', { close: { afterMs: 0, code: 1006 } }, /code must be/],
    ['two subprotocols', { protocol: 'a, b' }, /name of one subprotocol/],
  ])('refuses %s', (_what, action, why) => expect(() => validateRule(rule(action))).toThrow(why));

  it('refuses it for http and as a step of a sequence', () => {
    expect(() => validateRule(rule({}, { match: { url: 'https://api.example.com/*' } }))).toThrow(/WebSocket/);
    expect(() => validateRule(rule({ kind: 'sequence', steps: [{ action: { kind: 'wsMock' } }] }, { match: { url: '*' } }))).toThrow(/a sequence step cannot be a WebSocket mock/);
  });
});

describe('the shared file', () => {
  const core = () => {
    const fs = new FakeFs();
    fs.put(`${ROOT}/pubspec.yaml`, 'name: app\n');
    return { fs, core: new SharedRulesCore({ folders: () => [{ name: 'app', path: ROOT }], fs, validateRule, memento: new FakeMemento(), watchBodyFile: () => undefined }) };
  };

  it('is written and read back as it is, and needs no approval', async () => {
    const { fs, core: c } = core();
    await c.save([rule(FULL)]);
    expect((JSON.parse(fs.text(FILE)!) as { rules: Rule[] }).rules[0].action).toEqual(FULL);
    await c.reload();
    expect(c.state()).toMatchObject({ problems: [], pendingApproval: [] });
    expect(c.state().rules).toEqual([{ ...rule(FULL), id: 'shared:r', shared: true }]);
    expect(approvalReasons(rule(FULL))).toEqual([]);
  });

  it('a bad one is skipped with its line and the reason', async () => {
    const { fs, core: c } = core();
    fs.put(FILE, JSON.stringify({ version: 1, rules: [rule({ onOpen: [{ txt: 'a' }] }), rule({}, { id: 'ok' })] }, null, 2));
    await c.reload();
    expect(c.state().rules.map((r) => r.id)).toEqual(['shared:ok']);
    expect(c.state().problems).toEqual([expect.stringMatching(/line 4.*unknown setting "txt"/)]);
  });

  it('one with a token is refused, and nothing is written', async () => {
    const { fs, core: c } = core();
    await expect(c.save([rule({ onOpen: [{ text: 'hi' }, { text: `{"token":"${OPAQUE}"}` }] })])).rejects.toThrow(/^Not shared: rule "Chat" — message 2 at the start of the WebSocket mock contains what looks like/);
    expect(fs.text(FILE)).toBeUndefined();
  });
});

describe('credentials in a WebSocket mock', () => {
  const why = (action: Partial<WsMock>) => secretProblem(rule(action));

  it('are found in every place it has a text, and never repeated', () => {
    const said = `{"type":"ready","session":"${OPAQUE}"}`;
    const places: [Partial<WsMock>, RegExp][] = [
      [{ onOpen: [{ text: said }] }, /message 1 at the start of/],
      [{ replies: [{ messages: [] }, { messages: [{ text: 'ok' }, { text: said }] }] }, /message 2 of reply 2 of/],
      [{ replies: [{ contains: `"token":"${OPAQUE}"`, messages: [] }] }, /the text that reply 1 of the WebSocket mock looks for/],
      [{ repeat: { everyMs: 1000, messages: [{ text: said }] } }, /message 1 of repeat of/],
      [{ onOpen: [{ base64: b64(said) }] }, /message 1 at the start of/],
      [{ close: { afterMs: 1, reason: `see ${JWT}` } }, /close reason or subprotocol/],
      [{ protocol: OPAQUE }, /close reason or subprotocol/],
    ];
    for (const [action, place] of places) {
      const p = why(action);
      expect(p).toMatch(place);
      expect(p).not.toContain(OPAQUE);
      expect(p).not.toContain(JWT.slice(0, 20));
    }
  });

  it.each([
    ['a login of graphql-ws', '{"type":"connection_ack","payload":{"Authorization":"Bearer abc123def"}}'],
    ['a short password by its key', '{"password":"hunter2"}'],
    ['a list as Phoenix sends it', '[null,"1","room:1","phx_reply",{"token":"s3cr3t"}]'],
    ['Socket.IO', '42["login",{"token":"s3cr3t"}]'],
    ['a message in a message (SockJS)', 'a["{\\"type\\":\\"ok\\",\\"token\\":\\"s3cr3t\\"}"]'],
    ['two deep', JSON.stringify(JSON.stringify(JSON.stringify({ token: 's3cr3t' })))],
    ['STOMP', 'CONNECTED\nversion:1.2\npasscode:hunter2\n\n\0'],
    ['STOMP in SockJS', 'a["CONNECTED\\npasscode:hunter2\\n\\n\\u0000"]'],
    ['headers', 'Authorization: Basic dXNlcjpwYXNz'],
    ['a form', 'user=ann&password=hunter2'],
    ['a one-time code', '{"otp":"482113"}'],
    ['a number', '{"pin":482113}'],
    ['a message in a message that begins late', 'x'.repeat(150) + JSON.stringify([JSON.stringify({ token: 's3cr3t' })])],
    ['one after the headers of STOMP', `MESSAGE\nnote:[1]\ndestination:/topic/${'a'.repeat(100)}\n\n${JSON.stringify([JSON.stringify({ token: 's3cr3t' })])}\0\n`],
    ['a private key', '-----BEGIN PRIVATE KEY-----\nabc'],
  ])('%s', (_what, text) => expect(why({ onOpen: [{ text }] })).toMatch(/looks like/));

  it('in what a reply waits for: also cut in the middle of the value, and a login command', () => {
    for (const contains of [`{"access_token":"abc${'d'.repeat(5)}`, 'PASS oauth:abcdef123', 'AUTH hunter2', 'CONNECT\nlogin:ann\npasscode:hunter2', '["CONNECT\\nlogin:ann\\npasscode:hun', '["{\\"token\\":\\"s3cr3t'.slice(0, 200)]) {
      expect(why({ replies: [{ contains, messages: [] }] }), contains).toMatch(/looks for contains what looks like/);
    }
    // the filter of a breakpoint is the same kind of text (§26.6)
    expect(secretProblem({ id: 'b', enabled: true, match: { url: 'wss://a/*', message: '{"token":"s3cr3t' }, action: { kind: 'breakpoint', phase: 'both' } })).toMatch(/its message filter contains/);
  });

  it('in a close reason: a named value, not what happened to one', () => {
    for (const reason of ['bad token=hunter2', 'pin=482113; retry']) expect(why({ close: { afterMs: 1, reason } }), reason).toMatch(/close reason or subprotocol/);
    for (const reason of ['token=expired', 'token expired', 'auth: failed', 'retry=5000', 'code=4001']) expect(why({ close: { afterMs: 1, reason } }), reason).toBeUndefined();
  });

  it('what is no credential can be shared', () => {
    for (const text of ['', 'hello', '{"type":"auth_ok","user":"ann","tokenType":"Bearer"}', '{"token":"test-token"}', '{"token":"{{$.token}}"}', 'CONNECTED\nversion:1.2\nheart-beat:0,0\n\n\0', '{"text":"Password: at least 8 characters"}', 'AUTH OK', '{"id":"3f2b8c1e-0d4a-4c5b-9e6f-112233445566","price":12.5}', '["{\\"a\\":1}"]']) {
      expect(why({ replies: [{ messages: [{ text }] }] }), text).toBeUndefined();
    }
    for (const contains of ['"type":"subscribe"', '{"op":"login"}', 'PASS xxxx', 'ping']) expect(why({ replies: [{ contains, messages: [] }] }), contains).toBeUndefined();
    expect(secretProblem(rule(FULL))).toBeUndefined();
  });

  it('a binary message: read when it is text, let through when tiny, else refused, for nobody can say what is in it', () => {
    expect(why({ onOpen: [{ base64: b64('{"type":"welcome","user":"ann"}') }] })).toBeUndefined();
    expect(why({ onOpen: [{ base64: b64('MESSAGE\nid:1\n\nhello there\0\n') }] })).toBeUndefined();
    expect(why({ onOpen: [{ base64: b64(new Uint8Array(15).fill(7)) }] })).toBeUndefined();
    const refused = /message 1 at the start of the WebSocket mock is binary \(\d+ bytes\), so it can't be checked for credentials/;
    expect(why({ onOpen: [{ base64: b64(new Uint8Array(16).fill(255)) }] })).toMatch(refused);
    expect(why({ onOpen: [{ base64: b64(`\x0a\x07hunter2\x12\x05hello`) }] })).toMatch(refused); // protobuf is valid UTF-8 here
    expect(why({ onOpen: [{ base64: b64(`a\0${'b'.repeat(20)}`) }] })).toMatch(refused);
  });

  it('a hostile one takes no time', () => {
    const L = WS_MOCK_LIMITS;
    const fill = (s: string) => s.repeat(Math.floor(L.messageBytes / s.length));
    const deep = `${'['.repeat(L.messageBytes / 2)}${']'.repeat(L.messageBytes / 2)}`;
    for (const text of ['\\"', '"\\', '{"', '": "', 'a: ', ' ', '\n ', '\0 ', 'a=', '&a=', 'auth ', '"a":"', '["\\n",'].map(fill).concat(deep, JSON.stringify(fill('{"a":1}\n')), JSON.stringify(Array.from({ length: 60_000 }, () => '{')))) {
      const t = performance.now();
      why({ onOpen: [{ text }], replies: [{ messages: [{ base64: b64(text) }] }] });
      expect(performance.now() - t, JSON.stringify(text.slice(0, 12))).toBeLessThan(2000);
    }
  });
});
