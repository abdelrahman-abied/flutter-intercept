// CONTRACTS §28.1: what both hosts gather for "why is there no traffic?" (src/debug/noTraffic.ts), and what the buttons do.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { CHECK_MS, createNoTraffic, deviceKindOf, preparedSession, skippedSession, type LaunchEvent, type NoTrafficDeps, type SeenSession } from '../../src/debug/noTraffic';
import type { AppHttpList } from '../../src/doctor/facts';
import type { SessionWarning } from '../../src/ui/protocol';
import type { BypassQuery } from '../../src/vm/profile';

const NOW = 1_800_000_000_000;
const PORT = 8899;

class Proxy extends EventEmitter {
  running = true;
  port: number | undefined = PORT;
  lan: { port: number; peer?: string } | undefined;
  warnings: SessionWarning[] = [];
  list: Exchange[] = [];
  getExchanges = () => [...this.list];
  asAppSent = (e: Exchange) => e;
  add(o: Partial<Exchange> = {}) {
    const e = { id: `e${this.list.length}`, startedAt: Date.now(), method: 'GET', url: 'https://api.example/v1', requestHeaders: {}, state: 'completed', ...o } as Exchange;
    this.list.push(e);
    this.emit('exchange', e);
    return e;
  }
}

const empty = (keptMs = 30_000): AppHttpList => ({ keptMs, around: [], native: [], failed: 0, pending: 0, through: 0 });

function setup(o: Partial<NoTrafficDeps> = {}) {
  const proxy = new Proxy();
  const events: LaunchEvent[] = [];
  const apps = new Map<string, string>();
  const did: [string, string[]][] = [];
  const log: string[] = [];
  const settings = { enabled: true, webEnabled: true };
  const http = vi.fn(async (_id: string, _saw: (q: BypassQuery) => boolean | undefined): Promise<AppHttpList | undefined> => undefined);
  const adb = vi.fn(async (_port: number, _id: string): Promise<'ok' | 'missing' | undefined> => 'ok');
  const act = (name: string) => (list: { name: string }[]) => void did.push([name, list.map((x) => x.name)]);
  const t = createNoTraffic({
    ide: 'vscode',
    knowsAll: true,
    settings: () => settings,
    launches: () => events,
    proxy,
    appOf: (id) => apps.get(id),
    httpRequests: http,
    reverseState: adb,
    actions: { 'turn-on': act('turn-on'), 'restart-app': act('restart-app'), reconnect: act('reconnect'), 'start-app': act('start-app'), 'show-log': act('show-log'), guide: act('guide') },
    log: (m) => log.push(m),
    ...o,
  });
  /** An intercepted session whose app is up. */
  const start = (id: string, s: Partial<SeenSession> = {}) => {
    events.push({ time: Date.now(), result: 'rewrite', name: id });
    t.sessionStarted(id, { device: 'android-emulator', deviceId: 'emulator-5554', host: '10.0.2.2', port: PORT, ...s });
    apps.set(id, `android:${id}`);
  };
  const ask = async (by: 'panel' | 'command' | 'agent' = 'panel') => (await t.explain(by)).map((a) => `${a.reason}${a.certain ? '' : '?'}`);
  return { t, proxy, events, apps, did, log, settings, http, adb, start, ask };
}

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

describe('asked for, never on its own', () => {
  it('sessions, traffic, output and an empty list start no check; one question runs each once', async () => {
    const s = setup();
    s.start('a', { device: 'android-device', deviceId: 'SERIAL', host: 'localhost' });
    s.proxy.add({ app: 'android:x' });
    s.t.output('a', '[flutter_intercept] gRPC calls are not intercepted (x)');
    s.t.stopped('a', true);
    s.t.stopped('a', false);
    s.t.cleared();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.http).not.toHaveBeenCalled();
    expect(s.adb).not.toHaveBeenCalled();
    const [one, two] = [s.t.explain('panel'), s.t.explain('panel')]; // two clicks
    expect(two).toBe(one);
    await one;
    expect(s.http).toHaveBeenCalledTimes(1);
    expect(s.adb.mock.calls).toEqual([[PORT, 'SERIAL']]);
    await s.t.explain('panel');
    expect(s.http).toHaveBeenCalledTimes(2);
  });

  it('a check that hangs or fails is "not known", after three seconds at the most', async () => {
    const s = setup({ reverseState: () => new Promise(() => undefined), httpRequests: () => new Promise(() => undefined) });
    s.start('a', { device: 'android-device', deviceId: 'SERIAL', host: 'localhost' });
    let got: string[] | undefined;
    void s.ask().then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(CHECK_MS - 1);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual(['nothing-sent?']);
    const f = setup({ reverseState: () => Promise.reject(new Error('x')), httpRequests: () => Promise.reject(new Error('x')) });
    f.start('a', { device: 'android-device', deviceId: 'SERIAL', host: 'localhost' });
    expect(await f.ask()).toEqual(['nothing-sent?']);
  });

  it('adb is asked only for an Android device that comes over localhost', async () => {
    const s = setup();
    s.start('emulator');
    s.start('mac', { device: 'macos', deviceId: 'macos', host: 'localhost' });
    s.start('sim', { device: 'ios-simulator', deviceId: 'SIM', host: 'localhost' });
    s.start('web', { device: 'web', deviceId: 'chrome', host: '127.0.0.1' });
    await s.t.explain('panel');
    expect(s.adb).not.toHaveBeenCalled();
    expect(s.http.mock.calls.map((c) => c[0])).toEqual(['emulator', 'mac', 'sim']); // a page has no dart:io
  });
});

