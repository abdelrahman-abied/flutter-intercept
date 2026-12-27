/**
 * CONTRACTS §28.1: "Why is there no traffic?". Facts in, reasons out. An answer is `certain` only when a fact says so of this very
 * app: a wrong "certain" sends people the wrong way.
 */
import type { AppFact, NoTrafficFacts } from './facts';
import { cut, hostList, plain, plainReason } from './text';
import type { NoTrafficAction, NoTrafficAnswer, NoTrafficReason } from './types';

export const MAX_ANSWERS = 5;
export const MAX_TEXT = 300;
const MAX_LAUNCHES = 10;
const MAX_APP = 100;
/** With the list on for less than this, an app that sends nothing is just an app that has only started. */
export const MIN_KEPT_MS = 5000;
/** A first build of a big app takes that long; after it, a launch without a session came to nothing. */
export const BUILD_MS = 15 * 60_000;
/** An older launch says nothing about what somebody waits for now. */
export const RECENT_MS = 30 * 60_000;

type Answer = Omit<NoTrafficAnswer, 'app'>;

const answer = (reason: NoTrafficReason, certain: boolean, text: string, fix?: string, action?: NoTrafficAction): Answer => ({
  reason,
  certain,
  text,
  ...(fix ? { fix } : {}),
  ...(action ? { action } : {}),
});

const AGAIN = 'Stop the app and start it again (a hot restart is not enough).';
const seconds = (ms: number) => (ms < 90_000 ? `${Math.floor(ms / 1000)} seconds` : `${Math.floor(ms / 60_000)} minutes`);
const run = (f: NoTrafficFacts) => (f.ide === 'vscode' ? 'with F5 (Run > Start Debugging)' : 'with Run or Debug');

/** A launch or a running app that was left alone, by its code. `past`: the last launch, and nobody knows whether that app runs. */
function skipped({ code, reason, on }: NonNullable<AppFact['skipped']>, f: NoTrafficFacts, past: boolean): Answer | undefined {
  const it = past ? 'The last launch' : 'This app';
  const sure = !past;
  switch (code) {
    case 'off':
      // it is on by now: only this app doesn't know
      if (on ?? f.enabled) return answer('started-before', sure, past ? 'The last app was started while Flutter Intercept was turned off.' : 'This app was started while Flutter Intercept was turned off.', AGAIN, 'restart-app');
      return answer('off', true, 'Flutter Intercept is turned off, so apps start without it.', 'Turn it on, then stop the app and start it again.', 'turn-on');
    case 'web-off':
      if (on ?? f.webEnabled) return answer('started-before', sure, `${past ? 'The last app' : 'This app'} was started while Flutter Web was turned off in the settings of Flutter Intercept.`, AGAIN, 'restart-app');
      return answer('web-off', true, 'Flutter Web is turned off in the settings of Flutter Intercept, so apps in the browser start without it.', 'Turn it on, then stop the app and start it again.', 'turn-on-web');
    case 'started-before':
      return answer('started-before', sure, 'This app was already running when Flutter Intercept was loaded.', AGAIN, 'restart-app');
    case 'attached':
      return answer('attached', sure, `${past ? 'The debugger was last attached' : 'The debugger was attached'} to an app that was already running, and Flutter Intercept can only prepare an app when it starts.`, `Stop the app and start it here ${run(f)}.`, 'start-app');
    case 'release':
      return answer('release', sure, `${it} is a release build, and Flutter Intercept never touches those.`, 'Start the app in debug or profile mode.');
    case 'test':
      return answer('test', sure, `${past ? 'The last launch was' : 'This is'} a test, and Flutter Intercept leaves tests alone.`, `Start the app itself ${run(f)}.`, 'start-app');
    case 'web-server':
      return answer('web-server', sure, `${it} uses the device "Web Server", where you open the page in your own browser, so its requests can't be seen.`, 'Choose Chrome or Edge as the device and start the app again.');
    case 'own-browser-profile':
      return answer('own-browser-profile', sure, `${it} opens Chrome with your own profile (--user-data-dir), and Flutter Intercept stays out of that.`, 'Take --user-data-dir out of the launch configuration and start the app again.');
    case 'no-lan':
      return answer('no-lan', sure, 'The iPhone had no way to reach this computer when the app was started: both need to be on the same private Wi-Fi.', 'Connect both to the same Wi-Fi, then stop the app and start it again.', 'restart-app');
    case 'launch-failed':
      return answer('launch-failed', sure, `Flutter Intercept could not prepare ${past ? 'the last launch' : 'this app'}: ${plainReason(reason) || 'unknown problem'}.`, 'Look at the log, then stop the app and start it again.', 'show-log');
    case 'launch-skipped':
      return answer('launch-skipped', sure, `Flutter Intercept left ${past ? 'the last launch' : 'this app'} alone: ${plainReason(reason) || 'no reason was given'}.`, 'Look at the log for this launch.', 'show-log');
    default:
      return undefined;
  }
}

