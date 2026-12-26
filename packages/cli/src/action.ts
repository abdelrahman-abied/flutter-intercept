/**
 * Entry of the GitHub Action (root `action.yml`, CONTRACTS §14.1), bundled as dist/action.js next to dist/cli.js.
 * The composite action passes its inputs as `FI_INPUT_<NAME>` environment variables (never interpolated into a
 * script); this turns them into a `flutter-intercept test` command line, publishes the output file paths for the
 * upload step, runs the CLI in this process (its own signal handling and cleanup apply), and exits with its code.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { displayCommand } from './command';
import { APP_ERRORS_MODES, type CliResult } from './types';

/** Inputs the CLI step reads (`upload-recording` by this entry itself); `working-directory`, `artifact-name` and
 * `upload-artifacts` are used by action.yml. */
export const CLI_INPUTS = [
  'device',
  'targets',
  'har',
  'record',
  'assert',
  'junit',
  'replay',
  'replay-fallback',
  'network-profile',
  'rules',
  'approve-shared-rules',
  'grpc',
  'grpc-decrypt-hosts',
  'flutter-args',
  'app-errors',
  'upload-recording',
] as const;
export type CliInput = (typeof CLI_INPUTS)[number];
export type ActionInputs = Partial<Record<CliInput, string>>;

/** `network-profile` → `FI_INPUT_NETWORK_PROFILE`. */
export function inputEnvName(input: string): string {
  return `FI_INPUT_${input.toUpperCase().replace(/-/g, '_')}`;
}

export function readInputs(env: NodeJS.ProcessEnv): ActionInputs {
  const out: ActionInputs = {};
  for (const name of CLI_INPUTS) {
    const v = env[inputEnvName(name)];
    if (v !== undefined && v.trim() !== '') out[name] = v.trim();
  }
  return out;
}

export class ActionInputError extends Error {
  readonly name = 'ActionInputError';
}

/**
 * A list input: several lines → one item per line (items may contain spaces); one line → split on whitespace.
 * No shell quoting is interpreted.
 */
export function splitList(value: string | undefined): string[] {
  if (!value) return [];
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) return lines;
  return lines.length ? lines[0].split(/\s+/) : [];
}

/** Same rule as outputs.ts: a value with a path separator or ending in .json names a file. */
function looksLikePath(value: string): boolean {
  return /[\\/]/.test(value) || /\.json$/i.test(value);
}

