// CONTRACTS §28.1: what the launch hook decided, as a code (nothing reads the text), with what finds the session it belongs to.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

let settings: Record<string, unknown> = {};
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({ get: (key: string, dflt?: unknown) => (key in settings ? settings[key] : dflt) }),
    get workspaceFolders() {
      return [{ uri: { fsPath: app, scheme: 'file' } }];
    },
  },
  window: { activeTextEditor: undefined },
  commands: { executeCommand: async () => undefined },
}));

import { mockttpCaGenerator } from '../../src/ca';
import { prepareLaunch, type InterceptEvent, type PrepareDeps } from '../../src/debug/provider';

let app: string;
let ca: string;
beforeAll(async () => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-codes-'));
  fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: demo\ndependencies:\n  flutter:\n    sdk: flutter\n');
  fs.mkdirSync(path.join(app, 'lib'));
  fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}');
  ca = (await mockttpCaGenerator('codes')).cert;
}, 60_000);
beforeEach(() => void (settings = {}));
afterAll(() => fs.rmSync(app, { recursive: true, force: true }));

async function decide(conf: object = {}, over: object = {}): Promise<InterceptEvent> {
  const events: InterceptEvent[] = [];
  const deps = { proxyHost: { start: async () => 9123 }, getCaCertPem: async () => ca, log: () => undefined, events, reverses: { reverse: async () => undefined }, ...over } as unknown as PrepareDeps;
  const config = { type: 'dart', request: 'launch', name: 'Shop', program: path.join(app, 'lib', 'main.dart'), cwd: app, debuggerType: 2, toolEnv: {}, deviceId: 'macos', ...conf };
  await prepareLaunch(deps, { uri: { fsPath: app, scheme: 'file' }, name: 'demo', index: 0 } as never, config, 'resolveDebugConfigurationWithSubstitutedVariables');
  expect(events).toHaveLength(1);
  return events[0];
}

const iphone = (over: object) => ({ lan: { classify: async () => 'ios-physical', address: async () => ({ address: '203.0.113.7', iface: 'en0' }), open: async () => Promise.reject(new Error('refused')), ...over } });

it.each<[string, object, Record<string, unknown>, object, string, string]>([
  ['turned off', {}, { enabled: false }, {}, 'skip', 'off'],
  ['Flutter Web turned off', { deviceId: 'chrome' }, { 'web.enabled': false }, {}, 'skip', 'web-off'],
  ['a release build', { flutterMode: 'release' }, {}, {}, 'skip', 'release'],
  ['attached', { request: 'attach' }, {}, {}, 'skip', 'attached'],
  ['the proxy cannot start', {}, {}, { proxyHost: { start: async () => Promise.reject(new Error('no port')) } }, 'error', 'launch-failed'],
  ['an iPhone, no network', { deviceId: 'IPHONE' }, {}, iphone({ address: async () => undefined }), 'skip', 'no-lan'],
  ['an iPhone, a network, but the listener failed', { deviceId: 'IPHONE' }, {}, iphone({}), 'skip', 'launch-failed'],
])('%s', async (_name, conf, set, deps, result, code) => {
  settings = set;
  expect(await decide(conf, deps)).toMatchObject({ result, code, reason: expect.any(String), name: 'Shop', deviceId: (conf as { deviceId?: string }).deviceId ?? 'macos' });
});

it('an intercepted launch has no code', async () => {
  const e = await decide();
  expect(e).toMatchObject({ result: 'rewrite', name: 'Shop', deviceId: 'macos' });
  expect(e).not.toHaveProperty('code');
});
