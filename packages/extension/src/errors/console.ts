/**
 * CONTRACTS §26.2: uncaught errors in the console text of one session. No vscode, no Node APIs.
 *
 * - `Unhandled Exception:` blocks as the engine logs them, on every platform: `E/flutter ( 5326): [ERROR:flutter/runtime/…] ` on
 *   Android, `[ERROR:…] ` or nothing elsewhere, `flutter: ` when the app prints it; `Unhandled exception:` of plain Dart.
 * - The framework's text: `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══` (first error), `Another exception was thrown: …` (the
 *   others), and the form of Flutter's debug adapter, `════════ Exception caught by widgets library ════`.
 *
 * Any chunking, linear in the input: a line is kept up to MAX_LINE, a block up to MAX_LINES. Each Android process (and log level) has
 * its own block, so two processes never mix.
 */
import { builtWidget, stripAnsi, thrownClass, widgetName, withClass } from './text';

export interface CapturedError {
  /** Host epoch ms of the first line. */
  at: number;
  source: 'flutter' | 'unhandled';
  /** As it came, not cleaned. */
  message: string;
  library?: string;
  widget?: string;
  /** Dart stack text for `parseDartStack`. */
  stack: string;
}

export interface ConsoleOptions {
  onError(e: CapturedError): void;
  now?(): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
  /** Default IDLE_MS. More where the output comes in bursts: half an error is read wrong. */
  idleMs?: number;
}

export const MAX_LINE = 4096;
const MAX_LINES = 200;
/** A block without its closing line ends this long after its last line. */
export const IDLE_MS = 300;
/** Blocks open at once: one per process and level is normal, more is somebody playing. */
const MAX_OPEN = 8;
/** Kept of a message: more than an AppError holds, so cleaning has something to cut. */
const MAX_MESSAGE = 4000;

type Phase = 'head' | 'message' | 'info' | 'widget' | 'stack';

interface Block extends CapturedError {
  phase: Phase;
  lines: number;
  last: number;
  /** The framework's first sentence, up to 5 lines. */
  head?: string;
  /** The class that sentence names. */
  thrown?: string;
  /** The framework's block has its stack: later ones ("the ticker was created by") are not the error's. */
  hasStack?: boolean;
}

