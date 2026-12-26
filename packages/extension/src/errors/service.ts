/**
 * CONTRACTS §26.2: the app errors of all sessions, for both hosts. No vscode, nothing on disk.
 *
 * The console gives the uncaught ones; the framework's come from the VM service (`flutterError`) where there is one, else from the
 * console text too. Each error is linked (link.ts) 300 ms after it, when its answer and source have arrived, and once more after 2 s.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import { isGeneratedEntryFrame, parseDartStack, pickAppFrame } from '@flutter-intercept/proxy/source';
import { ConsoleErrors, type CapturedError } from './console';
import { linkError } from './link';
import { fromFlutterError } from './structured';
import { cleanLine, cleanText, copyOf } from './text';
import type { AppError, AppErrorOccurrence, ErrorLink } from './types';

export interface AppErrorService {
  sessionStarted(id: string): void;
  sessionEnded(id: string): void;
  /** Whether the VM service's `Extension` stream of this session is being read. */
  structured(id: string, on: boolean): void;
  /** CONTRACTS §27.2: the app's process (`Exchange.app`): its errors are only linked to its own requests. Undefined = over, or no longer known. */
  appIs(id: string, app: string | undefined): void;
  /** The debugger has stopped the app (`exception`: at an error), or it runs again (undefined). */
  stopped(id: string, why: 'exception' | 'other' | undefined): void;
  console(id: string, text: string, stream?: 'stdout' | 'stderr'): void;
  /** `extensionData` of a `Flutter.Error` event. */
  flutterError(id: string, data: unknown): void;
  /** Oldest first, ≤ 100. An entry that didn't change is the same object. */
  errors(): AppError[];
  /** Whether an answer was seen that this error quotes; undefined = its answers haven't been looked at to the end yet (≤ about 2 s). */
  quoting(id: string): boolean | undefined;
  clear(): void;
  dispose(): void;
  /** At most every 250 ms. */
  onDidChange(l: () => void): { dispose(): void };
}

