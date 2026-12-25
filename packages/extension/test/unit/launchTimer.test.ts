/** Launch times in the log (CONTRACTS §25.7): the timers, and the lines `prepareLaunch` of the provider writes. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let selectedDevice: string | undefined;
vi.mock('vscode', () => ({
  workspace: { getConfiguration: () => ({ get: (_key: string, dflt?: unknown) => dflt }), workspaceFolders: [] },
  window: { activeTextEditor: undefined },
  commands: { executeCommand: async () => selectedDevice },
}));

import { mockttpCaGenerator } from '../../src/ca';
import { FirstRequestTimer, LaunchTimer } from '../../src/debug/launchTimer';
import { prepareLaunch, type PrepareDeps } from '../../src/debug/provider';
import { GRPC_DEFINE, GRPC_UNUSED_LOG } from '../../src/debug/rewrite';
import { clearPackageConfigCache } from '../../src/source/resolve';

/** A clock moved by hand. */
function clock(start = 1000) {
  const c = { t: start, now: () => c.t, tick: (ms: number) => void (c.t += ms) };
  return c;
}

describe('LaunchTimer', () => {
  it('one line: steps in order, whole ms, only the steps that ran', () => {
    const c = clock();
    const timer = new LaunchTimer(c.now);
    c.tick(5);
    timer.mark(); // counts in the total only
    for (const [step, ms] of [['proxy', 119.6], ['ca', 2.4], ['device', 41], ['lan', 0.2], ['entry', 12], ['adb', 130]] as const) {
      c.tick(ms);
      timer.mark(step);
    }
    c.tick(1.8);
    expect(timer.summary()).toBe('launch prepared in 312 ms: proxy 120, ca 2, device 41, lan 0, entry 12, adb 130');
  });

  it('repeated marks add up and keep the place of the first', () => {
    const c = clock();
    const timer = new LaunchTimer(c.now);
    for (const [step, ms] of [['a', 10], ['b', 5], ['a', 7]] as const) {
      c.tick(ms);
      timer.mark(step);
    }
    expect(timer.summary()).toBe('launch prepared in 22 ms: a 17, b 5');
  });

  it('no steps; a clock that goes back or breaks never gives a negative number or NaN', () => {
    expect(new LaunchTimer(clock().now).summary()).toBe('launch prepared in 0 ms');
    const c = clock();
    const back = new LaunchTimer(c.now);
    c.tick(-50);
    back.mark('proxy');
    expect(back.summary()).toBe('launch prepared in 0 ms: proxy 0');
    const broken = new LaunchTimer(() => NaN);
    broken.mark('proxy');
    expect(broken.summary()).toBe('launch prepared in 0 ms: proxy 0');
    expect(new LaunchTimer().summary()).toMatch(/^launch prepared in \d+ ms$/);
  });
});

describe('FirstRequestTimer', () => {
  it('says it once per launch', () => {
    const c = clock();
    const first = new FirstRequestTimer(c.now);
    expect(first.request(c.t)).toBeUndefined(); // no launch yet
    first.launched();
    expect(first.request(c.t - 1)).toBeUndefined(); // from before the launch: still waiting
    expect(first.request(c.t + 2430)).toBe('first request 2.4 s after launch');
    expect(first.request(c.t + 2500)).toBeUndefined();
    c.tick(60_000);
    first.launched();
    expect(first.request(c.t + 40)).toBe('first request 0.0 s after launch');
  });

  it('without a key the latest launch counts and older ones are settled; with a key exactly that one', () => {
    const c = clock();
    const first = new FirstRequestTimer(c.now);
    first.launched('a');
    c.tick(10_000);
    first.launched('b');
    expect(first.request(c.t + 1000)).toBe('first request 1.0 s after launch');
    expect(first.request(c.t + 2000)).toBeUndefined();
    first.launched('a');
    c.tick(3000);
    first.launched('b');
    expect(first.request(c.t + 500, 'nope')).toBeUndefined();
    expect(first.request(c.t + 500, 'a')).toBe('first request 3.5 s after launch');
    expect(first.request(c.t + 500, 'b')).toBe('first request 0.5 s after launch');
  });

  it('says nothing when a launch starts next to a running session (REVIEW-17 #11)', () => {
    const c = clock();
    const first = new FirstRequestTimer(c.now);
    first.launched();
    c.tick(5000);
    first.ambiguous();
    expect(first.request(c.t + 40)).toBeUndefined();
    first.launched();
    expect(first.request(c.t + 40)).toBe('first request 0.0 s after launch');
  });

  it('bad times are ignored and waiting launches are bounded', () => {
    const c = clock();
    const first = new FirstRequestTimer(c.now);
    for (let i = 0; i < 100; i++) first.launched(`s${i}`);
    for (const t of [NaN, Infinity, undefined as unknown as number]) expect(first.request(t)).toBeUndefined();
    expect(first.request(c.t, 's0')).toBeUndefined();
    expect(first.request(c.t, 's99')).toBe('first request 0.0 s after launch');
  });
});