describe('the way to the proxy', () => {
  it('a missing port of adb: no-reverse; there: not', async () => {
    const s = setup();
    s.start('a', { device: 'other', deviceId: 'SERIAL', host: 'localhost' });
    s.adb.mockResolvedValue('missing');
    expect(await s.ask()).toEqual(['no-reverse']);
    s.adb.mockResolvedValue('ok');
    expect(await s.ask()).toEqual(['nothing-sent?']);
    s.adb.mockResolvedValue(undefined);
    expect(await s.ask()).toEqual(['nothing-sent?']);
  });

  it('the LAN listener: closed, or opened again elsewhere; open: not', async () => {
    const s = setup();
    s.start('a', { device: 'ios-device', deviceId: 'IPHONE', host: '203.0.113.5', port: 50123, lan: true });
    expect(await s.ask()).toEqual(['lan-closed']);
    s.proxy.lan = { port: 50999 };
    expect(await s.ask()).toEqual(['lan-closed']);
    s.proxy.lan = { port: 50123, peer: '203.0.113.9' };
    expect(await s.ask()).toEqual(['nothing-sent?']);
  });

  it('another device than the one it was prepared for', async () => {
    const s = setup();
    s.start('phone', { device: 'android-device', deviceId: 'SERIAL', host: '10.0.2.2' });
    expect(await s.ask()).toEqual(['wrong-device']);
    s.t.sessionEnded('phone');
    s.start('iphone', { device: 'ios-device', deviceId: 'IPHONE', host: 'localhost' });
    expect(await s.ask()).toEqual(['wrong-device']);
    s.t.sessionEnded('iphone');
    s.start('late', { device: 'other', deviceId: 'X', host: 'localhost' });
    expect(await s.ask()).toEqual(['nothing-sent?']);
    s.t.wrongDevice('late');
    expect(await s.ask()).toEqual(['wrong-device']);
  });

  it('the proxy is on another port than the app thinks, or gone', async () => {
    const s = setup();
    s.start('a');
    s.proxy.port = 9000;
    expect(await s.ask()).toEqual(['started-before']);
    s.proxy.port = PORT;
    expect(await s.ask()).toEqual(['nothing-sent?']);
    s.proxy.running = false;
    expect(await s.ask()).toEqual(['started-before']);
  });
});

