// CONTRACTS §28.1 with real Dart programs: the HTTP profile tells an app that goes around the proxy from one that hasn't sent
// anything, and from one whose requests arrive. Entry, proxy, VM watcher and answers are the product's own.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InterceptProxy } from '@flutter-intercept/proxy';
import { mockttpCaGenerator } from '../../src/ca';
import { createNoTraffic } from '../../src/debug/noTraffic';
import { planEntry, writeEntry } from '../../src/entry/generator';
import type { NoTrafficAnswer } from '../../src/ui/protocol';
import { defaultWebSocketCtor } from '../../src/vm/transport';
import { createSessionWatcher } from '../../src/vm/watcher';
import { matchesProxyExchange } from '../../src/vm/profile';
import { killTree, removeDir } from './platform';
import { TIME_SCALE } from './timing';

const hasDart = spawnSync('dart', ['--version']).status === 0;
const Ws = defaultWebSocketCtor();

/** Each asks its own server on this computer when a file appears, so the test decides when. */
const PROGRAMS = {
  // never sends
  idle: `Future<void> main() async => Future<void>.delayed(const Duration(minutes: 1));`,
  // the client of a package that connects by itself
  around: `Future<void> main() async {
  final own = HttpClient()..findProxy = ((_) => 'DIRECT')..connectionFactory = ((uri, _, __) => Socket.startConnect('127.0.0.1', uri.port));
  while (true) {
    await go();
    await (await (await own.getUrl(Uri.parse('http://localhost:PORT/around?token=s3cret'))).close()).drain<void>();
  }
}`,
  // its own rule for every client, set for a part of the app
  zone: `class Own extends HttpOverrides {
  @override
  String findProxyFromEnvironment(Uri url, Map<String, String>? environment) => 'DIRECT';
}
Future<void> main() => HttpOverrides.runWithHttpOverrides(() async {
  await go();
  await (await (await HttpClient().getUrl(Uri.parse('http://127.0.0.1:PORT/zone'))).close()).drain<void>();
  await Future<void>.delayed(const Duration(minutes: 1));
}, Own());`,
  // REVIEW-20 #2.1, #2.3
  changed: `Future<void> main() async {
  final c = HttpClient();
  await go();
  await (await (await c.getUrl(Uri.parse('http://joe:pw@app.example/basic'))).close()).drain<void>();
  await (await (await c.getUrl(Uri.parse('http://app.example/edit?page=1'))).close()).drain<void>();
  await Future<void>.delayed(const Duration(minutes: 1));
}`,
  through: `Future<void> main() async {
  final c = HttpClient();
  while (true) {
    await go();
    await (await (await c.getUrl(Uri.parse('http://app.example/through'))).close()).drain<void>();
  }
}`,
} as const;

