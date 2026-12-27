/**
 * CONTRACTS §6: the extension-side wrapper around `InterceptProxy` (packages/proxy).
 *
 * - Lazy: started by the debug provider on the first intercepted launch (the provider awaits
 *   `start()` because the port must be known before the entry is generated).
 * - Port: the configured port, else the next free one (up to 100 further, i.e. 8899–8999 for the
 *   default). Binds 127.0.0.1.
 * - `stop()` also removes every adb reverse we created.
 * - CA: the per-install CA from `getCa` (src/ca.ts) signs the proxy's leaf certificates; generated
 *   entries trust exactly that CA, so it must be the same object for every start.
 * - CONTRACTS §9.2/9.4: forwards `send`, the network profile and the app package names (all re-applied
 *   when the proxy restarts) and re-emits `rule-spent`. The proxy is always bundled with the host (QUALITY-1 Q4): no
 *   "older proxy build" fallbacks.
 * - CONTRACTS §11.4: forwards `record` / `update` (read-only exchanges from the app's HTTP profile) and keeps the
 *   per-session `SessionWarning`s (`setWarnings`, `warnings`, event 'warnings'); `vmHostDeps()` hands both to
 *   the VM watcher (src/vm/**).
 * - CONTRACTS §12: forwards `setReplay` (state kept for `Status.replay`), `resetSequences` and the upstream proxy
 *   (all re-applied after a restart); resolves `mock.bodyFile` (also inside sequence steps) through an injected
 *   resolver before rules reach the proxy — a rule whose file can't be read is skipped and reported as a warning.
 * - CONTRACTS §13.4: resolves `script.file` into `code` the same way (injected `setScriptFileResolver`, i.e.
 *   SharedRulesService.resolveScriptFile); `refreshBodyFiles(path)` re-reads script files too. A script rule whose
 *   file can't be read (or, for a shared rule, isn't approved with these contents) never reaches the proxy (fail
 *   closed). Both resolvers get the rule id: a shared rule's files resolve in its own workspace folder.
 *   Timings (§13.2) need nothing here.
 * - CONTRACTS §14 (v0.8.0): forwards the TLS passthrough hosts (§14.2) and the client certificates (§14.3, loaded by
 *   src/ui/clientCerts.ts — key material is held here only to re-apply it after a restart, never logged or emitted),
 *   both also as constructor options so they apply from the first connection; `applyUpstreamSettings` (§14.6) uses
 *   VS Code's `http.proxy` (user settings, injected `vscodeHttpProxy`) when `flutterIntercept.upstreamProxy` is empty,
 *   with `http.noProxy` hosts going direct (`noProxy` on the upstream config) and `upstreamProxySource` for Status.
 * - CONTRACTS §16 (v0.10.0): forwards the gRPC decrypt hosts (`flutterIntercept.grpc.decryptHosts`, normalised like the
 *   TLS passthrough list, also a constructor option) and reports the proxy's gRPC self-check (`grpcProblem`); event
 *   'grpc' after either changes. `grpcMock.messagesJson` (also in sequence steps) is encoded into `messages` through an
 *   injected encoder (`setGrpcMessageEncoder`, src/grpc/service.ts `grpcMockEncoder`) before rules reach the proxy, like
 *   `mock.bodyFile`: a rule whose messages can't be encoded is skipped and reported as a warning. §16.8: the proxy's
 *   'grpcBreaker' event becomes a `bypass` session warning (`grpc-breaker:<authority>`), cleared with
 *   `clearGrpcBreakerWarnings()` (the controller calls it when the last debug session ends) and on proxy stop.
 * - CONTRACTS §20.2 (v0.14.0): `learnedPassthrough` (the running proxy's learned `host:port`s, empty when stopped),
 *   re-emitted as 'learnedPassthrough' on the proxy's event (deduplicated), and `forgetLearnedPassthrough(key?)`.
 */
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import type { AgentView, ClientCertificate, Exchange, GrpcBreakerEvent, LearnedPassthrough, GrpcEdit, RequestEdit, ResponseEdit, GrpcProxyCodec, InterceptProxy, InterceptProxyOptions, ReplayEntry, ReplayOptions, RequestHandler, Rule, RuleAction, SendRequest, WsEdit, WsOutgoing } from '@flutter-intercept/proxy';
// PERF-1 #1: the dependency-free subpath, so activation never evaluates the proxy (and mockttp).
import { parseHostPattern } from '@flutter-intercept/proxy/hosts';
import { targetsProxy } from '@flutter-intercept/proxy/grpc-meta';
import { LEARNED_MAX } from '@flutter-intercept/proxy/learned-meta';
import type { NetworkProfile } from '@flutter-intercept/proxy/network';
import { AGENT_RULE_ID } from './agent/types';
import type { GrpcMessageEncoder } from './grpc/service';
import type { SessionWarning } from './ui/protocol';
import type { VmHostDeps } from './vm/types';

export interface ProxyHost {
  /** Starts the proxy if needed (idempotent) and resolves with the port actually listened on. */
  start(): Promise<number>;
  /** Stops the proxy and removes every adb reverse we created. */
  stop(): Promise<void>;
  readonly running: boolean;
}

/**
 * QUALITY-1 Q4: the subset of InterceptProxy the host uses (tests inject a fake with the same shape:
 * test/unit/proxy.fakes.ts). The proxy is always bundled with the host, so nothing here is optional.
 */
export type ProxyLike = Pick<
  InterceptProxy,
  | 'start' | 'stop' | 'port' | 'setRules' | 'getExchanges' | 'getExchange' | 'hasExchange' | 'asAppSent' | 'clear' | 'resume' | 'abort' | 'on'
  | 'openLan' | 'closeLan' | 'lan' | 'lanPeer'
  | 'send' | 'setNetworkProfile' | 'setAppPackages' | 'record' | 'update' | 'setWebSessionActive'
  | 'setReplay' | 'resetSequences' | 'setUpstreamProxy' | 'upstreamProxy'
  | 'setTlsPassthrough' | 'tlsPassthrough' | 'setClientCertificates'
  | 'setGrpcDecryptHosts' | 'grpcSupport' | 'setGrpcDecryptAll' | 'setGrpcCodec' | 'setHttpPinLearning' | 'setHandler'
  | 'learnedPassthrough' | 'forgetLearnedPassthrough' | 'setAutoPassthrough' | 'autoPassthrough'
  | 'sendWsMessage' | 'setCheckRule' | 'setAgentView'
>;

/** CONTRACTS §20.2: one learned passthrough host as Status / agents show it (`until` absent = until the proxy stops). */
export type LearnedPassthroughView = Omit<LearnedPassthrough, 'grpc'>;

/** The proxy caps its learned map at LEARNED_MAX entries (§20.1); never show more. */
export const MAX_LEARNED_PASSTHROUGH = LEARNED_MAX;

/** A clean copy of the proxy's learned list: well-formed entries only, live ones (until in the future). */
export function learnedPassthroughView(list: unknown, now = Date.now()): LearnedPassthroughView[] {
  if (!Array.isArray(list)) return [];
  const out: LearnedPassthroughView[] = [];
  for (const e of list) {
    if (out.length >= MAX_LEARNED_PASSTHROUGH) break;
    if (!e || typeof e !== 'object') continue;
    const { host, port, reason, until } = e as Record<string, unknown>;
    if (typeof host !== 'string' || !host || host.length > 260 || /[\s/@]/.test(host)) continue;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (reason !== 'client-certificate' && reason !== 'pinned') continue;
    const u = typeof until === 'number' && Number.isFinite(until) ? until : undefined;
    if (u !== undefined && u <= now) continue;
    out.push({ host: host.toLowerCase(), port, reason, ...(u !== undefined ? { until: u } : {}) });
  }
  return out;
}

/** REVIEW-6 #1: `host:port` of an upstream proxy URL — never user info, path or query. */
export function upstreamDisplay(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return undefined;
  }
}

/**
 * CONTRACTS §12.6: `InterceptProxyOptions.upstreamProxy`, plus (§14.6) `noProxy`: hosts that go direct instead of
 * through the upstream proxy (from VS Code's `http.noProxy`; see `normalizeNoProxy` for the accepted forms).
 */
export type UpstreamProxy = NonNullable<InterceptProxyOptions['upstreamProxy']> & { noProxy?: string[] };

/** CONTRACTS §19.3: one simulator in `Status.grpc.simulatorTrust`. */
export interface SimulatorTrustDevice {
  udid: string;
  name?: string;
  state: 'trusted' | 'pre-existing' | 'failed';
  problem?: string;
}

/** CONTRACTS §14.6: where the upstream proxy came from (`Status.upstreamProxySource`). */
export type UpstreamSource = 'flutterIntercept' | 'http.proxy';

/** CONTRACTS §14.6: VS Code's own proxy settings, from **user** settings only (never a workspace's). */
export interface VscodeHttpProxy {
  /** `http.proxy` (`http://[user:pass@]host:port`); empty / undefined = none. */
  url?: string;
  /** `http.noProxy`: hosts that go direct. */
  noProxy?: string[];
}

/** CONTRACTS §14.3: one configured client certificate as Status shows it (the host pattern; never paths or keys). */
export interface ClientCertificateStatus {
  host: string;
  problem?: string;
}

/** Bounds for the §14.2 / §14.6 host lists. */
export const MAX_HOST_PATTERNS = 200;
const HOST_GLOB = /^(\*\.)?[a-z0-9_*]([a-z0-9_*.-]{0,251}[a-z0-9_*])?$/;
const HOST_PORT = /^(?<host>[^:]+)(?::(?<port>\d{1,5}))?$/;

