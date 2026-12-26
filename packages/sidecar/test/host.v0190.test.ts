// CONTRACTS §27 (v0.19.0) in the sidecar: two apps side by side, from the VM service to the panel, the errors, the check and the
// agents. What both hosts share: extension/test/unit/{apps,controller.v0190}.test.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import type { AgentCheck } from '../../extension/src/agent/shared';
import type { AppInfo, HostMsg } from '../../extension/src/ui/protocol';
import { SidecarHost, type PluginLink } from '../src/host';
import { RpcFailure } from '../src/rpc';

const WAIT = { timeout: 10_000 };
const settings = (access = 'readWrite') => ({ enabled: true, port: 0, notifications: 'off', agent: { access, mcpPort: 0 } });
const thrown = (message: string) => `flutter: [ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ${message}\n#0      new User.fromJson (package:shop/user.dart:1:47)\n\n`;

describe('SidecarHost with two apps', () => {
  let tmp: string;
  let host: SidecarHost;
  let vm: WebSocketServer;
  let restarts: unknown[] = [];
  let live: Exchange[] = [];
  let got: HostMsg[] = [];
  let checkCalls: unknown[][] = [];
  const view = (m: HostMsg) => void got.push(m);
  const inner = () => host as unknown as {
    controller: { attach(s: typeof view): () => void; handle(m: unknown, reply: typeof view): Promise<void>; agentCheck: AgentCheck };
    proxyHost: { getExchanges(): Exchange[]; setCheckRule(r: Rule | undefined, o?: object): void };
    apps: { list(): AppInfo[] };
  };
  const ask = (m: Record<string, unknown>) => inner().controller.handle(m, view);
  const last = <T extends HostMsg['type']>(type: T) => got.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type).at(-1);
  const apps = () => last('apps')?.apps ?? [];

  /** A run whose VM service says that its process is `pid` on `system`. */
  const run = async (sessionId: string, pid: number, system: string, over: object = {}) => {
    const p = { launchId: `l-${sessionId}`, projectRoot: path.join(tmp, 'shop'), program: path.join(tmp, 'shop', 'lib', 'main.dart'), flutterMode: 'debug', additionalArgs: [], deviceId: 'macos', deviceKind: 'macos', ...over };
    await host.handle('prepareLaunch', p);
    const vmServiceUri = `http://127.0.0.1:${(vm.address() as AddressInfo).port}/${system}-${pid}=/`;
    expect(await host.handle('sessionStarted', { launchId: p.launchId, sessionId, deviceId: p.deviceId, vmServiceUri })).toEqual({ intercepted: true });
    await vi.waitFor(() => expect(apps().some((a) => a.app === `${system}:${pid}`)).toBe(true), WAIT);
  };
  const me = (id: string, app: string): Exchange => ({ id, app, startedAt: Date.now() - 50, durationMs: 5, method: 'GET', url: 'https://api.example.com/v1/me', requestHeaders: {}, state: 'completed', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"name":null}', encoding: 'utf8' } });

  beforeAll(async () => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar19-')));
    const project = path.join(tmp, 'shop');
    fs.mkdirSync(path.join(project, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(project, 'pubspec.yaml'), 'name: shop\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.writeFileSync(path.join(project, 'lib', 'main.dart'), 'void main() {}\n');
    fs.writeFileSync(path.join(project, 'lib', 'user.dart'), "User.fromJson(Map json) : name = json['name'] as String;\n");
    fs.mkdirSync(path.join(project, '.dart_tool'));
    fs.writeFileSync(path.join(project, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: [{ name: 'shop', rootUri: '../', packageUri: 'lib/' }] }));
    vm = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    vm.on('connection', (ws, req) => {
      const [, operatingSystem, pid] = /([a-z]+)-(\d+)=/.exec(req.url ?? '') ?? [];
      ws.on('message', (raw) => {
        const q = JSON.parse(String(raw)) as { id: string; method: string };
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: q.method === 'getVM' ? { type: 'VM', operatingSystem, pid: Number(pid), isolates: [] } : { type: 'Success' } }));
      });
    });
    await new Promise((r) => vm.once('listening', r));
    const link: PluginLink = {
      async request<T>(method: string, params?: unknown): Promise<T> {
        if (method === 'restartApp') restarts.push(params);
        if (method === 'restartApp' || method.startsWith('ui.')) return null as T;
        throw new RpcFailure(`unknown method ${method}`, 'unknown_method');
      },
      event: () => undefined,
    };
    host = new SidecarHost({ link, log: () => undefined, version: '0.19.0-test', webviewDir: tmp, adbPath: null });
    await host.handle('init', { dataDir: path.join(tmp, 'data'), workspaceFolders: [project], settings: settings(), theme: 'dark', ide: { name: 'Android Studio', version: '1', pluginVersion: '1' }, capabilities: { restart: true } });
    inner().proxyHost.getExchanges = () => live;
    inner().proxyHost.setCheckRule = (...a) => void checkCalls.push(a);
    inner().controller.attach(view);
    await run('phone', 11, 'android', { deviceId: 'SER1AL0NUMBER', deviceKind: 'android-device', deviceName: 'Pixel 9' });
    await run('sim', 22, 'macos');
  }, 60_000);
  beforeEach(() => {
    restarts = [];
    got = [];
    checkCalls = [];
    live = [me('a', 'android:11'), me('b', 'macos:22')];
  });
  afterAll(async () => {
    await host.handle('shutdown', undefined);
    await new Promise((r) => vm.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const endpoint = () => inner().controller.agentCheck.endpoints().endpoints[0].key;

  it('the panel gets them when it is ready, without a word of which device it is', async () => {
    await ask({ type: 'ready' });
    expect(apps()).toEqual([
      { app: 'android:11', name: 'shop', device: 'Pixel 9', place: expect.any(String), running: true },
      { app: 'macos:22', name: 'shop', device: 'macOS', place: expect.any(String), running: true },
    ]);
    expect(apps()[0].place).not.toBe(apps()[1].place);
    expect(JSON.stringify(apps())).not.toContain('SER1AL0NUMBER');
  });

  it('an error is linked to the requests of its own app', async () => {
    await host.handle('sessionOutput', { sessionId: 'phone', text: thrown("type 'Null' is not a subtype of type 'String' in type cast") });
    await vi.waitFor(() => expect(last('appErrors')?.errors[0]).toMatchObject({ app: 'android:11' }), WAIT);
    await vi.waitFor(() => expect(last('appErrors')!.errors[0].links.length).toBeGreaterThan(0), WAIT);
    expect(last('appErrors')!.errors[0].links.map((l) => l.exchangeId)).toEqual(['a']);
    await ask({ type: 'clear' });
  }, 20_000);

  it('a check for one app: its rule, and its session alone is restarted', async () => {
    await ask({ type: 'startFaultRun', endpoints: [endpoint()], cases: ['error-500'], restart: true, app: 'macos:22' });
    expect(last('faultRun')?.run).toMatchObject({ state: 'running', app: 'macos:22' });
    expect(checkCalls.find(([r]) => r)?.[1]).toEqual({ app: 'macos:22' });
    expect(restarts).toEqual([{ sessionId: 'sim' }]);
    await ask({ type: 'stopFaultRun' });
    await ask({ type: 'startFaultRun', endpoints: [endpoint()], cases: ['error-500'], restart: true });
    await vi.waitFor(() => expect(restarts).toHaveLength(3));
    expect(restarts.slice(1)).toEqual([{ sessionId: 'phone' }, { sessionId: 'sim' }]);
    await ask({ type: 'stopFaultRun' });
  });

  it('agent access turned off: an agent\'s check stops at once, before the MCP server is down', async () => {
    const agent = inner().controller.agentCheck;
    agent.start({ endpoints: [endpoint()], cases: ['error-500'], restart: false });
    expect(agent.run()).toMatchObject({ state: 'running', by: 'agent' });
    const change = host.handle('settings', { settings: settings('off') });
    expect(agent.run()?.state).toBe('stopped');
    expect(checkCalls.at(-1)?.[0]).toBeUndefined();
    await change;
    await host.handle('settings', { settings: settings() });
  }, 20_000);

  it('the end of a session, and the same app again: the same place', async () => {
    const [before] = inner().apps.list();
    await host.handle('sessionEnded', { sessionId: 'phone' });
    expect(apps().map((a) => [a.app, a.running])).toEqual([['android:11', false], ['macos:22', true]]);
    await run('phone2', 12, 'android', { deviceId: 'SER1AL0NUMBER', deviceKind: 'android-device' });
    expect(apps().at(-1)).toEqual({ ...before, app: 'android:12', device: 'Android device' }); // an older plugin names no device
  });
});