describe('whose requests they are', () => {
  it('one app with traffic, one without', async () => {
    const s = setup();
    s.start('a');
    s.start('b');
    s.http.mockResolvedValue(empty());
    s.proxy.add({ app: 'android:a' });
    const answers = await s.t.explain('command');
    expect(answers).toEqual([expect.objectContaining({ reason: 'nothing-sent', certain: true, app: 'app (Android emulator)' })]);
  });

  it('a request without an app is of the only one; of two, it is of neither for sure', async () => {
    const s = setup();
    s.start('a');
    s.proxy.add({ kind: 'tunnel', url: 'https://bank.example:443/' });
    expect(await s.ask('command')).toEqual(['passthrough']);
    s.start('b');
    s.proxy.add({ kind: 'tunnel', url: 'https://bank.example:443/' });
    expect(await s.ask('command')).toEqual(['passthrough?']); // the same words for both
  });

  it('traffic from before this app is not of this app', async () => {
    const s = setup();
    s.proxy.add();
    s.proxy.add({ kind: 'tunnel', url: 'https://bank.example:443/' });
    vi.setSystemTime(NOW + 5000);
    s.start('a');
    expect(await s.ask('command')).toEqual(['nothing-sent?']);
    expect(await s.ask('panel')).toEqual(['filtered', 'nothing-sent?']);
  });

  it("the browser's own requests, and those sent by hand, are nobody's", async () => {
    const s = setup();
    s.start('a');
    s.proxy.add({ browserInternal: true });
    s.proxy.add({ initiator: 'editor' });
    expect(await s.ask('panel')).toEqual(['nothing-sent?']);
  });

  it('it had some, and the list was cleared', async () => {
    const s = setup();
    s.start('a');
    s.proxy.add({ app: 'android:a' });
    s.proxy.list = [];
    s.t.cleared();
    expect((await s.t.explain('panel'))[0]).toMatchObject({ reason: 'nothing-sent', certain: false, text: expect.stringContaining('cleared') });
  });

  it('warnings and notes of this session only', async () => {
    const s = setup();
    s.start('a');
    s.start('b');
    const w = (id: string, kind: SessionWarning['kind'], sessionId: string): SessionWarning => ({ id, kind, sessionId, text: 'x' });
    s.proxy.warnings = [w('native:a', 'native-client', 'a'), w('native-route:b', 'native-client', 'b')];
    expect(await s.ask()).toEqual(['native-client', 'nothing-sent?']);
    s.proxy.warnings = [w('isolate:b:x', 'background-isolate', 'b')];
    s.t.sessionEnded('a');
    expect(await s.ask()).toEqual(['nothing-sent?', 'bypass?']);
    s.proxy.warnings = [];
    s.t.output('b', 'I/flutter ( 1): [flutter_intercept] app set connectionFactory: its connections may bypass the intercept proxy\n');
    expect(await s.ask()).toEqual(['nothing-sent?', 'bypass?']);
    s.t.sessionEnded('b');
    s.start('b');
    expect(await s.ask()).toEqual(['nothing-sent?']);
  });

  it('an app that ended while it was asked is no app without traffic', async () => {
    const s = setup();
    s.start('a');
    s.http.mockImplementation(async () => (s.t.sessionEnded('a'), empty()));
    expect(await s.ask()).toEqual(['no-app', 'no-app?']);
  });
});

describe('did the proxy have this request?', () => {
  const T = NOW + 300_000;
  async function saw(s: ReturnType<typeof setup>, q: Partial<BypassQuery> = {}) {
    let r: boolean | undefined;
    s.http.mockImplementationOnce(async (_id, proxySaw) => ((r = proxySaw({ method: 'get', url: 'http://api.example/v1', startedAt: T, ...q })), undefined));
    await s.t.explain('panel');
    return r;
  }

  it('yes, also when it came only while the app was asked; no only when the list would surely have it', async () => {
    const s = setup();
    s.start('a');
    vi.setSystemTime(T);
    expect(await saw(s)).toBe(false);
    s.http.mockImplementationOnce(async (_id, proxySaw) => {
      s.proxy.add({ url: 'http://api.example:80/v1' });
      expect(proxySaw({ method: 'GET', url: 'http://api.example/v1', startedAt: T })).toBe(true);
      return undefined;
    });
    await s.t.explain('panel');
    expect(s.http).toHaveBeenCalledTimes(2);
    s.proxy.list = [{ ...s.proxy.list[0], captured: 'vm-profile' }];
    expect(await saw(s)).toBe(false);
  });

  it('REVIEW-20 #2.1: a request that a breakpoint changed is known by what the app sent', async () => {
    const s = setup();
    s.start('a');
    vi.setSystemTime(T);
    s.proxy.add({ method: 'POST', url: 'http://other.example/x' });
    expect(await saw(s)).toBe(false);
    s.proxy.asAppSent = (e) => ({ ...e, method: 'GET', url: 'http://api.example/v1' });
    expect(await saw(s)).toBe(true);
  });

  it('nobody can tell: from before the list was cleared, cut or lost, or the device has another time', async () => {
    const s = setup();
    s.start('a');
    vi.setSystemTime(T);
    s.proxy.add({ url: 'http://api.example/v1', startedAt: T - 10 * 60_000 });
    expect(await saw(s)).toBeUndefined();
    for (const lose of [() => s.t.cleared(), () => s.proxy.emit('removed', ['x']), () => s.proxy.emit('state', false)]) {
      s.proxy.list = [];
      vi.setSystemTime(Date.now() + 600_000);
      expect(await saw(s, { startedAt: Date.now() })).toBe(false);
      lose();
      expect(await saw(s, { startedAt: Date.now() + 60_000 })).toBeUndefined(); // the emulator may be a minute ahead
    }
    vi.setSystemTime(Date.now() + 600_000);
    s.proxy.emit('state', true); // a proxy that starts has lost nothing
    expect(await saw(s, { startedAt: Date.now() })).toBe(false);
  });

  it('on this computer there is one clock', async () => {
    const s = setup();
    s.start('a', { device: 'ios-simulator', deviceId: 'SIM', host: 'localhost' });
    vi.setSystemTime(T);
    s.t.cleared();
    expect(await saw(s, { startedAt: T })).toBeUndefined();
    expect(await saw(s, { startedAt: T + 1 })).toBe(false);
  });
});

