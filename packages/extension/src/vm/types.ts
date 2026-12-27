/**
 * VM service access for a running Dart/Flutter debug session (CONTRACTS §11.4). Shared types, lead-owned.
 * Implemented in src/vm/** (spike first: Dart-Code's DAP `callService` custom request vs a direct VM service
 * WebSocket from the `dart.debuggerUris` event).
 */
import type { Exchange } from '@flutter-intercept/proxy';
import type { AppHttpList } from '../doctor/facts';
import type { BypassQuery } from './profile';

/** CONTRACTS §26.2: the debugger has stopped the app: at an error (by default at every uncaught one), or for another reason. */
export type AppStop = 'exception' | 'other';

export interface VmSessionInfo {
  sessionId: string;   // vscode.DebugSession.id
  vmServiceUri?: string; // never logged with its auth token path segment
}

/** What the VM layer needs from the host. */
export interface VmHostDeps {
  /** Adds read-only exchanges captured from the app's HTTP profile (InterceptProxy.record). Returns their ids. */
  record(exchanges: Omit<Exchange, 'id'>[]): string[];
  /** Updates a previously recorded exchange (e.g. the response arrived). */
  update(id: string, patch: Partial<Exchange>): void;
  /** Session warnings for Status.warnings (replace the full set for this session). */
  setWarnings(sessionId: string, warnings: import('../ui/protocol').SessionWarning[]): void;
  log(msg: string): void;
  /**
   * CONTRACTS §13.3: setting `flutterIntercept.backgroundIsolates` — `"intercept"` installs the entry's overrides in
   * new isolates of intercepted sessions (debug mode); `"warn"` only warns (v0.5.0 behaviour). Read on each isolate.
   */
  backgroundIsolates?(): 'intercept' | 'warn';
  /**
   * CONTRACTS §26.2: a `Flutter.Error` event of this session: the raw `extensionData`, which is app input. Only with this
   * callback does the watcher open the extra WebSocket for them.
   */
  onFlutterError?(sessionId: string, data: unknown): void;
  /**
   * CONTRACTS §26.2: whether framework errors of this session reach `onFlutterError` now. Starts as false; false again
   * when the connection is lost, when the app stops posting them, and at the end of the session.
   */
  onStructuredErrors?(sessionId: string, on: boolean): void;
  /**
   * CONTRACTS §26.2: the debugger has stopped the app, or it runs again (undefined; also when the connection is lost and at the
   * end of the session). An app stopped at an error prints and posts that error only after Continue.
   */
  onStopped?(sessionId: string, why: AppStop | undefined): void;
  /**
   * CONTRACTS §27.2: the app's process as its requests name it (`Exchange.app`, `<os>:<pid>`), from `getVM`; undefined when the
   * connection is lost for good or the session ends.
   */
  onApp?(sessionId: string, app: string | undefined): void;
  /** Setting `flutterIntercept.appErrors`, read when a session starts; absent = true. */
  appErrors?(): boolean;
}

export interface VmWatcher {
  /** Start watching a debug session (called once the session runs our entry, or any Dart session for isolates). */
  attach(session: VmSessionInfo): Promise<void>;
  detach(sessionId: string): void;
  /** `appErrors()` changed: sessions that run already get their connection for errors and stops when it was turned on. */
  appErrorsChanged(): void;
  /**
   * CONTRACTS §28.1, only when somebody asks why there is no traffic: the app's own list of HTTP requests, compared with what the
   * proxy had. Where the list is off it is turned on for the next minute (not with `nativeClients: "off"`), so that asking again can
   * say more. Undefined: nobody can tell (no VM service, or no answer in time). Never rejects.
   */
  httpRequests(sessionId: string, proxySaw?: (q: BypassQuery) => boolean | undefined): Promise<AppHttpList | undefined>;
  dispose(): void;
}
