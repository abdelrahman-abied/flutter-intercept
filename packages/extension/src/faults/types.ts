/** CONTRACTS §26.9, §28.4: the resilience check. No vscode, no Node APIs. */

export const FAULT_CASES = ['error-500', 'unauthorized', 'timeout', 'offline', 'empty', 'null-fields', 'wrong-types', 'broken-json'] as const;
export type FaultCase = (typeof FAULT_CASES)[number];
export type FaultState = 'waiting' | 'testing' | 'ok' | 'error' | 'not-applicable' | 'not-called';

export interface FaultResult {
  state: FaultState;
  /** The request that got the bad answer. */
  exchangeId?: string;
  /** The app error it led to. */
  errorId?: string;
}

export interface FaultEndpoint {
  key: string;
  method: string;
  host: string;
  /** `routeTemplate`, no query values. */
  route: string;
  cases: Partial<Record<FaultCase, FaultResult>>;
}

export interface FaultRun {
  state: 'running' | 'done' | 'stopped';
  /** Hot restart before every case. */
  restart: boolean;
  startedAt: number;
  endpoints: FaultEndpoint[];
  /** The debugger has stopped the app: the check waits until it runs again. */
  appStopped?: true;
  /** CONTRACTS §27.2: only this app's requests get bad answers (`Exchange.app`). */
  app?: string;
  /** CONTRACTS §27.3: an agent started it; absent = the user. */
  by?: 'agent';
  /** Why it stopped by itself, e.g. the restart failed. One readable sentence. */
  problem?: string;
}

/** An endpoint the user can choose. */
export interface FaultCandidate {
  key: string;
  method: string;
  host: string;
  route: string;
  count: number;
  /** CONTRACTS §27.2: the app that called it last, when requests name one. */
  app?: string;
}
