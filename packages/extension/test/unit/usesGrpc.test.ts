/** The gRPC hook only when it can matter (CONTRACTS §25.6): `usesGrpc` and the gate in `rewriteDebugConfig`. */
import * as nodeFs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GRPC_DEFINE, rewriteDebugConfig, type RewriteContext } from '../../src/debug/rewrite';
import { clearPackageConfigCache, resolveFrames, usesGrpc, type SourceFs } from '../../src/source/resolve';
import { fileUri } from './platform';

// Only shape-checked by the generator.
const FAKE_CA = '-----BEGIN CERTIFICATE-----\nTUlJQ0FBQUE=\n-----END CERTIFICATE-----\n';
const ROOT = path.resolve('/work/app');
const cfgOf = (dir: string) => path.join(dir, '.dart_tool', 'package_config.json');
const config = (packages: object[]) => JSON.stringify({ configVersion: 2, packages });
const hosted = (name: string) => ({ name, rootUri: fileUri(`/home/me/.pub-cache/hosted/pub.dev/${name}-1.0.0`), packageUri: 'lib/' });
const app = { name: 'app', rootUri: '../', packageUri: 'lib/' };

function fakeFs(files: Record<string, { text?: string; mtimeMs?: number }>) {
  const reads: string[] = [];
  const get = (p: string) => {
    const f = files[path.resolve(p)];
    if (!f) throw new Error(`ENOENT ${p}`);
    return f;
  };
  const f: SourceFs = {
    statSync: (p) => ({ mtimeMs: get(p).mtimeMs ?? 1 }),
    readFileSync: (p) => (reads.push(path.resolve(p)), get(p).text ?? ''),
  };
  return Object.assign(f, { reads, files });
}

beforeEach(() => clearPackageConfigCache());

