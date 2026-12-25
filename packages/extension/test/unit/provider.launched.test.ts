// CONTRACTS §25.7: prepareLaunch tells the host about each intercepted launch (for the "first request" log line).
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const settings: Record<string, unknown> = {};
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: (section: string) => ({
      get: (key: string, dflt?: unknown) => (`${section}.${key}` in settings ? settings[`${section}.${key}`] : dflt),
    }),
    get workspaceFolders() {
      return [{ uri: { fsPath: app, scheme: 'file' } }];
    },
  },
  window: { activeTextEditor: undefined },
  commands: { executeCommand: async () => undefined },
}));

import { mockttpCaGenerator } from '../../src/ca';
import { prepareLaunch, type PrepareDeps } from '../../src/debug/provider';

let app: string;
let ca: string;
beforeAll(async () => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-launched-'));
  fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n');
  fs.mkdirSync(path.join(app, 'lib'));
  fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}');
  ca = (await mockttpCaGenerator('launched')).cert;
}, 60_000);
afterAll(() => fs.rmSync(app, { recursive: true, force: true }));
beforeEach(() => {
  for (const k of Object.keys(settings)) delete settings[k];
});

async function launch(over: Record<string, unknown>, start: () => Promise<number> = async () => 9123) {
  const order: string[] = [];
  const deps: PrepareDeps = {
    proxyHost: { start } as unknown as PrepareDeps['proxyHost'],
    getCaCertPem: async () => ca,
    log: (m) => m.startsWith('launch prepared in ') && order.push('summary'),
    events: [],
    reverses: { reverse: async () => undefined } as unknown as PrepareDeps['reverses'],
    webServerSkipped: () => undefined,
    webUserProfileSkipped: () => undefined,
    webPac: { urlFor: async () => undefined },
    launched: () => order.push('launched'),
  };
  const config = { type: 'dart', request: 'launch', name: 'x', program: path.join(app, 'lib', 'main.dart'), cwd: app, debuggerType: 2, toolEnv: {}, ...over };
  await prepareLaunch(deps, { uri: { fsPath: app, scheme: 'file' }, name: 'demo', index: 0 } as never, config, 'resolveDebugConfigurationWithSubstitutedVariables');
  return order;
}

describe('PrepareDeps.launched', () => {
  it.each(['macos', 'emulator-5554', 'chrome'])('an intercepted launch on %s: once, when it is prepared', async (deviceId) => {
    expect(await launch({ deviceId })).toEqual(['summary', 'launched']);
  });

  it('not for a launch that is left alone or fails', async () => {
    expect(await launch({ deviceId: 'web-server' })).toEqual([]);
    expect(await launch({ deviceId: 'macos' }, async () => Promise.reject(new Error('no port')))).toEqual([]);
    settings['flutterIntercept.enabled'] = false;
    expect(await launch({ deviceId: 'macos' })).toEqual([]);
  });
});
