/**
 * CONTRACTS §27.2: the apps of this host's sessions as their requests name them (`Exchange.app`), for the panel, the agents and
 * the resilience check. Both hosts feed it: the start and end of a session, and what the VM watcher says of its process
 * (`VmHostDeps.onApp`). No vscode.
 *
 * The list leaves the host (agents, a screenshot of the panel): a device is named by its model or its kind, never by anything that
 * identifies one, and `place` is a keyed hash that means nothing elsewhere or after a restart of the host.
 */
import { createHmac, randomBytes } from 'crypto';
import { findPubspecRoot, readPubspec } from '../entry/generator';
import { kindFromId } from '../iosDevices';
import { cleanText } from '../rules/policy';
import type { AppInfo } from './protocol';

export const MAX_APPS = 20;
const MAX_NAME = 60;

export type DeviceType = 'android-emulator' | 'android-device' | 'ios-simulator' | 'ios-device' | 'macos' | 'linux' | 'windows' | 'web' | 'other';

export interface AppSession {
  /** The Dart program that was started (the user's, not our entry): its project names the app. */
  program: string;
  /** Absent: nobody knows which device it is, and the app has a place of its own. */
  deviceId?: string;
  /** Absent: from the id. */
  deviceType?: DeviceType;
  /** What the IDE calls the device, e.g. "Pixel 9". */
  deviceName?: string;
}

export interface AppList {
  sessionStarted(id: string, s: AppSession): void;
  /** `VmHostDeps.onApp`. */
  onApp(id: string, app: string | undefined): void;
  sessionEnded(id: string): void;
  /** Oldest first, ≤ MAX_APPS. */
  list(): AppInfo[];
  /** The process of a session; undefined when nobody knows, or it is over. */
  appOf(sessionId: string): string | undefined;
  /** `app` and what ran before it in its place: another process, the same app on the same device. */
  processesOf(app: string): ReadonlySet<string>;
  onDidChange(l: () => void): { dispose(): void };
}

const APP_ID = /^([a-z]{1,20}):[1-9]\d{0,9}$/;

const LABELS: Record<Exclude<DeviceType, 'other'>, string> = {
  'android-emulator': 'Android emulator', 'android-device': 'Android device', 'ios-simulator': 'iOS simulator', 'ios-device': 'iPhone',
  macos: 'macOS', linux: 'Linux', windows: 'Windows', web: 'Web browser',
};
const OF_OS = new Map<string, DeviceType>([['android', 'android-device'], ['macos', 'macos'], ['linux', 'linux'], ['windows', 'windows']]);

function typeOf(id: string | undefined): DeviceType {
  const v = (id ?? '').toLowerCase();
  if (v === 'macos' || v === 'linux' || v === 'windows') return v;
  if (/^emulator-\d+$/.test(v)) return 'android-emulator';
  const ios = kindFromId(id);
  return ios === 'other' ? 'other' : ios === 'ios-simulator' ? 'ios-simulator' : 'ios-device';
}

/** An address, a MAC, a UUID or UDID, or adb's name for a wireless device, which has the serial in it. */
const IDENTIFIES = /\d{1,3}(?:\.\d{1,3}){3}|(?:[0-9a-f]{0,4}:){2}|[0-9a-f]{8}-[0-9a-f]{4}|[0-9a-f]{20}|\badb-|_tcp\b/i;

