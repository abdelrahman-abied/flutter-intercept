/**
 * Headless run (CONTRACTS §13.9): run CA in a temp dir → InterceptProxy on 127.0.0.1 → shared rules / replay /
 * network profile → generated entries → flutter (app errors are read from its output, which is passed on, or in a terminal from a
 * second reporter's file, §27.6) → HAR / recording / assertions / JUnit → summary.
 * Every step after the proxy starts is undone in `finally` (proxy stopped, adb reverse removed, wrappers and the CA
 * deleted), also on Ctrl-C (SIGINT / SIGTERM / SIGHUP); `onExit` removes the temp CA, wrappers and adb reverse if the
 * process ends any other way (REVIEW-7 #13).
 * Physical iPhone (`test` only, CONTRACTS §14.1): the proxy also listens on the LAN address with a per-run token
 * (lan.ts), closed in `finally`; the token is never printed and never written to an output.
 */
import { execFileSync, spawn as nodeSpawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InterceptProxy, type Exchange, type Rule } from '@flutter-intercept/proxy';
import { presetProfile, type NetworkPresetId, type NetworkProfile } from '@flutter-intercept/proxy/network';
import { loadOrCreateCa } from '../../extension/src/ca';
import { findPubspecRoot, hasPubspec, PROXY_DEFINE, readPubspec } from '../../extension/src/entry/generator';
import { locateAdb, ReverseTracker } from '../../extension/src/adb';
import { defaultSimTrustStoreFile, IosSimTrust, jsonFileStore } from '../../extension/src/iosSimTrust';
import { displayCommand, spawnPlan } from './command';
import { redactUrl } from '../../extension/src/agent/redact';
import { appErrorsText, RunErrors, tellErrors } from './appErrors';
import { evaluateExpectations, readExpectations, type AssertionResult, type Expectation } from './assertions';
import { kindFromId, listFlutterDevices, pickDevice, proxyRouteFor, type FlutterDevice, type PickedDevice } from './devices';
import { isIntegrationTestPath, prepareEntries, resolveRunTargets, resolveTestTargets, type PreparedEntries } from './entries';
import { toJunitXml } from './junit';
import { loadReplay, writeHarFile, writeOutput, writeRecordedCollection, writeRecording } from './outputs';
import { isVerboseFlutter, LAN_NOTES, lanAddressForIphone, lanProxyAddress, newRunToken, resolveLanHost, withoutProxyAuthorization, type LanAddress } from './lan';
import { lanDefinesContent } from '../../extension/src/debug/rewrite';
import { newLanDefinesPath, removeLanDefines, writeLanDefines } from '../../extension/src/debug/lanPrepare';
import { loadCollections, type LoadedCollectionSummary } from './collections';
import { loadRules, rulesLocation } from './rules';
import { authSummary, storeSummary, type CollectionStore } from './stores';
import { fileReporterProblem, ReportFile } from './reportFile';
import { assertionsTable, trafficTable } from './summary';
import type { CliOptions, CliResult } from './types';

export const ENTRY_SHA_DEFINE = 'FLUTTER_INTERCEPT_ENTRY_SHA';
/** CONTRACTS §16.1: `=0` turns the entry's gRPC redirect off (`--no-grpc`). */
export const GRPC_DEFINE = 'FLUTTER_INTERCEPT_GRPC';
const FINAL = new Set<Exchange['state']>(['completed', 'mocked', 'blocked', 'aborted', 'error']);

/** A setup problem (bad option, missing file, unsupported device): exit code 2, nothing ran. */
export class SetupError extends Error {
  readonly name = 'SetupError';
}

export interface ChildLike {
  readonly exitCode: number | null;
  /** Its output, when it was started with `readOutput`. */
  readonly stdout?: NodeJS.ReadableStream | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (e: Error) => void): unknown;
}

export interface SignalSource {
  on(event: Signal, listener: () => void): unknown;
  off(event: Signal, listener: () => void): unknown;
}

