import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import type { AppError } from '../../src/errors';
import { startService } from './fixtures/errors/load';
import { expectWithin } from './timing';

const ENGINE = '[ERROR:flutter/runtime/dart_vm_initializer.cc(40)] Unhandled Exception: ';
const CAST = "type 'Null' is not a subtype of type 'String' in type cast";
const thrown = (message: string, line = 4) => `${ENGINE}${message}\n#0      new User.fromJson (package:app/user.dart:${line}:20)\n#1      Api.user (package:app/api.dart:15:17)\n<asynchronous suspension>\n\n`;
const event = (message: string, extra: object[] = []) => ({ description: 'Exception caught by widgets library', properties: [{ type: 'ErrorSummary', description: message }, ...extra] });
const text = (message: string) => `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══════\nThe following _TypeError was thrown building X(dirty):\n${message}\n\n═══════════════════\n`;
const user = (id: string, start: number, end: number, name: unknown, extra: Partial<Exchange> = {}): Exchange => ({
  id, method: 'GET', url: `https://api.test/${id}`, startedAt: start, durationMs: end - start, requestHeaders: {}, status: 200, state: 'completed', responseBody: { text: JSON.stringify({ name }), encoding: 'utf8' }, ...extra,
});
const source = { frames: [{ fn: 'Api.user', uri: 'package:app/api.dart', line: 14, column: 3 }], appFrame: 0 };
const NAME_LINE = "      json['name'] as String,"; // `as` is column 20
const withName = { sourceLine: (_: string, n: number) => (n === 4 ? NAME_LINE : undefined) };
const links = (e: AppError) => e.links.map((l) => `${l.confidence} ${l.exchangeId}`);

function started(over: Parameters<typeof startService>[0] = {}) {
  const s = startService(over);
  s.clock.t = 1000;
  s.service.sessionStarted('s');
  return { ...s, print: (t: string) => s.service.console('s', t) };
}

