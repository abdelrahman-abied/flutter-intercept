/**
 * CONTRACTS §27.6: uncaught errors of the app in the output of `flutter test`, each once, with the requests that may explain it.
 *
 * What counts: everything Flutter prints as an error, except what is the test's own (Flutter's result says it already):
 * - a failed `expect` (`TestFailure`), a test that took too long, and "Multiple exceptions (2) were detected", which follows errors
 *   that were printed one by one;
 * - an uncaught error that the test's code threw, not the app's: a finder that finds nothing, `list.first` in the test. That is
 *   the case when the first line of its stack that is either the test's (its file, flutter_test …) or the app's is the test's.
 * An error that the framework caught (building, layout, a gesture …) always counts. `tester.takeException()` and `throwsA` print
 * nothing. Linking runs when the run is over: the time of an error is when it was printed, for `testWidgets` the end of the test.
 */
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { Exchange, StackFrame } from '@flutter-intercept/proxy';
import { isFrameworkPackage, isGeneratedEntryFrame, packageOf, parseDartStack, pickAppFrame } from '@flutter-intercept/proxy/source';
import { redactLogLine, redactText, redactUrl } from '../../extension/src/agent/redact';
import { hidePathKeys, hideQuotedText, type AppError, type ErrorEvidence, type ErrorLink } from '../../extension/src/errors';
import type { CapturedError } from '../../extension/src/errors/console';
import { linkError } from '../../extension/src/errors/link';
import { cleanLine, cleanText, copyOf } from '../../extension/src/errors/text';
import { insidePath, realPathSync } from '../../extension/src/source/paths';
import { createSourceLines } from '../../extension/src/ui/appErrors';
import { routeOf } from './summary';
import { TestOutput, type OutputStream } from './testOutput';
import type { CliAppError } from './types';

const MAX_ERRORS = 100;
/** As the editor's service (§26.1). */
const MAX_FRAMES = 60;
const MAX_MESSAGE = 2000;
const MAX_NAME = 500;

const TEST_LIBRARY = 'flutter test framework';
const TEST_PACKAGES = new Set(['flutter_test', 'integration_test', 'flutter_driver', 'test', 'test_api', 'test_core', 'matcher', 'patrol', 'patrol_finders']);
/** Neither the app nor the test: what both run on. */
const NEUTRAL_PACKAGES = new Set(['fake_async', 'stream_channel', 'boolean_selector', 'clock']);
const TEST_FOLDERS = new Set(['integration_test', 'test', 'test_driver']);

type Kept = Omit<AppError, 'id' | 'sessionId' | 'links'>;

export interface RunErrorDeps {
  projectRoot: string;
  /** The app's package name(s). */
  appPackages: readonly string[];
  now?(): number;
  /** It is fed the JSON reporter's file, not what flutter prints. */
  events?: boolean;
}

/** The app errors of one run. */
export class RunErrors {
  private readonly output: TestOutput;
  private readonly errors = new Map<string, Kept>();
  private readonly roots: readonly string[];
  /** Different errors that weren't kept. */
  dropped = 0;

  constructor(private readonly deps: RunErrorDeps) {
    this.roots = rootsOf(deps.projectRoot);
    this.output = new TestOutput({ onError: (e) => this.record(e), ...(deps.now ? { now: deps.now } : {}), ...(deps.events ? { events: true } : {}) });
  }

  feed(chunk: Uint8Array | string, stream: OutputStream): void {
    this.output.feed(chunk, stream);
  }

  end(): void {
    this.output.end();
  }

  /** Oldest first, linked to the run's traffic. Call it once the run is over. */
  link(exchanges: readonly Exchange[]): AppError[] {
    const { projectRoot, appPackages } = this.deps;
    const deps = { sourceLine: createSourceLines({ projectRoots: () => [projectRoot] }), appPackages: () => appPackages };
    const since = this.deps.events ? this.output.started : 0;
    return [...this.errors.values()].map((kept, i) => {
      const e = { ...kept, at: since + kept.at, lastAt: since + kept.lastAt };
      // Of its first occurrence, else of its last one: the same error may come from another answer.
      let links = linkError(e, exchanges, deps);
      if (e.lastAt !== e.at && !links.some(isLikely)) {
        const last = linkError({ ...e, at: e.lastAt }, exchanges, deps);
        if (!links.length || last.some(isLikely)) links = last;
      }
      return { ...e, id: `err-${i + 1}`, sessionId: 'run', links };
    });
  }