export interface RunDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Progress and problems (stderr). */
  log(msg: string): void;
  /** Results: summary, the `run` command line (stdout). */
  out(msg: string): void;
  version: string;
  listDevices(flutter: string): Promise<FlutterDevice[]>;
  /** `readOutput`: its stdout and stderr are pipes (the caller passes them on), else they are ours. */
  spawn(cmd: string, args: string[], cwd: string, readOutput: boolean): ChildLike;
  /** Our stdout is a terminal: flutter writes to it itself where that is possible (CONTRACTS §27.6). */
  terminal?: boolean;
  /** Where flutter's output is passed on to (default: this process's). */
  passOn?: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream };
  signals: SignalSource;
  /** Registers a synchronous last-chance cleanup for when the process exits (`process.on('exit')`); returns its remover. */
  onExit?(fn: () => void): () => void;
  /** Grace period before a signal is forwarded to flutter, and before it is killed. */
  killGraceMs?: { forward: number; kill: number };
  /** This machine's LAN address for a physical iPhone (default: the default-route RFC 1918 IPv4). */
  lanAddress?(): Promise<LanAddress>;
  /** The LAN token (default: 32 random bytes, base64url). */
  newToken?(): string;
  /** CONTRACTS §24.1 / §24.3: clock for sign-in sessions and dynamic values (default `Date.now`). */
  now?(): number;
}

export function defaultDeps(version: string): RunDeps {
  return {
    cwd: process.cwd(),
    env: process.env,
    log: (m) => process.stderr.write(`[flutter-intercept] ${m}\n`),
    out: (m) => process.stdout.write(`${m}\n`),
    version,
    listDevices: (flutter) => listFlutterDevices(flutter),
    spawn: (cmd, args, cwd, readOutput) => {
      // REVIEW-7 #11: never a shell; flutter.bat goes through cmd.exe with every argument quoted
      const plan = spawnPlan(cmd, args);
      return nodeSpawn(plan.file, plan.args, { cwd, stdio: readOutput ? ['inherit', 'pipe', 'pipe'] : 'inherit', windowsVerbatimArguments: plan.windowsVerbatimArguments });
    },
    terminal: process.stdout.isTTY === true,
    signals: process,
    onExit: (fn) => {
      process.on('exit', fn);
      return () => process.off('exit', fn);
    },
    lanAddress: () => lanAddressForIphone(),
    newToken: newRunToken,
  };
}

/** `--flutter`, else `$FLUTTER_ROOT/bin/flutter` when it exists, else `flutter` on PATH. */
export function flutterExecutable(o: Pick<CliOptions, 'flutter'>, env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync, platform: NodeJS.Platform = process.platform): string {
  // `flutter` without an extension is a shell script on Windows, which can't be started there.
  if (o.flutter) return platform === 'win32' && !/\.(?:bat|cmd|exe)$/i.test(o.flutter) ? `${o.flutter}.bat` : o.flutter;
  const exe = platform === 'win32' ? 'flutter.bat' : 'flutter';
  if (env.FLUTTER_ROOT) {
    const p = path.join(env.FLUTTER_ROOT, 'bin', exe);
    if (exists(p)) return p;
  }
  return exe;
}

/** The user's flutter args without our own defines (ours always win), and what was dropped. */
export function stripOwnDefines(args: string[]): { args: string[]; dropped: string[] } {
  const out: string[] = [];
  const dropped: string[] = [];
  const own = (v: string) => v.startsWith(`${PROXY_DEFINE}=`) || v.startsWith(`${ENTRY_SHA_DEFINE}=`) || v.startsWith(`${GRPC_DEFINE}=`);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--dart-define=') && own(a.slice('--dart-define='.length))) {
      dropped.push(a);
      continue;
    }
    if (a === '--dart-define' && i + 1 < args.length && own(args[i + 1])) {
      dropped.push(`${a} ${args[i + 1]}`);
      i++;
      continue;
    }
    out.push(a);
  }
  return { args: out, dropped };
}

/**
 * `proxy`: the define value, or `{definesFile}` — a physical iPhone's token-bearing value is passed in a 0600 JSON file
 * (`--dart-define-from-file`, REVIEW-9), never on the command line.
 */
export function flutterTestArgs(files: string[], deviceId: string, proxy: string | { definesFile: string }, sha: string, extra: string[], grpc = true): string[] {
  const proxyArg = typeof proxy === 'string' ? `--dart-define=${PROXY_DEFINE}=${proxy}` : `--dart-define-from-file=${proxy.definesFile}`;
  return ['test', ...files, '-d', deviceId, ...extra, proxyArg, `--dart-define=${ENTRY_SHA_DEFINE}=${sha}`, ...grpcDefine(grpc)];
}

