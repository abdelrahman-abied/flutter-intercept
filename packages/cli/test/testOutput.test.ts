import { describe, expect, it, vi } from 'vitest';
import type { CapturedError } from '../../extension/src/errors/console';
import { TestOutput } from '../src/testOutput';
import { fixture } from './flutterOutput';

function read(...chunks: (Buffer | string)[]): CapturedError[] {
  const found: CapturedError[] = [];
  const out = new TestOutput({ onError: (e) => found.push(e), now: () => 1_000 });
  for (const c of chunks) out.feed(c);
  out.end();
  return found;
}

/** `text` in pieces of `size` bytes. */
function pieces(text: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.subarray(i, i + size));
  return out;
}

const title = (e: CapturedError) => `${e.library ?? 'uncaught'}: ${e.message.split('\n')[0]}`;
const WIDGET = "widgets library: type 'Null' is not a subtype of type 'String' in type cast";
const CAST = "uncaught: type 'Null' is not a subtype of type 'String' in type cast";

const BLOCK_IN_TEXT = [
  '══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞═══════════', 'The following StateError was thrown building Shop:', 'printed', '',
  'When the exception was thrown, this was the stack:', '#0      Shop.build (package:err_app/main.dart:46:60)', '', '═'.repeat(100), '',
].join('\n');

