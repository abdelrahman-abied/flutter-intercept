import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { appErrorDetails, appErrorsText, errorTitle, RunErrors, tellErrors } from '../src/appErrors';
import { jobSummary } from '../src/jobSummary';
import type { CliAppError } from '../src/types';
import { fixture } from './flutterOutput';

/** The project the fixtures were made with, as far as the errors name its lines. */
let dir: string;
beforeAll(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-app-errors-')));
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.mkdirSync(path.join(dir, '.dart_tool'));
  fs.writeFileSync(path.join(dir, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: [{ name: 'err_app', rootUri: '../', packageUri: 'lib/' }] }));
  const file = (name: string, lines: Record<number, string>) => fs.writeFileSync(path.join(dir, 'lib', name), Array.from({ length: 50 }, (_, i) => lines[i + 1] ?? '').join('\n'));
  file('main.dart', { 46: "  Widget build(BuildContext context) => Text(item['title'] as String);" });
  file('api.dart', { 11: "        json['name'] as String,", 30: '    jsonDecode(r.body);' });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = 1_000_000;
let n = 0;
const exchange = (url: string, body: unknown, more: Partial<Exchange> = {}): Exchange =>
  ({
    id: `x${++n}`, method: 'GET', url, startedAt: NOW - 100, durationMs: 50, status: 200, state: 'completed',
    requestHeaders: {}, responseHeaders: { 'content-type': 'application/json' },
    responseBody: { encoding: 'utf8', text: typeof body === 'string' ? body : JSON.stringify(body) }, ...more,
  }) as unknown as Exchange;

const traffic = (): Exchange[] => [
  exchange('https://api.example.com/users/1', { id: 1, name: null, city: 'X' }),
  exchange('https://api.example.com/items', [{ id: 7, title: null }], { screen: '/shop' }),
  exchange('https://api.example.com/broken?access_token=abcSECRETdef123', '<html>token=abcSECRETdef123 bad gateway</html>', { status: 502, responseHeaders: { 'content-type': 'text/html' } }),
  exchange('https://api.example.com/users/2', { id: 2, name: 'Ann', city: 'Y' }),
];

/** As Dart prints a file of the project: `file:///C:/…` on Windows. */
const uriOf = (rel: string): string => pathToFileURL(path.join(dir, rel)).href;
/** The fixtures' project is `dir`; a path is printed with `/` on Windows too. */
const here = (text: string): string => text.replaceAll('file:///work/err_app', pathToFileURL(dir).href).replaceAll('/work/err_app', dir.split(path.sep).join('/'));

/** What a run says whose flutter printed `outputs`. */
function errorsOf(outputs: (Buffer | string)[], exchanges = traffic(), redact = true, readAt?: number): CliAppError[] {
  const run = new RunErrors({ projectRoot: dir, appPackages: ['err_app'], now: () => readAt ?? NOW, events: readAt !== undefined });
  for (const o of outputs) run.feed(typeof o === 'string' ? o : Buffer.from(here(o.toString('utf8'))), 'stdout');
  run.end();
  return tellErrors(run.link(exchanges), exchanges, { redact, projectRoot: dir });
}

const block = (library: string, head: string, message: string, frames: string[]): string =>
  [`══╡ EXCEPTION CAUGHT BY ${library} ╞${'═'.repeat(60)}`, `The following ${head}:`, message, '', 'When the exception was thrown, this was the stack:', ...frames, '', '═'.repeat(100), ''].join('\n');

