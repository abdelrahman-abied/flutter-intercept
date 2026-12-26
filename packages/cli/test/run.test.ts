import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { PassThrough } from 'stream';
import * as tls from 'tls';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { lanIPv4Addresses } from '@flutter-intercept/proxy';
import { flutterExecutable, flutterTestArgs, networkProfileFor, runCli, SetupError, stripOwnDefines, type ChildLike, type RunDeps } from '../src/run';
import { ReportFile } from '../src/reportFile';
import type { CliOptions } from '../src/types';

let server: http.Server;
let origin: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: req.url, ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-cli-run-')));
  fs.writeFileSync(path.join(dir, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  integration_test:\n    sdk: flutter\n');
  fs.mkdirSync(path.join(dir, 'integration_test'));
  fs.writeFileSync(path.join(dir, 'integration_test', 'app_test.dart'), 'void main() {}\n');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** GET `url` through the proxy at host:port (absolute-form request, like dart:io with PROXY host:port). */
function viaProxy(proxy: string, url: string): Promise<number> {
  const [host, port] = proxy.split(':');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: host === 'localhost' ? '127.0.0.1' : host, port: Number(port), path: url, headers: { host: new URL(url).host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

interface Fake {
  deps: RunDeps;
  exitHooks: (() => void)[];
  calls: { cmd: string; args: string[]; cwd: string; readOutput: boolean }[];
  logs: string[];
  out: string[];
  signals: EventEmitter;
}

function fake(behaviour: (args: string[], child: FakeChild) => void, devices = [{ id: 'macos', targetPlatform: 'darwin' }]): Fake {
  const calls: Fake['calls'] = [];
  const logs: string[] = [];
  const out: string[] = [];
  const signals = new EventEmitter();
  const exitHooks: (() => void)[] = [];
  return {
    exitHooks,
    calls,
    logs,
    out,
    signals,
    deps: {
      cwd: dir,
      env: {},
      log: (m) => logs.push(m),
      out: (m) => out.push(m),
      version: 'test',
      listDevices: async () => devices,
      spawn: (cmd, args, cwd, readOutput) => {
        calls.push({ cmd, args, cwd, readOutput });
        const c = new FakeChild();
        setImmediate(() => behaviour(args, c));
        return c;
      },
      signals: signals as unknown as RunDeps['signals'],
      killGraceMs: { forward: 10, kill: 50 },
      onExit: (fn) => {
        exitHooks.push(fn);
        return () => exitHooks.splice(exitHooks.indexOf(fn), 1);
      },
    },
  };
}

class FakeChild extends EventEmitter implements ChildLike {
  exitCode: number | null = null;
  killed: string[] = [];
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null) return;
    this.exitCode = code ?? 1;
    this.emit('exit', code, signal);
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed.push(signal);
    setImmediate(() => this.exit(null, signal));
    return true;
  }
}

const proxyOf = (args: string[]) => args.find((a) => a.startsWith('--dart-define=FLUTTER_INTERCEPT_PROXY='))!.split('=')[2];
const base = (o: Partial<CliOptions> = {}): CliOptions => ({ command: 'test', targets: [], flutterArgs: [], device: 'macos', ...o });

describe('runCli (fake flutter)', () => {
  it('runs flutter test on the wrapper with the device define, applies rules, writes outputs, checks assertions', async () => {
    fs.mkdirSync(path.join(dir, '.vscode'));
    fs.writeFileSync(
      path.join(dir, '.vscode', 'flutter-intercept.json'),
      JSON.stringify({ version: 1, rules: [{ id: 'm', name: 'Mock', match: { url: 'http://mocked.test/*' }, action: { kind: 'mock', status: 201, body: '{"mocked":true}' } }] }),
    );
    fs.writeFileSync(
      path.join(dir, 'expect.json'),
      JSON.stringify([
        { name: 'real', url: `${origin}/users/*`, expect: { status: 200, json: [{ path: '$.ok', equals: true }] } },
        { name: 'mocked', url: 'http://mocked.test/*', expect: { status: 201 } },
      ]),
    );
    let wrapperSeen = false;
    const f = fake(async (args, child) => {
      wrapperSeen = fs.existsSync(path.join(dir, args[1]));
      const proxy = proxyOf(args);
      await viaProxy(proxy, `${origin}/users/1`);
      await viaProxy(proxy, 'http://mocked.test/a');
      child.exit(0);
    });
    const r = await runCli(base({ har: 'out/run.har', junit: 'out/junit.xml', assert: 'expect.json', record: 'out/rec.json', flutterArgs: ['--flavor', 'dev', '--dart-define=FLUTTER_INTERCEPT_PROXY=evil:1'] }), f.deps);
    expect(r).toEqual({
      exitCode: 0,
      exchanges: 2,
      assertions: { passed: 2, failed: 0 },
      outputs: { har: path.join(dir, 'out/run.har'), record: path.join(dir, 'out/rec.json'), junit: path.join(dir, 'out/junit.xml') },
    });
    const { cmd, args, cwd } = f.calls[0];
    expect(cmd).toBe(flutterExecutable({}, {})); // flutter.bat on Windows
    expect(cwd).toBe(dir);
    expect(args.slice(0, 4)).toEqual(['test', path.join('integration_test', '.flutter_intercept', 'entry_integration_test__app_test_fi.dart'), '-d', 'macos']);
    expect(args).toContain('--flavor');
    expect(args.filter((a) => a.includes('FLUTTER_INTERCEPT_PROXY'))).toEqual([expect.stringMatching(/^--dart-define=FLUTTER_INTERCEPT_PROXY=localhost:\d+$/)]);
    expect(args.some((a) => /^--dart-define=FLUTTER_INTERCEPT_ENTRY_SHA=[0-9a-f]{12}$/.test(a))).toBe(true);
    expect(f.logs.some((l) => l.startsWith('ignored --dart-define=FLUTTER_INTERCEPT_PROXY=evil:1'))).toBe(true);
    expect(wrapperSeen).toBe(true);
    expect(fs.existsSync(path.join(dir, 'integration_test', '.flutter_intercept'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.dart_tool', 'flutter_intercept', 'entry_integration_test__app_test.dart'))).toBe(true);
    const har = JSON.parse(fs.readFileSync(path.join(dir, 'out/run.har'), 'utf8'));
    expect(har.log.entries).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 'out/junit.xml'), 'utf8')).toContain('tests="2" failures="0"');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'out/rec.json'), 'utf8')).entries).toHaveLength(2);
    expect(f.out.join('\n')).toMatch(/2 request\(s\), 2 route\(s\), 1 answered by rules/);
    expect(f.out.join('\n')).toMatch(/2\/2 assertion\(s\) passed/);
  });

  it('exit code: flutter failure wins, then failed assertions', async () => {
    fs.writeFileSync(path.join(dir, 'expect.json'), JSON.stringify([{ url: 'http://never.test/*', expect: {} }]));
    const failing = fake((_a, c) => c.exit(3));
    expect((await runCli(base({ assert: 'expect.json' }), failing.deps)).exitCode).toBe(3);
    const passing = fake((_a, c) => c.exit(0));
    const r = await runCli(base({ assert: 'expect.json' }), passing.deps);
    expect(r.exitCode).toBe(1);
    expect(r.assertions).toEqual({ passed: 0, failed: 1 });
  });

  it('maps the Android emulator to 10.0.2.2 and refuses web devices before starting anything', async () => {
    const f = fake((_a, c) => c.exit(0));
    await runCli(base({ device: 'emulator-5554' }), f.deps);
    expect(proxyOf(f.calls[0].args)).toMatch(/^10\.0\.2\.2:\d+$/);
    const web = fake((_a, c) => c.exit(0), [{ id: 'chrome', targetPlatform: 'web-javascript' }]);
    await expect(runCli(base({ device: 'chrome' }), web.deps)).rejects.toThrow(/web device/);
    expect(web.calls).toHaveLength(0);
  });

  it('stops flutter and cleans up on SIGTERM', async () => {
    let child: FakeChild | undefined;
    const f = fake((_a, c) => {
      child = c;
      f.signals.emit('SIGTERM');
    });
    const r = await runCli(base(), f.deps);
    expect(r.exitCode).toBe(143);
    expect(child!.killed).toEqual(['SIGTERM']);
    expect(fs.existsSync(path.join(dir, 'integration_test', '.flutter_intercept'))).toBe(false);
    expect(f.signals.listenerCount('SIGTERM')).toBe(0);
    expect(f.signals.listenerCount('SIGINT')).toBe(0);
  });

  it('SIGHUP stops like SIGTERM (flutter gets SIGTERM), exit 129 (REVIEW-7 #13)', async () => {
    let child: FakeChild | undefined;
    const f = fake((_a, c) => {
      child = c;
      f.signals.emit('SIGHUP');
    });
    const r = await runCli(base(), f.deps);
    expect(r.exitCode).toBe(129);
    expect(child!.killed).toEqual(['SIGTERM']);
    expect(f.signals.listenerCount('SIGHUP')).toBe(0);
  });

  it('the exit hook removes the wrappers and the temp CA if the process ends mid-run, and is removed after a normal end', async () => {
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('flutter-intercept-run-')));
    let seen: { wrapper: boolean; tmp: string[] } | undefined;
    const f = fake((_a, c) => {
      const created = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('flutter-intercept-run-') && !before.has(n));
      expect(f.exitHooks).toHaveLength(1);
      f.exitHooks[0](); // what process.on('exit') would run
      seen = {
        wrapper: fs.existsSync(path.join(dir, 'integration_test', '.flutter_intercept')),
        tmp: created.filter((n) => fs.existsSync(path.join(os.tmpdir(), n))),
      };
      c.exit(0);
    });
    await runCli(base(), f.deps);
    expect(seen).toEqual({ wrapper: false, tmp: [] });
    expect(f.exitHooks).toHaveLength(0);
  });

  it('never prints user dart-define values (REVIEW-7 #10)', async () => {
    const f = fake((_a, c) => c.exit(0));
    await runCli(base({ flutterArgs: ['--dart-define=API_KEY=s3cret-value', '--dart-define', 'OTHER=hidden-too'] }), f.deps);
    expect(f.calls[0].args).toContain('--dart-define=API_KEY=s3cret-value');
    const printed = [...f.logs, ...f.out].join('\n');
    expect(printed).not.toContain('s3cret-value');
    expect(printed).not.toContain('hidden-too');
    expect(printed).toContain('--dart-define=API_KEY=***');
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'main.dart'), 'void main() {}\n');
    const g = fake(() => undefined);
    const p = runCli({ command: 'run', targets: [], flutterArgs: ['--dart-define=API_KEY=s3cret-value'] }, g.deps);
    await new Promise((r) => setTimeout(r, 300));
    g.signals.emit('SIGINT');
    await p;
    expect([...g.logs, ...g.out].join('\n')).not.toContain('s3cret-value');
  });

  it('run: prints the flutter command and waits for Ctrl-C', async () => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'main.dart'), 'void main() {}\n');
    const f = fake(() => undefined);
    const p = runCli({ command: 'run', targets: [], flutterArgs: [] }, f.deps);
    await new Promise((r) => setTimeout(r, 300));
    const line = f.out.find((l) => l.startsWith('--dart-define='))!;
    expect(line).toMatch(/^--dart-define=FLUTTER_INTERCEPT_PROXY=localhost:\d+$/);
    expect(await viaProxy(line.split('=')[2], `${origin}/x`)).toBe(200);
    f.signals.emit('SIGINT');
    const r = await p;
    expect(r.exitCode).toBe(0);
    expect(r.exchanges).toBe(1);
    expect(f.calls).toHaveLength(0);
    expect(f.out.join('\n')).toContain('flutter run -t .dart_tool/flutter_intercept/entry_lib__main.dart');
  });

  it('setup errors come before the build', async () => {
    fs.writeFileSync(path.join(dir, 'bad.json'), '[{"url": 1}]');
    const f = fake((_a, c) => c.exit(0));
    await expect(runCli(base({ assert: 'bad.json' }), f.deps)).rejects.toBeInstanceOf(SetupError);
    await expect(runCli(base({ replay: 'nothing-saved' }), f.deps)).rejects.toThrow(/recording "nothing-saved" not found/);
    await expect(runCli(base({ targets: ['integration_test/missing_test.dart'] }), f.deps)).rejects.toThrow(/not found/);
    await expect(runCli(base({ project: os.tmpdir() }), f.deps)).rejects.toThrow(/no pubspec\.yaml/);
    expect(f.calls).toHaveLength(0);
  });

  it('mocks from a Postman collection + environment: example answers, no-example gets 501, shared rules win, and --collection-unmatched fail blocks unknown paths', async () => {
    const fixtures = path.resolve(__dirname, '..', '..', 'extension', 'test', 'fixtures', 'collections');
    const collectionFile = path.join(fixtures, 'shop.postman_collection.json');
    const envFile = path.join(fixtures, 'shop.postman_environment.json');

    /** HTTPS request through the proxy via CONNECT + TLS (rejectUnauthorized: false for the run's temp CA). */
    const httpsViaProxy = (
      proxy: string,
      method: string,
      url: string,
    ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> => {
      const [proxyHost, proxyPort] = proxy.split(':');
      const u = new URL(url);
      const targetPort = Number(u.port) || 443;
      return new Promise((resolve, reject) => {
        const connect = http.request({
          host: proxyHost === 'localhost' ? '127.0.0.1' : proxyHost,
          port: Number(proxyPort),
          method: 'CONNECT',
          path: `${u.hostname}:${targetPort}`,
        });
        connect.on('connect', (res, socket) => {
          if (res.statusCode !== 200) {
            socket.destroy();
            return reject(new Error(`CONNECT failed: ${res.statusCode}`));
          }
          const tlsSocket = tls.connect({ socket, servername: u.hostname, rejectUnauthorized: false }, () => {
            const req = http.request(
              {
                method,
                host: u.hostname,
                port: targetPort,
                path: `${u.pathname}${u.search}`,
                createConnection: () => tlsSocket,
                headers: { host: u.host, connection: 'close' },
              },
              (r) => {
                const chunks: Buffer[] = [];
                r.on('data', (c: Buffer) => chunks.push(c));
                r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: Buffer.concat(chunks).toString('utf8') }));
                r.on('error', reject);
              },
            );
            req.on('error', reject);
            req.end();
          });
          tlsSocket.on('error', reject);
        });
        connect.on('error', reject);
        connect.end();
      });
    };

    // Shared rule on /users/me must override the collection's own /users/me example.
    fs.mkdirSync(path.join(dir, '.vscode'));
    fs.writeFileSync(
      path.join(dir, '.vscode', 'flutter-intercept.json'),
      JSON.stringify({
        version: 1,
        rules: [{ id: 'override-me', name: 'Override Me', match: { url: 'https://api.shop.example/users/me' }, action: { kind: 'mock', status: 202, body: '{"override":true}' } }],
      }),
    );

    // Unresolved analyticsHost with --collection-unmatched fail → usage/setup error (exit code 2), flutter never runs.
    const unresolvedFail = fake((_a, c) => c.exit(0));
    await expect(
      runCli(base({ collections: [collectionFile], collectionEnv: envFile, collectionUnmatched: 'fail' }), unresolvedFail.deps),
    ).rejects.toThrow(/unresolved URL variable\(s\).*analyticsHost/);
    expect(unresolvedFail.calls).toHaveLength(0);

    // With analyticsHost provided and --collection-unmatched fail:
    //  - GET /users/42 answered from the collection example (200)
    //  - GET /users/me answered by the shared rule (202, ahead of the collection)
    //  - POST /auth/refresh (no saved example) answered 501 with x-flutter-intercept: no-example
    //  - GET /unknown-path blocked (connection reset) by unmatched=fail
    let got: {
      user?: { status: number; body: string };
      overrideMe?: { status: number; body: string };
      noExample?: { status: number; header: string | string[] | undefined; body: string };
      unknownBlocked?: boolean;
    } = {};

    const f = fake(async (args, child) => {
      const proxy = proxyOf(args);
      const user = await httpsViaProxy(proxy, 'GET', 'https://api.shop.example/users/42');
      const overrideMe = await httpsViaProxy(proxy, 'GET', 'https://api.shop.example/users/me');
      const noExample = await httpsViaProxy(proxy, 'POST', 'https://api.shop.example/auth/refresh');
      let unknownBlocked = false;
      try {
        await httpsViaProxy(proxy, 'GET', 'https://api.shop.example/unknown-path');
      } catch {
        unknownBlocked = true;
      }
      got = {
        user: { status: user.status, body: user.body },
        overrideMe: { status: overrideMe.status, body: overrideMe.body },
        noExample: { status: noExample.status, header: noExample.headers['x-flutter-intercept'], body: noExample.body },
        unknownBlocked,
      };
      child.exit(0);
    });

    const r = await runCli(
      base({
        collections: [collectionFile],
        collectionEnv: envFile,
        collectionVars: { analyticsHost: 'https://stats.shop.example' },
        collectionUnmatched: 'fail',
      }),
      f.deps,
    );

    expect(r.exitCode).toBe(0);
    expect(got.user).toEqual({ status: 200, body: '{"id":42,"name":"Lina"}' });
    expect(got.overrideMe).toEqual({ status: 202, body: '{"override":true}' });
    expect(got.noExample?.status).toBe(501);
    expect(got.noExample?.header).toBe('no-example');
    expect(JSON.parse(got.noExample?.body ?? '{}')).toMatchObject({ error: 'no_example' });
    expect(got.unknownBlocked).toBe(true);
    expect(f.logs.some((l) => l.startsWith('rules: collection "Shop API"'))).toBe(true);
    expect(f.logs.join('\n')).not.toContain('env-token-must-never-leave-the-host');
  });
});