/**
 * CONTRACTS §14.2: the `flutterIntercept.tlsPassthrough` setting → lower-case host patterns as the proxy's own
 * `parseHostPattern` accepts them (REVIEW-8 #4: one implementation, so host and proxy never disagree; it refuses `*`,
 * `*.*`, `*.com`-like and wildcard-IP patterns), deduplicated, at most MAX_HOST_PATTERNS. A refused entry is reported
 * in `problems` and dropped on its own; the rest still apply.
 */
export function normalizeTlsPassthrough(input: unknown): { hosts: string[]; problems: string[] } {
  return normalizeHostPatterns(input, 'flutterIntercept.tlsPassthrough');
}

/** CONTRACTS §16.4: `flutterIntercept.grpc.decryptHosts`, normalised exactly like the TLS passthrough list. */
export function normalizeGrpcDecryptHosts(input: unknown): { hosts: string[]; problems: string[] } {
  return normalizeHostPatterns(input, 'flutterIntercept.grpc.decryptHosts');
}

function normalizeHostPatterns(input: unknown, setting: string): { hosts: string[]; problems: string[] } {
  const hosts: string[] = [];
  const problems: string[] = [];
  if (input === undefined || input === null) return { hosts, problems };
  if (!Array.isArray(input)) return { hosts, problems: [`${setting} must be a list of host names`] };
  for (const raw of input) {
    if (typeof raw !== 'string') {
      problems.push(`${setting}: entries must be strings`);
      continue;
    }
    const h = raw.trim().toLowerCase().replace(/\.+$/, '');
    if (!h) continue;
    let why: string | undefined = h.length > 260 ? `"${h.slice(0, 100)}…" is too long` : undefined;
    if (!why) {
      try {
        parseHostPattern(h);
      } catch (e) {
        why = (e instanceof Error ? e.message : String(e)).replace(/[\r\n]+/g, ' ').slice(0, 300);
      }
    }
    if (why) {
      problems.push(`${setting}: ${why}`);
      continue;
    }
    if (!hosts.includes(h)) hosts.push(h);
    if (hosts.length >= MAX_HOST_PATTERNS) {
      problems.push(`${setting}: only the first ${MAX_HOST_PATTERNS} hosts are used`);
      break;
    }
  }
  return { hosts, problems };
}

/**
 * CONTRACTS §14.6: VS Code's `http.noProxy` → the upstream proxy's `noProxy` list: lower-case `host`, `.suffix` /
 * `*.suffix` (the domain and its subdomains), `*` (everything), IP literals, each optionally `:port`; at most
 * MAX_HOST_PATTERNS. CIDR ranges, `<local>` and other forms are dropped — those hosts go through the proxy — and
 * (REVIEW-8 #12) listed in `dropped` so the user is told.
 */
export function splitNoProxy(input: unknown): { hosts: string[]; dropped: string[] } {
  const dropped: string[] = [];
  const hosts = normalizeNoProxyInto(input, dropped);
  return { hosts, dropped };
}

/** `splitNoProxy(input).hosts`. */
export function normalizeNoProxy(input: unknown): string[] {
  return normalizeNoProxyInto(input, []);
}

function normalizeNoProxyInto(input: unknown, dropped: string[]): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const drop = (v: string) => {
    if (dropped.length < 20 && !dropped.includes(v)) dropped.push(v.replace(/[\r\n]+/g, ' ').slice(0, 100));
  };
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(/[\s,]+/)) {
      let p = part.trim().toLowerCase();
      if (!p) continue;
      if (p === '*') {
        if (!out.includes(p)) out.push(p);
        continue;
      }
      const v6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(p);
      if (v6) {
        p = v6[2] ? `[${v6[1]}]:${v6[2]}` : `[${v6[1]}]`;
      } else {
        const m = HOST_PORT.exec(p);
        if (!m?.groups) {
          drop(part.trim());
          continue;
        }
        let host = m.groups.host;
        if (host.startsWith('.')) host = `*${host}`;
        if (host.length > 253 || !HOST_GLOB.test(host) || host.includes('..') || host.slice(1).includes('*')) {
          drop(part.trim());
          continue;
        }
        const port = m.groups.port;
        if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
          drop(part.trim());
          continue;
        }
        p = port ? `${host}:${port}` : host;
      }
      if (!out.includes(p)) out.push(p);
      if (out.length >= MAX_HOST_PATTERNS) return out;
    }
  }
  return out;
}

/**
 * CONTRACTS §14.6: the upstream proxy to use. Ours (`flutterIntercept.upstreamProxy`, user settings) wins; when it
 * is empty, VS Code's `http.proxy` (user settings) is used with its `http.noProxy` hosts going direct.
 * `http.proxyStrictSSL: false` does NOT turn certificate checks off: only `ignoreCertErrors`
 * (`flutterIntercept.upstreamProxyIgnoreCertErrors`) does. Throws (readable) when OUR setting is invalid; a VS Code
 * proxy that can't be chained (https://, socks://, malformed) gives `problem` and no proxy (direct); `problem` with a
 * `cfg` = some `http.noProxy` entries were dropped.
 */
export function resolveUpstreamProxy(
  ours: { url?: string; ignoreCertErrors?: boolean },
  vscodeProxy: VscodeHttpProxy | undefined,
): { cfg?: UpstreamProxy; source?: UpstreamSource; problem?: string } {
  const own = typeof ours.url === 'string' ? ours.url.trim() : '';
  const ignore = ours.ignoreCertErrors === true;
  if (own) return { cfg: checkUpstreamProxy({ url: own, ...(ignore ? { ignoreCertErrors: true } : {}) }), source: 'flutterIntercept' };
  const vs = typeof vscodeProxy?.url === 'string' ? vscodeProxy.url.trim() : '';
  if (!vs) return {};
  let scheme = '';
  try {
    scheme = new URL(vs).protocol;
  } catch {
    // reported below
  }
  if (scheme && scheme !== 'http:') {
    return { problem: `VS Code's http.proxy is a ${scheme.replace(/:$/, '')}:// proxy, which Flutter Intercept can't chain to: the app's traffic goes direct. Set flutterIntercept.upstreamProxy to an http:// proxy to use one.` };
  }
  try {
    const { hosts: noProxy, dropped } = splitNoProxy(vscodeProxy?.noProxy);
    const cfg = checkUpstreamProxy({ url: vs, ...(ignore ? { ignoreCertErrors: true } : {}), ...(noProxy.length ? { noProxy } : {}) });
    return {
      cfg,
      source: 'http.proxy',
      // REVIEW-8 #12: say which http.noProxy entries we can't honour (they go through the proxy)
      ...(dropped.length
        ? { problem: `VS Code's http.noProxy entries ${dropped.map((d) => `"${d}"`).join(', ')} can't be used by Flutter Intercept (CIDR ranges, <local> and patterns other than host, .domain, *.domain or IP): requests to those hosts go through the proxy.` }
        : {}),
    };
  } catch (e) {
    return { problem: `VS Code's http.proxy can't be used by Flutter Intercept (${(e as Error).message.replace(/^upstreamProxy\.url/, 'it')}): the app's traffic goes direct.` };
  }
}

/** CONTRACTS §12.4: what is being replayed (`Status.replay` + the recording id). */
export interface ReplayState {
  id?: string;
  recording: string;
  fallback: ReplayOptions['fallback'];
  entries: number;
}

/** Validates the upstream proxy setting: `http://host:port` (no path, query or credentials in the log). */
export function checkUpstreamProxy(cfg: unknown): UpstreamProxy | undefined {
  if (cfg === undefined || cfg === null) return undefined;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('upstreamProxy must be an object {url, ignoreCertErrors?}');
  const { url, ignoreCertErrors, noProxy } = cfg as Record<string, unknown>;
  if (typeof url !== 'string' || !url.trim()) throw new Error('upstreamProxy.url must be a URL such as http://127.0.0.1:8888');
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new Error('upstreamProxy.url must be a URL such as http://127.0.0.1:8888');
  }
  if (u.protocol !== 'http:') throw new Error('upstreamProxy.url must be an http:// proxy URL (HTTPS goes through it with CONNECT)');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw new Error('upstreamProxy.url must be just http://host:port');
  if (ignoreCertErrors !== undefined && typeof ignoreCertErrors !== 'boolean') throw new Error('upstreamProxy.ignoreCertErrors must be a boolean');
  if (noProxy !== undefined && !Array.isArray(noProxy)) throw new Error('upstreamProxy.noProxy must be a list of hosts');
  const bypass = normalizeNoProxy(noProxy);
  return { url: url.trim(), ...(ignoreCertErrors === true ? { ignoreCertErrors: true } : {}), ...(bypass.length ? { noProxy: bypass } : {}) };
}

/** Does this rule (or one of its sequence steps) take its mock body from a file? */
export function bodyFilesOf(rule: Rule): string[] {
  const out: string[] = [];
  const visit = (a: RuleAction | { kind: 'passthrough' }) => {
    if (a.kind === 'mock' && typeof a.bodyFile === 'string' && a.bodyFile) out.push(a.bodyFile);
    if (a.kind === 'sequence') for (const s of a.steps ?? []) visit(s.action as RuleAction);
  };
  if (rule.action) visit(rule.action);
  return out;
}

/** Reads a workspace-relative file for one rule (`ruleId`: a shared rule's file resolves in its own folder). */
export type FileResolver = (path: string, ruleId: string) => Promise<string>;

