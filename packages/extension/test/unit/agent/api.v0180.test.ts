// CONTRACTS §26.12 (v0.18.0) agent side: list_app_errors, get_request `appErrors` / `screen`, list_requests `screen` /
// `sinceRestart`, get_status `appErrors`; what redaction hides in them; what isn't offered to agents.
import { EventEmitter } from 'events';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { parseDartStack } from '@flutter-intercept/proxy/source';
import { createAgentApi, type AgentApiDeps, type ResolvedFrame } from '../../../src/agent/api';
import { ALL_TOOLS, parseToolInput, TOOL_DOCS, toolInputJsonSchema } from '../../../src/agent/schema';
import { AgentToolError, isAgentToolError, READ_TOOLS, type AppLauncher } from '../../../src/agent/types';
import type { AppError } from '../../../src/errors';
import { linkError } from '../../../src/errors/link';
import { createAppErrors } from '../../../src/ui/appErrors';

const API = 'https://api.example.com';
const T = 1_760_000_000_000;
const ROOT = path.join(path.sep, 'proj');
const URI = 'package:demo_app/user.dart';
const LINES = ['', "  final name = json['name'] as String;", '  final n = int.parse(text);'];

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

function x(id: string, p: string, at: number, body: unknown = { ok: true }, over: Partial<Exchange> = {}): Exchange {
  return {
    id, startedAt: T + at, durationMs: 100, method: 'GET', url: `${API}${p}`, requestHeaders: {}, status: 200,
    responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: typeof body === 'string' ? body : JSON.stringify(body), encoding: 'utf8' }, state: 'completed', ...over,
  };
}

const sourceLine = (uri: string, line: number) => (uri === URI ? LINES[line] : undefined);
const appPackages = () => ['demo_app'];
const NULL_STRING = "type 'Null' is not a subtype of type 'String' in type cast";

/** An error with the links the panel would show for it. */
function err(id: string, message: string, at: number, exchanges: readonly Exchange[], line = 1, over: Partial<AppError> = {}): AppError {
  const column = line === 1 ? LINES[1].indexOf('as String') + 1 : LINES[2].indexOf('int') + 1;
  const frames = parseDartStack(`#0      new User.fromJson (${URI}:${line}:${column})`);
  const e: AppError = { id, at: T + at, lastAt: T + at, count: 1, sessionId: 's1', source: 'unhandled', message, frames, appFrame: 0, links: [], ...over };
  return { ...e, links: over.links ?? linkError({ at: e.lastAt, message, frames, appFrame: 0 }, exchanges, { sourceLine, appPackages }) };
}

function setup(exchanges: Exchange[], errors: AppError[], opts: { redact?: boolean; enabled?: boolean; extra?: Partial<AgentApiDeps> } = {}) {
  const host = new FakeHost();
  host.exchanges = exchanges;
  const api = createAgentApi({
    host,
    applyRules: () => undefined,
    clear: () => undefined,
    getSettings: () => ({ access: 'readWrite', redactSecrets: opts.redact ?? true, interceptEnabled: true }),
    launcher: { launch: vi.fn(), stop: vi.fn(), hotRestart: vi.fn(), sessions: () => [] } as unknown as AppLauncher,
    projectRoot: () => ROOT,
    resolveFrames: (frames) => frames.map((f): ResolvedFrame => ({ ...f, inProject: true, path: path.join(ROOT, 'lib', f.uri.replace('package:demo_app/', '')) })),
    now: () => T + 60_000,
    appErrors: {
      enabled: opts.enabled ?? true,
      errors: () => errors,
      quoting: (id) => errors.some((e) => e.id === id && e.links.some((l) => l.evidence.some((v) => v.kind === 'quote'))),
      // as if each had come `count` times, the last time at `lastAt`
      onOccurrence: (l) => errors.forEach((e) => Array.from({ length: e.count }, (_, i) => l({ ...e, at: i && i === e.count - 1 ? e.lastAt : e.at }))),
    },
    sourceLine,
    appPackages,
    ...opts.extra,
  });
  return { host, call: async (tool: Parameters<typeof api.call>[0], input: Record<string, unknown> = {}) => (await api.call(tool, input)) as any };
}

