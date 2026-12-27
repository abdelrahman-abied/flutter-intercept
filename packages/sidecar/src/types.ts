/**
 * Sidecar for IDEs other than VS Code (CONTRACTS §15). Shared types, lead-owned. Implemented in packages/sidecar/src/**.
 *
 * Transport: newline-delimited JSON on stdin/stdout between the IDE plugin and `node sidecar.js`. Messages:
 *   request  {id: number, method: string, params?: object}     (either direction)
 *   response {id: number, result?: unknown, error?: {message: string; code?: string}}
 *   event    {event: string, data?: unknown}                   (sidecar → plugin only)
 * stderr carries human log lines only (never secrets). Plugin-originated ids are positive; sidecar-originated
 * ids are negative, so they never collide. An unknown method answers error code `unknown_method`.
 */

import type { LaunchCode } from '../../extension/src/doctor/facts';

/** User-level settings the plugin stores (application scope) and passes on `init` / `settings`. */
export interface SidecarSettings {
  enabled: boolean;
  port: number;                       // default 8899
  captureSource: boolean;
  webEnabled: boolean;
  nativeClients: 'profile' | 'proxy' | 'off';
  backgroundIsolates: 'intercept' | 'warn';
  notifications: 'errors' | 'all' | 'off';
  contractCheck: boolean;
  rewriteLocalhost: boolean;
  upstreamProxy?: string;
  upstreamProxyIgnoreCertErrors: boolean;
  tlsPassthrough: string[];
  /** CONTRACTS §20.7: pass servers that need the app's own certificate, or that the app pins, through automatically. Default true. */
  autoPassthrough: boolean;
  clientCertificates: { host: string; pfx?: string; cert?: string; key?: string }[];
  agent: { access: 'readWrite' | 'readOnly' | 'off'; redactSecrets: boolean; screenshots: boolean; mcpPort: number };
  /** The IDE's own HTTP proxy, if any (like VS Code's `http.proxy`): `http://host:port`. */
  ideHttpProxy?: { url?: string; noProxy?: string[] };
  /** CONTRACTS §16.4. Absent = enabled, no decrypt hosts (older plugins). */
  grpc?: { enabled: boolean; decryptHosts: string[]; trustOnSimulator?: boolean };
  /** CONTRACTS §23.3: compare real server JSON answers with linked collections' examples. Absent = on (older plugins). */
  collectionDrift?: boolean;
  /** CONTRACTS §26.2: read uncaught errors of the app and link them to requests. Absent = on (older plugins). */
  appErrors?: boolean;
}

export type DeviceKind = 'android-emulator' | 'android-device' | 'ios-simulator' | 'ios-device' | 'macos' | 'linux' | 'windows' | 'web' | 'other';

// ── plugin → sidecar requests ────────────────────────────────────────────────────────────────────────────
/** What this plugin can do beyond the requests every version answers. Absent (older plugins) = it can't. */
export interface PluginCapabilities {
  /** CONTRACTS §27.3: it answers `restartApp`. */
  restart?: boolean;
  /** CONTRACTS §28.1: the buttons under "Why is there no traffic?" that it does (`noTrafficAction`; `turn-on-web`: it keeps `settingsChanged.webEnabled`). */
  noTrafficActions?: PluginAction[];
  /** CONTRACTS §28.1: it tells about every app and test it starts, also those that aren't intercepted (`launchSkipped`, `sessionStarted`). */
  allSessions?: boolean;
}
export type PluginAction = 'turn-on-web' | 'start-app' | 'restart-app' | 'show-log' | 'guide';
export interface InitParams {
  /** Plugin-owned directory for the CA, recordings index, approvals (like VS Code globalStorage / workspaceState). */
  dataDir: string;
  /** Absolute project roots (the IDE project's content roots that contain pubspec.yaml first). */
  workspaceFolders: string[];
  settings: SidecarSettings;
  theme: 'light' | 'dark' | 'high-contrast';
  ide: { name: string; version: string; pluginVersion: string };
  capabilities?: PluginCapabilities;
}
export interface InitResult {
  /** Loopback URL of the traffic UI for JCEF, with its one-time token (never logged). */
  uiUrl: string;
  /** MCP endpoint for agents, when agent access isn't off. */
  mcpUrl?: string;
  version: string;
}
export interface PrepareLaunchParams {
  launchId: string;                  // plugin-chosen id, echoed in sessionStarted
  projectRoot: string;
  /** The Dart entry file the run configuration targets (absolute). */
  program: string;
  deviceId?: string;
  deviceKind: DeviceKind;
  /** CONTRACTS §27.2: what the IDE calls the device ("Pixel 9"). Absent (older plugins) = named by its kind. */
  deviceName?: string;
  flutterMode: 'debug' | 'profile' | 'release';
  /** The run configuration's existing additional args (to detect the user's own proxy / defines). */
  additionalArgs: string[];
}
export type PrepareLaunchResult =
  | { kind: 'rewrite'; program: string; additionalArgs: string[]; note?: string }   // run this entry with these args
  | { kind: 'skip'; reason: string; code: LaunchCode };                            // run unchanged; `code`: CONTRACTS §28.1
