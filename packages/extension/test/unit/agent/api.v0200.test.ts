// CONTRACTS §28.1 / §28.3 (v0.20.0) agent side: why_no_traffic, get_request `report`, and what the new redaction must not give back.
import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createAgentApi, type AgentApiDeps } from '../../../src/agent/api';
import { invocationMessage } from '../../../src/agent/lmTools';
import { redactLogLine } from '../../../src/agent/redact';
import { parseToolInput, TOOL_DOCS, toolInputJsonSchema } from '../../../src/agent/schema';
import { restoreRedactedJson } from '../../../src/agent/shared';
import { redactRecord } from '../../../src/agent/tools/store';
import type { AgentAccess, AppLauncher } from '../../../src/agent/types';
import type { NoTrafficAnswer } from '../../../src/doctor/types';
import type { AppError } from '../../../src/errors';
import { MAX_REPORT_CHARS } from '../../../src/report';

const T = 1_760_000_000_000;
const ROOT = path.join(path.sep, 'proj');
const S = 'hunter2canary99';

class FakeHost extends EventEmitter {
  running = true;
  port: number | undefined = 8899;
  exchanges: Exchange[] = [];
  rules: Rule[] = [];
  resume = vi.fn();
  abort = vi.fn();
  getExchanges() {
    return this.exchanges;
  }
  getRules() {
    return this.rules;
  }
}

function x(id: string, over: Partial<Exchange> = {}): Exchange {
  return {
    id, startedAt: T, durationMs: 100, method: 'GET', url: 'https://api.example.com/v1/me', requestHeaders: { authorization: `Bearer ${S}` }, status: 200,
    responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"ok":true}', encoding: 'utf8' }, state: 'completed', ...over,
  };
}

function setup(exchanges: Exchange[], opts: { redact?: boolean; access?: AgentAccess; errors?: AppError[]; rules?: Rule[]; extra?: Partial<AgentApiDeps> } = {}) {
  const host = new FakeHost();
  host.exchanges = exchanges;
  host.rules = opts.rules ?? [];
  const errors = opts.errors ?? [];
  const api = createAgentApi({
    host,
    applyRules: () => undefined,
    clear: () => undefined,
    getSettings: () => ({ access: opts.access ?? 'readOnly', redactSecrets: opts.redact ?? true, interceptEnabled: true }),
    launcher: { launch: vi.fn(), stop: vi.fn(), hotRestart: vi.fn(), sessions: () => [] } as unknown as AppLauncher,
    projectRoot: () => ROOT,
    now: () => T + 60_000,
    appErrors: { enabled: true, errors: () => errors, quoting: () => false, onOccurrence: (l) => errors.forEach((e) => l(e)) },
    ...opts.extra,
  });
  return { host, call: async (tool: Parameters<typeof api.call>[0], input: Record<string, unknown> = {}) => (await api.call(tool, input)) as any };
}

const ANSWERS: NoTrafficAnswer[] = [
  { reason: 'off', certain: true, text: 'Interception is turned off.', fix: 'Turn it on.', action: 'turn-on' },
  { reason: 'unknown', certain: false, text: 'Nothing was found.', app: 'shop' },
];

