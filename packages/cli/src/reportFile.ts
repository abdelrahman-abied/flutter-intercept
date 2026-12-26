/**
 * CONTRACTS §27.6 in a terminal: flutter keeps it (colors, the progress line), so what it prints can't be read. A second reporter
 * writes the same events as JSON into a file of the run's temp dir (`flutter test --file-reporter json:<file>`, since Flutter 3.10),
 * which is read while the tests run: a line's time is then known as well as from a pipe.
 */
import * as fs from 'fs';
import * as path from 'path';

const OPTION = '--file-reporter';
const POLL_MS = 250;
/** Read at once, so a very talkative test doesn't hold up the proxy. */
const CHUNK = 1024 * 1024;

export interface FileReporterContext {
  /** As it is started: a path, or a name on PATH. */
  flutter: string;
  env: NodeJS.ProcessEnv;
  projectRoot: string;
  /** The user's own arguments of `flutter test`. */
  args: readonly string[];
}

/** Why the option can't be added; undefined = it can. Only looks at files: asking flutter itself takes seconds. */
export function fileReporterProblem(c: FileReporterContext): string | undefined {
  // There is only one: ours would replace the user's.
  if (c.args.some((a) => a === OPTION || a.startsWith(`${OPTION}=`))) return `${OPTION} is already used`;
  if (/^\s*file_reporters\s*:/m.test(read(path.join(c.projectRoot, 'dart_test.yaml')))) return 'dart_test.yaml has file_reporters';
  const sdk = flutterSdk(c);
  // The tool's own source, which every SDK has: a version doesn't tell for a fork or `0.0.0-unknown`, and its file may be out of date.
  const command = sdk && read(path.join(sdk, 'packages', 'flutter_tools', 'lib', 'src', 'commands', 'test.dart'));
  if (!command) return `the Flutter SDK of ${path.basename(c.flutter)} was not found`;
  return command.includes("'file-reporter'") ? undefined : `this Flutter has no ${OPTION} (it needs 3.10 or later)`;
}

/** The SDK `flutter` is in, through links; a wrapper script (asdf, mise …) leads nowhere. */
function flutterSdk({ flutter, env, projectRoot }: FileReporterContext): string | undefined {
  const candidates = /[\\/]/.test(flutter)
    ? [path.resolve(projectRoot, flutter)]
    : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.resolve(projectRoot, dir, flutter));
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return path.dirname(path.dirname(fs.realpathSync(file)));
    } catch {
      // not in this folder
    }
  }
  return undefined;
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The file of one run. It is removed with `dir`. */
export class ReportFile {
  readonly file: string;
  private offset = 0;
  private timer?: NodeJS.Timeout;

  constructor(dir: string, private readonly onData: (chunk: Buffer) => void) {
    this.file = path.join(dir, 'test-events.jsonl');
    // Made here for its mode, which flutter keeps: it has everything the app prints.
    fs.writeFileSync(this.file, '', { mode: 0o600, flag: 'wx' });
  }

  get args(): string[] {
    return [OPTION, `json:${this.file}`];
  }

  follow(): void {
    this.timer = setInterval(() => this.more(), POLL_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** flutter has ended: what is left. */
  async rest(): Promise<void> {
    this.stop();
    while (this.more()) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  private more(): boolean {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.file, 'r');
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, fs.fstatSync(fd).size - this.offset));
      const n = fs.readSync(fd, chunk, 0, chunk.length, this.offset);
      this.offset += n;
      if (n) this.onData(chunk.subarray(0, n));
      return n > 0;
    } catch {
      return false; // gone or unreadable: the run goes on without it
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}