describe('launches', () => {
  it('a skip of the last launch; a launch whose session came is no launch on its way', async () => {
    const s = setup();
    s.events.push({ time: NOW, result: 'rewrite', name: 'x' });
    expect(await s.ask()).toEqual(['no-app?']);
    s.t.sessionStarted('a', { device: 'macos', port: PORT });
    s.t.sessionEnded('a');
    expect(await s.ask()).toEqual(['no-app', 'no-app?']);
    s.events.push({ time: NOW, result: 'skip', code: 'test', reason: 'test entry point' });
    expect(await s.ask()).toEqual(['no-app', 'test?', 'no-app?']);
  });

  it('a session that is not ours: from its event, by name and device, each event once', () => {
    const events: LaunchEvent[] = [
      { time: 1, result: 'skip', code: 'release', name: 'shop', deviceId: 'A' },
      { time: 2, result: 'skip', code: 'launch-skipped', reason: 'why', name: 'shop', deviceId: 'B' },
      { time: 3, result: 'rewrite', name: 'shop' },
      { time: 4, result: 'error', code: 'launch-failed', name: 'admin' },
    ];
    const used = new WeakSet<LaunchEvent>();
    const of = (conf: object) => skippedSession({ type: 'dart', ...conf }, events, used);
    expect(of({ name: 'shopping' }).skipped).toEqual({}); // another one, with a name that starts the same
    expect(of({ name: 'shop (Pixel 9)', deviceId: 'A' })).toMatchObject({ event: events[0], skipped: { code: 'release' } });
    expect(of({ name: 'shop', deviceId: 'B' })).toMatchObject({ skipped: { code: 'launch-skipped', reason: 'why' } });
    expect(of({ name: 'shop', deviceId: 'A' }).skipped).toEqual({}); // both are used
    expect(of({ name: 'admin' }).skipped).toEqual({ code: 'launch-failed' });
    // without an event: what the configuration says
    expect(of({ name: 'q', request: 'attach' }).skipped).toEqual({ code: 'attached' });
    expect(of({ name: 'q', flutterMode: 'release' }).skipped).toEqual({ code: 'release' });
    expect(of({ name: 'q', debuggerType: 3 }).skipped).toEqual({ code: 'test' });
  });

  it('turned on by now, in the folder of the app', async () => {
    const s = setup();
    const folder = { enabled: false, webEnabled: true };
    s.t.sessionStarted('a', { device: 'macos', skipped: { code: 'off' }, settings: () => folder });
    expect(await s.ask()).toEqual(['off']);
    folder.enabled = true;
    expect(await s.ask()).toEqual(['started-before']);
    s.t.sessionEnded('a');
    s.t.sessionStarted('b', { device: 'web', skipped: { code: 'web-off' }, settings: () => ({ enabled: true, webEnabled: false }) });
    expect(await s.ask()).toEqual(['web-off']);
  });
});