export interface AppErrorDeps {
  exchanges(): readonly Exchange[];
  /** A line (1-based) of one of the project's own files (checkSourcePath), ≤ 1 000 chars. Asked up to ~60 times per error. */
  sourceLine(uri: string, line: number): string | undefined;
  appPackages(): readonly string[];
  /** Every occurrence, before it is counted: who may not learn that two texts are equal can't use `errors()` (§26.12). */
  occurred?(e: AppErrorOccurrence): void;
  log?(m: string): void;
  now?(): number;
  /** The ids' counter, shared by the services of one host run: an id is never used for another error. */
  ids?: { next: number };
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

const MAX_ERRORS = 100;
const MAX_FRAMES = 60;
const MAX_MESSAGE = 2000;
/** Of a frame's `uri` and `fn`, each. */
const MAX_NAME = 500;
const CHANGE_MS = 250;
const LINK_MS = 300;
const LINK_AGAIN_MS = 2000;
/** Linking may use a tenth of the time, whatever an app throws. */
const REST = 9;
/** The framework prints its errors as text only when it doesn't send them as events; this long an event may still come. */
const TEXT_HOLD_MS = 1000;
/** An app that was stopped at an uncaught error prints it this soon after Continue. */
const AFTER_STOP_MS = 500;

interface Session {
  id: string;
  console: ConsoleErrors;
  reading: boolean;
  /** An event has come: this app sends its framework errors as data. */
  events: boolean;
  held: Set<unknown>;
  /** The last one known: what came just before the end is looked at after it. */
  app?: string;
  /** The debugger's stops at an error that hasn't been printed yet: the first, the last, and when the app went on. */
  stop?: { first: number; last: number; to?: number };
}

interface Occurred {
  /** When it was read. */
  at: number;
  /** When it happened, if the debugger stopped the app there: the answers before that time explain it. */
  thrownAt?: number;
}

interface Entry {
  error: AppError;
  key: string;
  session: Session;
  run?: string;
  /** The next look at the exchanges, for the occurrence at `at`. */
  link?: Occurred & { due: number; second: boolean };
  /** An occurrence after that one. */
  again?: Occurred;
  linkedAt: number;
  /** Both looks of one occurrence are over; one of them found an answer that the text quotes. */
  settled?: true;
  quotes?: true;
}

export function createAppErrorService(deps: AppErrorDeps): AppErrorService {
  const now = deps.now ?? Date.now;
  const later = deps.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const cancel = deps.clearTimeout ?? ((h: unknown): void => clearTimeout(h as NodeJS.Timeout));

  const sessions = new Map<string, Session>();
  let entries: Entry[] = [];
  const ids = deps.ids ?? { next: 1 };
  let disposed = false;

  /** What the host answers, or `instead` when it throws: its output is read on, whatever happens there. */
  const ask = <T>(get: () => T, instead: T): T => {
    try {
      return get();
    } catch (e) {
      deps.log?.(`App errors: the host failed: ${e instanceof Error ? e.message : String(e)}`);
      return instead;
    }
  };

  // ---- telling the host

  const listeners = new Set<() => void>();
  let changeTimer: unknown;
  let changePending = false;
  let changedAt = -Infinity;
  const changed = (): void => {
    if (changePending || disposed) return;
    changePending = true;
    // Never from inside the call that caused it: a burst of output is one change.
    changeTimer = later(() => {
      changePending = false;
      changedAt = now();
      for (const l of [...listeners]) {
        try {
          l();
        } catch (e) {
          deps.log?.(`App errors: a listener failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }, Math.max(0, changedAt + CHANGE_MS - now()));
  };

  // ---- linking

  let linkTimer: unknown;
  let linkDue = Infinity;
  let restUntil = 0;
  const schedule = (): void => {
    let due = Infinity;
    for (const e of entries) if (e.link) due = Math.min(due, e.link.due);
    due = Math.max(due, restUntil);
    if (due === linkDue) return;
    if (linkDue !== Infinity) cancel(linkTimer);
    linkDue = due;
    if (due !== Infinity) linkTimer = later(linkNow, Math.max(0, due - now()));
  };

  const linkNow = (): void => {
    linkDue = Infinity;
    const start = now();
    const ready = entries.filter((e) => e.link && e.link.due <= start).sort((a, b) => a.link!.due - b.link!.due);
    for (const e of ready) {
      linkOne(e);
      if (now() - start >= 5) break;
    }
    const end = now();
    restUntil = end + Math.min(1000, (end - start) * REST);
    schedule();
  };

  const linkOne = (e: Entry): void => {
    const job = e.link;
    if (!job) return;
    let found: ErrorLink[] = [];
    let known = e.error.links;
    try {
      const { app } = e.error;
      const all = deps.exchanges();
      // CONTRACTS §27.2: a request of another app explains nothing here; one that names none may be this app's.
      const own = app === undefined ? all : all.filter((x) => x.app === undefined || x.app === app);
      if (own.length < all.length) {
        const others = new Set(all.filter((x) => x.app !== undefined && x.app !== app).map((x) => x.id));
        known = known.filter((l) => !others.has(l.exchangeId));
      }
      const look = (at: number) => linkError({ ...e.error, at }, own, deps);
      if (job.thrownAt === undefined) found = look(job.at);
      else {
        // An uncaught error after a stop is the one the app was stopped at; one of the framework may be, or came right after it.
        const [first, second] = e.error.source === 'unhandled' ? [job.thrownAt, job.at] : [job.at, job.thrownAt];
        found = look(first);
        if (!found.some(isLikely)) {
          const other = look(second);
          if (!found.length || other.some(isLikely)) found = other;
        }
      }
    } catch (err) {
      deps.log?.(`App errors: could not look for the response behind an error: ${err instanceof Error ? err.message : String(err)}`);
    }
    e.linkedAt = now();
    if (found.some((l) => l.evidence.some((x) => x.kind === 'quote'))) e.quotes = true;
    const links = mergeLinks(found, known);
    if (JSON.stringify(links) !== JSON.stringify(e.error.links)) {
      e.error = { ...e.error, links };
      changed();
    }
    if (!job.second && !found.some(isLikely)) {
      e.link = { ...job, due: Math.max(job.at + LINK_AGAIN_MS, e.linkedAt), second: true };
    } else {
      e.link = undefined;
      e.settled = true;
      if (e.again !== undefined) nextLink(e, e.again);
    }
  };

  /** An error that comes again and again is looked at once every 2 s. */
  const nextLink = (e: Entry, o: Occurred): void => {
    if (e.link) {
      e.again = o;
      return;
    }
    e.again = undefined;
    e.link = { ...o, due: Math.max(o.at + LINK_MS, e.linkedAt + LINK_AGAIN_MS), second: false };
  };

  /** The first uncaught error after a stop at an error is that one. */
  const occurrence = (s: Session, { at, source }: CapturedError): Occurred => {
    const { stop } = s;
    if (!stop || at < stop.first) return { at };
    if (stop.to !== undefined && at > stop.to + AFTER_STOP_MS) {
      s.stop = undefined;
      return { at };
    }
    // Stopped again already: that is the next error's.
    if (source === 'unhandled') s.stop = stop.to === undefined && stop.last > stop.first ? { first: stop.last, last: stop.last } : undefined;
    return { at, thrownAt: stop.first };
  };

  // ---- recording

  /**
   * Which start of the app this is, as far as the requests say (§26.5): the same error after a hot restart is a new one. With two
   * sessions their requests are mixed, and nothing is said.
   */
  let runAt = -Infinity;
  let run: string | undefined;
  const currentRun = (at: number): string | undefined => {
    if (sessions.size !== 1) return undefined;
    if (at - runAt >= 100 || at < runAt) {
      runAt = at;
      run = undefined;
      let newest = -Infinity;
      const all = ask(deps.exchanges, []);
      for (let i = all.length - 1; i >= Math.max(0, all.length - 50); i--) {
        const x = all[i];
        if (typeof x?.run === 'string' && x.startedAt > newest) [newest, run] = [x.startedAt, x.run];
      }
    }
    return run;
  };

  const record = (session: Session, c: CapturedError): void => {
    if (disposed) return;
    const appPackages = ask(deps.appPackages, []);
    // Our own entry's wrappers are in many stacks; they are noise there, and their path is absolute.
    const frames = parseDartStack(c.stack, MAX_FRAMES * 2).filter((f) => !isGeneratedEntryFrame(f)).slice(0, MAX_FRAMES);
    // They are slices of the stack's text, and would keep all of it for as long as the error is listed.
    for (const f of frames) {
      f.uri = copyOf(f.uri, MAX_NAME);
      f.fn = copyOf(f.fn, MAX_NAME);
    }
    const appFrame = pickAppFrame(frames, appPackages);
    const message = cleanText(c.message, MAX_MESSAGE) || 'Error without a message';
    const top = appFrame === undefined ? undefined : frames[appFrame];
    // `_FooState#1a2b3` is another object, not another error.
    const key = [c.source, message.replace(/#[0-9a-f]{5}\b/g, '#'), top ? `${top.uri}:${top.line}:${top.column}` : ''].join('\n');
    const inRun = currentRun(c.at);
    const library = c.library && cleanLine(c.library, 200);
    const widget = c.widget && cleanLine(c.widget, 200);
    const seen: AppErrorOccurrence = {
      at: c.at,
      sessionId: session.id,
      source: c.source,
      message,
      ...(library ? { library } : {}),
      ...(widget ? { widget } : {}),
      frames,
      ...(appFrame !== undefined ? { appFrame } : {}),
    };
    const { app } = session;
    ask(() => deps.occurred?.(seen), undefined);

    const same = entries.find((e) => e.key === key && e.session === session && e.error.app === app && (e.run === inRun || e.run === undefined || inRun === undefined));
    if (same) {
      const { error } = same;
      same.error = { ...error, at: Math.min(error.at, c.at), lastAt: Math.max(error.lastAt, c.at), count: error.count + 1 };
      same.run ??= inRun;
      nextLink(same, occurrence(session, c));
    } else {
      const error: AppError = { ...seen, id: `err-${ids.next++}`, lastAt: c.at, count: 1, links: [], ...(app !== undefined ? { app } : {}) };
      const entry: Entry = { error, key, session, linkedAt: -Infinity, ...(inRun !== undefined ? { run: inRun } : {}) };
      nextLink(entry, occurrence(session, c));
      entries.push(entry);
      if (entries.length > MAX_ERRORS) {
        // The one that has been quiet the longest, not the one that began first.
        const quiet = entries.reduce((a, b) => (b.error.lastAt < a.error.lastAt ? b : a));
        entries = entries.filter((e) => e !== quiet);
      }
    }
    schedule();
    changed();
  };

  const fromConsole = (session: Session, c: CapturedError): void => {
    if (c.source === 'unhandled' || !session.reading) return record(session, c);
    if (session.events) return;
    // The stream is being read, but this app may print its errors instead (`structuredErrors` off): wait for the event.
    const timer = later(() => {
      session.held.delete(timer);
      if (!session.events) record(session, c);
    }, TEXT_HOLD_MS);
    session.held.add(timer);
  };

  const dropHeld = (s: Session): void => {
    for (const t of s.held) cancel(t);
    s.held.clear();
  };

  const endSession = (s: Session): void => {
    s.console.end();
    sessions.delete(s.id);
  };

  return {
    sessionStarted(id) {
      if (disposed) return;
      const old = sessions.get(id);
      if (old) endSession(old);
      const session: Session = {
        id,
        reading: false,
        events: false,
        held: new Set(),
        console: new ConsoleErrors({ onError: (e) => fromConsole(session, e), now, setTimeout: later, clearTimeout: cancel }),
      };
      sessions.set(id, session);
    },
    sessionEnded(id) {
      const s = sessions.get(id);
      if (s) endSession(s);
    },
    structured(id, on) {
      const s = sessions.get(id);
      if (!s) return;
      s.reading = on;
      if (!on) s.events = false;
    },
    appIs(id, app) {
      const s = sessions.get(id);
      if (!s || app === undefined || app === s.app) return;
      const first = s.app === undefined;
      s.app = app;
      if (!first) return; // another process: what the one before reported stays its own
      let named = false;
      for (const e of entries) {
        if (e.session !== s) continue;
        e.error = { ...e.error, app };
        named = true;
        // Looked at before anybody knew whose it is: once more, without the other apps' requests.
        if (!e.link) nextLink(e, { at: e.error.lastAt });
      }
      if (!named) return;
      schedule();
      changed();
    },
    stopped(id, why) {
      const s = sessions.get(id);
      if (!s) return;
      const { stop } = s;
      const at = now();
      if (why === 'exception') {
        // One uncaught async error stops the app several times, a few ms after each Continue: it was thrown at the first.
        const same = stop && (stop.to === undefined || at - stop.to <= AFTER_STOP_MS);
        s.stop = { first: same ? stop.first : at, last: at };
      } else if (stop && stop.to === undefined) stop.to = at;
    },
    console(id, text, stream) {
      if (typeof text === 'string' && text) sessions.get(id)?.console.feed(text, stream);
    },
    flutterError(id, data) {
      const s = sessions.get(id);
      if (!s) return;
      const e = fromFlutterError(data);
      if (!e) return;
      s.reading = true;
      s.events = true;
      dropHeld(s);
      record(s, { ...e, at: now() });
    },
    quoting(id) {
      const e = entries.find((x) => x.error.id === id);
      return e?.quotes || (e?.settled ? false : undefined);
    },
    errors: () => entries.map((e) => e.error).sort((a, b) => a.at - b.at),
    clear() {
      // Also what has begun and isn't listed yet: it would turn up after the Clear.
      for (const s of sessions.values()) {
        s.console.dispose();
        dropHeld(s);
      }
      if (!entries.length) return;
      entries = [];
      schedule();
      changed();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const s of sessions.values()) {
        s.console.dispose();
        dropHeld(s);
      }
      sessions.clear();
      entries = [];
      schedule();
      if (changePending) cancel(changeTimer);
      listeners.clear();
    },
    onDidChange(l) {
      listeners.add(l);
      return { dispose: () => void listeners.delete(l) };
    },
  };
}

const isLikely = (l: ErrorLink): boolean => l.confidence === 'likely';

/**
 * A newer look at one occurrence knows more (sources, later answers), so it replaces what was only `possible`; the `likely` ones of
 * earlier occurrences stay behind the new ones. After those, what may explain this occurrence as well, if a fact speaks for it.
 */
function mergeLinks(found: ErrorLink[], known: ErrorLink[]): ErrorLink[] {
  const out: ErrorLink[] = [];
  const add = (l: ErrorLink): void => void (out.some((x) => x.exchangeId === l.exchangeId) || out.push(l));
  for (const l of [...found, ...known]) if (l.confidence === 'likely') add(l);
  if (!out.length) return found.length ? found : known;
  for (const l of found) if (l.evidence.some((e) => e.kind !== 'call' && e.kind !== 'class')) add(l);
  return out.slice(0, 3);
}
