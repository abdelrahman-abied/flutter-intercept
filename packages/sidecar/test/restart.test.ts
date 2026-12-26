// CONTRACTS §27.3 in the sidecar: the plugin's `restartApp` behind "Restart the app between tests" and the agent tool `hot_restart`.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import type { HostMsg } from '../../extension/src/ui/protocol';
import { SidecarHost, type PluginLink } from '../src/host';
import { AGENT_RESTART_LIMIT_MS, CHECK_RESTART_LIMIT_MS, createRestarter } from '../src/restart';
import { RpcFailure } from '../src/rpc';

describe('createRestarter', () => {
  let sessions: { id: string; mode: string }[];
  let asked: string[];
  let answer: (id: string) => Promise<unknown>;
  const make = (available = true) =>
    createRestarter({ available, ide: () => 'Android Studio', sessions: () => sessions, appOf: (id) => `app-of-${id}`, request: (id) => (asked.push(id), answer(id)) });

  beforeEach(() => {
    vi.useFakeTimers();
    sessions = [{ id: 'a', mode: 'debug' }];
    asked = [];
    answer = async () => null;
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0); // no limit outlives its restart
    vi.useRealTimers();
  });

  it('the check: every app in debug mode, and none in profile mode', async () => {
    sessions = [{ id: 'a', mode: 'debug' }, { id: 'p', mode: 'profile' }, { id: 'b', mode: 'debug' }];
    const r = make();
    expect(r.canRestart()).toBe(true);
    await r.restartAll();
    expect(asked).toEqual(['a', 'b']);
    answer = (id) => (id === 'b' ? Promise.reject(new RpcFailure('The app is stopping.', 'state')) : Promise.resolve(null));
    await expect(r.restartAll()).rejects.toThrow(/^The app is stopping\.$/);

    for (const none of [[], [{ id: 'p', mode: 'profile' }]]) {
      sessions = none;
      expect(r.canRestart()).toBe(false);
      await expect(r.restartAll()).rejects.toThrow('No app in debug mode is running.');
    }
  });

  it('the check for one app: that one alone (CONTRACTS §27.2)', async () => {
    sessions = [{ id: 'a', mode: 'debug' }, { id: 'p', mode: 'profile' }, { id: 'b', mode: 'debug' }];
    const r = make();
    expect([r.canRestart('app-of-b'), r.canRestart('app-of-p'), r.canRestart('app-of-x')]).toEqual([true, false, false]);
    await r.restartAll('app-of-b');
    expect(asked).toEqual(['b']);
    await expect(r.restartAll('app-of-p')).rejects.toThrow('No app in debug mode is running.');
    expect(make(false).canRestart('app-of-b')).toBe(false);
  });

  it('hot_restart: one session or all of them, with what went wrong for each', async () => {
    sessions = [{ id: 'a', mode: 'debug' }, { id: 'p', mode: 'profile' }, { id: 'b', mode: 'debug' }];
    const r = make();
    expect(await r.hotRestart('b')).toEqual({ restarted: 1 });
    expect(asked).toEqual(['b']);
    expect(await r.hotRestart()).toEqual({ restarted: 2, errors: ['p: hot restart needs a debug-mode Flutter session (this one is profile)'] });
    await expect(r.hotRestart('p')).rejects.toMatchObject({ code: 'state', message: 'Hot restart failed: p: hot restart needs a debug-mode Flutter session (this one is profile)' });
    for (const id of ['nope', '__proto__', '']) await expect(r.hotRestart(id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(r.hotRestart('x'.repeat(5000))).rejects.toMatchObject({ message: `No running intercepted session ${'x'.repeat(100)} (see get_status).` });
    sessions = [];
    await expect(r.hotRestart()).rejects.toMatchObject({ code: 'state', message: expect.stringContaining('Run or Debug button') });
  });

  it("the plugin's sentence, in one line and bounded", async () => {
    const r = make();
    answer = () => Promise.reject(new RpcFailure(`first\nsecond ${'x'.repeat(1000)}`));
    const e: Error = await r.hotRestart('a').then(() => Promise.reject(new Error('restarted')), (x: Error) => x);
    expect(e.message).toBe(`Hot restart failed: a: first second ${'x'.repeat(287)}…`);
    answer = () => Promise.reject(new Error(''));
    await expect(r.restartAll()).rejects.toThrow('the IDE gave no reason');
  });

  it('a plugin that never answers: before the MCP client gives up, and for the check after the 90 s of the plugin', async () => {
    const r = make();
    answer = () => new Promise(() => undefined);
    expect(AGENT_RESTART_LIMIT_MS).toBeLessThan(60_000);
    expect(CHECK_RESTART_LIMIT_MS).toBeGreaterThan(90_000);
    const agent = expect(r.hotRestart()).rejects.toMatchObject({ message: expect.stringContaining('no answer from the IDE after 45 s') });
    const check = expect(r.restartAll()).rejects.toThrow('no answer from the IDE after 95 s');
    await vi.advanceTimersByTimeAsync(AGENT_RESTART_LIMIT_MS);
    await agent;
    await vi.advanceTimersByTimeAsync(CHECK_RESTART_LIMIT_MS - AGENT_RESTART_LIMIT_MS);
    await check;
  });

  it('a plugin without the capability is never asked', async () => {
    const r = make(false);
    expect(r.canRestart()).toBe(false);
    await expect(r.hotRestart()).rejects.toMatchObject({ code: 'state', message: expect.stringContaining('hot_restart is not available in Android Studio') });
    await expect(r.restartAll()).rejects.toThrow();
    expect(asked).toEqual([]);
  });
});

describe('SidecarHost with a plugin that can restart apps', () => {
  let tmp: string;
  let project: string;
  const hosts: SidecarHost[] = [];
  let restarts: unknown[] = [];
  let answer: () => unknown = () => null;
  let got: HostMsg[] = [];
  let live: Exchange[] = [];
  const view = (m: HostMsg) => void got.push(m);
  const last = <T extends HostMsg['type']>(type: T) => got.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type).at(-1);
  type Inner = {
    controller: { attach(s: typeof view): () => void; handle(m: unknown, reply: typeof view): Promise<void> };
    proxyHost: { getExchanges(): Exchange[]; setCheckRule(r: unknown): void };
    agentApi: { call(tool: string, input: object): Promise<Record<string, unknown>> };
  };
  const inner = (h: SidecarHost) => h as unknown as Inner;

  const start = async (capabilities?: unknown): Promise<SidecarHost> => {
    const link: PluginLink = {
      async request<T>(method: string, params?: unknown): Promise<T> {
        if (method === 'restartApp') {
          restarts.push(params);
          return (await answer()) as T;
        }
        if (method.startsWith('ui.')) return null as T;
        throw new RpcFailure(`unknown method ${method}`, 'unknown_method');
      },
      event: () => undefined,
    };
    const host = new SidecarHost({ link, log: () => undefined, version: '0.19.0-test', webviewDir: tmp, adbPath: null, webSocket: null });
    hosts.push(host);
    await host.handle('init', {
      dataDir: path.join(tmp, `data${hosts.length}`),
      workspaceFolders: [project],
      settings: { enabled: true, port: 0, notifications: 'off', agent: { access: 'readWrite', mcpPort: 0 } },
      theme: 'dark',
      ide: { name: 'Android Studio', version: '1', pluginVersion: '1' },
      ...(capabilities === undefined ? {} : { capabilities }),
    });
    inner(host).proxyHost.getExchanges = () => live;
    inner(host).controller.attach(view);
    return host;
  };
  const run = async (host: SidecarHost, id: string, flutterMode = 'debug') => {
    await host.handle('prepareLaunch', { launchId: `l-${id}`, projectRoot: project, program: path.join(project, 'lib', 'main.dart'), deviceId: 'macos', deviceKind: 'macos', flutterMode, additionalArgs: [] });
    expect(await host.handle('sessionStarted', { launchId: `l-${id}`, sessionId: id, deviceId: 'macos' })).toEqual({ intercepted: true });
  };
  const offered = async (host: SidecarHost) => {
    await inner(host).controller.handle({ type: 'getFaultEndpoints' }, view);
    return last('faultEndpoints')!;
  };

  beforeAll(() => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-restart-')));
    project = path.join(tmp, 'demo_app');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(project, 'pubspec.yaml'), 'name: demo_app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.writeFileSync(path.join(project, 'lib', 'main.dart'), 'void main() {}\n');
  });
  beforeEach(() => {
    restarts = [];
    answer = () => null;
    got = [];
    live = [{ id: 'x1', startedAt: Date.now(), durationMs: 5, method: 'GET', url: 'https://api.example.com/v1/me', requestHeaders: {}, state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"a":1}', encoding: 'utf8' } }];
  });
  afterAll(async () => {
    await Promise.all(hosts.map((h) => h.handle('shutdown', undefined)));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('the panel offers it for an app in debug mode; the check sets its rule, then restarts the app', async () => {
    const host = await start({ restart: true });
    expect((await offered(host)).canRestart).toBe(false); // no app yet
    await run(host, 'p1', 'profile');
    expect((await offered(host)).canRestart).toBe(false);
    await run(host, 's1');
    const { endpoints, canRestart } = await offered(host);
    expect(canRestart).toBe(true);

    let ruleFirst: unknown;
    const set = vi.spyOn(inner(host).proxyHost, 'setCheckRule');
    let restarted!: (v: unknown) => void;
    answer = () => {
      ruleFirst = set.mock.calls.at(-1)?.[0];
      return new Promise((resolve) => (restarted = resolve));
    };
    await inner(host).controller.handle({ type: 'startFaultRun', endpoints: [endpoints[0].key], cases: ['error-500'], restart: true }, view);
    expect(restarts).toEqual([{ sessionId: 's1' }]);
    expect(ruleFirst).toMatchObject({ times: 1 });
    expect(last('faultRun')?.run).toMatchObject({ state: 'running', restart: true });
    restarted(null);
    await inner(host).controller.handle({ type: 'stopFaultRun' }, view);
    expect(set.mock.calls.at(-1)).toEqual([undefined]);

    // The code doesn't compile any more: the check ends and says so, the rule is gone.
    answer = () => Promise.reject(new RpcFailure('The app was not restarted.', 'state'));
    await inner(host).controller.handle({ type: 'startFaultRun', endpoints: [endpoints[0].key], cases: ['error-500'], restart: true }, view);
    await vi.waitFor(() => expect(last('faultRun')?.run).toMatchObject({ state: 'stopped', problem: 'The app could not be restarted.' }));
    expect(set.mock.calls.at(-1)).toEqual([undefined]);
  }, 60_000);

  it('hot_restart: restarts, and wait_for_request then counts from before the restart', async () => {
    const host = await start({ restart: true });
    const call = (tool: string, input: object = {}) => inner(host).agentApi.call(tool, input);
    await expect(call('hot_restart')).rejects.toMatchObject({ code: 'state' });
    await run(host, 's1');
    const before = Date.now();
    const r = await call('hot_restart');
    expect(r).toEqual({ restarted: 1, sinceMs: expect.any(Number) });
    expect(r.sinceMs).toBeGreaterThanOrEqual(before);
    expect(await call('hot_restart', { sessionId: 's1' })).toMatchObject({ restarted: 1 });
    expect(restarts).toEqual([{ sessionId: 's1' }, { sessionId: 's1' }]);
    answer = () => Promise.reject(new RpcFailure('The app is stopping.', 'state'));
    await expect(call('hot_restart')).rejects.toMatchObject({ code: 'state', message: 'Hot restart failed: s1: The app is stopping.' });
    await host.handle('sessionEnded', { sessionId: 's1' });
    await expect(call('hot_restart', { sessionId: 's1' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(call('launch_app')).rejects.toMatchObject({ message: expect.stringContaining('Run / Stop buttons') }); // as before
    expect(restarts).toHaveLength(3);
  }, 60_000);

  it('any other plugin: as in 0.18.0', async () => {
    for (const capabilities of [undefined, null, 'restart', [], {}, { restart: 'true' }, { restart: 1 }]) {
      const host = await start(capabilities);
      await run(host, 's1');
      const { endpoints, canRestart } = await offered(host);
      expect(canRestart, JSON.stringify(capabilities)).toBe(false);
      await inner(host).controller.handle({ type: 'startFaultRun', endpoints: [endpoints[0].key], cases: ['error-500'], restart: true }, view);
      expect(last('error')?.message).toContain("can't be restarted");
      await expect(inner(host).agentApi.call('hot_restart', {})).rejects.toMatchObject({ code: 'state', message: expect.stringContaining('not available in Android Studio') });
    }
    expect(restarts).toEqual([]);
  }, 60_000);
});
