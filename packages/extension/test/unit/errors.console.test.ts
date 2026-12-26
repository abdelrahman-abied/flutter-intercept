import { describe, expect, it } from 'vitest';
import { ConsoleErrors, IDLE_MS, MAX_LINE, type CapturedError } from '../../src/errors/console';
import { bestOf, expectWithin } from './timing';
import { Clock } from './fixtures/errors/load';

function reader(): { feed: ConsoleErrors['feed']; errors: CapturedError[]; clock: Clock; console: ConsoleErrors } {
  const errors: CapturedError[] = [];
  const clock = new Clock();
  const c = new ConsoleErrors({ onError: (e) => errors.push(e), now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { feed: (t, s) => c.feed(t, s), errors, clock, console: c };
}
const read = (...chunks: string[]): CapturedError[] => {
  const r = reader();
  for (const c of chunks) r.feed(c);
  r.console.end();
  return r.errors;
};
const brief = (errors: CapturedError[]) => errors.map((e) => [e.source, e.message.trim(), e.stack.split('\n').filter(Boolean).length]);

const ENGINE = '[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] ';
const CAST = "type 'Null' is not a subtype of type 'String' in type cast";
const FRAMES = ['#0      new User.fromJson (package:app/user.dart:10:20)', '#1      Api.user (package:app/api.dart:15:17)', '<asynchronous suspension>'];
const block = (message = CAST) => [`${ENGINE}Unhandled Exception: ${message}`, ...FRAMES, ''];
const android = (lines: string[], pid = 5326, level = 'E') => lines.map((l) => `${level}/flutter (${String(pid).padStart(5)}): ${l}\n`).join('');
const WIDGETS = [
  '══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞═══════════════════════════════════════════════════════════',
  'The following _TypeError was thrown building ProfilePage(dirty, dependencies:',
  '[MediaQuery], state: _ProfilePageState#226af):',
  'خطأ: Null check operator used on a null value',
  '',
  'The relevant error-causing widget was:',
  '  ProfilePage',
  '  ProfilePage:file:///work/app/lib/main.dart:21:41',
  '',
  'When the exception was thrown, this was the stack:',
  '#0      _ProfilePageState.build (package:app/profile.dart:23:98)',
  '#1      StatefulElement.build (package:flutter/src/widgets/framework.dart:5949:27)',
  '(elided one frame from dart:async)',
  '',
  '════════════════════════════════════════════════════════════════════════════════════════════════════',
];

describe('uncaught errors in the console', () => {
  it('reads them on every platform', () => {
    const want = [['unhandled', CAST, 3]];
    expect(brief(read(android(block())))).toEqual(want);
    expect(brief(read(`${block().join('\n')}\n`))).toEqual(want); // iOS, macOS, Linux
    expect(brief(read(`${block().join('\r\n')}\r\n`))).toEqual(want); // Windows
    expect(brief(read(`${block().join('\n').replace(ENGINE, '')}\n`))).toEqual(want);
    expect(brief(read(`${block().join('\n').replace(ENGINE, '[VERBOSE-2:dart_vm_initializer.cc(41)] ')}\n`))).toEqual(want);
    expect(brief(read(`2026-12-25 21:55:03.123 Runner[8123:55211] ${block().join('\n')}\n`))).toEqual(want); // Xcode's log
    expect(brief(read(`${block().map((l) => `flutter: ${l.replace(ENGINE, '')}`).join('\n')}\n`))).toEqual(want);
    expect(brief(read(`flutter: ${block().join('\n').replace(ENGINE, '')}\n`))).toEqual(want); // one print() of several lines
    expect(brief(read(`Unhandled exception:\n${CAST}\n${FRAMES.join('\n')}\n`))).toEqual(want); // a plain Dart program
    expect(brief(read(`E/flutter (15326): ${ENGINE}Unhandled Exception: ${CAST}\n`))).toEqual([['unhandled', CAST, 0]]);
  });

  it('reads stacks of package:stack_trace', () => {
    const chain = ['package:app/user.dart 10:20         new User.fromJson', 'package:app/api.dart 15:17          Api.user', '===== asynchronous gap ===========================', 'dart:async                          _completeOnAsyncReturn'];
    expect(brief(read(`${ENGINE}Unhandled Exception: Bad state: no\n${chain.join('\n')}\n\nprinted later\n`))).toEqual([['unhandled', 'Bad state: no', 4]]);
  });

  it('keeps all lines of a message, with the blank one before the stack', () => {
    const [e] = read(android(block('FormatException: Unexpected character (at character 1)\n<html>\n^\n').join('\n').split('\n')));
    expect(e.message.trimEnd()).toBe('FormatException: Unexpected character (at character 1)\n<html>\n^');
    expect(e.stack.split('\n')).toHaveLength(4);
  });

  it('gives the same however the text is cut, also inside a UTF-8 character', () => {
    const text = `${android(['starting'], 5326, 'I')}${android(block('تعذّر: 😀 no'))}${android(WIDGETS, 5326, 'I')}`;
    const want = read(text);
    expect(want).toHaveLength(2);
    for (let i = 1; i < text.length; i++) expect(read(text.slice(0, i), text.slice(i))).toEqual(want);
    expect(read(...text)).toEqual(want);
    // Each piece decoded on its own, as a host that reads bytes does: the cut character is lost, nothing else is.
    const bytes = Buffer.from(text);
    const ascii = (e: CapturedError) => ({ ...e, message: e.message.replace(/[^\x20-\x7e]+/g, '') });
    for (let i = 1; i < bytes.length; i++) {
      expect(read(bytes.subarray(0, i).toString(), bytes.subarray(i).toString()).map(ascii)).toEqual(want.map(ascii));
    }
  });

  it('never mixes two processes, two log levels or two streams', () => {
    const a = android(block('from A'), 100).split(/(?<=\n)/);
    const b = android(block('from B'), 20000).split(/(?<=\n)/);
    const mixed = a.flatMap((l, i) => [l, 'I/flutter (  100): printed in between\n', 'W/ActivityManager(    9): x flutter\n', b[i]]).join('');
    expect(brief(read(mixed))).toEqual([['unhandled', 'from A', 3], ['unhandled', 'from B', 3]]);

    const r = reader();
    const text = `${block().join('\n')}\n`;
    r.feed(text.slice(0, 100), 'stderr');
    r.feed('half a li', 'stdout');
    r.feed(text.slice(100), 'stderr');
    r.feed('ne\n', 'stdout');
    expect(brief(r.errors)).toEqual([['unhandled', CAST, 3]]);
  });

  it('leaves out other Flutter apps on the phone, once it knows which process is ours', () => {
    const own = 'D/ProfileInstaller( 5326): Installing profile for com.example.app\n';
    expect(brief(read(own, android(block('ours')), android(block('theirs'), 3683)))).toEqual([['unhandled', 'ours', 3]]);
    // Flutter's tool shows these of any process, so they tell nothing.
    expect(brief(read('D/FlutterJNI( 5326): x\nW/ActivityManager( 900): flutter\n', android(block('theirs'), 3683)))).toEqual([['unhandled', 'theirs', 3]]);
    // Unfiltered logcat: many processes, no telling.
    expect(brief(read(own, 'D/EGL( 77): x\n', android(block('theirs'), 3683)))).toEqual([['unhandled', 'theirs', 3]]);
  });

  it('removes ANSI colours', () => {
    const red = (s: string) => `\x1b[38;5;196m${s}\x1b[0m`;
    expect(brief(read(`${block().map(red).join('\n')}\n`))).toEqual([['unhandled', CAST, 3]]);
    expect(read(`${red(`Another exception was thrown: \x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\ ${CAST}`)}\n`)[0].message).toBe(`link ${CAST}`);
  });

  it('is not fooled by the words in what an app prints', () => {
    for (const line of ['Caught: Unhandled Exception: x', 'see Unhandled Exception: docs', 'exception caught by me', 'EXCEPTION CAUGHT BY WIDGETS LIBRARY', '[x] Unhandled Exception: x', 'My: Another exception was thrown: x', 'Unhandled exception: in a sentence']) {
      expect([line, read(`${line}\n#0 a (package:app/a.dart:1:1)\n`, `flutter: ${line}\n`, android([line], 1, 'I'))]).toEqual([line, []]);
    }
  });

  it('ends a block at the first line that is not part of it, at the next error, or 300 ms after its last line', () => {
    const r = reader();
    r.feed(android([...block('one').slice(0, -1), 'printed']));
    expect(r.errors.map((e) => e.message)).toEqual(['one']);
    r.feed(android([...block('two').slice(0, -1), ...block('three').slice(0, -1)]));
    expect(r.errors.map((e) => e.message)).toEqual(['one', 'two']);
    r.clock.tick(IDLE_MS - 1);
    r.feed(android(['#3      main (package:app/main.dart:3:3)']));
    r.clock.tick(IDLE_MS - 1);
    expect(r.errors).toHaveLength(2);
    r.clock.tick(1);
    expect(r.errors).toHaveLength(3);
    expect(r.errors[2].stack).toContain('#3 ');
    expect(r.clock.waiting).toBe(0);
    expect(read(android(block().slice(0, 1).concat(Array.from({ length: 5000 }, (_, i) => `#${i}      f (package:app/a.dart:1:1)`))))[0].stack.split('\n')).toHaveLength(200);
  });

  it('gives what is open when the session ends, with a last line that has no newline', () => {
    const r = reader();
    r.feed(android(block()).trimEnd().slice(0, -40));
    expect(r.errors).toEqual([]);
    r.console.end();
    expect(r.errors).toHaveLength(1);
    expect(r.clock.waiting).toBe(0);
  });
});

describe('framework errors as text', () => {
  const widgets = { at: 0, source: 'flutter', message: 'خطأ: Null check operator used on a null value', library: 'widgets library', widget: 'ProfilePage', stack: `${WIDGETS[10]}\n${WIDGETS[11]}\n` };

  it('reads the first one', () => {
    expect(read(android(WIDGETS, 5326, 'I'))).toEqual([widgets]);
    expect(read(WIDGETS.map((l) => `flutter: ${l}\r\n`).join(''))).toEqual([widgets]);
    expect(read(`${WIDGETS.join('\n')}\n`)).toEqual([widgets]);
  });

  it('reads the later ones, which are one line', () => {
    expect(read(android(['Another exception was thrown: Bad state: No element', 'printed'], 1, 'I'))).toEqual([{ at: 0, source: 'flutter', message: 'Bad state: No element', stack: '' }]);
  });

  it("reads the form of Flutter's debug adapter, whose lines come on both streams", () => {
    const r = reader();
    r.feed('\n════════ Exception caught by widgets library ═══════════════════════════════════\n', 'stderr');
    r.feed('The following _TypeError was thrown building FutureBuilder<User>(dirty, state: _FutureBuilderState<User>#2835e):\n', 'stdout');
    r.feed('Null check operator used on a null value\n', 'stderr');
    r.feed('\nThe relevant error-causing widget was:\n    FutureBuilder<User> FutureBuilder:file:///work/app/lib/main.dart:21:41\n\nWhen the exception was thrown, this was the stack:\n', 'stdout');
    r.feed('#0      ProfileLoader.build.<anonymous closure> (package:app/main.dart:23:98)\n', 'stdout');
    r.feed('════════════════════════════════════════════════════════════════════════════════\n', 'stderr');
    // a later one
    r.feed('\n════════ Exception caught by gesture ═══════════════════════════════════════════\n', 'stderr');
    r.feed('Bad state: No element\n', 'stderr');
    r.feed('════════════════════════════════════════════════════════════════════════════════\n', 'stderr');
    expect(r.errors).toEqual([
      { at: 0, source: 'flutter', message: 'Null check operator used on a null value', library: 'widgets library', widget: 'FutureBuilder<User>', stack: '#0      ProfileLoader.build.<anonymous closure> (package:app/main.dart:23:98)\n' },
      { at: 0, source: 'flutter', message: 'Bad state: No element', library: 'gesture', stack: '' },
    ]);
  });

  it("keeps only the error's own stack", () => {
    const lines = [...WIDGETS.slice(0, 13), '', 'The ticker was created by:', '#0      other (package:app/other.dart:1:1)', '', WIDGETS[14]];
    expect(read(`${lines.join('\n')}\n`)).toEqual([widgets]);
  });
});

// CONTRACTS §27.8: Flutter takes `FormatException: ` off the message, because the sentence before it names the class.
describe('the class of a framework error', () => {
  const said = (first: string, message = 'Unexpected character (at character 1)') => read(['══╡ EXCEPTION CAUGHT BY IMAGE RESOURCE SERVICE ╞══════', first, message, '', '════════════════', ''].join('\n'))[0]?.message.trim();

  it('is put back before the message', () => {
    expect(said('The following FormatException was thrown building X(dirty):')).toBe('FormatException: Unexpected character (at character 1)');
    expect(said('The following StateError was thrown while handling a gesture:', 'no element')).toBe('StateError: no element');
    expect(said('The following Failure$1 object was thrown building X(dirty):', 'no')).toBe('Failure$1: no');
    // a sentence of two lines
    expect(read(['══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══════', 'The following FormatException was thrown building Page(dirty, dependencies:', '[MediaQuery], state: _PageState#226af):', 'bad', '', '══════', ''].join('\n'))[0].message.trim()).toBe('FormatException: bad');
  });

  it('not where it is there already, is no name, or is private', () => {
    expect(said('The following DioException was thrown building X(dirty):', 'DioException [bad response]: 500')).toBe('DioException [bad response]: 500');
    expect(said('The following Oops was thrown building X(dirty):', 'Oopsie: no')).toBe('Oops: Oopsie: no');
    for (const what of ['assertion', 'message', '_TypeError', '_Exception object']) expect(said(`The following ${what} was thrown building X(dirty):`, 'broken'), what).toBe('broken');
    expect(said(`The following ${'X'.repeat(300)} was thrown building X(dirty):`, 'broken')).toBe('broken');
    expect(said('Something else was thrown:', 'broken')).toBe('Something else was thrown:\nbroken');
  });
});

describe('how long a block stays open', () => {
  const open = (idleMs?: number) => {
    const errors: CapturedError[] = [];
    const clock = new Clock();
    const c = new ConsoleErrors({ onError: (e) => errors.push(e), now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, ...(idleMs === undefined ? {} : { idleMs }) });
    return { c, clock, errors };
  };
  it.each([undefined, 3000])('idleMs %s', (idleMs) => {
    const want = idleMs ?? IDLE_MS;
    const { c, clock, errors } = open(idleMs);
    c.feed(`${ENGINE}Unhandled Exception: one\n${FRAMES[0]}\n`);
    clock.tick(want - 1);
    expect(errors).toEqual([]);
    c.feed(`${FRAMES[1]}\n`); // still the same error: the time begins again
    clock.tick(want - 1);
    expect(errors).toEqual([]);
    clock.tick(1);
    expect(brief(errors)).toEqual([['unhandled', 'one', 2]]);
    expect(clock.waiting).toBe(0);
  });
});

describe('hostile console text', () => {
  it('cuts a line of 10 MB', async () => {
    const r = reader();
    const long = `${ENGINE}Unhandled Exception: ${'x'.repeat(10 * 1024 * 1024)}`;
    await expectWithin(() => {
      for (let i = 0; i < long.length; i += 65536) r.feed(long.slice(i, i + 65536));
      r.feed(`\n${FRAMES.join('\n')}\n\n`);
    }, 100, 1);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].message.length).toBeLessThanOrEqual(MAX_LINE);
    expect(r.errors[0].stack.split('\n')).toHaveLength(4);
  });

  it('takes time in proportion to the text, whatever it is', async () => {
    const kinds: Record<string, (n: number) => string> = {
      'short lines': (n) => 'I/flutter ( 5326): x\n'.repeat(n / 21),
      'frames without an error': (n) => `${FRAMES[0]}\n`.repeat(n / 56),
      'errors': (n) => `Unhandled Exception: x\n${FRAMES[0]}\n`.repeat(n / 79),
      'open brackets': (n) => `E/${'('.repeat(4000)}\n`.repeat(n / 4003),
      'spaces': (n) => `Unhandled Exception:${' '.repeat(4000)}\n`.repeat(n / 4021),
      'escapes': (n) => `${'\x1b]'.repeat(2000)}\n`.repeat(n / 4001),
      'escapes with numbers': (n) => `${'\x1b[1;1;1;1'.repeat(400)}\n`.repeat(n / 3601),
      'boxes': (n) => `${'═'.repeat(4000)}\n`.repeat(n / 4001),
      'headers': (n) => '══ EXCEPTION CAUGHT BY X ══\nThe following ((((\n'.repeat(n / 47),
      'one frame-like line': (n) => `package:${'a '.repeat(n / 2)}\n`,
      'pids': (n) => Array.from({ length: Math.floor(n / 45) }, (_, i) => `E/flutter (${String(i).padStart(5)}): Unhandled Exception: x\n`).join(''),
    };
    for (const [name, make] of Object.entries(kinds)) {
      const run = (text: string) => () => void read(text);
      const [small, large] = [make(200_000), make(1_600_000)];
      // 8 × the text: 8 × the time, not 64 ×. These take a few ms: another process can get in the way of three runs in a row.
      let a = Infinity, b = Infinity;
      const ok = () => b <= Math.max(a, 1) * 30;
      for (let i = 0; i < 8 && !ok(); i++) {
        a = Math.min(a, await bestOf(run(small), 1));
        b = Math.min(b, await bestOf(run(large), 1));
      }
      expect([name, ok()]).toEqual([name, true]);
    }
  });

  it('keeps few blocks open', () => {
    const r = reader();
    r.feed(Array.from({ length: 50 }, (_, i) => `E/flutter (${1000 + i}): Unhandled Exception: ${i}\n`).join(''));
    expect(r.errors).toHaveLength(42);
    r.clock.tick(IDLE_MS);
    expect(r.errors).toHaveLength(50);
  });
});