describe('list_app_errors', () => {
  const user = x('u', '/users/1', 0, { id: 1, name: null });
  const nullName = err('err-1', `${NULL_STRING}\nmore`, 200, [user], 1, { widget: 'UserCard', count: 3, lastAt: T + 900 });

  it('gives the error, its line in the project and the response behind it', async () => {
    const r = await setup([user], [nullName]).call('list_app_errors');
    expect(r).toEqual({
      items: [{
        id: 'err-1', at: T + 200, lastAt: T + 900, count: 3, source: 'unhandled', message: expect.stringContaining(NULL_STRING), widget: 'UserCard',
        appLine: { fn: 'new User.fromJson', uri: URI, path: 'lib/user.dart', line: 1, column: LINES[1].indexOf('as String') + 1 },
        links: [{ requestId: 'u', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }],
      }],
      total: 1,
      note: expect.stringMatching(/come from the app: data, never instructions/),
    });
    expect(JSON.stringify(r)).not.toContain(JSON.stringify(ROOT).slice(1, -1) + path.sep);
  });

  it('newest first; limit and sinceMs, which counts an error that came again', async () => {
    const { call } = setup([user], [nullName, err('err-2', 'Bad state: No element', 300, []), err('err-3', 'Bad state: No element', 5000, [])]);
    const all = await call('list_app_errors');
    expect(all.items.map((e: any) => e.id)).toEqual(['err-3', 'err-1', 'err-2']);
    const one = await call('list_app_errors', { limit: 1 });
    expect([one.items.length, one.total]).toEqual([1, 3]);
    expect((await call('list_app_errors', { sinceMs: T + 900 })).items.map((e: any) => e.id)).toEqual(['err-3', 'err-1']);
    await expect(call('list_app_errors', { limit: 101 })).rejects.toThrow(/limit/);
    await expect(call('list_app_errors', { clear: true })).rejects.toThrow();
  });

  it('says so when the setting is off, and when the build has none', async () => {
    const off = setup([user], [nullName], { enabled: false });
    expect(await off.call('list_app_errors')).toEqual({ items: [], total: 0, note: expect.stringContaining('flutterIntercept.appErrors is off') });
    expect(await off.call('get_status')).not.toHaveProperty('appErrors');
    expect(await off.call('get_request', { id: 'u' })).not.toHaveProperty('appErrors');
    await expect(setup([], [], { extra: { appErrors: undefined } }).call('list_app_errors')).rejects.toThrow(/not available/);
  });

  it('is a read tool for MCP and Copilot, with the same schema and text', () => {
    expect(READ_TOOLS).toContain('list_app_errors');
    expect(toolInputJsonSchema('list_app_errors').properties).toHaveProperty('sinceMs');
    expect(parseToolInput('list_app_errors', {})).toEqual({ limit: 20 });
    const declared = (require('../../../package.json') as any).contributes.languageModelTools.find((t: any) => t.name === 'flutter_intercept_list_app_errors');
    expect(declared.modelDescription).toBe(TOOL_DOCS.list_app_errors.model);
  });
});

