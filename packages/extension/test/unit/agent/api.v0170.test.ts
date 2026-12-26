// CONTRACTS §25.8 (v0.17.0) agent side, no new tool: get_status `trafficIssues`, list_requests `issue` → `issues[]`,
// get_request `compareWith` → `diff`; one exchange is looked up with the host's getExchange (§25.6).
import { EventEmitter } from 'events';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { createAgentApi, type AgentApiDeps, type ResolvedFrame } from '../../../src/agent/api';
import { AGENT_SECTION } from '../../../src/agent/instructions';
import { invocationMessage } from '../../../src/agent/lmTools';
import { ALL_TOOLS, parseToolInput, TOOL_DOCS } from '../../../src/agent/schema';
import type { AgentAccess, AppLauncher } from '../../../src/agent/types';
import { fileUri } from '../platform';
import { expectWithin } from '../timing';

const API = 'https://api.example.com';
const T = 1_760_000_000_000;
const KB16 = 16 * 1024;
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXZhbHVl';

class FakeHost extends EventEmitter {
  running = true;
  port: number | undefined = 8899;
  exchanges: Exchange[] = [];
  rules: Rule[] = [];
  getExchanges() {
    return this.exchanges;
  }
  getRules() {
    return this.rules;
  }
  resume() {}
  abort() {}
}

function x(id: string, path: string, at: number, over: Partial<Exchange> = {}): Exchange {
  return {
    id, startedAt: T + at, durationMs: 100, method: 'GET', url: `${API}${path}`, requestHeaders: {}, status: 200,
    responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"ok":true}', encoding: 'utf8' }, state: 'completed', ...over,
  };
}
const from = (uri: string, fn = 'UserApi.load', line = 42): Partial<Exchange> => ({
  source: { frames: [{ fn: 'DioMixin.fetch', uri: 'package:dio/src/dio_mixin.dart', line: 400 }, { fn, uri, line, column: 18, afterAsyncGap: true }], appFrame: 1 },
});
/** Two identical requests at the same time, and one request per user. */
const wasteful = (): Exchange[] => [
  x('d1', '/me?token=SECRET1', 0, from('package:demo_app/api/me_api.dart', 'MeApi.load', 7)),
  x('d2', '/me?token=SECRET1', 40, from('package:demo_app/api/me_api.dart', 'MeApi.load', 7)),
  x('alone', '/config', 5000),
  ...Array.from({ length: 6 }, (_, i) => x(`u${i}`, `/users/${i + 1}`, 10_000 + i * 50, from('package:demo_app/api/user_api.dart'))),
];

function setup(exchanges: Exchange[], opts: { access?: AgentAccess; redact?: boolean; extra?: Partial<AgentApiDeps>; host?: Record<string, unknown> } = {}) {
  const host = Object.assign(new FakeHost(), opts.host);
  host.exchanges = exchanges;
  const deps: AgentApiDeps = {
    host,
    applyRules: () => undefined,
    clear: () => undefined,
    getSettings: () => ({ access: opts.access ?? 'readOnly', redactSecrets: opts.redact ?? true, interceptEnabled: true }),
    launcher: { launch: vi.fn(), stop: vi.fn(), hotRestart: vi.fn(), sessions: () => [] } as unknown as AppLauncher,
    projectRoot: () => path.join(path.sep, 'proj'),
    now: () => T,
    ...opts.extra,
  };
  const api = createAgentApi(deps);
  return { api, host, call: async (tool: Parameters<typeof api.call>[0], input: Record<string, unknown> = {}) => (await api.call(tool, input)) as any };
}

describe('get_status trafficIssues', () => {
  it('counts the issues of each kind, 0 included', async () => {
    expect((await setup(wasteful()).call('get_status')).trafficIssues).toEqual({ duplicates: 1, nPlusOne: 1 });
    expect((await setup([]).call('get_status')).trafficIssues).toEqual({ duplicates: 0, nPlusOne: 0 });
  });
});

