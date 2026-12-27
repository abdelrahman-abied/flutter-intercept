/**
 * CONTRACTS §28.1: what is known about launches, running apps and traffic when somebody asks why there is none. The hosts fill it
 * (src/debug/noTraffic.ts). "Not known" is a missing field, never a guess: every `certain` answer rests on one of these.
 */
import type { NoTrafficAction, NoTrafficReason } from './types';

/** Why `rewrite.ts` left a launch alone; `launch-failed` also for a launch that couldn't be prepared. */
export type LaunchCode = Extract<NoTrafficReason, 'off' | 'web-off' | 'attached' | 'release' | 'test' | 'web-server' | 'own-browser-profile' | 'no-lan' | 'launch-failed' | 'launch-skipped'>;

export interface LaunchFact {
  /** Epoch ms. */
  at: number;
  result: 'rewrite' | 'skip' | 'error';
  code?: LaunchCode;
  /** As in the log: may hold paths, which `explainNoTraffic` cuts. */
  reason?: string;
  /** A session came of it, running or over. */
  started: boolean;
}

export type DeviceKind = 'android-emulator' | 'android-device' | 'ios-simulator' | 'ios-device' | 'macos' | 'linux' | 'windows' | 'web' | 'other';

/** The notes of the generated entry (`[flutter_intercept] …`) that say something about this. The app prints them: only ever a "maybe". */
export type EntryNote = 'unreachable' | 'own-connections' | 'grpc';

/** The app's own list of HTTP requests over the VM service, read once when somebody asks. */
export interface AppHttpList {
  /** Since when we have it turned on in every isolate, ms ago; 0: it was off somewhere when asked. DevTools can have emptied it or turned it off for a while. */
  keptMs: number;
  /**
   * Finished requests that didn't come through the proxy, by host, ≤ 3, newest first. `own`: made by a client of the app's own;
   * otherwise by ours, which goes to the server directly when it can't reach the proxy. `isolate`: by code in a background isolate.
   */
  around: { host: string; own: boolean; isolate?: true }[];
  /** Names of the native clients that made requests past the proxy ("cronet_http"), ≤ 3; '' when one didn't say. */
  native: string[];
  /** Native clients whose requests failed because the app doesn't trust our certificate, ≤ 3; absent: none. */
  untrusted?: string[];
  /** Requests that failed in the app, or that wait for an answer. */
  failed: number;
  pending: number;
  /** The rest: through the proxy, or nobody can tell. */
  through: number;
}

export interface AppFact {
  /** Of its pubspec. */
  name?: string;
  device: DeviceKind;
  /** Epoch ms: when it was started, as far as known. */
  since: number;
  /**
   * Not intercepted, and why; `started-before`: it ran before Flutter Intercept was there. No code: nobody knows. `on`: the setting
   * that left it alone (`off`, `web-off`) is on by now, in the folder of this app.
   */
  skipped?: { code?: LaunchCode | 'started-before'; reason?: string; on?: boolean };
  /** Its VM service answers. Absent or false: still being built or started, or it has none that we can reach. */
  up?: boolean;
  /** Its requests in the traffic list now, without connections that were passed on unread. */
  requests: number;
  /** The proxy has had a request of it, also one that is no longer in the list. */
  seen: boolean;
  /** Requests came that could be of this app or of another one: nothing is certain about it then. */
  shared?: boolean;
  /** Host names of its connections that were passed on unread, ≤ 3; empty: none. */
  unread: string[];
  /** Seen by the VM watcher. */
  native?: boolean;
  backgroundIsolate?: boolean;
  /** How it gets to the proxy; `unknown`: nobody could check, or the check failed. */
  reach: 'ok' | 'no-reverse' | 'lan-closed' | 'wrong-device' | 'old-port' | 'unknown';
  /** The debugger holds it. */
  stopped?: boolean;
  notes: EntryNote[];
  http?: AppHttpList;
}

export interface NoTrafficFacts {
  now: number;
  ide: 'vscode' | 'other';
  enabled: boolean;
  webEnabled: boolean;
  /** Oldest first; the last 10 count. */
  launches: LaunchFact[];
  /** Everything that was started here and still runs, intercepted or not. */
  apps: AppFact[];
  /** `apps` has the apps that aren't intercepted too. An older plugin doesn't tell about those. */
  knowsAll: boolean;
  /** Rows of the traffic list, without the browser's own requests and those sent by hand. */
  requests: number;
  /** Asked by the button of the empty panel: when there are requests, its filters hide them. */
  panelEmpty: boolean;
  /** What this host can do; an answer with another action has none. */
  can: readonly NoTrafficAction[];
}
