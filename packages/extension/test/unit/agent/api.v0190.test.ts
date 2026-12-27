// CONTRACTS §27.2–§27.5 (v0.19.0) agent side: the resilience check, WebSocket mocks and messages, which app a request is from,
// gRPC-Web calls sent again.
import { EventEmitter } from 'events';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { WS_MOCK_LIMITS, wsMockProblem } from '@flutter-intercept/proxy/rules';
import { createAgentApi, type AgentApiDeps } from '../../../src/agent/api';
import { buildHar } from '../../../src/agent/har';
import { confirmationText, invocationMessage, makeLmTool } from '../../../src/agent/lmTools';
import { MAX_AGENT_WS_MESSAGE_BYTES, parseToolInput, TOOL_DOCS, toolInputJsonSchema, WS_MOCK_SCHEMA_LIMITS } from '../../../src/agent/schema';
import type { AgentCheck } from '../../../src/agent/shared';
import type { AgentAccess, AppLauncher, ToolName } from '../../../src/agent/types';
import { FAULT_CASES, type FaultCandidate, type FaultRun } from '../../../src/faults/types';
import { createAppErrors } from '../../../src/ui/appErrors';
import type { AppInfo } from '../../../src/ui/protocol';

const API = 'https://api.example.com';
const WS = 'wss://api.example.com/live';
const T = 1_760_000_000_000;

afterEach(() => vi.useRealTimers());

class FakeHost extends EventEmitter {
  running = true;
  port: number | undefined = 8899;
  exchanges: Exchange[] = [];
  rules: Rule[] = [];
  resume = vi.fn();
  abort = vi.fn();
  send = vi.fn(async () => ({ id: 'sent' }));
  sendWsMessage?: ReturnType<typeof vi.fn> = vi.fn();
  getExchanges() {
    return this.exchanges;
  }
  getRules() {
    return this.rules;
  }
  add(e: Exchange) {
    this.exchanges = [...this.exchanges, e];
    this.emit('exchange', e);
  }
}

function x(id: string, p: string, at: number, over: Partial<Exchange> = {}): Exchange {
  return {
    id, startedAt: T + at, durationMs: 100, method: 'GET', url: `${API}${p}`, requestHeaders: {}, status: 200,
    responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"ok":true}', encoding: 'utf8' }, state: 'completed', ...over,
  };
}
type Frames = NonNullable<Exchange['frames']>;
const frame = (dir: 'send' | 'receive', text: string, over: Partial<Frames[number]> = {}): Frames[number] => ({ dir, at: T, kind: 'text', size: text.length, text, ...over });
const socket = (id: string, over: Partial<Exchange> = {}): Exchange => ({ id, startedAt: T, method: 'GET', url: WS, requestHeaders: {}, status: 101, kind: 'websocket', state: 'pending', frames: [], ...over });
const mocked = { simulated: 'WebSocket mock', matchedRuleId: 'm1' };

/** As the hosts implement it (shared.ts): sentences are thrown, changes are told. */
class FakeCheck implements AgentCheck {
  candidates: FaultCandidate[] = [];
  current?: FaultRun;
  listeners = new Set<() => void>();
  started: Parameters<AgentCheck['start']>[0][] = [];
  endpoints() {
    return { endpoints: this.candidates, canRestart: true };
  }
  run() {
    return this.current && structuredClone(this.current);
  }
  start(o: Parameters<AgentCheck['start']>[0]) {
    if (this.current?.state === 'running') throw new Error(this.current.by ? 'A resilience check that an agent started is still running.' : 'The user is running a resilience check.');
    this.started.push(o);
    this.current = {
      state: 'running', by: 'agent', restart: o.restart, startedAt: Date.now(), ...(o.app ? { app: o.app } : {}),
      endpoints: o.endpoints.map((key) => ({ key, method: 'GET', host: 'api.example.com', route: `/${key}`, cases: Object.fromEntries(o.cases.map((c) => [c, { state: 'waiting' }])) })),
    };
    this.tell();
  }
  stop() {
    if (this.current?.state === 'running' && this.current.by !== 'agent') throw new Error('The user started this resilience check, so only the user can stop it.');
    if (this.current?.state === 'running') this.set((r) => (r.state = 'stopped'));
  }
  onDidChange(l: () => void) {
    this.listeners.add(l);
    return { dispose: () => void this.listeners.delete(l) };
  }
  set(change: (r: FaultRun) => void) {
    change(this.current!);
    this.tell();
  }
  tell() {
    for (const l of [...this.listeners]) l();
  }
}
const candidate = (key: string, over: Partial<FaultCandidate> = {}): FaultCandidate => ({ key, method: 'GET', host: 'api.example.com', route: `/${key}`, count: 1, ...over });

function setup(opts: { redact?: boolean; access?: AgentAccess; exchanges?: Exchange[]; rules?: Rule[]; extra?: Partial<AgentApiDeps> } = {}) {
  const host = new FakeHost();
  host.exchanges = opts.exchanges ?? [];
  host.rules = opts.rules ?? [];
  const applyRules = vi.fn((rules: Rule[]) => void (host.rules = rules));
  const settings = { access: opts.access ?? ('readWrite' as AgentAccess), redactSecrets: opts.redact ?? true, interceptEnabled: true };
  const api = createAgentApi({
    host,
    applyRules,
    clear: () => undefined,
    getSettings: () => settings,
    launcher: { launch: vi.fn(), stop: vi.fn(), hotRestart: vi.fn(), sessions: () => [] } as unknown as AppLauncher,
    projectRoot: () => path.join(path.sep, 'proj'),
    now: () => Date.now(),
    newRuleId: () => 'agent_1',
    ...opts.extra,
  });
  return { host, api, applyRules, call: async (tool: ToolName, input: Record<string, unknown> = {}, signal?: AbortSignal) => (await api.call(tool, input, signal)) as any };
}

