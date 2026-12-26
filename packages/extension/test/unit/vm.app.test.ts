// CONTRACTS §27.2: which process a session's app is, from `getVM`, told to the host as the app's requests name it.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getLocal, type Mockttp } from 'mockttp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockttpCaGenerator } from '../../src/ca';
import { planEntry, writeEntry } from '../../src/entry/generator';
import { appOf } from '../../src/vm/core';
import { defaultWebSocketCtor, type WebSocketLike } from '../../src/vm/transport';
import { createSessionWatcher, type VmWatcherDeps } from '../../src/vm/watcher';
import { killTree, removeDir } from './platform';
import { TIME_SCALE } from './timing';

const main = { id: 'isolates/1', name: 'main', isSystemIsolate: false };
const vm = (pid: unknown = 4321, operatingSystem: unknown = 'android', isolates: unknown[] = [main]) => ({ type: 'VM', operatingSystem, pid, isolates });

describe('appOf', () => {
  it('<os>:<pid>, only from values the proxy takes too', () => {
    expect(appOf(vm())).toBe('android:4321');
    expect(appOf(vm(1, 'ios'))).toBe('ios:1');
    expect(appOf(vm(2 ** 31 - 1, 'a'.repeat(20)))).toBe(`${'a'.repeat(20)}:2147483647`);
    // -1 is what a browser's VM service says (it has no process id).
    for (const pid of [undefined, null, 0, -1, 1.5, NaN, Infinity, 2 ** 31, '4321', [4321], {}]) expect(appOf(vm(pid === undefined ? null : pid)), String(pid)).toBeUndefined();
    for (const name of [null, '', 'macOS', 'mac os', 'ios\n', 'a:1', 'a'.repeat(21), 7, ['ios']]) expect(appOf(vm(1, name)), String(name)).toBeUndefined();
    for (const x of [undefined, null, 'nonsense', 7, [], {}, { pid: 1 }, { operatingSystem: 'ios' }]) expect(appOf(x)).toBeUndefined();
  });
});

/** A VM service behind a fake WebSocket. */
class FakeWs implements WebSocketLike {
  static all: FakeWs[] = [];
  static getVM: unknown;
  readyState = 0;
  asked: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeWs.all.push(this);
    setTimeout(() => this.onopen?.({}), 0);
  }
  send(data: string): void {
    const m = JSON.parse(data) as { id: string; method: string };
    this.asked.push(m.method);
    const result = m.method === 'getVM' ? FakeWs.getVM : m.method === 'getIsolate' ? { name: 'main', extensionRPCs: [] } : { type: 'Success' };
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) }), 0);
  }
  isolate(kind: string, id: string): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: 'streamNotify', params: { streamId: 'Isolate', event: { kind, isolate: { id, name: 'main' } } } }) });
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

const URI = 'ws://127.0.0.1:5000/tok=/ws';
const LOGGING = 'ext.dart.io.httpEnableTimelineLogging';

