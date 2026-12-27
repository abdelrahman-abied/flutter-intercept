/**
 * CONTRACTS §28.1: gathers the facts for "why is there no traffic?" (src/doctor/explain.ts), the same in both hosts, and does what
 * the buttons of the answers do. All it does on its own is to remember: launches, every session that was started here, intercepted
 * or not, and which apps the proxy has heard of. The two checks (adb, the app's own list of requests) run only in `explain`. No vscode.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import { explainApps } from '../doctor';
import type { AppFact, AppHttpList, DeviceKind, EntryNote, LaunchCode, NoTrafficFacts } from '../doctor/facts';
import type { NoTrafficAction, NoTrafficAnswer } from '../doctor/types';
import { findPubspecRoot, readPubspec } from '../entry/generator';
import { kindFromId } from '../iosDevices';
import { deviceLabel } from '../ui/apps';
import type { SessionWarning } from '../ui/protocol';
import { plainUrl, PROXY_MATCH_WINDOW_MS, type BypassQuery } from '../vm/profile';
import { withSoftTimeout } from '../adb';
import { debuggerTypeName, HOST_KEY, isAndroidEmulator, isReleaseLaunch, isWebDevice, LAN_KEY, MARKER_KEY, ORIGINAL_PROGRAM_KEY, WEB_KEY, type DebugConfig } from './rewrite';

/** Each of the two checks. */
export const CHECK_MS = 3000;
const LAUNCHES = 10;
const MAX_SEEN = 200;
const MAX_NOTED = 50;
const EMULATOR_ONLY = '10.0.2.2';

/** One decision about a launch: VS Code's `InterceptEvent`, and what the sidecar's `prepareLaunch` said. */
export interface LaunchEvent {
  time: number;
  result: 'skip' | 'rewrite' | 'error';
  reason?: string;
  code?: LaunchCode;
  name?: string;
  deviceId?: string;
}

export interface SeenSession {
  /** The user's program: its project names the app. */
  program?: string;
  deviceId?: string;
  deviceName?: string;
  device: DeviceKind;
  /** The decision about its launch; absent: the latest one. */
  event?: LaunchEvent;
  /** Not intercepted (`AppFact.skipped`). */
  skipped?: AppFact['skipped'];
  /** The settings for its folder, where a folder can have its own. */
  settings?(): { enabled: boolean; webEnabled: boolean };
  /** Where the app looks for the proxy, as its launch was prepared. */
  host?: string;
  port?: number;
  lan?: boolean;
}

/** Who asks. The panel only offers it while it shows nothing. */
export type AskedBy = 'panel' | 'command' | 'agent';

export interface NoTrafficDeps {
  ide: NoTrafficFacts['ide'];
  /** Sessions that aren't intercepted are reported too. */
  knowsAll: boolean;
  settings(): { enabled: boolean; webEnabled: boolean };
  /** Oldest first. */
  launches(): readonly LaunchEvent[];
  proxy: {
    readonly running: boolean;
    readonly port: number | undefined;
    readonly lan: { port: number; peer?: string } | undefined;
    readonly warnings: SessionWarning[];
    getExchanges(): Exchange[];
    /** With the method and URL that the app sent, also after an edit. */
    asAppSent?(e: Exchange): Exchange;
    on(event: 'exchange', l: (e: Exchange) => void): unknown;
    on(event: 'removed', l: () => void): unknown;
    on(event: 'state', l: (running: boolean) => void): unknown;
  };
  /** The process of a session's app (src/ui/apps.ts). */
  appOf(sessionId: string): string | undefined;
  /** `VmWatcher.httpRequests`. */
  httpRequests(sessionId: string, proxySaw: (q: BypassQuery) => boolean | undefined): Promise<AppHttpList | undefined>;
  /** `adbReverseState`. */
  reverseState(port: number, deviceId: string): Promise<'ok' | 'missing' | undefined>;
  /** What this host can do; the sessions are those the answers were about and that still run. */
  actions: Partial<Record<HostAction, (sessions: { id: string; name: string }[]) => Promise<unknown> | unknown>>;
  log(msg: string): void;
  now?(): number;
}