describe('usesGrpc', () => {
  it('true with grpc or connectrpc, false when a config was read and has neither', () => {
    expect(usesGrpc(ROOT, fakeFs({ [cfgOf(ROOT)]: { text: config([app, hosted('grpc')]) } }))).toBe(true);
    clearPackageConfigCache();
    expect(usesGrpc(ROOT, fakeFs({ [cfgOf(ROOT)]: { text: config([app, hosted('connectrpc')]) } }))).toBe(true);
    clearPackageConfigCache();
    expect(usesGrpc(ROOT, fakeFs({ [cfgOf(ROOT)]: { text: config([app, hosted('dio'), hosted('grpc_mock')]) } }))).toBe(false);
  });

  it('undefined without a config, or with one that is broken or lists nothing', () => {
    expect(usesGrpc(ROOT, fakeFs({}))).toBeUndefined();
    expect(usesGrpc('', fakeFs({}))).toBeUndefined();
    for (const text of ['{not json', 'null', '[]', '{}', '{"packages":"x"}', config([]), config([{ rootUri: '../' }])]) {
      clearPackageConfigCache();
      expect(usesGrpc(ROOT, fakeFs({ [cfgOf(ROOT)]: { text } })), text).toBeUndefined();
    }
  });

  it('counts a grpc package whose folder is not local (a pub cache on a share)', () => {
    const fs = fakeFs({ [cfgOf(ROOT)]: { text: config([app, { name: 'grpc', rootUri: 'file://server/cache/grpc-5.0.0', packageUri: 'lib/' }]) } });
    expect(usesGrpc(ROOT, fs)).toBe(true);
  });

  it('pub workspace: the config of the parent folder that lists the project; an unrelated one says nothing', () => {
    const ws = path.resolve('/work/mono');
    const shop = path.join(ws, 'apps', 'shop');
    const fs = fakeFs({ [cfgOf(ws)]: { text: config([{ name: 'mono', rootUri: '../' }, { name: 'shop', rootUri: '../apps/shop', packageUri: 'lib/' }]) } });
    expect(usesGrpc(shop, fs)).toBe(false);
    expect(usesGrpc(path.join(ws, 'apps', 'never_got_packages'), fs)).toBeUndefined();
    fs.files[cfgOf(ws)] = { text: config([{ name: 'shop', rootUri: '../apps/shop' }, hosted('grpc')]), mtimeMs: 2 };
    expect(usesGrpc(shop, fs)).toBe(true);
  });

  it('a pubspec or lock file newer than the config: not known until pub get ran', () => {
    const fs = fakeFs({
      [cfgOf(ROOT)]: { text: config([app]), mtimeMs: 100 },
      [path.join(ROOT, 'pubspec.yaml')]: { mtimeMs: 90 },
      [path.join(ROOT, 'pubspec.lock')]: { mtimeMs: 100 },
    });
    expect(usesGrpc(ROOT, fs)).toBe(false);
    fs.files[path.join(ROOT, 'pubspec.yaml')] = { mtimeMs: 110 }; // `grpc:` typed in, F5 pressed
    expect(usesGrpc(ROOT, fs)).toBeUndefined();
    fs.files[cfgOf(ROOT)] = { text: config([app, hosted('grpc')]), mtimeMs: 120 }; // pub get
    expect(usesGrpc(ROOT, fs)).toBe(true);
    fs.files[cfgOf(ROOT)] = { text: config([app]), mtimeMs: 130 }; // removed again
    expect(usesGrpc(ROOT, fs)).toBe(false);
    fs.files[path.join(ROOT, 'pubspec.lock')] = { mtimeMs: 140 }; // e.g. git pull
    expect(usesGrpc(ROOT, fs)).toBeUndefined();
  });

  it('pub workspace: a newer pubspec of the member or of the workspace root is enough', () => {
    const ws = path.resolve('/work/mono');
    const shop = path.join(ws, 'shop');
    for (const file of [path.join(shop, 'pubspec.yaml'), path.join(ws, 'pubspec.yaml'), path.join(ws, 'pubspec.lock')]) {
      clearPackageConfigCache();
      expect(usesGrpc(shop, fakeFs({ [cfgOf(ws)]: { text: config([{ name: 'shop', rootUri: '../shop' }]), mtimeMs: 5 }, [file]: { mtimeMs: 6 } })), file).toBeUndefined();
    }
  });

  // REVIEW-17 #7
  it('a newer pubspec of a path dependency or of another member is enough; the pub cache and the SDK are not looked at', () => {
    const core = path.resolve('/work/core');
    const abs = path.resolve('/elsewhere/ui');
    const packages = [app, { name: 'core', rootUri: '../../core', packageUri: 'lib/' }, { name: 'ui', rootUri: fileUri('/elsewhere/ui') }, hosted('http'), { name: 'flutter', rootUri: fileUri('/sdk/flutter/packages/flutter') }, { name: 'x', rootUri: fileUri('/cache/x-1.0.0') }];
    const text = JSON.stringify({ configVersion: 2, packages, flutterRoot: fileUri('/sdk/flutter'), pubCache: fileUri('/cache') });
    const files = { [cfgOf(ROOT)]: { text, mtimeMs: 5 } };
    expect(usesGrpc(ROOT, fakeFs(files))).toBe(false);
    for (const f of [path.join(core, 'pubspec.yaml'), path.join(core, 'pubspec_overrides.yaml'), path.join(abs, 'pubspec.yaml')]) expect(usesGrpc(ROOT, fakeFs({ ...files, [f]: { mtimeMs: 6 } })), f).toBeUndefined();
    for (const f of ['/sdk/flutter/packages/flutter/pubspec.yaml', '/cache/x-1.0.0/pubspec.yaml', '/home/me/.pub-cache/hosted/pub.dev/http-1.0.0/pubspec.yaml']) expect(usesGrpc(ROOT, fakeFs({ ...files, [path.resolve(f)]: { mtimeMs: 6 } })), f).toBe(false);
  });

  it('shares the cached config with the source resolver', () => {
    const fs = fakeFs({ [cfgOf(ROOT)]: { text: config([app]) } });
    usesGrpc(ROOT, fs);
    expect(resolveFrames([{ fn: 'f', uri: 'package:app/main.dart' }], [ROOT], fs)[0].path).toBe(path.join(ROOT, 'lib', 'main.dart'));
    usesGrpc(ROOT, fs);
    expect(fs.reads).toHaveLength(1);
  });
});