describe('VmHostDeps.onApp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWs.all = [];
    FakeWs.getVM = vm();
  });
  afterEach(() => vi.useRealTimers());
  const run = (ms = 50) => vi.advanceTimersByTimeAsync(ms);

  /** No errors' connection and no isolate installer, unless `over` says so. `answer`: Dart-Code's adapter. */
  function host(answer: () => unknown, over: Partial<VmWatcherDeps> = {}) {
    const apps: [string, string | undefined][] = [];
    const asked: string[] = [];
    const w = createSessionWatcher({
      record: () => [],
      update: () => undefined,
      setWarnings: () => undefined,
      log: () => undefined,
      nativeClients: () => 'off',
      backgroundIsolates: () => 'warn',
      appErrors: () => false,
      onFlutterError: () => undefined,
      webSocket: FakeWs,
      onApp: (id, app) => apps.push([id, app]),
      ...over,
    });
    const request = async (_cmd: string, args: unknown) => {
      const { method } = args as { method: string };
      asked.push(method);
      return method === 'getVM' ? answer() : { name: 'main', extensionRPCs: [LOGGING] };
    };
    const uri = async (vmServiceUri = URI, id = 's1') => {
      w.customEvent(id, 'dart.debuggerUris', { vmServiceUri }, request);
      await run();
    };
    const start = async (id = 's1') => {
      w.sessionStarted(id, request);
      await w.attach({ sessionId: id });
      await uri(URI, id);
    };
    return { w, apps, asked, start, uri, request };
  }

  it("through Dart-Code's adapter, with app errors off: told once, no connection of its own; undefined at the end", async () => {
    const h = host(() => vm());
    await h.start();
    expect(h.apps).toEqual([['s1', 'android:4321']]);
    expect(FakeWs.all).toEqual([]);
    expect(h.asked.filter((m) => m === 'getVM')).toHaveLength(2); // the probe and the watcher's, as before
    await h.uri(); // named again: the same VM
    expect(h.asked.filter((m) => m === 'getVM')).toHaveLength(2);
    h.w.sessionEnded('s1');
    h.w.sessionEnded('s1');
    h.w.dispose();
    expect(h.apps).toEqual([['s1', 'android:4321'], ['s1', undefined]]);
  });

  it('through the VM service itself where the adapter has none (profile mode): the one connection it opens anyway', async () => {
    const h = host(() => undefined);
    await h.start();
    expect(h.apps).toEqual([['s1', 'android:4321']]);
    expect(FakeWs.all).toHaveLength(1);
    expect(FakeWs.all[0].asked.filter((m) => m === 'getVM')).toHaveLength(1);
    FakeWs.all[0].close(); // never opened again by the watcher
    expect(h.apps).toEqual([['s1', 'android:4321'], ['s1', undefined]]);
    h.w.detach('s1');
    expect(h.apps).toHaveLength(2);
    h.w.dispose();
  });

  it('a hot restart and new isolates change nothing, on both ways', async () => {
    for (const answer of [() => vm(), () => undefined]) {
      FakeWs.all = [];
      const h = host(answer);
      await h.start();
      h.w.customEvent('s1', 'dart.serviceExtensionAdded', { extensionRPC: LOGGING, isolateId: 'isolates/2' }, h.request);
      FakeWs.all[0]?.isolate('IsolateExit', 'isolates/1');
      FakeWs.all[0]?.isolate('IsolateStart', 'isolates/2');
      await run(5000);
      expect(h.apps).toEqual([['s1', 'android:4321']]);
      h.w.dispose();
    }
  });

  it('another VM service named for the same session: asked again, told only if the process is another one', async () => {
    let pid = 4321;
    let fails = false;
    const h = host(() => {
      if (fails) throw new Error('no VM');
      return vm(pid);
    });
    await h.start();
    await h.uri('ws://127.0.0.1:5001/tok=/ws');
    expect(h.apps).toHaveLength(1);
    fails = true;
    await h.uri('ws://127.0.0.1:5002/tok=/ws'); // no answer: what is known stays
    expect(h.apps).toHaveLength(1);
    fails = false;
    pid = 5000;
    await h.uri('ws://127.0.0.1:5003/tok=/ws');
    expect(h.apps).toEqual([['s1', 'android:4321'], ['s1', 'android:5000']]);
    h.w.dispose();
  });

  it('sessions side by side keep their own', async () => {
    let n = 100;
    const h = host(() => vm(n));
    await h.start('a');
    n = 200;
    await h.start('b');
    h.w.detach('a');
    expect(h.apps).toEqual([['a', 'android:100'], ['b', 'android:200'], ['a', undefined]]);
    h.w.dispose();
    expect(h.apps.at(-1)).toEqual(['b', undefined]);
  });

  it('nothing is told of a VM that names no process, nor of an answer after the end', async () => {
    const web = host(() => vm(-1, 'web'));
    await web.start();
    web.w.sessionEnded('s1');
    expect(web.apps).toEqual([]);
    let late: ((v: unknown) => void) | undefined;
    let calls = 0;
    const h = host(() => (++calls === 1 ? vm() : new Promise((r) => (late = r))));
    await h.start();
    h.w.detach('s1');
    late!(vm());
    await run();
    expect(h.apps).toEqual([]);
    h.w.dispose();
  });

  it('a host that throws, or has no listener, costs nothing', async () => {
    const logs: string[] = [];
    const boom = () => {
      throw new Error('boom');
    };
    for (const onApp of [boom, undefined]) {
      const h = host(() => vm(), { onApp, log: (m) => logs.push(m) });
      await h.start();
      expect(h.asked).toContain('getIsolate'); // the isolates are still looked at
      h.w.dispose();
    }
    expect(logs.join('\n')).not.toContain('boom');
  });
});

