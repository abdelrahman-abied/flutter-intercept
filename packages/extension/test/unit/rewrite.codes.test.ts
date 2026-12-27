// CONTRACTS §28.1: every launch that is left alone says why with a code, so that nothing has to read the text.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mockttpCaGenerator } from '../../src/ca';
import { ORIGINAL_PROGRAM_KEY, rewriteDebugConfig, type DebugConfig, type RewriteContext } from '../../src/debug/rewrite';
import { prepareLan } from '../../src/debug/lanPrepare';

let ws: string;
let app: string;
let cli: string;
let ca: string;
beforeAll(async () => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-codes-'));
  app = path.join(ws, 'app');
  cli = path.join(ws, 'cli');
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write(path.join(app, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
  write(path.join(app, 'lib', 'main.dart'), 'void main() {}');
  write(path.join(app, 'test', 'a_test.dart'), 'void main() {}');
  write(path.join(cli, 'pubspec.yaml'), 'name: cli\n');
  write(path.join(cli, 'web', 'main.dart'), 'void main() {}');
  ca = (await mockttpCaGenerator('codes')).cert;
}, 60_000);
afterAll(() => fs.rmSync(ws, { recursive: true, force: true }));

const main = () => path.join(app, 'lib', 'main.dart');
type Case = [string, () => { config: DebugConfig; ctx?: Partial<RewriteContext> }];
const cases: Case[] = [
  ['off', () => ({ config: {}, ctx: { enabled: false } })],
  ['launch-skipped', () => ({ config: { type: 'node' } })],
  ['attached', () => ({ config: { request: 'attach' } })],
  ['release', () => ({ config: { flutterMode: 'release' } })],
  ['release', () => ({ config: { toolArgs: ['--release'] } })],
  ['launch-skipped', () => ({ config: { omitTargetFlag: true } })],
  ['test', () => ({ config: { debuggerType: 3 } })],
  ['test', () => ({ config: { debuggerType: 'DartTest' } })],
  ['test', () => ({ config: { debuggerType: 5 } })],
  ['launch-skipped', () => ({ config: { debuggerType: 4 } })],
  ['test', () => ({ config: { program: `${main()}?line=3` } })],
  ['test', () => ({ config: { args: ['--plain-name', 'x'] } })],
  ['test', () => ({ config: { program: path.join(app, 'test', 'a_test.dart') } })],
  ['launch-skipped', () => ({ config: { program: path.join(app, 'lib', 'nope.dart') } })],
  ['launch-skipped', () => ({ config: { program: path.join(app, 'lib') } })],
  ['launch-skipped', () => ({ config: { program: path.join(cli, 'web', 'main.dart'), cwd: cli }, ctx: { workspaceFolders: [cli], folder: cli } })],
  ['no-lan', () => ({ config: { deviceId: '00008110-001234567890801E' }, ctx: { physicalIos: true } })],
  ['web-server', () => ({ config: { deviceId: 'web-server' } })],
  ['web-off', () => ({ config: { deviceId: 'chrome' }, ctx: { webEnabled: false } })],
  ['launch-skipped', () => ({ config: { deviceId: 'chrome', toolArgs: ['--web-browser-flag=--proxy-server=http://proxy.example:1'] } })],
  ['own-browser-profile', () => ({ config: { deviceId: 'edge', toolArgs: ['--web-browser-flag=--user-data-dir=/tmp/x'] } })],
  ['launch-failed', () => ({ config: { deviceId: 'chrome' }, ctx: { caCertPem: 'not a certificate' } })],
];

it.each(cases)('%s', (code, make) => {
  const { config, ctx } = make();
  const all: RewriteContext = { enabled: true, webEnabled: true, caCertPem: ca, proxyPort: 9555, folder: app, workspaceFolders: [app], ...ctx };
  const input: DebugConfig = { type: 'dart', request: 'launch', name: 'x', program: main(), cwd: app, ...config };
  expect(rewriteDebugConfig(input, all)).toMatchObject({ kind: 'skip', code, reason: expect.any(String) });
});

it('an app that is intercepted has no code, and one that was ours before keeps the reason of now', () => {
  const ctx: RewriteContext = { enabled: true, webEnabled: true, caCertPem: ca, proxyPort: 9555, folder: app, workspaceFolders: [app] };
  const done = rewriteDebugConfig({ type: 'dart', request: 'launch', program: main(), cwd: app }, ctx);
  if (done.kind !== 'rewrite') throw new Error(done.kind);
  expect('code' in done).toBe(false);
  expect(done.config[ORIGINAL_PROGRAM_KEY]).toBe(main());
  expect(rewriteDebugConfig(done.config, { ...ctx, enabled: false })).toMatchObject({ kind: 'restore', code: 'off' });
  expect(rewriteDebugConfig({ ...done.config, flutterMode: 'release' }, ctx)).toMatchObject({ kind: 'restore', code: 'release' });
});

it('the iPhone listener: no network and a network where it could not be opened are told apart', async () => {
  const deps = (over: object) => ({ classify: async () => 'ios-physical' as const, address: async () => ({ address: '203.0.113.5', iface: 'en0' }), open: async () => Promise.reject(new Error('EADDRINUSE')), ...over });
  expect(await prepareLan(deps({}), 'phone', () => undefined)).toMatchObject({ physicalIos: true, failed: true });
  expect((await prepareLan(deps({ address: async () => undefined }), 'phone', () => undefined)).failed).toBeUndefined();
  expect((await prepareLan(deps({ address: async () => ({ problem: 'not private' }) }), 'phone', () => undefined)).failed).toBeUndefined();
});