describe('prepareLaunch logs (provider)', () => {
  let app: string;
  let ca: string;
  beforeAll(async () => {
    app = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-timer-'));
    fs.writeFileSync(path.join(app, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
    fs.mkdirSync(path.join(app, 'lib'));
    fs.writeFileSync(path.join(app, 'lib', 'main.dart'), 'void main() {}');
    ca = (await mockttpCaGenerator('timer')).cert;
  }, 60_000);
  afterAll(() => fs.rmSync(app, { recursive: true, force: true }));
  beforeEach(() => {
    selectedDevice = undefined;
    clearPackageConfigCache();
    fs.rmSync(path.join(app, '.dart_tool'), { recursive: true, force: true });
  });

  const packages = (...names: string[]) => {
    fs.mkdirSync(path.join(app, '.dart_tool'), { recursive: true });
    fs.writeFileSync(path.join(app, '.dart_tool', 'package_config.json'), JSON.stringify({ configVersion: 2, packages: names.map((name) => ({ name, rootUri: '../', packageUri: 'lib/' })) }));
  };
  const run = async (over: Record<string, unknown> = {}, deps: Partial<PrepareDeps> = {}) => {
    const logs: string[] = [];
    const config: any = { type: 'dart', request: 'launch', name: 'x', program: path.join(app, 'lib', 'main.dart'), cwd: app, debuggerType: 2, toolEnv: {}, ...over };
    const d: PrepareDeps = {
      proxyHost: { start: async () => 9123 } as unknown as PrepareDeps['proxyHost'],
      getCaCertPem: async () => ca,
      log: (m) => logs.push(m),
      events: [],
      reverses: { reverse: async () => undefined } as unknown as PrepareDeps['reverses'],
      webPac: { urlFor: async (port) => `http://127.0.0.1:7000/flutter-intercept-${port}.pac` },
      ...deps,
    };
    await prepareLaunch(d, { uri: { fsPath: app, scheme: 'file' }, name: 'app', index: 0 } as any, config, 'command');
    return { config, timing: logs.filter((l) => l.startsWith('launch prepared')), grpc: logs.filter((l) => l === GRPC_UNUSED_LOG) };
  };

  it('one line per intercepted launch, with the steps that ran', async () => {
    selectedDevice = 'some-android';
    expect((await run()).timing).toEqual([expect.stringMatching(/^launch prepared in \d+ ms: proxy \d+, ca \d+, device \d+, lan \d+, entry \d+, adb \d+$/)]);
    expect((await run({ deviceId: 'emulator-5554' })).timing).toEqual([expect.stringMatching(/^launch prepared in \d+ ms: proxy \d+, ca \d+, lan \d+, entry \d+$/)]);
    expect((await run({ deviceId: 'chrome' })).timing).toEqual([expect.stringMatching(/^launch prepared in \d+ ms: proxy \d+, ca \d+, pac \d+$/)]);
  });

  it('nothing for a launch that is not intercepted or fails to be prepared', async () => {
    expect((await run({ flutterMode: 'release' })).timing).toEqual([]);
    const failed = await run({}, { proxyHost: { start: async () => Promise.reject(new Error('no port')) } as unknown as PrepareDeps['proxyHost'] });
    expect(failed.timing).toEqual([]);
    expect(failed.config.program).toBe(path.join(app, 'lib', 'main.dart'));
  });

  it('turns the gRPC hook off and says why only when the packages were read and have neither grpc nor connectrpc', async () => {
    const define = (c: { toolArgs?: string[] }) => (c.toolArgs ?? []).filter((a) => a.includes(GRPC_DEFINE));
    const unknown = await run({ deviceId: 'macos' });
    expect([define(unknown.config), unknown.grpc.length]).toEqual([[], 0]);
    packages('app', 'dio');
    const unused = await run({ deviceId: 'macos' });
    expect([define(unused.config), unused.grpc.length]).toEqual([[`--dart-define=${GRPC_DEFINE}=0`], 1]);
    clearPackageConfigCache();
    packages('app', 'grpc');
    const used = await run({ deviceId: 'macos' });
    expect([define(used.config), used.grpc.length]).toEqual([[], 0]);
  });
});