/** A check, and errors that go through the real service as the console prints them. */
function checked(opts: Parameters<typeof setup>[0] = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T });
  const check = new FakeCheck();
  check.candidates = ['a', 'b'].map((k) => candidate(k));
  let live: ReturnType<typeof setup> | undefined;
  const errors = createAppErrors({ exchanges: () => live!.host.exchanges, projectRoots: () => [], appPackages: () => ['demo_app'], enabled: () => true });
  live = setup({ ...opts, extra: { check, ...errors.forAgents, ...opts.extra } });
  errors.sessionStarted('s1');
  const s = live;
  return {
    ...s, check, errors,
    crash: (message: string, session = 's1') => errors.console(session, `[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ${message}\n#0      new User.fromJson (package:demo_app/user.dart:2:13)\n\n`),
    /** The app gets its bad answer now. */
    answer: (key: string, c: (typeof FAULT_CASES)[number], over: Partial<Exchange> = {}) => {
      const id = `${key}-${c}`;
      s.host.add(x(id, `/${key}`, Date.now() - T - 10, { durationMs: 10, status: 500, responseBody: { text: '{"error":"x"}', encoding: 'utf8' }, matchedRuleId: `fault-check-${id}`, state: 'mocked', ...over }));
      check.set((r) => (r.endpoints.find((e) => e.key === key)!.cases[c] = { state: 'testing', exchangeId: id }));
    },
    /** What the runner says of it. */
    result: (key: string, c: (typeof FAULT_CASES)[number], state: 'ok' | 'error', errorId?: string) =>
      check.set((r) => (r.endpoints.find((e) => e.key === key)!.cases[c] = { state, exchangeId: `${key}-${c}`, ...(errorId ? { errorId } : {}) })),
  };
}

