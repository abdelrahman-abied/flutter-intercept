import * as vscode from 'vscode';
import { ReverseTracker, withSoftTimeout } from '../adb';
import type { LaunchCode } from '../doctor/facts';
import { writeEntry } from '../entry/generator';
import type { LanOpening, ProxyHost } from '../proxyHost';
import { usesGrpc } from '../source/resolve';
import { LanDeps, newLanDefinesPath, prepareLan, writeLanDefines } from './lanPrepare';
import { LaunchTimer } from './launchTimer';
import { PacServer, WebPacSource } from './pacServer';
import { DebugConfig, GRPC_UNUSED_LOG, isWebDevice, MARKER_KEY, ORIGINAL_PROGRAM_KEY, rewriteDebugConfig, RewriteResult, withoutInterception } from './rewrite';

export interface InterceptEvent {
  time: number;
  hook: 'resolveDebugConfiguration' | 'resolveDebugConfigurationWithSubstitutedVariables' | 'command';
  result: 'skip' | 'rewrite' | 'error';
  mode?: string;
  reason?: string;
  /** CONTRACTS §28.1: why this launch isn't intercepted, for `skip` and `error`. */
  code?: LaunchCode;
  /** Of the launch configuration: they find the event of a session that isn't ours. */
  name?: string;
  deviceId?: string;
  program?: string;
  originalProgram?: string;
  /** Whether Dart-Code had already resolved the config when our hook ran. */
  dartCodeRanFirst?: boolean;
}

export interface PrepareDeps {
  proxyHost: ProxyHost;
  /** PEM certificate of this install's CA (created on first use; the proxy signs with its key). */
  getCaCertPem: () => Promise<string>;
  log: (msg: string) => void;
  events: InterceptEvent[];
  /** CONTRACTS §25.7: an intercepted launch was prepared (the host logs the time to its first request). */
  launched?: () => void;
  /** Max time the launch waits for adb (the reverse keeps going in the background). */
  adbBudgetMs?: number;
  reverses: ReverseTracker;
  /** LAN mode (CONTRACTS §7). All optional: without them physical iOS is not special-cased. */
  lan?: LanDeps;
  /**
   * A Flutter Web launch on the `web-server` device was not intercepted (CONTRACTS §11.3): `message` says why.
   * Called on every such launch; the host shows it once.
   */
  webServerSkipped?: (message: string) => void;
  /**
   * A Flutter Web launch on the user's own browser profile (`--user-data-dir`) was not intercepted (REVIEW-5 #10).
   * Called on every such launch; the host shows it once. Falls back to `webServerSkipped` when absent.
   */
  webUserProfileSkipped?: (message: string) => void;
  /**
   * PAC URLs for Flutter Web sessions (DIRECT fallback, CONTRACTS §14.7). Default: one lazily started loopback
   * `PacServer` per deps object, serving only the port `proxyHost.start()` last returned while it runs. A source that
   * resolves undefined (or fails) falls back to `--proxy-server` (no fallback when the proxy stops).
   */
  webPac?: WebPacSource;
  /**
   * REVIEW-9: the host's private storage folder (VS Code globalStorage). Physical-iPhone sessions then get the
   * token-bearing proxy define through a 0600 `--dart-define-from-file` there instead of on the command line. The host
   * deletes the file when the session ends / the LAN listener closes (`removeLanDefines(lanDefinesFileIn(toolArgs))`,
   * `cleanupLanDefines(dir)`) and sweeps it at startup.
   */
  lanDefinesDir?: string;
}

const defaultPac = new WeakMap<PrepareDeps, { pac: PacServer; port?: number }>();

/** The PAC source for `deps` (see `PrepareDeps.webPac`); the default one records `proxyPort` as the port it may serve. */
function pacFor(deps: PrepareDeps, proxyPort: number): WebPacSource {
  if (deps.webPac) return deps.webPac;
  let entry = defaultPac.get(deps);
  if (!entry) {
    const e: { pac: PacServer; port?: number } = {
      pac: new PacServer({ currentPort: () => (deps.proxyHost.running ? e.port : undefined), log: deps.log }),
    };
    entry = e;
    defaultPac.set(deps, e);
  }
  entry.port = proxyPort;
  return entry.pac;
}