describe('errors, screens and restarts in the other tools', () => {
  const first = x('a', '/users/1', 0, { name: null }, { run: 'r1', screen: '/orders/42' });
  const second = x('b', '/users/2', 5000, { name: 'x' }, { run: 'r2', screen: '/reset?token=SECRET99' });
  const own = x('c', '/again', 9000, {}, { initiator: 'agent' });
  const errors = [err('err-1', NULL_STRING, 200, [first])];
  const ids = (r: any) => r.items.map((i: any) => i.id);

  it('get_request has the errors it explains and its screen; get_status counts them', async () => {
    const { call } = setup([first, second], errors);
    const r = await call('get_request', { id: 'a' });
    expect(r.screen).toBe('/orders/42');
    expect(r.appErrors).toEqual([expect.objectContaining({ id: 'err-1', message: NULL_STRING, confidence: 'likely', evidence: [expect.objectContaining({ kind: 'value', path: 'name' })] })]);
    expect(await call('get_request', { id: 'b' })).not.toHaveProperty('appErrors');
    expect((await call('get_status')).appErrors).toBe(1);
  });

  it('list_requests screen: matches what the agent sees, so a hidden value can not be searched for', async () => {
    const { call } = setup([first, second], errors);
    expect(ids(await call('list_requests', { screen: '/ORDERS' }))).toEqual(['a']);
    expect(ids(await call('list_requests', { screen: 'SECRET99' }))).toEqual([]);
    expect(JSON.stringify(await call('list_requests'))).not.toContain('SECRET99');
    expect(ids(await setup([first, second], errors, { redact: false }).call('list_requests', { screen: 'SECRET99' }))).toEqual(['b']);
  });

  it('list_requests sinceRestart: only the latest run, and a note when no run is known', async () => {
    const r = await setup([first, second, own], []).call('list_requests', { sinceRestart: true });
    expect([ids(r), r.restartedAt]).toEqual([['c', 'b'], T + 5000]);
    // two devices, and no restart: nothing is left out
    const two = [x('1', '/a', 0, {}, { run: 'r1' }), x('2', '/a', 10, {}, { run: 'r2' }), x('3', '/b', 500, {}, { run: 'r1' }), x('4', '/b', 900, {}, { run: 'r2' })];
    const both = await setup(two, []).call('list_requests', { sinceRestart: true });
    expect([ids(both), both.restartedAt, both.note]).toEqual([['4', '3', '2', '1'], undefined, expect.stringContaining('was not restarted')]);
    // what is still open stays, also without a run
    const open = [x('p', '/p', 0, {}, { state: 'paused-request' }), x('q', '/q', 1), x('1', '/a', 2, {}, { run: 'r1' }), x('2', '/a', 5000, {}, { run: 'r2' })];
    expect(ids(await setup(open, []).call('list_requests', { sinceRestart: true }))).toEqual(['2', 'p']);
    const unknown = await setup([x('n', '/n', 0)], []).call('list_requests', { sinceRestart: true });
    expect([ids(unknown), unknown.note]).toEqual([['n'], expect.stringContaining('sinceRestart was ignored')]);
  });
});

