// CONTRACTS §28.1 in the sidecar: the codes that `prepareLaunch` answers, the sessions the plugin tells about, and the buttons an
// IDE has. What both hosts share: extension/test/unit/noTraffic.test.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostMsg, NoTrafficAnswer } from '../../extension/src/ui/protocol';
import { SidecarHost, type PluginLink } from '../src/host';
import { RpcFailure } from '../src/rpc';

const settings = (over: object = {}) => ({ enabled: true, port: 0, webEnabled: true, notifications: 'off', agent: { access: 'read', mcpPort: 0 }, ...over });

describe('why no traffic, in an IDE', () => {
  let tmp: string;
  let host: SidecarHost;
  let got: HostMsg[] = [];
  let reversed = '';
  const adb = vi.fn(async (_file: string, args: string[]) => {
    if (args[0] === 'devices') return { stdout: 'List of devices attached\nSERIAL\tdevice\n', stderr: '' };
    if (args.includes('--list')) return { stdout: reversed, stderr: '' };
    if (args.includes('reverse')) reversed = `(reverse) ${args.at(-2)} ${args.at(-1)}\n`;
    return { stdout: '', stderr: '' };
  });
  const view = (m: HostMsg) => void got.push(m);
  const controller = () => (host as unknown as { controller: { handle(m: unknown, reply: typeof view): Promise<void>; whyNoTraffic(): Promise<NoTrafficAnswer[]> } }).controller;
  const ask = async (m: Record<string, unknown>) => (await controller().handle(m, view), got.filter((x) => x.type === 'error').map((x) => (x as { message: string }).message));
  const why = async () => {
    got = [];
    await ask({ type: 'explainNoTraffic' });
    const m = got.find((x) => x.type === 'noTraffic') as Extract<HostMsg, { type: 'noTraffic' }>;
    return m.answers;
  };
  const names = (a: NoTrafficAnswer[]) => a.map((x) => `${x.reason}${x.certain ? '' : '?'}`);
  let n = 0;
  const launch = async (over: object = {}) => {
    const launchId = `l${++n}`;
    const p = { launchId, projectRoot: path.join(tmp, 'shop'), program: path.join(tmp, 'shop', 'lib', 'main.dart'), flutterMode: 'debug', additionalArgs: [], deviceId: 'macos', deviceKind: 'macos', ...over };
    return { launchId, answer: (await host.handle('prepareLaunch', p)) as { kind: string; code?: string } };
  };
  const start = (launchId: string, sessionId = launchId, deviceId?: string) => host.handle('sessionStarted', { launchId, sessionId, ...(deviceId ? { deviceId } : {}) });
  const end = (sessionId: string) => host.handle('sessionEnded', { sessionId });

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar-why-')));
    fs.mkdirSync(path.join(tmp, 'shop', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'shop', 'pubspec.yaml'), 'name: shop\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.writeFileSync(path.join(tmp, 'shop', 'lib', 'main.dart'), 'void main() {}\n');
    const link: PluginLink = { request: async () => Promise.reject(new RpcFailure('unknown', 'unknown_method')), event: () => undefined };
    host = new SidecarHost({ link, log: () => undefined, version: '0.20.0-test', webviewDir: path.join(__dirname, '..', '..', 'webview', 'dist'), adbPath: 'adb', adbExec: adb as never, webSocket: null });
    await host.handle('init', { dataDir: path.join(tmp, 'data'), workspaceFolders: [path.join(tmp, 'shop')], settings: settings(), theme: 'dark', ide: { name: 'Android Studio', version: '2026.2', pluginVersion: '0.20.0' } });
  }, 60_000);
  afterAll(async () => {
    await host.handle('shutdown', undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await host.handle('settings', { settings: settings() });
    adb.mockClear();
    got = [];
  });

  it('before anything: no button the plugin has no request for; "from the terminal" only as a maybe', async () => {
    const a = await why();
    expect(names(a)).toEqual(['no-app', 'no-app?']);
    expect(a.every((x) => x.action === undefined)).toBe(true);
    for (const action of ['start-app', 'restart-app', 'show-log', 'guide', 'turn-on-web']) expect(await ask({ type: 'noTrafficAction', action })).toEqual([expect.stringContaining('not possible here')]), (got = []);
  });

  it('an agent gets the same answers, without buttons', async () => {
    const { agentApi } = host as unknown as { agentApi: { call(tool: string, input: unknown): Promise<{ answers: NoTrafficAnswer[] }> } };
    const { answers } = await agentApi.call('why_no_traffic', {});
    expect(names(answers)).toEqual(names(await why()));
    expect(JSON.stringify(answers)).not.toContain('action');
  });

  it('the codes of a launch', async () => {
    const code = async (over: object) => (await launch(over)).answer;
    expect(await code({ flutterMode: 'release' })).toMatchObject({ kind: 'skip', code: 'release' });
    expect(await code({ program: 'lib/main.dart' })).toMatchObject({ kind: 'skip', code: 'launch-skipped' });
    expect(await code({ deviceKind: 'web', deviceId: 'web-server' })).toMatchObject({ kind: 'skip', code: 'web-server' });
    await host.handle('settings', { settings: settings({ webEnabled: false }) });
    expect(await code({ deviceKind: 'web', deviceId: 'chrome' })).toMatchObject({ kind: 'skip', code: 'web-off' });
    await host.handle('settings', { settings: settings({ enabled: false }) });
    expect(await code({})).toMatchObject({ kind: 'skip', code: 'off' });
    await host.handle('settings', { settings: settings() });
    expect(await code({})).not.toHaveProperty('code');
  });

  it('a skipped launch whose app the plugin tells about: its reason, for that app; without it, only a maybe', async () => {
    const { launchId } = await launch({ flutterMode: 'release' });
    expect(names(await why())).toEqual(['release?', 'no-app?']);
    expect(await start(launchId)).toEqual({ intercepted: false });
    expect(names(await why())).toEqual(['release']);
    await end(launchId);
    expect(names(await why())).toEqual(['release?', 'no-app?']);
  });

  it('turned off, then on by the button', async () => {
    await host.handle('settings', { settings: settings({ enabled: false }) });
    const { launchId } = await launch();
    await start(launchId);
    const [first] = await why();
    expect(first).toMatchObject({ reason: 'off', certain: true, action: 'turn-on' });
    expect(await ask({ type: 'noTrafficAction', action: 'turn-on' })).toEqual([]);
    expect(names(await why())).toEqual(['started-before']);
    await end(launchId);
  });

  it('a phone that lost its connection, and "reconnect"', async () => {
    const { launchId } = await launch({ deviceKind: 'android-device', deviceId: 'SERIAL' });
    await start(launchId, 'phone', 'SERIAL');
    await vi.waitFor(() => expect(reversed).not.toBe(''));
    const fine = await why();
    expect(names(fine)).not.toContain('no-reverse');
    reversed = '';
    const lost = await why();
    expect(lost[0]).toMatchObject({ reason: 'no-reverse', certain: true, action: 'reconnect' });
    expect(JSON.stringify(lost)).not.toContain('SERIAL');
    expect(await ask({ type: 'noTrafficAction', action: 'reconnect' })).toEqual([]);
    expect(reversed).not.toBe('');
    expect(names(await why())).not.toContain('no-reverse');
    await end('phone');
    expect(names(await why())).toEqual(['no-app', 'no-app?']);
  });

  it('for the agents: the same answers', async () => {
    expect(await controller().whyNoTraffic()).toEqual(await why());
  });
});