describe('rewriteDebugConfig: usesGrpc', () => {
  let ws: string;
  let flutterApp: string;
  let dartCli: string;
  const write = (file: string, text: string) => {
    nodeFs.mkdirSync(path.dirname(file), { recursive: true });
    nodeFs.writeFileSync(file, text);
  };
  beforeAll(() => {
    ws = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'fi-grpc-'));
    flutterApp = path.join(ws, 'packages', 'app');
    dartCli = path.join(ws, 'packages', 'cli');
    write(path.join(ws, 'pubspec.yaml'), 'name: mono\n');
    write(path.join(flutterApp, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    write(path.join(flutterApp, 'lib', 'main.dart'), 'void main() {}');
    write(path.join(dartCli, 'pubspec.yaml'), 'name: cli\n');
    write(path.join(dartCli, 'bin', 'main.dart'), 'void main() {}');
  });
  afterAll(() => nodeFs.rmSync(ws, { recursive: true, force: true }));

  const launch = (over: Record<string, unknown> = {}) => ({
    type: 'dart', request: 'launch', name: 'x', program: path.join(flutterApp, 'lib', 'main.dart'), cwd: ws, debuggerType: 2, toolEnv: {}, deviceId: 'macos', ...over,
  });
  const run = (cfg: Record<string, unknown>, over: Partial<RewriteContext>) => {
    const r = rewriteDebugConfig(cfg, { enabled: true, caCertPem: FAKE_CA, proxyPort: 8899, workspaceFolders: [ws], ...over });
    if (r.kind !== 'rewrite') throw new Error(r.kind);
    return { r, defines: ((r.config.toolArgs as string[] | undefined) ?? []).filter((a) => a.includes(GRPC_DEFINE)) };
  };
  const OFF = [`--dart-define=${GRPC_DEFINE}=0`];

  it('false → the hook is off and the result says why; true / unknown / no function → on', () => {
    const off = run(launch(), { usesGrpc: () => false });
    expect(off.defines).toEqual(OFF);
    expect(off.r.grpcUnused).toBe(true);
    for (const usesGrpc of [() => true, () => undefined, undefined]) {
      const on = run(launch(), { usesGrpc });
      expect(on.defines).toEqual([]);
      expect(on.r.grpcUnused).toBeUndefined();
    }
  });

  it('asks for the package that owns the program, not for the workspace folder or cwd', () => {
    const usesGrpc = vi.fn(() => false);
    run(launch(), { usesGrpc, folder: ws });
    expect(usesGrpc.mock.calls).toEqual([[flutterApp]]);
  });

  it('setting off: as before, without asking', () => {
    const usesGrpc = vi.fn(() => true);
    const r = run(launch(), { usesGrpc, grpcEnabled: false });
    expect(r.defines).toEqual(OFF);
    expect(r.r.grpcUnused).toBeUndefined();
    expect(usesGrpc).not.toHaveBeenCalled();
  });

  it('plain Dart gets no define', () => {
    const r = run(launch({ program: path.join(dartCli, 'bin', 'main.dart'), debuggerType: 0 }), { usesGrpc: () => false });
    expect(r.defines).toEqual([]);
    expect(r.r.grpcUnused).toBeUndefined();
  });

  it("the user's own define that asks for the hook wins; `=0` (also ours from an earlier resolve) does not", () => {
    for (const toolArgs of [[`--dart-define=${GRPC_DEFINE}=1`], ['--dart-define', `${GRPC_DEFINE}=1`]]) {
      const r = run(launch({ toolArgs }), { usesGrpc: () => false });
      expect(r.r.grpcUnused).toBeUndefined();
      expect(r.defines).toEqual([]); // replaced like before; no define = on
    }
    expect(run(launch(), { usesGrpc: () => false, settingsToolArgs: [`--dart-define=${GRPC_DEFINE}=1`] }).r.grpcUnused).toBeUndefined();
    expect(run(launch({ toolArgs: OFF }), { usesGrpc: () => false }).defines).toEqual(OFF);
    // The package was added since: a rerun of the resolved config turns the hook on again.
    const first = run(launch(), { usesGrpc: () => false }).r;
    expect(run(first.config, { usesGrpc: () => true }).defines).toEqual([]);
  });
});
