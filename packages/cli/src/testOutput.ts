/**
 * CONTRACTS §27.6: the errors in what `flutter test` prints. Read from its real output (Flutter 3.50, every reporter):
 *
 * - `testWidgets`: the framework's text block, as in a running app: `══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══` for an error of the
 *   framework, `… BY FLUTTER TEST FRAMEWORK …` for an uncaught one, a failed `expect` and whatever else the test throws. All of
 *   them are printed when the test ends, not when they happen. The class of the exception is only in the block's first sentence.
 * - `test`: the reporter's own form, message and stack below `00:01 +0 -1: name [E]` (indented) or, in GitHub's reporter (the
 *   default in GitHub Actions), in `::group::❌ name (failed)`, after everything the test printed.
 * - `--machine` / `-r json`: one JSON object a line, `print` with a printed line and `error` with message and stack.
 *
 * Any chunking, linear in the input; one line is kept up to MAX_LINE (MAX_JSON when it is JSON). Everything here is the app's text.
 */
import { StringDecoder } from 'string_decoder';
import { parseDartStack } from '@flutter-intercept/proxy/source';
import { ConsoleErrors, type CapturedError } from '../../extension/src/errors/console';
import { stripAnsi } from '../../extension/src/errors/text';

export type OutputStream = 'stdout' | 'stderr';

export interface TestOutputOptions {
  onError(e: CapturedError): void;
  now?(): number;
  /**
   * Only events of the JSON reporter, read from its file some time after they were written. Their own clock tells when: `at` is then
   * in ms since `started`.
   */
  events?: boolean;
}

interface LinesOptions extends Required<TestOutputOptions> {
  /** The time of the event that is read now. */
  setTime(ms: number): void;
}

const MAX_LINE = 4096;
const MAX_JSON = 1024 * 1024;
/** Kept of one error in the reporter's form. */
const MAX_LINES = 200;
/**
 * `ConsoleErrors` ends a block 300 ms after its last line. A busy CI machine can stall for longer in the middle of one, and half an
 * error can't be judged: its clock runs this much slower.
 */
const SLOWER = 10;