describe('list_requests issue', () => {
  const resolveFrames = (frames: { uri: string }[]): ResolvedFrame[] =>
    frames.map((f: any) => ({ ...f, inProject: true, path: path.join(path.sep, 'proj', 'lib', f.uri.replace('package:demo_app/', '')) }));

  it('gives only the requests of such issues, and describes each issue without its internal id', async () => {
    const { call } = setup(wasteful(), { extra: { resolveFrames } });
    const r = await call('list_requests', { issue: 'any' });
    expect(r.items.map((i: any) => i.id)).toEqual(['u5', 'u4', 'u3', 'u2', 'u1', 'u0', 'd2', 'd1']);
    expect(r.total).toBe(8);
    expect(r.issues).toEqual([
      {
        kind: 'n+1', method: 'GET', host: 'api.example.com', route: '/users/{id}', count: 6, ids: ['u0', 'u1', 'u2', 'u3', 'u4', 'u5'], windowMs: 250, extraMs: 500, extraBytes: 55,
        source: { fn: 'UserApi.load', uri: 'package:demo_app/api/user_api.dart', path: 'lib/api/user_api.dart', line: 42, column: 18 },
      },
      {
        kind: 'duplicate', method: 'GET', host: 'api.example.com', route: '/me', count: 2, ids: ['d1', 'd2'], windowMs: 40, extraMs: 100, extraBytes: 11,
        source: { fn: 'MeApi.load', uri: 'package:demo_app/api/me_api.dart', path: 'lib/api/me_api.dart', line: 7, column: 18 },
      },
    ]);
    expect(JSON.stringify(r)).not.toContain('SECRET1');
    expect(r).not.toHaveProperty('issuesTotal');
  });

  it('filters by kind, and leaves the answer as it was without issue', async () => {
    const { call } = setup(wasteful());
    expect((await call('list_requests', { issue: 'duplicate' })).issues.map((i: any) => i.kind)).toEqual(['duplicate']);
    expect((await call('list_requests', { issue: 'n+1' })).items).toHaveLength(6);
    const all = await call('list_requests');
    expect(all.total).toBe(9);
    expect(all).not.toHaveProperty('issues');
    expect(await setup([x('a', '/me', 0)]).call('list_requests', { issue: 'any' })).toEqual({ items: [], total: 0, issues: [] });
  });

  // REVIEW-17 #4: "the same request twice" would confirm a value the agent put into a request it held at a breakpoint
  it('leaves out requests a rule handled, except the answers of a collection', async () => {
    const poll = (id: string, at: number, over: Partial<Exchange> = {}) => x(id, '/poll?pin=4831', at, over);
    const seen = async (over: Partial<Exchange>, redact = true) => {
      const { call } = setup([poll('edited', 0, over), poll('next', 40)], { redact });
      return [(await call('list_requests', { issue: 'duplicate' })).issues.length, (await call('get_status')).trafficIssues.duplicates];
    };
    expect(await seen({ matchedRuleId: 'agent_bp' })).toEqual([0, 0]);
    expect(await seen({ matchedRuleId: 'collection:shop:3' })).toEqual([1, 1]);
    expect(await seen({})).toEqual([1, 1]);
    expect(await seen({ matchedRuleId: 'agent_bp' }, false)).toEqual([1, 1]); // the values are not hidden then
  });

  it('applies the other filters: issues without a request in the answer are left out', async () => {
    const { call } = setup(wasteful());
    const me = await call('list_requests', { issue: 'any', url: '*/me*' });
    expect([me.total, me.issues.map((i: any) => i.route)]).toEqual([2, ['/me']]);
    const late = await call('list_requests', { issue: 'any', sinceMs: T + 10_200 });
    expect(late.items.map((i: any) => i.id)).toEqual(['u5', 'u4']);
    expect(late.issues).toMatchObject([{ kind: 'n+1', count: 6, ids: ['u4', 'u5'] }]); // the whole issue, only these requests
    expect(await call('list_requests', { issue: 'any', status: '5xx' })).toEqual({ items: [], total: 0, issues: [] });
    // a page of the requests still describes every issue
    const one = await call('list_requests', { issue: 'any', limit: 1 });
    expect([one.items.length, one.total, one.issues.length]).toEqual([1, 8, 2]);
    // the redacted value can't be asked for
    expect((await call('list_requests', { issue: 'any', url: '*token=SECRET1' })).total).toBe(0);
  });

  it('never gives an absolute path for the call site, resolved or not', async () => {
    const calls = (uri: string) => Array.from({ length: 5 }, (_, i) => x(`u${i}`, `/users/${i + 1}`, i * 50, from(uri, 'main', 3)));
    const site = async (uri: string, extra: Partial<AgentApiDeps> = {}) => {
      const r = await setup(calls(uri), { extra }).call('list_requests', { issue: 'any' });
      expect(JSON.stringify(r)).not.toMatch(/file:|alice|secret-client/);
      return r.issues[0].source;
    };
    expect(await site(fileUri('/Users/alice/secret-client/bin/main.dart'))).toEqual({ fn: 'main', uri: '<outside project>', line: 3, column: 18 });
    expect(await site(fileUri('/proj/bin/tool.dart'))).toEqual({ fn: 'main', uri: '<project>/bin/tool.dart', path: 'bin/tool.dart', line: 3, column: 18 });
    expect(await site(fileUri('/Users/alice/x.dart'), { resolveFrames: () => Promise.reject(new Error('/Users/alice')) })).toEqual({ fn: 'main', uri: '<outside project>', line: 3, column: 18 });
  });

  it('gives an issue without a common call site no source, and others their own', async () => {
    const r = await setup([x('a', '/me', 0), x('b', '/me', 10), ...wasteful().slice(3)], { extra: { resolveFrames } }).call('list_requests', { issue: 'any' });
    expect(r.issues.map((i: any) => [i.kind, i.source?.fn])).toEqual([['n+1', 'UserApi.load'], ['duplicate', undefined]]);
  });

  it('keeps the answer small: 50 issues, 20 ids each, and the route without secrets', async () => {
    const list = Array.from({ length: 70 }, (_, r) => Array.from({ length: 30 }, (_, i) => x(`e${r}-${i}`, `/r${r}x/list`, r * 10_000 + i))).flat();
    const r = await setup(list).call('list_requests', { issue: 'any', limit: 1 });
    expect([r.issues.length, r.issuesTotal, r.total]).toEqual([50, 70, 2100]);
    expect(r.issues[0]).toMatchObject({ route: '/r69x/list', count: 30 });
    expect(r.issues[0].ids).toEqual(Array.from({ length: 20 }, (_, i) => `e69-${i}`));
    const secret = await setup([x('a', `/reset/${JWT}`, 0), x('b', `/reset/${JWT}`, 10)]).call('list_requests', { issue: 'duplicate' });
    expect(secret.issues).toHaveLength(1);
    expect(JSON.stringify(secret)).not.toContain(JWT);
  });

  it('is a read tool, with a schema and a message of its own', async () => {
    await expect(setup([], { access: 'off' }).call('list_requests', { issue: 'any' })).rejects.toMatchObject({ code: 'access' });
    await expect(setup([]).call('list_requests', { issue: 'slow' })).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/issue/) });
    expect(parseToolInput('list_requests', { issue: 'n+1' })).toEqual({ issue: 'n+1', limit: 50 });
    expect(invocationMessage('list_requests', { issue: 'any' })).toBe('Looking for duplicate and N+1 requests');
    expect(invocationMessage('list_requests', { issue: 'n+1', url: '*/users*' })).toBe('Looking for N+1 requests matching */users*');
  });
});

