// CONTRACTS §28.4 with a real Dart program: what its `jsonDecode` and `fromJson` say to a wrong type and to JSON that ends too early
// is an app error, and it is linked to the very request that got the bad answer.
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { InterceptProxy, type Exchange } from '@flutter-intercept/proxy';
import { createAppErrorService, type AppErrorService } from '../../src/errors';
import { createFaultRunner, type FaultRunner } from '../../src/faults';
import { killTree, removeDir } from './platform';
import { TIME_SCALE } from './timing';

const hasDart = spawnSync('dart', ['--version']).status === 0;
/** The 3 s after an answer, shortened: the error is there within 1 s (300 ms for the console, 300 ms for the links). */
const SPEED = 2 / TIME_SCALE;

/** Typical code, one field to a line; its uncaught errors are printed as the Flutter engine prints them, and the app goes on. */
const PROGRAM = `import 'dart:async';
import 'dart:convert';
import 'dart:io';

class User {
  User(this.id, this.name, this.tags);
  final int id;
  final String name;
  final List<String> tags;

  factory User.fromJson(Map<String, dynamic> json) => User(
        json['id'] as int,
        json['name'] as String,
        (json['tags'] as List<dynamic>).cast<String>(),
      );
}

class Item {
  Item(this.title, this.price);
  final String title;
  final double price;

  static Item fromJson(Map<String, dynamic> json) => Item(
        json['title'] as String,
        (json['price'] as num).toDouble(),
      );
}

late HttpClient client;
late String base;

Future<String> get(String path) async {
  final res = await (await client.getUrl(Uri.parse('$base$path'))).close();
  return res.transform(utf8.decoder).join();
}

Future<void> loadUser() async => User.fromJson(jsonDecode(await get('/users/7')) as Map<String, dynamic>);

Future<void> loadItems() async {
  final list = jsonDecode(await get('/items')) as List<dynamic>;
  list.map((i) => Item.fromJson(i as Map<String, dynamic>)).toList();
}

void main(List<String> args) {
  base = args[1];
  client = HttpClient()..findProxy = (_) => 'PROXY 127.0.0.1:\${args[0]}';
  void tick(Timer _) {
    for (final load in [loadUser, loadItems]) {
      runZonedGuarded(load, (e, s) => stderr.writeln('[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: $e\\n$s'));
    }
  }

  Timer.periodic(const Duration(milliseconds: 400), tick);
}
`;

describe.skipIf(!hasDart)('a real Dart program and the two bad answers of §28.4', () => {
  let dir: string;
  let server: http.Server;
  let proxy: InterceptProxy;
  let errors: AppErrorService;
  let runner: FaultRunner;
  let child: ChildProcess;
  let out = '';

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-faults-'));
    const main = path.join(dir, 'main.dart');
    fs.writeFileSync(main, PROGRAM);
    const lines = PROGRAM.split('\n');
    server = http.createServer((req, res) => {
      const items = [{ title: 'Tea', price: 1.5 }, { title: 'Cup', price: 2 }];
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/items' ? items : { id: 7, name: 'Mona', tags: ['a'] }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    proxy = new InterceptProxy({ port: 0 });
    await proxy.start();
    errors = createAppErrorService({
      exchanges: () => proxy.getExchanges(),
      sourceLine: (uri, line) => (uri.endsWith('/main.dart') ? lines[line - 1] : undefined),
      appPackages: () => [],
    });
    runner = createFaultRunner({
      exchanges: () => proxy.getExchanges(),
      setCheckRule: (r) => proxy.setCheckRule(r),
      errors: () => errors.errors(),
      setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED),
      clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
    });
    proxy.on('exchange', (e: Exchange) => runner.onExchange(e));
    errors.onDidChange(() => runner.onAppErrors());
    errors.sessionStarted('s');
    child = spawn('dart', ['run', main, String(proxy.port), `http://127.0.0.1:${(server.address() as AddressInfo).port}`], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of ['stdout', 'stderr'] as const) {
      child[s]!.on('data', (d) => {
        out += String(d);
        errors.console('s', String(d), s);
      });
    }
    await vi.waitFor(() => expect(runner.candidates(), out).toHaveLength(2), { timeout: 40_000 * TIME_SCALE, interval: 50 });
  }, 60_000 * TIME_SCALE);
  afterAll(async () => {
    killTree(child);
    runner?.dispose();
    errors?.dispose();
    await proxy?.stop();
    server?.closeAllConnections();
    await new Promise((r) => (server ? server.close(r) : r(0)));
    if (dir) removeDir(dir);
  });

  it('each is an app error, linked to the request that got it', async () => {
    expect(errors.errors(), out).toEqual([]); // the real answers are fine
    const candidates = runner.candidates();
    runner.start({ endpoints: candidates.map((c) => c.key), cases: ['wrong-types', 'broken-json'], restart: false });
    await vi.waitFor(() => expect(runner.run()!.state).toBe('done'), { timeout: 40_000 * TIME_SCALE, interval: 50 });

    const results = Object.fromEntries(runner.run()!.endpoints.flatMap((e) => Object.entries(e.cases).map(([c, r]) => {
      const error = errors.errors().find((x) => x.id === r!.errorId);
      const link = error?.links[0];
      return [`${e.route} ${c}`, { state: r!.state, of: link?.exchangeId === r!.exchangeId, confidence: link?.confidence, says: error?.message.split('\n')[0], evidence: link?.evidence.filter((x) => x.kind === 'value' || x.kind === 'quote') }];
    })));
    const wrong = (path: string, expected: string) => ({ state: 'error', of: true, confidence: 'likely', says: `type 'String' is not a subtype of type '${expected}' in type cast`, evidence: [expect.objectContaining({ kind: 'value', path, expected, actual: 'String' })] });
    const broken = { state: 'error', of: true, confidence: 'likely', says: 'FormatException: Unexpected end of input (at character 27)', evidence: [expect.objectContaining({ kind: 'quote' })] };
    expect(results, out).toEqual({
      '/users/{id} wrong-types': wrong('id', 'int'),
      '/items wrong-types': { ...wrong('[0].title', 'String'), says: "type 'int' is not a subtype of type 'String' in type cast", evidence: [expect.objectContaining({ kind: 'value', expected: 'String' })] },
      '/users/{id} broken-json': broken,
      '/items broken-json': broken,
    });
  }, 60_000 * TIME_SCALE);
});