const hasDart = spawnSync('dart', ['--version']).status === 0;
const Ws = defaultWebSocketCtor();

// docs/spikes/app-identity.md: the two ends, the entry in the app and the VM service, give the same answer.
describe.skipIf(!hasDart || !Ws)('the app its requests name is the app the VM service names (real dart)', () => {
  let app: string;
  let entry: string;
  let proxy: Mockttp;
  let child: ChildProcess | undefined;
  const posts: { main?: boolean; app?: { os: string; pid: number } }[] = [];

  beforeAll(async () => {
    const ca = await mockttpCaGenerator('Flutter Intercept CA app-test');
    proxy = getLocal({ https: { key: ca.key, cert: ca.cert } });
    await proxy.start();
    await proxy.forPost().forHostname('trace.flutter-intercept.invalid').thenCallback(async (req) => {
      posts.push((await req.body.getJson()) as (typeof posts)[number]);
      return { statusCode: 204 };
    });
    await proxy.forUnmatchedRequest().thenReply(200, 'ok');
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-app-'));
    fs.mkdirSync(path.join(app, 'bin'));
    fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: which_app\nenvironment:\n  sdk: ^3.0.0\n');
    fs.writeFileSync(
      path.join(app, 'bin', 'main.dart'),
      `import 'dart:io';
import 'dart:isolate';
import '../.dart_tool/flutter_intercept/entry_bin__main.dart' as entry;

Future<void> ask(String path) async {
  await (await (await HttpClient().getUrl(Uri.parse('http://app.example/$path'))).close()).drain<void>();
  await Future<void>.delayed(const Duration(milliseconds: 400));
}

Future<void> main() async {
  await ask('main');
  // What Flutter Intercept invokes in a background isolate (CONTRACTS §13.3).
  await Isolate.run(() {
    entry.flutterInterceptInstall();
    return ask('isolate');
  });
  print('ASKED');
  await Future<void>.delayed(const Duration(minutes: 1));
}
`,
    );
    execFileSync('dart', ['pub', 'get', '--offline'], { cwd: app, stdio: 'pipe' });
    const plan = planEntry({ program: path.join(app, 'bin', 'main.dart'), proxyPort: proxy.port, caCertPem: ca.cert })!;
    await writeEntry(plan);
    entry = plan.entryPath;
  }, 120_000 * TIME_SCALE);
  afterAll(async () => {
    killTree(child);
    await proxy?.stop();
    if (app) removeDir(app);
  });

  it('from the main and from a background isolate', async () => {
    child = spawn('dart', ['run', '--enable-vm-service=0', entry], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (d) => (out += String(d)));
    child.stderr!.on('data', (d) => (out += String(d)));
    const until = (what: () => unknown) => vi.waitFor(() => expect(what(), out).toBeTruthy(), { timeout: 40_000 * TIME_SCALE, interval: 50 });
    const uri = () => /listening on (http:\/\/127\.0\.0\.1:\d+\/[^/\s]+\/)/.exec(out)?.[1];
    await until(uri);
    const apps: (string | undefined)[] = [];
    const w = createSessionWatcher({
      record: () => [],
      update: () => undefined,
      setWarnings: () => undefined,
      log: () => undefined,
      nativeClients: () => 'off',
      backgroundIsolates: () => 'warn',
      appErrors: () => false,
      webSocket: Ws,
      onApp: (_, a) => apps.push(a),
    });
    await w.attach({ sessionId: 'real', vmServiceUri: uri() });
    await until(() => out.includes('ASKED'));
    expect(posts.map((p) => p.main)).toEqual([true, undefined]);
    for (const p of posts) expect(`${p.app?.os}:${p.app?.pid}`).toBe(apps[0]);
    w.dispose();
    expect(apps).toEqual([expect.stringMatching(/^(macos|linux|windows):\d+$/), undefined]);
  }, 60_000 * TIME_SCALE);
});