/** HTTPS through the proxy (CONNECT + TLS, the run's temp CA not checked), with an optional JSON body and headers. */
function httpsJsonViaProxy(
  proxy: string,
  method: string,
  url: string,
  json?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const [proxyHost, proxyPort] = proxy.split(':');
  const u = new URL(url);
  const targetPort = Number(u.port) || 443;
  const payload = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return new Promise((resolve, reject) => {
    const connect = http.request({ host: proxyHost === 'localhost' ? '127.0.0.1' : proxyHost, port: Number(proxyPort), method: 'CONNECT', path: `${u.hostname}:${targetPort}` });
    connect.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`CONNECT failed: ${res.statusCode}`));
      }
      const tlsSocket = tls.connect({ socket, servername: u.hostname, rejectUnauthorized: false }, () => {
        const headers: Record<string, string | number> = { host: u.host, connection: 'close', ...extraHeaders };
        if (payload) Object.assign(headers, { 'content-type': 'application/json', 'content-length': payload.length });
        const req = http.request({ method, host: u.hostname, port: targetPort, path: `${u.pathname}${u.search}`, createConnection: () => tlsSocket, headers }, (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          r.on('error', reject);
        });
        req.on('error', reject);
        req.end(payload);
      });
      tlsSocket.on('error', reject);
    });
    connect.on('error', reject);
    connect.end();
  });
}

