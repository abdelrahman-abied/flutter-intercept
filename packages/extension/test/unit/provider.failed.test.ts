// CONTRACTS §26: a generated entry that can't be written: VS Code launches the app as it is, and the user reads one sentence.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({ get: (_key: string, dflt?: unknown) => dflt }),
    get workspaceFolders() {
      return [{ uri: { fsPath: app, scheme: 'file' } }];
    },
  },
  window: { activeTextEditor: undefined },
  commands: { executeCommand: async () => undefined },
}));

import { mockttpCaGenerator } from '../../src/ca';
import { prepareLaunch, type InterceptEvent, type PrepareDeps } from '../../src/debug/provider';
import { showLaunchErrors } from '../../src/ui/launchProblem';

let app: string;
let outside: string;
let ca: string;
beforeAll(async () => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-failed-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-failed-outside-'));
  fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n');
  fs.mkdirSync(path.join(app, 'lib'));
  fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}');
  fs.symlinkSync(outside, path.join(app, '.dart_tool')); // planted
  ca = (await mockttpCaGenerator('failed')).cert;
}, 60_000);
afterAll(() => {
  for (const d of [app, outside]) fs.rmSync(d, { recursive: true, force: true });
});

it('a planted link: unchanged config, nothing behind the link, one sentence for both hooks', async () => {
  const shown: string[] = [];
  const launches = showLaunchErrors<InterceptEvent>([], (m) => shown.push(m));
  const deps = {
    proxyHost: { start: async () => 9123 },
    getCaCertPem: async () => ca,
    log: () => undefined,
    events: launches.events,
    reverses: { reverse: async () => undefined },
  } as unknown as PrepareDeps;
  const config = { type: 'dart', request: 'launch', name: 'x', program: path.join(app, 'lib', 'main.dart'), cwd: app, debuggerType: 2, toolEnv: {}, deviceId: 'macos' };
  const before = structuredClone(config);
  for (const hook of ['resolveDebugConfiguration', 'resolveDebugConfigurationWithSubstitutedVariables'] as const) {
    expect(await prepareLaunch(deps, { uri: { fsPath: app, scheme: 'file' }, name: 'demo', index: 0 } as never, config, hook)).toEqual(before);
  }
  launches.started();
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatch(/^Flutter Intercept: this launch runs without interception: [^\n]+\.$/);
  expect(shown[0]).toContain('.dart_tool');
  expect(fs.readdirSync(outside)).toEqual([]);
});

it.each([
  ['the first pass fails', [true, false]],
  ['the second pass fails', [false, true]],
])('%s: the warning says what the launch does', async (_name, fails) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-passes-'));
  const planted = app;
  app = project;
  try {
    fs.writeFileSync(path.join(project, 'pubspec.yaml'), 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.mkdirSync(path.join(project, 'lib'));
    fs.writeFileSync(path.join(project, 'lib', 'main.dart'), 'void main() {}');
    const shown: string[] = [];
    const launches = showLaunchErrors<InterceptEvent>([], (m) => shown.push(m));
    let pass = 0;
    const deps = {
      proxyHost: {
        start: async () => {
          if (fails[pass++]) throw new Error('no free port');
          return 9123;
        },
      },
      getCaCertPem: async () => ca,
      log: () => undefined,
      events: launches.events,
      reverses: { reverse: async () => undefined },
    } as unknown as PrepareDeps;
    const program = path.join(project, 'lib', 'main.dart');
    const config: Record<string, unknown> = { type: 'dart', request: 'launch', name: 'x', program, cwd: project, debuggerType: 2, toolEnv: {}, toolArgs: ['--flavor', 'dev'], deviceId: 'macos' };
    const before = structuredClone(config);
    for (const hook of ['resolveDebugConfiguration', 'resolveDebugConfigurationWithSubstitutedVariables'] as const) {
      await prepareLaunch(deps, { uri: { fsPath: project, scheme: 'file' }, name: 'demo', index: 0 } as never, config as never, hook);
    }
    launches.started();
    if (fails[1]) {
      expect(config).toEqual(before);
      expect(shown).toEqual(['Flutter Intercept: this launch runs without interception: no free port.']);
    } else {
      expect(config.program).not.toBe(program);
      expect(shown).toEqual([]);
    }
  } finally {
    app = planted;
    fs.rmSync(project, { recursive: true, force: true });
  }
});
