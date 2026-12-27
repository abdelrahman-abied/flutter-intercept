/** `prepareLaunch` of the sidecar: the launch-time line (CONTRACTS §25.7) and the gRPC gate (§25.6). */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockttpCaGenerator } from '../../extension/src/ca';
import { GRPC_UNUSED_LOG } from '../../extension/src/debug/rewrite';
import { clearPackageConfigCache } from '../../extension/src/source/resolve';
import { prepareLaunch, type LaunchDeps } from '../src/launch';
import type { PrepareLaunchParams } from '../src/types';

const GRPC_OFF = '--dart-define=FLUTTER_INTERCEPT_GRPC=0';

describe('prepareLaunch', () => {
  let app: string;
  let ca: string;
  beforeAll(async () => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar-launch-'));
    fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.mkdirSync(path.join(app, 'lib'));
    fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}\n');
    ca = (await mockttpCaGenerator('sidecar launch')).cert;
  }, 60_000);
  afterAll(() => fs.rmSync(app, { recursive: true, force: true }));
  beforeEach(() => {
    clearPackageConfigCache();
    fs.rmSync(path.join(app, '.dart_tool'), { recursive: true, force: true });
  });

  const packages = (...names: string[]) => {
    fs.mkdirSync(path.join(app, '.dart_tool'), { recursive: true });
    fs.writeFileSync(path.join(app, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: names.map((name) => ({ name, rootUri: '../' })) }));
  };
  const run = async (p: Partial<PrepareLaunchParams>, deps: Partial<LaunchDeps> = {}) => {
    const logs: string[] = [];
    const { result } = await prepareLaunch(
      {
        settings: () => ({ enabled: true, port: 0, webEnabled: true, captureSource: true, grpc: { enabled: true } }),
        workspaceFolders: () => [app],
        proxy: { start: async () => 9123 },
        getCaCertPem: async () => ca,
        reverses: { reverse: async () => undefined } as unknown as LaunchDeps['reverses'],
        lan: { address: async () => ({ address: '192.168.1.23', iface: 'en0' }), open: async (host) => ({ host, port: 9400, token: 'T'.repeat(43) }) } as LaunchDeps['lan'],
        webPac: { urlFor: async (port) => `http://127.0.0.1:7000/flutter-intercept-${port}.pac` },
        log: (m) => logs.push(m),
        ...deps,
      },
      { launchId: 'l', projectRoot: app, program: path.join(app, 'lib', 'main.dart'), deviceKind: 'macos', deviceId: 'macos', flutterMode: 'debug', additionalArgs: [], ...p } as PrepareLaunchParams,
    );
    const args = result.kind === 'rewrite' ? result.additionalArgs : [];
    return { result, args, timing: logs.filter((l) => l.startsWith('launch prepared')), grpc: logs.filter((l) => l === GRPC_UNUSED_LOG) };
  };

  it('logs one launch-time line per intercepted launch, with the steps that ran', async () => {
    const line = async (p: Partial<PrepareLaunchParams>) => (await run(p)).timing.map((l) => l.replace(/\d+/g, 'N'));
    expect(await line({})).toEqual(['launch prepared in N ms: proxy N, ca N, entry N']);
    expect(await line({ deviceKind: 'android-device', deviceId: 'some-android' })).toEqual(['launch prepared in N ms: proxy N, ca N, entry N, adb N']);
    expect(await line({ deviceKind: 'ios-device', deviceId: 'some-iphone' })).toEqual(['launch prepared in N ms: proxy N, ca N, lan N, entry N']);
    expect(await line({ deviceKind: 'web', deviceId: 'chrome' })).toEqual(['launch prepared in N ms: proxy N, ca N, pac N']);
    expect(await line({ flutterMode: 'release' })).toEqual([]);
  });

  it('a proxy that cannot start: launched unmodified, no launch-time line', async () => {
    const r = await run({}, { proxy: { start: async () => Promise.reject(new Error('no port')) } });
    expect(r.result).toEqual({ kind: 'skip', code: 'launch-failed', reason: 'internal error, launching unmodified: no port' });
    expect(r.timing).toEqual([]);
  });

  it('an entry that cannot be written: launched unmodified, and the user reads why', async () => {
    fs.writeFileSync(path.join(app, '.dart_tool'), ''); // a file where the folder goes
    const failed: string[] = [];
    const r = await run({}, { failed: (m) => failed.push(m) });
    expect(r.result.kind).toBe('skip');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatch(/^Flutter Intercept: this launch runs without interception: .+\.$/);
  });

  it('a link planted where the entry folder goes: nothing is written behind it', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-sidecar-outside-'));
    try {
      fs.symlinkSync(outside, path.join(app, '.dart_tool'));
      const failed: string[] = [];
      const r = await run({}, { failed: (m) => failed.push(m) });
      expect(r.result.kind).toBe('skip');
      expect(failed).toHaveLength(1);
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      fs.rmSync(path.join(app, '.dart_tool'), { force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('gRPC hook: off with a reason when the project has no gRPC package, on when it has one or it is not known', async () => {
    const unknown = await run({});
    expect([unknown.args.includes(GRPC_OFF), unknown.grpc.length]).toEqual([false, 0]);
    packages('app', 'dio');
    const unused = await run({});
    expect([unused.args.includes(GRPC_OFF), unused.grpc.length]).toEqual([true, 1]);
    const settingOff = await run({}, { settings: () => ({ enabled: true, port: 0, webEnabled: true, captureSource: true, grpc: { enabled: false } }) });
    expect([settingOff.args.includes(GRPC_OFF), settingOff.grpc.length]).toEqual([true, 0]);
    clearPackageConfigCache();
    packages('app', 'connectrpc');
    const used = await run({});
    expect([used.args.includes(GRPC_OFF), used.grpc.length]).toEqual([false, 0]);
  });
});
