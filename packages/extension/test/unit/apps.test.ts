// CONTRACTS §27.2: the apps of a host's sessions. What matters: nothing in the list tells which device it is, and `place` is the same
// for the same project on the same device, and for nothing else.
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AMBIGUOUS_APP, createAppList, createCheckRestart, deviceLabel, MAX_APPS, type AppSession } from '../../src/ui/apps';
import { cleanUp, tmp } from './v0180.fakes';

afterEach(cleanUp);

function project(name: string | undefined, dir = tmp()): string {
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pubspec.yaml'), name === undefined ? 'nothing: here\n' : `name: ${name}\n`);
  return path.join(dir, 'lib', 'main.dart');
}
const PIXEL: Omit<AppSession, 'program'> = { deviceId: 'emulator-5554', deviceName: 'Pixel 9 (android-arm64)' };

describe('the list', () => {
  it('names the app and its device from the first word of its process to the end of the session', () => {
    const l = createAppList();
    const changes = vi.fn();
    l.onDidChange(changes);
    l.sessionStarted('s', { program: project('shop'), ...PIXEL });
    expect(l.list()).toEqual([]); // not known yet
    expect(changes).not.toHaveBeenCalled();
    l.onApp('s', 'android:4321');
    expect(l.list()).toEqual([{ app: 'android:4321', name: 'shop', device: 'Pixel 9', place: expect.stringMatching(/^[0-9a-f]{24}$/), running: true }]);
    expect(l.appOf('s')).toBe('android:4321');
    l.onApp('s', 'android:4321'); // said again
    expect(changes).toHaveBeenCalledTimes(1);
    l.onApp('s', undefined);
    expect(l.list()).toMatchObject([{ app: 'android:4321', running: false }]);
    expect(l.appOf('s')).toBeUndefined();
    l.sessionEnded('s');
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('a session that ends without a word of its process takes the app with it', () => {
    const l = createAppList();
    l.sessionStarted('s', { program: project('shop'), ...PIXEL });
    l.onApp('s', 'android:1');
    l.sessionEnded('s');
    expect(l.list()[0].running).toBe(false);
    l.onApp('s', 'android:2'); // too late
    expect(l.list()).toHaveLength(1);
  });

  it('takes no name that is not one, and nothing of a session it does not know', () => {
    const l = createAppList();
    l.sessionStarted('s', { program: project('shop'), ...PIXEL });
    for (const app of ['', 'android', 'android:0', 'android:-1', 'Android:1', 'android:1\n', 'a:b:1', `${'a'.repeat(21)}:1`, '__proto__']) l.onApp('s', app);
    l.onApp('other', 'android:1');
    expect(l.list()).toEqual([]);
  });

  it('a project without a readable name is "app"; one with a strange name is cleaned and cut', () => {
    const l = createAppList();
    l.sessionStarted('a', { program: project(undefined), ...PIXEL });
    l.onApp('a', 'android:1');
    l.sessionStarted('b', { program: '/no/such/project/bin/tool.dart', deviceId: 'host' });
    l.onApp('b', 'macos:2');
    expect(l.list().map((a) => [a.name, a.device])).toEqual([['app', 'Pixel 9'], ['app', 'macOS']]);
  });

  it(`keeps ${MAX_APPS}: the oldest stopped ones go first, a running one only when all run`, () => {
    const l = createAppList();
    const program = project('shop');
    for (let i = 1; i <= MAX_APPS; i++) {
      l.sessionStarted(`s${i}`, { program, deviceId: `emulator-${i}` });
      l.onApp(`s${i}`, `android:${i}`);
    }
    l.sessionEnded('s3');
    l.sessionEnded('s2');
    const add = (n: number) => {
      l.sessionStarted(`s${n}`, { program, deviceId: `emulator-${n}` });
      l.onApp(`s${n}`, `android:${n}`);
      expect(l.list()).toHaveLength(MAX_APPS);
      return l.list().map((a) => a.app);
    };
    expect(add(101)).not.toContain('android:2');
    expect(add(102)).not.toContain('android:3');
    expect(l.list().every((a) => a.running)).toBe(true);
    const last = add(103);
    expect(last).not.toContain('android:1');
    expect(last.at(-1)).toBe('android:103'); // the new one is never the one to go
  });

  it('a listener that throws stops nobody', () => {
    const log = vi.fn();
    const l = createAppList(log);
    const after = vi.fn();
    l.onDidChange(() => {
      throw new Error('boom');
    });
    l.onDidChange(after).dispose();
    l.onDidChange(after);
    l.sessionStarted('s', { program: project('shop'), ...PIXEL });
    l.onApp('s', 'android:1');
    expect(after).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('boom');
  });
});

describe('place', () => {
  /** The place of one app that runs, told by session `id`. */
  const placeOf = (l: ReturnType<typeof createAppList>, id: string, app: string, s: AppSession): string => {
    l.sessionStarted(id, s);
    l.onApp(id, app);
    return l.list().find((a) => a.app === app)!.place;
  };

  it('the same for the project on the device again, another one for each other project or device', () => {
    const l = createAppList();
    const program = project('shop');
    const first = placeOf(l, 'a', 'android:1', { program, ...PIXEL });
    l.sessionEnded('a');
    // another entry file of the project, a new name for the device
    expect(placeOf(l, 'b', 'android:2', { program: path.join(path.dirname(program), 'main_dev.dart'), deviceId: PIXEL.deviceId })).toBe(first);
    expect(placeOf(l, 'c', 'android:3', { program, deviceId: 'emulator-5556', deviceName: PIXEL.deviceName })).not.toBe(first);
    expect(placeOf(l, 'd', 'android:4', { program: project('shop'), ...PIXEL })).not.toBe(first);
    expect([...l.processesOf('android:2')].sort()).toEqual(['android:1', 'android:2']);
    expect([...l.processesOf('android:3')]).toEqual(['android:3']);
    expect([...l.processesOf('ios:9')]).toEqual(['ios:9']);
  });

  it('two sessions on devices nobody knows never share one; a second process in one session does', () => {
    const l = createAppList();
    const program = project('shop');
    const a = placeOf(l, 'a', 'android:1', { program });
    expect(placeOf(l, 'b', 'android:2', { program })).not.toBe(a);
    l.onApp('a', 'android:3');
    expect(l.list().map((x) => [x.app, x.running, x.place === a])).toEqual([['android:1', false, true], ['android:2', true, false], ['android:3', true, true]]);
  });

  it('says nothing: another host start gives another one, and no path or id is in the list', () => {
    const program = project('shop');
    const s = { program, deviceId: '2A101FDH2001YZ', deviceName: '2A101FDH2001YZ (android-arm64)' };
    const [a, b] = [createAppList(), createAppList()].map((l) => {
      placeOf(l, 's', 'android:1', s);
      return l.list()[0];
    });
    expect(a.place).not.toBe(b.place);
    expect(JSON.stringify(a)).not.toMatch(/2A101FDH2001YZ/i);
    expect(JSON.stringify(a)).not.toContain(path.dirname(program));
  });
});

describe('deviceLabel', () => {
  it.each<[string, Parameters<typeof deviceLabel>[0], string, string]>([
    ['a phone by its model', { deviceId: '2A101FDH2001YZ', deviceName: 'Pixel 9 (android-arm64)' }, 'android', 'Pixel 9'],
    ['a phone called by its serial', { deviceId: '2A101FDH2001YZ', deviceName: '2A101FDH2001YZ' }, 'android', 'Android device'],
    ['a name with the serial in it', { deviceId: '2A101FDH2001YZ', deviceName: 'Pixel 2a101fdh2001yz' }, 'android', 'Android device'],
    ['a phone over Wi-Fi, by its address', { deviceId: '203.0.113.7:5555', deviceName: '203.0.113.7:5555' }, 'android', 'Android device'],
    ['its model is fine', { deviceId: '203.0.113.7:5555', deviceName: 'SM G991B' }, 'android', 'SM G991B'],
    ['adb\'s name for a wireless phone', { deviceId: 'adb-2A101FDH2001YZ-AbCdEf._adb-tls-connect._tcp', deviceName: 'adb-2A101FDH2001YZ-AbCdEf._adb-tls-connect._tcp' }, 'android', 'Android device'],
    ['an address of IPv6', { deviceId: '[2001:db8::7]:5555', deviceName: '2001:db8::7' }, 'android', 'Android device'],
    ['an emulator', { deviceId: 'emulator-5554' }, 'android', 'Android emulator'],
    ['an emulator with the name of its image', { deviceId: 'emulator-5554', deviceName: 'sdk gphone64 arm64 (android-arm64)' }, 'android', 'Android emulator'],
    ['a simulator', { deviceId: '01234567-89AB-CDEF-0123-456789ABCDEF', deviceName: 'iPhone 17 Pro (ios)' }, 'ios', 'iPhone 17 Pro'],
    ['a simulator called by its UDID', { deviceId: '01234567-89AB-CDEF-0123-456789ABCDEF', deviceName: '01234567-89ab-cdef-0123-456789abcdef' }, 'ios', 'iOS simulator'],
    ['an iPhone never by the name its owner gave it', { deviceId: '00008130-000123456789001E', deviceName: "Alex's iPhone (ios)" }, 'ios', 'iPhone'],
    ['nor an iPad', { deviceId: '00008130-000123456789001E', deviceName: 'iPad of Alex' }, 'ios', 'iPad'],
    ['the kind the IDE knows', { deviceId: 'x', deviceType: 'ios-device', deviceName: 'Alex' }, 'ios', 'iPhone'],
    ['this computer', { deviceId: 'macos', deviceName: 'macOS (darwin-arm64)' }, 'macos', 'macOS'],
    ['a Dart program', { deviceId: 'host' }, 'linux', 'Linux'],
    ['nothing known', {}, '', 'Device'],
    ['only the system', {}, 'ios', 'iOS device'],
    ['an iOS device of an unknown kind: its name may be its owner\'s', { deviceName: "Alex's iPhone" }, 'ios', 'iOS device'],
    ['also when its id is a name', { deviceId: 'Alex', deviceType: 'other', deviceName: "Alex's iPhone (ios)" }, 'ios', 'iOS device'],
    ['nor an iPad of an unknown kind', { deviceId: 'Alex', deviceName: "Alex's iPad" }, 'ios', 'iPad'],
    ['control characters', { deviceId: 'x', deviceName: 'Pi\u202exel\n9' }, 'android', 'Pi xel 9'],
  ])('%s', (_what, s, os, want) => expect(deviceLabel(s, os)).toBe(want));

  it('a long name is cut, in no time', () => {
    const t = performance.now();
    expect(deviceLabel({ deviceId: 'x', deviceName: 'Pixel '.repeat(200_000) }, 'android').length).toBeLessThanOrEqual(60);
    expect(performance.now() - t).toBeLessThan(200);
  });
});

describe('the restart between two tests (createCheckRestart)', () => {
  const make = (sessions: { id: string; mode: string }[], restart: (id: string) => Promise<unknown> = async () => undefined) => {
    const asked: string[] = [];
    const apps: Record<string, string> = { a: 'android:1', b: 'ios:2' };
    return { asked, r: createCheckRestart({ sessions: () => sessions, restart: (id) => (asked.push(id), restart(id)), appOf: (id) => apps[id] }) };
  };
  const both = [{ id: 'a', mode: 'debug' }, { id: 'p', mode: 'profile' }, { id: 'b', mode: 'debug' }, { id: 'd', mode: 'dart' }];

  it('every app in debug mode; a session in profile mode next to them is left alone and is no failure', async () => {
    const { r, asked } = make(both);
    expect(r.canRestart()).toBe(true);
    await r.restart();
    expect(asked).toEqual(['a', 'b']);
  });

  it('with an app that one alone', async () => {
    const { r, asked } = make(both);
    expect(r.canRestart('ios:2')).toBe(true);
    await r.restart('ios:2');
    expect(asked).toEqual(['b']);
    for (const app of ['android:9', 'undefined']) {
      expect(r.canRestart(app)).toBe(false);
      await expect(r.restart(app)).rejects.toThrow('No app in debug mode is running.');
    }
    expect(asked).toEqual(['b']);
  });

  it('two devices with the same process number: neither, for one of them may not be meant', async () => {
    const asked: string[] = [];
    const r = createCheckRestart({ sessions: () => both, restart: async (id) => asked.push(id), appOf: () => 'android:1' });
    await expect(r.restart('android:1')).rejects.toThrow(AMBIGUOUS_APP);
    expect(asked).toEqual([]);
    await r.restart(); // all of them is clear
    expect(asked).toEqual(['a', 'b']);
  });

  it('nothing to restart, and one that fails', async () => {
    await expect(make([{ id: 'p', mode: 'profile' }]).r.restart()).rejects.toThrow('No app in debug mode is running.');
    expect(make([]).r.canRestart()).toBe(false);
    const { r, asked } = make(both, (id) => (id === 'a' ? Promise.reject(new Error('no answer')) : Promise.resolve()));
    await expect(r.restart()).rejects.toThrow(/^no answer$/);
    expect(asked).toEqual(['a', 'b']); // the other one is not left out
  });
});