const WIFI = "On the iPhone, allow Local Network for this app (Settings > Privacy & Security), and use the same Wi-Fi as this computer. Then start the app again.";

/** The app can't get to the proxy, or nobody knows whether it can and it says so itself. */
function unreachable(a: AppFact): Answer | undefined {
  if (a.seen || a.reach !== 'unknown') return undefined;
  if (a.device === 'ios-device') return answer('unknown', false, 'The iPhone may not be able to reach Flutter Intercept on this computer.', WIFI);
  if (a.device === 'android-device') return answer('no-reverse', false, 'The Android device may have no connection to Flutter Intercept on this computer.', 'Connect it again, then use the app.', 'reconnect');
  return answer('unknown', false, 'This app may not be able to reach Flutter Intercept on this computer.', AGAIN, 'restart-app');
}

function around(a: AppFact, list: NonNullable<AppFact['http']>): Answer {
  const hosts = hostList(list.around.map((x) => x.host));
  const to = hosts ? ` to ${hosts}` : '';
  const text = `${a.requests > 0 ? 'Some requests of this app' : 'Requests of this app'}${to} go to the server directly, not through Flutter Intercept.`;
  if (list.around.every((x) => x.isolate)) return answer('bypass', true, text, 'They come from a background isolate: send them from the main isolate in debug builds, or see the guide.', 'guide');
  // Our own client goes to the server directly when it can't reach the proxy: that isn't the fault of the app's code.
  const cause = list.around.every((x) => x.own) ? undefined : unreachable(a);
  if (cause) return answer('bypass', true, text, cause.fix, cause.action);
  return answer('bypass', true, text, 'Look for HttpOverrides or connectionFactory in the code of the app, and leave them out in debug builds.', 'guide');
}

const MAYBE_LOCALHOST = answer(
  'bypass',
  false,
  'If the page sends its requests to localhost, they are not seen: the browser never sends those through a proxy.',
  "Use this computer's network address in the app instead of localhost.",
);

function packages(names: readonly string[] = []): string {
  const good = [...new Set(names.filter((n) => /^[a-z][a-z0-9_]{0,39}$/.test(n)))].slice(0, 3);
  return good.length ? ` (${good.join(', ')})` : '';
}