describe('runCli: stateful mocks (CONTRACTS §22.11)', () => {
  const todo = path.join(__dirname, 'fixtures', 'todo.openapi.json');

  it('POST then GET through the proxy: the created record is listed, and the summary prints the final count', async () => {
    let got: { created?: { status: number; body: string }; list?: { status: number; body: string } } = {};
    const f = fake(async (args, child) => {
      const proxy = proxyOf(args);
      const created = await httpsJsonViaProxy(proxy, 'POST', 'https://api.todo.example/todos', { title: 'Walk the dog' });
      const list = await httpsJsonViaProxy(proxy, 'GET', 'https://api.todo.example/todos');
      got = { created, list };
      child.exit(0);
    });
    const r = await runCli(base({ collections: [todo] }), f.deps);
    expect(r.exitCode).toBe(0);
    expect(got.created?.status).toBe(201);
    expect(JSON.parse(got.created!.body)).toEqual({ id: 2, title: 'Walk the dog', done: false });
    expect(got.list?.status).toBe(200);
    expect(JSON.parse(got.list!.body)).toEqual([
      { id: 1, title: 'Buy milk', done: false },
      { id: 2, title: 'Walk the dog', done: false },
    ]);
    expect(f.logs).toContain('store: "Todo API" remembers todos');
    expect(f.out).toContain('store todos: 2 records (1 created)');
    expect(r.stores).toEqual([{ collection: 'todo-api', resource: 'todos', records: 2, created: 1, updated: 0, deleted: 0 }]);
  });

  it('--no-collection-store answers the examples (0.15): the list never changes', async () => {
    let list: unknown;
    const f = fake(async (args, child) => {
      const proxy = proxyOf(args);
      await httpsJsonViaProxy(proxy, 'POST', 'https://api.todo.example/todos', { title: 'Walk the dog' });
      list = JSON.parse((await httpsJsonViaProxy(proxy, 'GET', 'https://api.todo.example/todos')).body);
      child.exit(0);
    });
    const r = await runCli(base({ collections: [todo], collectionStore: false }), f.deps);
    expect(r.exitCode).toBe(0);
    expect(list).toEqual([{ id: 1, title: 'Buy milk', done: false }]);
    expect(r.stores).toBeUndefined();
    expect(f.out.some((l) => l.startsWith('store '))).toBe(false);
  });

  it('--collection-snapshot that is not found is a setup error before flutter runs', async () => {
    const f = fake((_a, c) => c.exit(0));
    await expect(runCli(base({ collections: [todo], collectionSnapshot: 'missing' }), f.deps)).rejects.toBeInstanceOf(SetupError);
    expect(f.calls).toHaveLength(0);
  });
});