/** The IDE's name for a device, unless it tells which one it is: a device without a model is called by its serial or address. */
function safeName(name: string | undefined, id: string | undefined): string | undefined {
  // Dart-Code: "Pixel 9 (android-arm64)"
  const text = cleanText((name ?? '').slice(0, 200), MAX_NAME).replace(/ \([\w.-]{1,30}\)$/, '').trim();
  if (!text || IDENTIFIES.test(text)) return undefined;
  const lower = text.toLowerCase();
  // `emulator-5554` has no such part; a serial, or one inside a longer id, does.
  const parts = (id ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((p) => p.length >= 6 && /\d/.test(p));
  if (lower === id?.toLowerCase() || parts.some((p) => lower.includes(p))) return undefined;
  return text;
}

/** "Pixel 9", "Android emulator", "macOS". `os`: from the app's own id. */
export function deviceLabel(s: Pick<AppSession, 'deviceId' | 'deviceType' | 'deviceName'>, os = ''): string {
  let type = !s.deviceType || s.deviceType === 'other' ? typeOf(s.deviceId) : s.deviceType;
  if (type === 'other') type = OF_OS.get(os) ?? 'other';
  // An iPhone's name is what its owner typed, mostly with their own name in it.
  if (type === 'ios-device') return /\biPad\b/i.test(s.deviceName ?? '') ? 'iPad' : LABELS[type];
  // Nobody knows whether it is a phone or a simulator: then its name may be the owner's as well.
  if (type === 'other' && os === 'ios') return /\biPad\b/i.test(s.deviceName ?? '') ? 'iPad' : 'iOS device';
  const name = safeName(s.deviceName, s.deviceId);
  // The emulator images' "model": sdk gphone64 arm64, Android SDK built for x86
  if (name && !/^(?:sdk[ _]|android sdk )/i.test(name)) return name;
  if (type === 'other') return name ?? 'Device';
  return LABELS[type];
}

interface Entry {
  info: AppInfo;
  sessionId: string;
}

export function createAppList(log?: (m: string) => void): AppList {
  const salt = randomBytes(32);
  const sessions = new Map<string, AppSession>();
  let entries: Entry[] = [];
  const listeners = new Set<() => void>();

  const changed = (): void => {
    for (const l of [...listeners]) {
      try {
        l();
      } catch (e) {
        log?.(`Apps: a listener failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };
  /** The same for the same project on the same device. Two devices never share one, also when nobody knows which they are. */
  const placeOf = (id: string, s: AppSession): string => {
    const root = findPubspecRoot(s.program) ?? s.program;
    const where = s.deviceId ? ['device', s.deviceId] : ['session', id];
    return createHmac('sha256', salt).update(JSON.stringify([root, ...where])).digest('hex').slice(0, 24);
  };
  /** The session's process is over, or nobody hears of it any more. */
  const stop = (id: string): boolean => {
    const running = entries.filter((e) => e.sessionId === id && e.info.running);
    for (const e of running) e.info = { ...e.info, running: false };
    return running.length > 0;
  };

  return {
    sessionStarted(id, s) {
      if (stop(id)) changed();
      sessions.set(id, { ...s });
    },
    onApp(id, app) {
      const s = sessions.get(id);
      const os = app === undefined ? undefined : APP_ID.exec(app)?.[1];
      if (!s || (app !== undefined && os === undefined)) return;
      if (app === undefined) {
        if (stop(id)) changed();
        return;
      }
      const place = placeOf(id, s);
      const known = entries.find((e) => e.info.app === app && e.info.place === place);
      if (known?.info.running && known.sessionId === id) return;
      stop(id); // another process in the same session
      if (known) {
        known.sessionId = id;
        known.info = { ...known.info, running: true };
      } else {
        const name = cleanText(readPubspec(findPubspecRoot(s.program) ?? '').name ?? '', MAX_NAME) || 'app';
        entries.push({ sessionId: id, info: { app, name, device: deviceLabel(s, os), place, running: true } });
        while (entries.length > MAX_APPS) entries.splice(Math.max(0, entries.findIndex((e) => !e.info.running)), 1);
      }
      changed();
    },
    sessionEnded(id) {
      sessions.delete(id);
      if (stop(id)) changed();
    },
    list: () => entries.map((e) => e.info),
    appOf: (id) => entries.find((e) => e.sessionId === id && e.info.running)?.info.app,
    processesOf(app) {
      const places = new Set(entries.filter((e) => e.info.app === app).map((e) => e.info.place));
      return new Set([app, ...entries.filter((e) => places.has(e.info.place)).map((e) => e.info.app)]);
    },
    onDidChange(l) {
      listeners.add(l);
      return { dispose: () => void listeners.delete(l) };
    },
  };
}

/**
 * Two devices can give their processes the same number, and the requests of both name the same app: nobody can tell them apart
 * then, so a check of "one" of them would be a check of both (CONTRACTS §27.2).
 */
export const AMBIGUOUS_APP = 'Two running apps have the same process number on their devices, so their requests can\'t be told apart. Close one of them, or start it again.';

/**
 * The restart between two tests of the check, the same in both hosts: apps in debug mode only (another session, in profile mode,
 * must not stop the check), and with `app` that one alone. Rejects when one of them didn't start again.
 */
export function createCheckRestart(deps: {
  sessions(): { id: string; mode: string }[];
  /** Resolves when the app has started again. */
  restart(sessionId: string): Promise<unknown>;
  appOf(sessionId: string): string | undefined;
}): { canRestart(app?: string): boolean; restart(app?: string): Promise<void> } {
  const targets = (app?: string) => deps.sessions().filter((s) => s.mode === 'debug' && (app === undefined || deps.appOf(s.id) === app));
  return {
    canRestart: (app) => targets(app).length > 0,
    async restart(app) {
      const list = targets(app);
      if (!list.length) throw new Error('No app in debug mode is running.');
      if (app !== undefined && list.length > 1) throw new Error(AMBIGUOUS_APP); // the second came while the check ran
      const results = await Promise.allSettled(list.map((s) => deps.restart(s.id)));
      const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
      if (errors.length) throw new Error(errors.join('; '));
    },
  };
}
