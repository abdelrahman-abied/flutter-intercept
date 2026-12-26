// CONTRACTS §26.5: the generated screen_flutter.dart against the real Flutter framework, in a scratch project
// (`flutter test`, headless, offline). Skipped where there is no Flutter SDK (CI has Dart only) or no cached packages.
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dependsOnFlutter, entrySha, isGeneratedEntry, planEntry, writeEntry } from '../../src/entry/generator';
import { SCREEN_FLUTTER, SCREEN_NONE } from '../../src/entry/screen';
import { ENTRY_ROOT_LIB } from '../../src/vm/isolates';
import { TIME_SCALE } from './timing';

const hasFlutter = (process.env.PATH ?? '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, process.platform === 'win32' ? 'flutter.bat' : 'flutter')));
const CA = '-----BEGIN CERTIFICATE-----\nTUlJQ0FBQUE=\n-----END CERTIFICATE-----\n';

const run = (cmd: string, args: string[], cwd: string) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(cmd, args, { cwd });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ code: -1, out: String(e) }));
    p.on('close', (code) => resolve({ code, out }));
  });

const FLUTTER = 'dependencies:\n  flutter:\n    sdk: flutter\n';

/** A project with this pubspec tail, and the plan for its lib/main.dart. */
function project(tail: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-beside-'));
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'pubspec.yaml'), `name: my_app\n${tail}`);
  const program = path.join(root, 'lib', 'main.dart');
  fs.writeFileSync(program, 'void main() {}\n');
  const dir = path.join(root, '.dart_tool', 'flutter_intercept');
  return { root, dir, plan: () => planEntry({ program, proxyPort: 9, caCertPem: CA })!, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe('the files beside the entry (CONTRACTS §26.5)', () => {
  it('a Flutter project gets both, and the entry picks one by dart:ui', async () => {
    const p = project(FLUTTER);
    try {
      const plan = p.plan();
      expect(plan.content).toContain("import 'screen_none.dart' if (dart.library.ui) 'screen_flutter.dart' as screen;");
      await writeEntry(plan);
      expect(fs.readdirSync(p.dir).sort()).toEqual(['entry_lib__main.dart', 'screen_flutter.dart', 'screen_none.dart']);
      expect(fs.readFileSync(path.join(p.dir, 'screen_flutter.dart'), 'utf8')).toBe(SCREEN_FLUTTER);
      expect(fs.readFileSync(path.join(p.dir, 'screen_none.dart'), 'utf8')).toBe(SCREEN_NONE);
    } finally {
      p.done();
    }
  });

  it('a project without the framework never names it: plain Dart, and dart:ui alone', async () => {
    for (const tail of ['dependencies:\n  http: any\n', 'dependencies:\n  sky_engine:\n    sdk: flutter\n', 'flutter:\n  uses-material-design: true\n']) {
      const p = project(tail);
      try {
        expect(dependsOnFlutter(p.root), tail).toBe(false);
        const plan = p.plan();
        expect(plan.content).toContain("import 'screen_none.dart' as screen;");
        await writeEntry(plan);
        expect(fs.readdirSync(p.dir).sort()).toEqual(['entry_lib__main.dart', 'screen_none.dart']);
      } finally {
        p.done();
      }
    }
    const p = project('dev_dependencies:\n  flutter_test:\n    sdk: flutter\n');
    expect(dependsOnFlutter(p.root)).toBe(true);
    p.done();
    expect(dependsOnFlutter(path.join(p.root, 'gone'))).toBe(false);
  });

  it('the sha covers every file, so a change in one of them forces a rebuild', () => {
    const p = project(FLUTTER);
    const plan = p.plan();
    p.done();
    const beside = plan.beside.map((b) => b.content);
    expect(plan.sha).toBe(entrySha(plan.content, ...beside));
    expect(new Set([plan.sha, entrySha(plan.content), entrySha(plan.content, beside[0], `${beside[1]} `), entrySha(plan.content, `${beside[0]} `, beside[1])]).size).toBe(4);
  });

  it('writes again only what changed, and replaces a planted link instead of writing through it', async () => {
    const p = project(FLUTTER);
    try {
      await writeEntry(p.plan());
      const old = new Date(2020, 0, 1);
      for (const n of fs.readdirSync(p.dir)) fs.utimesSync(path.join(p.dir, n), old, old);
      fs.appendFileSync(path.join(p.dir, 'screen_none.dart'), '// edited');
      const own = path.join(p.root, 'lib', 'main.dart');
      fs.rmSync(path.join(p.dir, 'screen_flutter.dart'));
      fs.symlinkSync(own, path.join(p.dir, 'screen_flutter.dart'));
      await writeEntry(p.plan());
      expect(fs.statSync(path.join(p.dir, 'entry_lib__main.dart')).mtimeMs).toBe(old.getTime());
      expect(fs.readFileSync(path.join(p.dir, 'screen_none.dart'), 'utf8')).toBe(SCREEN_NONE);
      expect(fs.readFileSync(own, 'utf8')).toBe('void main() {}\n');
      expect(fs.lstatSync(path.join(p.dir, 'screen_flutter.dart')).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(p.dir, 'screen_flutter.dart'), 'utf8')).toBe(SCREEN_FLUTTER);
    } finally {
      p.done();
    }
  });

  it.skipIf(process.platform === 'win32')('REVIEW-18 #6: nothing is written outside the project, and a refusal says why', async () => {
    const p = project(FLUTTER);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-outside-'));
    try {
      // The folder, or the one above it, is a link.
      fs.mkdirSync(path.dirname(p.dir));
      fs.symlinkSync(outside, p.dir);
      await expect(writeEntry(p.plan())).rejects.toThrow(/flutter_intercept: it is a symbolic link/);
      fs.rmSync(path.dirname(p.dir), { recursive: true });
      fs.symlinkSync(outside, path.dirname(p.dir));
      await expect(writeEntry(p.plan())).rejects.toThrow(/\.dart_tool: it is a symbolic link/);
      expect(fs.readdirSync(outside)).toEqual([]);
      fs.rmSync(path.dirname(p.dir));
      // The entry's own path is a link to a file: the link goes, the file stays.
      const victim = path.join(outside, 'victim.txt');
      fs.writeFileSync(victim, 'keep');
      fs.mkdirSync(p.dir, { recursive: true });
      const { entryPath } = p.plan();
      fs.symlinkSync(victim, entryPath);
      await writeEntry(p.plan());
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
      expect(fs.lstatSync(entryPath).isFile()).toBe(true);
    } finally {
      p.done();
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('REVIEW-18 #6: a folder with the name of a generated file is a readable error, before anything is written', async () => {
    for (const name of ['screen_none.dart', 'screen_flutter.dart', 'entry_lib__main.dart']) {
      const p = project(FLUTTER);
      try {
        fs.mkdirSync(path.join(p.dir, name), { recursive: true });
        await expect(writeEntry(p.plan())).rejects.toThrow(`${path.join('.dart_tool', 'flutter_intercept', name)}: it is a folder; remove it`);
        expect(fs.readdirSync(p.dir)).toEqual([name]);
      } finally {
        p.done();
      }
    }
  });

  it('they are not entries: neither a program to launch nor the root library of an isolate', () => {
    for (const n of ['screen_none.dart', 'screen_flutter.dart']) {
      expect(isGeneratedEntry(`/app/.dart_tool/flutter_intercept/${n}`)).toBe(false);
      expect(ENTRY_ROOT_LIB.test(`file:///app/.dart_tool/flutter_intercept/${n}`)).toBe(false);
    }
  });

  it('nothing in them reads the arguments of a route, or uses a private or internal API', () => {
    expect(SCREEN_FLUTTER.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/arguments|\bsrc\/|_history|_debugLocked/);
    expect([...SCREEN_FLUTTER.matchAll(/^import '([^']+)'/gm)].map((m) => m[1])).toEqual(['dart:async', 'package:flutter/scheduler.dart', 'package:flutter/widgets.dart']);
  });
});

describe.skipIf(!hasFlutter)('the screen of a request (real Flutter)', () => {
  let app: string;
  let ready = false;

  beforeAll(async () => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-screen-'));
    fs.mkdirSync(path.join(app, 'lib'));
    fs.mkdirSync(path.join(app, 'test'));
    fs.writeFileSync(
      path.join(app, 'pubspec.yaml'),
      'name: screen_app\npublish_to: none\nenvironment:\n  sdk: ^3.0.0\ndependencies:\n  flutter:\n    sdk: flutter\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n',
    );
    fs.writeFileSync(path.join(app, 'lib', 'main.dart'), "import 'package:flutter/widgets.dart';\nvoid main() => runApp(const SizedBox());\n");
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'entry', 'screen_test.dart'), path.join(app, 'test', 'screen_test.dart'));
    ready = spawnSync('flutter', ['pub', 'get', '--offline'], { cwd: app }).status === 0;
    await writeEntry(planEntry({ program: path.join(app, 'lib', 'main.dart'), proxyPort: 9, caCertPem: CA })!);
  }, 120_000 * TIME_SCALE);
  afterAll(() => app && fs.rmSync(app, { recursive: true, force: true }));

  it('names the screen in every case of the widget tests', async (ctx) => {
    if (!ready) return ctx.skip();
    const { code, out } = await run('flutter', ['test', '--no-pub', 'test/screen_test.dart'], app);
    expect(code, out).toBe(0);
    expect(out).toContain('All tests passed!');
  }, 180_000 * TIME_SCALE);

  it('the entry and the files beside it analyze without a single remark', async (ctx) => {
    if (!ready) return ctx.skip();
    const dir = path.join(app, '.dart_tool', 'flutter_intercept');
    const { code, out } = await run('dart', ['analyze', '--fatal-infos', ...fs.readdirSync(dir).filter((n) => n.endsWith('.dart')).map((n) => path.join(dir, n))], app);
    expect(out).toContain('No issues found!');
    expect(code).toBe(0);
  }, 120_000 * TIME_SCALE);
});