/** CONTRACTS §13.4: the script file of a `script` rule, if it has one. */
export function scriptFilesOf(rule: Rule): string[] {
  const a = rule.action as RuleAction | undefined;
  return a?.kind === 'script' && typeof a.file === 'string' && a.file ? [a.file] : [];
}

/** Every workspace file a rule reads (mock body files and script files). */
export function filesOf(rule: Rule): string[] {
  return [...bodyFilesOf(rule), ...scriptFilesOf(rule)];
}

/**
 * CONTRACTS §18.6 / REVIEW-12 #1: why a Map Remote target would send traffic back into the proxy itself (a relay loop),
 * or undefined. `ports` = the proxy's listening ports (loopback listener, configured port, LAN listener); `hosts` = extra
 * host names of its listeners (the LAN address). grpc-meta's `targetsProxy` (this machine on an own port), plus the LAN
 * address.
 */
export function mapRemoteSelfProblem(to: string, own: { ports: readonly (number | undefined)[]; hosts?: readonly (string | undefined)[] }): string | undefined {
  let u: URL;
  try {
    u = new URL(to);
  } catch {
    return undefined;
  }
  const ports = own.ports.filter((p): p is number => typeof p === 'number');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = Number(u.port) || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80);
  const self = targetsProxy(to, ports) || (ports.includes(port) && !!own.hosts?.some((h) => !!h && h.toLowerCase() === host));
  if (!self) return undefined;
  return `its target ${u.protocol}//${u.host} is Flutter Intercept's own proxy port: the requests would loop back into the proxy`;
}

/** The Map Remote targets of a rule (sequence steps included). */
function mapTargets(rule: Rule): string[] {
  const a = rule.action as RuleAction | undefined;
  if (a?.kind === 'mapRemote') return [a.to];
  if (a?.kind === 'sequence') return (a.steps ?? []).flatMap((s) => ((s.action as RuleAction).kind === 'mapRemote' ? [(s.action as { to: string }).to] : []));
  return [];
}

/** CONTRACTS §16.2: does this rule (or a sequence step) carry `grpcMock.messagesJson` the host must encode? */
export function hasGrpcJson(rule: Rule): boolean {
  const visit = (a: RuleAction | { kind: 'passthrough' } | undefined): boolean => {
    if (!a) return false;
    if (a.kind === 'grpcMock') return Array.isArray(a.messagesJson);
    if (a.kind === 'sequence') return (a.steps ?? []).some((s) => visit(s.action as RuleAction));
    return false;
  };
  return visit(rule.action);
}

/** The host has to resolve something before the proxy gets this rule (files, gRPC JSON messages). */
function needsResolve(rule: Rule): boolean {
  return filesOf(rule).length > 0 || hasGrpcJson(rule);
}

/** A `grpcMock.messagesJson` list that couldn't be encoded (reported as a gRPC problem, not a file problem). */
class GrpcEncodeError extends Error {}

/** CONTRACTS §11.4: bounds for what the VM layer may put into Status.warnings. */
export const MAX_WARNINGS_PER_SESSION = 50;
const MAX_WARNING_TEXT = 500;
const WARNING_KINDS = new Set<SessionWarning['kind']>(['background-isolate', 'native-client', 'web', 'bypass', 'other']);

const NO_PROFILE: NetworkProfile = { kind: 'none' };

/** An open LAN listener. `token` is a secret: never log it or show it. */
export interface LanOpening {
  host: string;
  port: number;
  token: string;
}

/** 32 random bytes, base64url (CONTRACTS §7). */
export function newLanToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export type ProxyFactory = (opts: InterceptProxyOptions) => ProxyLike;

export const PORT_FALLBACK_SPAN = 100;

function isAddrInUse(e: unknown): boolean {
  const any = e as { code?: string; message?: string };
  return any?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(String(any?.message ?? e));
}

export interface InterceptProxyHostOptions {
  getPort: () => number;
  factory: ProxyFactory;
  /** This install's CA (PEM key + cert). Without it the proxy would use an in-memory CA the entries do not trust. */
  getCa?: () => Promise<{ key: string; cert: string }>;
  /** Called by stop(): remove our adb reverses. */
  onStop?: () => Promise<unknown>;
  log?: (msg: string) => void;
  host?: string;
  /**
   * When the configured port changed since the proxy started, `start()` restarts it on the new
   * port if this returns true (the extension passes "no intercepted session is running").
   */
  canRestart?: () => boolean;
  /**
   * LAN mode: true while no physical-iOS session launched with the current token is alive. Only
   * then may the listener move to another address or the token rotate: a running app keeps the
   * token it was built with (hot restart doesn't change dart-defines), and with a stale token
   * dart:io plain-http requests get the 407 as their response instead of falling back DIRECT.
   */
  canReopenLan?: () => boolean;
  /** A new token had to be issued while an iPhone session is alive: the user must relaunch it. */
  onLanTokenRotatedWhileLive?: () => void;
  /** CONTRACTS §9.2 `rewriteLocalhost` (setting `flutterIntercept.rewriteLocalhost`), read at each proxy start. */
  rewriteLocalhost?: () => boolean;
  /**
   * CONTRACTS §14.6: VS Code's `http.proxy` / `http.noProxy` from USER settings only (`inspect().globalValue`), read by
   * `applyUpstreamSettings`. Absent = VS Code's proxy is never used.
   */
  vscodeHttpProxy?: () => VscodeHttpProxy | undefined;
}

/**
 * Events: 'exchange' (Exchange), 'removed' (string[]), 'state' (running: boolean),
 * 'lan' ({host, port} | undefined — never the token), 'rule-spent' (ruleId, reason), 'rule-hit' (ruleId, used),
 * 'warnings' (SessionWarning[], the full current list — after every change), 'replay' (ReplayState | undefined),
 * 'upstream' ({display, ignoreCertErrors} | undefined), 'tlsPassthrough' (string[]), 'clientCertificates'
 * (ClientCertificateStatus[] — never key material), 'grpc' ({decryptHosts, problem?} — CONTRACTS §16),
 * 'learnedPassthrough' (LearnedPassthroughView[] — CONTRACTS §20.2), 'autoPassthrough' (boolean — CONTRACTS §20.7).
 * Rules, the network profile and the app package names are kept here so they survive restarts and
 * apply from the first request.
 */
export class InterceptProxyHost extends EventEmitter implements ProxyHost {
  private proxy?: ProxyLike;
  private starting?: Promise<number>;
  private rules: Rule[] = [];
  private profile: NetworkProfile = NO_PROFILE;
  private appPackages: string[] = [];
  /** The configured port the running proxy was started for. */
  private configuredAtStart?: number;
  private lanState?: LanOpening;
  /** Token of the most recent opening, kept after closeLan so live sessions' apps stay valid. */
  private lastLanToken?: string;
  private lastLanPeer?: string;
  /** The token was dropped on purpose (network change): issuing a new one is expected, not a surprise. */
  private lanTokenForgotten = false;
  private lanBusy: Promise<unknown> = Promise.resolve();
  /** CONTRACTS §11.4: warnings per debug session id (insertion order kept). */
  private readonly sessionWarnings = new Map<string, SessionWarning[]>();
  private webSessionActive = false;
  // CONTRACTS §12
  /** What the proxy actually got: `rules` with file-backed bodies resolved (rules whose file failed are left out). */
  private proxyRules: Rule[] = [];
  /** CONTRACTS §21.5: rules built from linked collections, after the user's rules; never in `getRules()`. */
  private collectionRules: Rule[] = [];
  private rulesGen = 0;
  private rulesApplied: Promise<void> = Promise.resolve();
  private bodyResolver?: FileResolver;
  private scriptResolver?: FileResolver;
  private bodyWarnings: SessionWarning[] = [];
  private replayState?: ReplayState & { list: ReplayEntry[]; opts: ReplayOptions };
  private upstream?: UpstreamProxy;
  private upstreamSource?: UpstreamSource;
  // CONTRACTS §14
  private tlsHosts: string[] = [];
  private tlsSettingProblems: string[] = [];
  private setConfigWarningLater?: string;
  /** Loaded certificates (key material: re-applied after a restart, never logged or emitted). */
  private clientCerts: ClientCertificate[] = [];
  private clientCertStatus: ClientCertificateStatus[] = [];
  /** REVIEW-8 #4 / #12: setting problems shown in Status.warnings (`upstream`, `tlsPassthrough`). */
  private configWarnings = new Map<string, SessionWarning>();
  // CONTRACTS §16
  private grpcHosts: string[] = [];
  private grpcSettingProblems: string[] = [];
  private grpcCheck?: { ok: boolean; problem?: string };
  private grpcEncoder?: GrpcMessageEncoder;
  private grpcCodec?: GrpcProxyCodec;
  /** CONTRACTS §22.1: request handlers by id (stateful mocks), re-applied to every new proxy. */
  private readonly handlers = new Map<string, RequestHandler>();
  /** CONTRACTS §27.4: re-applied to every new proxy. */
  private agentView?: AgentView;
  // CONTRACTS §19.3
  private decryptAll = false;
  private httpPinLearning = true;
  /** CONTRACTS §20.7: `flutterIntercept.autoPassthrough` (kept across restarts). */
  private autoPass = true;
  private simDevices: SimulatorTrustDevice[] = [];
  /** §16.8 breaker warnings by authority (insertion order kept). */
  private readonly breakerWarnings = new Map<string, SessionWarning>();
  // CONTRACTS §20.2: the learned list last emitted (JSON), so repeated proxy events don't re-broadcast.
  private learnedSent = '[]';

