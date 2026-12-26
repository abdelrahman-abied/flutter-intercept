/**
 * Agent tools: traffic (QUALITY-1 Q5: split out of api.ts). Each handler gets the shared AgentViews and its parsed input.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import { appRuns, beforeRestart } from '@flutter-intercept/proxy/runs';
import { buildHar, writeHar } from '../har';
import { decodeGrpcMessages } from '../../grpc/service';
import { exchangeDiffTexts } from '../../recordings/exchangeDiff';
import { unifiedDiff } from '../lineDiff';
import { FINAL_STATES } from '../samples';
import type { ToolInput } from '../schema';
import { bodyShape } from '../shape';
import { AgentToolError, ToolResult } from '../types';
import { MAX_COMPARE_BYTES, MAX_FRAME_RESULT_CHARS, agentState, bodyBytes, isAgentPaused, isWsMocked } from '../shared';
import type { StatusFilter, ExchangeFilter } from '../shared';
import type { AgentViews } from '../views';
import type { ToolHandlers } from './types';

export function getStatus(ag: AgentViews): ToolResult {
  const all = ag.deps.host.getExchanges();
  const s = ag.deps.getSettings();
  const issues = ag.trafficIssues(all);
  const errors = ag.appErrors.list();
  return {
    proxyRunning: ag.deps.host.running,
    ...(ag.deps.host.port !== undefined ? { port: ag.deps.host.port } : {}),
    interceptEnabled: s.interceptEnabled,
    sessions: ag.deps.launcher.sessions(),
    // CONTRACTS §27.2: with one app there is nothing to tell apart
    ...ag.appsView(),
    pausedCount: all.filter(isAgentPaused).length,
    exchangeCount: all.length,
    // CONTRACTS §25.8
    trafficIssues: { duplicates: issues.filter((x) => x.kind === 'duplicate').length, nPlusOne: issues.filter((x) => x.kind === 'n+1').length },
    // CONTRACTS §26.12: read them with list_app_errors
    ...(errors ? { appErrors: errors.length } : {}),
    agentAccess: s.access,
    networkProfile: ag.profileView(ag.deps.host.networkProfile ?? { kind: 'none' }),
    // REVIEW-5 #6: what list / wait / assert hide by default.
    browserInternalHidden: all.filter((e) => e.browserInternal).length,
    warnings: (ag.deps.host.warnings ?? []).map((w) => ({ kind: w.kind, text: w.text, ...(w.sessionId ? { sessionId: w.sessionId } : {}) })),
    // CONTRACTS §12
    ...ag.replayView(),
    sharedRules: ag.deps.host.getRules().filter((r) => r.shared).length,
    // REVIEW-6 #1: pass-through traffic goes via this proxy (host:port only); §14.6 where the setting came from.
    ...(ag.deps.host.upstreamProxyInfo
      ? {
          upstreamProxy: ag.deps.host.upstreamProxyInfo.display,
          ...(ag.deps.host.upstreamProxyInfo.ignoreCertErrors ? { upstreamProxyInsecure: true } : {}),
          ...(ag.deps.host.upstreamProxySource ? { upstreamProxySource: ag.deps.host.upstreamProxySource } : {}),
        }
      : {}),
    ...ag.tlsView(),
    ...ag.grpcStatusView(),
  };
}


export async function listRequests(ag: AgentViews, i: ToolInput<'list_requests'>): Promise<ToolResult> {
  const keep = ag.filter(i as ExchangeFilter);
  const all = ag.deps.host.getExchanges();
  // CONTRACTS §26.5: as "Since last restart" in the panel: never a run that may still go on, or a request that is open
  const runs = i.sinceRestart ? appRuns(all, ag.knownApps()) : undefined;
  const restart = runs && [...runs.starts.values()].filter((x) => x.restarted && (i.app === undefined || x.app === undefined || x.app === i.app)).pop();
  const before = runs && new Set(all.filter((e, n) => beforeRestart(runs, e, n)));
  // CONTRACTS §25.8: found in all of the traffic, then the other filters apply
  const issues = i.issue === undefined ? undefined : ag.trafficIssues(all).filter((x) => i.issue === 'any' || x.kind === i.issue);
  const members = issues && new Set(issues.flatMap((x) => x.ids));
  const matched = all
    .filter((e) => (i.app === undefined || e.app === i.app) && (!members || members.has(e.id)) && !before?.has(e) && keep(e) && (i.state === undefined || agentState(e) === i.state) && (i.slowerThanMs === undefined || (e.durationMs !== undefined && e.durationMs > i.slowerThanMs)))
    .sort((a, b) => b.startedAt - a.startedAt);
  return { items: matched.slice(0, i.limit).map((e) => ag.summary(e)), total: matched.length,
    ...ag.appsView(),
    ...(i.app !== undefined && !all.some((e) => e.app === i.app) ? { appNote: `no recorded request is known to be from app "${i.app}" (get_status apps lists them; Flutter Web and native clients name none)` } : {}),
    ...(i.sinceRestart ? (restart ? { restartedAt: restart.at }
      : { note: all.some((e) => e.run) ? 'the app was not restarted since the first recorded request: these are all requests'
        : 'no recorded request says which start of the app it is from (setting flutterIntercept.captureSource off, or none yet): sinceRestart was ignored' }) : {}),
    ...(issues ? await ag.issueViews(issues, matched, all) : {}),
  };
}


export async function getRequest(ag: AgentViews, i: ToolInput<'get_request'>): Promise<ToolResult> {
  const e = ag.find(i.id);
  const other = i.compareWith === undefined ? undefined : ag.find(i.compareWith);
  const view = ag.detail(e, i.includeBodies, i.maxBodyChars);
  if (i.snippet) view.snippet = ag.redactedSnippet(e, i.snippet, i.maxBodyChars);
  if (other) view.diff = compareRequests(e, other, ag.redact);
  const errors = await errorsOf(ag, e);
  if (errors.length) view.appErrors = errors;
  return view;
}

/** CONTRACTS §26.12: the app errors this request explains, newest first. */
async function errorsOf(ag: AgentViews, e: Exchange): Promise<Record<string, unknown>[]> {
  const late = (ag.appErrors.list() ?? []).filter((x) => x.lastAt >= e.startedAt);
  const views = (late.length ? await ag.appErrors.view(late) : []).filter((v) => v.links.some((l) => l.exchangeId === e.id)).sort((a, b) => b.error.lastAt - a.error.lastAt);
  return (await ag.appErrors.describe(views)).map((item, n) => {
    const link = views[n].links.find((l) => l.exchangeId === e.id)!;
    return { ...item, confidence: link.confidence, evidence: ag.appErrors.evidence(link) };
  });
}