describe('run_resilience_check / get_resilience_check (§27.3)', () => {
  it('starting is a write tool, reading is not; both say so when the build has no check', async () => {
    const ro = setup({ access: 'readOnly', extra: { check: Object.assign(new FakeCheck(), { candidates: [candidate('a')] }) } });
    expect((await ro.call('get_resilience_check')).endpoints).toHaveLength(1);
    await expect(ro.call('run_resilience_check')).rejects.toThrow(/read-only/);
    const off = setup({ access: 'off', extra: { check: new FakeCheck() } });
    await expect(off.call('get_resilience_check')).rejects.toThrow(/access is off/);
    const none = setup();
    for (const tool of ['get_resilience_check', 'run_resilience_check'] as const) await expect(none.call(tool)).rejects.toMatchObject({ code: 'state', message: expect.stringMatching(/not available/) });
  });

  it('without endpoints the 10 last called, all eight cases, no restart; keys are checked', async () => {
    const check = new FakeCheck();
    check.candidates = Array.from({ length: 14 }, (_, i) => candidate(`k${i}`));
    const { call } = setup({ extra: { check } });
    const r = await call('run_resilience_check', { waitMs: 0 });
    expect(check.started).toEqual([{ endpoints: check.candidates.slice(0, 10).map((c) => c.key), cases: [...FAULT_CASES], restart: false }]);
    expect(r).toMatchObject({ state: 'running', startedBy: 'agent', restart: false, counts: { waiting: 80 }, more: expect.stringMatching(/get_resilience_check/) });
    await call('run_resilience_check', { stop: true });
    await call('run_resilience_check', { endpoints: ['k12', 'k12'], cases: ['empty', 'error-500', 'empty'], restart: true, waitMs: 0 });
    expect(check.started[1]).toEqual({ endpoints: ['k12'], cases: ['error-500', 'empty'], restart: true });
    await call('run_resilience_check', { stop: true });
    await expect(call('run_resilience_check', { endpoints: ['k1', 'nope'] })).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('"nope"') });
    check.candidates = [];
    await expect(call('run_resilience_check')).rejects.toMatchObject({ code: 'state', message: expect.stringMatching(/GET requests with a JSON answer/) });
    expect((await call('get_resilience_check')).endpoints).toEqual([]);
    expect(check.started).toHaveLength(2);
  });

  it('limits: waitMs, endpoints, cases, unknown fields', () => {
    const ok = (tool: ToolName, i: object) => { try { parseToolInput(tool, i); return true; } catch { return false; } };
    expect([ok('run_resilience_check', { waitMs: 50_000 }), ok('run_resilience_check', { waitMs: 50_001 }), ok('get_resilience_check', { waitMs: 50_001 })]).toEqual([true, false, false]);
    expect([ok('run_resilience_check', { endpoints: [] }), ok('run_resilience_check', { endpoints: Array(31).fill('k') }), ok('run_resilience_check', { cases: ['explode'] }), ok('run_resilience_check', { app: '../x' }), ok('run_resilience_check', { stop: false })]).toEqual([false, false, false, false, false]);
    expect(ok('run_resilience_check', { url: '*' })).toBe(false);
  });

  it("another check's sentence reaches the agent; it stops its own check, never the user's", async () => {
    const check = new FakeCheck();
    check.candidates = [candidate('a')];
    const { call } = setup({ extra: { check } });
    check.start({ endpoints: ['a'], cases: ['empty'], restart: false });
    delete check.current!.by;
    await expect(call('run_resilience_check')).rejects.toMatchObject({ code: 'state', message: 'The user is running a resilience check.' });
    await expect(call('run_resilience_check', { stop: true })).rejects.toMatchObject({ code: 'state', message: expect.stringMatching(/only the user can stop it/) });
    expect((await call('get_resilience_check')).check).toMatchObject({ state: 'running', startedBy: 'user' });
    check.set((r) => (r.state = 'done'));
    await call('run_resilience_check', { waitMs: 0 });
    expect(await call('run_resilience_check', { stop: true })).toMatchObject({ state: 'stopped', startedBy: 'agent' });
    expect((await call('run_resilience_check', { stop: true })).note).toMatch(/no resilience check was running/);
    for (const more of [{ endpoints: ['a'] }, { cases: ['empty'] }, { restart: true }, { app: 'android:1' }]) await expect(call('run_resilience_check', { stop: true, ...more })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('waits for the end without asking again and again, at most waitMs; the state so far then', async () => {
    const l = checked();
    const asked = vi.spyOn(l.check, 'run');
    const done = l.call('run_resilience_check', { endpoints: ['a'], cases: ['empty'], waitMs: 20_000 });
    let r: any;
    void done.then((v) => (r = v));
    await vi.advanceTimersByTimeAsync(0);
    const before = asked.mock.calls.length;
    await vi.advanceTimersByTimeAsync(19_000);
    expect([r, asked.mock.calls.length]).toEqual([undefined, before]);
    l.check.set((run) => { run.state = 'done'; run.endpoints[0].cases.empty = { state: 'not-called' }; });
    await vi.advanceTimersByTimeAsync(0);
    expect(r).toMatchObject({ state: 'done', counts: { 'not-called': 1 }, results: [{ key: 'a', cases: { empty: { state: 'not-called' } } }] });
    expect(r).not.toHaveProperty('more');

    const late = l.call('run_resilience_check', { endpoints: ['a'], cases: ['empty'], waitMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await late).toMatchObject({ state: 'running', more: expect.any(String) });
    const read = l.call('get_resilience_check', { waitMs: 50_000 });
    l.check.set((run) => (run.state = 'stopped'));
    expect((await read).check.state).toBe('stopped');
    expect(l.check.listeners.size).toBe(1); // the view's own
    l.errors.dispose();
  });

  it('cancelled: before it starts nothing starts; while it waits the check goes on', async () => {
    const l = checked();
    await expect(l.call('run_resilience_check', {}, AbortSignal.abort())).rejects.toThrow(/cancelled before it started/);
    expect(l.check.started).toEqual([]);
    const ctl = new AbortController();
    const waiting = l.call('run_resilience_check', { waitMs: 50_000 }, ctl.signal);
    const failed = expect(waiting).rejects.toThrow(/the resilience check goes on/);
    await vi.advanceTimersByTimeAsync(10);
    ctl.abort();
    await failed;
    expect([l.check.current?.state, l.check.listeners.size, vi.getTimerCount()]).toEqual(['running', 1, 0]);
    l.errors.dispose();
  });

  it('results: state, the error under its name in list_app_errors, the request; appStopped and problem; never a value', async () => {
    const l = checked();
    await l.call('run_resilience_check', { cases: ['error-500', 'empty'], waitMs: 0 });
    l.answer('a', 'error-500');
    l.crash("type 'Null' is not a subtype of type 'String' in type cast");
    await vi.advanceTimersByTimeAsync(3500);
    const [error] = l.errors.errors();
    l.result('a', 'error-500', 'error', error.id);
    l.answer('b', 'error-500', { responseBody: { text: '{"card":"4111-SECRET"}', encoding: 'utf8' } });
    l.result('b', 'error-500', 'ok');
    l.check.set((r) => { r.appStopped = true; r.problem = 'The app could not be restarted, see /Users/someone/project/main.dart.'; });
    const { check } = await l.call('get_resilience_check');
    expect(check).toMatchObject({ appStopped: true, counts: { error: 1, ok: 1, waiting: 2 } });
    expect(check.results.map((p: any) => p.cases)).toEqual([
      { 'error-500': { state: 'error', errorId: error.id, requestId: 'a-error-500' }, empty: { state: 'waiting' } },
      { 'error-500': { state: 'ok', requestId: 'b-error-500' }, empty: { state: 'waiting' } },
    ]);
    // the check's own rule is nobody's guess: errors keep their text and their ids
    expect((await l.call('list_app_errors')).items).toMatchObject([{ id: error.id, message: expect.stringContaining("type 'Null'") }]);
    expect(JSON.stringify(check)).not.toMatch(/SECRET|someone/);
    expect(check.problem).toMatch(/could not be restarted/);
    l.errors.dispose();
  });

  it('with an agent\'s rule in play the state follows the clock: a right and a wrong guess look the same, at any time', async () => {
    // the runner links the app's error to the request with the secret when the guess is right, and to nothing when it is wrong
    const watch = async (right: boolean, redact = true) => {
      const l = checked({ redact });
      l.host.add(x('mock', '/me', -500, { matchedRuleId: 'agent_7', state: 'mocked' }));
      await l.call('run_resilience_check', { endpoints: ['a'], cases: ['error-500', 'empty'], waitMs: 0 });
      const seen: string[] = [];
      const look = async () => void seen.push(JSON.stringify([(await l.call('get_resilience_check')).check, (await l.call('list_app_errors')).items]));
      l.answer('a', 'error-500');
      await look();
      l.crash(`ApiException: ${right ? 'the secret' : 'another one'}`);
      await vi.advanceTimersByTimeAsync(400);
      await look();
      if (!right) l.result('a', 'error-500', 'error', l.errors.errors()[0].id);
      await look();
      await vi.advanceTimersByTimeAsync(2600);
      if (right) l.result('a', 'error-500', 'ok');
      await look();
      l.answer('a', 'empty');
      await vi.advanceTimersByTimeAsync(3100);
      l.result('a', 'empty', 'ok');
      await look();
      l.errors.dispose();
      vi.useRealTimers();
      return seen;
    };
    const right = await watch(true);
    expect(right).toEqual(await watch(false));
    const last = JSON.parse(right[right.length - 1]);
    expect(last[0]).toMatchObject({ results: [{ cases: { 'error-500': { state: 'error', errorId: 'error-1' }, empty: { state: 'ok' } } }], note: expect.stringMatching(/within 3 s/) });
    expect(last[1][0].id).toBe('error-1');
    expect(await watch(true, false)).not.toEqual(await watch(false, false)); // what would show otherwise
  });

  it('by the clock: an error after the debugger let the app go on counts, a later one and a repeated one don\'t change it', async () => {
    const l = checked();
    l.host.add(x('mock', '/me', -500, { matchedRuleId: 'agent_7' }));
    await l.call('run_resilience_check', { cases: ['error-500'], waitMs: 0 });
    l.answer('a', 'error-500');
    await vi.advanceTimersByTimeAsync(100);
    l.check.set((r) => (r.appStopped = true));
    await vi.advanceTimersByTimeAsync(60_000);
    l.check.set((r) => delete r.appStopped);
    await vi.advanceTimersByTimeAsync(900);
    l.crash('Bad state: No element');
    await vi.advanceTimersByTimeAsync(4000);
    l.result('a', 'error-500', 'error');
    l.answer('b', 'error-500');
    await vi.advanceTimersByTimeAsync(3500);
    l.result('b', 'error-500', 'ok');
    for (let i = 0; i < 1100; i++) l.crash('Bad state: Too many elements'); // the times that are kept are full of it
    await vi.advanceTimersByTimeAsync(500);
    const cases = (await l.call('get_resilience_check')).check.results.map((p: any) => p.cases['error-500']);
    expect(cases).toEqual([{ state: 'error', errorId: 'error-1', requestId: 'a-error-500' }, { state: 'ok', requestId: 'b-error-500' }]);
    l.host.exchanges = [];
    l.host.add(x('mock2', '/me', 0, { matchedRuleId: 'agent_7' }));
    expect((await l.call('get_resilience_check')).check.counts).toEqual({ unknown: 2 });
    l.errors.dispose();
  });

  it('one app of several: its endpoints, also those it called before it was started again', async () => {
    const check = new FakeCheck();
    check.candidates = [candidate('mine', { app: 'android:2' }), candidate('before', { app: 'android:1' }), candidate('other', { app: 'macos:9' }), candidate('unknown')];
    const apps = [app('android:1', 'phone', { running: false }), app('android:2', 'phone'), app('macos:9', 'mac', { name: 'admin' })];
    const { call } = setup({ extra: { check, apps: () => apps } });
    const seen = await call('get_resilience_check');
    expect(seen.endpoints.map((e: any) => e.app)).toEqual(['android:2', 'android:1', 'macos:9', undefined]);
    await expect(call('run_resilience_check', { app: 'android:2', endpoints: ['other'] })).rejects.toThrow(/no endpoint "other" of this app/);
    await call('run_resilience_check', { app: 'android:2', waitMs: 0 });
    expect(check.started).toEqual([expect.objectContaining({ endpoints: ['mine', 'before', 'unknown'], app: 'android:2' })]);
  });

  it('the description says what happens to the app', () => {
    const text = TOOL_DOCS.run_resilience_check.model;
    for (const re of [/CHANGES what the running app receives/, /only GET requests get bad answers/, /Without restart: true the app itself must call each endpoint again/]) expect(text).toMatch(re);
  });
});

const app = (id: string, place: string, over: Partial<AppInfo> = {}): AppInfo => ({ app: id, name: 'shop', device: 'Pixel 9', place, running: true, ...over });

describe('add_ws_mock (§27.4)', () => {
  const add = (input: Record<string, unknown>, opts: Parameters<typeof setup>[0] = {}) => {
    const s = setup(opts);
    return { ...s, added: () => s.call('add_ws_mock', { url: 'wss://api.example.com/live*', ...input }) };
  };

  it('adds the rule first, named, with times and ttlMs; the proxy accepts it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: T });
    const input = {
      onOpen: [{ text: '{"type":"hello"}' }, { base64: 'AAEC', delayMs: 5 }],
      replies: [{ contains: '"type":"subscribe"', messages: [{ text: '{"id":{{$.id}},"ok":true}' }], times: 2 }, { messages: [] }],
      repeat: { messages: [{ text: '{"price":1}' }], everyMs: 1000, times: 3 },
      close: { afterMs: 5000, code: 3001, reason: 'bye' },
      protocol: 'graphql-ws',
    };
    const { host, added } = add({ ...input, times: 2, ttlMs: 60_000 }, { rules: [{ id: 'old', enabled: true, match: { url: '*' }, action: { kind: 'block', mode: 'reset' } }] });
    expect(await added()).toEqual({ ruleId: 'agent_1' });
    expect(host.rules.map((r) => r.id)).toEqual(['agent_1', 'old']);
    expect(host.rules[0]).toMatchObject({
      name: '[agent] WebSocket mock wss://api.example.com/live*: 2 on open, 2 replies, every 1000 ms, closes after 5000 ms',
      match: { url: 'wss://api.example.com/live*' }, times: 2, expiresAt: T + 60_000, action: { kind: 'wsMock', ...input },
    });
    const named = add({ name: 'prices' });
    await named.added();
    expect(named.host.rules[0]).toMatchObject({ name: '[agent] prices', action: { kind: 'wsMock' } });
  });

  it('refuses what add_mock refuses, patterns that are not for WebSockets, and read-only access', async () => {
    await expect(add({ url: 'https://api.example.com/*' }).added()).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/ws:\/\/ or wss:\/\//) });
    await expect(add({ url: 'wss://api.example.com/live?access_token=a*' }).added()).rejects.toThrow(/access_token/);
    await expect(add({ url: '/wss:.*/' }).added()).rejects.toThrow(/regex/);
    await expect(add({}, { access: 'readOnly' }).added()).rejects.toThrow(/read-only/);
    for (const input of [
      { onOpen: [{ text: 'a', base64: 'AA==' }] }, { onOpen: [{}] }, { onOpen: [{ text: 'x', delay: 5 }] }, { onOpen: [{ text: '{{$.id}}' }] }, { replies: [{ messages: [{ text: '{{$.a[*]}}' }] }] },
      { repeat: { messages: [{ text: 'x' }], everyMs: 49 } }, { repeat: { messages: [], everyMs: 1000 } }, { close: { afterMs: 1, code: 1006 } }, { close: { afterMs: 1, reason: 'é'.repeat(62) } },
      { protocol: 'a, b' }, { onOpen: Array(101).fill({ text: 'x' }) }, { replies: Array(51).fill({ messages: [] }) }, { onOpen: [{ text: 'x'.repeat(256 * 1024 + 1) }] }, { onOpen: Array(5).fill({ text: 'x'.repeat(256 * 1024) }) },
      { onOpen: [{ text: 'x', delayMs: 60_001 }] }, { times: 1001 }, { method: 'GET' },
    ]) {
      const s = add(input);
      await expect(s.added(), JSON.stringify(input).slice(0, 80)).rejects.toMatchObject({ code: 'invalid' });
      expect(s.applyRules).not.toHaveBeenCalled();
    }
  });

  it('the schema has literally the limits of the proxy', () => {
    for (const [k, v] of Object.entries(WS_MOCK_SCHEMA_LIMITS)) expect([k, WS_MOCK_LIMITS[k as keyof typeof WS_MOCK_LIMITS]]).toEqual([k, v]);
    // the largest message in base64 passes the schema and the proxy's check
    const base64 = Buffer.alloc(WS_MOCK_LIMITS.messageBytes).toString('base64');
    const i = parseToolInput('add_ws_mock', { url: 'ws://x/*', onOpen: [{ base64 }], close: { afterMs: 3_600_000, code: 4999, reason: 'x'.repeat(123) }, repeat: { messages: [{ text: 'x' }], everyMs: 3_600_000, times: 1_000_000 } });
    expect(wsMockProblem({ kind: 'wsMock', onOpen: i.onOpen, close: i.close, repeat: i.repeat })).toBeUndefined();
  });

  it('contains may be any text (what it is compared with: agentView.test.ts); a {{$…}} that names a secret is refused', async () => {
    for (const contains of ['en":"a', 'hunter', '"pin":1']) expect(await add({ replies: [{ contains, messages: [] }] }).added()).toEqual({ ruleId: 'agent_1' });
    for (const p of ['$.token', '$.session.id', "$['api_key']", '$.user.password']) {
      const text = `{"id":{{$.id}},"x":"{{${p}}}"}`;
      await expect(add({ replies: [{ messages: [{ text }] }] }).added(), p).rejects.toThrow(/reply 1: .*only see redacted/);
      expect(await add({ replies: [{ messages: [{ text }] }] }, { redact: false }).added()).toEqual({ ruleId: 'agent_1' });
    }
  });

  it("a value that is hidden in the app's message is hidden in the answer it was copied to", async () => {
    const opaque = `Zk9-${'Ab1_'.repeat(9)}`;
    const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
    const hidden = [
      `{"x":"${opaque}"}`, `{"x":"${jwt}"}`, '{"x":"{\\"token\\":\\"hunter2x\\"}"}', '{"x":{"token":"hunter2x"}}', '{"x":"{"token":"hunter2x"}"}', `{"x":"{"v":"${opaque}"}"}`, '{"x":"{"v":"ghp_hunter2xhunter2x"}"}', `{"x":"["${jwt}"]"}`,
      // a template alone as the whole message, and the inside of a text without its quotes
      '"{\\"token\\":\\"hunter2x\\"}"', '{\\"token\\":\\"hunter2x\\"}', '{"x":{\\"token\\":\\"hunter2x\\"}}', `"${opaque}"`, '"https://a.example/cb?access_token=hunter2x"',
    ];
    const read = async (texts: string[], over: Partial<Exchange>, redact = true) => (await setup({ redact, exchanges: [socket('w', { frames: texts.map((t) => frame('receive', t)), ...over })] }).call('get_frames', { id: 'w' })).frames.map((f: any) => f.text);
    for (const text of await read(hidden, mocked)) expect(text).not.toMatch(/hunter2x|Ab1_Ab1_|a{20}/);
    expect(await read(hidden, mocked, false)).toEqual(hidden);
    const har = JSON.stringify(buildHar([socket('w', { ...mocked, frames: hidden.map((t) => frame('receive', t)) })], { redact: true, creatorVersion: '0' }));
    expect(har).toContain('_webSocketMessages');
    expect(har).not.toMatch(/hunter2x|Ab1_Ab1_|a{20}/);
    const plain = ['{"type":"tick","price":12.5,"id":"64b1f0c2e4b0a1b2c3d4e5f6"}', '{"a":"say \\"hi\\""}', 'pong'];
    expect(await read(plain, mocked)).toEqual(plain);
  });

  it('get_request names the mock that answered; only its id when the rule is gone; nobody else has it', async () => {
    const rule: Rule = { id: 'm1', name: 'my prices', enabled: true, match: { url: 'wss://*' }, action: { kind: 'wsMock' } };
    const list = [socket('w', mocked), socket('slow', { ...mocked, simulated: 'Slow 3G · WebSocket mock', state: 'mocked' }), socket('real'), x('http', '/x', 0, { matchedRuleId: 'm1', simulated: 'WebSocket mock' })];
    const { call, host } = setup({ exchanges: list, rules: [rule] });
    const of = async (id: string) => (await call('get_request', { id })).mockedBy;
    expect([await of('w'), await of('slow'), await of('real'), await of('http')]).toEqual([{ ruleId: 'm1', name: 'my prices' }, { ruleId: 'm1', name: 'my prices' }, undefined, undefined]);
    host.rules = [];
    expect(await of('w')).toEqual({ ruleId: 'm1' });
  });
});

describe('list_rules with redaction (§27.4)', () => {
  const view = async (action: Rule['action'], redact = true) => (await setup({ redact, rules: [{ id: 'r', enabled: true, match: { url: 'wss://*' }, action }] }).call('list_rules')).rules[0].action;

  it('a WebSocket mock: every text as get_frames shows it, binary by size', async () => {
    const S = 'hunter2x';
    const action: Rule['action'] = {
      kind: 'wsMock',
      onOpen: [{ text: `{"token":"${S}","n":1.0}`, delayMs: 5 }, { base64: Buffer.from(S).toString('base64') }],
      replies: [
        { contains: `"password":"${S}"`, messages: [{ text: `{"id":{{$.id}},"session":{"id":"${S}","at":{{$.at}}},"ref":"r-{{$.ref}}"}` }], times: 2 },
        { contains: `"token":"${S}`, messages: [{ text: `authorization: Bearer ${S}` }] },
      ],
      repeat: { messages: [{ text: `{"apiKey":"${S}"}` }], everyMs: 1000 },
      close: { afterMs: 5, reason: `token: ${S}` },
      protocol: `base64url.bearer.authorization.k8s.io.${S}`,
    };
    const seen = await view(action);
    expect(JSON.stringify(seen)).not.toContain(S);
    expect(JSON.stringify(seen)).not.toContain(Buffer.from(S).toString('base64'));
    expect(seen).toMatchObject({
      onOpen: [{ text: '{"token":"[redacted]","n":1.0}', delayMs: 5 }, { text: '[binary 8 bytes]', binary: true }],
      replies: [{ contains: '"password":"[redacted]"', messages: [{ text: '{"id":{{$.id}},"session":"[redacted]","ref":"r-{{$.ref}}"}' }], times: 2 }, {}],
      repeat: { everyMs: 1000 }, close: { afterMs: 5 },
    });
    expect(await view(action, false)).toEqual(action);
  });

  it('a mutation that writes a secret; a kind nobody has looked at shows its name only', async () => {
    const ops = [
      { path: '$.token', op: 'set' as const, value: 'hunter2x' }, { path: '$.session.id', op: 'set' as const, valueJson: '"hunter2x"' }, { path: '$.user', op: 'set' as const, value: { password: 'hunter2x', name: 'A' } },
      { path: '$.user', op: 'set' as const, valueJson: '{"password":"hunter2x","n":1.0}' }, { path: '$.price', op: 'set' as const, valueJson: '1.0' }, { path: '$.token', op: 'null' as const },
    ];
    const seen = await view({ kind: 'mutate', ops });
    expect(JSON.stringify(seen)).not.toContain('hunter2x');
    expect(seen.ops.slice(2)).toEqual([
      { path: '$.user', op: 'set', value: { password: '[redacted]', name: 'A' } }, { path: '$.user', op: 'set', valueJson: '{"password":"[redacted]","n":1.0}' }, ops[4], ops[5],
    ]);
    expect(await view({ kind: 'telepathy', thought: 'hunter2x' } as unknown as Rule['action'])).toEqual({ kind: 'telepathy' });
  });
});

describe('send_ws_message (§27.4)', () => {
  it('sends to the app or to the server; since is where the answer begins; it counts as something of the agent', async () => {
    const { host, call } = setup({ exchanges: [socket('w', { framesDropped: 7, frames: [frame('receive', 'a')] }), socket('held', { state: 'paused-response' })] });
    expect(await call('send_ws_message', { id: 'w', to: 'app', text: '{"type":"x"}' })).toEqual({ sent: true, to: 'app', since: 8 });
    expect(await call('send_ws_message', { id: 'w', to: 'server', text: '' })).toMatchObject({ to: 'server' });
    await call('send_ws_message', { id: 'held', to: 'app', text: 'x' });
    expect(host.sendWsMessage!.mock.calls).toEqual([['w', { to: 'app', text: '{"type":"x"}' }], ['w', { to: 'server', text: '' }], ['held', { to: 'app', text: 'x' }]]);
  });

  it('to the server only where the app opened a connection to it; to the app everywhere', async () => {
    const list = [socket('mock', mocked), socket('slowmock', { ...mocked, simulated: 'Slow 3G · WebSocket mock' }), socket('replay', { simulated: 'Replayed from checkout' }), socket('map', { simulated: 'Slow 3G · Mapped to http://localhost:9229', matchedRuleId: 'agent_2' }), socket('slow', { simulated: 'Slow 3G' })];
    const { host, call } = setup({ exchanges: list });
    for (const id of ['mock', 'slowmock', 'replay', 'map']) await expect(call('send_ws_message', { id, to: 'server', text: 'x' }), id).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/no server of the app/) });
    expect(host.sendWsMessage).not.toHaveBeenCalled();
    for (const { id } of list) await call('send_ws_message', { id, to: 'app', text: 'x' });
    await call('send_ws_message', { id: 'slow', to: 'server', text: 'x' });
    expect(host.sendWsMessage).toHaveBeenCalledTimes(6);
  });

  it('refuses closed connections, other requests, placeholders, too much text, read-only access; the proxy\'s sentence is passed on', async () => {
    const { host, call } = setup({ exchanges: [socket('closed', { state: 'completed' }), socket('over', { ...mocked, state: 'mocked' }), socket('native', { captured: 'vm-profile' } as Partial<Exchange>), x('http', '/x', 0), socket('w')] });
    const send = (id: string, text = 'x') => call('send_ws_message', { id, to: 'app', text });
    for (const id of ['closed', 'over']) await expect(send(id)).rejects.toMatchObject({ code: 'state', message: expect.stringMatching(/is closed/) });
    await expect(send('native')).rejects.toThrow(/does not go through the proxy/);
    await expect(send('http')).rejects.toThrow(/not a WebSocket/);
    await expect(send('gone')).rejects.toMatchObject({ code: 'not_found' });
    await expect(send('w', '{"token":"[redacted]"}')).rejects.toThrow(/placeholder/);
    await expect(send('w', 'é'.repeat(MAX_AGENT_WS_MESSAGE_BYTES / 2 + 1))).rejects.toThrow(/at most 64 KB/);
    await expect(call('send_ws_message', { id: 'w', to: 'both', text: 'x' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(call('send_ws_message', { id: 'w', to: 'app', base64: 'AA==' })).rejects.toMatchObject({ code: 'invalid' });
    expect(host.sendWsMessage).not.toHaveBeenCalled();
    host.sendWsMessage!.mockImplementation(() => { throw new Error('This WebSocket is closed; the message was not sent.'); });
    await expect(send('w', 'é'.repeat(MAX_AGENT_WS_MESSAGE_BYTES / 2))).rejects.toMatchObject({ code: 'state', message: 'could not send the message: This WebSocket is closed; the message was not sent.' });
    host.sendWsMessage = undefined;
    await expect(send('w')).rejects.toThrow(/cannot send WebSocket messages/);
    await expect(setup({ access: 'readOnly', exchanges: [socket('w')] }).call('send_ws_message', { id: 'w', to: 'app', text: 'x' })).rejects.toThrow(/read-only/);
  });

  it('after it, an app error says no more which raw text it had', async () => {
    const l = checked({ exchanges: [socket('w'), x('me', '/me', -50, { responseBody: { text: '{"nick":"Ann P"}', encoding: 'utf8' } })] });
    const message = async () => (await l.call('list_app_errors')).items[0].message;
    l.crash('ApiException: no card 4111');
    await vi.advanceTimersByTimeAsync(5000);
    expect(await message()).toContain('no card');
    await l.call('send_ws_message', { id: 'w', to: 'app', text: 'x' });
    expect(await message()).toMatch(/^\[message hidden/);
    l.errors.dispose();
  });
});

describe('which app (§27.2)', () => {
  const two = [app('android:1', 'phone', { running: false }), app('android:2', 'phone'), app('macos:9', 'mac', { name: 'admin', device: 'macOS' })];
  const list = [x('p1', '/a', 0, { app: 'android:1', run: 'r1' }), x('m1', '/b', 100, { app: 'macos:9', run: 'm1' }), x('p2', '/a', 5000, { app: 'android:2', run: 'r2' }), x('web', '/c', 6000)];

  it('with one app nothing changes, also when it was started again', async () => {
    const own = [x('p1', '/a', 0, { app: 'android:1' }), x('p2', '/a', 5000, { app: 'android:2' })];
    for (const apps of [undefined, () => two.slice(0, 2), () => { throw new Error('no'); }]) {
      const { call } = setup({ exchanges: own, extra: apps ? { apps } : {} });
      const plain = setup({ exchanges: own.map(({ app: _, ...e }) => e) });
      for (const [tool, input] of [['list_requests', {}], ['get_status', {}], ['get_request', { id: 'p1' }]] as const) expect(await call(tool, input)).toEqual(await plain.call(tool, input));
    }
  });

  it('with two: the list by name in get_status and list_requests, the app of each request, never the place', async () => {
    const { call } = setup({ exchanges: list, extra: { apps: () => two } });
    const apps = [{ app: 'android:1', name: 'shop', device: 'Pixel 9', running: false }, { app: 'android:2', name: 'shop', device: 'Pixel 9', running: true }, { app: 'macos:9', name: 'admin', device: 'macOS', running: true }];
    expect((await call('get_status')).apps).toEqual(apps);
    const all = await call('list_requests');
    expect(all.apps).toEqual(apps);
    expect(all.items.map((e: any) => [e.id, e.app])).toEqual([['web', undefined], ['p2', 'android:2'], ['m1', 'macos:9'], ['p1', 'android:1']]);
    expect(await call('get_request', { id: 'm1' })).toMatchObject({ app: 'macos:9', appName: 'admin' });
    expect(JSON.stringify([all, await call('get_status')])).not.toMatch(/place|phone/);
  });

  it('filters by app; says so when no request names it; refuses what is no app id', async () => {
    const { call } = setup({ exchanges: list, extra: { apps: () => two } });
    expect((await call('list_requests', { app: 'android:2' })).items.map((e: any) => e.id)).toEqual(['p2']);
    expect(await call('list_requests', { app: 'ios:5' })).toMatchObject({ total: 0, appNote: expect.stringMatching(/"ios:5"/) });
    for (const bad of ['', 'phone', 'android:', 'Android:1', 'android:1:2', '__proto__']) await expect(call('list_requests', { app: bad }), bad).rejects.toMatchObject({ code: 'invalid' });
  });

  it('sinceRestart knows a restart by the place, and another app by it too', async () => {
    // the phone's app starts again while the other app goes on: only its old run is over
    const { call } = setup({ exchanges: list, extra: { apps: () => two } });
    const r = await call('list_requests', { sinceRestart: true });
    expect([r.items.map((e: any) => e.id), r.restartedAt]).toEqual([['web', 'p2', 'm1'], T + 5000]);
    expect(await call('list_requests', { sinceRestart: true, app: 'macos:9' })).not.toHaveProperty('restartedAt');
  });

  it('sinceRestart: with the same app on two phones only the places say which one started again', async () => {
    const apps = [two[0], app('android:3', 'other phone'), two[1]];
    const { call } = setup({ exchanges: [list[0], x('q1', '/a', 100, { app: 'android:3', run: 'q1' }), list[2]], extra: { apps: () => apps } });
    expect((await call('list_requests', { sinceRestart: true })).items.map((e: any) => e.id).sort()).toEqual(['p2', 'q1']);
  });

  it('errors name their app when there are two, and those of two apps are never one', async () => {
    const l = checked({ extra: { apps: () => two } });
    const status = async () => (await l.call('list_app_errors')).items.map((e: any) => [e.id, e.app, e.count]).sort();
    l.errors.sessionStarted('s2');
    l.errors.appIs('s1', 'android:2');
    l.errors.appIs('s2', 'macos:9');
    for (const s of ['s1', 's2', 's1']) l.crash('Bad state: No element', s);
    await vi.advanceTimersByTimeAsync(500);
    expect(await status()).toEqual([['err-1', 'android:2', 2], ['err-2', 'macos:9', 1]]);
    expect((await l.call('list_app_errors')).apps).toHaveLength(3);
    l.host.add(x('mock', '/me', 0, { matchedRuleId: 'agent_1' }));
    expect(await status()).toEqual([['error-1', 'android:2', 2], ['error-2', 'macos:9', 1]]);
    l.errors.dispose();
    vi.useRealTimers();
    const one = checked({ extra: { apps: () => two.slice(0, 2) } });
    one.errors.appIs('s1', 'android:2');
    one.crash('Bad state: No element');
    await vi.advanceTimersByTimeAsync(500);
    const r = await one.call('list_app_errors');
    expect([r.items.length, 'apps' in r, 'app' in r.items[0]]).toEqual([1, false, false]);
    one.errors.dispose();
  });
});

describe('gRPC-Web calls are sent again (§27.5)', () => {
  it('as native ones', async () => {
    const call1 = x('g', '/shop.v1.Cart/Add', 0, { method: 'POST', kind: 'grpc', grpc: { service: 'shop.v1.Cart', method: 'Add', web: 'binary', statusCode: 0, messagesSent: 1, messagesReceived: 0 }, frames: [{ dir: 'send', at: T, kind: 'message', size: 2, base64: 'CAE=' }], responseBody: undefined } as unknown as Partial<Exchange>);
    const { host, call } = setup({ exchanges: [call1] });
    expect(await call('resend_request', { id: 'g' })).toMatchObject({ id: 'sent', messages: 1 });
    expect(host.send).toHaveBeenCalledWith(expect.objectContaining({ grpc: { messages: ['CAE='] }, initiator: 'agent', resentFrom: 'g' }));
    // a gateway may serve gRPC-Web below a path of its own; a native call can't have one
    const below = (over: Partial<Exchange>) => ({ ...call1, url: 'https://api.example.com/api/v2/shop.v1.Cart/Add', ...over }) as Exchange;
    const web = setup({ exchanges: [below({})] });
    await web.call('resend_request', { id: 'g', edit: { url: 'https://api.example.com/api/v3/shop.v1.Cart/Remove' } });
    expect(web.host.send).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://api.example.com/api/v3/shop.v1.Cart/Remove', grpc: { messages: ['CAE='] } }));
    await expect(web.call('resend_request', { id: 'g', edit: { url: 'https://api.example.com/api' } })).rejects.toThrow(/must name a gRPC method/);
    await expect(setup({ exchanges: [below({ grpc: { ...call1.grpc!, web: undefined } })] }).call('resend_request', { id: 'g' })).rejects.toThrow(/refused/);
    for (const { model } of Object.values(TOOL_DOCS)) expect(model).not.toMatch(/(not|n't|never)[^.]{0,60}gRPC-Web|gRPC-Web[^.]{0,60}(not |n't|later)/i);
  });
});

describe('confirmations and texts (§27.3, §27.4)', () => {
  it('say what the user agrees to', () => {
    const run = (i: object) => confirmationText('run_resilience_check', i).message;
    expect(run({})).toMatch(/the endpoints it called last \(at most \*\*10\*\*\).*500 error, 401 unauthorized, timeout, offline, empty answer, null fields, wrong types, broken JSON.*Only GET requests.*sign you out/s);
    expect(run({ endpoints: ['a'], cases: ['empty', '`evil`'], restart: true, app: 'android:1' })).toMatch(/the app `android:1` bad answers for \*\*1\*\* endpoint, one after the other: empty answer\. .*hot restarted before every test/s);
    expect(run({ endpoints: ['a'], cases: ['empty'] })).not.toMatch(/sign you out|restarted/);
    expect(run({ stop: true })).toMatch(/Stop the resilience check/);
    const mock = confirmationText('add_ws_mock', { url: 'wss://x/*', onOpen: [{ text: 'a' }], replies: [{}, {}], repeat: { messages: [{}], everyMs: 1000 }, close: { afterMs: 5, code: 3000 }, name: 'n', times: 1 }).message;
    expect(mock).toMatch(/`wss:\/\/x\/\*`: \*\*1\*\* message on opening, \*\*2\*\* replies to what the app sends, \*\*1\*\* message every 1000 ms, then it is closed after 5 ms \(code 3000\) named `\[agent\] n` \(only the next matching connection; then removed automatically\)/);
    expect(confirmationText('add_ws_mock', { url: 'wss://x/*' }).message).toMatch(/stays silent/);
    const send = confirmationText('send_ws_message', { id: 'w', to: 'server', text: `a\`b${'x'.repeat(300)}` }, undefined, { method: 'GET', url: WS, kind: 'websocket' }).message;
    expect(send).toMatch(/^Send `a bx{197}…` \(303 characters\) on the WebSocket `wss:\/\/api\.example\.com\/live` to the \*\*real server\*\*/);
    expect(confirmationText('send_ws_message', { id: 'w', to: 'app', text: 'x' }).message).toMatch(/^Give the app `x` \(1 characters\) on WebSocket `w`, as if the server had sent it/);
    for (const [tool, i, re] of [['get_resilience_check', { waitMs: 5000 }, /up to 5 s/], ['run_resilience_check', { stop: true }, /Stopping/], ['add_ws_mock', { url: 'wss://x' }, /wss:\/\/x/], ['send_ws_message', { id: 'w', to: 'server' }, /to the server on w/]] as const) expect(invocationMessage(tool, i)).toMatch(re);
  });

  it('Copilot: the connection is looked up for the confirmation', async () => {
    const { api } = setup({ exchanges: [socket('w')] });
    const vscode = { MarkdownString: class { constructor(readonly value?: string) {} } };
    const tool = makeLmTool('send_ws_message', { tools: api, vscode });
    const p = await tool.prepareInvocation({ input: { id: 'w', to: 'app', text: 'hi' } }, undefined as never);
    expect((p?.confirmationMessages?.message as { value: string }).value).toContain(`the WebSocket \`${WS}\``);
    expect((await makeLmTool('get_resilience_check', { tools: api, vscode }).prepareInvocation({ input: {} }, undefined as never))?.confirmationMessages).toBeUndefined();
  });

  it('import_collection names both forms of Bruno\'s YAML', () => {
    for (const text of [TOOL_DOCS.import_collection.model, JSON.stringify(toolInputJsonSchema('import_collection'))]) expect(text).toMatch(/or `opencollection\.yml`, or a Bruno collection exported as one YAML file/);
  });
});