  constructor(private readonly opts: InterceptProxyHostOptions) {
    super();
  }

  get running(): boolean {
    return !!this.proxy;
  }

  get port(): number | undefined {
    return this.proxy?.port;
  }

  start(): Promise<number> {
    if (this.proxy && this.configuredAtStart !== this.opts.getPort() && (this.opts.canRestart?.() ?? false) && !this.starting) {
      this.opts.log?.(`flutterIntercept.port changed ${this.configuredAtStart} -> ${this.opts.getPort()}: restarting the proxy`);
      this.starting = this.stopNow()
        .then(() => this.doStart())
        .finally(() => {
          this.starting = undefined;
        });
      return this.starting;
    }
    if (this.proxy) return Promise.resolve(this.proxy.port);
    if (!this.starting) {
      this.starting = this.doStart().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private async doStart(): Promise<number> {
    const first = this.opts.getPort();
    this.configuredAtStart = first;
    const last = Math.min(first + PORT_FALLBACK_SPAN, 65535);
    let lastError: unknown;
    const ca = this.opts.getCa ? await this.opts.getCa() : undefined;
    for (let port = first; port <= last; port++) {
      const rewrite = this.opts.rewriteLocalhost?.();
      const proxy = this.opts.factory({
        port,
        host: this.opts.host ?? '127.0.0.1',
        ...(ca ? { ca } : {}),
        ...(rewrite !== undefined ? { rewriteLocalhost: rewrite } : {}),
        ...(this.upstream ? { upstreamProxy: this.upstream } : {}),
        ...(this.tlsHosts.length ? { tlsPassthrough: [...this.tlsHosts] } : {}),
        ...(this.clientCerts.length ? { clientCertificates: [...this.clientCerts] } : {}),
        ...(this.grpcHosts.length ? { grpcDecryptHosts: [...this.grpcHosts] } : {}),
        ...(this.decryptAll ? { grpcDecryptAll: true } : {}),
        ...(!this.autoPass ? { autoPassthrough: false } : {}),
      });
      try {
        await proxy.start();
      } catch (e) {
        lastError = e;
        if (isAddrInUse(e)) continue;
        throw e;
      }
      if (this.agentView) proxy.setAgentView(this.agentView);
      proxy.setRules(this.proxyRules);
      if (this.upstream) {
        try {
          proxy.setUpstreamProxy(this.upstream);
        } catch (e) {
          // e.g. it points at this proxy: report it, go direct, never fail the start over it
          this.opts.log?.(`upstream proxy not used: ${e instanceof Error ? e.message : String(e)}`);
          try {
            proxy.setUpstreamProxy(undefined);
          } catch {
            // nothing more to do
          }
        }
      }
      if (this.tlsHosts.length) {
        const problems = this.applyTlsPassthrough(proxy);
        if (problems.length || this.tlsSettingProblems.length) this.setConfigWarningLater = [...this.tlsSettingProblems, ...problems].join(' ');
      }
      let grpcLater: string | undefined;
      if (this.grpcHosts.length) {
        const problems = this.applyGrpcDecryptHosts(proxy);
        if (problems.length || this.grpcSettingProblems.length) grpcLater = [...this.grpcSettingProblems, ...problems].join(' ');
      }
      this.grpcCheck = this.readGrpcSupport(proxy);
      if (this.decryptAll) this.applyGrpcDecryptAll(proxy);
      if (!this.httpPinLearning) this.applyHttpPinLearning(proxy);
      if (!this.autoPass) this.applyAutoPassthrough(proxy);
      if (this.grpcCodec) this.applyGrpcCodec(proxy);
      for (const [id, fn] of this.handlers) this.applyHandler(proxy, id, fn);
      if (this.clientCerts.length) this.applyClientCertificates(proxy);
      // REVIEW-12 #1: the port is known now — re-check Map Remote targets against it
      const recheck = this.rules.some((r) => mapTargets(r).length > 0);
      this.applyReplay(proxy);
      if (this.profile.kind !== 'none') this.applyProfile(proxy); // a new proxy starts with none
      if (this.appPackages.length) proxy.setAppPackages(this.appPackages);
      if (this.webSessionActive) proxy.setWebSessionActive(true);
      proxy.on('exchange', (e) => this.emit('exchange', e));
      proxy.on('removed', (ids) => this.emit('removed', ids));
      proxy.on('rule-spent', (ruleId, reason) => this.emit('rule-spent', ruleId, reason));
      proxy.on('rule-hit', (ruleId, used) => this.emit('rule-hit', ruleId, used));
      proxy.on('grpcBreaker', (info: GrpcBreakerEvent) => this.onGrpcBreaker(info));
      proxy.on('learnedPassthrough', () => {
        if (this.proxy === proxy) this.emitLearnedPassthrough();
      });
      this.proxy = proxy;
      if (this.setConfigWarningLater !== undefined) {
        this.setConfigWarning('tlsPassthrough', this.setConfigWarningLater || undefined);
        this.setConfigWarningLater = undefined;
      }
      if (grpcLater !== undefined) this.setConfigWarning('grpcDecryptHosts', grpcLater || undefined);
      this.emit('grpc', this.grpcInfo);
      if (recheck) this.applyRules();
      this.opts.log?.(`proxy listening on ${this.opts.host ?? '127.0.0.1'}:${proxy.port}${port !== first ? ` (port ${first} busy)` : ''}`);
      this.emit('state', true);
      return proxy.port;
    }
    throw new Error(`no free proxy port in ${first}-${last}: ${String(lastError)}`);
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    await this.stopNow();
  }

  private async stopNow(): Promise<void> {
    const proxy = this.proxy;
    if (this.lanState) {
      this.lanState = undefined;
      await proxy?.closeLan().catch(() => undefined);
      this.emit('lan', undefined);
    }
    this.proxy = undefined;
    this.clearGrpcBreakerWarnings();
    this.emitLearnedPassthrough(); // the learned map belongs to the proxy instance
    try {
      if (proxy) {
        await proxy.stop();
        this.opts.log?.('proxy stopped');
        this.emit('state', false);
      }
    } finally {
      await this.opts.onStop?.().catch(() => undefined);
    }
  }

  /** Host/port of the open LAN listener and the pinned peer, if any (never the token). */
  get lan(): { host: string; port: number; peer?: string } | undefined {
    if (!this.lanState) return undefined;
    const peer = this.proxy?.lanPeer;
    return { host: this.lanState.host, port: this.lanState.port, ...(peer ? { peer } : {}) };
  }

  /** Emits 'lan' (and logs) when the proxy pinned the LAN listener to a device. Cheap; call periodically. */
  refreshLanPeer(): void {
    const peer = this.lanState ? this.proxy?.lanPeer : undefined;
    if (peer === this.lastLanPeer) return;
    this.lastLanPeer = peer;
    if (peer) this.opts.log?.(`LAN locked to ${peer}`);
    this.emit('lan', this.lan);
  }

  /**
   * Opens (or reuses) the LAN listener on `host` with a fresh token per opening (CONTRACTS §7).
   * Starts the proxy if needed. Serialised: concurrent launches share one opening.
   */
  openLan(host: string): Promise<LanOpening> {
    const run = this.lanBusy.then(async () => {
      await this.start();
      const proxy = this.proxy;
      if (!proxy) throw new Error('proxy is not running');
      if (this.lanState) {
        if (this.lanState.host === host) return this.lanState;
        if (!(this.opts.canReopenLan?.() ?? false)) {
          this.opts.log?.(`LAN address changed to ${host}, but a physical-iOS session still uses ${this.lanState.host}: keeping it`);
          return this.lanState;
        }
        await this.closeLanNow();
      }
      // Keep the token stable while any session launched with it may be alive; rotate only when none is.
      const sessionsLive = !(this.opts.canReopenLan?.() ?? true);
      const token = sessionsLive && this.lastLanToken ? this.lastLanToken : newLanToken();
      if (sessionsLive && this.lastLanToken !== undefined && token !== this.lastLanToken && !this.lanTokenForgotten) this.opts.onLanTokenRotatedWhileLive?.();
      this.lastLanToken = token;
      this.lanTokenForgotten = false;
      const bound = await proxy.openLan({ host, token });
      this.lanState = { host: bound.host, port: bound.port, token };
      if (this.rules.some((r) => mapTargets(r).length > 0)) this.applyRules(); // REVIEW-12 #1: the LAN listener is ours too
      this.opts.log?.(`LAN listener open on ${bound.host}:${bound.port} (token-protected)`);
      this.emit('lan', this.lan);
      return this.lanState;
    });
    this.lanBusy = run.catch(() => undefined);
    return run;
  }

  /**
   * Closes the LAN listener. `forgetToken` (network changed): the next opening gets a new token
   * even if an iPhone session is still alive — the old one may have been exposed on the old network,
   * and the proxy pins a token to the first peer, which will differ there.
   */
  closeLan(opts: { forgetToken?: boolean } = {}): Promise<void> {
    if (opts.forgetToken) {
      this.lastLanToken = undefined;
      this.lanTokenForgotten = true;
    }
    const run = this.lanBusy.then(() => this.closeLanNow());
    this.lanBusy = run.catch(() => undefined);
    return run;
  }

  private async closeLanNow(): Promise<void> {
    if (!this.lanState) return;
    this.lanState = undefined;
    this.lastLanPeer = undefined;
    try {
      await this.proxy?.closeLan();
      this.opts.log?.('LAN listener closed');
    } finally {
      this.emit('lan', undefined);
    }
  }

  /**
   * The rules as authored (what `getRules` returns, persisted and shown). The proxy gets them with every
   * `mock.bodyFile` resolved into `body` (CONTRACTS §12.2): synchronously when no rule uses a file, otherwise once
   * the files are read (`rulesReady()`); a rule whose file can't be read is left out and reported in `warnings`.
   */
  setRules(rules: Rule[]): void {
    this.rules = rules;
    this.applyRules();
  }

  /**
   * CONTRACTS §21.5: the rules of the enabled collections. The proxy gets them after the shared and personal rules
   * (first match wins, so the user's own rules override a collection); they are not part of `getRules()`.
   */
  setCollectionRules(rules: Rule[]): void {
    this.collectionRules = rules;
    this.applyRules();
  }

  /** Resolves when the latest `setRules` / body-file refresh reached the proxy. */
  rulesReady(): Promise<void> {
    return this.rulesApplied;
  }

  /** CONTRACTS §12.2: reads a workspace-relative body file (SharedRulesService.resolveBodyFile(path, ruleId)). */
  setBodyFileResolver(resolve: FileResolver | undefined): void {
    this.bodyResolver = resolve;
    if (this.rules.some((r) => bodyFilesOf(r).length)) this.applyRules();
  }

  /** CONTRACTS §13.4: reads a workspace-relative script file (SharedRulesService.resolveScriptFile(path, ruleId)). */
  setScriptFileResolver(resolve: FileResolver | undefined): void {
    this.scriptResolver = resolve;
    if (this.rules.some((r) => scriptFilesOf(r).length)) this.applyRules();
  }

  /** A body or script file changed (or every one, without `path`): re-reads the rules that use it. */
  refreshBodyFiles(path?: string): void {
    if (this.rules.some((r) => (path === undefined ? filesOf(r).length > 0 : filesOf(r).includes(path)))) this.applyRules();
  }

  /**
   * CONTRACTS §16.2: encodes `grpcMock.messagesJson` into `messages` (src/grpc/service.ts `grpcMockEncoder`). Undefined =
   * gRPC JSON messages can't be encoded (those rules are skipped and reported). Re-applies the rules that use it.
   */
  setGrpcMessageEncoder(encode: GrpcMessageEncoder | undefined): void {
    this.grpcEncoder = encode;
    this.refreshGrpcMocks();
  }

  /** The gRPC schema changed: re-encodes the rules with `grpcMock.messagesJson` and re-applies the codec. */
  refreshGrpcMocks(): void {
    if (this.grpcCodec && this.proxy) this.applyGrpcCodec(this.proxy);
    if (this.rules.some(hasGrpcJson)) this.applyRules();
  }

  /**
   * CONTRACTS §17.3: the codec the proxy uses for gRPC mutate rules (src/grpc/service.ts `grpcProxyCodec`, backed by the
   * schema service). Kept and re-applied after a restart and on `refreshGrpcMocks`; undefined removes it.
   */
  setGrpcCodec(codec: GrpcProxyCodec | undefined): void {
    this.grpcCodec = codec;
    if (this.proxy) this.applyGrpcCodec(this.proxy);
  }

  /**
   * CONTRACTS §22.1: registers (fn) or removes (undefined) the function a `handler` rule with this id calls. Kept and
   * re-applied after a restart (the proxy clears its own on stop).
   */
  setHandler(id: string, fn: RequestHandler | undefined): void {
    if (fn) this.handlers.set(id, fn);
    else this.handlers.delete(id);
    if (this.proxy) this.applyHandler(this.proxy, id, fn);
  }

  /** CONTRACTS §27.4: what the rules of agents are compared with. Kept across restarts. */
  setAgentView(view: AgentView | undefined): void {
    this.agentView = view;
    this.proxy?.setAgentView(view);
  }

  private applyHandler(proxy: ProxyLike, id: string, fn: RequestHandler | undefined): void {
    try {
      proxy.setHandler(id, fn);
    } catch (e) {
      this.opts.log?.(`handler ${id} not applied: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private applyGrpcCodec(proxy: ProxyLike): void {
    try {
      proxy.setGrpcCodec(this.grpcCodec);
    } catch (e) {
      this.opts.log?.(`gRPC codec not applied: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The proxy's own listening ports and LAN address (Map Remote loop check). */
  get ownListeners(): { ports: number[]; hosts: string[] } {
    const ports = [this.proxy?.port, this.opts.getPort(), this.lanState?.port, this.proxy?.lan?.port].filter((p): p is number => typeof p === 'number' && p > 0);
    const hosts = [this.lanState?.host, this.proxy?.lan?.host].filter((h): h is string => typeof h === 'string' && !!h);
    return { ports: [...new Set(ports)], hosts: [...new Set(hosts)] };
  }

  /** REVIEW-12 #1: rules whose Map Remote target is this proxy are never applied (whatever their source). */
  private dropSelfMaps(rules: Rule[]): { kept: Rule[]; problems: SessionWarning[] } {
    if (!rules.some((r) => mapTargets(r).length)) return { kept: rules, problems: [] };
    const own = this.ownListeners;
    const kept: Rule[] = [];
    const problems: SessionWarning[] = [];
    for (const r of rules) {
      const why = mapTargets(r)
        .map((to) => mapRemoteSelfProblem(to, own))
        .find(Boolean);
      if (!why) {
        kept.push(r);
        continue;
      }
      problems.push({ id: `selfMap:${r.id}`, kind: 'other', text: `Rule "${(r.name?.trim() || r.id).slice(0, 200)}" is skipped: ${why}.`.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT) });
      this.opts.log?.(`rule ${r.id} skipped: ${why}`);
    }
    return { kept, problems };
  }

  private applyRules(): void {
    const gen = ++this.rulesGen;
    const { kept, problems: selfProblems } = this.dropSelfMaps(this.rules);
    // CONTRACTS §27.4: told by the id, so no edit in the panel and no restart loses it
    const rules = kept.map((r) => (r.id.startsWith(AGENT_RULE_ID) ? { ...r, byAgent: true as const } : r));
    if (!rules.some(needsResolve)) {
      this.proxyRules = [...rules, ...this.collectionRules];
      this.proxy?.setRules(this.proxyRules);
      this.setBodyWarnings(selfProblems);
      this.rulesApplied = Promise.resolve();
      return;
    }
    this.rulesApplied = this.resolveBodies(rules).then(
      ({ resolved, problems }) => {
        if (gen !== this.rulesGen) return;
        this.proxyRules = [...resolved, ...this.collectionRules];
        this.proxy?.setRules(this.proxyRules);
        this.setBodyWarnings([...selfProblems, ...problems]);
      },
      (e: unknown) => this.opts.log?.(`applying rules failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  private async resolveBodies(rules: Rule[]): Promise<{ resolved: Rule[]; problems: SessionWarning[] }> {
    // Cached per rule + path: the same path may resolve differently per rule (a shared rule's own folder, approval).
    const cache = new Map<string, Promise<string>>();
    const read = (p: string, ruleId: string): Promise<string> => {
      if (!this.bodyResolver) return Promise.reject(new Error('file-backed mock bodies are not available'));
      const key = `${ruleId}\0${p}`;
      let r = cache.get(key);
      if (!r) cache.set(key, (r = this.bodyResolver(p, ruleId)));
      return r;
    };
    const readScript = (p: string, ruleId: string): Promise<string> =>
      this.scriptResolver ? this.scriptResolver(p, ruleId) : Promise.reject(new Error('script files are not available'));
    const resolveAction = async (a: RuleAction, ruleId: string, matchUrl: string): Promise<RuleAction> => {
      if (a.kind === 'grpcMock' && Array.isArray(a.messagesJson)) {
        const { messagesJson, ...rest } = a;
        if (!this.grpcEncoder) throw new GrpcEncodeError('gRPC JSON messages need the protobuf schema, which is not available');
        let messages: string[];
        try {
          messages = this.grpcEncoder(matchUrl, messagesJson);
        } catch (e) {
          throw new GrpcEncodeError(e instanceof Error ? e.message : String(e));
        }
        return { ...rest, messages };
      }
      if (a.kind === 'script' && a.file) {
        const code = await readScript(a.file, ruleId);
        if (typeof code !== 'string') throw new Error(`script file ${a.file} is not text`);
        return { ...a, code };
      }
      if (a.kind === 'mock' && a.bodyFile) {
        const { bodyFile, ...rest } = a;
        const text = await read(bodyFile, ruleId);
        if (typeof text !== 'string') throw new Error(`body file ${bodyFile} is not text`);
        return { ...rest, body: text };
      }
      if (a.kind === 'sequence') {
        const steps = await Promise.all(
          a.steps.map(async (s) =>
            (s.action.kind === 'mock' && s.action.bodyFile) || (s.action.kind === 'grpcMock' && Array.isArray(s.action.messagesJson))
              ? { ...s, action: (await resolveAction(s.action, ruleId, matchUrl)) as typeof s.action }
              : s,
          ),
        );
        return { ...a, steps };
      }
      return a;
    };
    const resolved: Rule[] = [];
    const problems: SessionWarning[] = [];
    for (const rule of rules) {
      if (!needsResolve(rule)) {
        resolved.push(rule);
        continue;
      }
      try {
        resolved.push({ ...rule, action: await resolveAction(rule.action, rule.id, rule.match?.url ?? '') });
      } catch (e) {
        const label = rule.name?.trim() || rule.id;
        const why = e instanceof Error ? e.message : String(e);
        if (e instanceof GrpcEncodeError) {
          problems.push({
            id: `grpcMock:${rule.id}`,
            kind: 'other',
            text: `Rule "${label}" is skipped: its gRPC messages can't be encoded (${why}).`.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT),
          });
          this.opts.log?.(`rule ${rule.id} skipped: gRPC messages: ${why}`);
          continue;
        }
        const script = scriptFilesOf(rule).length > 0;
        problems.push({
          id: `${script ? 'scriptFile' : 'bodyFile'}:${rule.id}`,
          kind: 'other',
          text: `Rule "${label}" is skipped: its ${script ? 'script' : 'mock body'} file can't be used (${why}).`.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT),
        });
        this.opts.log?.(`rule ${rule.id} skipped: ${script ? 'script' : 'body'} file: ${why}`);
      }
    }
    return { resolved, problems };
  }

