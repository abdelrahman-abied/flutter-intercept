/** CONTRACTS §26.1: an uncaught error of the app and the responses that explain it. No vscode, no Node APIs. */
import type { StackFrame } from '@flutter-intercept/proxy';

export interface AppError {
  /** `err-<n>`, unique per host run. */
  id: string;
  /** Host epoch ms of the first occurrence. */
  at: number;
  lastAt: number;
  /** The same error again (same source, message and top app frame) in the same run of the app. */
  count: number;
  sessionId: string;
  /** CONTRACTS §27.2: `Exchange.app` of its session, when that is known. */
  app?: string;
  /** Reported by the Flutter framework (build, layout, gesture…) | uncaught async. */
  source: 'flutter' | 'unhandled';
  /** ≤ 2 000 chars, control characters removed. App-controlled text. */
  message: string;
  /** e.g. `widgets library` */
  library?: string;
  /** The widget the framework names, ≤ 200 chars. */
  widget?: string;
  /** ≤ 60 */
  frames: StackFrame[];
  /** Index into `frames` of the app's own line. */
  appFrame?: number;
  /** ≤ 3, best first; empty = no evidence. */
  links: ErrorLink[];
}

/** An error as it was caught, before it is counted together with others like it. */
export type AppErrorOccurrence = Pick<AppError, 'at' | 'sessionId' | 'source' | 'message' | 'library' | 'widget' | 'frames' | 'appFrame'>;

export interface ErrorLink {
  exchangeId: string;
  confidence: 'likely' | 'possible';
  evidence: ErrorEvidence[];
}

export type ErrorEvidence =
  /** The response has (or lacks) the value the error names. Path and Dart type names only, never the value. */
  | { kind: 'value'; path: string; expected?: string; actual: string }
  /** The error quotes this response's body. */
  | { kind: 'quote' }
  | { kind: 'http'; detail: 'status' | 'url' | 'timeout'; status?: number }
  | { kind: 'call'; fn: string }
  | { kind: 'class'; name: string };