/**
 * CONTRACTS §28.1: this launch runs without us, as the plugin decided (or after `prepareLaunch` said so): sent with or without an app
 * that comes of it, before its `sessionStarted`. The same `launchId` again replaces what was known. `started-before`: the app runs
 * since before this sidecar was started.
 */
export interface LaunchSkippedParams {
  launchId: string;
  code?: LaunchCode | 'started-before';
  /** For the log and the answer, which cuts paths. */
  reason?: string;
  program?: string;
  deviceId?: string;
  deviceKind?: DeviceKind;
  deviceName?: string;
}
export interface SessionStartedParams {
  launchId: string;
  sessionId: string;
  deviceId?: string;
  /** VM service WebSocket URI when the plugin knows it (enables isolates, native profile, screenshots). Never logged. */
  vmServiceUri?: string;
  /** Flutter Web: the app's URL (flutter_tools `app.webLaunchUrl`), for screenshots of the right tab. */
  webLaunchUrl?: string;
}
export interface SessionEndedParams { sessionId: string }

export type PluginRequest =
  | { method: 'init'; params: InitParams }                     // → InitResult
  | { method: 'settings'; params: { settings: SidecarSettings } }
  | { method: 'theme'; params: { theme: InitParams['theme'] } }
  | { method: 'prepareLaunch'; params: PrepareLaunchParams }   // → PrepareLaunchResult
  | { method: 'launchSkipped'; params: LaunchSkippedParams }    // → null
  | { method: 'sessionStarted'; params: SessionStartedParams }  // → { intercepted: boolean }
  | { method: 'sessionEnded'; params: SessionEndedParams }
  | { method: 'connectAgent'; params: { client: 'claude' | 'cursor' | 'gemini' | 'windsurf' | 'other' } } // → { text: string } to copy; error code `unavailable` when agent access is off
  | { method: 'command'; params: { name: 'clear' | 'toggle' | 'exportOpenApi' | 'exportPostman' | 'saveCaCertificate' | 'importCollection' | 'mockFromTraffic' | 'openTrafficFile' } } // → { enabled } | { path } | { id } | {} (CONTRACTS §23.2: mockFromTraffic; §26.7: openTrafficFile)
  // Added while building (sidecar report):
  | { method: 'workspaceFolders'; params: { workspaceFolders: string[] } } // a project window opened / closed
  | { method: 'uiVisible'; params: { visible: boolean } }                  // the tool window is on screen (no failure notifications then)
  | { method: 'fileSaved'; params: { path: string } }                      // → { approved: boolean } (a script file saved in the IDE is approved, like VS Code)
  /** CONTRACTS §26.2: what an intercepted run printed (stdout and stderr, whole lines), at most every 100 ms, ≤ 64 KB of UTF-8. */
  | { method: 'sessionOutput'; params: { sessionId: string; text: string } } // → null
  | { method: 'uiUrl'; params?: undefined }                                // → { url } a fresh one-time UI URL (system-browser fallback, CONTRACTS §15.4)
  | { method: 'shutdown'; params?: undefined };