  private setBodyWarnings(list: SessionWarning[]): void {
    if (JSON.stringify(list) === JSON.stringify(this.bodyWarnings)) return;
    const before = JSON.stringify(this.warnings);
    this.bodyWarnings = list.slice(0, MAX_WARNINGS_PER_SESSION);
    const after = this.warnings;
    if (JSON.stringify(after) !== before) this.emit('warnings', after);
  }

  // ------------------------------------------------------------------ CONTRACTS §12.4 replay, §12.3, §12.6

  /** What is being replayed, if anything (never the entries). */
  get replay(): ReplayState | undefined {
    const r = this.replayState;
    return r ? { ...(r.id !== undefined ? { id: r.id } : {}), recording: r.recording, fallback: r.fallback, entries: r.entries } : undefined;
  }

  /**
   * Starts (entries) or stops (undefined) answering requests from a recording; kept and re-applied when the proxy
   * restarts. Throws when the running proxy build can't replay. Emits 'replay' with the new state.
   */
  setReplay(entries: ReplayEntry[] | undefined, opts: ReplayOptions = { fallback: 'passthrough' }, meta: { id?: string; name: string } = { name: 'recording' }): void {
    if (!entries) {
      const had = !!this.replayState;
      this.replayState = undefined;
      this.proxy?.setReplay(undefined, { fallback: 'passthrough' });
      if (had) this.emit('replay', undefined);
      return;
    }
    const fallback = opts.fallback === 'fail' ? 'fail' : 'passthrough';
    this.replayState = {
      ...(meta.id !== undefined ? { id: meta.id } : {}),
      recording: meta.name,
      fallback,
      entries: entries.length,
      list: entries,
      opts: { fallback, ...(opts.matchTemplates !== undefined ? { matchTemplates: opts.matchTemplates } : {}) },
    };
    if (this.proxy) this.applyReplay(this.proxy);
    this.emit('replay', this.replay);
  }

