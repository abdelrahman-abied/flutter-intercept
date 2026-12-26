// CONTRACTS §27.2, both ends in one process: a request reaches the real proxy from the generated entry in a real Dart program, and
// the app it names (`Exchange.app`) is the one that the VM watcher names for the session, and so the one in the list.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InterceptProxy } from '@flutter-intercept/proxy';
import { mockttpCaGenerator } from '../../src/ca';
import { planEntry, writeEntry } from '../../src/entry/generator';
import { createAppList } from '../../src/ui/apps';
import { appOf } from '../../src/vm/core';
import { defaultWebSocketCtor } from '../../src/vm/transport';
import { createSessionWatcher } from '../../src/vm/watcher';
import { killTree, removeDir } from './platform';
import { TIME_SCALE } from './timing';

const hasDart = spawnSync('dart', ['--version']).status === 0;
const Ws = defaultWebSocketCtor();
const URL_OF_APP = 'http://app.example/v1/me';

let ca: { key: string; cert: string };
let proxy: InterceptProxy;
beforeAll(async () => {
  ca = await mockttpCaGenerator('Flutter Intercept CA apps-test');
  proxy = new InterceptProxy({ port: 0, ca });
  await proxy.start();
  // answered here: no server is asked, no name is looked up
  proxy.setRules([{ id: 'me', enabled: true, match: { url: 'http://app.example/*' }, action: { kind: 'mock', status: 200, body: '{}' } }]);
}, 60_000 * TIME_SCALE);
afterAll(() => proxy.stop());

const request = (method: string, url: string, headers: http.OutgoingHttpHeaders, body?: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method, path: url, headers: { host: new URL(url).host, ...headers }, agent: false }, (res) => res.resume().on('end', () => resolve(res.statusCode)));
    req.on('error', reject);
    req.end(body);
  });

// The entry's own words (entry/generator.ts `_postTraces`) and a VM's answer, written down: a change of one side alone fails here
// also where no Dart is installed.
it.each([['android', 4321], ['ios', 71234], ['macos', 1]])('the format of both ends: %s %s', async (system, pid) => {
  const id = `run${system}0-1`; // `<run>-<n>`, as the entry makes them
  await request('GET', `${URL_OF_APP}?of=${system}`, { 'x-fi-id': id });
  const body = JSON.stringify({ traces: [{ id, stack: '#0      main (package:shop/main.dart:1:1)\n' }], main: true, app: { os: system, pid } });
  expect(await request('POST', 'http://trace.flutter-intercept.invalid/v1/traces', { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body)).toBeLessThan(300);
  const app = appOf({ type: 'VM', operatingSystem: system, pid, isolates: [] });
  expect(app).toBe(`${system}:${pid}`);
  await vi.waitFor(() => expect(proxy.getExchanges().find((e) => e.url.endsWith(`of=${system}`))?.app).toBe(app), { timeout: 3000 });
});

describe.skipIf(!hasDart || !Ws)('a real Dart program', () => {
  let app: string;
  let entry: string;
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-apps-'));
    fs.mkdirSync(path.join(app, 'bin'));
    fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: which_app\nenvironment:\n  sdk: ^3.0.0\n');
    fs.writeFileSync(
      path.join(app, 'bin', 'main.dart'),
      `import 'dart:io';
Future<void> main() async {
  await (await (await HttpClient().getUrl(Uri.parse('${URL_OF_APP}?real=1'))).close()).drain<void>();
  await Future<void>.delayed(const Duration(minutes: 1));
}
`,
    );
    execFileSync('dart', ['pub', 'get', '--offline'], { cwd: app, stdio: 'pipe' });
    const plan = planEntry({ program: path.join(app, 'bin', 'main.dart'), proxyPort: proxy.port!, caCertPem: ca.cert })!;
    await writeEntry(plan);
    entry = plan.entryPath;
  }, 120_000 * TIME_SCALE);
  afterAll(() => {
    killTree(child);
    if (app) removeDir(app);
  });

  it('its request, its VM and the list say the same', async () => {
    child = spawn('dart', ['run', '--enable-vm-service=0', entry], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (d) => (out += String(d)));
    child.stderr!.on('data', (d) => (out += String(d)));
    const until = <T>(what: () => T) => vi.waitFor(() => (expect(what(), out).toBeTruthy(), what()), { timeout: 40_000 * TIME_SCALE, interval: 50 });
    const uri = await until(() => /listening on (http:\/\/127\.0\.0\.1:\d+\/[^/\s]+\/)/.exec(out)?.[1]);
    const list = createAppList();
    list.sessionStarted('real', { program: path.join(app, 'bin', 'main.dart'), deviceId: 'host' });
    const w = createSessionWatcher({
      record: () => [],
      update: () => undefined,
      setWarnings: () => undefined,
      log: () => undefined,
      nativeClients: () => 'off',
      backgroundIsolates: () => 'warn',
      appErrors: () => false,
      webSocket: Ws,
      onApp: (id, a) => list.onApp(id, a),
    });
    try {
      await w.attach({ sessionId: 'real', vmServiceUri: uri });
      const real = await until(() => proxy.getExchanges().find((e) => e.url.includes('real=1') && e.app));
      await until(() => list.list().length);
      expect(list.list()).toEqual([{ app: real!.app, name: 'which_app', device: expect.stringMatching(/^(macOS|Linux|Windows)$/), place: expect.any(String), running: true }]);
    } finally {
      w.dispose();
    }
    expect(list.list()[0].running).toBe(false);
  }, 60_000 * TIME_SCALE);
});