describe('TestOutput (CONTRACTS §27.6)', () => {
  it.each(['txt', 'compact.txt', 'github.txt', 'machine.txt'])('testWidgets, every reporter: widget-and-uncaught.%s', (ext) => {
    const found = read(fixture(`widget-and-uncaught.${ext}`));
    // The assertion after them is flutter_test's own; appErrors.ts leaves it out by its stack.
    expect(found.map(title).filter((t) => !t.includes('_pendingFrame'))).toEqual([
      WIDGET,
      // Its class is only in the block's first sentence
      'flutter test framework: FormatException: Unexpected character (at character 1)',
      'flutter test framework: Multiple exceptions (2) were detected during the running of the current test, and at least one was',
    ]);
    expect(found[0]).toMatchObject({ source: 'flutter', widget: expect.stringMatching(/^Title2/), at: 1_000 });
    expect(found[0].stack).toContain('Title2.build (package:err_app/main.dart:46:60)');
    expect(found[1].message).toBe('FormatException: Unexpected character (at character 1)\n<html>token=abcSECRETdef123 bad gateway</html>\n^');
    expect(found[1].stack).toContain('Api.token (package:err_app/api.dart:30:5)');
  });

  it('test(): message and stack below [E], in a GitHub group and in JSON', () => {
    for (const name of ['plain-test.txt', 'plain-test.github.txt', 'plain-test.json.txt']) {
      const found = read(fixture(name));
      expect(found.map(title).slice(-2), name).toEqual([CAST, CAST]);
      expect(found.at(-1)!.stack, name).toContain('package:err_app/api.dart 11:22');
    }
    // A failed `expect` is marked in JSON; in text its stack says it.
    expect(read(fixture('plain-test.json.txt'))).toHaveLength(2);
    expect(read(fixture('plain-test.txt'))[0]).toMatchObject({ message: expect.stringMatching(/^Expected: 'Bob'/), stack: expect.stringMatching(/^package:matcher /) });
  });

  it('the same from Windows: CRLF, a drive in every path, and `\\` in the paths that the reporter shortens', () => {
    const onWindows = (text: string) =>
      text.replaceAll('file:///work/', 'file:///C:/work/').replace(/(?<!:\/)\/work\//g, 'C:/work/').replace(/^( *)integration_test\/(\S+ \d+:\d+)/gm, '$1integration_test\\$2').replaceAll('\n', '\r\n');
    for (const name of ['widget-and-uncaught.txt', 'widget-and-uncaught.compact.txt', 'widget-and-uncaught.github.txt', 'widget-and-uncaught.machine.txt', 'plain-test.txt', 'plain-test.github.txt', 'plain-test.json.txt']) {
      const text = fixture(name).toString('utf8');
      const found = read(Buffer.from(onWindows(text)));
      const plain = (s: string | undefined) => s?.replace(/file:\/\/\/C:/g, 'file://').replaceAll('C:/work/', '/work/').replaceAll('integration_test\\', 'integration_test/');
      expect(found.map((e) => [title(e), plain(e.widget), plain(e.stack)]), name).toEqual(read(Buffer.from(text)).map((e) => [title(e), e.widget, e.stack]));
      expect(found.length, name).toBeGreaterThan(0);
    }
  });

  it('gives the same errors however the output is cut, also inside a character', () => {
    for (const name of ['widget-and-uncaught.txt', 'widget-and-uncaught.compact.txt', 'widget-and-uncaught.github.txt', 'widget-and-uncaught.machine.txt', 'plain-test.txt', 'plain-test.github.txt']) {
      const text = fixture(name);
      const whole = read(text);
      for (const size of [1, 7, 1000]) expect(read(...pieces(text, size)), `${name} in ${size}`).toEqual(whole);
    }
  });

  it('reads a character that two chunks share, and only the last state of a line that is written over', () => {
    const text = Buffer.from('Unhandled Exception: Zürich ist geschlossen 🚫\n#0      f (package:app/a.dart:1:2)\n\n');
    expect(read(...pieces(text, 1))[0].message).toBe('Zürich ist geschlossen 🚫');
    // The compact reporter: all of a test's progress is one line, longer than what is kept of one
    const compact = `${`\r00:01 +0: a${' '.repeat(180)}`.repeat(50)}\r00:02 +0 -1: a [E]${' '.repeat(180)}\r\n  Bad state: gone\n  package:app/a.dart 1:2  Api.load\n  \n`;
    for (const size of [1, 500, 100_000]) expect(read(...pieces(Buffer.from(compact), size)).map((e) => e.message), `in ${size}`).toEqual(['Bad state: gone']);
  });

  it('GitHub reporter: what the test printed before is not the message', () => {
    const [e] = read('::group::❌ loads (failed)\nI am a log line\nanother one\nFormatException: Unexpected end of input (at character 1)\n\n^\n\npackage:app/a.dart 1:2  Api.load\n::endgroup::\n');
    expect(e.message).toBe('FormatException: Unexpected end of input (at character 1)\n\n^');
    // No error's usual words: the last line
    expect(read('::group::❌ loads (failed)\na log line\nout of stock\npackage:app/a.dart 1:2  Api.load\n::endgroup::\n')[0].message).toBe('out of stock');
    // A passed test's group is only prints
    expect(read('::group::✅ Passing tests\nFormatException: x\npackage:app/a.dart 1:2  Api.load\n::endgroup::\n')).toEqual([]);
  });

  it('a test file that does not load, and an error without a stack, are nothing', () => {
    expect(read('00:01 +0 -1: loading /work/app/integration_test/a_test.dart [E]\n  Failed to load "a_test.dart":\n  package:app/a.dart 1:2  main\n  \n')).toEqual([]);
    expect(read('00:01 +0 -1: a [E]\n  some text\n  \n00:02 +0 -1: Some tests failed.\n')).toEqual([]);
  });

  it('a block that is never closed ends with the next test', () => {
    const [e, ...more] = read("00:01 +0: a\nUnhandled Exception: Bad state: gone\n00:02 +1: b\nwords of the next test\n");
    expect(more).toEqual([]);
    expect(e).toMatchObject({ source: 'unhandled', message: 'Bad state: gone' });
  });

  it('a machine that stalls in the middle of a block does not cut the error', () => {
    vi.useFakeTimers();
    try {
      const found: CapturedError[] = [];
      const out = new TestOutput({ onError: (e) => found.push(e) });
      const text = fixture('widget-and-uncaught.txt');
      const half = text.indexOf('When the exception was thrown');
      out.feed(text.subarray(0, half));
      vi.advanceTimersByTime(2_000);
      out.feed(text.subarray(half));
      out.end();
      expect(found[0].stack).toContain('Title2.build');
      expect(Math.abs(found[0].at - (Date.now() - 2_000))).toBeLessThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives hostile lines, in linear time', () => {
    expect(read('{"testID":1,"type":"error","error":{"a":1},"stackTrace":7}\n{"testID":1,"__proto__":{"type":"error"},"type":"print","message":null}\n{"testID":1\n{"testID":"x","type":"error","error":"e","stackTrace":"package:a/a.dart 1:1  f"}\n')).toEqual([]);
    const started = performance.now();
    const line = '\r'.repeat(50) + '+1: x '.repeat(200);
    read('x'.repeat(5_000_000), '\n', `${line}\n`.repeat(3_000), '{"testID":1'.repeat(400_000), '\n', `  ${' [E]'.repeat(2_000)}\n`.repeat(100), `The following ${'a '.repeat(2_000)}\n`.repeat(500));
    read(...pieces(Buffer.from(`{"testID":1,${' '.repeat(900_000)}`), 16));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('keeps 1 MB of a JSON line and 4 KB of any other', () => {
    const stack = 'package:app/a.dart 1:2  Api.load';
    const event = (n: number) => `${JSON.stringify({ testID: 1, type: 'error', error: 'e'.repeat(n), stackTrace: stack })}\n`;
    expect(read(event(900_000))).toHaveLength(1);
    expect(read(event(1_100_000))).toEqual([]);
    expect(read(`Unhandled Exception: ${'e'.repeat(10_000)}\n#0      f (package:app/a.dart:1:2)\n\n`)[0].message.length).toBeLessThan(4_096);
  });

  it("the reporter's file: an error has the time it was written, not read; what isn't an event is left out", () => {
    const found: CapturedError[] = [];
    let now = 500_000;
    const out = new TestOutput({ onError: (e) => found.push(e), now: () => now, events: true });
    const event = (e: object) => `${JSON.stringify({ testID: 1, ...e })}\n`;
    const error = (time: number) => event({ type: 'error', error: `StateError: at ${time}`, stackTrace: 'package:err_app/api.dart 11:22  User.fromJson', isFailure: false, time });
    out.feed(event({ type: 'testDone', time: 1_000 })); // the runner started at 499,000 or before
    now += 10_000;
    out.feed(error(1_500) + event({ type: 'testDone', time: 10_900 })); // … at 499,100 or before
    out.feed(BLOCK_IN_TEXT);
    out.feed(event({ type: 'print', message: BLOCK_IN_TEXT, time: 11_050 })); // … at 498,950 or before
    now += 60_000; // a busy machine
    out.feed(error(11_100));
    out.feed(error(12_000).slice(0, -20)); // flutter was stopped
    out.end();
    expect(out.started).toBe(498_950);
    expect(found.map((e) => [e.message, e.at])).toEqual([['StateError: at 1500', 1_500], ['StateError: printed', 11_050], ['StateError: at 11100', 11_100]]);
  });
});