/** What `Test failed. See exception logs above.` says is the block that came before it. */
const SEE_ABOVE = 'Test failed. See exception logs above.';
/** Where an error's text begins, after what the test printed itself. */
const ERROR_START = /^(?:[\w$.]{0,100}(?:Exception|Error)\b|type '|Null check operator |Bad state: |Invalid argument|Concurrent modification )/;

const isHeader = (line: string): boolean => /^[═╡\ufffd]{1,20} EXCEPTION CAUGHT BY /.test(line);
const isBar = (line: string): boolean => /^[═\ufffd]{10,}$/.test(line);
/** `00:01 +2 ~1 -1: ` of the compact, expanded and failures-only reporters. */
const isProgress = (line: string): boolean => /^(?:\d{1,6}:\d\d )?\+\d{1,9}(?: ~\d{1,9})?(?: -\d{1,9})?: /.test(line);
/** A line of a stack as the reporters print it (stack_trace's form, never the VM's `#0`). */
const isFrame = (line: string): boolean => line.startsWith('=====') || (!line.startsWith('#') && parseDartStack(line, 1).length > 0);

/** One error in the reporter's form, or several: message, stack, message, stack. */
interface Report {
  /** The lines are indented by two spaces; else they go on until `::endgroup::`, and the test's own prints come first. */
  indented: boolean;
  message: string[];
  stack: string[];
  /** Inside a framework block, which `ConsoleErrors` reads. */
  block?: true;
  /** After SEE_ABOVE, up to the next empty line. */
  skip?: true;
}

class Lines {
  private readonly decoder = new StringDecoder('utf8');
  private partial = '';
  private max = MAX_LINE;
  /** The line so far ended with `\r`: with `\n` next it is its end, else the reporter writes over it. */
  private cr = false;
  /** The first sentence of a framework block, until the message has begun. */
  private head?: { text: string; name?: string; done?: true; lines: number };
  private report?: Report;

  constructor(
    private readonly console: ConsoleErrors,
    private readonly stream: OutputStream,
    private readonly opts: LinesOptions,
  ) {}

  feed(chunk: Uint8Array | string): void {
    this.text(typeof chunk === 'string' ? chunk : this.decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
  }

  end(): void {
    this.text(this.decoder.end());
    if (this.partial) this.newLine();
    this.endReport();
  }

  private text(text: string): void {
    for (let from = 0; from < text.length; ) {
      const nl = text.indexOf('\n', from);
      this.add(text.slice(from, nl < 0 ? text.length : nl));
      if (nl < 0) return;
      this.newLine();
      from = nl + 1;
    }
  }

  private add(s: string): void {
    if (!s) return;
    const ends = s.endsWith('\r');
    const body = ends ? s.slice(0, -1) : s;
    const over = body.lastIndexOf('\r');
    if (over >= 0 || (this.cr && body)) this.partial = '';
    this.cr = ends;
    const part = body.slice(over + 1);
    if (!this.partial) this.max = part.startsWith('{') ? MAX_JSON : MAX_LINE;
    if (this.partial.length < this.max) this.partial += part.slice(0, this.max - this.partial.length);
  }

  private newLine(): void {
    const line = this.partial;
    this.partial = '';
    this.cr = false;
    const event = readEvent(line);
    if (this.opts.events) {
      if (!event) return; // about no test, or cut off when flutter was stopped
      if (event.time !== undefined) this.opts.setTime(event.time);
    }
    if (!event) return this.line(stripAnsi(line));
    if (event.type === 'print') {
      for (const l of event.text.split('\n', MAX_LINES * 10)) this.line(stripAnsi(l));
      return;
    }
    this.console.end();
    if (event.type === 'error') this.found(event.text, event.stack);
  }

  private line(line: string): void {
    if (this.report && this.reportLine(line, this.report)) return;
    if (isProgress(line)) {
      this.console.end(); // what was open belongs to the test before
      const t = line.trimEnd();
      // A test file that doesn't load isn't an error of the app.
      if (t.endsWith(' [E]') && !/: loading /.test(line.slice(0, 60))) this.report = { indented: true, message: [], stack: [] };
      return;
    }
    if (line.startsWith('::group::')) {
      if (/\(failed[a-z ]{0,40}\)$/.test(line)) this.report = { indented: false, message: [], stack: [] };
      return;
    }
    this.toConsole(line);
  }

  // ---- the reporter's form

  /** false = the line isn't part of the report, which is over. */
  private reportLine(raw: string, r: Report): boolean {
    if (r.indented ? raw !== '' && !raw.startsWith('  ') : raw.startsWith('::endgroup::')) {
      this.endReport();
      return !r.indented;
    }
    const line = r.indented ? raw.slice(2) : raw;
    if (!r.indented) {
      if (isHeader(line)) {
        r.block = true;
        r.message = [];
      }
      // Whatever the test printed may be an uncaught error of the engine's form as well.
      if (!r.stack.length) this.toConsole(line);
      if (r.block) {
        if (isBar(line)) r.block = undefined;
        return true;
      }
    }
    if (r.skip) {
      if (!line.trim()) r.skip = undefined;
    } else if (line.startsWith(SEE_ABOVE)) {
      this.flush(r);
      r.skip = true;
    } else if (isFrame(line)) {
      if (r.stack.length < MAX_LINES) r.stack.push(line);
    } else {
      if (r.stack.length) this.flush(r);
      if (line.trim() || r.message.length) r.message.push(line);
      if (r.message.length > MAX_LINES) r.message.shift();
    }
    return true;
  }

  private endReport(): void {
    if (this.report) this.flush(this.report);
    this.report = undefined;
  }

  private flush(r: Report): void {
    const { message, stack } = r;
    r.message = [];
    r.stack = [];
    if (!stack.length) return; // not an error, or one that doesn't say where it is from
    let from = 0;
    if (!r.indented) {
      while (message.length && !message[message.length - 1].trim()) message.pop();
      for (from = message.length - 1; from > 0 && !ERROR_START.test(message[from]); from--);
      if (from === 0 && !ERROR_START.test(message[0] ?? '')) from = Math.max(0, message.length - 1);
    }
    this.found(message.slice(from).join('\n'), stack.join('\n'));
  }

  private found(message: string, stack: string): void {
    if (message.trim() && stack.trim()) this.opts.onError({ at: this.opts.now(), source: 'unhandled', message, stack });
  }

  // ---- the framework's blocks

  private toConsole(line: string): void {
    this.console.feed(`${this.withName(line)}\n`, this.stream);
  }

  /**
   * "The following FormatException was thrown running a test:" and then only "Unexpected character": Flutter takes the class off
   * the message, and with it what the message means. It is put back, except where the exception doesn't name it itself.
   */
  private withName(line: string): string {
    if (isHeader(line)) this.head = { text: '', lines: 0 };
    const { head } = this;
    if (!head || isHeader(line)) return line;
    const t = line.trim();
    if (!t) return line;
    if (!head.done) {
      head.name ??= /^The following (\S{1,200}(?: \S{1,200}){0,4}?)(?: object)? was(?: |$)/.exec(t)?.[1];
      head.text += t;
      if (head.name === undefined || ++head.lines > 5) this.head = undefined;
      // A state in brackets may be wrapped after "state:".
      else if (t.endsWith(':') && head.text.split('(').length === head.text.split(')').length) head.done = true;
      return line;
    }
    this.head = undefined;
    const name = head.name as string;
    return name === 'assertion' || name === 'message' || name.startsWith('_') || line.startsWith(name) ? line : `${name}: ${line}`;
  }
}

/** `time`: ms since the runner started. */
type TestEvent = { time?: number } & ({ type: 'print'; text: string } | { type: 'error'; text: string; stack: string } | { type: 'other' });

/** An event of the JSON reporter; undefined = an ordinary line. */
function readEvent(line: string): TestEvent | undefined {
  if (!line.startsWith('{') || !line.endsWith('}') || !line.includes('"testID"')) return undefined;
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof e.testID !== 'number') return undefined;
  const time = typeof e.time === 'number' && e.time >= 0 ? { time: e.time } : {};
  if (e.type === 'print') return { ...time, type: 'print', text: typeof e.message === 'string' ? e.message : '' };
  if (e.type === 'error' && e.isFailure !== true && typeof e.error === 'string') return { ...time, type: 'error', text: e.error, stack: typeof e.stackTrace === 'string' ? e.stackTrace : '' };
  return { ...time, type: 'other' };
}

export class TestOutput {
  private readonly console: ConsoleErrors;
  private readonly streams: Record<OutputStream, Lines>;
  /** `events`: epoch ms at which the runner started, as well as the events read so far can tell. */
  started = Infinity;

  constructor(options: TestOutputOptions) {
    const clock = options.now ?? Date.now;
    let time = 0;
    const opts: LinesOptions = {
      events: false,
      ...options,
      now: options.events ? () => time : clock,
      setTime: (ms) => {
        time = ms;
        this.started = Math.min(this.started, clock() - ms); // best from the event that was read soonest after it was written
      },
    };
    this.console = new ConsoleErrors({
      onError: (e) => opts.onError({ ...e, at: Math.round(e.at * SLOWER) }),
      now: () => opts.now() / SLOWER,
      setTimeout: (fn, ms) => setTimeout(fn, ms * SLOWER),
    });
    this.streams = { stdout: new Lines(this.console, 'stdout', opts), stderr: new Lines(this.console, 'stderr', opts) };
  }

  feed(chunk: Uint8Array | string, stream: OutputStream = 'stdout'): void {
    this.streams[stream].feed(chunk);
  }

  /** flutter has ended: what is open is all there will be. */
  end(): void {
    this.streams.stdout.end();
    this.streams.stderr.end();
    this.console.end();
  }
}