  private applyReplay(proxy: ProxyLike): void {
    const r = this.replayState;
    if (!r) return;
    proxy.setReplay(r.list, { ...r.opts, name: r.recording });
  }

  /** CONTRACTS §12.3: restart every sequence rule at its first step. */
  resetSequences(): void {
    this.proxy?.resetSequences();
  }

  /**
   * CONTRACTS §12.6: chain pass-through traffic to another proxy (undefined = direct). Kept across restarts.
   * `source` (§14.6, default `flutterIntercept`) is what Status shows as `upstreamProxySource`.
   */
  setUpstreamProxy(cfg: UpstreamProxy | undefined, source: UpstreamSource = 'flutterIntercept'): void {
    const next = checkUpstreamProxy(cfg);
    const nextSource = next ? source : undefined;
    if (JSON.stringify(next) === JSON.stringify(this.upstream)) {
      if (nextSource !== this.upstreamSource) {
        this.upstreamSource = nextSource;
        this.emit('upstream', this.upstreamProxyInfo);
      }
      return;
    }
    this.upstream = next;
    this.upstreamSource = nextSource;
    const proxy = this.proxy;
    proxy?.setUpstreamProxy(next);
    this.emit('upstream', this.upstreamProxyInfo);
  }

  get upstreamProxy(): UpstreamProxy | undefined {
    return this.upstream;
  }

  /**
   * CONTRACTS §14.6: applies the user's upstream settings — ours if set, else VS Code's `http.proxy` (via the injected
   * `vscodeHttpProxy`, user settings only) with `http.noProxy` hosts direct. Throws (readable) when OUR setting is
   * invalid (nothing changes then); a VS Code proxy that can't be used is returned as `problem` (traffic goes direct).
   * Call it at activation and whenever `flutterIntercept.upstreamProxy*`, `http.proxy` or `http.noProxy` change.
   */
  applyUpstreamSettings(ours: { url?: string; ignoreCertErrors?: boolean }): { source?: UpstreamSource; problem?: string } {
    let vs: VscodeHttpProxy | undefined;
    try {
      vs = this.opts.vscodeHttpProxy?.();
    } catch {
      vs = undefined;
    }
    const r = resolveUpstreamProxy(ours, vs);
    this.setUpstreamProxy(r.cfg, r.source);
    if (r.problem) this.opts.log?.(r.problem);
    this.setConfigWarning('upstream', r.problem);
    return { ...(r.source ? { source: r.source } : {}), ...(r.problem ? { problem: r.problem } : {}) };
  }

  /** CONTRACTS §14.6: `Status.upstreamProxySource` (undefined when traffic goes direct). */
  get upstreamProxySource(): UpstreamSource | undefined {
    return this.upstream ? (this.upstreamSource ?? 'flutterIntercept') : undefined;
  }

  // ------------------------------------------------------------------ CONTRACTS §14.2 / §14.3

  /**
   * CONTRACTS §14.2: hosts whose TLS is passed through undecrypted (normalised with `normalizeTlsPassthrough`; the
   * problems are returned and logged). Kept across restarts. Emits 'tlsPassthrough' when the list changed.
   */
  setTlsPassthrough(input: unknown): { hosts: string[]; problems: string[] } {
    const r = normalizeTlsPassthrough(input);
    for (const p of r.problems) this.opts.log?.(p);
    this.tlsSettingProblems = r.problems;
    const before = JSON.stringify(this.tlsPassthrough);
    this.tlsHosts = r.hosts;
    const proxyProblems = this.proxy ? this.applyTlsPassthrough(this.proxy) : [];
    const problems = [...r.problems, ...proxyProblems];
    this.setConfigWarning('tlsPassthrough', problems.length ? problems.join(' ') : undefined);
    if (JSON.stringify(this.tlsPassthrough) !== before) this.emit('tlsPassthrough', this.tlsPassthrough);
    return { hosts: this.tlsPassthrough, problems };
  }

  /**
   * `Status.tlsPassthrough`: the hosts actually in effect (REVIEW-8 #4) — what the running proxy reports, else what
   * applies when it starts. A copy.
   */
  get tlsPassthrough(): string[] {
    const live = this.proxy?.tlsPassthrough;
    return [...(Array.isArray(live) ? live : this.tlsHosts)];
  }

  /** Applies the list; returns the proxy's problems (patterns it dropped or refused). */
  private applyTlsPassthrough(proxy: ProxyLike): string[] {
    try {
      const r = proxy.setTlsPassthrough([...this.tlsHosts]);
      const problems = r && Array.isArray(r.problems) ? r.problems.map((p) => `flutterIntercept.tlsPassthrough: ${String(p).slice(0, 300)}`) : [];
      for (const p of problems) this.opts.log?.(p);
      return problems;
    } catch (e) {
      const msg = `TLS passthrough not applied (the previous list stays in effect): ${e instanceof Error ? e.message : String(e)}`;
      this.opts.log?.(msg);
      return [msg];
    }
  }

  // ------------------------------------------------------------------ CONTRACTS §16 (gRPC)

  /**
   * CONTRACTS §16.4: TLS hosts whose gRPC silent tunnels are decrypted (`flutterIntercept.grpc.decryptHosts`, normalised
   * like the passthrough list; problems returned, logged and shown as a warning). Kept across restarts. Emits 'grpc'.
   */
  setGrpcDecryptHosts(input: unknown): { hosts: string[]; problems: string[] } {
    const r = normalizeGrpcDecryptHosts(input);
    for (const p of r.problems) this.opts.log?.(p);
    this.grpcSettingProblems = r.problems;
    const before = JSON.stringify(this.grpcDecryptHosts);
    this.grpcHosts = r.hosts;
    const proxyProblems = this.proxy ? this.applyGrpcDecryptHosts(this.proxy) : [];
    const problems = [...r.problems, ...proxyProblems];
    this.setConfigWarning('grpcDecryptHosts', problems.length ? problems.join(' ') : undefined);
    if (JSON.stringify(this.grpcDecryptHosts) !== before) this.emit('grpc', this.grpcInfo);
    return { hosts: this.grpcDecryptHosts, problems };
  }

  /**
   * CONTRACTS §19.3: decrypt every TLS silent gRPC tunnel (except tlsPassthrough hosts) — the lead's wiring turns it on
   * while every running intercepted session is on a simulator that trusts our CA. Kept across restarts (also a
   * constructor option). Emits 'grpc' when it changes.
   */
  setGrpcDecryptAll(on: boolean): void {
    const next = on === true;
    if (next === this.decryptAll) return;
    this.decryptAll = next;
    if (this.proxy) this.applyGrpcDecryptAll(this.proxy);
    this.opts.log?.(`gRPC: ${next ? 'decrypting TLS gRPC for every host (the simulator trusts the Flutter Intercept CA)' : 'decrypting TLS gRPC only for flutterIntercept.grpc.decryptHosts'}`);
    this.emit('grpc', this.grpcInfo);
  }

