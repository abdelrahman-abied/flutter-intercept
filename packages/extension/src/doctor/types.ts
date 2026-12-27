/** CONTRACTS §28.1: why no traffic arrives. No vscode, no Node APIs. */

export type NoTrafficReason =
  | 'off'
  | 'web-off'
  | 'no-app'
  | 'started-before'
  | 'attached'
  | 'release'
  | 'test'
  | 'web-server'
  | 'own-browser-profile'
  | 'no-lan'
  | 'launch-failed'
  | 'launch-skipped'
  | 'no-reverse'
  | 'lan-closed'
  | 'wrong-device'
  | 'bypass'
  | 'native-client'
  | 'passthrough'
  | 'filtered'
  | 'nothing-sent'
  | 'unknown';

/** The one button of an answer. `clear-filters` and `show-tunnels` stay in the panel. */
export type NoTrafficAction = 'turn-on' | 'turn-on-web' | 'start-app' | 'restart-app' | 'reconnect' | 'clear-filters' | 'show-tunnels' | 'show-log' | 'guide';

export interface NoTrafficAnswer {
  reason: NoTrafficReason;
  /** There is evidence for this app; false: "maybe". */
  certain: boolean;
  /** What is wrong: one sentence, ≤ 300 characters, no path, serial, IP address, token or query. */
  text: string;
  /** What to do: one sentence. */
  fix?: string;
  action?: NoTrafficAction;
  /** Name of the app it is about, when several run. */
  app?: string;
}