function parseBool(name: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  if (/^(true|yes|1)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  throw new ActionInputError(`${name} must be true or false, got "${value}"`);
}

export interface ActionPlan {
  /** Arguments for `flutter-intercept`. */
  argv: string[];
  /**
   * Output files (relative to the working directory) to upload: HAR (redacted), JUnit, and with `upload-recording`
   * a redacted copy of a recording written to a path (REVIEW-8 #2). The unredacted recording is never uploaded.
   */
  artifacts: { har?: string; junit?: string; recordRedacted?: string };
  /** The recording path (`record` when it names a file), kept local. */
  record?: string;
  /** Notes to print as workflow warnings. */
  warnings: string[];
}

/** upload-artifact treats these as glob / exclusion syntax (REVIEW-8 #12): output paths must be literal. */
const GLOB_CHARS = /[*?[\]{}!]/;

/** `build/run.json` → `build/run.redacted.json`. */
export function redactedCopyPath(record: string): string {
  const ext = path.extname(record);
  return `${ext ? record.slice(0, -ext.length) : record}.redacted${ext || '.json'}`;
}

const VALUE_INPUTS: [CliInput, string][] = [
  ['device', '--device'],
  ['har', '--har'],
  ['record', '--record'],
  ['assert', '--assert'],
  ['junit', '--junit'],
  ['replay', '--replay'],
  ['replay-fallback', '--replay-fallback'],
  ['network-profile', '--network-profile'],
];

export function actionPlan(inputs: ActionInputs): ActionPlan {
  const argv = ['test'];
  for (const t of splitList(inputs.targets)) {
    if (t.startsWith('-')) throw new ActionInputError(`targets: "${t}" looks like an option (flutter options go in flutter-args)`);
    argv.push(t);
  }
  for (const [name, flag] of VALUE_INPUTS) {
    const v = inputs[name];
    if (v === undefined) continue;
    if (/[\r\n\0]/.test(v)) throw new ActionInputError(`${name} must be a single line`);
    if ((name === 'har' || name === 'junit' || name === 'record') && GLOB_CHARS.test(v)) {
      throw new ActionInputError(`${name} must be a plain file path (no * ? [ ] { } !), got "${v}"`);
    }
    // --name=value: a value starting with "-" can't be taken for an option
    argv.push(`${flag}=${v}`);
  }
  const rules = inputs.rules;
  if (rules !== undefined) {
    if (/[\r\n\0]/.test(rules)) throw new ActionInputError('rules must be a single line');
    argv.push(/^(none|false)$/i.test(rules) ? '--no-rules' : `--rules=${rules}`);
  }
  if (parseBool('approve-shared-rules', inputs['approve-shared-rules'])) argv.push('--approve-shared-rules');
  // CONTRACTS §16.6: gRPC interception on (default) or off, TLS gRPC hosts to decrypt.
  if (inputs.grpc !== undefined && inputs.grpc !== '' && !parseBool('grpc', inputs.grpc)) argv.push('--no-grpc');
  for (const h of splitList(inputs['grpc-decrypt-hosts'])) {
    if (h.startsWith('-') || !/^[A-Za-z0-9.*:[\]_-]+$/.test(h)) throw new ActionInputError(`grpc-decrypt-hosts: "${h}" isn't a host name or glob`);
    argv.push(`--grpc-decrypt-host=${h}`);
  }
  const appErrors = inputs['app-errors'];
  if (appErrors !== undefined) {
    if (!(APP_ERRORS_MODES as readonly string[]).includes(appErrors)) throw new ActionInputError(`app-errors must be report, fail or off, got "${appErrors}"`);
    argv.push(`--app-errors=${appErrors}`);
  }
  const flutterArgs = splitList(inputs['flutter-args']);
  if (flutterArgs.length) argv.push('--', ...flutterArgs);
  const artifacts: ActionPlan['artifacts'] = {};
  const warnings: string[] = [];
  if (inputs.har) artifacts.har = inputs.har;
  if (inputs.junit) artifacts.junit = inputs.junit;
  const record = inputs.record && looksLikePath(inputs.record) ? inputs.record : undefined;
  if (parseBool('upload-recording', inputs['upload-recording'])) {
    if (record) {
      artifacts.recordRedacted = redactedCopyPath(record);
      warnings.push(
        `upload-recording: uploading a redacted copy (${artifacts.recordRedacted}); ${record} keeps the real credentials and bodies and is not uploaded. Replaying the redacted copy misses requests whose bodies held secrets.`,
      );
    } else {
      warnings.push('upload-recording: set record to a .json path to upload a (redacted) copy of the recording');
    }
  }
  return { argv, artifacts, ...(record ? { record } : {}), warnings };
}

/** `name<<delimiter\nvalue\ndelimiter\n` for $GITHUB_OUTPUT (multi-line safe; the delimiter is random). */
export function githubOutput(name: string, value: string, delimiter = `fi_${crypto.randomBytes(16).toString('hex')}`): string {
  if (value.includes(delimiter)) throw new Error('output value contains the delimiter');
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

/** Workflow-command data escaping (`%`, CR, LF), so a message can't start another command. */
export function escapeCommandData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export interface CliModule {
  main(argv: string[], onResult?: (r: CliResult) => void): Promise<number>;
  jobSummary(r: CliResult): string;
  writeRedactedRecordingCopy(src: string, dest: string): number;
}

export interface ActionDeps {
  cwd: string;
  log(line: string): void;
  /** The CLI bundle (dist/cli.js). */
  loadCli(): CliModule;
}

export async function runAction(env: NodeJS.ProcessEnv, deps: ActionDeps): Promise<number> {
  let plan: ActionPlan;
  try {
    plan = actionPlan(readInputs(env));
  } catch (e) {
    if (!(e instanceof ActionInputError)) throw e;
    deps.log(`::error title=flutter-intercept::${escapeCommandData(e.message)}`);
    return 2;
  }
  const outputFile = env.GITHUB_OUTPUT;
  const setOutput = (name: string, value: string) => {
    if (outputFile) fs.appendFileSync(outputFile, githubOutput(name, value));
  };
  const abs = (p: string) => path.resolve(deps.cwd, p);
  const files = Object.values(plan.artifacts).filter((p): p is string => !!p).map(abs);
  for (const f of files) if (/[\r\n]/.test(f)) throw new Error('output paths must be single lines');
  setOutput('artifacts', files.join('\n'));
  setOutput('har', plan.artifacts.har ? abs(plan.artifacts.har) : '');
  setOutput('junit', plan.artifacts.junit ? abs(plan.artifacts.junit) : '');
  setOutput('record', plan.record ? abs(plan.record) : '');
  for (const w of plan.warnings) deps.log(`::warning title=flutter-intercept::${escapeCommandData(w)}`);
  deps.log(displayCommand('flutter-intercept', plan.argv));
  const cli = deps.loadCli();
  // a copy left from an earlier run must not be uploaded as this run's
  if (plan.artifacts.recordRedacted) fs.rmSync(abs(plan.artifacts.recordRedacted), { force: true });
  const code = await cli.main(plan.argv, (r) => {
    // CONTRACTS §27.6. The run counts, not its summary.
    if (!env.GITHUB_STEP_SUMMARY) return;
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, cli.jobSummary(r));
    } catch (e) {
      deps.log(`::warning title=flutter-intercept::${escapeCommandData(`no job summary: ${(e as Error).message}`)}`);
    }
  });
  if (plan.record && plan.artifacts.recordRedacted && fs.existsSync(abs(plan.record))) {
    try {
      const n = cli.writeRedactedRecordingCopy(abs(plan.record), abs(plan.artifacts.recordRedacted));
      deps.log(`redacted copy of the recording for upload: ${n} exchanges → ${abs(plan.artifacts.recordRedacted)}`);
    } catch (e) {
      deps.log(`::warning title=flutter-intercept::${escapeCommandData(`no redacted copy of the recording, nothing uploaded for it: ${(e as Error).message}`)}`);
    }
  }
  setOutput('exit-code', String(code));
  return code;
}

if (require.main === module) {
  // Same process-level setup as main.ts: quiet deprecations, and an uncaught error still exits through the CLI's
  // exit hook (temp CA, wrappers, adb reverse removed).
  process.noDeprecation = true;
  process.on('uncaughtException', (e) => {
    process.stderr.write(`flutter-intercept: ${(e as Error)?.stack ?? String(e)}\n`);
    process.exit(2);
  });
  runAction(process.env, {
    cwd: process.cwd(),
    log: (l) => process.stdout.write(`${l}\n`),
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loadCli: () => require(path.join(__dirname, 'cli.js')) as CliModule,
  }).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`flutter-intercept: ${(e as Error)?.stack ?? String(e)}\n`);
      process.exit(2);
    },
  );
}