describe('get_request compareWith', () => {
  const json = (o: unknown): Partial<Exchange> => ({ responseBody: { text: JSON.stringify(o), encoding: 'utf8' } });
  const auth = (v: string): Partial<Exchange> => ({ requestHeaders: { authorization: `Bearer ${v}`, accept: 'application/json' } });
  const compare = async (a: Partial<Exchange>, b: Partial<Exchange>, redact = true): Promise<string> =>
    (await setup([x('a', '/v1/users/1', 0, a), x('b', '/v1/users/1', 500, b)], { redact }).call('get_request', { id: 'a', includeBodies: false, compareWith: 'b' })).diff;

  it('gives a unified diff of both requests, secrets redacted', async () => {
    const { call } = setup([
      x('bad', '/v1/users/1?token=T1', 0, { ...auth('SECRET1'), status: 401, ...json({ error: 'expired', session: 'SECRET2', n: 1 }) }),
      x('good', '/v1/users/1?token=T1', 900, { ...auth('SECRET3'), ...json({ id: 1, session: 'SECRET2', n: 1 }) }),
    ]);
    const r = await call('get_request', { id: 'bad', compareWith: 'good' });
    expect(r).toMatchObject({ id: 'bad', status: 401, responseBody: { text: expect.stringContaining('expired') } });
    expect(r.diff).toBe(
      [
        '--- bad', '+++ good',
        '@@ -1,11 +1,11 @@ response',
        ' GET https://api.example.com/v1/users/1?token=[redacted]',
        '     accept: application/json',
        '     authorization: [redacted, differs]',
        '-→ 401',
        '+→ 200',
        '     content-type: application/json',
        ' ',
        '     {',
        '-      "error": "expired",',
        '+      "id": 1,',
        '       "session": "[redacted]",',
        '       "n": 1',
        '     }',
      ].join('\n'),
    );
    expect(JSON.stringify(r)).not.toMatch(/SECRET|T1/);
    expect(await call('get_request', { id: 'bad' })).not.toHaveProperty('diff');
  });

  it('stays redacted when redaction is off (the §25.5 texts always are)', async () => {
    const d = await compare(auth('SECRET1'), { ...auth('SECRET1'), status: 500 }, false);
    expect(d).toContain('authorization: [redacted]\n');
    expect(d).not.toContain('SECRET1');
  });

  it('says in words that nothing differs, and when not everything was compared', async () => {
    expect(await compare({}, { startedAt: T + 9, responseHeaders: { 'content-type': 'application/json', date: 'now' } })).toMatch(/^No difference: method, URL, status, headers and bodies are the same\./);
    const long = (end: string): Partial<Exchange> => ({ responseBody: { text: 'x'.repeat(300_000) + end, encoding: 'utf8' } });
    expect(await compare(long('a'), long('b'))).toMatch(/^No difference in the part that was compared/);
    const cut: Partial<Exchange> = { responseBody: { text: '{"a":', encoding: 'utf8', truncated: true } };
    expect(await compare(cut, cut)).toMatch(/^No difference in the part that was compared/);
  });

  it('names the part a change is in', async () => {
    const body = (o: unknown): Partial<Exchange> => ({ method: 'POST', requestBody: { text: JSON.stringify(o), encoding: 'utf8' }, responseBody: { text: '{"a":1,"b":2,"c":3,"d":4,"e":5}', encoding: 'utf8' } });
    expect(await compare(body({ q: 1 }), body({ q: 2 }))).toMatch(/@@ request\n/);
    expect(await compare({}, { requestHeaders: { 'x-new': '1' } })).toMatch(/@@ request\n[^@]*\+ {4}x-new: 1\n/);
    expect(await compare({ kind: 'sse', frames: [] }, { kind: 'sse', frames: [{ dir: 'receive', at: T, kind: 'event', text: 'x', size: 1 }] })).toMatch(/@@\n/);
  });

  it('tells binary contents apart without a hash', async () => {
    const png = (b64: string): Partial<Exchange> => ({ responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: b64, encoding: 'base64' } });
    const d = await compare(png('iVBORw0KGgo='), png('iVBORw0KGgs='));
    expect(d).toContain('-    [binary 8 bytes, content #1]\n+    [binary 8 bytes, content #2]');
    expect(d).not.toMatch(/sha256|4c4b6a/);
    const frames = (b64: string): Partial<Exchange> => ({ kind: 'grpc', url: `${API}/pkg.Users/Get`, frames: [{ dir: 'send', at: T, kind: 'message', base64: b64, size: 2 }] });
    expect(await compare(frames('CAE='), frames('CAI='))).not.toContain('sha256');
  });

  it('does not say whether a secret is the same when an agent could have chosen it (REVIEW-4 #1)', async () => {
    const real: Partial<Exchange> = { ...auth('SECRET1'), ...json({ pin: 1234, n: 1 }) };
    for (const by of [{ initiator: 'agent' }, { matchedRuleId: 'agent_1', state: 'mocked' }] as Partial<Exchange>[]) {
      const [right, wrong] = [await compare(real, { ...real, ...json({ pin: 1234, n: 2 }), ...by }), await compare(real, { ...real, ...json({ pin: 1235, n: 2 }), ...by })];
      expect(wrong).toBe(right);
      expect(wrong).toContain('"pin": "[redacted]"');
      expect(wrong).toMatch(/^\[an agent or a rule had a part in one of these requests: .* is not said\]\n--- a\n/);
    }
    expect(await compare(real, { ...real, ...json({ pin: 1235, n: 2 }), initiator: 'editor' })).toContain('"pin": "[redacted, differs]"');
  });

  // REVIEW-17 #1: the number of characters left out told a right guess from a wrong one
  it('gives the same answer for a right and a wrong guess of the same length, however long the body is', async () => {
    const login = (id: string, pin: string, over: Partial<Exchange> = {}) =>
      x(id, '/login', 0, { method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: { text: `{"pin":"${pin}","pad":"${'y'.repeat(300_000)}"}`, encoding: 'utf8' }, ...over });
    const answer = async (guess: string, over: Partial<Exchange>) =>
      (await setup([login('app', '4831'), login('mine', guess, over)]).call('get_request', { id: 'app', compareWith: 'mine', includeBodies: false })).diff as string;
    for (const over of [{ initiator: 'agent' }, { matchedRuleId: 'r1' }] as Partial<Exchange>[]) expect(await answer('0000', over)).toBe(await answer('4831', over));
  });

  it('stays within 16 KB, in time, for large bodies', async () => {
    const list = (c: string): Partial<Exchange> => json(Array.from({ length: 100_000 }, (_, i) => `${c}${i}`));
    const five = (c: string): Partial<Exchange> => json({ [c]: 'é'.repeat(2_500_000), rest: c });
    for (const make of [list, five]) {
      let d = '';
      await expectWithin(async () => (d = await compare(make('a'), { ...make('b'), matchedRuleId: 'r' })), 5000, 1);
      expect(Buffer.byteLength(d, 'utf8')).toBeLessThanOrEqual(KB16);
      expect(d).toMatch(/\[diff cut at 16 KB: .*\]$/);
    }
  });

  it('answers an unknown id like any other lookup', async () => {
    const { call } = setup([x('a', '/me', 0)]);
    const unknown = (id: string) => ({ code: 'not_found', message: `no recorded exchange with id "${id}" (it may have been cleared or evicted)` });
    await expect(call('get_request', { id: 'a', compareWith: 'gone' })).rejects.toMatchObject(unknown('gone'));
    await expect(call('get_request', { id: 'gone', compareWith: 'a' })).rejects.toMatchObject(unknown('gone'));
    await expect(call('get_request', { id: 'a', compareWith: '' })).rejects.toMatchObject({ code: 'invalid' });
    expect(invocationMessage('get_request', { id: 'a', compareWith: 'b' })).toBe('Comparing request a with b');
  });
});