/** A binary body or frame in the §12.5 normal form. Agents don't get the hash: it could be that of a secret. */
const BINARY_HASH = /(\[binary \d+ bytes), sha256 ([0-9a-f]{12})…/g;

/**
 * CONTRACTS §25.8: the §25.5 texts of both requests (redacted whatever the setting) as one unified diff.
 *
 * `[redacted, differs]` says whether two secrets are the same. When an agent sent one of the requests, or a rule handled
 * it, that side can hold a guess of the agent, and the answer would confirm it (REVIEW-4 #1): then the values are never
 * compared. Taking the marks out afterwards is not enough (REVIEW-17 #1).
 */
function compareRequests(a: Exchange, b: Exchange, redact: boolean): string {
  const quiet = redact && [a, b].some((e) => e.initiator === 'agent' || e.matchedRuleId !== undefined);
  const contents = new Map<string, number>();
  const { left, right } = exchangeDiffTexts(a, b, { marks: !quiet });
  const [from, to] = [left, right].map((text) => {
    return text.replace(BINARY_HASH, (_all, size: string, hash: string) => {
      if (quiet) return size;
      if (!contents.has(hash)) contents.set(hash, contents.size + 1);
      return `${size}, content #${contents.get(hash)}`;
    });
  });
  const note = quiet ? '[an agent or a rule had a part in one of these requests: whether redacted values or binary contents differ is not said]\n' : '';
  if (from === to) {
    const part = [' more characters]', '[truncated ', ', truncated]'].some((mark) => from.includes(mark)) ? ' in the part that was compared (long or truncated bodies are not compared to the end)' : '';
    return `${note}No difference${part}: method, URL, status, headers and bodies are the same. Headers that change with every request (date, etag, trace ids, …) are not compared.`;
  }
  const answer = from.split('\n').findIndex((l) => l.startsWith('→ ')); // the only line that starts like this: the rest is indented
  const section = (line: number) => (line < answer ? 'request' : a.kind ? '' : 'response');
  return note + unifiedDiff(from, to, { names: [a.id, b.id], maxBytes: MAX_COMPARE_BYTES - Buffer.byteLength(note), section });
}


export function listPaused(ag: AgentViews): ToolResult {
  const items = ag.deps.host
    .getExchanges()
    .filter(isAgentPaused)
    .map((e) => ({
      ...ag.summary(e),
      phase: e.state === 'paused-request' ? 'request' : 'response',
      ...(e.pausedAt ? { pausedAt: e.pausedAt } : {}),
      ...(e.pauseDeadline ? { pauseDeadline: e.pauseDeadline } : {}),
      ...ag.grpcPauseView(e),
    }));
  return { items };
}


/**
 * First exchange matching url/method/status that STARTED at or after `sinceMs` and has reached a
 * final state. Already-recorded ones are checked first (oldest wins), then 'exchange' events are
 * awaited — no polling. Resolves `{timedOut:true}` at the timeout; rejects on abort. Never hangs.
 */
export function waitForRequest(ag: AgentViews, i: ToolInput<'wait_for_request'>, signal?: AbortSignal): Promise<ToolResult> {
  const since = i.sinceMs === undefined ? ag.defaultSince() : i.sinceMs === 'now' ? ag.now() : i.sinceMs;
  const f = { url: i.url, method: i.method, status: i.status as StatusFilter, sinceMs: since, includeBrowserInternal: i.includeBrowserInternal, kind: i.kind };
  const keep = ag.filter(f);
  const hit = (e: Exchange) => FINAL_STATES.has(e.state) && keep(e);
  const view = (e: Exchange) => ({ timedOut: false, sinceMs: since, ...ag.detail(e, i.includeBodies, 20_000) });
  if (signal?.aborted) return Promise.reject(new AgentToolError('wait_for_request was cancelled', 'state'));

  return new Promise<ToolResult>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      ag.deps.host.off('exchange', onExchange);
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onExchange = (e: Exchange) => {
      if (hit(e)) finish(() => resolve(view(e)));
    };
    const onAbort = () => finish(() => reject(new AgentToolError('wait_for_request was cancelled', 'state')));
    // Subscribe before scanning so an exchange finishing in between is not missed.
    ag.deps.host.on('exchange', onExchange);
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish(() => resolve({ timedOut: true, waitedMs: i.timeoutMs, sinceMs: since })), i.timeoutMs);
    const recorded = ag.deps.host
      .getExchanges()
      .filter(hit)
      .sort((a, b) => a.startedAt - b.startedAt)[0];
    if (recorded) finish(() => resolve(view(recorded)));
  });
}