describe('runCli: part 3 pipeline (sign-in, seeded dynamic values) & --record-collection (CONTRACTS §23.6, §24)', () => {
  const shopFixtures = path.resolve(__dirname, '..', '..', 'extension', 'test', 'fixtures', 'collections');

  it('sign-in simulation through the real proxy: login → token → protected GET 200 → GET without token 401 → TTL expiry', async () => {
    const col = path.join(shopFixtures, 'shop.postman_collection.json');
    const envFile = path.join(shopFixtures, 'shop.postman_environment.json');
    let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
    let got: {
      unauth?: number;
      login?: { status: number; token?: string };
      authed?: { status: number; body: unknown };
      expired?: number;
    } = {};

    const f = fake(async (args, child) => {
      const proxy = proxyOf(args);
      const unauth = await httpsJsonViaProxy(proxy, 'GET', 'https://api.shop.example/users/me');
      const loginRes = await httpsJsonViaProxy(proxy, 'POST', 'https://api.shop.example/auth/login', { email: 'sara@example.com', password: 'any' });
      const loginJson = JSON.parse(loginRes.body) as { token?: string };
      const authed = await httpsJsonViaProxy(proxy, 'GET', 'https://api.shop.example/users/me', undefined, { authorization: `Bearer ${loginJson.token}` });
      // Advance clock past TTL (60s) → token expires → 401.
      clock += 61_000;
      const expired = await httpsJsonViaProxy(proxy, 'GET', 'https://api.shop.example/users/me', undefined, { authorization: `Bearer ${loginJson.token}` });
      got = {
        unauth: unauth.status,
        login: { status: loginRes.status, token: loginJson.token },
        authed: { status: authed.status, body: JSON.parse(authed.body) },
        expired: expired.status,
      };
      child.exit(0);
    });
    f.deps.now = () => clock;

    const r = await runCli(base({ collections: [col], collectionEnv: envFile, collectionAuth: true, collectionAuthTtl: 60 }), f.deps);
    expect(r.exitCode).toBe(0);
    expect(got.unauth).toBe(401);
    expect(got.login?.status).toBe(200);
    expect(got.login?.token).toMatch(/^fi\./);
    expect(got.authed).toEqual({ status: 200, body: { id: 1, name: 'Sara' } });
    expect(got.expired).toBe(401);
    expect(f.out).toContain('collection "Shop API": sign-in: 1 session');
    expect(r.auth).toEqual([{ collection: 'shop-api', sessions: 1 }]);
  });

  it('--collection-auth without a login request is a setup error before flutter runs', async () => {
    const todo = path.join(__dirname, 'fixtures', 'todo.openapi.json');
    const f = fake((_a, c) => c.exit(0));
    await expect(runCli(base({ collections: [todo], collectionAuth: true }), f.deps)).rejects.toBeInstanceOf(SetupError);
    expect(f.calls).toHaveLength(0);
  });

  it('seeded dynamic values are identical across two runs with the same seed and differ with another seed', async () => {
    const dynFile = path.join(dir, 'dyn.postman_collection.json');
    fs.writeFileSync(
      dynFile,
      JSON.stringify({
        info: { name: 'Dyn API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: [
          {
            name: 'Ticket',
            request: { method: 'GET', url: 'https://dyn.example/ticket' },
            response: [
              {
                name: 'OK',
                code: 200,
                header: [{ key: 'Content-Type', value: 'application/json' }],
                body: '{"id":"{{$guid}}","n":{{$randomInt}},"email":"{{$randomEmail}}"}',
              },
            ],
          },
        ],
      }),
    );

    const runWith = async (opts: Partial<CliOptions>) => {
      const bodies: string[] = [];
      const f = fake(async (args, child) => {
        const proxy = proxyOf(args);
        bodies.push((await httpsJsonViaProxy(proxy, 'GET', 'https://dyn.example/ticket')).body);
        bodies.push((await httpsJsonViaProxy(proxy, 'GET', 'https://dyn.example/ticket')).body);
        child.exit(0);
      });
      const r = await runCli(base({ collections: [dynFile], ...opts }), f.deps);
      expect(r.exitCode).toBe(0);
      return bodies.map((b) => JSON.parse(b) as { id: string; n: number; email: string });
    };

    const run1 = await runWith({ collectionSeed: 77 });
    const run2 = await runWith({ collectionSeed: 77 });
    const run3 = await runWith({ collectionSeed: 88 });
    const fixed = await runWith({ collectionDynamic: 'fixed' });

    expect(run1).toEqual(run2);
    expect(run1[0].id).not.toBe(run1[1].id);
    expect(run1[0].id).not.toBe(run3[0].id);
    expect(fixed[0]).toEqual(fixed[1]);
    expect(fixed[0].email).toBe('user@example.com');
  });

  it('--record-collection writes a sanitised collection without planted secrets, parses back and never overwrites (CONTRACTS §23.1, §23.6)', async () => {
    const plantedJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwbGFudGVkLXVzZXItOTkiLCJleHAiOjE5MDAwMDAwMDB9.realSignatureBytes1234567890';
    const planted = [
      plantedJwt,
      'super-secret-password-999',
      'sk_live_plantedKey123',
      'alice.real@corp-private.test',
      '+44-7700-900123',
      '742 Evergreen Terrace',
      '24.7136',
      'planted-cookie-val-xyz',
      'planted-s3-sig-abcdef123456',
    ];
    const secretServer = http.createServer((req, res) => {
      if (req.url === '/api/profile') {
        res.setHeader('content-type', 'application/json');
        res.setHeader('set-cookie', 'sid=planted-cookie-val-xyz; HttpOnly');
        res.end(
          JSON.stringify({
            id: 1,
            name: 'Alice',
            email: 'alice.real@corp-private.test',
            phone: '+44-7700-900123',
            streetAddress: '742 Evergreen Terrace',
            lat: 24.7136,
            password: 'super-secret-password-999',
            accessToken: plantedJwt,
            avatarUrl: 'https://cdn.example/a.png?X-Amz-Signature=planted-s3-sig-abcdef123456',
          }),
        );
        return;
      }
      res.statusCode = 302;
      res.setHeader('location', '/api/profile');
      res.end();
    });
    await new Promise<void>((r) => secretServer.listen(0, '127.0.0.1', () => r()));
    const srvOrigin = `http://127.0.0.1:${(secretServer.address() as AddressInfo).port}`;

    try {
      const hitOnce = () =>
        fake(async (args, child) => {
          const proxy = proxyOf(args);
          const [host, port] = proxy.split(':');
          const reqOne = (p: string) =>
            new Promise<void>((resolve, reject) => {
              const req = http.request(
                {
                  host: host === 'localhost' ? '127.0.0.1' : host,
                  port: Number(port),
                  path: `${srvOrigin}${p}`,
                  headers: {
                    host: new URL(srvOrigin).host,
                    authorization: `Bearer ${plantedJwt}`,
                    'x-api-key': 'sk_live_plantedKey123',
                  },
                },
                (res) => {
                  res.resume();
                  res.on('end', resolve);
                },
              );
              req.on('error', reject);
              req.end();
            });
          await reqOne('/api/profile');
          await reqOne('/redirect');
          child.exit(0);
        });

      const f1 = hitOnce();
      const r1 = await runCli(base({ recordCollection: 'My App' }), f1.deps);
      expect(r1.exitCode).toBe(0);
      const out1 = r1.outputs.collection!;
      expect(out1).toBe(path.join(dir, '.vscode', 'flutter-intercept', 'collections', 'my-app.json'));
      const text1 = fs.readFileSync(out1, 'utf8');

      for (const secret of planted) expect(text1).not.toContain(secret);
      expect(f1.logs.some((l) => l.includes('1 endpoint, 1 example') && l.includes(out1))).toBe(true);
      expect(f1.logs.some((l) => l.startsWith('collection skipped:'))).toBe(true);
      expect(f1.logs.some((l) => l.startsWith('collection removed:'))).toBe(true);

      // Parses back cleanly as a Postman collection through loadCollections.
      const { loadCollections } = await import('../src/collections');
      const reloaded = await loadCollections({ files: [out1], cwd: dir });
      expect(reloaded.collections).toHaveLength(1);
      expect(reloaded.collections[0]).toMatchObject({ name: 'My App', format: 'postman', endpoints: 1, mocked: 1 });

      // A second run with the same name never overwrites: writes my-app-2.json.
      const f2 = hitOnce();
      const r2 = await runCli(base({ recordCollection: 'My App' }), f2.deps);
      expect(r2.outputs.collection).toBe(path.join(dir, '.vscode', 'flutter-intercept', 'collections', 'my-app-2.json'));
      expect(fs.existsSync(out1)).toBe(true);
      expect(fs.existsSync(r2.outputs.collection!)).toBe(true);
    } finally {
      await new Promise<void>((r) => secretServer.close(() => r()));
    }
  });
});