describe('the buttons', () => {
  it('are done to the apps of the last answer that still run, for the one who asked', async () => {
    const s = setup();
    s.adb.mockResolvedValue('missing');
    for (const id of ['a', 'b']) s.start(id, { device: 'android-device', deviceId: id, deviceName: `Phone ${id} (android-arm64)`, host: 'localhost' });
    s.start('fine');
    s.proxy.add({ app: 'android:fine' });
    await s.t.explain('command');
    await s.t.act('reconnect', 'command');
    s.t.sessionEnded('a');
    await s.t.act('reconnect', 'command');
    expect(s.did).toEqual([['reconnect', ['app (Phone a)', 'app (Phone b)']], ['reconnect', ['app']]]);
    await expect(s.t.act('reconnect', 'panel')).rejects.toThrow('not running any more'); // the panel never asked
    await expect(s.t.act('restart-app', 'command')).rejects.toThrow('not running any more');
  });

  it('REVIEW-20 #2.5: of two panels, each acts on the apps of its own answers', async () => {
    const s = setup();
    const [one, two] = [{}, {}];
    s.adb.mockResolvedValue('missing');
    s.start('a', { device: 'android-device', deviceId: 'a', deviceName: 'Phone a (android-arm64)', host: 'localhost' });
    await s.t.explain('panel', one);
    s.start('b', { device: 'android-device', deviceId: 'b', deviceName: 'Phone b (android-arm64)', host: 'localhost' });
    await s.t.explain('panel', two);
    await s.t.act('reconnect', 'panel', one);
    await s.t.act('reconnect', 'panel', two);
    expect(s.did.map((d) => d[1].length)).toEqual([1, 2]);
    await expect(s.t.act('reconnect', 'panel', {})).rejects.toThrow('not running any more');
  });

  it('REVIEW-20 #2.6: a double click starts an app again once', async () => {
    const ran: string[][] = [];
    let done = () => undefined as void;
    const s = setup({ actions: { 'restart-app': (l) => (ran.push(l.map((x) => x.id)), new Promise<void>((r) => (done = r))) } });
    s.start('a', { port: PORT + 1 });
    expect(await s.ask()).toEqual(['started-before']);
    const first = s.t.act('restart-app', 'panel');
    await s.t.act('restart-app', 'panel');
    expect(ran).toEqual([['a']]);
    done();
    await first;
    void s.t.act('restart-app', 'panel'); // it was refused, or the app is still there: again is possible
    expect(ran).toHaveLength(2);
  });

  it('those for no app in particular; one the host does not have', async () => {
    const s = setup();
    await s.t.act('start-app', 'panel');
    await s.t.act('show-log', 'panel');
    expect(s.did).toEqual([['start-app', []], ['show-log', []]]);
    await expect(s.t.act('turn-on-web', 'panel')).rejects.toThrow('not possible here');
    s.settings.webEnabled = false;
    s.t.sessionStarted('w', { device: 'web', skipped: { code: 'web-off' } });
    expect((await s.t.explain('panel'))[0]).not.toHaveProperty('action');
  });

  it('the log has the reasons, and nothing else', async () => {
    const s = setup();
    s.start('a', { deviceId: 'SERIAL-1' });
    s.http.mockResolvedValue({ ...empty(), around: [{ host: 'secret.example', own: true }] });
    await s.t.explain('panel');
    expect(s.log).toEqual(['why no traffic: bypass']);
  });
});

describe('what a debug configuration says', () => {
  it('a session of ours', () => {
    const base = { type: 'dart', flutterInterceptOriginalProgram: path.join('x', 'main.dart'), flutterInterceptPort: 8899, flutterInterceptProxyHost: 'localhost', deviceId: 'SERIAL', deviceName: 'Pixel 9 (android-arm64)' };
    expect(preparedSession({ ...base, debuggerType: 2 })).toEqual({ program: path.join('x', 'main.dart'), deviceId: 'SERIAL', deviceName: 'Pixel 9 (android-arm64)', device: 'android-device', host: 'localhost', port: 8899 });
    expect(preparedSession({ ...base, debuggerType: 2, flutterInterceptLan: true, deviceId: '00008110-001234567890801E' })).toMatchObject({ device: 'ios-device', lan: true });
    expect(preparedSession({ ...base, flutterInterceptWeb: true, deviceId: 'chrome', debuggerType: 2 }).device).toBe('web');
    const dart = preparedSession({ ...base, debuggerType: 0 }); // runs on this computer
    expect(dart.deviceId).toBeUndefined();
    expect(['macos', 'linux', 'windows']).toContain(dart.device);
  });

  it('devices', () => {
    expect(['macos', 'windows', 'linux', 'chrome', 'web-server', 'emulator-5554', 'SERIAL', undefined].map((id) => deviceKindOf(id))).toEqual(['macos', 'windows', 'linux', 'web', 'web', 'android-emulator', 'other', 'other']);
  });
});

it('the names of the apps come from their projects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-why-'));
  try {
    for (const n of ['shop', 'admin']) {
      fs.mkdirSync(path.join(dir, n, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(dir, n, 'pubspec.yaml'), `name: ${n}\n`);
      fs.writeFileSync(path.join(dir, n, 'lib', 'main.dart'), '');
    }
    const s = setup();
    s.t.sessionStarted('1', { program: path.join(dir, 'shop', 'lib', 'main.dart'), device: 'macos', skipped: { code: 'release' } });
    s.t.sessionStarted('2', { program: path.join(dir, 'admin', 'lib', 'main.dart'), device: 'macos', skipped: { code: 'attached' } });
    expect((await s.t.explain('agent')).map((a) => [a.reason, a.app])).toEqual([['release', 'shop'], ['attached', 'admin']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
