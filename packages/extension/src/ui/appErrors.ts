/**
 * CONTRACTS §26.2: the app-error service as both hosts use it: the setting `flutterIntercept.appErrors` (off = stops and
 * clears at once), and the source lines behind `sourceLine`, only of the project's own files. No vscode.
 */
import * as fs from 'fs';
import type { Exchange } from '@flutter-intercept/proxy';
import { createAppErrorService, type AppError, type AppErrorOccurrence, type AppErrorService } from '../errors';
import { checkSourcePath, resolveFrames } from '../source/resolve';

const MAX_LINE_CHARS = 1000;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const FILES_KEPT = 16;
/** One error asks for about 60 lines at once; after this the file is looked at again. */
const FRESH_MS = 1000;

export interface SourceLineDeps {
  /** The project folders, as for "Open source" (reads the disk: asked once a second at most). */
  projectRoots(): string[];
  now?(): number;
}

/**
 * One line (1-based) of a file of the project, or undefined. The frame comes from the app: only files whose real path is in
 * a project folder are read (not packages, the SDK or generated folders), and only plain ones up to 2 MB.
 */
export function createSourceLines(deps: SourceLineDeps): (uri: string, line: number) => string | undefined {
  interface Kept { checkedAt: number; mtimeMs?: number; size?: number; lines?: string[] }
  const files = new Map<string, Kept>();
  const now = deps.now ?? Date.now;
  let roots: string[] = [];
  let rootsAt = -Infinity;

  const read = (uri: string, last: Kept | undefined): Omit<Kept, 'checkedAt'> => {
    const [frame] = resolveFrames([{ fn: '', uri, line: 1 }], roots);
    if (!frame.path || !frame.inProject) return {};
    try {
      const real = checkSourcePath(frame.path, roots);
      const st = fs.statSync(real);
      if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return {};
      if (last?.lines && last.mtimeMs === st.mtimeMs && last.size === st.size) return last;
      return { mtimeMs: st.mtimeMs, size: st.size, lines: fs.readFileSync(real, 'utf8').split('\n') };
    } catch {
      return {}; // gone, or outside the project
    }
  };

  return (uri, line) => {
    const at = now();
    if (Math.abs(at - rootsAt) >= FRESH_MS) {
      roots = deps.projectRoots();
      rootsAt = at;
    }
    let kept = files.get(uri);
    if (!kept || Math.abs(at - kept.checkedAt) >= FRESH_MS) kept = { ...read(uri, kept), checkedAt: at };
    files.delete(uri); // the newest last
    files.set(uri, kept);
    if (files.size > FILES_KEPT) files.delete(files.keys().next().value as string);
    return kept.lines?.[line - 1]?.replace(/\r$/, '').slice(0, MAX_LINE_CHARS);
  };
}

export interface AppErrorsDeps {
  /** Live traffic only: an opened file explains nothing about the running app (CONTRACTS §26.7). */
  exchanges(): readonly Exchange[];
  projectRoots(): string[];
  appPackages(): readonly string[];
  /** The setting; call `settingChanged()` when it changes. */
  enabled(): boolean;
  log?(m: string): void;
}

export interface AppErrors extends Omit<AppErrorService, 'dispose' | 'quoting'> {
  readonly enabled: boolean;
  /** The debugger has stopped a running app: what it does next, its error too, comes after Continue. */
  readonly appStopped: boolean;
  /** The same for one app (`Exchange.app`): another one that is stopped doesn't count. */
  isStopped(app: string): boolean;
  onDidChangeAppStopped(l: () => void): { dispose(): void };
  /** CONTRACTS §26.12: what both hosts give the agent API; with the setting off agents get nothing. */
  readonly forAgents: AgentAppErrorDeps;
  settingChanged(): void;
  /** The setting was turned on or off. */
  onDidChangeEnabled(l: () => void): { dispose(): void };
  dispose(): void;
}

export interface AgentAppErrorDeps {
  appErrors: {
    readonly enabled: boolean;
    errors(): readonly AppError[];
    quoting(id: string): boolean | undefined;
    /** Every occurrence as it comes; undefined = the list was emptied (Clear, or the setting turned off). */
    onOccurrence(l: (e: AppErrorOccurrence | undefined) => void): void;
  };
  sourceLine(uri: string, line: number): string | undefined;
  appPackages(): readonly string[];
}

