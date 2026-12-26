// CONTRACTS §26.2: the app-error service as both hosts use it: the setting, the source lines, a debug adapter's output.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppErrors, createSourceLines, printedText } from '../../src/ui/appErrors';
import { fileUri } from './platform';
import { cleanUp, thrown, tmp } from './v0180.fakes';

afterEach(() => {
  cleanUp();
  vi.useRealTimers();
});

describe('source lines behind an error', () => {
  const project = () => {
    const root = path.join(tmp(), 'app');
    const write = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    };
    const dep = tmp();
    fs.mkdirSync(path.join(dep, 'lib'));
    fs.writeFileSync(path.join(dep, 'lib', 'dio.dart'), 'secret of a package\n');
    write('.dart_tool/package_config.json', JSON.stringify({
      configVersion: 2,
      packages: [{ name: 'app', rootUri: '../', packageUri: 'lib/' }, { name: 'dio', rootUri: fileUri(dep), packageUri: 'lib/' }],
    }));
    write('pubspec.yaml', 'name: app\n');
    write('lib/user.dart', "line one\r\n  name: json['name'] as String,\nlast");
    return { root, write, dep };
  };

  it('reads the project\'s own files', () => {
    const { root } = project();
    const line = createSourceLines({ projectRoots: () => [root] });
    expect(line('package:app/user.dart', 1)).toBe('line one');
    expect(line('package:app/user.dart', 2)).toBe("  name: json['name'] as String,");
    expect(line(fileUri(path.join(root, 'lib/user.dart')), 3)).toBe('last');
    for (const n of [0, -1, 4, NaN]) expect(line('package:app/user.dart', n)).toBeUndefined();
  });

  it('reads nothing else, whatever the app says', () => {
    const { root, write, dep } = project();
    write('../outside.txt', 'x'); // beside the project
    const outside = path.join(tmp(), 'secret.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(root, 'lib', 'link.dart'));
    write('lib/huge.dart', 'x\n'.repeat(1024 * 1024 + 1));
    write('lib/long.dart', 'y'.repeat(5000));
    const line = createSourceLines({ projectRoots: () => [root] });
    for (const uri of [fileUri(outside), outside, 'package:app/../../outside.txt', 'package:app/%2e%2e/%2e%2e/etc/passwd', 'package:app/link.dart', 'package:dio/dio.dart', fileUri(path.join(dep, 'lib/dio.dart')), 'dart:core', 'package:app/huge.dart', 'package:app/gone.dart', '', '\0', 'file:///dev/zero']) {
      expect(line(uri, 1), uri).toBeUndefined();
    }
    expect(line('package:app/long.dart', 1)).toHaveLength(1000);
    expect(createSourceLines({ projectRoots: () => [] })('package:app/user.dart', 1)).toBeUndefined();
  });

  it('asks the disk once for the many lines of one error, and sees a saved file a second later', () => {
    const { root, write } = project();
    let t = 0;
    const roots = vi.fn(() => [root]);
    const line = createSourceLines({ projectRoots: roots, now: () => t });
    expect(line('package:app/user.dart', 1)).toBe('line one');
    write('lib/user.dart', 'changed, and longer than before the change');
    for (let i = 0; i < 60; i++) line('package:app/user.dart', 1);
    expect(line('package:app/user.dart', 1)).toBe('line one');
    expect(roots).toHaveBeenCalledTimes(1);
    t = 1001;
    expect(line('package:app/user.dart', 1)).toBe('changed, and longer than before the change');
    // a clock that was set back must not keep an old file for hours
    write('lib/user.dart', 'again');
    t = -5000;
    expect(line('package:app/user.dart', 1)).toBe('again');
  });
});