function interceptedApp(a: AppFact, f: NoTrafficFacts): Answer[] {
  // The way to the proxy first: what is missing there also looks like an app that goes around it.
  if (a.reach === 'no-reverse') return [answer('no-reverse', true, 'The Android device has lost its connection to Flutter Intercept on this computer (adb reverse).', 'Connect it again; the app can keep running.', 'reconnect')];
  if (a.reach === 'lan-closed') return [answer('lan-closed', true, "The iPhone's way to Flutter Intercept was closed, for example because the network of this computer changed.", AGAIN, 'restart-app')];
  if (a.reach === 'old-port') return [answer('started-before', true, 'This app looks for Flutter Intercept where it no longer is: Flutter Intercept was started again after the app.', AGAIN, 'restart-app')];
  if (a.reach === 'wrong-device' && !a.seen) return [answer('wrong-device', true, 'This app was prepared for another device than the one it runs on.', AGAIN, 'restart-app')];

  const http = a.http;
  if (http?.around.length) return [around(a, http)];
  if (a.requests > 0) return [];
  if (http?.untrusted?.length) {
    return [answer('native-client', true, `Requests of a native HTTP client${packages(http.untrusted)} failed: this app doesn't trust the certificate of Flutter Intercept.`, 'Let the debug build trust it, or use the client of dart:io there; the guide has the details.', 'guide')];
  }
  if (a.native || http?.native.length) {
    return [answer('native-client', true, `This app sends requests with a native HTTP client${packages(http?.native)}, which doesn't go through Flutter Intercept.`, 'Use the client of dart:io in debug builds; the guide has the details.', 'guide')];
  }
  const sure = !a.shared;
  if (a.unread.length) {
    const hosts = hostList(a.unread);
    return [answer('passthrough', sure, `Connections of this app${hosts ? ` to ${hosts}` : ''} are passed on without being read.`, 'Show the connections that are passed on, and see why.', 'show-tunnels')];
  }
  if (a.stopped) return [answer('nothing-sent', true, "The debugger has stopped the app, so it can't send anything now.", 'Press Continue in the debugger.')];
  if (a.device === 'web') return [nothing(false), MAYBE_LOCALHOST];
  if (a.notes.includes('unreachable')) {
    const u = unreachable(a);
    if (u) return [u];
  }
  if (http && http.failed + http.pending > 0) {
    const n = http.failed + http.pending;
    return [
      http.failed > 0
        ? answer('unknown', false, `${http.failed === 1 ? 'A request' : `${http.failed} requests`} of this app failed before a server was reached.`, 'Check that the app may use the network (its internet permission) and that the device is online.')
        : answer('unknown', false, `${n === 1 ? 'A request' : `${n} requests`} of this app still wait${n === 1 ? 's' : ''} for an answer.`, 'Check that the server can be reached from the device.'),
    ];
  }
  const more: Answer[] = [];
  if (a.notes.includes('grpc')) more.push(answer('bypass', false, "The gRPC calls of this app go to the server directly: they can't be seen in this app.", 'Look at the debug console for the line that starts with [flutter_intercept].', 'show-log'));
  // Nothing at all in the app's own list: also no request that went another way. What it says is the list, not the app: DevTools can empty it.
  if (http && http.through === 0 && http.keptMs >= MIN_KEPT_MS && !a.backgroundIsolate) {
    return [answer('nothing-sent', true, `The app's own list of HTTP requests, turned on ${seconds(http.keptMs)} ago, is empty.`, 'Use the app so that it sends one, then look again.'), ...more];
  }
  if (a.notes.includes('own-connections')) more.push(answer('bypass', false, 'This app opens its connections itself (connectionFactory), and those may not go through Flutter Intercept.', 'Leave connectionFactory out in debug builds.', 'guide'));
  if (a.backgroundIsolate) more.push(answer('bypass', false, 'Requests from a background isolate of this app are not seen.', 'Send them from the main isolate in debug builds, or see the guide.', 'guide'));
  if (!a.up && !a.seen) {
    return [answer('nothing-sent', false, f.now - a.since < BUILD_MS ? 'This app may still be on its way: a first build can take some minutes.' : "This app doesn't answer the debugger, so it may not be running any more.", 'Wait until the app is open and use it, then look again.'), ...more];
  }
  return [nothing(a.seen), ...more];
}

function nothing(seen: boolean): Answer {
  return answer('nothing-sent', false, seen ? 'This app may have sent nothing since the list was cleared.' : 'This app may not have sent a request yet.', 'Use the app so that it sends one, then look again.');
}