export async function exportHar(ag: AgentViews, i: ToolInput<'export_har'>): Promise<ToolResult> {
  const root = ag.deps.projectRoot();
  if (!root) throw new AgentToolError('no workspace folder is open to export into', 'state');
  const list = ag.deps.host.getExchanges().filter(ag.filter({ url: i.url, method: i.method, sinceMs: i.sinceMs, includeBrowserInternal: i.includeBrowserInternal }));
  const g = ag.deps.grpc;
  const grpcDecode = g ? (e: Exchange) => decodeGrpcMessages(e, g).messages.map((m) => (m.via === 'schema' ? m.json : undefined)) : undefined;
  const har = buildHar(list, { redact: ag.redact, creatorVersion: ag.deps.version, ...(grpcDecode ? { grpcDecode } : {}) });
  const file = await writeHar(root, har, new Date(ag.now()));
  return { path: file, entries: list.length, redacted: ag.redact };
}

// ------------------------------------------------------------------ write tools


export function clearRequests(ag: AgentViews): ToolResult {
  const before = ag.deps.host.getExchanges().length;
  ag.deps.clear();
  const after = ag.deps.host.getExchanges().length;
  return { cleared: Math.max(0, before - after) };
}

// ------------------------------------------------------------------ v0.3.0 (CONTRACTS §9.5)


export async function getRequestSource(ag: AgentViews, i: ToolInput<'get_request_source'>): Promise<ToolResult> {
  const e = ag.find(i.id);
  const src = e.source;
  if (!src?.frames?.length) {
    return {
      available: false,
      reason: e.initiator
        ? `this request was sent by ${e.initiator === 'agent' ? 'an agent (resend_request)' : 'the editor'}, not by the app`
        : 'no stack trace has arrived for this request: source capture may be off (setting flutterIntercept.captureSource), the app may have been launched by an older Flutter Intercept, or the trace is still on its way (retry in a moment)',
    };
  }
  const app = src.appFrame !== undefined && src.appFrame >= 0 && src.appFrame < src.frames.length ? src.appFrame : undefined;
  const upto = Math.max(i.maxFrames, app !== undefined ? app + 1 : 0);
  const views = await ag.frameViews(src.frames.slice(0, upto));
  const appView = app !== undefined ? ag.callSite(views[app]) : undefined;
  return {
    available: true,
    ...(appView ? { appFrame: appView, appFrameIndex: app } : {}),
    frames: views.slice(0, i.maxFrames),
    totalFrames: src.frames.length,
  };
}