// ── sidecar → plugin requests (UI the sidecar can't do itself) ───────────────────────────────────────────
export type SidecarRequest =
  | { method: 'ui.openFile'; params: { path: string; line?: number; column?: number } }
  | { method: 'ui.openUntitled'; params: { files: { name: string; content: string; language?: string }[] } }
  | { method: 'ui.diff'; params: { title: string; left: { name: string; content: string }; right: { name: string; content: string } } }
  | { method: 'ui.clipboard'; params: { text: string } }
  | { method: 'ui.pick'; params: { title?: string; placeholder?: string; items: { label: string; description?: string; value: string }[] } } // → value | null
  | { method: 'ui.input'; params: { prompt: string; password?: boolean; value?: string } }                                                  // → string | null
  /** CONTRACTS §23.2: choose several (servers for a fake backend); `picked` items start selected. */
  | { method: 'ui.pickMany'; params: { title: string; placeholder?: string; items: { label: string; description?: string; value: string; picked?: boolean }[]; okButton?: string } } // → value[] | null
  | { method: 'ui.save'; params: { defaultPath: string; filters?: Record<string, string[]> } }                                              // → path | null
  | { method: 'ui.confirm'; params: { message: string; detail?: string; buttons: string[]; modal?: boolean } }                              // → button | null
  | { method: 'ui.notify'; params: { level: 'info' | 'warning' | 'error'; message: string; buttons?: string[] } }                           // → button | null
  | { method: 'ui.reveal'; params?: { exchangeId?: string } }                                                                               // focus the tool window
  /**
   * CONTRACTS §27.3, only with `capabilities.restart`: a hot restart of the app of `sessionId` (from `sessionStarted`). Answered when the app has restarted, or
   * after ≤ 90 s with an error to show as it is: `not_found` (no such session), `state` (not possible now, or it failed), `timeout`.
   */
  | { method: 'restartApp'; params: { sessionId: string } }                                                                                 // → null
  /**
   * CONTRACTS §28.1, only the actions in `capabilities.noTrafficActions` (without `turn-on-web`). `sessionId`: with `restart-app`, the app to stop and
   * start again; answered when it is being started. An error's message is shown as it is.
   */
  | { method: 'noTrafficAction'; params: { action: Exclude<PluginAction, 'turn-on-web'>; sessionId?: string } }                            // → null
  /** A client-certificate passphrase from the IDE's password store, without prompting; error / null = none (also read before the panel replaces it, REVIEW-14 #4). */
  | { method: 'secrets.clientCertPassphrase'; params: { host: string } }                                                                   // → string | null
  /** REVIEW-9: the MCP token in the IDE's password store (key `flutterIntercept.mcpToken`); error code `unavailable` = no store. */
  | { method: 'secrets.get'; params: { key: string } }                                                                                     // → string | null
  | { method: 'secrets.set'; params: { key: string; value: string } }                                                                      // → null
  // CONTRACTS §20.3 ("Add client certificate…" in the panel; src/clientCerts.ts). Both sides check what they receive.
  /** The IDE's file chooser (any file can be picked); cancelled → null. */
  | { method: 'ui.chooseClientCertificateFile'; params: { role: 'pfx' | 'cert' | 'key' } }                                                // → absolute path | null
  /** Replace the user-level `clientCertificates` (application settings); the plugin then sends `settings` as for any change. */
  | { method: 'settings.writeClientCertificates'; params: { entries: { host: string; pfx?: string; cert?: string; key?: string }[] } }   // → null
  /** Store the passphrase for a host pattern in the password safe (key as `secrets.clientCertPassphrase`); absent / '' deletes it. */
  | { method: 'secrets.setClientCertPassphrase'; params: { host: string; passphrase?: string } }                                          // → null
  /** REVIEW-14 #4: a native modal "Remove the client certificate for <host>? Its passphrase is deleted too." (Remove / Cancel). */
  | { method: 'ui.confirmRemoveClientCertificate'; params: { host: string } }                                                             // → true to remove
  // CONTRACTS §21.6 / §21.11 ("Mock from a collection…" in the panel and plugin; src/collections.ts). Both sides check what they receive.
  /** The IDE's file chooser for a Postman collection or OpenAPI 3 document; cancelled → null. */
  | { method: 'ui.chooseCollectionFile'; params: { defaultDir?: string } }                                                                // → absolute path | null
  /** CONTRACTS §26.7: the IDE's file chooser for a HAR file; cancelled → null. */
  | { method: 'ui.chooseTrafficFile'; params: { defaultDir?: string } }                                                                   // → absolute path | null
  /** Native modal for a collection outside the project: Copy without credentials / Copy as it is / Cancel. */
  | { method: 'ui.confirmCopyCollection'; params: { fileName: string } }                                                                  // → 'sanitised' | 'as-is' | null
  /** Ask for an unset URL variable (e.g. `baseUrl`), offering origins seen in the session's traffic; cancelled → null. */
  | { method: 'ui.askCollectionVariable'; params: { name: string; origins: string[] } }                                                   // → url string | null
  /** Native modal warning before removing a collection link from `.vscode/flutter-intercept.json` (the file is kept). */
  | { method: 'ui.confirmRemoveCollection'; params: { name: string; file: string } };                                                     // → true to remove

// ── sidecar → plugin events ──────────────────────────────────────────────────────────────────────────────
export type SidecarEvent =
  | { event: 'ready'; data: InitResult }
  | { event: 'status'; data: { proxyRunning: boolean; port?: number; enabled: boolean; sessions: number; paused: number; lan?: boolean } }
  | { event: 'log'; data: { line: string } }  // the same lines also go to stderr: the plugin logs one of the two
  /** The user changed a setting from the UI (toggle, a notification's "Turn off"): persist it in the plugin's settings. */
  | { event: 'settingsChanged'; data: Partial<Pick<SidecarSettings, 'enabled' | 'webEnabled' | 'notifications'>> };