/** The other two stay in the panel. */
export type HostAction = Exclude<NoTrafficAction, 'clear-filters' | 'show-tunnels'>;
export const HOST_ACTIONS: readonly HostAction[] = ['turn-on', 'turn-on-web', 'start-app', 'restart-app', 'reconnect', 'show-log', 'guide'];
/** They are done to the apps of the answer. */
const NEEDS_APP: readonly HostAction[] = ['restart-app', 'reconnect'];

export interface NoTraffic {
  sessionStarted(id: string, s: SeenSession): void;
  sessionEnded(id: string): void;
  /** The device turned out to be one that the launch wasn't prepared for. */
  wrongDevice(id: string): void;
  /** What an intercepted app printed. */
  output(id: string, text: string): void;
  /** `VmHostDeps.onStopped`. */
  stopped(id: string, on: boolean): void;
  /** The user emptied the list. */
  cleared(): void;
  /** `asker`: which of several panels; a button acts on the apps of the answers that this one got. */
  explain(by: AskedBy, asker?: object): Promise<NoTrafficAnswer[]>;
  act(action: HostAction, by: AskedBy, asker?: object): Promise<void>;
}

// ---- what a debug configuration says (VS Code)

export function deviceKindOf(deviceId: string | undefined, deviceName?: string): DeviceKind {
  if (!deviceId) return 'other';
  if (deviceId === 'macos' || deviceId === 'linux' || deviceId === 'windows') return deviceId;
  if (isWebDevice(deviceId)) return 'web';
  if (isAndroidEmulator(deviceId)) return 'android-emulator';
  const ios = kindFromId(deviceId);
  if (ios !== 'other') return ios === 'ios-simulator' ? 'ios-simulator' : 'ios-device';
  return /\(android-[\w-]{1,20}\)$/.test(deviceName ?? '') ? 'android-device' : 'other'; // Dart-Code: "Pixel 9 (android-arm64)"
}

const THIS_COMPUTER: DeviceKind = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** A session of ours, from its configuration. */
export function preparedSession(conf: DebugConfig): SeenSession {
  const flutter = conf[WEB_KEY] === true || debuggerTypeName(conf.debuggerType) === 'Flutter';
  const deviceId = flutter ? text(conf.deviceId) : undefined;
  const deviceName = flutter ? text(conf.deviceName) : undefined;
  return {
    program: text(conf[ORIGINAL_PROGRAM_KEY]),
    deviceId,
    deviceName,
    // a plain Dart program runs on this computer, whatever device is chosen
    device: conf[WEB_KEY] === true ? 'web' : flutter ? deviceKindOf(deviceId, deviceName) : THIS_COMPUTER,
    host: text(conf[HOST_KEY]) ?? 'localhost',
    ...(typeof conf[MARKER_KEY] === 'number' ? { port: conf[MARKER_KEY] } : {}),
    ...(conf[LAN_KEY] === true ? { lan: true } : {}),
  };
}

/**
 * A session that isn't ours: the event of its launch says why. Dart-Code calls a session "<name> (<device>)". `used`: events that
 * belong to another session. Without an event only what the configuration itself says.
 */
export function skippedSession(conf: DebugConfig, launches: readonly LaunchEvent[], used: WeakSet<LaunchEvent>): SeenSession {
  const name = text(conf.name) ?? '';
  const deviceId = text(conf.deviceId);
  const event = launches
    .slice(-2 * LAUNCHES)
    .reverse()
    .find((e) => e.result !== 'rewrite' && !used.has(e) && (e.name === undefined || e.name === name || name.startsWith(`${e.name} (`)) && (!e.deviceId || !deviceId || e.deviceId === deviceId));
  if (event) used.add(event);
  const type = debuggerTypeName(conf.debuggerType);
  const code: LaunchCode | undefined =
    event?.code ?? (conf.request === 'attach' ? 'attached' : isReleaseLaunch(conf) ? 'release' : type?.endsWith('Test') ? 'test' : undefined);
  const deviceName = text(conf.deviceName);
  return {
    program: text(conf[ORIGINAL_PROGRAM_KEY]) ?? text(conf.program),
    deviceId,
    deviceName,
    device: type === 'Dart' ? THIS_COMPUTER : deviceKindOf(deviceId, deviceName),
    ...(event ? { event } : {}),
    skipped: { ...(code ? { code } : {}), ...(event?.reason ? { reason: event.reason } : {}) },
  };
}

