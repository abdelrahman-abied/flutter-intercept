// CONTRACTS §26 (v0.18.0) in the sidecar: app errors from `sessionOutput` and the VM service, "Open HAR File…", the
// resilience check without a restart. What both hosts share: extension/test/unit/controller.{v0180,files,check}.test.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { Exchange } from '@flutter-intercept/proxy';
import type { HostMsg } from '../../extension/src/ui/protocol';
import { MAX_OUTPUT_BYTES, SidecarHost, type PluginLink } from '../src/host';
import { RpcFailure } from '../src/rpc';
import { normalizeSettings } from '../src/settings';

const settings = (over: Record<string, unknown> = {}) => ({ enabled: true, port: 0, notifications: 'off', agent: { access: 'off' }, ...over });
const thrown = (message: string) =>
  `flutter: [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ${message}\n#0      new User.fromJson (package:demo_app/user.dart:2:20)\n#1      Api.user (package:demo_app/api.dart:15:17)\n<asynchronous suspension>\n\n`;
const WAIT = { timeout: 10_000 };

describe('SidecarHost, 0.18.0', () => {
  let tmp: string;
  let project: string;
  let host: SidecarHost;
  let vm: WebSocketServer;
  /** What the VM service answers and posts to a subscriber of the Extension stream. */
  let flutterError: object | undefined;
  let requests: { method: string; params: any }[] = [];
  let answers: Record<string, (params: any) => unknown> = {};
  let live: Exchange[] = [];
  let got: HostMsg[] = [];
  let detach: () => void;
  const view = (m: HostMsg) => void got.push(m);
  const inner = () => host as unknown as {
    controller: { attach(s: typeof view): () => void; handle(m: unknown, reply: typeof view): Promise<void> };
    proxyHost: { getExchanges(): Exchange[]; setCheckRule(r: unknown): void };
  };
  const ask = (m: Record<string, unknown>) => inner().controller.handle(m, view);
  const of = <T extends HostMsg['type']>(type: T) => got.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type);
  const errors = () => of('appErrors').at(-1)?.errors ?? [];
  let n = 0;
  /** A run the plugin started through us; resolves its session id. */
  const run = async (over: object = {}) => {
    const launchId = `l${++n}`;
    const sessionId = `s${n}`;
    await host.handle('prepareLaunch', { launchId, projectRoot: project, program: path.join(project, 'lib', 'main.dart'), deviceId: 'macos', deviceKind: 'macos', flutterMode: 'debug', additionalArgs: [] });
    expect(await host.handle('sessionStarted', { launchId, sessionId, deviceId: 'macos', ...over })).toEqual({ intercepted: true });
    return sessionId;
  };

  beforeAll(async () => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar18-')));
    project = path.join(tmp, 'demo_app');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(project, '.dart_tool'));
    fs.writeFileSync(path.join(project, 'pubspec.yaml'), 'name: demo_app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.writeFileSync(path.join(project, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: [{ name: 'demo_app', rootUri: '../', packageUri: 'lib/' }] }));
    fs.writeFileSync(path.join(project, 'lib', 'main.dart'), 'void main() {}\n');
    fs.writeFileSync(path.join(project, 'lib', 'user.dart'), "class User {\n  User.fromJson(Map<String, dynamic> json) : name = json['name'] as String;\n}\n");
    vm = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    vm.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const q = JSON.parse(String(raw)) as { id: string; method: string; params?: { streamId?: string } };
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: q.method === 'getVM' ? { type: 'VM', isolates: [] } : { type: 'Success' } }));
        // an app that failed before we came: the first thing the stream says
        if (q.method === 'streamListen' && q.params?.streamId === 'Extension' && flutterError) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'streamNotify', params: { streamId: 'Extension', event: { type: 'Event', kind: 'Extension', timestamp: Date.now(), extensionKind: 'Flutter.Error', extensionData: flutterError } } }));
        }
      });
    });
    await new Promise((r) => vm.once('listening', r));
    const link: PluginLink = {
      async request<T>(method: string, params?: unknown): Promise<T> {
        requests.push({ method, params });
        if (!answers[method]) throw new RpcFailure(`unknown method ${method}`, 'unknown_method');
        return (await answers[method](params)) as T;
      },
      event: () => undefined,
    };
    host = new SidecarHost({ link, log: () => undefined, version: '0.18.0-test', webviewDir: tmp, adbPath: null });
    await host.handle('init', { dataDir: path.join(tmp, 'data'), workspaceFolders: [project], settings: settings(), theme: 'dark', ide: { name: 'Android Studio', version: '1', pluginVersion: '1' } });
    inner().proxyHost.getExchanges = () => live;
  }, 60_000);

  beforeEach(() => {
    requests = [];
    answers = { 'ui.reveal': () => null, 'ui.notify': () => null, 'ui.openFile': () => null };
    live = [];
    got = [];
    flutterError = undefined;
    detach = inner().controller.attach(view);
  });
  afterEach(async () => {
    detach();
    for (let i = 1; i <= n; i++) await host.handle('sessionEnded', { sessionId: `s${i}` });
    await host.handle('settings', { settings: settings() });
    await ask({ type: 'clear' });
  });
  afterAll(async () => {
    await host.handle('shutdown', undefined);
    await new Promise((r) => vm.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sessionOutput: an uncaught error, with the project\'s source line behind its link', async () => {
    live = [{ id: 'x1', startedAt: Date.now() - 900, durationMs: 100, method: 'GET', url: 'https://api.example.com/me', requestHeaders: {}, state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"name":null}', encoding: 'utf8' } }];
    const sessionId = await run();
    const text = thrown("type 'Null' is not a subtype of type 'String' in type cast").replace('2:20', '2:66');
    await host.handle('sessionOutput', { sessionId, text: text.slice(0, 40) });
    await host.handle('sessionOutput', { sessionId, text: text.slice(40) });
    await vi.waitFor(() => expect(errors()[0]?.links).toEqual([{ exchangeId: 'x1', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }]), WAIT);
    expect(errors()[0]).toMatchObject({ source: 'unhandled', sessionId, appFrame: 0 });

    // its line opens in the IDE; the frame is the app's word, so only files of the project do
    await ask({ type: 'openErrorSource', id: errors()[0].id });
    expect(requests.filter((q) => q.method === 'ui.openFile').map((q) => q.params)).toEqual([{ path: path.join(project, 'lib', 'user.dart'), line: 2, column: 66 }]);
    await ask({ type: 'openErrorSource', id: errors()[0].id, frame: 1 }); // api.dart isn't there
    expect(of('error')).toHaveLength(1);
    expect(requests.filter((q) => q.method === 'ui.openFile')).toHaveLength(1);
  }, 20_000);

  it('sessionOutput: refuses what is not one, ignores sessions it does not know', async () => {
    const sessionId = await run();
    for (const bad of [undefined, 'x', [], {}, { sessionId }, { sessionId, text: 5 }, { sessionId: '', text: 'x' }, { sessionId: 7, text: 'x' }, { sessionId: 's'.repeat(201), text: 'x' }, { sessionId, text: 'x'.repeat(MAX_OUTPUT_BYTES + 1) }, { sessionId, text: '═'.repeat(MAX_OUTPUT_BYTES / 2) }]) {
      await expect(host.handle('sessionOutput', bad)).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(await host.handle('sessionOutput', { sessionId, text: 'x'.repeat(MAX_OUTPUT_BYTES) })).toBeNull();
    for (const other of ['nope', '__proto__', 'constructor']) expect(await host.handle('sessionOutput', { sessionId: other, text: thrown('nobody') })).toBeNull();
    await host.handle('sessionEnded', { sessionId });
    await host.handle('sessionOutput', { sessionId, text: thrown('too late') });
    await new Promise((r) => setTimeout(r, 700));
    expect(errors()).toEqual([]);
  });

  it('Flutter.Error of the VM service, also one that comes with the subscription', async () => {
    flutterError = { errorsSinceReload: 0, description: 'Exception caught by widgets library', type: '_FlutterErrorDetailsNode', properties: [{ type: 'ErrorSummary', name: '', level: 'summary', description: 'Bad state: from the VM' }], renderedErrorText: '' };
    await run({ vmServiceUri: `http://127.0.0.1:${(vm.address() as AddressInfo).port}/token=/` });
    await vi.waitFor(() => expect(errors()).toHaveLength(1), WAIT);
    expect(errors()[0]).toMatchObject({ source: 'flutter' });
    expect(errors()[0].message).toContain('from the VM');
  }, 20_000);

  it('list_app_errors: agents read them, and nothing with the setting off', async () => {
    const on = (appErrors: boolean) => host.handle('settings', { settings: settings({ agent: { access: 'read' }, appErrors }) });
    const list = async () => (await (host as unknown as { agentApi: { call(t: string, i: object): Promise<any> } }).agentApi.call('list_app_errors', {})) as { items: { appLine?: unknown }[]; note?: string };
    await on(true);
    const sessionId = await run();
    await host.handle('sessionOutput', { sessionId, text: thrown('Bad state: No element') });
    await vi.waitFor(() => expect(errors()).toHaveLength(1), WAIT);
    const r = await list();
    expect(r.items).toHaveLength(1);
    expect(JSON.stringify(r.items)).toContain('No element');
    await on(false);
    expect(await list()).toMatchObject({ items: [], note: expect.stringContaining('flutterIntercept.appErrors is off') });
  }, 20_000);

  it('the setting: off = nothing is read and what was there is gone at once; absent = on', async () => {
    expect(normalizeSettings({}).appErrors).toBe(true);
    expect(normalizeSettings({ appErrors: 'no' }).appErrors).toBe(true);
    expect(normalizeSettings({ appErrors: false }).appErrors).toBe(false);
    const sessionId = await run();
    await host.handle('sessionOutput', { sessionId, text: thrown('one') });
    await vi.waitFor(() => expect(errors()).toHaveLength(1), WAIT);
    const change = host.handle('settings', { settings: settings({ appErrors: false }) });
    expect(errors()).toEqual([]); // before the passwords of client certificates are asked for
    await change;
    await host.handle('sessionOutput', { sessionId, text: thrown('two') });
    await new Promise((r) => setTimeout(r, 700));
    expect(errors()).toEqual([]);
    await host.handle('settings', { settings: settings() });
    await host.handle('sessionOutput', { sessionId, text: thrown('three') });
    await vi.waitFor(() => expect(errors().map((e) => e.message)).toEqual(['three']), WAIT);
  }, 20_000);

  it('command openTrafficFile: the IDE\'s chooser, the file in the panel, the tool window in front', async () => {
    const har = path.join(tmp, 'saved.har');
    fs.writeFileSync(har, JSON.stringify({ log: { version: '1.2', entries: [{ startedDateTime: '2026-01-01T10:00:00Z', time: 5, request: { method: 'GET', url: 'https://a.example/x', headers: [] }, response: { status: 200, headers: [], content: { text: 'ok' } } }] } }));
    answers['ui.chooseTrafficFile'] = () => har;
    expect(await host.handle('command', { name: 'openTrafficFile' })).toBeNull();
    expect(requests.map((q) => q.method)).toEqual(['ui.chooseTrafficFile', 'ui.reveal']);
    expect(requests[0].params).toEqual({ defaultDir: project });
    expect(of('openedTraffic')[0]).toMatchObject({ file: { name: 'saved.har', kind: 'har', count: 1 }, exchanges: [{ url: 'https://a.example/x' }] });
    await ask({ type: 'openTrafficFile' }); // the panel's button, the same chooser
    expect(of('openedTraffic')).toHaveLength(2);

    requests = [];
    for (const answer of [null, 'relative.har', 7, `/${'x'.repeat(5000)}`]) {
      answers['ui.chooseTrafficFile'] = () => answer;
      await host.handle('command', { name: 'openTrafficFile' });
    }
    expect(requests.map((q) => q.method)).toEqual(Array(4).fill('ui.chooseTrafficFile')); // cancelled: nothing comes up
    answers['ui.chooseTrafficFile'] = () => path.join(tmp, 'gone.har');
    await host.handle('command', { name: 'openTrafficFile' });
    expect(requests.filter((q) => q.method === 'ui.notify').map((q) => q.params)).toEqual([{ level: 'error', message: 'Flutter Intercept: "gone.har" can\'t be opened: it was not found.' }]);
  });

  it('the resilience check runs without a restart, on the proxy\'s own rule, and ends with interception', async () => {
    await run();
    live = [{ id: 'x1', startedAt: Date.now(), durationMs: 5, method: 'GET', url: 'https://api.example.com/v1/me', requestHeaders: {}, state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"a":1}', encoding: 'utf8' } }];
    const set = vi.spyOn(inner().proxyHost, 'setCheckRule');
    await ask({ type: 'getFaultEndpoints' });
    const [{ endpoints, canRestart }] = of('faultEndpoints');
    expect(canRestart).toBe(false);
    await ask({ type: 'startFaultRun', endpoints: [endpoints[0].key], cases: ['error-500'], restart: true });
    expect(of('error').at(-1)?.message).toContain("can't be restarted");
    await ask({ type: 'startFaultRun', endpoints: [endpoints[0].key], cases: ['error-500'], restart: false });
    expect(of('faultRun').at(-1)?.run?.state).toBe('running');
    expect(set.mock.calls.at(-1)?.[0]).toMatchObject({ times: 1 }); // the real proxy took it
    await host.handle('settings', { settings: settings({ enabled: false }) });
    expect(of('faultRun').at(-1)?.run?.state).toBe('stopped');
    expect(set.mock.calls.at(-1)).toEqual([undefined]);
  });
});