function grpcDefine(grpc: boolean): string[] {
  return grpc ? [] : [`--dart-define=${GRPC_DEFINE}=0`];
}


export function networkProfileFor(id: string): NetworkProfile {
  return id === 'offline' ? { kind: 'offline' } : presetProfile(id as NetworkPresetId);
}

function resolveProject(o: CliOptions, cwd: string): string {
  if (o.project) {
    const root = path.resolve(cwd, o.project);
    if (!hasPubspec(root)) throw new SetupError(`no pubspec.yaml in ${root}`);
    return root;
  }
  const first = o.targets[0] ? path.resolve(cwd, o.targets[0]) : cwd;
  const root = findPubspecRoot(fs.existsSync(first) ? first : cwd);
  if (!root) throw new SetupError('no Flutter project found (no pubspec.yaml in or above the current directory); pass --project');
  return root;
}

export type Signal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';
const SIGNALS: Record<Signal, number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

export async function runCli(o: CliOptions, deps: RunDeps): Promise<CliResult> {
  const { log } = deps;
  const projectRoot = resolveProject(o, deps.cwd);
  const pubspec = readPubspec(projectRoot);
  if (!pubspec.isFlutter) throw new SetupError(`${projectRoot} is not a Flutter project (pubspec.yaml has no flutter dependency)`);
  const flutter = flutterExecutable(o, deps.env);
  const redact = !o.noRedact;

  // Everything that can fail fast is checked before the proxy starts and the (slow) build runs.
  const notes: string[] = [];
  let expectations: Expectation[] | undefined;
  try {
    if (o.assert) expectations = readExpectations(path.resolve(deps.cwd, o.assert), notes);
  } catch (e) {
    throw new SetupError((e as Error).message);
  }
  for (const n of notes) log(n);
  let programs: string[];
  try {
    programs = o.command === 'test' ? resolveTestTargets(o.targets, projectRoot, deps.cwd) : resolveRunTargets(o.targets, projectRoot, deps.cwd);
  } catch (e) {
    throw new SetupError((e as Error).message);
  }
  if (o.command === 'test' && !/^\s*integration_test\s*:/m.test(safeRead(path.join(projectRoot, 'pubspec.yaml')))) {
    log('pubspec.yaml has no integration_test dev dependency: flutter test on a device will refuse to run (add `integration_test: {sdk: flutter}` to dev_dependencies)');
  }

  let device: PickedDevice | undefined;
  if (o.device || o.command === 'test') {
    const fast = o.device ? kindFromId(o.device) : undefined;
    let devices: FlutterDevice[] | undefined;
    if (!fast || fast === 'web') {
      try {
        devices = await deps.listDevices(flutter);
      } catch (e) {
        throw new SetupError((e as Error).message);
      }
    }
    try {
      device = o.device && fast && fast !== 'web' ? { id: o.device, kind: fast } : pickDevice(o.device, devices);
    } catch (e) {
      throw new SetupError((e as Error).message);
    }
  }
  const route = device ? proxyRouteFor(device.kind, device.id) : { ok: true as const, host: 'localhost', adbReverse: false };
  if (!route.ok) throw new SetupError(route.reason);
  let lanHost: string | undefined;
  if (route.lan) {
    if (o.command === 'run') {
      throw new SetupError(
        `${device!.id} is a physical iPhone: \`run\` would have to print the LAN token in the flutter command, so it only works with \`test\` (or the editor). Use an iOS simulator for \`run\`.`,
      );
    }
    try {
      lanHost = await resolveLanHost(deps.lanAddress ?? (() => lanAddressForIphone()));
    } catch (e) {
      throw new SetupError((e as Error).message);
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flutter-intercept-run-'));
  fs.chmodSync(tmp, 0o700);
  let proxy: InterceptProxy | undefined;
  let simTrust: IosSimTrust | undefined;
  let entries: PreparedEntries | undefined;
  const adb = new ReverseTracker({ log });
  let evicted = 0;
  let interrupted: Signal | undefined;
  let reversedOn: string | undefined;
  let lanOpen = false;
  let lanDefinesFile: string | undefined;
  let child: ChildLike | undefined;
  let stopWaiting: (() => void) | undefined;
  let forwardTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const grace = deps.killGraceMs ?? { forward: 2000, kill: 10_000 };
  const onSignal = (sig: Signal) => {
    if (interrupted) {
      // second Ctrl-C: stop now
      log(`${sig} again: stopping flutter now`);
      child?.kill('SIGKILL');
      stopWaiting?.();
      return;
    }
    interrupted = sig;
    log(`${sig}: stopping${child ? ' flutter, then' : ''} the proxy (press Ctrl-C again to force)`);
    stopWaiting?.();
    if (child && child.exitCode === null) {
      // A terminal Ctrl-C already reached flutter (same process group); CI runners signal only us.
      forwardTimer = setTimeout(() => {
        if (child && child.exitCode === null) child.kill(sig === 'SIGHUP' ? 'SIGTERM' : sig);
        killTimer = setTimeout(() => child?.exitCode === null && child.kill('SIGKILL'), grace.kill);
      }, grace.forward);
    }
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  const onHup = () => onSignal('SIGHUP');
  deps.signals.on('SIGINT', onInt);
  deps.signals.on('SIGTERM', onTerm);
  deps.signals.on('SIGHUP', onHup);
  // The process may still end without `finally` (an uncaught error, process.exit elsewhere): best-effort, synchronous.
  const removeExitHook = deps.onExit?.(() => {
    try {
      entries?.cleanup();
    } catch {
      // best effort
    }
    if (reversedOn && proxy) adbRemoveSync(reversedOn, proxy.port);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let flutterCode: number | undefined;
  let exchanges: Exchange[] = [];
  /** CONTRACTS §27.6: only where flutter's output, or its report file, is read. */
  let runErrors: RunErrors | undefined;
  let reportFile: ReportFile | undefined;
  /** Why they weren't read, though nobody turned them off. */
  let unread: string | undefined;
  let stores: CollectionStore[] = [];
  let authCollections: LoadedCollectionSummary[] = [];
  let allRules: Rule[] = [];
  try {
    const ca = await loadOrCreateCa(tmp);
    proxy = new InterceptProxy({
      port: o.port ?? 0, host: '127.0.0.1', ca: { key: ca.key, cert: ca.cert }, maxExchanges: 20_000,
      ...(o.grpcDecryptHosts?.length ? { grpcDecryptHosts: o.grpcDecryptHosts } : {}),
    });
    proxy.on('removed', (ids: string[]) => (evicted += ids.length));
    // CONTRACTS §19.3: an iOS simulator trusts this run's CA (opt-in); a crashed run's certificate is removed by the next run.
    if (o.trustSimulator) {
      simTrust = new IosSimTrust({ caCertPem: ca.cert, log, store: jsonFileStore(defaultSimTrustStoreFile(), log) }); // REVIEW-13 #7: outside the project, symlink-safe
      const removed = await simTrust.recover().catch(() => 0);
      if (removed) log(`removed ${removed} Flutter Intercept CA certificate(s) a previous run left on a simulator`);
    }
    try {
      await proxy.start();
    } catch (e) {
      throw new SetupError(`could not start the proxy${o.port ? ` on port ${o.port}` : ''}: ${(e as Error).message}`);
    }
    const port = proxy.port;
    let proxyAddr = `${route.host}:${port}`;
    if (lanHost && device) {
      const token = (deps.newToken ?? newRunToken)();
      let bound: { host: string; port: number };
      try {
        bound = await proxy.openLan({ host: lanHost, token });
      } catch (e) {
        throw new SetupError(`physical iPhone: could not listen on ${lanHost}: ${(e as Error).message}`);
      }
      lanOpen = true;
      // REVIEW-8 #12: in GitHub Actions, have the runner mask the token (and the Basic credential) in every log line,
      // flutter's own output included (a failed build or -v can print the defines). The command lines themselves
      // are consumed by the runner, not shown.
      if (deps.env.GITHUB_ACTIONS === 'true') {
        deps.out(`::add-mask::${token}`);
        deps.out(`::add-mask::${Buffer.from(`flutter-intercept:${token}`).toString('base64')}`);
      }
      // REVIEW-9: the token-bearing define goes into a 0600 file in the run's 0700 temp dir (deleted with it)
      lanDefinesFile = newLanDefinesPath(tmp);
      await writeLanDefines(lanDefinesFile, lanDefinesContent(lanProxyAddress({ ...bound, token })));
      proxyAddr = `${bound.host}:${bound.port}`;
      proxy.on('lan-peer', (ip: string) => log(`iPhone connected from ${ip}; the LAN listener now accepts only that address`));
      log(`proxy on 127.0.0.1:${port}, device ${device.id} (${device.kind}) reaches it over the LAN at ${bound.host}:${bound.port} (token-protected, this run only)`);
      for (const n of LAN_NOTES) log(n);
      if (isVerboseFlutter(o.flutterArgs)) log('flutter -v prints dart-define values, which include this run\'s LAN token (it stops working when the run ends)');
    } else {
      log(`proxy on 127.0.0.1:${port}${device ? `, device ${device.id} (${device.kind}) reaches it at ${route.host}:${port}` : ''}`);
    }
    if (simTrust) {
      if (device?.kind !== 'ios-simulator') log('--trust-simulator applies to iOS simulators only: ignored for this device');
      else {
        const r = await simTrust.ensure(device.id, { name: device.name ?? 'iOS simulator' });
        if (r.state === 'trusted' || r.state === 'pre-existing') {
          proxy.setGrpcDecryptAll(true);
          log(`the simulator trusts this run's CA until the run ends: TLS gRPC is decrypted`);
        } else log(`could not make the simulator trust the CA: ${r.problem ?? r.state}`);
      }
    }

    let loaded;
    try {
      loaded = await loadRules({ rules: o.rules, approve: o.approveSharedRules === true, projectRoot, cwd: deps.cwd, log });
    } catch (e) {
      throw new SetupError((e as Error).message);
    }
    if (loaded.file) log(`rules: ${loaded.rules.length} from ${path.relative(deps.cwd, loaded.file) || loaded.file}`);
    for (const p of loaded.problems) log(`rules: ${p}`);
    for (const s of loaded.skipped) log(`rules: skipped (needs approval; pass --approve-shared-rules to apply): ${s}`);
    for (const s of loaded.approved) log(`rules: applied with --approve-shared-rules: ${s}`);

    // CONTRACTS §21.11 / §22.11 / §24: collections from the shared file (skipped by --no-rules) + --collection flags, after shared rules.
    let loadedCollections;
    try {
      loadedCollections = await loadCollections({
        sharedLinks: loaded.collectionLinks,
        files: o.collections,
        envFile: o.collectionEnv,
        vars: o.collectionVars,
        unmatched: o.collectionUnmatched,
        // CONTRACTS §22.11: resources remember what the app sends (off with --no-collection-store)
        ...(o.collectionStore !== false
          ? {
              store: {
                folder: loaded.file ? rulesLocation(loaded.file, projectRoot).folder : projectRoot,
                ...(o.collectionSnapshot !== undefined ? { snapshot: o.collectionSnapshot } : {}),
              },
            }
          : {}),
        // CONTRACTS §24.1 / §24.3: dynamic values & sign-in simulation
        ...(o.collectionDynamic !== undefined ? { dynamic: o.collectionDynamic } : {}),
        ...(o.collectionSeed !== undefined ? { seed: o.collectionSeed } : {}),
        ...(o.collectionAuth ? { auth: true } : {}),
        ...(o.collectionAuthTtl !== undefined ? { authTtl: o.collectionAuthTtl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        cwd: deps.cwd,
      });
    } catch (e) {
      throw new SetupError((e as Error).message);
    }
    for (const c of loadedCollections.collections) {
      log(
        `rules: collection "${c.name}" (${c.mocked} mocked${c.noExample ? `, ${c.noExample} without an example → 501` : ''}${c.unresolved.length ? `, unresolved: ${c.unresolved.join(', ')}` : ''}; unmatched: ${c.unmatched}${c.auth ? '; sign-in: on' : ''})`,
      );
    }
    for (const p of loadedCollections.problems) log(`rules: ${p}`);
    authCollections = loadedCollections.collections.filter((c) => c.auth);
    stores = loadedCollections.stores;
    // Register every handler from MockCollectionsCore (stores, sign-in gate, body examples, dynamic values).
    for (const [id, handler] of loadedCollections.handlers) proxy.setHandler(id, handler);
    for (const s of stores) {
      const names = s.resources.map((r) => r.name);
      log(`store: "${s.name}" remembers ${names.slice(0, 10).join(', ')}${names.length > 10 ? ` and ${names.length - 10} more` : ''}${s.startsFrom ? ` (starting from ${s.startsFrom})` : ''}`);
    }
    allRules = [...loaded.rules, ...loadedCollections.rules];
    if (allRules.length) proxy.setRules(allRules);

    if (o.replay) {
      let replay;
      try {
        replay = await loadReplay(o.replay, projectRoot, deps.cwd, o.replayFallback ?? 'passthrough');
      } catch (e) {
        throw new SetupError((e as Error).message);
      }
      const n = proxy.setReplay(replay.entries, { ...replay.options, name: replay.name });
      log(`replaying "${replay.name}" (${n} responses; unmatched requests: ${replay.options.fallback})`);
    }
    if (o.networkProfile) {
      proxy.setNetworkProfile(networkProfileFor(o.networkProfile));
      log(`network profile: ${o.networkProfile}`);
    }

    if (route.adbReverse && device) {
      const r = await adb.reverse(port, device.id);
      if (!r.reversed.includes(device.id)) {
        const why = r.failed.find((f) => f.serial === device!.id)?.error ?? r.skipped ?? (r.userManaged.length ? `a reverse for tcp:${port} already exists` : 'unknown error');
        throw new SetupError(`adb reverse tcp:${port} on ${device.id} failed: ${why}`);
      }
      reversedOn = device.id;
    }

    entries = await prepareEntries({ programs, projectRoot, proxyPort: port, caCertPem: ca.cert, wrap: o.command === 'test' });
    const { args: extra, dropped } = stripOwnDefines(o.flutterArgs);
    for (const d of dropped) log(`ignored ${d} (set by flutter-intercept)`);

    if (o.command === 'test') {
      for (const f of entries.files) if (!isIntegrationTestPath(projectRoot, f)) throw new SetupError(`internal: ${f} would not run as an integration test`);
      let readOutput = o.appErrors !== 'off';
      if (readOutput && deps.terminal) {
        // The terminal stays flutter's. Its output is only read where the errors were asked for and there is no other way.
        const problem = fileReporterProblem({ flutter, env: deps.env, projectRoot, args: extra });
        const asked = o.appErrors !== undefined || (o.junit !== undefined && !expectations);
        if (!problem) reportFile = new ReportFile(tmp, (chunk) => runErrors?.feed(chunk, 'stdout'));
        else if (!asked) unread = problem;
        if (!problem || !asked) readOutput = false;
      }
      const args = flutterTestArgs(
        entries.files.map((f) => path.relative(projectRoot, f)), device!.id, lanDefinesFile ? { definesFile: lanDefinesFile } : proxyAddr, entries.sha,
        [...extra, ...(reportFile?.args ?? [])], o.grpc !== false,
      );
      log(displayCommand(path.basename(flutter), args));
      if (!interrupted) {
        const errors = new RunErrors({ projectRoot, appPackages: pubspec.name ? [pubspec.name] : [], ...(deps.now ? { now: deps.now } : {}), ...(reportFile ? { events: true } : {}) });
        let passed: Promise<void> | undefined;
        flutterCode = await new Promise<number>((resolve, reject) => {
          const c = deps.spawn(flutter, args, projectRoot, readOutput);
          child = c;
          if (reportFile) {
            runErrors = errors;
            reportFile.follow();
          } else if (readOutput && c.stdout && c.stderr) {
            runErrors = errors;
            passed = passOutput(c, deps.passOn ?? process, (chunk, stream) => errors.feed(chunk, stream));
          }
          c.once('error', (e) => reject(new SetupError(`could not run ${flutter}: ${e.message}`)));
          c.once('exit', (code, signal) => resolve(code ?? (signal && signal in SIGNALS ? 128 + SIGNALS[signal as Signal] : 1)));
        });
        child = undefined;
        await passed;
        await reportFile?.rest();
        runErrors?.end();
      }
    } else {
      const shown = device ? `-d ${device.id} ` : '';
      deps.out('Run your app through the proxy with:');
      for (const e of entries.plans) {
        const cmd = ['flutter', 'run', '-t', (path.relative(deps.cwd, e.entryPath) || e.entryPath).split(path.sep).join('/'), ...(shown ? ['-d', device!.id] : []), ...extra, `--dart-define=${PROXY_DEFINE}=${proxyAddr}`, `--dart-define=${ENTRY_SHA_DEFINE}=${e.sha}`, ...grpcDefine(o.grpc !== false)];
        deps.out(`  ${displayCommand(cmd[0], cmd.slice(1))}`);
      }
      if (!device) deps.out(`(Android emulator: ${PROXY_DEFINE}=10.0.2.2:${port}; physical Android: adb reverse tcp:${port} tcp:${port})`);
      deps.out(`--dart-define=${PROXY_DEFINE}=${proxyAddr}`);
      log('waiting; press Ctrl-C to stop and write the results');
      if (!interrupted) await new Promise<void>((resolve) => (stopWaiting = resolve));
    }

    // let the last responses finish recording
    await settle(proxy, 2000);
    exchanges = proxy.getExchanges();
    // Plain-HTTP requests from the iPhone carry the token in Proxy-Authorization: never in a HAR / recording.
    if (lanOpen) exchanges = withoutProxyAuthorization(exchanges);
  } finally {
    reportFile?.stop();
    clearTimeout(forwardTimer);
    clearTimeout(killTimer);
    deps.signals.off('SIGINT', onInt);
    deps.signals.off('SIGTERM', onTerm);
    deps.signals.off('SIGHUP', onHup);
    entries?.cleanup();
    await adb.removeAll().catch(() => undefined);
    reversedOn = undefined;
    if (lanDefinesFile) await removeLanDefines(lanDefinesFile);
    if (lanOpen) await proxy?.closeLan().catch((e) => log(`closing the LAN listener: ${(e as Error).message}`));
    await proxy?.stop().catch((e) => log(`proxy stop: ${(e as Error).message}`));
    await simTrust?.releaseAll().catch((e) => log(`removing the CA from the simulator: ${(e as Error).message}`));
    fs.rmSync(tmp, { recursive: true, force: true });
    removeExitHook?.();
  }

  if (evicted) log(`${evicted} older exchange(s) were dropped from memory during the run; outputs and assertions see the rest`);
  const done = exchanges.filter((e) => FINAL.has(e.state));
  const result: CliResult = { exitCode: 0, exchanges: done.length, assertions: { passed: 0, failed: 0 }, outputs: {} };

  if (o.har) {
    const file = path.resolve(deps.cwd, o.har);
    const n = writeHarFile(file, exchanges, { redact, version: deps.version });
    result.outputs.har = file;
    log(`HAR: ${n} entries → ${file}${redact ? '' : ' (not redacted)'}`);
  }
  if (o.record) {
    try {
      const r = await writeRecording(o.record, exchanges, projectRoot, deps.cwd);
      result.outputs.record = r.path;
      log(`recording: ${r.exchanges} exchanges → ${r.path}${r.id ? ` (replay with --replay ${r.id})` : ''}`);
    } catch (e) {
      log(`recording not saved: ${(e as Error).message}`);
    }
  }
  // CONTRACTS §23.6: write a Postman v2.1 collection from the run's traffic (personal data replaced, never overwrites).
  if (o.recordCollection) {
    try {
      const throttleIds = new Set(allRules.filter((r) => r.action.kind === 'throttle').map((r) => r.id));
      const r = await writeRecordedCollection(o.recordCollection, exchanges, projectRoot, { isThrottleOnlyRule: (id) => throttleIds.has(id) });
      result.outputs.collection = r.path;
      log(`collection: ${r.endpoints} endpoint${r.endpoints === 1 ? '' : 's'}, ${r.examples} example${r.examples === 1 ? '' : 's'} → ${r.path}`);
      if (r.skipped.length) log(`collection skipped: ${r.skipped.join(', ')}`);
      if (r.removed.length) log(`collection removed: ${r.removed.join(', ')}`);
    } catch (e) {
      log(`collection not saved: ${(e as Error).message}`);
    }
  }
  let results: AssertionResult[] = [];
  if (expectations) {
    results = await evaluateExpectations(expectations, exchanges, { redact });
    result.assertions = { passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length };
  }
  if (runErrors) result.appErrors = tellErrors(runErrors.link(exchanges), exchanges, { redact, projectRoot });
  const { appErrors } = result;
  if (o.junit && (expectations || appErrors)) {
    const file = path.resolve(deps.cwd, o.junit);
    writeOutput(file, toJunitXml(results, appErrors ? { appErrors: { errors: appErrors, fail: o.appErrors === 'fail' } } : {}));
    result.outputs.junit = file;
    log(`JUnit: ${[...(expectations ? [`${results.length} assertion(s)`] : []), ...(appErrors ? [`${appErrors.length} app error(s)`] : [])].join(', ')} → ${file}`);
  }

  deps.out('');
  deps.out(trafficTable(done, { urlView: redact ? redactUrl : undefined }));
  const inFlight = exchanges.length - done.length;
  if (inFlight) deps.out(`${inFlight} request(s) were still in flight when the run ended`);
  if (expectations) deps.out(`\n${assertionsTable(results)}`);
  if (appErrors) deps.out(`\n${appErrorsText(appErrors, runErrors?.dropped)}`);
  if (unread) deps.out(`\nApp errors were not read: ${unread}. --app-errors report reads them from flutter's output (without colors).`);
  // CONTRACTS §22.11 / §24.1: the final count of each remembered resource and sign-in sessions per collection.
  const summaryLines = [...storeSummary(stores), ...authSummary(authCollections)];
  if (summaryLines.length) {
    deps.out('');
    for (const line of summaryLines) deps.out(line);
  }
  if (stores.length) {
    result.stores = stores.flatMap((s) => {
      const counts = s.counts();
      return s.resources.map((r) => {
        const c = s.changes.get(r.name);
        return { collection: s.id, resource: r.name, records: counts[r.name] ?? 0, created: c?.created ?? 0, updated: c?.updated ?? 0, deleted: c?.deleted ?? 0 };
      });
    });
  }
  if (authCollections.length) {
    result.auth = authCollections.map((c) => ({ collection: c.id, sessions: c.sessions() }));
  }

  if (interrupted && o.command === 'test') result.exitCode = 128 + SIGNALS[interrupted];
  else if (flutterCode !== undefined && flutterCode !== 0) result.exitCode = flutterCode;
  else if (result.assertions.failed || (o.appErrors === 'fail' && appErrors?.length)) result.exitCode = 1;
  deps.out(`\n${o.command === 'test' ? `flutter test exit code ${flutterCode ?? '-'}; ` : ''}flutter-intercept exit code ${result.exitCode}`);
  return result;
}

/** flutter has exited, but something it started may still hold its output open. */
const OUTPUT_GRACE_MS = 2000;

/**
 * CONTRACTS §27.6: flutter's output goes on to ours as it comes, byte for byte, and to `read`. Done when flutter has exited and all
 * of it is written (at most OUTPUT_GRACE_MS later each).
 */
async function passOutput(c: ChildLike, to: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }, read: (chunk: Buffer, stream: 'stdout' | 'stderr') => void): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    c.once('exit', () => resolve());
    c.once('error', () => resolve());
  });
  const ended = (['stdout', 'stderr'] as const).map((name) => {
    const from = c[name] as NodeJS.ReadableStream;
    from.on('data', (chunk: Buffer) => read(chunk, name));
    from.pipe(to[name], { end: false });
    return new Promise<void>((resolve) => {
      from.once('end', resolve);
      from.once('close', resolve);
      from.once('error', () => resolve()); // read no further; the exit code says how it went
    });
  });
  await exited;
  await inTime(Promise.all(ended));
  for (const name of ['stdout', 'stderr'] as const) {
    c[name]?.unpipe(to[name]);
    c[name]?.removeAllListeners('data');
    // The process may end right after the summary: what a slow reader hasn't taken yet would be lost.
    await inTime(new Promise<void>((resolve) => to[name].write('', () => resolve())));
  }
}

async function inTime(p: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, OUTPUT_GRACE_MS)))]);
  clearTimeout(timer);
}

/** `adb -s <serial> reverse --remove tcp:<port>`, synchronously (exit hook). Never throws. */
function adbRemoveSync(serial: string, port: number): void {
  try {
    const adb = locateAdb();
    if (adb) execFileSync(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port}`], { timeout: 3000, stdio: 'ignore' });
  } catch {
    // best effort
  }
}

function safeRead(p: string): string {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** Waits until no exchange is pending (or `maxMs`). */
async function settle(proxy: InterceptProxy, maxMs: number): Promise<void> {
  const until = Date.now() + maxMs;
  while (Date.now() < until && proxy.getExchanges().some((e) => !FINAL.has(e.state))) await new Promise((r) => setTimeout(r, 100));
}