export function getBodyShape(ag: AgentViews, i: ToolInput<'get_body_shape'>): ToolResult {
  const e = ag.find(i.id);
  const body = i.which === 'request' ? e.requestBody : e.responseBody;
  const headers = i.which === 'request' ? e.requestHeaders : e.responseHeaders;
  const ctRaw = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
  const contentType = Array.isArray(ctRaw) ? ctRaw[0] : ctRaw;
  const base = { ...(contentType ? { contentType } : {}), bytes: bodyBytes(body) ?? 0 };
  if (!body) {
    const pending = i.which === 'response' && !FINAL_STATES.has(e.state);
    return { ...base, shape: null, reason: pending ? `the response has not arrived yet (state ${e.state})` : `the ${i.which} has no body` };
  }
  if (body.encoding === 'base64') return { ...base, shape: null, reason: `the ${i.which} body is binary` };
  const r = bodyShape(body.text, { maxDepth: i.maxDepth, bodyTruncated: body.truncated });
  return { ...base, shape: r.shape, ...(r.truncated ? { truncated: true } : {}), ...(r.reason ? { reason: r.reason } : {}) };
}


/**
 * get_frames: frames of a WebSocket / SSE exchange, oldest first. Indexes are absolute (`framesDropped` +
 * position), so `since` = the previous `next` keeps paging correct while old frames are dropped.
 */
export function getFrames(ag: AgentViews, i: ToolInput<'get_frames'>): ToolResult {
  const e = ag.find(i.id);
  if (!e.kind) {
    throw new AgentToolError(`exchange "${e.id}" is a plain HTTP request, not a WebSocket, SSE stream or gRPC call; read it with get_request`, 'invalid');
  }
  if (e.kind === 'tunnel') {
    throw new AgentToolError(`exchange "${e.id}" is a TLS connection passed through without decryption (flutterIntercept.tlsPassthrough): it has no messages to read; get_request shows its byte counts`, 'invalid');
  }
  const frames = e.frames ?? [];
  const dropped = e.framesDropped ?? 0;
  const total = dropped + frames.length;
  const mocked = isWsMocked(e);
  const from = Math.max(i.since ?? dropped, dropped);
  const out: Record<string, unknown>[] = [];
  let chars = 0;
  let next = from;
  for (let n = from - dropped; n < frames.length && out.length < i.limit; n++) {
    const view = e.kind === 'grpc' ? ag.grpcFrameView(e, n, dropped + n, i.maxChars) : ag.wsFrameView(frames[n], dropped + n, i.maxChars, mocked);
    const len = typeof view.text === 'string' ? view.text.length : 0;
    if (out.length && chars + len > MAX_FRAME_RESULT_CHARS) break;
    chars += len;
    out.push(view);
    next = dropped + n + 1;
  }
  return {
    id: e.id,
    kind: e.kind,
    state: agentState(e),
    frames: out,
    next,
    total,
    ...(dropped ? { dropped } : {}),
    ...(i.since !== undefined && i.since < dropped ? { skipped: dropped - i.since, note: `frames ${i.since}-${dropped - 1} were dropped (only the newest are kept)` } : {}),
    more: next < total,
    ...(agentState(e) === 'pending' ? { open: true } : {}),
  };
}

export const trafficTools: ToolHandlers = {
  get_status: (ag, _i) => getStatus(ag),
  list_requests: (ag, i) => listRequests(ag, i),
  get_request: (ag, i) => getRequest(ag, i),
  wait_for_request: (ag, i, signal) => waitForRequest(ag, i, signal),
  list_paused: (ag, _i) => listPaused(ag),
  export_har: (ag, i) => exportHar(ag, i),
  clear_requests: (ag, _i) => clearRequests(ag),
  get_request_source: (ag, i) => getRequestSource(ag, i),
  get_body_shape: (ag, i) => getBodyShape(ag, i),
  get_frames: (ag, i) => getFrames(ag, i),
};