  get grpcDecryptAll(): boolean {
    return this.decryptAll;
  }

  /**
   * CONTRACTS §20.6: the proxy's HTTPS pin learning — the lead's wiring turns it off while an emulator's native clients
   * are routed through the proxy (AndroidGlobalProxy `onRoutedChange`). Kept across restarts.
   */
  setHttpPinLearning(on: boolean): void {
    const next = on !== false;
    if (next === this.httpPinLearning) return;
    this.httpPinLearning = next;
    this.opts.log?.(`HTTPS pin learning ${next ? 'on' : 'off (native clients are routed through the proxy)'}`);
    if (this.proxy) this.applyHttpPinLearning(this.proxy);
  }

  /**
   * CONTRACTS §20.7: automatic passthrough (`flutterIntercept.autoPassthrough`, default on). Off: the proxy learns
   * nothing, sends no probe and forgets what it learned (except gRPC pins under decrypt-all); it combines this with
   * §20.6's `setHttpPinLearning`. Kept across restarts. Emits 'autoPassthrough' (boolean) when it changed.
   */
  setAutoPassthrough(on: boolean): void {
    const next = on !== false;
    if (next === this.autoPass) return;
    this.autoPass = next;
    this.opts.log?.(`automatic passthrough ${next ? 'on' : 'off (flutterIntercept.autoPassthrough)'}`);
    if (this.proxy) this.applyAutoPassthrough(this.proxy);
    this.emit('autoPassthrough', next);
  }

  /** `Status.autoPassthrough`: the setting in effect. */
  get autoPassthrough(): boolean {
    return this.autoPass;
  }

