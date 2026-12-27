import { describe, expect, it } from 'vitest';
import { cut, hostList, hostName, plainReason } from '../../src/doctor/text';

describe('plainReason', () => {
  it.each([
    ['program is not a file', 'program is not a file'],
    ['omitTargetFlag: program is not passed to the tool', 'omitTargetFlag: program is not passed to the tool'],
    ['Dart web program (no dart:io)', 'Dart web program (no dart:io)'],
    ['program does not exist: /home/jo/app/lib/main.dart', 'program does not exist: main.dart'],
    ['program does not exist: C:\\Users\\Jo Smith\\app\\lib\\main.dart', 'program does not exist: main.dart'],
    ['program does not exist: C:/Users/Jo Smith/app/lib/main.dart', 'program does not exist: main.dart'],
    ['program does not exist: \\\\server\\share\\app\\main.dart', 'program does not exist: main.dart'],
    ["EACCES: permission denied, open '/Users/Jo Smith/x y/.dart_tool/entry.dart'", "EACCES: permission denied, open 'entry.dart'"],
    ['refusing to write "/Users/Jo Smith/a.dart" through /Users/Jo Smith/b/ (a link)', 'refusing to write "a.dart" through b (a link)'],
    ['copy ~/work/a.txt', 'copy a.txt'],
    ['see file:///Users/jo/app/main.dart', 'see main.dart'],
    ['no entry in lib/src/main.dart here', 'no entry in main.dart here'],
    ["the launch already sets the browser's proxy (--web-browser-flag=--proxy-server=http://u:pw@203.0.113.4:8080)", "the launch already sets the browser's proxy (--web-browser-flag=--proxy-server=…)"],
    ['listen EADDRINUSE: address already in use 127.0.0.1:8899', 'listen EADDRINUSE: address already in use …'],
    ['listen on 2001:db8::7 failed', 'listen on … failed'],
    ['device 00008110-001234567890801E is gone', 'device … is gone'],
    ['device R5CT1234567 is gone', 'device … is gone'],
    ['adb -s ce0717171c3a12 failed', 'adb -s … failed'],
    ['for android-arm64 on x86_64, Flutter 3.44.1', 'for android-arm64 on x86_64, Flutter 3.44.1'],
    ['open <C:\\Users\\jo\\app> now', 'open <app> now'],
    ['*/Users/jo/app is open', '*app is open'],
    ['and/or, 5/10', 'and/or, 5/10'],
    ['the token=abcdef was wrong, password: hunter2', 'the token=… was wrong, password: …'],
    ['mail jo@corp.example about it', 'mail … about it'],
    ['Error: TypeError: a\n\tb\u0007c', 'a b c'],
    ['nothing here \u2014 really.', 'nothing here, really'],
    ['Chrome / Edge only', 'Chrome / Edge only'],
    ['', ''],
  ])('%s', (given, want) => expect(plainReason(given)).toBe(want));

  it('undefined, and what is too long', () => {
    expect(plainReason(undefined)).toBe('');
    expect(plainReason('word '.repeat(5000)).length).toBeLessThanOrEqual(160);
  });

  it('fast with hostile input', () => {
    const t = performance.now();
    for (const s of ['a/'.repeat(50_000), '/'.repeat(100_000), 'a'.repeat(100_000), "'/a ".repeat(30_000), '1.'.repeat(50_000), ':'.repeat(100_000), 'a.b-'.repeat(30_000), '@a'.repeat(50_000)]) plainReason(s);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

it('hosts', () => {
  expect([hostName('API.Example.'), hostName('localhost'), hostName('203.0.113.1'), hostName('[::1]'), hostName('1.2'), hostName('a b'), hostName('')]).toEqual(['api.example', 'localhost', undefined, undefined, undefined, undefined, undefined]);
  expect([hostList([]), hostList(['a.example']), hostList(['a.example', 'a.example', 'b.example'])]).toEqual([undefined, 'a.example', 'a.example and b.example']);
});

it('cut never leaves half a character', () => {
  expect(cut('ab😀cd', 4)).toBe('ab…');
  expect(cut('abcd', 4)).toBe('abcd');
});