function noApp(f: NoTrafficFacts): Answer[] {
  const last = f.launches.at(-1);
  const age = last ? f.now - last.at : Infinity;
  if (!f.enabled) return [answer('off', true, 'Flutter Intercept is turned off, so apps start without it.', `Turn it on, then start your app ${run(f)}.`, 'turn-on')];
  if (last?.result === 'rewrite' && !last.started && age < BUILD_MS) {
    return [answer('no-app', false, 'The app was started but may not be open yet: a first build can take some minutes.', 'Wait until the app is open and use it, then look again.')];
  }
  const out: Answer[] = [];
  const lately = last && last.result !== 'rewrite' && age < RECENT_MS ? last : undefined;
  // An app that was left alone may still run where nobody tells us about it.
  const why = lately && !(f.knowsAll && (lately.code === 'off' || lately.code === 'web-off')) ? skipped(lately, f, true) : undefined;
  if (why) out.push(why);
  if (f.knowsAll || !why) out.push(answer('no-app', true, 'No app that Flutter Intercept could prepare is running.', `Start your app here ${run(f)}.`, 'start-app'));
  out.push(
    answer('no-app', false, f.ide === 'vscode' ? "If your app is running, it may have been started in a terminal or in another window, and Flutter Intercept can't see it there." : "If your app is running, it may have been started in a terminal or in another IDE, and Flutter Intercept can't see it there.", `Stop it there and start it here ${run(f)}.`),
  );
  return out;
}

const UNKNOWN = answer('unknown', false, "Flutter Intercept doesn't know why this app shows no requests.", 'Look at the log for this launch.', 'show-log');

/** The answers with the apps they are about, as places in `facts.apps`: what an action is done to. */
export function explainApps(facts: NoTrafficFacts): { answer: NoTrafficAnswer; apps: number[] }[] {
  const f: NoTrafficFacts = { ...facts, launches: facts.launches.slice(-MAX_LAUNCHES) };
  /** The same answer for several apps is one answer. */
  const found = new Map<string, { a: Answer; apps: number[] }>();
  const add = (a: Answer, app?: number) => {
    const key = `${a.certain}\n${a.reason}\n${a.text}\n${a.fix}`;
    const known = found.get(key) ?? { a, apps: [] };
    found.set(key, known);
    if (app !== undefined) known.apps.push(app);
  };
  if (f.requests > 0) {
    const n = f.requests === 1 ? 'is 1 request' : `are ${f.requests} requests`;
    if (f.panelEmpty) add(answer('filtered', true, `There ${n}, but the filters of the panel hide ${f.requests === 1 ? 'it' : 'them'}.`, 'Clear the filters.', 'clear-filters'));
    else if (f.apps.every((a) => a.requests > 0)) add(answer('filtered', false, `There ${n} in the list. If the panel shows none, its filters hide ${f.requests === 1 ? 'it' : 'them'}.`, 'Clear the filters of the panel.', 'clear-filters'));
  }
  if (!f.apps.length) for (const a of noApp(f)) add(a);
  f.apps.forEach((app, i) => {
    const answers = app.skipped ? [skipped(app.skipped, f, false) ?? UNKNOWN] : interceptedApp(app, f);
    for (const a of answers) add(a, i);
  });
  if (!found.size) add(UNKNOWN);
  const list = [...found.values()].map(({ a, apps }): { answer: NoTrafficAnswer; apps: number[] } => {
    const { action, ...rest } = a;
    const names = f.apps.length > 1 ? [...new Set(apps.map((i) => plain(f.apps[i].name ?? '', 80) || 'app'))].join(', ') : '';
    return {
      answer: { ...rest, text: cut(a.text, MAX_TEXT), ...(action && f.can.includes(action) ? { action } : {}), ...(names ? { app: cut(names, MAX_APP) } : {}) },
      apps,
    };
  });
  return [...list.filter((x) => x.answer.certain), ...list.filter((x) => !x.answer.certain)].slice(0, MAX_ANSWERS);
}

/** ≤ 5, certain ones first, never empty. */
export function explainNoTraffic(facts: NoTrafficFacts): NoTrafficAnswer[] {
  return explainApps(facts).map((x) => x.answer);
}