// ---- the notes of the generated entry (entry/generator.ts `_note`)

const NOTE = '[flutter_intercept]';
const NOTES: readonly [EntryNote, RegExp][] = [
  ['unreachable', /\[flutter_intercept\] request sources are unavailable \(could not reach/],
  ['own-connections', /\[flutter_intercept\] app set connectionFactory/],
  ['grpc', /\[flutter_intercept\] gRPC calls are not intercepted/],
];

interface Session extends SeenSession {
  since: number;
  wrong?: boolean;
}

const isRow = (e: Exchange) => !e.initiator && !e.browserInternal;
/** Read by the proxy as a request of the app. */
const isRequest = (e: Exchange) => isRow(e) && !e.captured && e.kind !== 'tunnel';

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function createNoTraffic(deps: NoTrafficDeps): NoTraffic {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const started = new WeakSet<LaunchEvent>();
  const stopped = new Set<string>();
  /** Before `sessionStarted` too: a debug adapter speaks first. */
  const notes = new Map<string, Set<EntryNote>>();
  /** App (`Exchange.app`) → when its last request came. */
  const seen = new Map<string, number>();
  let lastRequest = 0;
  /** Rows left the list then: a request from before may have been one of them. */
  let forgotten = -Infinity;
  const asking = new Map<object | AskedBy, Promise<NoTrafficAnswer[]>>();
  /** What each button of the last answers is about. */
  const targets = new Map<AskedBy, Map<NoTrafficAction, string[]>>();
  const panels = new WeakMap<object, Map<NoTrafficAction, string[]>>();
  /** Sessions being stopped and started again: a second click must not start the app twice. */
  const restarting = new Set<string>();

  deps.proxy.on('exchange', (e) => {
    if (!isRequest(e)) return;
    if (e.startedAt > lastRequest) lastRequest = e.startedAt;
    if (!e.app || (seen.get(e.app) ?? 0) >= e.startedAt) return;
    seen.delete(e.app);
    seen.set(e.app, e.startedAt);
    if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value as string);
  });
  deps.proxy.on('removed', () => (forgotten = now()));
  deps.proxy.on('state', (running) => {
    if (!running) forgotten = now();
  });

  /**
   * Like the VM watcher's `proxySaw`, but "no" only when the list surely would have the request: a wrong "no" is an app wrongly
   * blamed. It reads the list at the first question, when the app has given its own one: every finished request is in it by then.
   */
  function proxySaw(s: Session): (q: BypassQuery) => boolean | undefined {
    const skew = s.device === THIS_COMPUTER || s.device === 'ios-simulator' ? 0 : PROXY_MATCH_WINDOW_MS; // the clock of another device
    let had: Map<string, number[]> | undefined;
    const key = (method: string, url: string) => `${method.toUpperCase()} ${plainUrl(url)}`;
    return (q) => {
      if (!had) {
        had = new Map();
        for (const x of deps.proxy.getExchanges()) {
          if (x.captured) continue;
          const e = deps.proxy.asAppSent?.(x) ?? x;
          const k = key(e.method, e.url);
          const times = had.get(k);
          if (times) times.push(e.startedAt);
          else had.set(k, [e.startedAt]);
        }
      }
      const times = had.get(key(q.method, q.url));
      if (times?.some((t) => Math.abs(t - q.startedAt) <= PROXY_MATCH_WINDOW_MS)) return true;
      // The same request at another time: maybe the device has another time.
      return times || q.startedAt <= forgotten + skew ? undefined : false;
    };
  }

  function names(all: [string, Session][]): string[] {
    const list = all.map(([, s]) => (s.program ? readPubspec(findPubspecRoot(s.program) ?? '').name : undefined) ?? 'app');
    return list.map((n, i) => (list.indexOf(n) === list.lastIndexOf(n) ? n : `${n} (${deviceLabel({ deviceId: all[i][1].deviceId, deviceType: all[i][1].device, deviceName: all[i][1].deviceName })})`));
  }

  /** What is known without asking anybody. */
  function gather(all: [string, Session][], list: Exchange[], at: number): AppFact[] {
    const title = names(all);
    const ours = all.filter(([, s]) => !s.skipped);
    const only = ours.length === 1 ? ours[0][0] : undefined;
    const apps = new Map(ours.map(([id]) => [id, deps.appOf(id)]));
    const known = new Set(apps.values());
    const loose = list.filter((e) => (isRequest(e) || e.kind === 'tunnel') && !(e.app && known.has(e.app)));
    return all.map(([id, s], i): AppFact => {
      const app = apps.get(id);
      const maybe = s.skipped ? [] : loose.filter((e) => e.startedAt >= s.since);
      const mine = [...(app ? list.filter((e) => e.app === app && (isRequest(e) || e.kind === 'tunnel')) : []), ...(id === only ? maybe : [])];
      const requests = mine.filter(isRequest).length;
      const warnings = deps.proxy.warnings.filter((w) => w.sessionId === id);
      return {
        name: title[i],
        device: s.device,
        since: Math.min(s.since, at),
        ...(s.skipped ? { skipped: { ...s.skipped, ...(s.settings ? { on: s.skipped.code === 'web-off' ? s.settings().webEnabled : s.settings().enabled } : {}) } } : {}),
        up: app !== undefined,
        requests,
        seen: requests > 0 || (app !== undefined && (seen.get(app) ?? 0) >= s.since) || (id === only && lastRequest >= s.since),
        ...(maybe.length && id !== only ? { shared: true } : {}),
        unread: [...new Set((id === only ? mine : [...mine, ...maybe]).filter((e) => e.kind === 'tunnel').map((e) => hostOf(e.url)))].slice(0, 3),
        // not `native-route:`: those do go through the proxy
        ...(warnings.some((w) => w.id.startsWith('native:')) ? { native: true } : {}),
        ...(warnings.some((w) => w.kind === 'background-isolate') ? { backgroundIsolate: true } : {}),
        reach: 'unknown',
        ...(stopped.has(id) ? { stopped: true } : {}),
        notes: [...(notes.get(id) ?? [])],
      };
    });
  }

  /** The way from the app to the proxy; asks adb where the app uses `localhost` on an Android device. */
  async function reachOf(s: Session): Promise<Pick<AppFact, 'reach'> & Partial<Pick<AppFact, 'device'>>> {
    if (s.wrong) return { reach: 'wrong-device' };
    const { lan, port, running } = deps.proxy;
    if (s.lan) return { reach: !lan || (s.port !== undefined && lan.port !== s.port) ? 'lan-closed' : lan.peer ? 'ok' : 'unknown' };
    if (!running || (s.port !== undefined && port !== s.port)) return { reach: 'old-port' };
    if (s.device === 'ios-device') return { reach: 'wrong-device' }; // an iPhone needs the LAN listener
    if (s.host === EMULATOR_ONLY) return { reach: s.device === 'android-emulator' ? 'ok' : s.device === 'other' && !s.deviceId ? 'unknown' : 'wrong-device' };
    if (s.device !== 'android-device' && s.device !== 'android-emulator' && s.device !== 'other') return { reach: 'ok' };
    if (!s.deviceId || port === undefined) return { reach: 'unknown' };
    const state = await withSoftTimeout(deps.reverseState(port, s.deviceId), CHECK_MS);
    // adb knows it, so it is an Android device
    return state ? { reach: state === 'ok' ? 'ok' : 'no-reverse', ...(s.device === 'other' ? { device: 'android-device' as const } : {}) } : { reach: 'unknown' };
  }

  async function explain(by: AskedBy, asker?: object): Promise<NoTrafficAnswer[]> {
    const at = now();
    const all = [...sessions];
    const list = deps.proxy.getExchanges(); // before the checks: what comes while they run is for the panel to show
    const apps = gather(all, list, at);
    await Promise.all(
      all.map(async ([id, s], i) => {
        if (s.skipped) return;
        const [reach, http] = await Promise.all([
          reachOf(s),
          s.device === 'web' ? undefined : withSoftTimeout(deps.httpRequests(id, proxySaw(s)), CHECK_MS),
        ]);
        Object.assign(apps[i], reach, http ? { http } : {});
      }),
    );
    const alive = all.flatMap(([id], i) => (sessions.has(id) ? [i] : [])); // one that ended meanwhile is no app without traffic
    const facts: NoTrafficFacts = {
      now: at,
      ide: deps.ide,
      ...deps.settings(),
      launches: deps
        .launches()
        .slice(-LAUNCHES)
        .map((e) => ({ at: e.time, result: e.result, code: e.code, reason: e.reason, started: started.has(e) })),
      apps: alive.map((i) => apps[i]),
      knowsAll: deps.knowsAll,
      requests: list.filter(isRow).length,
      panelEmpty: by === 'panel',
      can: [...HOST_ACTIONS.filter((a) => deps.actions[a]), 'clear-filters', 'show-tunnels'],
    };
    const found = explainApps(facts);
    const about = new Map<NoTrafficAction, string[]>();
    for (const { answer, apps: of } of found) {
      if (answer.action) about.set(answer.action, [...(about.get(answer.action) ?? []), ...of.map((i) => all[alive[i]][0])]);
    }
    if (asker) panels.set(asker, about);
    else targets.set(by, about);
    deps.log(`why no traffic: ${found.map(({ answer: a }) => `${a.reason}${a.certain ? '' : '?'}`).join(', ')}`);
    return found.map((x) => x.answer);
  }

  return {
    sessionStarted(id, s) {
      // An app that nobody saw being launched here has no event.
      const event = s.event ?? (s.skipped ? undefined : deps.launches().at(-1));
      if (event) started.add(event);
      sessions.set(id, { ...s, since: Math.min(event?.time ?? now(), now()) });
    },
    sessionEnded(id) {
      sessions.delete(id);
      notes.delete(id);
      stopped.delete(id);
    },
    wrongDevice(id) {
      const s = sessions.get(id);
      if (s) s.wrong = true;
    },
    output(id, said) {
      if (!said.includes(NOTE)) return;
      const of = notes.get(id) ?? new Set();
      for (const [note, re] of NOTES) if (re.test(said)) of.add(note);
      notes.set(id, of);
      if (notes.size > MAX_NOTED) notes.delete(notes.keys().next().value as string);
    },
    stopped(id, on) {
      if (on) stopped.add(id);
      else stopped.delete(id);
    },
    cleared: () => void (forgotten = now()),
    explain(by, asker) {
      // Two clicks are one question.
      const key = asker ?? by;
      let running = asking.get(key);
      if (!running) {
        running = explain(by, asker).finally(() => asking.delete(key));
        asking.set(key, running);
      }
      return running;
    },
    async act(action, by, asker) {
      const run = deps.actions[action];
      if (!run) throw new Error('This is not possible here.');
      const ids = (asker ? panels.get(asker) : targets.get(by))?.get(action) ?? [];
      let alive = [...sessions].filter(([id]) => ids.includes(id));
      if (NEEDS_APP.includes(action) && !alive.length) throw new Error('The app is not running any more. Start it again.');
      if (action === 'restart-app') {
        alive = alive.filter(([id]) => !restarting.has(id));
        if (!alive.length) return;
      }
      const title = names(alive);
      const ending = action === 'restart-app' ? alive.map(([id]) => id) : [];
      for (const id of ending) restarting.add(id);
      try {
        await run(alive.map(([id], i) => ({ id, name: title[i] })));
      } finally {
        for (const id of ending) restarting.delete(id);
      }
    },
  };
}
