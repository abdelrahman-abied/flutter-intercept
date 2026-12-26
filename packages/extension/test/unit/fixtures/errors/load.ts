// The captures of docs/spikes/app-errors.md, trimmed: what the app printed, the VM service's Flutter.Error events, and the
// requests around each error. Times are ms since the start; paths were generic from the start (/work/crash_app).
import * as fs from 'fs';
import * as path from 'path';
import type { Exchange, StackFrame } from '@flutter-intercept/proxy';
import { createAppErrorService, type AppErrorDeps, type AppErrorService } from '../../../../src/errors';

export type LogEntry = [t: number, text: string | object, category?: 'stdout' | 'stderr' | 'console'];
export interface Capture {
  log: LogEntry[];
  exchanges: Exchange[];
}

export function loadCapture(name: string): Capture {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8')) as {
    log: LogEntry[];
    sources: { appFrame?: number; frames: [string, string, number?, number?, 1?][] }[];
    exchanges: [number, number | undefined, string, number, Exchange['state'], string | null, number | undefined][];
  };
  const sources = raw.sources.map((s) => ({
    appFrame: s.appFrame,
    frames: s.frames.map(([fn, uri, line, column, gap]): StackFrame => ({ fn, uri, line, column, ...(gap ? { afterAsyncGap: true } : {}) })),
  }));
  return {
    log: raw.log,
    exchanges: raw.exchanges.map(([startedAt, durationMs, url, status, state, body, source], i) => ({
      id: `x${i}`,
      startedAt,
      durationMs,
      method: 'GET',
      url,
      requestHeaders: {},
      status,
      state,
      ...(body === null ? {} : { responseBody: { text: body, encoding: 'utf8' as const } }),
      ...(source === undefined ? {} : { source: sources[source] }),
    })),
  };
}

/** The scratch app's own files (`package:crash_app/…`). */
export function appLine(uri: string, line: number): string | undefined {
  if (!uri.startsWith('package:crash_app/') || uri.includes('..')) return undefined;
  try {
    return fs.readFileSync(path.join(__dirname, 'app', uri.slice('package:crash_app/'.length)), 'utf8').split('\n')[line - 1];
  } catch {
    return undefined;
  }
}

/** A clock whose timers run only when it is moved. */
export class Clock {
  t = 0;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private n = 0;
  readonly now = (): number => this.t;
  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    this.timers.push({ id: ++this.n, at: this.t + Math.max(0, ms), fn });
    return this.n;
  };
  readonly clearTimeout = (h: unknown): void => {
    this.timers = this.timers.filter((t) => t.id !== h);
  };
  get waiting(): number {
    return this.timers.length;
  }
  to(at: number): void {
    for (;;) {
      const next = this.timers.filter((t) => t.at <= at).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = Math.max(this.t, at);
  }
  tick(ms: number): void {
    this.to(this.t + ms);
  }
}

export function startService(over: Partial<AppErrorDeps> = {}): { clock: Clock; service: AppErrorService; exchanges: Exchange[]; logged: string[] } {
  const clock = new Clock();
  const exchanges: Exchange[] = [];
  const logged: string[] = [];
  const service = createAppErrorService({
    // as the proxy would list them at this moment
    exchanges: () =>
      exchanges
        .filter((e) => e.startedAt <= clock.t)
        .map((e) => (e.startedAt + (e.durationMs ?? 0) <= clock.t ? e : { ...e, state: 'pending', durationMs: undefined, status: undefined, responseBody: undefined })),
    sourceLine: () => undefined,
    appPackages: () => ['app'],
    log: (m) => logged.push(m),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ...over,
  });
  return { clock, service, exchanges, logged };
}