describe.skipIf(!hasDart || !Ws)('real Dart programs', () => {
  const children: ChildProcess[] = [];
  const asked: string[] = [];
  const proxies: InterceptProxy[] = [];
  let ca: { key: string; cert: string };
  let dir: string;
  let server: http.Server;

  beforeAll(async () => {
    ca = await mockttpCaGenerator('Flutter Intercept CA why-test');
    server = http.createServer((req, res) => (asked.push(req.url!), res.end('{}')));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-why-real-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: why_app\nenvironment:\n  sdk: ^3.0.0\n');
    execFileSync('dart', ['pub', 'get', '--offline'], { cwd: dir, stdio: 'pipe' });
  }, 120_000 * TIME_SCALE);
  afterAll(async () => {
    for (const c of children) killTree(c);
    await new Promise((done) => server?.close(done));
    for (const p of proxies) await p.stop();
    if (dir) removeDir(dir);
  });

  /** Runs the program with the generated entry and hands the test what a host has: its watcher and the collector. */
  async function run(name: keyof typeof PROGRAMS, test: (o: { proxy: InterceptProxy; ask: () => Promise<NoTrafficAnswer[]>; go: () => void; until: <T>(what: () => T) => Promise<NonNullable<T>> }) => Promise<void>) {
    const proxy = new InterceptProxy({ port: 0, ca });
    proxies.push(proxy);
    await proxy.start();
    proxy.setRules([{ id: 'me', enabled: true, match: { url: 'http://app.example/*' }, action: { kind: 'mock', status: 200, body: '{}' } }]);
    const program = path.join(dir, 'bin', `${name}.dart`);
    const flag = path.join(dir, `go-${name}`);
    const wait = `Future<void> go() async {
  final f = File(${JSON.stringify(flag)});
  while (!f.existsSync()) await Future<void>.delayed(const Duration(milliseconds: 20));
  f.deleteSync();
}`;
    fs.writeFileSync(program, `import 'dart:io';\n${PROGRAMS[name].replace('PORT', String((server.address() as AddressInfo).port))}\n${wait}\n`);
    const plan = planEntry({ program, proxyPort: proxy.port!, caCertPem: ca.cert })!;
    await writeEntry(plan);
    const child = spawn('dart', ['run', '--enable-vm-service=0', plan.entryPath], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    for (const s of [child.stdout!, child.stderr!]) s.on('data', (d) => (out += String(d)));
    const until = <T>(what: () => T) => vi.waitFor(() => (expect(what(), out).toBeTruthy(), what() as NonNullable<T>), { timeout: 40_000 * TIME_SCALE, interval: 50 });
    const uri = await until(() => /listening on (http:\/\/127\.0\.0\.1:\d+\/[^/\s]+\/)/.exec(out)?.[1]);
    let app: string | undefined;
    const w = createSessionWatcher({
      record: () => [],
      update: () => undefined,
      setWarnings: () => undefined,
      proxySaw: (q) => proxy.getExchanges().some((x) => matchesProxyExchange(proxy.asAppSent(x), q)),
      log: () => undefined,
      nativeClients: () => 'profile',
      backgroundIsolates: () => 'warn',
      appErrors: () => false,
      webSocket: Ws,
      onApp: (_id, a) => void (app = a),
    });
    const why = createNoTraffic({
      ide: 'vscode',
      knowsAll: true,
      settings: () => ({ enabled: true, webEnabled: true }),
      launches: () => [],
      proxy: { running: true, port: proxy.port, lan: undefined, warnings: [], getExchanges: () => proxy.getExchanges(), asAppSent: (e) => proxy.asAppSent(e), on: proxy.on.bind(proxy) },
      appOf: () => app,
      httpRequests: (id, saw) => w.httpRequests(id, saw),
      reverseState: async () => undefined,
      actions: {},
      log: () => undefined,
    });
    try {
      why.sessionStarted(name, { program, device: 'macos', deviceId: 'macos', host: 'localhost', port: proxy.port });
      await w.attach({ sessionId: name, vmServiceUri: uri });
      await until(() => app);
      await test({ proxy, ask: () => why.explain('command'), go: () => fs.writeFileSync(flag, ''), until });
    } finally {
      w.dispose();
      killTree(child);
    }
  }
  const names = (a: NoTrafficAnswer[]) => a.map((x) => `${x.reason}${x.certain ? '' : '?'}`);

  it.concurrent('one that has not sent anything: said for sure, once its list was kept for a while', async () => {
    await run('idle', async ({ ask }) => {
      expect(names(await ask()).filter((n) => n.startsWith('bypass'))).toEqual([]);
      let last: NoTrafficAnswer[] = [];
      await vi.waitFor(async () => expect((last = await ask())[0]).toMatchObject({ reason: 'nothing-sent', certain: true }), { timeout: 30_000 * TIME_SCALE, interval: 500 });
      expect(names(last)).toEqual(['nothing-sent']);
    });
  }, 90_000 * TIME_SCALE);

  it.concurrent.each([['around', 'this app to localhost go'], ['zone', 'this app go']] as const)('one that goes around the proxy (%s): said for sure, with the name of the server and nothing else of the address', async (name, words) => {
    await run(name, async ({ proxy, ask, go, until }) => {
      expect(names(await ask()).filter((n) => n.startsWith('bypass'))).toEqual([]);
      go();
      await until(() => asked.some((u) => u.includes(`/${name}`)));
      const answers = await vi.waitFor(async () => {
        const a = await ask();
        expect(names(a)).toEqual(['bypass']);
        return a;
      }, { timeout: 15_000 * TIME_SCALE, interval: 250 });
      expect(answers[0].text).toContain(words);
      expect(JSON.stringify(answers)).not.toMatch(/s3cret|token|\/around|\/zone|127\.0\.0\.1/);
      expect(proxy.getExchanges().some((e) => e.url.includes(`/${name}`))).toBe(false); // it really went around
    });
  }, 90_000 * TIME_SCALE);

  it.concurrent('REVIEW-20: an address with a password, and a request that was changed at a breakpoint, do not go around the proxy', async () => {
    await run('changed', async ({ proxy, ask, go, until }) => {
      await ask();
      proxy.setRules([
        { id: 'stop', enabled: true, match: { url: '*/edit*' }, action: { kind: 'breakpoint', phase: 'request' } },
        { id: 'me', enabled: true, match: { url: 'http://app.example/*' }, action: { kind: 'mock', status: 200, body: '{}' } },
      ]);
      go();
      const held = await until(() => proxy.getExchanges().find((e) => e.state === 'paused-request'));
      expect(proxy.getExchanges().map((e) => [e.url, e.status])).toContainEqual(['http://app.example/basic', 200]);
      proxy.resume(held.id, { url: held.url.replace('page=1', 'page=2').replace('http://app.example', `http://127.0.0.1:${(server.address() as AddressInfo).port}`) });
      await until(() => proxy.getExchanges().some((e) => e.url.endsWith('/edit?page=2') && e.state === 'completed'));
      const a = names(await ask());
      expect(a.filter((n) => /^(bypass|nothing-sent)/.test(n))).toEqual([]);
    });
  }, 90_000 * TIME_SCALE);

  it.concurrent('one whose requests arrive: neither', async () => {
    await run('through', async ({ proxy, ask, go, until }) => {
      await ask();
      go();
      await until(() => proxy.getExchanges().some((e) => e.url.includes('/through') && e.status === 200));
      const a = names(await ask());
      expect(a.filter((n) => /^(bypass|nothing-sent)/.test(n))).toEqual([]);
    });
  }, 90_000 * TIME_SCALE);
});