describe('app errors of a run (CONTRACTS §27.6)', () => {
  it('names the likely request of a widget error and of an uncaught one', () => {
    const errors = errorsOf([fixture('widget-and-uncaught.txt')]);
    expect(errors).toEqual([
      {
        source: 'flutter', library: 'widgets library', widget: 'Title2', count: 1,
        message: "type 'Null' is not a subtype of type 'String' in type cast",
        function: 'Title2.build', location: 'package:err_app/main.dart:46:60',
        requests: [{ route: 'GET https://api.example.com/items', status: 200, state: 'completed', screen: '/shop', confidence: 'likely', why: '[0].title is null, the app expects String' }],
      },
      {
        source: 'unhandled', count: 1, message: expect.stringMatching(/^FormatException: Unexpected character \(at character 1\)/),
        function: 'Api.token', location: 'package:err_app/api.dart:30:5',
        requests: [{ route: 'GET https://api.example.com/broken', status: 502, state: 'completed', confidence: 'likely', why: expect.stringContaining('the error quotes this response') }],
      },
    ]);
  });

  it.each([
    ['widget-and-uncaught', 'machine.txt', 2],
    ['plain-test', 'json.txt', 1],
    ['both-taken', 'events.jsonl', 2],
    ['failed-expect', 'events.jsonl', 0],
    ['missing-widget', 'events.jsonl', 0],
    ['test-code', 'events.jsonl', 0],
  ])("in a terminal, from the reporter's file, as from what flutter prints: %s", (name, ext, count) => {
    const printed = errorsOf([fixture(`${name}.txt`)]);
    expect(printed).toHaveLength(count);
    const file = fixture(`${name}.${ext}`);
    // Read when the run was over; the (first) error was at NOW.
    const time = (line: string) => Number(/"time":(\d+)\}/.exec(line)?.[1]);
    const lines = file.toString('utf8').trim().split('\n').filter((l) => l.includes('"testID"'));
    const error = lines.find((l) => l.includes('EXCEPTION CAUGHT') || l.includes('"type":"error"'))!;
    expect(errorsOf([file], traffic(), true, NOW + time(lines.at(-1)!) - time(error))).toEqual(printed);
  });

  it('every reporter gives the same', () => {
    const errors = errorsOf([fixture('widget-and-uncaught.txt')]);
    for (const r of ['compact', 'github', 'machine']) expect(errorsOf([fixture(`widget-and-uncaught.${r}.txt`)]), r).toEqual(errors);
    const plain = errorsOf([fixture('plain-test.txt')]);
    expect(plain).toMatchObject([{ count: 2, location: 'package:err_app/api.dart:11:22', requests: [{ route: 'GET https://api.example.com/users/1', confidence: 'likely' }] }]);
    for (const r of ['github', 'json']) expect(errorsOf([fixture(`plain-test.${r}.txt`)]), r).toEqual(plain);
  });

  it("a failed expect, a finder that finds nothing and an error in the test's own code are the test's", () => {
    for (const f of ['failed-expect.txt', 'missing-widget.txt', 'test-code.txt']) expect(errorsOf([fixture(f)]), f).toEqual([]);
    expect(errorsOf([`00:31 +0 -1: slow [E]\n  TimeoutException after 0:00:30.000000: Test timed out after 30 seconds.\n  package:plugin/a.dart 1:2  f\n  \n`])).toEqual([]);
    // As the reporters shorten the test's file
    expect(errorsOf([`00:01 +0 -1: a [E]\n  Bad state: No element\n  dart:core  List.first\n  ${path.join('integration_test', 'a_test.dart')} 5:3  main.<fn>\n  \n`])).toEqual([]);
  });

  it("the same errors in the app's code are the app's, also when the test waited for it", () => {
    const awaited = block('FLUTTER TEST FRAMEWORK', 'StateError was thrown running a test', 'Bad state: No element', [
      '#0      List.first (dart:core-patch/growable_array.dart:350:5)', '#1      Api.items (package:err_app/api.dart:20:17)', '<asynchronous suspension>',
      `#2      main.<anonymous closure> (${uriOf('integration_test/err_test.dart')}:49:5)`,
    ]);
    expect(errorsOf([awaited])).toMatchObject([{ source: 'unhandled', location: 'package:err_app/api.dart:20:17' }]);
    // A package of the project's own, and an error that only the SDK was in
    expect(errorsOf([block('FLUTTER TEST FRAMEWORK', 'StateError was thrown running a test', 'Bad state: x', ['#0      Login.go (package:feature_login/login.dart:1:1)', `#1      main (${uriOf('integration_test/err_test.dart')}:49:5)`])])).toHaveLength(1);
    expect(errorsOf([block('FLUTTER TEST FRAMEWORK', 'SocketException was thrown running a test', 'Connection refused', ['#0      _NativeSocket.connect (dart:io-patch/socket_patch.dart:1:1)', '<asynchronous suspension>'])])).toMatchObject([{ message: 'SocketException: Connection refused' }]);
    // Caught by the framework: always, whoever wrote the widget
    expect(errorsOf([block('WIDGETS LIBRARY', 'StateError was thrown building W(dirty)', 'Bad state: x', [`#0      W.build (${uriOf('integration_test/err_test.dart')}:49:5)`])])).toHaveLength(1);
  });

  it('a test that passes with errors that Flutter printed: both count', () => {
    expect(errorsOf([fixture('both-taken.txt')]).map(errorTitle)).toEqual(['StateError: Bad state: first', "type 'Null' is not a subtype of type 'String' in type cast"]);
  });

  it('the same error is listed once', () => {
    const errors = errorsOf([fixture('widget-and-uncaught.txt'), fixture('widget-and-uncaught.txt')]);
    expect(errors.map((e) => e.count)).toEqual([2, 2]);
    expect(appErrorsText(errors)).toContain('in type cast (2 times)');
  });

  it('keeps 100 different errors and says how many more there were', () => {
    const run = new RunErrors({ projectRoot: dir, appPackages: ['err_app'], now: () => NOW });
    for (let i = 0; i < 120; i++) run.feed(block('WIDGETS LIBRARY', 'StateError was thrown building W(dirty)', `Bad state: number ${i}`, ['#0      W.build (package:err_app/w.dart:1:1)']), 'stdout');
    run.end();
    const errors = run.link([]);
    expect([errors.length, run.dropped]).toEqual([100, 20]);
    expect(appErrorsText(tellErrors(errors, [], { redact: true, projectRoot: dir }), run.dropped)).toMatch(/^APP ERRORS \(100, and 20 more\)\n/);
  });

  it('without evidence no request is named', () => {
    const [e] = errorsOf([fixture('widget-and-uncaught.txt')], [exchange('https://api.example.com/other', { a: 1 })]);
    expect(e.requests).toEqual([]);
    expect(appErrorsText([e])).toContain('no request explains it');
  });

  it('is redacted like the HAR: no secret, no quoted response, no path of this machine; --no-redact keeps the text', () => {
    const leak = block('WIDGETS LIBRARY', 'ClientException was thrown building W(dirty)', 'Connection closed, uri=https://api.example.com/a?access_token=abcSECRETdef123', [`#0      W.build (${uriOf('lib/w.dart')}:1:1)`]);
    const told = JSON.stringify(errorsOf([fixture('widget-and-uncaught.txt'), leak]));
    expect(told).toContain('[response text]');
    expect(told).toContain('"location":"lib/w.dart:1:1"');
    for (const s of ['abcSECRETdef123', 'bad gateway', dir, pathToFileURL(dir).href, path.basename(dir)]) expect(told).not.toContain(s);
    expect(JSON.stringify(errorsOf([fixture('widget-and-uncaught.txt')], traffic(), false))).toContain('<html>token=abcSECRETdef123');
  });

  it("a library's name is the app's text too: a word of ours stands before it, in the log and in the JUnit report", () => {
    const [e] = errorsOf([block('::ERROR::X', 'message was thrown', 'boom', ['#0      f (dart:async:1:1)'])]);
    expect(e).toMatchObject({ library: '::error::x' });
    expect(e).not.toHaveProperty('location');
    for (const text of [appErrorsText([e]), appErrorDetails(e)]) {
      expect(text).toContain('caught by ::error::x');
      for (const line of text.split('\n')) expect(line.trimStart()).not.toMatch(/^::/);
    }
  });

  it("the app's text can't start a line of the log or leave the job summary's <pre>", () => {
    const errors = errorsOf([block('WIDGETS LIBRARY', 'message was thrown building W(dirty)', '::error::x </pre><img src=x>\n::add-mask::1', ['#0      W.build (package:err_app/w.dart:1:1)'])]);
    expect(errors).toHaveLength(1);
    for (const line of appErrorsText(errors).split('\n')) expect(line.trimStart()).not.toMatch(/^::/);
    const summary = jobSummary({ exitCode: 1, exchanges: 1, assertions: { passed: 1, failed: 1 }, outputs: {}, appErrors: errors });
    expect(summary).toMatch(/^### Flutter Intercept\n\n1 request, 1 of 2 expectations passed, 1 app error, exit code 1\n\n<pre>\nAPP ERRORS \(1\)\n/);
    expect(summary.match(/<\/pre>/g)).toHaveLength(1);
    expect(summary).toContain('&lt;/pre&gt;&lt;img src=x&gt;');
    expect(jobSummary({ exitCode: 0, exchanges: 2, assertions: { passed: 0, failed: 0 }, outputs: {}, appErrors: [] })).toBe('### Flutter Intercept\n\n2 requests, no app errors, exit code 0\n');
    expect(jobSummary({ exitCode: 0, exchanges: 2, assertions: { passed: 0, failed: 0 }, outputs: {} })).toBe('### Flutter Intercept\n\n2 requests, exit code 0\n');
  });
});