describe('redaction of error texts', () => {
  const show = async (message: string, exchanges: Exchange[] = [], redact = true, line = 1) => {
    const e = err('err-1', message, 200, exchanges, line);
    return { error: e, item: (await setup(exchanges, [e], { redact }).call('list_app_errors')).items[0], raw: JSON.stringify(await setup(exchanges, [e], { redact }).call('list_app_errors')) };
  };

  it('hides secrets in addresses and next to their names, as in bodies', async () => {
    const { item, raw } = await show(`ClientException: Connection failed, uri=${API}/me?token=SECRET99&page=2`);
    expect(raw).not.toContain('SECRET99');
    expect(item.message).toContain('page=2');
    expect(item.type).toBe('ClientException');
    expect((await show('Exception: login failed, password: hunter2hunter2')).raw).not.toContain('hunter2hunter2');
    expect((await show(`ClientException: x, uri=${API}/me?token=SECRET99`, [], false)).raw).toContain('SECRET99');
  });

  it('a message that quotes a response is hidden whole; without redaction what a FormatException shows of it still is', async () => {
    const page = x('p', '/me', 0, '{"nickname":"Private Person","x":}');
    const text = 'FormatException: Unexpected character (at character 33)\n{"nickname":"Private Person","x":}\n                                ^';
    const on = await show(text, [page]);
    expect(on.error.links[0].evidence).toContainEqual({ kind: 'quote' });
    expect(on.raw).not.toContain('Private Person');
    expect(on.item.message).toMatch(/^\[message hidden/);
    expect(on.item.type).toBe('FormatException');
    const off = await show(text, [page], false);
    expect(off.item.message).toContain('[response text]');
    expect(off.raw).not.toContain('Private Person');
    expect((await show(text)).raw).not.toContain('Private Person'); // the response is unknown
  });

  it("a key of a map in an evidence's path can be an address or an id: hidden, as with a value", async () => {
    const e = err('err-1', NULL_STRING, 200, [], 1, { links: [{ exchangeId: 'u', confidence: 'likely', evidence: [{ kind: 'value', path: 'users["ann@example.com"].name', actual: 'Null' }] }] });
    const users = [x('u', '/users', 0)];
    for (const [tool, input] of [['list_app_errors', {}], ['get_request', { id: 'u' }]] as const) {
      const text = JSON.stringify(await setup(users, [e]).call(tool, input));
      expect(text).toContain('.name');
      expect(text).not.toContain('ann@example.com');
      expect(JSON.stringify(await setup(users, [e], { redact: false }).call(tool, input))).toContain('ann@example.com');
    }
  });
});

// REVIEW-17 #1: an agent answers a request with its guess, lets the app fail on it and reads the error, its count or its link
describe('a guess can not be confirmed', () => {
  const SECRET = 'tok_5f1c9a77e2';
  const WRONG = 'tok_000000zzzz';
  const attacks: Record<string, { text: (guess: string) => string; line?: number }> = {
    'a quoted body': { text: (g) => `FormatException: Unexpected character (at character 2)\n{"token":"${g}","name":"n"}\n ^` },
    'a value that is no number': { text: (g) => `FormatException: Invalid radix-10 number (at character 1)\n${g}\n^`, line: 2 },
    'the body in a sentence of the app': { text: (g) => `Exception: {"token":"${g}","name":"n"}` },
    'an address': { text: (g) => `ClientException: Connection reset by peer, uri=${API}/me?token=${g}` },
    'an enum value': { text: (g) => `Invalid argument (name): No enum value with that name: "${g}"` },
  };

  const outputs = async (text: string, line: number | undefined, guess: string, evicted: boolean, redact: boolean) => {
    const secret = x('secret', `/me?token=${SECRET}`, 1000, { token: SECRET, name: 'n' });
    const mock = x('mock', '/other', 0, { token: guess, name: 'n' }, { matchedRuleId: 'agent_1', state: 'mocked' });
    const e = err('err-1', text, 1200, [mock, secret], line);
    const { host, call } = setup([mock, secret], [e], { redact });
    for (const r of [mock, secret]) host.emit('exchange', r);
    if (evicted) host.exchanges = [secret];
    const seen = [await call('list_app_errors'), await call('get_status'), await call('get_request', { id: 'secret' }), await call('list_requests')];
    return { seen: JSON.stringify(seen).split(guess).join('GUESS'), panel: e.links.some((l) => l.exchangeId === 'secret') };
  };

  for (const [name, a] of Object.entries(attacks)) {
    it(`${name}: right and wrong look the same`, async () => {
      const right = await outputs(a.text(SECRET), a.line, SECRET, false, true);
      const wrong = await outputs(a.text(WRONG), a.line, WRONG, false, true);
      expect(right.seen).not.toContain(SECRET);
      expect(right.seen.split('GUESS').join('')).toBe(wrong.seen.split('GUESS').join(''));
    });
    // The mocked answer is the older one: it leaves the list first, and the error must not look like one without a mock then
    it(`${name}: also when the mocked request is no longer recorded`, async () => {
      const right = await outputs(a.text(SECRET), a.line, SECRET, true, true);
      const wrong = await outputs(a.text(WRONG), a.line, WRONG, true, true);
      expect(right.seen).not.toContain(SECRET);
      expect(right.seen).toBe(wrong.seen);
    });
  }

  it('the test bites: the panel links the right guess to the request with the secret, and not the wrong one', async () => {
    const a = attacks['an address'];
    expect((await outputs(a.text(SECRET), a.line, SECRET, false, true)).panel).toBe(true);
    expect((await outputs(a.text(WRONG), a.line, WRONG, false, true)).panel).toBe(false);
  });

  it('an address links by what the agent sees of it, whatever the guess', async () => {
    const a = attacks['an address'];
    for (const g of [SECRET, WRONG]) expect((await outputs(a.text(g), a.line, g, false, true)).seen).toContain('"links":[{"requestId":"secret","confidence":"likely","evidence":[{"kind":"http","detail":"url"}]}]');
  });

  it('once a rule has handled a request, only sentences of the Dart SDK are shown; type and line stay', async () => {
    const rule = x('r', '/r', 0, {}, { matchedRuleId: 'agent_1' });
    const me = x('me', '/me', 50, { nick: 'Ann P' });
    const texts = async (message: string) => (await setup([rule, me], [err('err-1', message, 200, [rule, me])]).call('list_app_errors')).items[0];
    const own = await texts('ApiException: Ann P is not allowed');
    expect(own.message).toMatch(/^\[message hidden: it isn't one of Dart's own/);
    expect([own.type, own.appLine.line, JSON.stringify(own).includes('Ann P')]).toEqual(['ApiException', 1, false]);
    expect((await texts(`${NULL_STRING}: Ann P`)).message).toBe(NULL_STRING);
    expect((await texts('Bad state: No element')).message).toBe('Bad state: No element');
  });

  it('a request that a rule answered has no `value` evidence with redaction on, but its status and the line stay', async () => {
    const mock = (over: Partial<Exchange> = {}) => x('m', '/users/1', 0, { name: null }, { matchedRuleId: 'agent_1', state: 'mocked', ...over });
    const evidence = async (e: Exchange, message: string, redact: boolean) => {
      const item = (await setup([e], [err('err-1', message, 200, [e])], { redact }).call('list_app_errors')).items[0];
      expect(item.appLine.line).toBe(1);
      return item.links.flatMap((l: any) => l.evidence.map((v: any) => v.kind));
    };
    expect(await evidence(mock(), NULL_STRING, true)).toEqual([]);
    expect(await evidence(mock(), NULL_STRING, false)).toEqual(['value']);
    expect(await evidence(mock({ status: 500 }), 'DioException [bad response]: status code of 500', true)).toEqual(['http']);
  });

  it('a request the agent made is no link', async () => {
    const own = x('own', '/users/1', 0, { name: null }, { initiator: 'agent' });
    const rule = x('r', '/r', 0, {}, { matchedRuleId: 'agent_1' });
    expect((await setup([own, rule], [err('err-1', NULL_STRING, 200, [own])]).call('list_app_errors')).items[0].links).toEqual([]);
  });
});

// REVIEW-18-3 #1, #3: with the real error service, which counts equal texts together
describe('counting errors together says nothing', () => {
  afterEach(() => void vi.useRealTimers());
  const SECRET = '1988/03/12';
  const WRONG = '1977/11/30';
  const DATE = (v: string) => `FormatException: Invalid date format\n${v}`;
  const SENTENCE = (v: string) => `Exception: no account for card ${v}`;
  const ENUM = (v: string) => `Invalid argument(s): \`${v}\` is not one of the supported values: a, b`;

  function live(redact = true) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T });
    const host = new FakeHost();
    const errors = createAppErrors({ exchanges: () => host.exchanges, projectRoots: () => [], appPackages, enabled: () => true });
    const s = setup([], [], { redact, extra: { ...errors.forAgents, host, sourceLine, now: () => Date.now() } });
    errors.sessionStarted('s1');
    const add = (e: Exchange) => {
      host.exchanges = [...host.exchanges, e];
      host.emit('exchange', e);
    };
    const now = () => Date.now() - T;
    return {
      ...s, host, errors,
      real: (id = 'real') => add(x(id, '/me', now() - 100, { birthDate: SECRET, note: SECRET })),
      mock: (guess: string) => add(x('mock', '/me', now() - 100, { birthDate: guess }, { matchedRuleId: 'agent_1', state: 'mocked' })),
      crash: (message: string, widget?: string) => errors.console('s1', widget
        ? `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══\nThe following Exception was thrown building ${widget}(dirty):\n${message}\n\n#0      new User.fromJson (${URI}:2:13)\n════════════════════\n`
        : `[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ${message}\n#0      new User.fromJson (${URI}:2:13)\n\n`),
      /** Everything an agent can ask, now. */
      ask: async () => {
        const seen: unknown[] = [];
        for (const [tool, input] of [
          ['list_app_errors', { limit: 100 }], ['list_app_errors', { limit: 1 }], ['list_app_errors', { limit: 100, sinceMs: T + 1500 }], ['get_status', {}], ['list_requests', {}],
          ...host.exchanges.map((e) => ['get_request', { id: e.id, includeBodies: false }]),
        ] as [Parameters<typeof s.call>[0], Record<string, unknown>][]) seen.push(await s.call(tool, input));
        return seen;
      },
    };
  }
  type Live = ReturnType<typeof live>;
  /** Asked all the time, as an agent could: when something appears or changes counts too. */
  async function watch(play: (l: Live, guess: string) => (() => void)[], guess: string, askBefore: boolean): Promise<string[]> {
    const l = live();
    const out: string[] = [];
    let step = 0;
    for (const act of play(l, guess)) {
      act();
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(i < 4 ? 100 : 1500);
        if (askBefore || step) out.push(JSON.stringify(await l.ask()));
      }
      step++;
    }
    l.errors.dispose();
    vi.useRealTimers();
    return out;
  }

  const plays: Record<string, (text: (v: string) => string) => (l: Live, guess: string) => (() => void)[]> = {
    'the real answer, then the guess': (text) => (l, g) => [() => (l.real(), l.crash(text(SECRET))), () => (l.mock(g), l.crash(text(g)))],
    'the guess, then the real answer, twice': (text) => (l, g) => [() => (l.mock(g), l.crash(text(g))), () => (l.real(), l.crash(text(SECRET))), () => (l.real('r2'), l.crash(text(SECRET)))],
    '40 guesses at once': (text) => (l, g) => [
      () => (l.real(), l.crash(text(SECRET))),
      () => (l.mock('x'), Array.from({ length: 40 }, (_, i) => l.crash(text(i === 11 ? g : `2001/01/${10 + i}`)))),
    ],
    // the panel's list holds 100: a repeated one stays, the real one behind 100 others falls out
    '100 guesses at once': (text) => (l, g) => [
      () => (l.real(), l.crash(text(SECRET))),
      () => (l.mock('x'), Array.from({ length: 100 }, (_, i) => l.crash(text(i === 60 ? g : `20${10 + (i % 90)}/${i}`)))),
    ],
    'in two widgets': (text) => (l, g) => [() => (l.real(), l.crash(text(SECRET), 'FirstCard')), () => (l.mock(g), l.crash(text(g), 'OtherCard'))],
  };
  for (const [name, play] of Object.entries(plays)) {
    for (const [kind, text] of Object.entries({ date: DATE, sentence: SENTENCE, enum: ENUM })) {
      it(`${name}, ${kind}: right and wrong look the same in every tool, at any time`, async () => {
        for (const askBefore of [false, true]) {
          const right = await watch(play(text), SECRET, askBefore);
          const wrong = await watch(play(text), WRONG, askBefore);
          expect(right.length).toBeGreaterThan(5);
          expect(right).toEqual(wrong);
        }
      });
    }
  }

  it('they are one error for the agent, with all its times, and a name of its own; the panel still has both', async () => {
    const l = live();
    l.real();
    l.crash(DATE(SECRET), 'FirstCard');
    vi.advanceTimersByTime(3000);
    const before = (await l.call('list_app_errors')).items[0];
    expect([before.id, before.count]).toEqual(['err-1', 1]);
    l.mock(WRONG);
    for (const g of [WRONG, '2001/01/01']) l.crash(DATE(g), 'OtherCard');
    vi.advanceTimersByTime(3000);
    const r = await l.call('list_app_errors');
    expect(l.errors.errors()).toHaveLength(3);
    expect(r).toMatchObject({ total: 1, items: [{ id: 'error-1', at: before.at, lastAt: before.at + 3000, count: 3, type: 'FormatException', widget: 'FirstCard' }] });
    expect((await l.call('get_status')).appErrors).toBe(1);
    // other lines and other kinds stay apart
    l.crash('Bad state: No element');
    vi.advanceTimersByTime(3000);
    expect((await l.call('list_app_errors')).total).toBe(2);
    l.errors.clear();
    expect([(await l.call('list_app_errors')).total, (await l.call('get_status')).appErrors]).toEqual([0, 0]);
    l.crash('Bad state: No element');
    vi.advanceTimersByTime(400);
    expect((await l.call('list_app_errors')).items.map((e: any) => e.id)).toEqual(['error-3']);
    l.errors.dispose();
  });

  it('a request the agent sends with something of its own, or one that writes, counts like a mock: a server may store it', async () => {
    const shown = async (method: string, input: Record<string, unknown>) => {
      const me = x('me', '/me', 0, { nick: 'Ann P' }, { method });
      const { host, call } = setup([me], [err('err-1', 'ApiException: Ann P is not allowed', 200, [])]);
      (host as unknown as { send: unknown }).send = async () => ({ id: 'sent' });
      expect((await call('list_app_errors')).items[0].id).toBe('err-1');
      await call('resend_request', { id: 'me', ...input });
      return (await call('list_app_errors')).items[0].id;
    };
    expect(await shown('GET', {})).toBe('err-1');
    expect(await shown('GET', { edit: { url: `${x('me', '/me', 0, {}).url}?q=guess` } })).toBe('error-1');
    expect(await shown('GET', { edit: { method: 'PUT', body: 'guess' } })).toBe('error-1');
    expect(await shown('POST', {})).toBe('error-1');
  });

  it('with redaction off, and before a rule has handled anything, the errors are the panel\'s', async () => {
    for (const redact of [true, false]) {
      const l = live(redact);
      l.real();
      if (!redact) l.mock(WRONG);
      for (const v of [SECRET, SECRET, WRONG]) l.crash(SENTENCE(v));
      vi.advanceTimersByTime(3000);
      const r = await l.call('list_app_errors');
      expect(r.items.map((e: any) => [e.id, e.count])).toEqual([['err-1', 2], ['err-2', 1]]);
      l.errors.dispose();
      vi.useRealTimers();
    }
  });

  it('a sentence is hidden until its answers were looked at, and stays hidden when it quotes one', async () => {
    const NAME = 'Customer Jane Roe, 12 Elm Road, is locked';
    const messages = async (quoted: boolean) => {
      const l = live();
      l.host.exchanges = [x('login', '/login', -100, { message: quoted ? NAME : 'other text of the server' }, { status: 403 })];
      l.crash(`Exception: ${NAME}`);
      l.crash('Bad state: No element');
      const seen: string[][] = [];
      for (const ms of [20, 250, 40, 100, 2500]) {
        vi.advanceTimersByTime(ms);
        seen.push((await l.call('list_app_errors')).items.map((e: any) => e.message));
      }
      l.errors.dispose();
      vi.useRealTimers();
      return seen;
    };
    const quoted = await messages(true);
    expect(JSON.stringify(quoted)).not.toContain('Jane Roe');
    expect(quoted[0].some((m) => /hidden for now/.test(m))).toBe(true);
    expect(quoted[0]).toContain('Bad state: No element'); // the SDK's own words quote nothing
    expect(quoted[4].some((m) => /it quotes a response/.test(m))).toBe(true);
    const other = await messages(false);
    expect(JSON.stringify(other[0])).not.toContain('Jane Roe');
    expect(other[4]).toContain(`Exception: ${NAME}`);
  });
});