/** PAC URL for a web launch; undefined (logged) when it can't be had → `--proxy-server`. */
async function webExtras(deps: PrepareDeps, proxyPort: number): Promise<{ webPacUrl?: string }> {
  try {
    const webPacUrl = await withSoftTimeout(pacFor(deps, proxyPort).urlFor(proxyPort), 2000);
    if (!webPacUrl) deps.log('Flutter Web: no PAC URL, using --proxy-server (no DIRECT fallback)');
    return { webPacUrl };
  } catch (e) {
    deps.log(`Flutter Web: PAC server unavailable (${(e as Error)?.message ?? e}), using --proxy-server (no DIRECT fallback)`);
    return {};
  }
}

export function readSettings(folder?: vscode.WorkspaceFolder): { enabled: boolean; port: number; webEnabled: boolean } {
  const c = vscode.workspace.getConfiguration('flutterIntercept', folder?.uri);
  return { enabled: c.get<boolean>('enabled', true), port: c.get<number>('port', 8899), webEnabled: c.get<boolean>('web.enabled', true) };
}

/**
 * Dart-Code's selected device (status bar), which it launches on when the config has no
 * deviceId (extension.js 12387 `flutter.getSelectedDeviceId`, 16288 `prepareLaunchDevice`).
 */
async function selectedDeviceId(): Promise<string | undefined> {
  try {
    const id = await withSoftTimeout(Promise.resolve(vscode.commands.executeCommand<string | undefined>('flutter.getSelectedDeviceId')), 1000);
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

function dartSettingsToolArgs(folder: vscode.WorkspaceFolder | undefined): string[] {
  const dart = vscode.workspace.getConfiguration('dart', folder?.uri);
  const list = (k: string) => {
    const v = dart.get<unknown>(k);
    return Array.isArray(v) ? v.map(String) : [];
  };
  return [...list('flutterAdditionalArgs'), ...list('flutterRunAdditionalArgs')];
}

function rewriteFor(
  folder: vscode.WorkspaceFolder | undefined,
  config: DebugConfig,
  settings: { enabled: boolean; webEnabled: boolean },
  port: number,
  selected: string | undefined,
  caCertPem: string,
  lan: { physicalIos?: boolean; lan?: LanOpening; definesFile?: string } = {},
  web: { webPacUrl?: string } = {},
): RewriteResult {
  const active = vscode.window.activeTextEditor?.document.uri;
  return rewriteDebugConfig(config, {
    enabled: settings.enabled,
    webEnabled: settings.webEnabled,
    caCertPem,
    proxyPort: port,
    selectedDeviceId: selected,
    physicalIos: lan.physicalIos,
    lan: lan.lan,
    lanDefinesFile: lan.definesFile,
    webPacUrl: web.webPacUrl,
    settingsToolArgs: dartSettingsToolArgs(folder),
    captureSource: vscode.workspace.getConfiguration('flutterIntercept', folder?.uri).get<boolean>('captureSource', true),
    grpcEnabled: vscode.workspace.getConfiguration('flutterIntercept', folder?.uri).get<boolean>('grpc.enabled', true),
    usesGrpc,
    folder: folder?.uri.fsPath,
    workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((w) => w.uri.fsPath),
    activeFile: active?.scheme === 'file' ? active.fsPath : undefined,
  });
}

/**
 * Rewrites `config` to launch our generated entry (or returns it untouched). Never throws:
 * any failure launches the app unmodified.
 */
export async function prepareLaunch(
  deps: PrepareDeps,
  folder: vscode.WorkspaceFolder | undefined,
  config: vscode.DebugConfiguration,
  hook: InterceptEvent['hook'],
): Promise<vscode.DebugConfiguration> {
  const dartCodeRanFirst = typeof config.debuggerType === 'number' && config.toolEnv !== undefined;
  const which = () => ({
    ...(typeof config.name === 'string' ? { name: config.name } : {}),
    ...(typeof config.deviceId === 'string' ? { deviceId: config.deviceId } : {}),
  });
  try {
    const timer = new LaunchTimer(); // CONTRACTS §25.7
    const settings = readSettings(folder);
    // First pass decides whether this launch is intercepted (no CA yet: nothing is written from it).
    let result = rewriteFor(folder, config, settings, settings.port, undefined, '');
    let lanFailed: { code: LaunchCode; reason: string } | undefined;
    if (result.kind === 'rewrite' || (result.kind === 'skip' && result.needsCa)) {
      timer.mark();
      // One after the other on purpose: starting the proxy loads the CA itself (so it is ready afterwards), and the
      // device is asked for last because Dart-Code may still change its selection while a first start creates the CA.
      const port = await deps.proxyHost.start();
      timer.mark('proxy');
      const caCertPem = await deps.getCaCertPem();
      timer.mark('ca');
      // Before Dart-Code (no deviceId yet) the host depends on the device Dart-Code will pick.
      const flutter = result.kind === 'rewrite' && result.debuggerType === 'Flutter';
      const askDevice = flutter && typeof config.deviceId !== 'string';
      const selected = askDevice ? await selectedDeviceId() : undefined;
      if (askDevice) timer.mark('device');
      // Physical iOS (CONTRACTS §7): LAN listener + token, or no interception when there is no LAN.
      let lanInfo: Awaited<ReturnType<typeof prepareLan>> = { physicalIos: false };
      if (flutter && !isWebDevice(selected)) {
        const sdkHint = typeof config.flutterSdkPath === 'string' ? config.flutterSdkPath : vscode.workspace.getConfiguration('dart', folder?.uri).get<string>('flutterSdkPath');
        lanInfo = await prepareLan(deps.lan, typeof config.deviceId === 'string' ? config.deviceId : selected, deps.log, sdkHint || undefined);
        timer.mark('lan');
      }
      // Flutter Web (CONTRACTS §14.7): a PAC URL with DIRECT fallback.
      const webLaunch = (result.kind === 'skip' && result.needsCa) || isWebDevice(selected);
      const web = webLaunch ? await webExtras(deps, port) : {};
      if (webLaunch) timer.mark('pac');
      const definesFile = lanInfo.lan && deps.lanDefinesDir ? newLanDefinesPath(deps.lanDefinesDir) : undefined;
      result = rewriteFor(folder, config, settings, port, selected, caCertPem, { ...lanInfo, definesFile }, web);
      if ((result.kind === 'skip' && result.noLan) || (result.kind === 'restore' && lanInfo.physicalIos && !lanInfo.lan)) {
        const message = `Flutter Intercept: ${lanInfo.problem ?? result.reason}, so this iPhone session runs without interception.`;
        deps.log(message);
        deps.lan?.unavailable?.(message);
        if (lanInfo.failed) lanFailed = { code: 'launch-failed', reason: lanInfo.problem ?? result.reason };
      }
    }
    if (result.kind === 'restore') {
      deps.events.push({ time: Date.now(), hook, result: 'skip', reason: `restored original program: ${result.reason}`, code: result.code, ...lanFailed, ...which(), program: result.config.program, dartCodeRanFirst });
      deps.log(`[${hook}] not intercepting (${result.reason}); restored original program ${result.config.program}`);
      for (const k of Object.keys(config)) if (!(k in result.config)) delete config[k];
      Object.assign(config, result.config);
      return config;
    }
    if (result.kind === 'skip') {
      deps.events.push({ time: Date.now(), hook, result: 'skip', reason: result.reason, code: result.code, ...lanFailed, ...which(), program: config.program, dartCodeRanFirst });
      deps.log(`[${hook}] not intercepting: ${result.reason}`);
      if (result.webServer) deps.webServerSkipped?.(`Flutter Intercept: ${result.reason}.`);
      if (result.webUserProfile) (deps.webUserProfileSkipped ?? deps.webServerSkipped)?.(`Flutter Intercept: ${result.reason}.`);
      return config;
    }
    if (result.kind === 'web') {
      // CONTRACTS §11.3: the program is not rewritten; Chrome/Edge get our proxy + CA pin as browser flags.
      deps.log(`[${hook}] mode=${result.mode} Flutter Web device=${result.deviceId} program ${result.config[ORIGINAL_PROGRAM_KEY]} (unchanged), browser proxy ${result.proxyHost}:${result.config[MARKER_KEY]}${result.flags.some((f) => f.includes('--proxy-pac-url=')) ? ' (PAC, DIRECT fallback)' : ''}`);
      deps.events.push({ time: Date.now(), hook, result: 'rewrite', mode: 'web', ...which(), program: result.config.program, originalProgram: result.config[ORIGINAL_PROGRAM_KEY], dartCodeRanFirst });
      // Replace, not merge: the result may have dropped keys (an earlier entry rewrite, LAN marker).
      for (const k of Object.keys(config)) if (!(k in result.config)) delete config[k];
      Object.assign(config, result.config);
      deps.log(timer.summary());
      deps.launched?.();
      return config;
    }
    if (result.kind !== 'rewrite') return config;
    await writeEntry(result.plan);
    if (result.lanDefines) await writeLanDefines(result.lanDefines.path, result.lanDefines.content);
    timer.mark('entry');
    const port = result.config.flutterInterceptPort as number;
    deps.log(
      `[${hook}] mode=${result.mode} ${result.debuggerType} device=${result.deviceId ?? '(unknown)'} program ${result.plan.program} -> ${result.plan.entryPath} ` +
        `(import ${result.plan.targetImport}, proxy ${result.proxyHost}:${port}${result.debuggerType === 'Flutter' ? ' via --dart-define' : ' (entry default)'}, sha ${result.plan.sha})`,
    );
    if (result.grpcUnused) deps.log(GRPC_UNUSED_LOG);
    deps.events.push({
      time: Date.now(),
      hook,
      result: 'rewrite',
      mode: result.mode,
      ...which(),
      program: result.config.program,
      originalProgram: result.plan.program,
      dartCodeRanFirst,
    });
    // Android physical devices (or any Android device while the device is unknown): make
    // localhost:<port> on the device reach the host. Emulators use 10.0.2.2 and need nothing.
    // Plain Dart programs run on the host VM: no device, no adb. Bounded wait, never fails the launch.
    if (result.needsAdbReverse) {
      // Device unknown: physical devices only; an emulator is repaired at session start (CONTRACTS §4b).
      await withSoftTimeout(deps.reverses.reverse(port, result.deviceId, { physicalOnly: !result.deviceId }), deps.adbBudgetMs ?? 3000);
      timer.mark('adb');
    }
    // Mutate in place as well as returning: some callers keep the original object reference.
    Object.assign(config, result.config);
    deps.log(timer.summary());
    deps.launched?.();
    return config;
  } catch (e) {
    deps.events.push({ time: Date.now(), hook, result: 'error', reason: String(e), code: 'launch-failed', ...which(), program: config.program, dartCodeRanFirst });
    deps.log(`[${hook}] error, launching unmodified: ${(e as Error)?.stack ?? e}`);
    // The other pass of this launch may have made it ours already: without its preparation it must not start with our entry.
    if (typeof config[ORIGINAL_PROGRAM_KEY] === 'string' || config[MARKER_KEY] !== undefined) {
      const plain = withoutInterception(config);
      for (const k of Object.keys(config)) if (!(k in plain)) delete config[k];
      Object.assign(config, plain);
    }
    return config;
  }
}

export class InterceptDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  constructor(private readonly deps: PrepareDeps) {}

  /**
   * Runs before variable substitution and before Dart-Code has inferred program/cwd/device, so
   * nothing is rewritten here (a `${workspaceFolder}` program is still unresolved, and a missing
   * program is filled in later by Dart-Code). The real work is in the substituted hook.
   */
  resolveDebugConfiguration(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    return config;
  }

  resolveDebugConfigurationWithSubstitutedVariables(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
  ): vscode.ProviderResult<vscode.DebugConfiguration> {
    return prepareLaunch(this.deps, folder, config, 'resolveDebugConfigurationWithSubstitutedVariables');
  }
}