export function createAppErrors(deps: AppErrorsDeps): AppErrors {
  const sourceLine = createSourceLines(deps);
  const listeners = new Set<() => void>();
  const enabledListeners = new Set<() => void>();
  const stoppedListeners = new Set<() => void>();
  const stoppedSessions = new Set<string>();
  const occurrenceListeners = new Set<(e: AppErrorOccurrence | undefined) => void>();
  /** Running sessions: whether their VM service is read, and their app's process. Also for a service that is turned on in the middle of one. */
  const sessions = new Map<string, { structured: boolean; app?: string }>();
  let service: AppErrorService | undefined;
  let disposed = false;

  const occurred = (e: AppErrorOccurrence | undefined) => fire(new Set([...occurrenceListeners].map((l) => () => l(e))));
  const fire = (ls: Set<() => void>) => {
    for (const l of [...ls]) {
      try {
        l();
      } catch (e) {
        deps.log?.(`App errors: a listener failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };
  const isStopped = (app: string) => [...stoppedSessions].some((id) => sessions.get(id)?.app === app);
  const setStopped = (id: string, on: boolean) => {
    const app = sessions.get(id)?.app;
    const state = () => `${stoppedSessions.size > 0} ${app !== undefined && isStopped(app)}`;
    const before = state();
    if (on) stoppedSessions.add(id);
    else stoppedSessions.delete(id);
    if (state() !== before) fire(stoppedListeners);
  };
  /** Kept when the setting is turned off and on: a result of an earlier check must not open another error. */
  const ids = { next: 1 };
  const start = () => {
    const s = createAppErrorService({
      ids,
      exchanges: deps.exchanges,
      appPackages: deps.appPackages,
      sourceLine,
      occurred,
      ...(deps.log ? { log: deps.log } : {}),
    });
    service = s;
    s.onDidChange(() => fire(listeners));
    for (const [id, { structured, app }] of sessions) {
      s.sessionStarted(id);
      if (app !== undefined) s.appIs(id, app);
      if (structured) s.structured(id, true);
    }
  };
  if (deps.enabled()) start();

  const errors = (): AppError[] => service?.errors() ?? [];
  return {
    get enabled() {
      return service !== undefined;
    },
    get appStopped() {
      return stoppedSessions.size > 0;
    },
    isStopped,
    onDidChangeAppStopped(l) {
      stoppedListeners.add(l);
      return { dispose: () => void stoppedListeners.delete(l) };
    },
    forAgents: {
      appErrors: {
        get enabled() {
          return service !== undefined;
        },
        errors,
        quoting: (id) => service?.quoting(id),
        onOccurrence: (l) => void occurrenceListeners.add(l),
      },
      sourceLine,
      appPackages: deps.appPackages,
    },
    settingChanged() {
      if (disposed || deps.enabled() === (service !== undefined)) return;
      if (service) {
        const had = service.errors().length > 0;
        service.dispose();
        service = undefined;
        occurred(undefined);
        if (had) fire(listeners);
      } else start();
      fire(enabledListeners);
    },
    sessionStarted(id) {
      sessions.set(id, { structured: false });
      service?.sessionStarted(id);
    },
    sessionEnded(id) {
      service?.sessionEnded(id);
      setStopped(id, false);
      sessions.delete(id);
    },
    structured(id, on) {
      const s = sessions.get(id);
      if (s) s.structured = on;
      service?.structured(id, on);
    },
    appIs(id, app) {
      const s = sessions.get(id);
      if (s && app !== undefined) s.app = app;
      service?.appIs(id, app);
    },
    stopped(id, why) {
      service?.stopped(id, why);
      setStopped(id, why !== undefined && sessions.has(id));
    },
    console: (id, text, stream) => service?.console(id, text, stream),
    flutterError: (id, data) => service?.flutterError(id, data),
    errors,
    clear() {
      service?.clear();
      occurred(undefined);
    },
    onDidChange(l) {
      listeners.add(l);
      return { dispose: () => void listeners.delete(l) };
    },
    onDidChangeEnabled(l) {
      enabledListeners.add(l);
      return { dispose: () => void enabledListeners.delete(l) };
    },
    dispose() {
      disposed = true;
      service?.dispose();
      service = undefined;
      sessions.clear();
      listeners.clear();
      enabledListeners.clear();
      stoppedListeners.clear();
      stoppedSessions.clear();
      occurrenceListeners.clear();
    },
  };
}

const OUTPUT: ReadonlySet<unknown> = new Set(['stdout', 'stderr', 'console', undefined]);

/** What the app (or its tool) printed in a debug adapter's `output` event; undefined = another message. */
export function printedText(message: unknown): { text: string; stream: 'stdout' | 'stderr' } | undefined {
  const m = message as { type?: unknown; event?: unknown; body?: { category?: unknown; output?: unknown } } | undefined;
  if (m?.type !== 'event' || m.event !== 'output' || !m.body || !OUTPUT.has(m.body.category)) return undefined; // not telemetry
  const { output, category } = m.body;
  return typeof output === 'string' && output ? { text: output, stream: category === 'stderr' ? 'stderr' : 'stdout' } : undefined;
}