describe('lookup of one exchange (§25.6)', () => {
  it('uses getExchange when the host has it, and never copies the whole list for it', async () => {
    const list = [x('a', '/me', 0), x('b', '/me', 9000)];
    const getExchange = vi.fn((id: string) => list.find((e) => e.id === id));
    const { call, host } = setup(list, { host: { getExchange } });
    const all = vi.spyOn(host, 'getExchanges');
    expect(await call('get_request', { id: 'a', compareWith: 'b' })).toMatchObject({ id: 'a', diff: expect.stringMatching(/^No difference/) });
    await call('get_request_source', { id: 'a' });
    await call('get_body_shape', { id: 'a' });
    await expect(call('get_request', { id: 'gone' })).rejects.toMatchObject({ code: 'not_found' });
    expect(getExchange.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a', 'a', 'gone']);
    expect(all).not.toHaveBeenCalled();
  });
});

describe('what agents are told', () => {
  it('describes the new inputs and answers; no tool for tokens or files', () => {
    expect(TOOL_DOCS.get_status.model).toMatch(/trafficIssues \{duplicates, nPlusOne\}/);
    expect(TOOL_DOCS.list_requests.model).toMatch(/issues \[\{kind, method, host, route, count, ids/);
    expect(TOOL_DOCS.get_request.model).toMatch(/compareWith .*"\[redacted, differs\]"/);
    expect(AGENT_SECTION).toMatch(/`issue: "any"`.*`compareWith`/);
    expect(ALL_TOOLS.filter((t) => /jwt|decode|save_body|open_body/.test(t))).toEqual([]);
  });
});
