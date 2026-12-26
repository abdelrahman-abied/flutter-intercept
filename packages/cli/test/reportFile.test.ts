import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileReporterProblem, ReportFile } from '../src/reportFile';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-report-file-')));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** An SDK whose `flutter test` has these options. */
function sdk(name: string, options = "..addOption('file-reporter')"): string {
  const commands = path.join(dir, name, 'packages', 'flutter_tools', 'lib', 'src', 'commands');
  fs.mkdirSync(commands, { recursive: true });
  fs.writeFileSync(path.join(commands, 'test.dart'), `argParser..addOption('reporter')${options};`);
  fs.mkdirSync(path.join(dir, name, 'bin'));
  const file = path.join(dir, name, 'bin', 'flutter');
  fs.writeFileSync(file, '');
  return file;
}

describe('fileReporterProblem (CONTRACTS §27.6)', () => {
  const problem = (flutter: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => fileReporterProblem({ flutter, env, projectRoot: dir, args });

  it('finds the SDK by path, on PATH (the first one) and through a link', () => {
    const now = sdk('now');
    const old = sdk('old', '');
    expect(problem(now)).toBeUndefined();
    expect(problem(path.join('.', 'now', 'bin', 'flutter'))).toBeUndefined();
    expect(problem(old)).toBe('this Flutter has no --file-reporter (it needs 3.10 or later)');
    const PATH = (...files: string[]) => ({ PATH: ['', path.join(dir, 'none'), ...files.map((f) => path.dirname(f))].join(path.delimiter) });
    expect(problem('flutter', [], PATH(now, old))).toBeUndefined();
    expect(problem('flutter', [], PATH(old, now))).toContain('3.10');
    fs.mkdirSync(path.join(dir, 'links'));
    fs.symlinkSync(now, path.join(dir, 'links', 'flutter'));
    expect(problem('flutter', [], PATH(path.join(dir, 'links', 'flutter')))).toBeUndefined();
  });

  it('does not guess for a wrapper script, or when there is no flutter', () => {
    fs.mkdirSync(path.join(dir, 'shims'));
    fs.writeFileSync(path.join(dir, 'shims', 'flutter'), '#!/bin/sh\n');
    expect(problem(path.join(dir, 'shims', 'flutter'))).toBe('the Flutter SDK of flutter was not found');
    expect(problem('flutter')).toContain('was not found');
  });

  it("leaves the user's own file reporter alone", () => {
    const flutter = sdk('now');
    expect(problem(flutter, ['--file-reporter', 'json:out.json'])).toBe('--file-reporter is already used');
    expect(problem(flutter, ['--file-reporter=json:out.json'])).toBe('--file-reporter is already used');
    expect(problem(flutter, ['-r', 'expanded', '--name=--file-reporter'])).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'dart_test.yaml'), 'tags:\n  slow:\n# file_reporters: no\n');
    expect(problem(flutter)).toBeUndefined();
    fs.appendFileSync(path.join(dir, 'dart_test.yaml'), 'file_reporters:\n  json: reports/tests.json\n');
    expect(problem(flutter)).toBe('dart_test.yaml has file_reporters');
  });
});

describe('ReportFile', () => {
  it('is readable by the user only, and is read while it grows', async () => {
    vi.useFakeTimers();
    const got: string[] = [];
    const report = new ReportFile(dir, (c) => got.push(c.toString()));
    expect(report.args).toEqual(['--file-reporter', `json:${report.file}`]);
    if (process.platform !== 'win32') expect(fs.statSync(report.file).mode & 0o777).toBe(0o600);
    report.follow();
    fs.appendFileSync(report.file, 'one\ntw');
    vi.advanceTimersByTime(300);
    expect(got).toEqual(['one\ntw']);
    vi.advanceTimersByTime(300);
    fs.appendFileSync(report.file, 'o\n');
    vi.advanceTimersByTime(300);
    expect(got).toEqual(['one\ntw', 'o\n']);
    report.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads what is left in parts, and stands a file that is gone', async () => {
    let size = 0;
    let most = 0;
    const report = new ReportFile(dir, (c) => {
      size += c.length;
      most = Math.max(most, c.length);
    });
    fs.appendFileSync(report.file, 'x'.repeat(2_500_000));
    await report.rest();
    expect([size, most]).toEqual([2_500_000, 1024 * 1024]);
    fs.rmSync(report.file);
    await report.rest();
    expect(size).toBe(2_500_000);
  });
});
