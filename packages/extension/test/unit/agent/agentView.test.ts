// CONTRACTS §27.4: which rule or reply was used tells an agent nothing about what is redacted. The real host and proxy, no network: a mock
// answers, and the server doesn't exist.
import { once } from 'events';
import * as http from 'http';
import * as net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { InterceptProxy, type Exchange, type Rule } from '@flutter-intercept/proxy';
import { createAgentApi, type AgentApiDeps } from '../../../src/agent/api';
import { AGENT_VIEW_MAX_CHARS, agentView, redactLogLine } from '../../../src/agent/redact';
import { InterceptProxyHost } from '../../../src/proxyHost';
import { validateRule } from '../../../src/ui/controller';

const OPAQUE = `Zk9-${'Ab1_'.repeat(9)}`;
let host: InterceptProxyHost;
afterEach(() => host.stop());

async function agent() {
  const settings = { access: 'readWrite' as const, redactSecrets: true, interceptEnabled: true };
  host = new InterceptProxyHost({ getPort: () => 0, factory: (o) => new InterceptProxy(o) });
  const api = createAgentApi({ host, applyRules: (r: Rule[]) => host.setRules(r), clear: () => undefined, getSettings: () => settings, launcher: { sessions: () => [] }, projectRoot: () => '/proj' } as unknown as AgentApiDeps);
  await host.start();
  const call = async (tool: Parameters<typeof api.call>[0], input: Record<string, unknown> = {}) => (await api.call(tool, input)) as any;
  return { settings, call };
}

/** The app sends `asks`, each after the answer to the one before; what it got, and what the agent reads of it. */
async function talk(call: (t: 'get_frames', i: Record<string, unknown>) => Promise<any>, asks: string[]) {
  const app = new WebSocket('ws://live.example/feed', { createConnection: () => net.connect(host.port!, '127.0.0.1') } as WebSocket.ClientOptions);
  await once(app, 'open');
  const got: string[] = [];
  for (const a of asks) {
    const next = once(app, 'message');
    app.send(a);
    got.push(String((await next)[0]));
  }
  const { id } = host.getExchanges().at(-1) as Exchange;
  const read = (await call('get_frames', { id })).frames.map((f: any) => f.text).join('\n');
  app.terminate();
  return { got, read };
}
const guess = (contains: string) => ({ url: 'ws://live.example/*', replies: [{ contains, messages: [{ text: 'right' }] }, { messages: [{ text: 'wrong' }] }] });

describe('a WebSocket mock of an agent', () => {
  it.each([
    ['a number under a secret name', '{"session":{"id":48213377}}', '"id":48'],
    ['a text in a secret list', '{"tokens":["4821","x"]}', ',"x"]'],
    ['a part of a token', '{"token":"hunter2"}', 'en":"hun'],
    ['a value known by its look', `{"v":"${OPAQUE}"}`, '"Zk9-'],
  ])('%s: a right guess and a wrong one look the same', async (_n, ask, contains) => {
    const { call, settings } = await agent();
    const { ruleId } = await call('add_ws_mock', guess(contains));
    expect((await talk(call, [ask])).got).toEqual(['wrong']);
    host.setRules(host.getRules().map((r) => validateRule(JSON.parse(JSON.stringify({ ...r, name: 'edited in the panel' }))))); // as setRules and a restart of the editor
    expect((await talk(call, [ask])).got).toEqual(['wrong']);
    await host.stop();
    await host.start();
    expect((await talk(call, [ask])).got).toEqual(['wrong']);
    settings.redactSecrets = false; // the user shows agents everything
    expect((await talk(call, [ask])).got).toEqual(['right']);
    expect(host.getRules()[0]).toMatchObject({ id: ruleId });
    expect(host.getRules()[0]).not.toHaveProperty('byAgent');
  });

  it('any text it can see fits, also "[redacted]"; a message over the limit fits nothing', async () => {
    const { call } = await agent();
    const long = `{"type":"subscribe","x":"${'x '.repeat(AGENT_VIEW_MAX_CHARS / 2)}"}`;
    for (const [contains, ask, answer] of [['ype":"sub', '{"type":"subscribe"}', 'right'], ['"token":"[redacted]"', '{"token":"a"}', 'right'], ['ype":"sub', long, 'wrong']]) {
      await call('add_ws_mock', guess(contains));
      expect((await talk(call, [ask])).got).toEqual([answer]);
    }
  });

  it.each(['"{{$.payload}}"', '{{$.payload}}', '"{{$.v}}"', '"{{$.u}}"', '{"x":{{$.payload}}}', '{"x":"a{{$.v}}"}', '{{$}}', '{"x":"{{$.query}}"}'])('its answer %s has no secret of the message', async (text) => {
    const { call } = await agent();
    await call('add_ws_mock', { url: 'ws://live.example/*', replies: [{ messages: [{ text }] }] });
    const ask = JSON.stringify({ payload: '{"token":"hunter2x"}', v: OPAQUE, u: 'https://a.example/cb?access_token=hunter2x', query: 'mutation { login(password: "hunter2x") }' });
    const { got, read } = await talk(call, [ask]);
    expect(got[0] + read).not.toMatch(/hunter2x|Ab1_Ab1_/);
    expect(got[0]).toContain('[redacted]');
  });
});

describe('other rules of an agent', () => {
  it('a URL pattern is compared with the URL as agents see it', async () => {
    const { call } = await agent();
    host.setRules([{ id: 'mine', enabled: true, match: { url: '*' }, action: { kind: 'mock', status: 202, body: '' } }]);
    const get = async (path: string) => {
      const r = http.request({ host: '127.0.0.1', port: host.port, path: `http://live.example${path}`, agent: false });
      r.end();
      const [res] = (await once(r, 'response')) as [http.IncomingMessage];
      res.resume();
      return res.statusCode;
    };
    for (const url of ['*oken=hun*', '*/reset/Zk9*', '*/v1/items*']) await call('add_mock', { url, status: 201, body: '' });
    expect([await get('/a?token=hunter2'), await get(`/reset/${OPAQUE}`), await get('/v1/items?q=1')]).toEqual([202, 202, 201]);
  });

  it('only the host says that a rule is an agent\'s', () => {
    const rule = { id: 'x', enabled: true, match: { url: '*' }, action: { kind: 'block', mode: 'reset' } };
    expect(validateRule(rule)).toBeTruthy();
    expect(() => validateRule({ ...rule, byAgent: true })).toThrow(/byAgent/);
  });
});

it('a message full of escaped quotes costs no time (the app waits for its answer)', () => {
  const from = performance.now();
  agentView('message', '\\"'.repeat(AGENT_VIEW_MAX_CHARS / 2));
  expect(performance.now() - from).toBeLessThan(300); // it was a second
});

it('a log line: a value after a secret name in the middle of a sentence', () => {
  expect(redactLogLine('login failed for password hunter2hunter2 user')).toBe('login failed for password [redacted] user');
  expect(redactLogLine('sent the new "token": (a1b2), then 3 more')).not.toContain('a1b2');
  for (const prose of ['FormatException: Unexpected token in line 3', 'no session for user 12']) expect(redactLogLine(prose)).toBe(prose);
});