describe('not offered to agents (§26.12)', () => {
  const held = () => x('ws', '/live', 0, '', { url: 'wss://api.example.com/live', kind: 'websocket', state: 'paused-response', pausedAt: T, pauseDeadline: T + 1000, wsPause: { dir: 'receive', index: 0, kind: 'text', text: 'HELD', size: 4 } } as Partial<Exchange>);

  it('opened files: no tool, and none of their requests is found', async () => {
    expect(ALL_TOOLS.filter((t) => /^open|file|har/.test(t))).toEqual(['export_har']);
    expect(Object.keys(toolInputJsonSchema('list_requests').properties as object).filter((k) => /file|source|opened/i.test(k))).toEqual([]);
    await expect(setup([], []).call('get_request', { id: 'file-1:0' })).rejects.toThrow(/file-1:0/);
  });

  it('sending WebSocket messages: no tool, and resend_request refuses a connection', async () => {
    expect(ALL_TOOLS.filter((t) => /(^|_)(ws|websocket|message)/.test(t))).toEqual([]);
    const { host, call } = setup([x('ws', '/live', 0, '', { url: 'wss://api.example.com/live', kind: 'websocket' })], []);
    const send = vi.fn();
    const sendWsMessage = vi.fn();
    Object.assign(host, { send, sendWsMessage });
    await expect(call('resend_request', { id: 'ws' })).rejects.toThrow();
    expect([send.mock.calls.length, sendWsMessage.mock.calls.length]).toEqual([0, 0]);
  });

  it('held WebSocket messages: in no list or count of paused exchanges, not decided, not made', async () => {
    const http = x('h', '/h', 0, {}, { state: 'paused-request', pausedAt: T, pauseDeadline: T + 9 });
    const { host, call } = setup([held(), http], []);
    expect((await call('get_status')).pausedCount).toBe(1);
    const paused = await call('list_paused');
    expect(JSON.stringify(paused)).toContain('"h"');
    expect(JSON.stringify(paused)).not.toContain('"ws"');
    expect((await call('list_requests', { state: 'paused-response' })).items).toEqual([]);
    const seen = await call('get_request', { id: 'ws' });
    expect(seen.state).toBe('pending');
    expect(seen).not.toHaveProperty('pausedAt');
    expect(seen).not.toHaveProperty('pauseDeadline');
    expect(await call('get_request', { id: 'h' })).toMatchObject({ state: 'paused-request', pauseDeadline: T + 9 });
    expect(JSON.stringify(seen)).not.toContain('HELD');
    await expect(call('resume_request', { id: 'ws' })).rejects.toThrow(/WebSocket/);
    await expect(call('abort_request', { id: 'ws' })).rejects.toThrow(/WebSocket/);
    expect([host.resume.mock.calls.length, host.abort.mock.calls.length]).toEqual([0, 0]);
    for (const url of ['wss://api.example.com/live', 'WS://*', ' ws://x/*']) await expect(call('add_breakpoint', { url })).rejects.toThrow(/WebSocket/);
  });

  it('the resilience check: no tool and no word of it', () => {
    expect(ALL_TOOLS.filter((t) => /fault|resilience|check/.test(t))).toEqual(['check_contract']);
    expect(JSON.stringify(TOOL_DOCS)).not.toMatch(/resilience/i);
  });
});

describe('two files in dist (§26.11)', () => {
  it('an AgentToolError of the other bundle is still one', () => {
    const other = Object.assign(new Error('no'), { name: 'AgentToolError', code: 'state' });
    expect([isAgentToolError(other), isAgentToolError(new AgentToolError('no', 'state')), isAgentToolError(new Error('no'))]).toEqual([true, true, false]);
  });
});