/** A plugin of 0.20.0: it tells about every app it starts, and does the buttons. */
describe('why no traffic, with a plugin that tells about everything', () => {
  let tmp: string;
  let host: SidecarHost;
  let events: unknown[] = [];
  let asked: { method: string; params: unknown }[] = [];
  let pick: string | null = null;
  let errors: string[] = [];
  let last: NoTrafficAnswer[] = [];
  const view = (m: HostMsg) => {
    if (m.type === 'error') errors.push(m.message);
    if (m.type === 'noTraffic') last = m.answers;
  };
  const say = async (m: object) => {
    errors = [];
    await (host as unknown as { controller: { handle(m: unknown, reply: typeof view): Promise<void> } }).controller.handle(m, view);
    return errors;
  };
  const why = async () => (await say({ type: 'explainNoTraffic' }), last);
  const names = (a: NoTrafficAnswer[]) => a.map((x) => `${x.reason}${x.certain ? '' : '?'}${x.action ? ` ${x.action}` : ''}`);
  const skip = (launchId: string, over: object = {}) => host.handle('launchSkipped', { launchId, program: path.join(tmp, 'shop', 'lib', 'main.dart'), deviceKind: 'macos', deviceId: 'macos', ...over });
  const start = (id: string) => host.handle('sessionStarted', { launchId: id, sessionId: id });
  const end = (id: string) => host.handle('sessionEnded', { sessionId: id });

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar-why-')));
    for (const app of ['shop', 'admin']) {
      fs.mkdirSync(path.join(tmp, app, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(tmp, app, 'pubspec.yaml'), `name: ${app}\ndependencies:\n  flutter:\n    sdk: flutter\n`);
      fs.writeFileSync(path.join(tmp, app, 'lib', 'main.dart'), 'void main() {}\n');
    }
    const link: PluginLink = {
      request: (async (method: string, params: unknown) => (asked.push({ method, params }), method === 'ui.pick' ? pick : null)) as PluginLink['request'],
      event: (name, data) => void (name === 'settingsChanged' && events.push(data)),
    };
    host = new SidecarHost({ link, log: () => undefined, version: '0.20.0-test', webviewDir: path.join(__dirname, '..', '..', 'webview', 'dist'), adbPath: 'adb', adbExec: (async () => ({ stdout: '', stderr: '' })) as never, webSocket: null });
    await host.handle('init', {
      dataDir: path.join(tmp, 'data'), workspaceFolders: [path.join(tmp, 'shop')], settings: settings({ agent: { access: 'off' } }), theme: 'dark', ide: { name: 'Android Studio', version: '2026.2', pluginVersion: '0.20.0' },
      capabilities: { allSessions: true, noTrafficActions: ['turn-on-web', 'start-app', 'restart-app', 'show-log', 'guide', 'format-disk', 7] },
    });
  }, 60_000);
  afterAll(async () => {
    await host.handle('shutdown', undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await host.handle('settings', { settings: settings({ agent: { access: 'off' } }) });
    asked = [];
    events = [];
  });

  it('no app: certain, with the button to start one', async () => {
    expect(names(await why())).toEqual(['no-app start-app', 'no-app?']);
    expect(await say({ type: 'noTrafficAction', action: 'start-app' })).toEqual([]);
    expect(asked).toEqual([{ method: 'noTrafficAction', params: { action: 'start-app' } }]);
    for (const action of ['show-log', 'guide']) expect(await say({ type: 'noTrafficAction', action })).toEqual([]);
    expect(asked.slice(1).map((x) => x.params)).toEqual([{ action: 'show-log' }, { action: 'guide' }]);
  });

  it('what the plugin decided about a launch, while its app runs', async () => {
    for (const [code, want] of [['attached', 'attached start-app'], ['release', 'release'], ['test', 'test start-app'], ['launch-failed', 'launch-failed show-log'], ['started-before', 'started-before restart-app'], ['nonsense', 'unknown? show-log'], ['__proto__', 'unknown? show-log']]) {
      await skip('a', { code, reason: 'the sidecar did not answer within 12 s' });
      expect(await start('a')).toEqual({ intercepted: false });
      expect(names(await why()), code).toEqual([want]);
      await end('a');
    }
  });

  it('no device: a launch without an app', async () => {
    await skip('nodevice', { code: 'launch-skipped', reason: 'no Flutter device selected', deviceKind: undefined, deviceId: undefined });
    expect(names(await why())).toEqual(['no-app start-app', 'launch-skipped? show-log', 'no-app?']);
  });

  it('a plan that the plugin did not wait for: the app runs without us', async () => {
    const p = { launchId: 'late', projectRoot: path.join(tmp, 'shop'), program: path.join(tmp, 'shop', 'lib', 'main.dart'), flutterMode: 'debug', additionalArgs: [], deviceId: 'macos', deviceKind: 'macos' };
    expect(await host.handle('prepareLaunch', p)).toMatchObject({ kind: 'rewrite' });
    await skip('late', { code: 'launch-failed', reason: 'the sidecar did not answer within 12 s' });
    expect(await start('late')).toEqual({ intercepted: false });
    expect(names(await why())).toEqual(['launch-failed show-log']);
    await end('late');
  });

  it('stop and start again: the app of the answer; with several, the one that was picked', async () => {
    await skip('a', { code: 'started-before' });
    await start('a');
    await why();
    expect(await say({ type: 'noTrafficAction', action: 'restart-app' })).toEqual([]);
    expect(asked).toEqual([{ method: 'noTrafficAction', params: { action: 'restart-app', sessionId: 'a' } }]);
    await skip('b', { code: 'started-before', program: path.join(tmp, 'admin', 'lib', 'main.dart') });
    await start('b');
    await why();
    for (const [choice, want] of [[null, []], ['nope', []], ['b', [{ action: 'restart-app', sessionId: 'b' }]]] as const) {
      asked = [];
      pick = choice;
      expect(await say({ type: 'noTrafficAction', action: 'restart-app' })).toEqual([]);
      expect(asked[0]).toMatchObject({ method: 'ui.pick', params: { items: [{ label: 'shop', value: 'a' }, { label: 'admin', value: 'b' }] } });
      expect(asked.slice(1).map((x) => x.params)).toEqual(want);
    }
    await end('a');
    await end('b');
    expect((await say({ type: 'noTrafficAction', action: 'restart-app' }))[0]).toContain('not running any more');
  });

  it('Flutter Web on again: the plugin keeps it', async () => {
    await host.handle('settings', { settings: settings({ webEnabled: false, agent: { access: 'off' } }) });
    await skip('w', { code: 'web-off', deviceKind: 'web', deviceId: 'chrome' });
    await start('w');
    expect(names(await why())).toEqual(['web-off turn-on-web']);
    expect(await say({ type: 'noTrafficAction', action: 'turn-on-web' })).toEqual([]);
    expect(events).toEqual([{ webEnabled: true }]);
    expect(names(await why())).toEqual(['started-before restart-app']);
    await end('w');
  });

  it('refuses a launch without an id', async () => {
    for (const launchId of [undefined, '', 'x'.repeat(201), 5]) await expect(host.handle('launchSkipped', { launchId })).rejects.toMatchObject({ code: 'invalid' });
  });
});