describe('runCli: app errors (CONTRACTS §27.6)', () => {
  /** What flutter writes: the wrapper's test, whose app reads `$.path` (a string) of the answer as an int. */
  const LINE = "    final n = body['path'] as int;";
  const BLOCK = Buffer.from(
    [
      '00:00 +0: loads',
      `══╡ EXCEPTION CAUGHT BY FLUTTER TEST FRAMEWORK ╞${'═'.repeat(52)}`,
      'The following _TypeError was thrown running a test:',
      "type 'String' is not a subtype of type 'int' in type cast",
      '',
      'When the exception was thrown, this was the stack:',
      '#0      Api.load (package:app/api.dart:3:28)',
      '<asynchronous suspension>',
      '',
      '═'.repeat(100),
      '00:01 +0 -1: loads [E]',
      '  Test failed. See exception logs above.',
      '',
    ].join('\n'),
  );

  /** A flutter with `code` whose app asks for /users/1 and then has the error. */
  function failing(code: number, opts: { keepOpen?: boolean; output?: Buffer } = {}) {
    const passedOn = { stdout: new PassThrough(), stderr: new PassThrough() };
    const got = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    passedOn.stdout.on('data', (c: Buffer) => got.stdout.push(c));
    passedOn.stderr.on('data', (c: Buffer) => got.stderr.push(c));
    const pipes: PassThrough[] = [];
    const f = fake(async (args, child) => {
      await viaProxy(proxyOf(args), `${origin}/users/1?token=s3cret-in-url`);
      const c = child as FakeChild & { stdout?: PassThrough; stderr?: PassThrough };
      const out = opts.output ?? BLOCK;
      for (let i = 0; i < out.length; i += 101) c.stdout?.write(out.subarray(i, i + 101));
      c.stderr?.write('from stderr\n');
      if (!opts.keepOpen) {
        c.stdout?.end();
        c.stderr?.end();
      }
      child.exit(code);
    });
    const spawn = f.deps.spawn;
    f.deps.spawn = (cmd, args, cwd, readOutput) => {
      const c = spawn(cmd, args, cwd, readOutput);
      if (!readOutput) return c;
      const [stdout, stderr] = [new PassThrough(), new PassThrough()];
      pipes.push(stdout, stderr);
      return Object.assign(c, { stdout, stderr });
    };
    f.deps.passOn = passedOn;
    return { ...f, pipes, got: () => ({ stdout: Buffer.concat(got.stdout), stderr: Buffer.concat(got.stderr) }) };
  }

  beforeEach(() => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'api.dart'), `class Api {\n  static load() async {\n${LINE}\n  }\n}\n`);
    fs.mkdirSync(path.join(dir, '.dart_tool'));
    fs.writeFileSync(path.join(dir, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: [{ name: 'app', rootUri: '../', packageUri: 'lib/' }] }));
  });

  it('report (default): passes the output on unchanged, names the request, writes JUnit without assertions, keeps the exit code', async () => {
    const f = failing(0);
    const r = await runCli(base({ junit: 'out/j.xml' }), f.deps);
    expect(f.got()).toEqual({ stdout: BLOCK, stderr: Buffer.from('from stderr\n') });
    expect(f.calls[0].args.join(' ')).not.toContain('--file-reporter');
    expect(r.exitCode).toBe(0);
    expect(r.appErrors).toEqual([
      {
        source: 'unhandled', count: 1, message: "type 'String' is not a subtype of type 'int' in type cast", function: 'Api.load', location: 'package:app/api.dart:3:28',
        requests: [{ route: `GET ${origin}/users/1`, status: 200, state: 'completed', confidence: 'likely', why: 'path is of type String, the app expects int' }],
      },
    ]);
    const out = f.out.join('\n');
    expect(out).toContain(`APP ERRORS (1)\n1. type 'String' is not a subtype of type 'int' in type cast\n   at Api.load (package:app/api.dart:3:28), uncaught\n   likely cause: GET ${origin}/users/1 → 200: path is of type String`);
    expect(out).not.toContain('s3cret');
    const xml = fs.readFileSync(path.join(dir, 'out/j.xml'), 'utf8');
    expect(xml).toContain('<testsuite name="App errors" tests="1" failures="0"');
    expect(xml).toContain('<system-out>');
    expect(f.logs.some((l) => l.startsWith('JUnit: 1 app error(s) → '))).toBe(true);
  });

  it("fail: exit code 1 when flutter's tests pass, flutter's own code when they don't, 0 without errors", async () => {
    const f = failing(0);
    expect((await runCli(base({ appErrors: 'fail', junit: 'j.xml' }), f.deps)).exitCode).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'j.xml'), 'utf8')).toContain('<testsuite name="App errors" tests="1" failures="1"');
    expect((await runCli(base({ appErrors: 'fail' }), failing(3).deps)).exitCode).toBe(3);
    const clean = failing(0, { output: Buffer.from('00:00 +1: All tests passed!\n') });
    const r = await runCli(base({ appErrors: 'fail' }), clean.deps);
    expect([r.exitCode, r.appErrors]).toEqual([0, []]);
    expect(clean.out.join('\n')).toContain('No app errors.');
  });

  it("off: flutter keeps this process's output, and nothing is told about errors", async () => {
    const f = failing(0);
    const r = await runCli(base({ appErrors: 'off' }), f.deps);
    expect(f.calls.map((c) => c.readOutput)).toEqual([false]);
    expect(r).not.toHaveProperty('appErrors');
    expect(f.out.join('\n')).not.toMatch(/app errors/i);
  });

  describe('in a terminal', () => {
    /** The SDK `--flutter` is in; `old` has no --file-reporter. */
    function sdk(old = false): string {
      const commands = path.join(dir, 'sdk/packages/flutter_tools/lib/src/commands');
      fs.mkdirSync(commands, { recursive: true });
      fs.writeFileSync(path.join(commands, 'test.dart'), old ? '' : "addOption('file-reporter')");
      fs.mkdirSync(path.join(dir, 'sdk/bin'));
      fs.writeFileSync(path.join(dir, 'sdk/bin/flutter'), '');
      fs.writeFileSync(path.join(dir, 'sdk/bin/flutter.bat'), '');
      return path.join(dir, 'sdk/bin/flutter');
    }
    const reporters = (args: string[]) => args.flatMap((a, i) => (a.startsWith('--file-reporter') ? [args[i + 1]] : []));
    const NOT_READ = /^\nApp errors were not read: .*\. --app-errors report reads them from flutter's output \(without colors\)\.$/;

    const eventsOf = (block: Buffer, time: number) => block.toString('utf8').split('\n').map((message) => `${JSON.stringify({ testID: 3, message, type: 'print', time })}\n`).join('');

    /** Writes the block as the JSON reporter does, unless `during` does it. */
    function inTerminal(code = 0, during?: (file: string, child: FakeChild) => void) {
      const seen = { file: '', mode: 0, dir: 0 };
      const f = fake(async (args, child) => {
        await viaProxy(proxyOf(args), `${origin}/users/1?token=s3cret-in-url`);
        const file = reporters(args)[0]?.replace(/^json:/, '');
        if (file) {
          Object.assign(seen, { file, mode: fs.statSync(file).mode & 0o777, dir: fs.statSync(path.dirname(file)).mode & 0o777 });
          if (during) return during(file, child);
          fs.writeFileSync(file, `${JSON.stringify({ protocolVersion: '0.1.1', type: 'start', time: 0 })}\n${eventsOf(BLOCK, 900)}`);
        }
        child.exit(code);
      });
      f.deps.terminal = true;
      return { ...f, seen };
    }

    it('flutter keeps it, and the errors come from a file in the temp dir: the same as from its output', async () => {
      const flutter = sdk();
      const f = inTerminal();
      const r = await runCli(base({ flutter, appErrors: 'fail', junit: 'tty.xml', flutterArgs: ['--name', 'x'] }), f.deps);
      expect(f.calls[0].readOutput).toBe(false);
      expect(f.calls[0].args).toEqual(expect.arrayContaining(['--name', 'x', '--file-reporter', `json:${f.seen.file}`]));
      expect(path.basename(path.dirname(f.seen.file))).toMatch(/^flutter-intercept-run-/);
      if (process.platform !== 'win32') expect([f.seen.mode, f.seen.dir]).toEqual([0o600, 0o700]);
      expect(fs.existsSync(path.dirname(f.seen.file))).toBe(false);
      const piped = failing(0);
      const p = await runCli(base({ flutter, appErrors: 'fail', junit: 'pipe.xml' }), piped.deps);
      expect(r.appErrors).toHaveLength(1);
      expect(r.appErrors).toEqual(p.appErrors);
      expect([r.exitCode, p.exitCode]).toEqual([1, 1]);
      const errorsIn = (out: string[]) => out.find((l) => l.includes('APP ERRORS'));
      expect(errorsIn(f.out)).toBe(errorsIn(piped.out));
      const xml = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8').replace(/ time(stamp)?="[^"]*"/g, '');
      expect(xml('tty.xml')).toBe(xml('pipe.xml'));
    });

    it('nothing is left after Ctrl-C, nor when the process ends without cleaning up', async () => {
      const flutter = sdk();
      const f = inTerminal(0, (file) => {
        fs.writeFileSync(file, eventsOf(BLOCK, 900));
        f.signals.emit('SIGINT');
      });
      const r = await runCli(base({ flutter }), f.deps);
      expect([r.exitCode, r.appErrors?.length]).toEqual([130, 1]);
      expect(fs.existsSync(path.dirname(f.seen.file))).toBe(false);
      const g = inTerminal(0, (file, child) => {
        for (const hook of [...g.exitHooks]) hook();
        expect(fs.existsSync(path.dirname(file))).toBe(false);
        child.exit(0);
      });
      expect((await runCli(base({ flutter }), g.deps)).exitCode).toBe(0);
      expect(g.seen.file).not.toBe('');
    });

    it('an error that is read late is not blamed on a request that came after it', async () => {
      const started = Date.now();
      const f = inTerminal(0, async (file, child) => {
        const time = Date.now() - started;
        await new Promise((r) => setTimeout(r, 300));
        await viaProxy(proxyOf(f.calls[0].args), `${origin}/users/2`);
        fs.writeFileSync(file, `${eventsOf(BLOCK, time)}${JSON.stringify({ testID: 3, type: 'testDone', time: Date.now() - started })}\n`);
        child.exit(0);
      });
      const r = await runCli(base({ flutter: sdk() }), f.deps);
      expect(r.exchanges).toBe(2);
      expect(r.appErrors?.map((e) => e.requests.map((q) => q.route))).toEqual([[`GET ${origin}/users/1`]]);
    });

    it('stops reading when flutter can not be started', async () => {
      const stop = vi.spyOn(ReportFile.prototype, 'stop');
      const f = fake((_, child) => void child.emit('error', new Error('spawn EACCES')));
      f.deps.terminal = true;
      await expect(runCli(base({ flutter: sdk() }), f.deps)).rejects.toThrow('spawn EACCES');
      expect(stop).toHaveBeenCalled();
      stop.mockRestore();
    });

    it('where the file is not possible: by default flutter keeps the terminal and one line says so', async () => {
      const own = ['--file-reporter', 'json:mine.json'];
      const flutter = sdk();
      const f = failing(0);
      f.deps.terminal = true;
      const r = await runCli(base({ flutter, flutterArgs: own }), f.deps);
      expect(f.calls[0].readOutput).toBe(false);
      expect(reporters(f.calls[0].args)).toEqual(['json:mine.json']);
      expect(r).not.toHaveProperty('appErrors');
      expect(r.exitCode).toBe(0);
      expect(f.out.filter((l) => NOT_READ.test(l))).toHaveLength(1);
    });

    it.each([
      ['--app-errors report', { appErrors: 'report' as const }],
      ['--app-errors fail', { appErrors: 'fail' as const }],
      ['--junit without --assert, which has nothing else to write', { junit: 'j.xml' }],
    ])('… and its output is read with %s', async (_, o) => {
      const f = failing(0);
      f.deps.terminal = true;
      const r = await runCli(base({ flutter: sdk(true), ...o }), f.deps);
      expect(f.calls[0].readOutput).toBe(true);
      expect(reporters(f.calls[0].args)).toEqual([]);
      expect(f.got().stdout).toEqual(BLOCK);
      expect(r.appErrors).toHaveLength(1);
      expect(f.out.some((l) => NOT_READ.test(l))).toBe(false);
    });

    it('off: as before, without a file', async () => {
      const f = inTerminal();
      const r = await runCli(base({ flutter: sdk(), appErrors: 'off' }), f.deps);
      expect([f.calls[0].readOutput, reporters(f.calls[0].args)]).toEqual([false, []]);
      expect(r).not.toHaveProperty('appErrors');
      expect(f.out.join('\n')).not.toMatch(/app errors/i);
    });
  });

  it('a process that keeps the output open after flutter has ended does not hold the run', async () => {
    const f = failing(0, { keepOpen: true });
    const started = Date.now();
    const r = await runCli(base(), f.deps);
    expect(r.appErrors).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(10_000);
    for (const p of f.pipes) p.end();
  }, 15_000);
});