  private record(c: CapturedError): void {
    const frames = parseDartStack(c.stack, MAX_FRAMES * 2).filter((f) => !isGeneratedEntryFrame(f)).slice(0, MAX_FRAMES);
    const message = cleanText(c.message, MAX_MESSAGE) || 'Error without a message';
    const library = c.library && cleanLine(c.library, 200);
    const uncaught = c.source === 'unhandled' || library === TEST_LIBRARY;
    if (uncaught && (isTestResult(message) || this.fromTest(frames))) return;
    for (const f of frames) {
      f.uri = copyOf(f.uri, MAX_NAME);
      f.fn = copyOf(f.fn, MAX_NAME);
    }
    let appFrame = pickAppFrame(frames, this.deps.appPackages);
    if (appFrame !== undefined && this.sideOf(frames[appFrame]) !== 'app') appFrame = undefined;
    const top = appFrame === undefined ? undefined : frames[appFrame];
    const source = uncaught ? 'unhandled' : 'flutter';
    // As the editor counts them (§26.1): `_FooState#1a2b3` is another object, not another error.
    const key = [source, message.replace(/#[0-9a-f]{5}\b/g, '#'), top ? `${top.uri}:${top.line}:${top.column}` : ''].join('\n');
    const same = this.errors.get(key);
    if (same) {
      same.count++;
      same.lastAt = Math.max(same.lastAt, c.at);
      return;
    }
    if (this.errors.size >= MAX_ERRORS) {
      this.dropped++;
      return;
    }
    const widget = c.widget && cleanLine(c.widget, 200);
    this.errors.set(key, {
      at: c.at,
      lastAt: c.at,
      count: 1,
      source,
      message,
      ...(library && !uncaught ? { library } : {}),
      ...(widget ? { widget } : {}),
      frames,
      ...(appFrame !== undefined ? { appFrame } : {}),
    });
  }

  private fromTest(frames: readonly StackFrame[]): boolean {
    for (const f of frames) {
      const side = this.sideOf(f);
      if (side) return side === 'test';
    }
    return false;
  }

  /** Whose code a frame is; undefined = the SDK's, Flutter's, or a library's that both use. */
  private sideOf(f: StackFrame): 'app' | 'test' | undefined {
    const p = packageOf(f.uri);
    if (p !== undefined) {
      if (this.deps.appPackages.includes(p)) return 'app';
      if (TEST_PACKAGES.has(p)) return 'test';
      return isFrameworkPackage(p) || NEUTRAL_PACKAGES.has(p) ? undefined : 'app'; // a package of the project's own, or a plugin
    }
    const rel = projectPath(f.uri, this.roots);
    if (rel === undefined) return undefined;
    const folder = rel.split('/', 1)[0];
    return TEST_FOLDERS.has(folder) ? 'test' : folder === 'build' || folder === '.dart_tool' ? undefined : 'app';
  }
}

const isLikely = (l: ErrorLink): boolean => l.confidence === 'likely';

function isTestResult(message: string): boolean {
  return message.startsWith('TestFailure: ') || /^Multiple exceptions \(\d+\) were detected\b/.test(message) || /^(?:TimeoutException after [\d:.]{1,20}: )?Test timed out after /.test(message);
}

/** `lib/main.dart` for a file of the project: its URI, or a path as the reporters shorten it. */
function projectPath(uri: string, roots: readonly string[]): string | undefined {
  if (uri.startsWith('file:///')) {
    try {
      const file = fileURLToPath(uri);
      return roots.map((r) => insidePath(file, r)).find((p) => p !== undefined);
    } catch {
      return undefined; // not a path of this system
    }
  } else if (/^[a-z][a-z-]*:/i.test(uri)) return undefined;
  const rel = uri.split(path.sep).join('/');
  return rel.startsWith('../') || path.isAbsolute(rel) ? undefined : rel;
}

/** The project's folder as it was given and as it is on disk: Dart may print either. */
function rootsOf(projectRoot: string): string[] {
  try {
    return [...new Set([projectRoot, realPathSync(projectRoot)])];
  } catch {
    return [projectRoot];
  }
}

// ------------------------------------------------------------------ what is told

export interface TellOptions {
  /** As for the HAR: off only with `--no-redact`. */
  redact: boolean;
  projectRoot: string;
}

/** The errors as the summary, the JUnit report and `CliResult` show them: no body, no value, no absolute path. */
export function tellErrors(errors: readonly AppError[], exchanges: readonly Exchange[], o: TellOptions): CliAppError[] {
  const byId = new Map(exchanges.map((e) => [e.id, e]));
  const roots = rootsOf(o.projectRoot);
  // A quote is cut out of the response: too short to see that it holds a secret, so all of it goes.
  const text = (s: string): string => (o.redact ? redactLogLine(hideQuotedText(s)) : s);
  return errors.map((e) => {
    const top = e.appFrame === undefined ? undefined : e.frames[e.appFrame];
    const where = top && (packageOf(top.uri) !== undefined ? top.uri : projectPath(top.uri, roots));
    return {
      source: e.source,
      message: text(e.message),
      count: e.count,
      ...(e.library ? { library: e.library } : {}),
      ...(e.widget ? { widget: text(e.widget) } : {}),
      ...(top && where ? { function: top.fn, location: [where, top.line, top.line === undefined ? undefined : top.column].filter((x) => x !== undefined).join(':') } : {}),
      requests: e.links.flatMap((l) => {
        const x = byId.get(l.exchangeId);
        if (!x) return [];
        const screen = x.screen && cleanLine(o.redact ? redactText(redactUrl(x.screen)) : x.screen, 200);
        return [
          {
            route: routeOf(x, o.redact ? redactUrl : undefined),
            ...(x.status !== undefined ? { status: x.status } : {}),
            state: x.state,
            ...(screen ? { screen } : {}),
            confidence: l.confidence,
            why: l.evidence.map((v) => evidenceText(v, o.redact)).join('; '),
          },
        ];
      }),
    };
  });
}

/** Dart's word for a JSON value → how it reads after "is", as in the editor's panel. */
const IS: Record<string, string> = { Null: 'null', missing: 'missing', 'empty List': 'an empty list' };

function evidenceText(e: ErrorEvidence, redact: boolean): string {
  switch (e.kind) {
    case 'value': {
      const is = Object.prototype.hasOwnProperty.call(IS, e.actual) ? IS[e.actual] : `of type ${e.actual}`;
      const what = e.path === '$' ? 'the response' : cleanLine(redact ? hidePathKeys(e.path) : e.path, 200);
      return `${what} is ${is}${e.expected ? `, the app expects ${cleanLine(e.expected, 200)}` : ''}`;
    }
    case 'quote':
      return 'the error quotes this response';
    case 'http':
      return e.detail === 'timeout' ? 'the app gave up waiting for the answer' : e.detail === 'url' ? 'the error names this URL' : `the error names this status${e.status === undefined ? '' : `, ${e.status}`}`;
    case 'call':
      return `same function ${e.fn}`;
    case 'class':
      return `same class ${e.name}`;
  }
}

const MAX_TITLE = 300;

/** The first line that says something. */
export function errorTitle(e: Pick<CliAppError, 'message'>): string {
  const line = e.message.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return cleanLine(line, MAX_TITLE);
}

/** Every part begins with a word of ours: a library's name is the app's text, and may be the start of a line. */
const errorWhere = (e: CliAppError): string =>
  [e.location ? `at ${e.function} (${e.location})` : '', e.widget ? `widget ${e.widget}` : '', e.library ? `caught by ${e.library}` : e.source === 'unhandled' ? 'uncaught' : ''].filter(Boolean).join(', ');

function requestText(r: CliAppError['requests'][number]): string {
  const outcome = r.status === undefined ? r.state : r.state === 'mocked' ? `${r.status}*` : String(r.status);
  return `${r.confidence === 'likely' ? 'likely cause' : 'possibly related'}: ${r.route} → ${outcome}${r.screen ? ` (screen ${r.screen})` : ''}: ${r.why}`;
}

/** What the summary says of `e`, below its title. */
function detailLines(e: CliAppError): string[] {
  const where = errorWhere(e);
  return [...(where ? [where] : []), ...(e.requests.length ? e.requests.map(requestText) : ['no request explains it'])];
}

/** All of one error, for the JUnit report. */
export const appErrorDetails = (e: CliAppError): string => [e.message, ...(e.count > 1 ? [`${e.count} times`] : []), ...detailLines(e)].join('\n');

/** The part of the printed summary. No line begins with text of the app: GitHub Actions reads `::` there as a command. */
export function appErrorsText(errors: readonly CliAppError[], dropped = 0): string {
  if (!errors.length) return 'No app errors.';
  const lines = [`APP ERRORS (${errors.length}${dropped ? `, and ${dropped} more` : ''})`];
  errors.forEach((e, i) => {
    lines.push(`${i + 1}. ${errorTitle(e)}${e.count > 1 ? ` (${e.count} times)` : ''}`);
    lines.push(...detailLines(e).map((l) => `   ${l}`));
  });
  return lines.join('\n');
}