  private applyAutoPassthrough(proxy: ProxyLike): void {
    try {
      proxy.setAutoPassthrough(this.autoPass);
    } catch (e) {
      this.opts.log?.(`automatic passthrough not applied: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.emitLearnedPassthrough(); // turning it off forgets learned entries
  }

  private applyHttpPinLearning(proxy: ProxyLike): void {
    try {
      proxy.setHttpPinLearning(this.httpPinLearning);
    } catch (e) {
      this.opts.log?.(`HTTPS pin learning not applied: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private applyGrpcDecryptAll(proxy: ProxyLike): void {
    try {
      proxy.setGrpcDecryptAll(this.decryptAll);
    } catch (e) {
      this.opts.log?.(`gRPC decrypt-all not applied: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * CONTRACTS §19.3: the simulators src/iosSimTrust.ts reports (`state().devices`), for `Status.grpc.simulatorTrust` and
   * agents. Sanitised (≤ 50, texts capped, no control characters). Emits 'grpc' when it changes.
   */
  setSimulatorTrust(state: { devices?: readonly unknown[] } | undefined): void {
    const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, max) : undefined);
    const devices: SimulatorTrustDevice[] = [];
    for (const d of Array.isArray(state?.devices) ? state!.devices : []) {
      if (!d || typeof d !== 'object') continue;
      const x = d as Record<string, unknown>;
      const udid = clean(x.udid, 100);
      const st = x.state;
      if (!udid || (st !== 'trusted' && st !== 'pre-existing' && st !== 'failed')) continue;
      const name = clean(x.name, 200);
      const problem = clean(x.problem, MAX_WARNING_TEXT);
      devices.push({ udid, ...(name ? { name } : {}), state: st, ...(problem ? { problem } : {}) });
      if (devices.length >= 50) break;
    }
    if (JSON.stringify(devices) === JSON.stringify(this.simDevices)) return;
    this.simDevices = devices;
    this.emit('grpc', this.grpcInfo);
  }

  /** `Status.grpc.simulatorTrust`: undefined when no simulator is involved and decrypt-all is off. */
  get simulatorTrust(): { devices: SimulatorTrustDevice[]; decryptAll: boolean } | undefined {
    if (!this.simDevices.length && !this.decryptAll) return undefined;
    return { devices: this.simDevices.map((d) => ({ ...d })), decryptAll: this.decryptAll };
  }

  /** `Status.grpc.decryptHosts`: the hosts in effect (a copy). */
  get grpcDecryptHosts(): string[] {
    return [...this.grpcHosts];
  }

  /**
   * `Status.grpc.problem`: the running proxy's gRPC self-check failed (calls are then only seen as undecrypted tunnels),
   * or the proxy build has no gRPC support. Undefined while stopped or when fine.
   */
  get grpcProblem(): string | undefined {
    const c = this.proxy ? this.grpcCheck : undefined;
    return c && !c.ok ? (c.problem ?? 'the proxy cannot handle gRPC') : undefined;
  }

  /** What 'grpc' events carry. */
  get grpcInfo(): { decryptHosts: string[]; problem?: string } {
    const problem = this.grpcProblem;
    return { decryptHosts: this.grpcDecryptHosts, ...(problem ? { problem } : {}) };
  }

  private readGrpcSupport(proxy: ProxyLike): { ok: boolean; problem?: string } {
    try {
      const r = proxy.grpcSupport();
      if (r && r.ok === true) return { ok: true };
      const problem = r && typeof r.problem === 'string' && r.problem ? r.problem.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT) : 'the gRPC self-check failed';
      this.opts.log?.(`gRPC: ${problem}`);
      return { ok: false, problem };
    } catch (e) {
      const problem = `the gRPC self-check failed: ${e instanceof Error ? e.message : String(e)}`.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT);
      this.opts.log?.(problem);
      return { ok: false, problem };
    }
  }

  /**
   * CONTRACTS §16.8: the entry's circuit breaker tripped for `authority` (the app connected to it directly for 30 s).
   * Shown as a `bypass` session warning until the debug sessions end. The payload comes from the proxy: checked and
   * capped, never trusted as markup.
   */
  private onGrpcBreaker(info: GrpcBreakerEvent | unknown): void {
    const raw = info && typeof info === 'object' ? (info as { authority?: unknown }).authority : undefined;
    if (typeof raw !== 'string') return;
    const authority = raw.replace(/[\0-\x1f\x7f]+/g, '').trim().slice(0, 300);
    if (!authority) return;
    const id = `grpc-breaker:${authority}`;
    if (this.breakerWarnings.has(id)) return;
    if (this.breakerWarnings.size >= MAX_WARNINGS_PER_SESSION) return;
    const before = JSON.stringify(this.warnings);
    this.breakerWarnings.set(id, {
      id,
      kind: 'bypass',
      text: `gRPC connections to ${authority} kept closing, so the app connected directly for 30 s — rules and network simulation didn't apply to them meanwhile.`.slice(0, MAX_WARNING_TEXT),
    });
    this.opts.log?.(`gRPC: the app connected to ${authority} directly for 30 s (connections kept closing)`);
    const after = this.warnings;
    if (JSON.stringify(after) !== before) this.emit('warnings', after);
  }

  /** Drops the §16.8 breaker warnings (the debug sessions ended, or the proxy stopped). */
  clearGrpcBreakerWarnings(): void {
    if (!this.breakerWarnings.size) return;
    const before = JSON.stringify(this.warnings);
    this.breakerWarnings.clear();
    const after = this.warnings;
    if (JSON.stringify(after) !== before) this.emit('warnings', after);
  }

  /** Applies the decrypt list; returns the proxy's problems (patterns it dropped or refused). */
  private applyGrpcDecryptHosts(proxy: ProxyLike): string[] {
    try {
      const r = proxy.setGrpcDecryptHosts([...this.grpcHosts]);
      const problems = r && Array.isArray(r.problems) ? r.problems.map((p) => `flutterIntercept.grpc.decryptHosts: ${String(p).slice(0, 300)}`) : [];
      for (const p of problems) this.opts.log?.(p);
      return problems;
    } catch (e) {
      const msg = `gRPC decrypt hosts not applied (the previous list stays in effect): ${e instanceof Error ? e.message : String(e)}`;
      this.opts.log?.(msg);
      return [msg];
    }
  }

  /** REVIEW-8 #4 / #12: one Status warning per setting with problems (undefined text = clear it). */
  private setConfigWarning(key: 'upstream' | 'tlsPassthrough' | 'grpcDecryptHosts', text: string | undefined): void {
    const before = JSON.stringify(this.warnings);
    if (text) this.configWarnings.set(key, { id: `settings:${key}`, kind: 'other', text: text.replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT) });
    else this.configWarnings.delete(key);
    const after = this.warnings;
    if (JSON.stringify(after) !== before) this.emit('warnings', after);
  }

  /**
   * CONTRACTS §14.3: the client certificates to present on upstream TLS (from src/ui/clientCerts.ts
   * `loadClientCertificates`) and the per-entry status Status shows (`status`; default: every cert's host, no problem).
   * Kept across restarts; key material is never logged or emitted. Emits 'clientCertificates' with the status.
   */
  setClientCertificates(certs: ClientCertificate[], status?: ClientCertificateStatus[]): void {
    this.clientCerts = (Array.isArray(certs) ? certs : []).filter((c) => c && typeof c.host === 'string' && c.host.length > 0);
    const st = (status ?? this.clientCerts.map((c): ClientCertificateStatus => ({ host: c.host })))
      .filter((s) => s && typeof s.host === 'string')
      .slice(0, MAX_HOST_PATTERNS)
      .map((s) => ({ host: s.host.slice(0, 300), ...(s.problem ? { problem: String(s.problem).replace(/[\r\n]+/g, ' ').slice(0, MAX_WARNING_TEXT) } : {}) }));
    if (this.proxy) this.applyClientCertificates(this.proxy);
    else if (this.clientCerts.length) this.opts.log?.(`${this.clientCerts.length} client certificate(s) apply when the proxy starts`);
    const before = JSON.stringify(this.clientCertStatus);
    this.clientCertStatus = st;
    if (JSON.stringify(this.clientCertStatus) !== before) this.emit('clientCertificates', this.clientCertificateStatus);
  }

  /**
   * CONTRACTS §20.2: the hosts the running proxy passes through on its own (`client-certificate` / `pinned`), live
   * entries only; empty while it is stopped.
   */
  get learnedPassthrough(): LearnedPassthroughView[] {
    let list: unknown;
    try {
      list = this.proxy?.learnedPassthrough;
    } catch {
      list = undefined;
    }
    return learnedPassthroughView(list);
  }

  /** CONTRACTS §20.2: forget one learned `host:port` (none = all); the next CONNECT to it is decrypted again. */
  forgetLearnedPassthrough(key?: string): void {
    const proxy = this.proxy;
    if (!proxy) return;
    proxy.forgetLearnedPassthrough(key);
    this.emitLearnedPassthrough(); // the proxy emits too; deduplicated
  }

  private emitLearnedPassthrough(): void {
    const list = this.learnedPassthrough;
    const json = JSON.stringify(list);
    if (json === this.learnedSent) return;
    this.learnedSent = json;
    this.emit('learnedPassthrough', list);
  }

  /** `Status.clientCertificates`: host pattern + problem per configured entry (a copy; never paths or key material). */
  get clientCertificateStatus(): ClientCertificateStatus[] {
    return this.clientCertStatus.map((s) => ({ ...s }));
  }

  private applyClientCertificates(proxy: ProxyLike): void {
    try {
      proxy.setClientCertificates([...this.clientCerts]);
    } catch (e) {
      // never include the certificate objects in the message
      this.opts.log?.(`client certificates not applied: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`);
    }
  }

  /**
   * REVIEW-6 #1: what Status / get_status show — `host:port` of the upstream proxy in use (what the running proxy
   * reports, else the stored setting), never credentials; `ignoreCertErrors` = upstream TLS checks are off.
   */
  get upstreamProxyInfo(): { display: string; ignoreCertErrors: boolean } | undefined {
    const live = this.proxy?.upstreamProxy;
    const src = live ?? (this.upstream ? { url: this.upstream.url, ignoreCertErrors: this.upstream.ignoreCertErrors === true } : undefined);
    const display = upstreamDisplay(src?.url);
    return src && display ? { display, ignoreCertErrors: src.ignoreCertErrors === true } : undefined;
  }

  /** `Status.upstreamProxy`: `host:port`, or undefined when traffic goes direct. */
  get upstreamProxyDisplay(): string | undefined {
    return this.upstreamProxyInfo?.display;
  }

  getRules(): Rule[] {
    return this.rules;
  }

  getExchanges(): Exchange[] {
    return this.proxy?.getExchanges() ?? [];
  }

  /** CONTRACTS §25.6: one exchange as getExchanges() returns it, O(1); undefined when it is gone. */
  getExchange(id: string): Exchange | undefined {
    return this.proxy?.getExchange(id);
  }

  /** With the method and URL that the app sent, also after an edit changed them. */
  asAppSent<T extends Pick<Exchange, 'id' | 'method' | 'url'>>(e: T): T {
    return this.proxy?.asAppSent(e) ?? e;
  }

  /** CONTRACTS §25.6: is it in getExchanges()? O(1), no snapshot. */
  hasExchange(id: string): boolean {
    return this.proxy?.hasExchange(id) ?? false;
  }

  clear(): void {
    this.proxy?.clear();
  }

  resume(id: string, edit?: RequestEdit | ResponseEdit | GrpcEdit | WsEdit): void {
    this.proxy?.resume(id, edit);
  }

  /**
   * CONTRACTS §9.2 `send`: starts the proxy if needed (the request goes through its loopback listener like
   * app traffic) and resolves with the new exchange id once it is recorded.
   */
  async send(req: SendRequest): Promise<{ id: string }> {
    await this.start();
    const proxy = this.proxy;
    if (!proxy) throw new Error('The proxy is not running.');
    return proxy.send(req);
  }

  /** The global network profile (session state, not persisted); re-applied after a proxy restart. */
  get networkProfile(): NetworkProfile {
    return this.profile;
  }

  setNetworkProfile(p: NetworkProfile): void {
    this.profile = p;
    if (this.proxy) this.applyProfile(this.proxy);
  }

  private applyProfile(proxy: ProxyLike): void {
    proxy.setNetworkProfile(this.profile);
  }

  /** App package names (pubspec `name`s) → the proxy prefers their frames as `appFrame`. */
  setAppPackages(names: string[]): void {
    this.appPackages = [...new Set(names.filter((n) => typeof n === 'string' && n.length > 0))];
    this.proxy?.setAppPackages(this.appPackages);
  }

  abort(id: string): void {
    this.proxy?.abort(id);
  }

  /** CONTRACTS §26.6: one message on an open WebSocket connection. Throws a readable error when it can't be sent. */
  sendWsMessage(id: string, message: WsOutgoing): void {
    if (!this.proxy) throw new Error('The proxy is not running; the message was not sent.');
    this.proxy.sendWsMessage(id, message);
  }

  /**
   * CONTRACTS §26.9: the resilience check's rule, before all others. Only passed on, never kept: it is not in `getRules()`,
   * and a proxy that starts later doesn't have it. `app` (§27.2): not for requests known to be another app's.
   */
  setCheckRule(rule: Rule | undefined, opts?: { app?: string }): void {
    if (this.proxy) this.proxy.setCheckRule(rule, opts);
    else if (rule) throw new Error('The proxy is not running.');
  }

  /**
   * CONTRACTS §11.3: whether a Flutter Web session is running (the proxy then marks the browser's own requests
   * `browserInternal`). Kept here and re-applied when the proxy (re)starts.
   */
  setWebSessionActive(active: boolean): void {
    this.webSessionActive = active === true;
    this.proxy?.setWebSessionActive(this.webSessionActive);
  }

  get webSession(): boolean {
    return this.webSessionActive;
  }

  // ------------------------------------------------------------------ CONTRACTS §11.4 (VM service)

  /**
   * Adds read-only exchanges (`captured: 'vm-profile'`) to the running proxy's list; returns their ids in order.
   * Nothing is recorded (empty result) while the proxy is stopped.
   */
  record(exchanges: Omit<Exchange, 'id'>[]): string[] {
    const proxy = this.proxy;
    if (!proxy || !exchanges.length) return [];
    const ids: string[] = [];
    for (const ex of exchanges) {
      try {
        // Always read-only: rules never apply to these (CONTRACTS §11.4).
        ids.push(proxy.record({ ...ex, captured: 'vm-profile' }));
      } catch (e) {
        this.opts.log?.(`recording a profile exchange failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return ids;
  }

  /** Updates a previously recorded exchange (no-op when it is gone). `id` is never changed. */
  update(id: string, patch: Partial<Exchange>): void {
    const proxy = this.proxy;
    if (!proxy) return;
    const { id: _id, ...rest } = patch;
    try {
      proxy.update(id, rest);
    } catch (e) {
      this.opts.log?.(`updating exchange ${id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Replaces the warnings of one debug session (an empty list clears them; call it when the session ends).
   * Malformed entries are dropped, texts are capped, at most MAX_WARNINGS_PER_SESSION per session.
   * Emits 'warnings' only when the visible list changed.
   */
  setWarnings(sessionId: string, warnings: SessionWarning[]): void {
    if (typeof sessionId !== 'string' || !sessionId) return;
    const clean: SessionWarning[] = [];
    const ids = new Set<string>();
    for (const w of Array.isArray(warnings) ? warnings : []) {
      if (!w || typeof w.id !== 'string' || !w.id || typeof w.text !== 'string' || !w.text.trim()) continue;
      if (ids.has(w.id)) continue;
      ids.add(w.id);
      clean.push({
        id: w.id.slice(0, 300),
        kind: WARNING_KINDS.has(w.kind) ? w.kind : 'other',
        text: w.text.replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_WARNING_TEXT),
        sessionId,
      });
      if (clean.length >= MAX_WARNINGS_PER_SESSION) break;
    }
    const before = JSON.stringify(this.warnings);
    if (clean.length) this.sessionWarnings.set(sessionId, clean);
    else this.sessionWarnings.delete(sessionId);
    const after = this.warnings;
    if (JSON.stringify(after) !== before) this.emit('warnings', after);
  }

  /** Every session's warnings and the rules' body-file problems, deduplicated by id (first wins). */
  get warnings(): SessionWarning[] {
    const seen = new Set<string>();
    const out: SessionWarning[] = [];
    for (const list of [...this.sessionWarnings.values(), [...this.breakerWarnings.values()], this.bodyWarnings, [...this.configWarnings.values()]]) {
      for (const w of list) {
        if (seen.has(w.id)) continue;
        seen.add(w.id);
        out.push(w);
      }
    }
    return out;
  }

  /** The `VmHostDeps` the VM watcher needs (src/vm/types.ts), bound to this host. */
  vmHostDeps(log: (msg: string) => void = (m) => this.opts.log?.(m)): VmHostDeps {
    return {
      record: (exchanges) => this.record(exchanges),
      update: (id, patch) => this.update(id, patch),
      setWarnings: (sessionId, warnings) => this.setWarnings(sessionId, warnings),
      log,
    };
  }
}