const LOGCAT = /^([VDIWEFA])\/([^(\n]{1,80})\( {0,10}(\d{1,10})\):(?: |$)/;
/** Tags Flutter's tool lets through for every process (its `_allowedTags`); all others are the app's own process. */
const ANY_PROCESS = /^(?:flutter|DartVM|AndroidRuntime|ActivityManager|System\.err)/i;
const UNHANDLED = 'Unhandled Exception:';
const ANOTHER = 'Another exception was thrown: ';
/** Box drawing, or what is left of it when a chunk was cut inside a UTF-8 character and decoded piece by piece. */
const BOX = /^[═╡╞\ufffd ]+$/;

/** A line of a Dart stack trace, in the VM's or stack_trace's form. */
function isFrame(line: string): boolean {
  return /^#\d{1,6}\s/.test(line) || line === '<asynchronous suspension>' || /^={3,}\s*asynchronous gap/.test(line) || /^(?:package|dart):\S+(?: \d+(?::\d+)?)? {2,}\S/.test(line);
}

/** Where the message starts in a line that reports an uncaught error, else -1. The app may print the words itself in a sentence. */
function unhandledAt(line: string): number {
  const i = line.indexOf(UNHANDLED);
  if (i === 0) return UNHANDLED.length;
  if (i < 0) return line === 'Unhandled exception:' ? line.length : -1;
  const before = line.slice(0, i).trimEnd();
  // `[ERROR:flutter/runtime/dart_vm_initializer.cc(40)]`, older `[VERBOSE-2:…]`; Xcode puts a time and process before it.
  const open = before.lastIndexOf('[');
  return before.endsWith(')]') && open >= 0 && /^\[[A-Z]+(?:-\d+)?:/.test(before.slice(open)) ? i + UNHANDLED.length : -1;
}

/** `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══…` → `widgets library`. */
function caughtBy(line: string): string | undefined {
  const at = line.slice(0, 80).toLowerCase().indexOf('exception caught by ');
  if (at <= 0 || !BOX.test(line.slice(0, at))) return undefined;
  const rest = line.slice(at + 'exception caught by '.length, at + 300);
  const end = rest.search(/[═╡╞\ufffd]/);
  return (end < 0 ? rest : rest.slice(0, end)).trim().toLowerCase();
}

export class ConsoleErrors {
  private readonly partial = { stdout: '', stderr: '' };
  private readonly blocks = new Map<string, Block>();
  /** Processes that logged something only the app's own process is shown with (≤ 2 kept). */
  private readonly ownPids = new Set<string>();
  private timer: unknown;
  private armed = false;
  private readonly idleMs: number;

  constructor(private readonly opts: ConsoleOptions) {
    this.idleMs = opts.idleMs ?? IDLE_MS;
  }

  feed(text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    const now = this.now();
    for (let from = 0; ; ) {
      const nl = text.indexOf('\n', from);
      const end = nl < 0 ? text.length : nl;
      const have = this.partial[stream];
      if (end > from && have.length < MAX_LINE) this.partial[stream] = have + text.slice(from, Math.min(end, from + MAX_LINE - have.length));
      if (nl < 0) break;
      const line = this.partial[stream];
      this.partial[stream] = '';
      this.line(line, now);
      from = nl + 1;
    }
    if (this.blocks.size && !this.armed) this.arm(this.idleMs);
  }

  /** The session is over: what is open is all there will be. */
  end(): void {
    const now = this.now();
    for (const s of ['stdout', 'stderr'] as const) {
      const line = this.partial[s];
      this.partial[s] = '';
      if (line) this.line(line, now);
    }
    for (const key of [...this.blocks.keys()]) this.close(key);
    this.dispose();
  }

  dispose(): void {
    if (this.armed) (this.opts.clearTimeout ?? ((h) => clearTimeout(h as NodeJS.Timeout)))(this.timer);
    this.armed = false;
    this.blocks.clear();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private arm(ms: number): void {
    this.armed = true;
    this.timer = (this.opts.setTimeout ?? setTimeout)(() => {
      this.armed = false;
      const now = this.now();
      let wait = 0;
      for (const [key, b] of [...this.blocks]) {
        const left = b.last + this.idleMs - now;
        if (left <= 0) this.close(key);
        else wait = wait ? Math.min(wait, left) : left;
      }
      if (this.blocks.size && !this.armed) this.arm(wait || this.idleMs);
    }, ms);
  }

  private line(raw: string, now: number): void {
    let text = stripAnsi(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    let key = '';
    const m = text[1] === '/' ? LOGCAT.exec(text) : null;
    if (m) {
      const [prefix, level, tag, pid] = m;
      if (level !== 'F' && !ANY_PROCESS.test(tag) && this.ownPids.size < 2) this.ownPids.add(pid);
      if (tag.trim() !== 'flutter') return;
      text = text.slice(prefix.length);
      key = `${pid}${level}`;
    } else if (text.startsWith('flutter: ')) {
      text = text.slice('flutter: '.length);
      key = 'print';
    } else if (this.blocks.has('print') && !this.blocks.has('') && isFrame(text)) {
      key = 'print'; // one print() of several lines: only the first has the prefix
    }

    const at = unhandledAt(text);
    if (at >= 0) return this.open(key, now, { source: 'unhandled', phase: 'message', message: text.slice(at).trimStart() });
    if (text.startsWith(ANOTHER)) {
      this.close(key);
      return this.report(key, { at: now, source: 'flutter', message: text.slice(ANOTHER.length), stack: '' });
    }
    const library = caughtBy(text);
    if (library !== undefined) return this.open(key, now, { source: 'flutter', phase: 'head', message: '', ...(library ? { library } : {}) });

    const b = this.blocks.get(key);
    if (!b) return;
    b.last = now;
    if (!(b.source === 'unhandled' ? this.unhandledLine(b, text) : this.frameworkLine(b, text)) || ++b.lines >= MAX_LINES) this.close(key);
  }

  private open(key: string, now: number, b: Pick<Block, 'source' | 'phase' | 'message' | 'library'>): void {
    this.close(key);
    if (this.blocks.size >= MAX_OPEN) this.close(this.blocks.keys().next().value as string);
    this.blocks.set(key, { at: now, last: now, lines: 1, stack: '', ...b });
  }

  private close(key: string): void {
    const b = this.blocks.get(key);
    if (!b) return;
    this.blocks.delete(key);
    this.report(key, { at: b.at, source: b.source, message: withClass(b.thrown, b.message), stack: b.stack, ...(b.library ? { library: b.library } : {}), ...(b.widget ? { widget: b.widget } : {}) });
  }

  private report(key: string, e: CapturedError): void {
    // Flutter's tool also shows what other Flutter apps on the phone log. Those are not this app's errors.
    const pid = /^\d/.test(key) ? key.slice(0, -1) : undefined;
    if (pid !== undefined && this.ownPids.size === 1 && !this.ownPids.has(pid)) return;
    if (!e.message.trim() && !e.stack) return;
    this.opts.onError(e);
  }

  /** false = the line is not part of the block: it is over. */
  private unhandledLine(b: Block, line: string): boolean {
    if (isFrame(line)) {
      b.phase = 'stack';
      b.stack += `${line}\n`;
      return true;
    }
    if (b.phase === 'stack') return line.startsWith('(elided ');
    addMessage(b, line);
    return true;
  }

  private frameworkLine(b: Block, line: string): boolean {
    const t = line.trim();
    if (t.length >= 10 && BOX.test(t)) return false; // the closing bar
    if (!b.hasStack && isFrame(t)) {
      b.phase = 'stack';
      b.stack += `${t}\n`;
      return true;
    }
    switch (b.phase) {
      case 'head':
        // "The following _TypeError was thrown building X(dirty, state:\n_XState#226af):", wrapped at 100 columns.
        if (!b.head && !t.startsWith('The following ')) {
          if (!t) return true;
          b.phase = 'message';
          addMessage(b, line);
          return true;
        }
        b.head = b.head ? `${b.head} ${t}` : t;
        if ((t.endsWith(':') && b.head.split('(').length === b.head.split(')').length) || b.lines > 5) {
          b.phase = 'message';
          b.thrown = thrownClass(b.head);
          const w = builtWidget(b.head);
          if (w) b.widget = w;
        }
        return true;
      case 'message':
        if (t.startsWith('When the exception was thrown')) b.phase = 'info';
        else if (t.startsWith('The relevant error-causing widget was')) b.phase = 'widget';
        else if (t) addMessage(b, line);
        else if (b.message) b.phase = 'info';
        return true;
      case 'widget': {
        const w = t && widgetName(t);
        if (w) b.widget = w;
        if (t) b.phase = 'info';
        return true;
      }
      case 'stack':
        if (t.startsWith('(elided ')) return true;
        b.hasStack = true;
        b.phase = 'info';
        return true;
      default:
        if (t.startsWith('The relevant error-causing widget was')) b.phase = 'widget';
        return true;
    }
  }
}

function addMessage(b: Block, line: string): void {
  if (b.message.length < MAX_MESSAGE) b.message += b.message ? `\n${line}` : line;
}