describe('app errors', () => {
  it('keeps message, frames, app frame and times', () => {
    const { service, print } = started();
    print(thrown(CAST).replace('#1 ', '#1      _registerUnaryCallback (file:///work/app/.dart_tool/flutter_intercept/entry_lib__main.dart:1:1)\n#2 '));
    expect(service.errors()).toEqual([
      {
        id: 'err-1', at: 1000, lastAt: 1000, count: 1, sessionId: 's', source: 'unhandled', message: CAST,
        frames: [{ fn: 'new User.fromJson', uri: 'package:app/user.dart', line: 4, column: 20 }, { fn: 'Api.user', uri: 'package:app/api.dart', line: 15, column: 17 }],
        appFrame: 0, links: [],
      },
    ]);
  });

  it('cleans and bounds what the app sent', () => {
    const { service, print } = started();
    print(`${ENGINE}a\u202e\x07b\x1b[31m${'x'.repeat(3000)}\n${Array.from({ length: 100 }, (_, i) => `#${i} f${i} (package:app/a.dart:${i + 1}:1)`).join('\n')}\n\n`);
    service.flutterError('s', { description: `Exception caught by ${'l'.repeat(190)}`, properties: [{ type: 'ErrorSummary', description: 'y'.repeat(1e6) }, { name: 'The relevant error-causing widget was', children: [{ description: `W${'w'.repeat(500)} W:file:///a:1:1` }] }] });
    const [a, b] = service.errors();
    expect(a.message).toMatch(/^abx+$/);
    expect(a.message).toHaveLength(2000);
    expect(a.frames).toHaveLength(60);
    expect(b.message).toHaveLength(2000);
    expect(b.widget).toHaveLength(200);
  });

  it("keeps no more of a stack than its frames' names (REVIEW-18 #9)", () => {
    const { service, print } = started();
    const long = 'z'.repeat(900);
    print(`${ENGINE}x\n#0      ${long} (package:app/${long}.dart:1:5)\n\n`);
    expect(service.errors()[0].frames).toEqual([{ fn: 'z'.repeat(500), uri: `package:app/${'z'.repeat(488)}`, line: 1, column: 5 }]);

    // The heap itself: only where the test runner can collect garbage.
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const heap = () => (gc(), process.memoryUsage().heapUsed / 2 ** 20);
    const before = heap();
    for (let e = 0; e < 100; e++) print(`${ENGINE}x${e}\n#0      Foo.bar (package:app/some_file_${e}.dart:1:5)\n${`#1 ${'z'.repeat(4000)}${e}\n`.repeat(190)}\n`);
    expect(service.errors()).toHaveLength(100);
    expect(heap() - before).toBeLessThan(15); // was 76
  });

  it('counts an error that comes again', async () => {
    const { service, print, clock } = started();
    let changes = 0;
    service.onDidChange(() => changes++);
    await expectWithin(() => print(thrown(CAST).repeat(1000)), 150, 1);
    clock.tick(50);
    print(thrown(CAST));
    expect(service.errors()).toHaveLength(1);
    expect(service.errors()[0]).toMatchObject({ id: 'err-1', count: 1001, at: 1000, lastAt: 1050 });
    print(thrown(CAST, 5)); // another line
    print(thrown('Bad state: x'));
    print(thrown('disposed: _AState#1a2b3'));
    print(thrown('disposed: _AState#c4d5e'));
    expect(service.errors().map((e) => e.count)).toEqual([1001, 1, 1, 2]);
    clock.tick(10_000);
    expect(changes).toBeLessThanOrEqual(3);
    expect(clock.waiting).toBe(0);
  });

  it('keeps 100, and drops the one that has been quiet the longest', () => {
    const { service, print, clock } = started();
    for (let i = 0; i < 120; i++) {
      clock.tick(1);
      print(thrown(`Bad state: ${i}`));
      print(thrown('Bad state: 0'));
    }
    const all = service.errors();
    expect(all).toHaveLength(100);
    expect(all[0]).toMatchObject({ message: 'Bad state: 0', count: 121 });
    expect(all[1].message).toBe('Bad state: 21');
    expect(all.map((e) => e.at)).toEqual(all.map((e) => e.at).sort((a, b) => a - b));
  });

  it('an app the debugger stopped at the error: its cause is looked for at the time of the stop', () => {
    // `throw HttpException('… 503')`: that status is a fact for 3 s after the answer; the error is printed after Continue.
    const status = (over: { stop?: 'exception' | 'other'; wait?: number; early?: boolean; before?: number }) => {
      const { service, print, clock, exchanges } = started();
      exchanges.push(user('a', 1000, 1100, 'x', { status: 503 }));
      clock.to(1110);
      for (let i = 0; i < 2 && over.before !== undefined; i++) {
        service.stopped('s', 'exception');
        clock.tick(8000);
        service.stopped('s', undefined);
        clock.tick(over.before);
      }
      if (over.stop) service.stopped('s', over.stop);
      clock.to(61_110);
      if (over.early) print(thrown('Exception: status code 503')); // the console can be faster than the VM service
      service.stopped('s', undefined);
      clock.to(61_110 + (over.wait ?? 60));
      if (!over.early) print(thrown('Exception: status code 503'));
      clock.tick(5000);
      const [first] = service.errors();
      expect(first.at).toBe(61_110 + (over.early ? 0 : over.wait ?? 60)); // when it was read, as ever
      print(thrown('Exception: status code 503', 5)); // another one later is not that error
      clock.tick(5000);
      expect(links(service.errors()[1])).toEqual([]);
      return links(first);
    };
    expect(status({ stop: 'exception' })).toEqual(['likely a']);
    expect(status({ stop: 'exception', early: true })).toEqual(['likely a']);
    expect(status({ stop: 'exception', before: 20 })).toEqual(['likely a']); // three stops for one error, as in a real app
    expect(status({ stop: 'exception', before: 600 })).toEqual([]); // that is another error
    expect(status({ stop: 'exception', wait: 600 })).toEqual([]);
    expect(status({ stop: 'other' })).toEqual([]);
    expect(status({})).toEqual([]);
  });

  it('a framework error after a stop is looked at in its own time first, and leaves the stop to the uncaught one', () => {
    const { service, print, clock, exchanges } = started();
    const wrong = { status: 503 };
    exchanges.push(user('a', 1000, 1100, 'x', wrong));
    clock.to(1110);
    service.stopped('s', 'exception');
    exchanges.push(user('b', 1110, 61_000, 'x', wrong)); // answered while the app stood still
    clock.to(61_110);
    service.stopped('s', undefined);
    clock.tick(10);
    service.flutterError('s', event('Exception: status code 503'));
    print(thrown('Exception: status code 503'));
    clock.tick(5000);
    expect(service.errors().map((e) => [e.source, ...links(e)])).toEqual([['flutter', 'likely b'], ['unhandled', 'likely a']]);
  });

  it('two uncaught errors, each with its own stop', () => {
    const { service, print, clock, exchanges } = started();
    exchanges.push(user('a', 1000, 1100, 'x', { status: 503 }));
    clock.to(1110);
    service.stopped('s', 'exception');
    clock.tick(8000);
    service.stopped('s', undefined);
    exchanges.push(user('b', clock.t, clock.t + 5, 'x', { status: 404 }));
    clock.tick(10);
    service.stopped('s', 'exception'); // the second is there before the first was read
    print(thrown('Exception: status code 503'));
    clock.tick(8000);
    service.stopped('s', undefined);
    print(thrown('Exception: status code 404', 9));
    clock.tick(5000);
    expect(service.errors().map(links)).toEqual([['likely a'], ['likely b']]);
  });

  it('is a new error after a hot restart, as far as the requests tell', () => {
    const { service, print, clock, exchanges } = started();
    exchanges.push(user('a', 1000, 1001, 'x', { run: 'r1' }), user('b', 5000, 5001, 'x', { run: 'r2' }));
    clock.to(1100);
    print(thrown(CAST));
    print(thrown(CAST));
    clock.to(6000);
    print(thrown(CAST));
    expect(service.errors().map((e) => [e.id, e.count])).toEqual([['err-1', 2], ['err-2', 1]]);
    // two devices at once: their requests are mixed, so nothing is concluded
    service.sessionStarted('t');
    exchanges.push(user('c', 6001, 6002, 'x', { run: 'r3' }));
    clock.to(7000);
    print(thrown(CAST));
    expect(service.errors().map((e) => e.count)).toEqual([3, 1]); // no third entry
  });

  it('knows its sessions', () => {
    const { service, print, clock } = started();
    service.console('unknown', thrown(CAST));
    service.flutterError('unknown', event('x'));
    service.structured('unknown', true);
    expect(service.errors()).toEqual([]);
    print(thrown(CAST).trimEnd());
    service.sessionEnded('s');
    print(thrown('late'));
    expect(service.errors().map((e) => e.message)).toEqual([CAST]);
    service.sessionStarted('s');
    print(thrown(CAST));
    expect(service.errors().map((e) => e.count)).toEqual([1, 1]); // another launch
    print(thrown('open').trimEnd());
    service.sessionStarted('s'); // started again without an end
    expect(service.errors()).toHaveLength(3);
    clock.tick(5000);
    expect(clock.waiting).toBe(0);
  });
});

describe('framework errors from two places', () => {
  it('come from the text while the VM service is not read', () => {
    const { service, print } = started();
    print(text('A'));
    print('Another exception was thrown: B\n');
    expect(service.errors().map((e) => [e.source, e.message, e.library, e.widget])).toEqual([['flutter', 'A', 'widgets library', 'X'], ['flutter', 'B', undefined, undefined]]);
  });

  it('come from the events, once', () => {
    const { service, print, clock } = started();
    service.structured('s', true);
    print(text('A')); // the debug adapter prints it as well, and its event may take a moment
    clock.tick(900);
    service.flutterError('s', event('A'));
    print(text('A'));
    print(thrown(CAST)); // uncaught ones are only ever in the text
    clock.tick(5000);
    expect(service.errors().map((e) => [e.message, e.count])).toEqual([['A', 1], [CAST, 1]]);
  });

  // CONTRACTS §27.8
  it('both name the class of the error', () => {
    const { service, print } = started();
    print(text('bad').replace('_TypeError', 'FormatException'));
    service.structured('s', true);
    const said = (cls: string) => event('bad', [{ type: 'ErrorDescription', description: `The following ${cls} was thrown building X(dirty):` }]);
    service.flutterError('s', said('FormatException'));
    service.flutterError('s', said('_TypeError'));
    expect(service.errors().map((e) => [e.message, e.widget, e.count])).toEqual([['FormatException: bad', 'X', 2], ['bad', 'X', 1]]);
  });

  it('come from the text when the stream is read but this app sends no events, or stops being read', () => {
    const { service, print, clock } = started();
    service.structured('s', true);
    print(text('A'));
    expect(service.errors()).toEqual([]);
    clock.tick(1000);
    expect(service.errors()).toMatchObject([{ message: 'A', at: 1000 }]);
    service.flutterError('s', event('B'));
    service.structured('s', false);
    print(text('C'));
    expect(service.errors().map((e) => e.message)).toEqual(['A', 'B', 'C']);
  });
});

// CONTRACTS §27.2: two apps run side by side.
describe('whose requests an error is linked to', () => {
  const two = [user('mine', 900, 990, null, { app: 'android:1' }), user('other', 900, 995, null, { app: 'ios:2' }), user('nobody', 900, 980, null)];

  it('those of its own app, and those that name none', () => {
    const { service, print, exchanges, clock } = started(withName);
    exchanges.push(...two);
    service.appIs('s', 'android:1');
    print(thrown(CAST));
    clock.tick(5000);
    const [e] = service.errors();
    expect(e.app).toBe('android:1');
    expect(e.links.map((l) => l.exchangeId).sort()).toEqual(['mine', 'nobody']);
  });

  it('all of them while nobody knows which app it is', () => {
    const { service, print, exchanges, clock } = started(withName);
    exchanges.push(...two);
    print(thrown(CAST));
    clock.tick(5000);
    const [e] = service.errors();
    expect(e).not.toHaveProperty('app');
    expect(e.links.map((l) => l.exchangeId)).toContain('other');
  });

  it('an error from before the app was known gets its name, and loses what was another app\'s', () => {
    const { service, print, exchanges, clock } = started(withName);
    exchanges.push(...two);
    print(thrown(CAST));
    clock.tick(5000);
    const told: AppError[][] = [];
    service.onDidChange(() => told.push(service.errors()));
    service.appIs('s', 'android:1');
    clock.tick(5000);
    expect(told.length).toBeGreaterThan(0);
    expect(service.errors()[0].app).toBe('android:1');
    expect(service.errors()[0].links.map((l) => l.exchangeId).sort()).toEqual(['mine', 'nobody']);
    expect(clock.waiting).toBe(0);
  });

  it('a request whose app is known only later goes too, when the error comes again', () => {
    const { service, print, exchanges, clock } = started(withName);
    service.appIs('s', 'android:1');
    exchanges.push(user('late', 900, 990, null));
    print(thrown(CAST));
    clock.tick(5000);
    expect(service.errors()[0].links.map((l) => l.exchangeId)).toEqual(['late']);
    exchanges[0] = { ...exchanges[0], app: 'ios:2' };
    exchanges.push(user('mine', clock.t - 50, clock.t - 10, null, { app: 'android:1' }));
    print(thrown(CAST));
    clock.tick(5000);
    expect(service.errors()).toHaveLength(1);
    expect(service.errors()[0].links.map((l) => l.exchangeId)).toEqual(['mine']);
  });

  it('another process in the same session: a new error, and the old one keeps its app', () => {
    const { service, print, clock } = started();
    service.appIs('s', 'android:1');
    print(thrown(CAST));
    clock.tick(5000);
    service.appIs('s', undefined); // gone: what it printed last is still its own
    print(thrown(CAST));
    clock.tick(5000);
    expect(service.errors().map((e) => [e.app, e.count])).toEqual([['android:1', 2]]);
    service.appIs('s', 'android:2');
    print(thrown(CAST));
    clock.tick(5000);
    expect(service.errors().map((e) => [e.app, e.count])).toEqual([['android:1', 2], ['android:2', 1]]);
    service.appIs('unknown', 'android:3');
    expect(service.errors()).toHaveLength(2);
  });
});

describe('links in time', () => {
  it('waits for the answer and for the source', () => {
    const { service, print, clock, exchanges } = started(withName);
    // recorded a moment after the app has it
    exchanges.push(user('a', 900, 1030, null));
    print(thrown(CAST));
    clock.tick(299);
    expect(links(service.errors()[0])).toEqual([]);
    clock.tick(1);
    expect(links(service.errors()[0])).toEqual(['likely a']);
  });

  it('looks once more after 2 s: the function arrived by then, and decides', () => {
    const { service, print, clock, exchanges } = started(withName);
    exchanges.push(user('a', 900, 940, null), user('b', 900, 950, null));
    print(thrown(CAST));
    clock.tick(300);
    expect(links(service.errors()[0])).toEqual(['possible b', 'possible a']);
    exchanges[0] = { ...exchanges[0], source };
    clock.tick(1699);
    expect(links(service.errors()[0])).toHaveLength(2);
    clock.tick(1);
    expect(links(service.errors()[0])).toEqual(['likely a']);
    expect(clock.waiting).toBe(0); // twice, not for ever
  });

  it('adds the response behind the same error later, the newest first', () => {
    const { service, print, clock, exchanges } = started(withName);
    const url = (n: number) => ({ url: `https://api.test/users/${n}` });
    exchanges.push(user('a', 900, 940, null, url(1)), user('b', 9000, 9050, null, url(2)), user('c', 20_000, 20_050, 'fine', url(3)));
    print(thrown(CAST));
    clock.to(9100);
    print(thrown(CAST));
    clock.to(9500);
    expect(service.errors()).toMatchObject([{ count: 2, at: 1000, lastAt: 9100 }]);
    expect(links(service.errors()[0])).toEqual(['likely b', 'likely a']);
    clock.to(150_000); // c is too old, and nothing else came
    print(thrown(CAST));
    clock.tick(5000);
    expect(links(service.errors()[0])).toEqual(['likely b', 'likely a']);
  });

  it('shows what else may explain it, when it comes again', () => {
    const { service, print, clock, exchanges } = started(withName);
    exchanges.push(user('a', 900, 940, null), user('b', 9000, 9050, null), user('call', 9000, 9060, 'fine', { source }));
    print(thrown(CAST));
    clock.to(9100);
    print(thrown(CAST)); // the old answer, built again, or the new one of another endpoint: nobody can say
    clock.tick(5000);
    expect(links(service.errors()[0])).toEqual(['likely a', 'possible b']);
  });

  it('looks at an error that never stops once every 2 s', () => {
    let looks = 0;
    const { print, clock, service } = started({ ...withName, exchanges: () => (looks++, []) });
    for (let i = 0; i < 1000; i++) {
      clock.tick(16);
      print(thrown(CAST));
    }
    const forRuns = 16_000 / 100; // which run it is, asked at most every 100 ms
    expect(looks).toBeLessThanOrEqual(forRuns + 2 * (16 / 2) + 3);
    service.sessionEnded('s');
    clock.tick(10_000);
    expect(clock.waiting).toBe(0);
  });

  it('rests after slow work', () => {
    let slow = 0;
    const at: number[] = [];
    const s = started({
      sourceLine: () => {
        at.push(s.clock.t);
        s.clock.t += 20; // a slow disk
        slow++;
        return undefined;
      },
    });
    for (let i = 0; i < 20; i++) s.print(thrown(CAST, i + 1));
    s.exchanges.push(user('a', 900, 940, null));
    s.clock.tick(20_000);
    expect(slow).toBe(40);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(180);
  });

  it('survives what the host or a listener throws', () => {
    const gone = () => { throw new Error('gone'); };
    const s = started({ exchanges: gone, appPackages: gone, sourceLine: gone });
    expect(() => s.print(thrown(CAST))).not.toThrow();
    const ok: number[] = [];
    s.service.onDidChange(() => { throw new Error('listener'); });
    s.service.onDidChange(() => ok.push(1));
    s.clock.tick(5000);
    expect(ok.length).toBeGreaterThan(0);
    expect(s.logged.join('\n')).toMatch(/gone[^]*listener/);
    expect(s.service.errors()).toHaveLength(1);
  });
});

describe('changes', () => {
  it('are told at most every 250 ms, never inside the call', () => {
    const { service, print, clock } = started();
    const at: number[] = [];
    const sub = service.onDidChange(() => at.push(clock.t));
    print(thrown('a'));
    print(thrown('b'));
    expect(at).toEqual([]);
    for (let i = 0; i < 100; i++) {
      clock.tick(10);
      print(thrown(`c${i}`));
    }
    expect(at.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(250);
    sub.dispose();
    const before = at.length;
    clock.tick(5000);
    expect(at).toHaveLength(before);
  });

  it('leave unchanged entries as the same objects', () => {
    const { service, print } = started();
    print(thrown('a'));
    print(thrown('b'));
    const [a, b] = service.errors();
    print(thrown('b'));
    expect(service.errors()[0]).toBe(a);
    expect(service.errors()[1]).not.toBe(b);
    expect(b.count).toBe(1);
  });

  it('clear drops what is not listed yet (REVIEW-18 #13)', () => {
    const { service, print, clock } = started();
    service.structured('s', true);
    print(text('held for its event'));
    service.clear();
    clock.tick(5000);
    expect(service.errors()).toEqual([]);
    print(thrown('still open').trimEnd() + '\n');
    service.clear();
    clock.tick(5000);
    expect(service.errors()).toEqual([]);
    print(text('after')); // and what comes then is listed
    clock.tick(5000);
    expect(service.errors().map((e) => e.message)).toEqual(['after']);
  });

  it('clear and dispose stop everything', () => {
    const { service, print, clock, exchanges } = started(withName);
    exchanges.push(user('a', 900, 940, null));
    let changes = 0;
    service.onDidChange(() => changes++);
    print(thrown(CAST));
    service.clear();
    expect(service.errors()).toEqual([]);
    clock.tick(5000);
    expect([changes, clock.waiting]).toEqual([1, 0]);
    service.clear();
    expect(clock.waiting).toBe(0);
    print(thrown(CAST));
    expect(service.errors()[0]).toMatchObject({ id: 'err-2', count: 1 });
    print(thrown('open').trimEnd());
    service.structured('s', true);
    print(text('held'));
    service.dispose();
    service.dispose();
    expect(clock.waiting).toBe(0);
    service.sessionStarted('s');
    print(thrown(CAST));
    expect(service.errors()).toEqual([]);
  });

  it('costs little when an app floods the console with different errors', async () => {
    const flood = () => {
      const { service, print } = started();
      let s = '';
      for (let i = 0; i < 5000; i++) s += thrown(`Bad state: ${i}`);
      print(s);
      expect(service.errors()).toHaveLength(100);
    };
    await expectWithin(flood, 500, 2);
  });
});