describe('why_no_traffic', () => {
  const extra = { whyNoTraffic: async () => ANSWERS };

  it('gives the answers without the button of the panel, with read access', async () => {
    expect(await setup([], { extra }).call('why_no_traffic')).toEqual({
      answers: [{ reason: 'off', certain: true, text: 'Interception is turned off.', fix: 'Turn it on.' }, { reason: 'unknown', certain: false, text: 'Nothing was found.', app: 'shop' }],
    });
  });

  it('takes no input, and is refused without access or without the part that knows', async () => {
    const ask = vi.fn(async () => ANSWERS);
    await expect(setup([], { access: 'off', extra: { whyNoTraffic: ask } }).call('why_no_traffic')).rejects.toThrow(/access is off/);
    await expect(setup([], { extra: { whyNoTraffic: ask } }).call('why_no_traffic', { app: 'shop' })).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    await expect(setup([]).call('why_no_traffic')).rejects.toThrow(/not available here/);
  });

  it('a tool that failed may have said a secret', async () => {
    const said = async (): Promise<NoTrafficAnswer[]> => [{ reason: 'launch-failed', certain: true, text: `The launch failed: token=${S}` }];
    expect(JSON.stringify(await setup([], { extra: { whyNoTraffic: said } }).call('why_no_traffic'))).not.toContain(S);
  });

  it("leaves the doctor's own sentences alone", () => {
    const source = readFileSync(path.join(__dirname, '../../../src/doctor/explain.ts'), 'utf8');
    const said = [...source.matchAll(/(['"])((?:(?!\1)[^\\\n]|\\.){25,})\1/g)].map((m) => m[2]);
    expect(said.length).toBeGreaterThan(20);
    for (const t of said) expect(redactLogLine(t)).toBe(t);
  });

  it('is named where an agent stands when nothing comes', async () => {
    const { call } = setup([], { extra });
    expect(await call('wait_for_request', { url: '*', timeoutMs: 0 })).toMatchObject({ timedOut: true, note: expect.stringContaining('why_no_traffic') });
    expect(await call('list_requests')).toMatchObject({ items: [], note: expect.stringContaining('why_no_traffic') });
    // the app does send something: the pattern is wrong, not the setup
    const some = setup([x('a')], { extra });
    expect(await some.call('wait_for_request', { url: '*/other', timeoutMs: 0, sinceMs: T })).not.toHaveProperty('note');
    expect(await some.call('list_requests', { url: '*/other' })).not.toHaveProperty('note');
    // what an agent sent says nothing about the app
    expect(await setup([x('a', { initiator: 'agent' })], { extra }).call('wait_for_request', { url: '*/other', timeoutMs: 0, sinceMs: T })).toHaveProperty('note');
    // no advice that can't be followed
    expect(await setup([]).call('list_requests')).not.toHaveProperty('note');
    for (const t of ['wait_for_request', 'list_requests'] as const) expect(TOOL_DOCS[t].model).toContain('why_no_traffic');
  });
});

describe('get_request report', () => {
  const error: AppError = {
    id: 'err-1', at: T + 200, lastAt: T + 200, count: 1, sessionId: 's1', source: 'unhandled', message: "type 'Null' is not a subtype of type 'String' in type cast", frames: [],
    links: [{ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }],
  };

  it('is Markdown instead of the fields, with the errors linked to it', async () => {
    const r = await setup([x('a')], { errors: [error] }).call('get_request', { id: 'a', report: true });
    expect(Object.keys(r)).toEqual(['id', 'report']);
    expect(r.report).toMatch(/^# `GET \/v1\/me` answered 200, and the app failed\n/);
    expect(r.report).toContain("type 'Null' is not a subtype");
    expect(r.report).toContain('curl');
    expect((await setup([x('a')], { errors: [error] }).call('get_request', { id: 'a', report: false })).url).toBe('https://api.example.com/v1/me');
  });

  it('is redacted and bounded whatever the settings say', async () => {
    const big = x('a', { responseBody: { text: JSON.stringify({ message: `no user with key ${S}`, rows: Array.from({ length: 30_000 }, (_, i) => ({ i, token: S })) }), encoding: 'utf8' } });
    for (const redact of [true, false]) {
      const { report } = await setup([big], { redact }).call('get_request', { id: 'a', report: true });
      expect(report).not.toContain(S);
      expect(report.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
    }
  });

  it('is refused for a tunnel, and beside other parts of the answer', async () => {
    const { call } = setup([x('a'), x('t', { kind: 'tunnel' })]);
    await expect(call('get_request', { id: 't', report: true })).rejects.toThrow(/passed through without being read/);
    await expect(call('get_request', { id: 'a', report: true, snippet: 'curl' })).rejects.toThrow(/report: true/);
    await expect(call('get_request', { id: 'a', report: true, compareWith: 'a' })).rejects.toThrow(/report: true/);
    await expect(call('get_request', { id: 'nope', report: true })).rejects.toThrow();
    await expect(call('get_request', { id: 'a', report: 'yes' })).rejects.toThrow();
  });

  // REVIEW-4 #1: "[redacted]" where a guess stood would say that it is the secret
  const guess = (text: string): Partial<Exchange> => ({ responseBody: { text: JSON.stringify({ message: `it is ${text} or not` }), encoding: 'utf8' } });
  const frame = (dir: 'send' | 'receive', text: string) => ({ dir, at: T, kind: 'text' as const, size: text.length, text });
  it.each<[string, (g: string) => Exchange[], Partial<Parameters<typeof setup>[1]>?]>([
    ['a request an agent sent', (g) => [x('a', { ...guess(g), initiator: 'agent' })]],
    ['an answer from a rule', (g) => [x('a', { ...guess(g), state: 'mocked', matchedRuleId: 'agent_1' })]],
    ['an answer from a recording', (g) => [x('a', { ...guess(g), state: 'mocked', simulated: 'Replayed from "one"' })]],
    ['an answer of the server to which an agent gave the guess', (g) => [x('b', { matchedRuleId: 'agent_1' }), x('a', guess(g))]],
    ['messages of a WebSocket', (g) => [x('a', { kind: 'websocket', status: 101, responseBody: undefined, matchedRuleId: 'agent_1', frames: [frame('send', JSON.stringify({ password: S })), frame('receive', `it is ${g} or not`)] })]],
  ])('does not confirm a guess: %s', async (_name, traffic) => {
    const report = async (g: string) => (await setup(traffic(g)).call('get_request', { id: 'a', report: true })).report as string;
    expect(await report(S)).toBe((await report('hunter2canary98')).replaceAll('hunter2canary98', S));
  });

  it('is a property of the tool everywhere', () => {
    expect(toolInputJsonSchema('get_request').properties).toHaveProperty('report');
    expect(parseToolInput('get_request', { id: 'a', report: true })).toMatchObject({ report: true });
    const declared = JSON.parse(readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')).contributes.languageModelTools as { name: string; modelDescription: string }[];
    for (const t of ['get_request', 'why_no_traffic'] as const) expect(declared.find((d) => d.name === `flutter_intercept_${t}`)?.modelDescription).toBe(TOOL_DOCS[t].model);
    expect(invocationMessage('get_request', { id: 'a', report: true })).toMatch(/report/);
    expect(invocationMessage('why_no_traffic', {})).toMatch(/no traffic/);
  });
});

describe('a value that is hidden because of what stands beside it', () => {
  const field = { id: '1', name: 'password', value: S };
  const operation = { id: '1', query: 'mutation ($p: String) { login(password: $p) { id } }', variables: { p: S } };

  it('is hidden in the records of a store too', () => {
    expect(redactRecord(field)).toEqual({ ...field, value: '[redacted]' });
    expect(redactRecord({ id: '1', next: `https://a.example/cb?token=${S}` })).not.toMatchObject({ next: expect.stringContaining(S) });
  });

  it('comes back when the record is written as it was seen', () => {
    const seen = { ...field, value: '[redacted]' };
    expect(restoreRedactedJson(seen, field)).toEqual(field);
    expect(restoreRedactedJson([{ ...seen, note: 'x' }], [field])).toEqual([{ ...field, note: 'x' }]);
    expect(restoreRedactedJson({ ...operation, variables: { p: '[redacted]' } }, operation)).toEqual(operation);
  });

  // the next look would show it
  it.each<[string, unknown, unknown]>([
    ['the name is another one', { ...field, name: 'city', value: '[redacted]' }, field],
    ['the name is gone', { id: '1', value: '[redacted]' }, field],
    ['the name is hidden or odd', { ...field, name: ['password'], value: '[redacted]' }, field],
    ['the document is another one', { ...operation, query: '{ me { id } }', variables: { p: '[redacted]' } }, operation],
    ['all variables at once', { ...operation, query: '{ me { id } }', variables: '[redacted]' }, operation],
    ['the document is gone', { variables: { p: '[redacted]' } }, operation],
  ])('does not come back when %s', (_name, written, stored) => {
    expect(JSON.stringify(restoreRedactedJson(written, stored))).not.toContain(S);
  });
});

it('REVIEW-20 #12: get_collection filters what it shows, so total confirms no guess', async () => {
  const endpoint = { key: `GET https://api.example.com/v1/me?token=${S}`, method: 'GET', url: `https://api.example.com/v1/me?token=${S}`, name: 'Me', folder: [], examples: [] };
  const collections = { state: () => [], endpoints: () => [endpoint] } as unknown as AgentApiDeps['collections'];
  const total = async (filter: string, redact = true) => (await setup([], { redact, extra: { collections } }).call('get_collection', { id: 'shop', filter })).total;
  expect([await total(S), await total('v1/me?token'), await total(S, false)]).toEqual([0, 1, 1]);
});