describe('the setting flutterIntercept.appErrors', () => {
  const make = (on = true) => {
    vi.useFakeTimers();
    const state = { on };
    const errors = createAppErrors({ exchanges: () => [], projectRoots: () => [], appPackages: () => [], enabled: () => state.on });
    const changes = vi.fn();
    errors.onDidChange(changes);
    const fail = async (message = 'boom') => {
      errors.console('s', thrown(message));
      await vi.advanceTimersByTimeAsync(1000);
    };
    return { errors, changes, fail, set: (v: boolean) => ((state.on = v), errors.settingChanged()) };
  };

  it('off: nothing is read; switched off: it stops and clears at once', async () => {
    const off = make(false);
    off.errors.sessionStarted('s');
    await off.fail();
    expect([off.errors.enabled, off.errors.errors(), off.changes.mock.calls.length]).toEqual([false, [], 0]);

    const on = make();
    on.errors.sessionStarted('s');
    await on.fail();
    expect(on.errors.errors()).toHaveLength(1);
    on.changes.mockClear();
    on.set(false);
    expect(on.errors.errors()).toEqual([]);
    expect(on.changes).toHaveBeenCalledTimes(1);
    await on.fail();
    expect(on.errors.errors()).toEqual([]);
  });

  it('off and on again: the ids of before are not used for other errors', async () => {
    const { errors, fail, set } = make();
    errors.sessionStarted('s');
    await fail('first');
    const [{ id }] = errors.errors();
    set(false);
    set(true);
    await fail('second');
    expect(errors.errors().map((e) => e.message)).toEqual(['second']);
    expect(errors.errors()[0].id).not.toBe(id);
  });

  it('switched on in the middle of a session: its next errors are read, with what is known of the session', async () => {
    const { errors, fail, set, changes } = make(false);
    errors.sessionStarted('s');
    errors.sessionStarted('ended');
    errors.structured('s', true);
    errors.sessionEnded('ended');
    set(true);
    await fail();
    expect(errors.errors().map((e) => e.message)).toEqual(['boom']);
    expect(changes).toHaveBeenCalled(); // the listeners from before are still there
    // structured: the framework's errors come from the VM service, so their text is held for a second (§26.2)
    errors.console('s', '══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══════\nThe following _TypeError was thrown building X:\nfrom the text\n\n════════════════\n');
    errors.console('ended', thrown('of a session that is over'));
    await vi.advanceTimersByTimeAsync(700);
    expect(errors.errors().map((e) => e.message)).toEqual(['boom']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(errors.errors().map((e) => e.message)).toEqual(['boom', 'from the text']);
  });

  it('says while the debugger has an app stopped; with two, until both run', () => {
    const { errors } = make();
    const seen: boolean[] = [];
    errors.onDidChangeAppStopped(() => seen.push(errors.appStopped));
    errors.stopped('unknown', 'exception'); // not a session of ours
    errors.sessionStarted('a');
    errors.sessionStarted('b');
    errors.stopped('a', 'other');
    errors.stopped('a', 'exception');
    errors.stopped('b', 'exception');
    errors.stopped('a', undefined);
    expect(seen).toEqual([true]);
    errors.sessionEnded('b'); // ended while it was stopped
    expect(seen).toEqual([true, false]);
  });

  // CONTRACTS §27.2
  it('says it for one app, and knows the apps again after the setting was off', async () => {
    vi.useFakeTimers();
    let on = true;
    const errors = createAppErrors({ exchanges: () => [], projectRoots: () => [], appPackages: () => ['app'], enabled: () => on });
    const told = vi.fn();
    errors.onDidChangeAppStopped(told);
    errors.sessionStarted('a');
    errors.sessionStarted('b');
    errors.appIs('a', 'android:1');
    errors.appIs('b', 'ios:2');
    errors.stopped('a', 'exception');
    expect([errors.appStopped, errors.isStopped('android:1'), errors.isStopped('ios:2'), errors.isStopped('ios:3')]).toEqual([true, true, false, false]);
    errors.stopped('b', 'other'); // nothing new for "any app", but for this one
    expect(errors.isStopped('ios:2')).toBe(true);
    expect(told).toHaveBeenCalledTimes(2);
    errors.sessionEnded('b');
    expect(errors.isStopped('ios:2')).toBe(false);
    expect(told).toHaveBeenCalledTimes(3);

    on = false;
    errors.settingChanged();
    on = true;
    errors.settingChanged();
    errors.console('a', thrown('Bad state: no'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(errors.errors().map((e) => e.app)).toEqual(['android:1']);
    errors.dispose();
  });

  it('after dispose nothing starts again', () => {
    const { errors, set } = make();
    errors.dispose();
    set(false);
    set(true);
    expect(errors.enabled).toBe(false);
  });
});

describe('a debug adapter\'s output', () => {
  const output = (body: unknown) => printedText({ type: 'event', event: 'output', body });

  it('is what the app printed', () => {
    expect(output({ category: 'stdout', output: 'a\n' })).toEqual({ text: 'a\n', stream: 'stdout' });
    expect(output({ category: 'stderr', output: 'b' })).toEqual({ text: 'b', stream: 'stderr' });
    expect(output({ category: 'console', output: 'c' })).toEqual({ text: 'c', stream: 'stdout' });
    expect(output({ output: 'd' })).toEqual({ text: 'd', stream: 'stdout' }); // the protocol's default is console
  });

  it('nothing else is read', () => {
    for (const m of [undefined, null, 5, 'x', {}, { type: 'event', event: 'stopped' }, { type: 'response', command: 'evaluate', body: { output: 'x' } }]) expect(printedText(m)).toBeUndefined();
    for (const b of [undefined, {}, { output: 5 }, { output: '' }, { category: 'telemetry', output: 'x' }, { category: 7, output: 'x' }]) expect(output(b)).toBeUndefined();
  });
});