describe('physical iPhone: LAN listener (CONTRACTS §7, §14.1)', () => {
  const IPHONE = [{ id: 'IPHONE', name: 'Test iPhone', targetPlatform: 'ios', emulator: false }];
  const lanIp = lanIPv4Addresses().find((a) => !a.startsWith('169.254.'));

  /** GET through the LAN listener, with `auth` as Proxy-Authorization (or none). */
  function viaLan(host: string, port: number, url: string, auth?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { host: new URL(url).host };
      if (auth) headers['proxy-authorization'] = auth;
      const req = http.request({ host, port, path: url, headers, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it.skipIf(!lanIp)('no ::add-mask:: outside GitHub Actions, the token is never printed, the exit hook deletes the defines file', async () => {
    const token = crypto.randomBytes(32).toString('base64url');
    let gone: boolean | undefined;
    const f = fake((args, c) => {
      const file = args.find((a) => a.startsWith('--dart-define-from-file='))!.slice('--dart-define-from-file='.length);
      expect(fs.existsSync(file)).toBe(true);
      f.exitHooks[0](); // what process.on('exit') runs if the process dies mid-run
      gone = !fs.existsSync(file);
      c.exit(0);
    }, IPHONE);
    f.deps.lanAddress = async () => ({ address: lanIp!, iface: 'en0' });
    f.deps.newToken = () => token;
    expect((await runCli(base({ device: 'IPHONE' }), f.deps)).exitCode).toBe(0);
    const printed = [...f.logs, ...f.out];
    expect(printed.some((l) => l.startsWith('::add-mask::'))).toBe(false);
    expect(printed.join('\n')).not.toContain(token);
    expect(gone).toBe(true);
  });

  it('refuses without a LAN address, before anything starts', async () => {
    const f = fake((_a, c) => c.exit(0), IPHONE);
    f.deps.lanAddress = async () => undefined;
    await expect(runCli(base({ device: 'IPHONE' }), f.deps)).rejects.toThrow(/physical iPhone: this machine has no LAN address/);
    f.deps.lanAddress = async () => ({ problem: "this Mac's network address 100.64.0.2 (en0) is not a private (RFC 1918) LAN address" });
    await expect(runCli(base({ device: 'IPHONE' }), f.deps)).rejects.toThrow(/not a private \(RFC 1918\) LAN address/);
    expect(f.calls).toHaveLength(0);
    expect(f.exitHooks).toHaveLength(0);
  });

  it('`run` is refused (it would have to print the token)', async () => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'main.dart'), 'void main() {}\n');
    const f = fake(() => undefined, IPHONE);
    f.deps.lanAddress = async () => ({ address: '192.168.1.20', iface: 'en0' });
    await expect(runCli({ command: 'run', targets: [], flutterArgs: [], device: 'IPHONE' }, f.deps)).rejects.toThrow(/only works with `test`/);
  });

  it.skipIf(!lanIp)('opens a token-gated LAN listener for the run, never prints or writes the token, closes it after', async () => {
    fs.mkdirSync(path.join(dir, '.vscode'));
    fs.writeFileSync(
      path.join(dir, '.vscode', 'flutter-intercept.json'),
      JSON.stringify({ version: 1, rules: [{ id: 'm', name: 'Mock', match: { url: 'http://mocked.test/*' }, action: { kind: 'mock', status: 201, body: '{}' } }] }),
    );
    const token = crypto.randomBytes(32).toString('base64url');
    let seen: { define: string; noAuth: number; wrong: number; ok: number } | undefined;
    let lanPort = 0;
    let definesFile = '';
    let fileModes: { file: number; dir: number } | undefined;
    const f = fake(async (args, child) => {
      // REVIEW-9: the token-bearing define comes in a 0600 JSON file in the run's 0700 temp dir, not in the argv
      expect(args.some((a) => a.includes(token))).toBe(false);
      expect(args.some((a) => a.includes('FLUTTER_INTERCEPT_PROXY'))).toBe(false);
      definesFile = args.find((a) => a.startsWith('--dart-define-from-file='))!.slice('--dart-define-from-file='.length);
      expect(path.isAbsolute(definesFile)).toBe(true);
      expect(path.basename(path.dirname(path.dirname(definesFile)))).toMatch(/^flutter-intercept-run-/);
      fileModes = { file: fs.statSync(definesFile).mode & 0o777, dir: fs.statSync(path.dirname(path.dirname(definesFile))).mode & 0o777 };
      const define = (JSON.parse(fs.readFileSync(definesFile, 'utf8')) as Record<string, string>).FLUTTER_INTERCEPT_PROXY;
      const m = /^flutter-intercept:([^@]+)@([\d.]+):(\d+)$/.exec(define)!;
      lanPort = Number(m[3]);
      const basic = (t: string) => `Basic ${Buffer.from(`flutter-intercept:${t}`).toString('base64')}`;
      seen = {
        define,
        noAuth: await viaLan(m[2], lanPort, 'http://mocked.test/none'),
        wrong: await viaLan(m[2], lanPort, 'http://mocked.test/wrong', basic('nope-nope-nope-nope')),
        ok: await viaLan(m[2], lanPort, 'http://mocked.test/ok', basic(m[1])),
      };
      child.exit(0);
    }, IPHONE);
    f.deps.lanAddress = async () => ({ address: lanIp!, iface: 'en0' });
    f.deps.newToken = () => token;
    f.deps.env = { GITHUB_ACTIONS: 'true' };
    const r = await runCli(base({ device: 'IPHONE', har: 'out/run.har', noRedact: true, record: 'out/rec.json', flutterArgs: ['-v'] }), f.deps);

    expect(seen).toEqual({ define: `flutter-intercept:${token}@${lanIp}:${lanPort}`, noAuth: 407, wrong: 407, ok: 201 });
    if (process.platform !== 'win32') expect(fileModes).toEqual({ file: 0o600, dir: 0o700 });
    expect(fs.existsSync(definesFile)).toBe(false);
    expect(fs.existsSync(path.dirname(path.dirname(definesFile)))).toBe(false);
    expect(r.exitCode).toBe(0);
    const b64 = Buffer.from(`flutter-intercept:${token}`).toString('base64');
    // REVIEW-8 #12: in GitHub Actions the runner is told to mask the token and the Basic credential; those two
    // commands (consumed by the runner, never shown) are the only lines that carry them
    expect([...f.logs, ...f.out].filter((l) => l.includes(token) || l.includes(b64))).toEqual([`::add-mask::${token}`, `::add-mask::${b64}`]);
    const printed = [...f.logs, ...f.out].filter((l) => !l.startsWith('::add-mask::')).join('\n');
    expect(printed).not.toContain(token);
    expect(printed).toContain(`--dart-define-from-file=${definesFile}`);
    expect(f.logs.filter((l) => l.includes('Local Network'))).toHaveLength(1);
    expect(printed).toMatch(/flutter -v prints dart-define values/);
    for (const out of ['out/run.har', 'out/rec.json']) {
      const text = fs.readFileSync(path.join(dir, out), 'utf8');
      expect(text).toContain('mocked.test/ok');
      expect(text).not.toContain(token);
      expect(text).not.toContain(b64);
    }
    // the listener is gone with the run
    await expect(
      new Promise<void>((resolve, reject) => {
        const s = net.connect(lanPort, lanIp!, () => (s.destroy(), resolve()));
        s.on('error', reject);
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('helpers', () => {
  it('strips our own defines from the passthrough args', () => {
    expect(stripOwnDefines(['--flavor', 'dev', '--dart-define=FLUTTER_INTERCEPT_PROXY=x:1', '--dart-define', 'FLUTTER_INTERCEPT_ENTRY_SHA=abc', '--dart-define=A=1'])).toEqual({
      args: ['--flavor', 'dev', '--dart-define=A=1'],
      dropped: ['--dart-define=FLUTTER_INTERCEPT_PROXY=x:1', '--dart-define FLUTTER_INTERCEPT_ENTRY_SHA=abc'],
    });
  });

  it('builds the flutter test command with our defines last', () => {
    expect(flutterTestArgs(['w.dart'], 'macos', 'localhost:1', 'abc', ['--flavor', 'x'])).toEqual([
      'test', 'w.dart', '-d', 'macos', '--flavor', 'x', '--dart-define=FLUTTER_INTERCEPT_PROXY=localhost:1', '--dart-define=FLUTTER_INTERCEPT_ENTRY_SHA=abc',
    ]);
    expect(flutterTestArgs(['w.dart'], 'IPHONE', { definesFile: '/tmp/x/lan-defines/f.json' }, 'abc', [])).toEqual([
      'test', 'w.dart', '-d', 'IPHONE', '--dart-define-from-file=/tmp/x/lan-defines/f.json', '--dart-define=FLUTTER_INTERCEPT_ENTRY_SHA=abc',
    ]);
    expect(flutterTestArgs(['w.dart'], 'macos', 'localhost:1', 'abc', [], false).slice(-1)).toEqual(['--dart-define=FLUTTER_INTERCEPT_GRPC=0']);
    expect(stripOwnDefines(['--dart-define=FLUTTER_INTERCEPT_GRPC=1', '--dart-define=X=1']).args).toEqual(['--dart-define=X=1']);
  });

  it('finds flutter', () => {
    for (const [platform, exe] of [['darwin', 'flutter'], ['linux', 'flutter'], ['win32', 'flutter.bat']] as const) {
      const find = (flutter: string | undefined, env: NodeJS.ProcessEnv, exists = true) => flutterExecutable({ flutter }, env, () => exists, platform);
      expect(find('/x/flutter', {})).toBe(`/x/${exe}`); // without .bat it is a shell script, which Windows can't start
      expect(find('C:\\sdk\\bin\\flutter.BAT', {})).toBe('C:\\sdk\\bin\\flutter.BAT');
      expect(find(undefined, { FLUTTER_ROOT: '/sdk' })).toBe(path.join('/sdk', 'bin', exe));
      expect(find(undefined, { FLUTTER_ROOT: '/sdk' }, false)).toBe(exe);
    }
  });

  it('network profiles', () => {
    expect(networkProfileFor('offline')).toEqual({ kind: 'offline' });
    expect(networkProfileFor('slow-3g')).toMatchObject({ kind: 'throttle', preset: 'slow-3g' });
  });
});
