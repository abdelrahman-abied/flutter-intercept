/**
 * Diff two recordings (CONTRACTS §12.5). Pure.
 *
 * `diff(a, b)` groups exchanges by route (method + path template via `routeTemplate`, plus the GraphQL operation;
 * the origin is kept only when the recordings span several origins) and reports, per route in a stable order:
 * added / removed routes, status changes, call-count changes, JSON shape changes (keys added / removed, type
 * changes, array element shape — `1.0` is a double, `1` an int, as Dart decodes them), body value changes (a count
 * only, never the values) and timing (median more than 2× slower).
 *
 * CONTRACTS §14.5: WebSocket routes are labelled `WS /path`, SSE routes `GET /path (SSE)`. For them `diff` also
 * reports frame counts per direction (change `count`, "frames: 12 → 15 (sent 3 → 3, received 9 → 12)"), message
 * types that appeared or disappeared (change `shape`: "+message type receive binary", "-SSE event price_update") and
 * close-code changes (change `status`: "close 1000 → 1011").
 *
 * CONTRACTS §17.4: gRPC calls are routes `gRPC /pkg.Service/Method`: status code changes ("gRPC OK → UNAVAILABLE"),
 * message count changes per direction, and — when the schema decodes the first response message on both sides — its JSON
 * shape changes (same shape diff as HTTP bodies).
 *
 * `diffText(rec)` is a normalised text of one recording for a side-by-side `vscode.diff`: exchanges ordered by route
 * then time, headers sorted with volatile ones (date, request ids, trace ids, …) dropped and cookie values
 * removed, secrets redacted like agent views (tokens change on every run, and the text lands in an editor), JSON
 * bodies pretty-printed without touching their number literals; WebSocket / SSE frames one per line (frames.ts
 * `frameLines`: times relative to the exchange start, volatile ids masked, SSE ids dropped).
 */
import { createHash } from 'crypto';
import type { Body, Exchange } from '@flutter-intercept/proxy';
import { redactBodyText, redactHeaders, redactUrl, redactUrlsIn } from '../agent/redact';
import { inferShape, mergeShapes, type Shape } from '../codegen/infer';
import { JsonDouble, parseJsonSample, prettyJsonStart } from '../codegen/json';
import { isIdSegment, routeTemplate } from '../codegen/route';
import { frameLines, frameSummary } from './frames';
import { firstResponseJson, type RecordingGrpc } from './grpc';
import { grpcCodeName } from '../grpc/service';
import { requestBodyHash } from './replay';
import type { Recording, RecordingDiffEntry } from './types';

const MAX_SHAPE_CHANGES = 20;
export const MAX_TEXT_BODY_CHARS = 256 * 1024;
export const MAX_JSON_PARSE_CHARS = 5 * 1024 * 1024;
const SLOWER_FACTOR = 2;
const MIN_SLOWER_MS = 50;

const CHANGE_ORDER: RecordingDiffEntry['change'][] = ['removed', 'added', 'status', 'count', 'shape', 'body', 'timing'];

// ------------------------------------------------------------------ routes

/** The origin, with ws / wss counted as http / https (a WebSocket on the API's host is not another origin). */
function originOf(url: string): string {
  const o = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(url)?.[1]?.toLowerCase() ?? '';
  return o.replace(/^ws(s?):/, 'http$1:');
}

interface RouteInfo {
  key: string; // sort + group key
  label: string; // "GET /users/{id}"
}

function routeOf(e: Exchange, withOrigin: boolean): RouteInfo {
  const method = e.method.toUpperCase();
  let template = routeTemplate(e.url);
  if (!withOrigin) {
    const o = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(template)?.[0];
    if (o) template = template.slice(o.length) || '/';
  }
  template = redactUrl(template);
  const op = e.graphql?.operationName ? ` (${e.graphql.operationName})` : '';
  if (e.kind === 'grpc') return { key: `${template}\u0000gRPC`, label: `gRPC ${template}` };
  if (e.kind === 'websocket') return { key: `${template}${op}\u0000WS`, label: `WS ${template}${op}` };
  if (e.kind === 'sse') return { key: `${template}${op}\u0000${method}\u0000SSE`, label: `${method} ${template}${op} (SSE)` };
  return { key: `${template}${op}\u0000${method}`, label: `${method} ${template}${op}` };
}

function groupByRoute(entries: Exchange[], withOrigin: boolean): Map<string, { label: string; items: Exchange[] }> {
  const groups = new Map<string, { label: string; items: Exchange[] }>();
  const ordered = entries.map((e, i) => ({ e, i })).sort((x, y) => x.e.startedAt - y.e.startedAt || x.i - y.i);
  for (const { e } of ordered) {
    const r = routeOf(e, withOrigin);
    const g = groups.get(r.key);
    if (g) g.items.push(e);
    else groups.set(r.key, { label: r.label, items: [e] });
  }
  return groups;
}

function needsOrigin(...lists: Exchange[][]): boolean {
  const origins = new Set<string>();
  for (const l of lists) for (const e of l) origins.add(originOf(e.url));
  return origins.size > 1;
}

export const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ------------------------------------------------------------------ JSON helpers

function jsonOf(b: Body | undefined): { ok: true; value: unknown } | { ok: false; text?: string } {
  if (!b || b.encoding !== 'utf8' || b.truncated) return { ok: false };
  const t = b.text.trim();
  if (!t) return { ok: false };
  if ((t.startsWith('{') || t.startsWith('[')) && t.length <= MAX_JSON_PARSE_CHARS) {
    try {
      return { ok: true, value: parseJsonSample(t) };
    } catch {
      // not JSON after all
    }
  }
  return { ok: false, text: b.text };
}

function typeName(s: Shape): string {
  if (s.kind === 'none') return s.nullable ? 'null' : 'empty';
  const k = s.kind === 'object' ? 'object' : s.kind === 'list' ? 'list' : s.kind === 'dynamic' ? 'mixed' : s.kind;
  return s.nullable ? `${k}?` : k;
}

const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

function isMapLike(s: Shape): boolean {
  return s.kind === 'object' && s.fields!.size > 0 && [...s.fields!.keys()].every((k) => isIdSegment(k));
}

function mapValue(s: Shape): Shape {
  return [...s.fields!.values()].reduce<Shape>((acc, f) => mergeShapes(acc, f.shape), { kind: 'none', nullable: false });
}

/** Shape differences between a and b at `path`, appended to `out` as readable lines. */
export function compareShapes(a: Shape, b: Shape, path: string, out: string[]): void {
  // `empty` = no information (only seen inside empty arrays)
  if ((a.kind === 'none' && !a.nullable) || (b.kind === 'none' && !b.nullable)) return;
  const where = path || '(root)';
  if (a.kind !== b.kind) {
    out.push(`type ${where}: ${typeName(a)} → ${typeName(b)}`);
    return;
  }
  if (a.nullable !== b.nullable && a.kind !== 'none') out.push(`type ${where}: ${typeName(a)} → ${typeName(b)}`);
  if (a.kind === 'list') {
    compareShapes(a.of!, b.of!, `${path}[]`, out);
    return;
  }
  if (a.kind !== 'object') return;
  if (isMapLike(a) && isMapLike(b)) {
    compareShapes(mapValue(a), mapValue(b), `${path}{}`, out);
    return;
  }
  const af = a.fields!;
  const bf = b.fields!;
  for (const [k, f] of af) if (!bf.has(k)) out.push(`-field ${join(path, k)} (${typeName(f.shape)})`);
  for (const [k, f] of bf) if (!af.has(k)) out.push(`+field ${join(path, k)} (${typeName(f.shape)})`);
  for (const [k, f] of af) {
    const g = bf.get(k);
    if (g) compareShapes(f.shape, g.shape, join(path, k), out);
  }
}

/** Leaf values of the same type that differ at paths present in both (count only; type changes are shape). */
function countValueChanges(a: unknown, b: unknown): number {
  if (a instanceof JsonDouble || b instanceof JsonDouble) {
    if (!(a instanceof JsonDouble && b instanceof JsonDouble)) return 0;
    return a.value === b.value ? 0 : 1;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    let n = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) n += countValueChanges(a[i], b[i]);
    return n;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    let n = 0;
    const bo = b as Record<string, unknown>;
    for (const [k, v] of Object.entries(a as Record<string, unknown>)) if (Object.prototype.hasOwnProperty.call(bo, k)) n += countValueChanges(v, bo[k]);
    return n;
  }
  if ((a && typeof a === 'object') || (b && typeof b === 'object') || typeof a !== typeof b) return 0;
  return a === b ? 0 : 1;
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function statuses(items: Exchange[]): string {
  const seen: number[] = [];
  for (const e of items) if (e.status !== undefined && !seen.includes(e.status)) seen.push(e.status);
  return seen.length ? seen.join('/') : 'no status';
}

const calls = (n: number) => `${n} call${n === 1 ? '' : 's'}`;

/** Exact request identity, for pairing responses of the same request across recordings. */
function requestKey(e: Exchange): string {
  return `${e.method.toUpperCase()} ${e.url} ${requestBodyHash(e.requestBody) ?? ''}`;
}

/** "OK", "UNAVAILABLE/OK" — the gRPC statuses of a route's calls, in first-seen order. */
function grpcStatuses(items: Exchange[]): string {
  const seen: string[] = [];
  for (const e of items) {
    const n = e.grpc?.statusCode !== undefined ? (grpcCodeName(e.grpc.statusCode) ?? String(e.grpc.statusCode)) : 'no status';
    if (!seen.includes(n)) seen.push(n);
  }
  return seen.join('/');
}

/** CONTRACTS §17.4: status, message counts and the first response message's JSON shape of a gRPC route. */
function grpcRouteChanges(route: string, a: Exchange[], b: Exchange[], grpc: RecordingGrpc | undefined): RecordingDiffEntry[] {
  const out: RecordingDiffEntry[] = [];
  const sa = grpcStatuses(a);
  const sb = grpcStatuses(b);
  if (sa !== sb) out.push({ route, change: 'status', detail: `gRPC ${sa} → ${sb}` });
  if (a.length !== b.length) out.push({ route, change: 'count', detail: `${a.length} → ${calls(b.length)}` });
  const per = (items: Exchange[]) => {
    let sent = 0;
    let received = 0;
    for (const e of items) {
      sent += e.grpc?.messagesSent ?? 0;
      received += e.grpc?.messagesReceived ?? 0;
    }
    return { sent, received };
  };
  const x = per(a);
  const y = per(b);
  if (x.sent !== y.sent || x.received !== y.received) {
    const parts = [];
    if (x.sent !== y.sent) parts.push(`sent ${x.sent} → ${y.sent}`);
    if (x.received !== y.received) parts.push(`received ${x.received} → ${y.received}`);
    out.push({ route, change: 'count', detail: `messages: ${parts.join(', ')}` });
  }
  const va = a.map((e) => firstResponseJson(e, grpc)).filter((v) => v !== undefined);
  const vb = b.map((e) => firstResponseJson(e, grpc)).filter((v) => v !== undefined);
  if (va.length && vb.length) {
    const lines: string[] = [];
    compareShapes(inferShape(va), inferShape(vb), '', lines);
    for (const l of lines.slice(0, MAX_SHAPE_CHANGES)) out.push({ route, change: 'shape', detail: l });
    if (lines.length > MAX_SHAPE_CHANGES) out.push({ route, change: 'shape', detail: `… and ${lines.length - MAX_SHAPE_CHANGES} more shape changes` });
  }
  const ma = median(a.flatMap((e) => (typeof e.durationMs === 'number' ? [e.durationMs] : [])));
  const mb = median(b.flatMap((e) => (typeof e.durationMs === 'number' ? [e.durationMs] : [])));
  if (ma !== undefined && mb !== undefined && mb > ma * SLOWER_FACTOR && mb - ma >= MIN_SLOWER_MS) {
    out.push({ route, change: 'timing', detail: `${Math.round(ma)} ms → ${Math.round(mb)} ms (median, ${(mb / Math.max(ma, 1)).toFixed(1)}× slower)` });
  }
  return out;
}

function routeChanges(route: string, a: Exchange[], b: Exchange[]): RecordingDiffEntry[] {
  const out: RecordingDiffEntry[] = [];
  const sa = statuses(a);
  const sb = statuses(b);
  if (sa !== sb) out.push({ route, change: 'status', detail: `${sa} → ${sb}` });
  if (a.length !== b.length) out.push({ route, change: 'count', detail: `${a.length} → ${calls(b.length)}` });

  // shape
  const ja = a.map((e) => jsonOf(e.responseBody));
  const jb = b.map((e) => jsonOf(e.responseBody));
  const va = ja.filter((x) => x.ok).map((x) => (x as { value: unknown }).value);
  const vb = jb.filter((x) => x.ok).map((x) => (x as { value: unknown }).value);
  const textA = ja.some((x) => !x.ok && x.text !== undefined);
  const textB = jb.some((x) => !x.ok && x.text !== undefined);
  if (va.length && vb.length) {
    const lines: string[] = [];
    compareShapes(inferShape(va), inferShape(vb), '', lines);
    for (const l of lines.slice(0, MAX_SHAPE_CHANGES)) out.push({ route, change: 'shape', detail: l });
    if (lines.length > MAX_SHAPE_CHANGES) out.push({ route, change: 'shape', detail: `… and ${lines.length - MAX_SHAPE_CHANGES} more shape changes` });
  } else if (va.length && textB && !vb.length) out.push({ route, change: 'shape', detail: 'response body: JSON → not JSON' });
  else if (vb.length && textA && !va.length) out.push({ route, change: 'shape', detail: 'response body: not JSON → JSON' });

  // body values: pair the same requests in order
  const queues = new Map<string, Exchange[]>();
  for (const e of b) {
    const k = requestKey(e);
    const q = queues.get(k);
    if (q) q.push(e);
    else queues.set(k, [e]);
  }
  let pairs = 0;
  let changedResponses = 0;
  let changedValues = 0;
  let allJson = true;
  for (const ea of a) {
    const eb = queues.get(requestKey(ea))?.shift();
    if (!eb) continue;
    const x = jsonOf(ea.responseBody);
    const y = jsonOf(eb.responseBody);
    pairs++;
    if (x.ok && y.ok) {
      const n = countValueChanges(x.value, y.value);
      if (n) {
        changedResponses++;
        changedValues += n;
      }
    } else {
      allJson = false;
      const ta = ea.responseBody ? `${ea.responseBody.encoding}:${ea.responseBody.text}` : '';
      const tb = eb.responseBody ? `${eb.responseBody.encoding}:${eb.responseBody.text}` : '';
      if (ta !== tb) changedResponses++;
    }
  }
  if (changedResponses) {
    const of = `${changedResponses} of ${pairs} response${pairs === 1 ? '' : 's'}`;
    out.push({
      route,
      change: 'body',
      detail: allJson ? `${changedValues} value${changedValues === 1 ? '' : 's'} changed in ${of}` : `${of} changed`,
    });
  }

  if (a.some((e) => e.kind) || b.some((e) => e.kind)) out.push(...frameChanges(route, a, b));

  // timing
  const ma = median(a.flatMap((e) => (typeof e.durationMs === 'number' ? [e.durationMs] : [])));
  const mb = median(b.flatMap((e) => (typeof e.durationMs === 'number' ? [e.durationMs] : [])));
  if (ma !== undefined && mb !== undefined && mb > ma * SLOWER_FACTOR && mb - ma >= MIN_SLOWER_MS) {
    out.push({ route, change: 'timing', detail: `${Math.round(ma)} ms → ${Math.round(mb)} ms (median, ${(mb / Math.max(ma, 1)).toFixed(1)}× slower)` });
  }
  return out;
}

const SSE_EVENT = /^event /;

/** CONTRACTS §14.5: frame counts, message types and close codes of a WebSocket / SSE route. */
function frameChanges(route: string, a: Exchange[], b: Exchange[]): RecordingDiffEntry[] {
  const out: RecordingDiffEntry[] = [];
  const x = frameSummary(a);
  const y = frameSummary(b);
  const ca = x.closeCodes.join('/');
  const cb = y.closeCodes.join('/');
  if (ca !== cb) out.push({ route, change: 'status', detail: `close ${ca || 'no code'} → ${cb || 'no code'}` });
  if (x.sent !== y.sent || x.received !== y.received) {
    const parts = [];
    if (x.sent || y.sent) parts.push(`sent ${x.sent} → ${y.sent}`);
    if (x.received || y.received) parts.push(`received ${x.received} → ${y.received}`);
    const dropped = x.dropped || y.dropped ? `; older frames not recorded: ${x.dropped} → ${y.dropped}` : '';
    out.push({ route, change: 'count', detail: `frames: ${x.sent + x.received} → ${y.sent + y.received} (${parts.join(', ')}${dropped})` });
  }
  const label = (t: string) => (SSE_EVENT.test(t) ? `SSE ${t}` : `message type ${t}`);
  for (const t of [...x.types].sort()) if (!y.types.has(t)) out.push({ route, change: 'shape', detail: `-${label(t)}` });
  for (const t of [...y.types].sort()) if (!x.types.has(t)) out.push({ route, change: 'shape', detail: `+${label(t)}` });
  return out;
}

/** Changes from recording `a` to recording `b`, ordered by route, then by kind of change. */
export function diff(a: Recording, b: Recording, grpc?: RecordingGrpc): RecordingDiffEntry[] {
  const withOrigin = needsOrigin(a.entries, b.entries);
  const ga = groupByRoute(a.entries, withOrigin);
  const gb = groupByRoute(b.entries, withOrigin);
  const keys = [...new Set([...ga.keys(), ...gb.keys()])].sort(byKey);
  const out: RecordingDiffEntry[] = [];
  for (const k of keys) {
    const x = ga.get(k);
    const y = gb.get(k);
    const st = (items: Exchange[]) => (items[0]?.kind === 'grpc' ? `gRPC ${grpcStatuses(items)}` : statuses(items));
    if (x && !y) out.push({ route: x.label, change: 'removed', detail: `${calls(x.items.length)}, ${st(x.items)}` });
    else if (!x && y) out.push({ route: y.label, change: 'added', detail: `${calls(y.items.length)}, ${st(y.items)}` });
    else if (x && y) {
      const changes = x.items[0]?.kind === 'grpc' ? grpcRouteChanges(x.label, x.items, y.items, grpc) : routeChanges(x.label, x.items, y.items);
      changes.sort((p, q) => CHANGE_ORDER.indexOf(p.change) - CHANGE_ORDER.indexOf(q.change));
      out.push(...changes);
    }
  }
  return out;
}

// ------------------------------------------------------------------ diffText

export const VOLATILE_HEADERS = new Set([
  'date', 'age', 'expires', 'last-modified', 'etag', 'content-length', 'x-request-id', 'request-id', 'x-correlation-id',
  'correlation-id', 'x-trace-id', 'x-span-id', 'traceparent', 'tracestate', 'sentry-trace', 'baggage', 'x-cloud-trace-context',
  'x-amzn-requestid', 'x-amzn-trace-id', 'x-amz-cf-id', 'x-amz-cf-pop', 'x-amz-request-id', 'x-amz-id-2', 'apigw-requestid',
  'cf-ray', 'x-cache', 'x-cache-hits', 'x-served-by', 'x-timer', 'via', 'server-timing', 'x-runtime', 'x-response-time',
  'x-envoy-upstream-service-time', 'x-github-request-id', 'report-to', 'nel', 'alt-svc', 'x-ratelimit-remaining',
  'x-ratelimit-reset', 'ratelimit-remaining', 'ratelimit-reset', 'if-none-match', 'if-modified-since', 'x-powered-by-request',
  'sec-websocket-key', 'sec-websocket-accept', 'last-event-id',
]);
export const VOLATILE_PREFIX = /^x-b3-/;

/** Cookie header values without their values: `a=1; b=2` → `a=…; b=…` (set-cookie: name and attributes kept). */
export function cookieNames(name: string, value: string): string {
  if (name === 'set-cookie') {
    const [pair, ...attrs] = value.split(';');
    const n = pair.split('=')[0].trim();
    const kept = attrs.map((x) => x.trim()).filter((x) => x && !/^(expires|max-age)=/i.test(x)).map(redactUrlsIn);
    return [`${n}=…`, ...kept].join('; ');
  }
  return value
    .split(';')
    .map((p) => p.split('=')[0].trim())
    .filter(Boolean)
    .map((n) => `${n}=…`)
    .join('; ');
}

function headerLines(h: Record<string, string | string[]> | undefined): string[] {
  const kept: Record<string, string | string[]> = {};
  const cookies: string[] = [];
  for (const [k, v] of Object.entries(h ?? {})) {
    const n = k.toLowerCase();
    if (VOLATILE_HEADERS.has(n) || VOLATILE_PREFIX.test(n)) continue;
    if (n === 'cookie' || n === 'set-cookie') {
      for (const x of Array.isArray(v) ? v : [v]) cookies.push(`${n}: ${cookieNames(n, x)}`);
      continue;
    }
    Object.defineProperty(kept, n, { value: v, enumerable: true, writable: true, configurable: true });
  }
  const lines: string[] = [];
  for (const [k, v] of Object.entries(redactHeaders(kept) ?? {})) for (const x of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${x}`);
  return [...lines, ...cookies.sort()].sort(byKey);
}

export function bodyLines(b: Body | undefined, headers: Record<string, string | string[]> | undefined): string[] {
  if (!b) return [];
  if (b.encoding === 'base64') {
    const bytes = Buffer.from(b.text, 'base64');
    const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    return [`[binary ${bytes.length} bytes, sha256 ${sha}…${b.truncated ? ', truncated' : ''}]`];
  }
  if (!b.text) return [];
  return textLines(redactBodyText(b.text, headers), !!b.truncated);
}

/** The lines of a text body that is already redacted: JSON laid out, at most MAX_TEXT_BODY_CHARS characters. */
export function textLines(body: string, truncated: boolean): string[] {
  let text = body;
  let length: number | undefined;
  const t = text.trim();
  if ((t.startsWith('{') || t.startsWith('[')) && t.length <= MAX_JSON_PARSE_CHARS && !truncated) {
    try {
      ({ text, length } = prettyJsonStart(t, MAX_TEXT_BODY_CHARS)); // no \r in it: only allowed between the tokens
    } catch {
      // not JSON: as is
    }
  }
  if (length === undefined) {
    text = text.replace(/\r\n?/g, '\n');
    length = text.length;
  }
  const lines = text.slice(0, MAX_TEXT_BODY_CHARS).split('\n');
  if (length > MAX_TEXT_BODY_CHARS) lines.push(`[… ${length - MAX_TEXT_BODY_CHARS} more characters]`);
  if (truncated) lines.push('[truncated at the 5 MB capture limit]');
  return lines;
}

/** Normalised, stable text of a recording for a side-by-side `vscode.diff`. */
export function diffText(rec: Recording): string {
  const withOrigin = needsOrigin(rec.entries);
  const groups = groupByRoute(rec.entries, withOrigin);
  const out: string[] = [`Recording: ${rec.name}`, `${rec.entries.length} exchange${rec.entries.length === 1 ? '' : 's'}${rec.redacted ? ' (saved redacted)' : ''}`, ''];
  const indent = (l: string) => (l ? `    ${l}` : '');
  for (const k of [...groups.keys()].sort(byKey)) {
    const g = groups.get(k)!;
    out.push(`=== ${g.label} — ${calls(g.items.length)}`, '');
    for (const e of g.items) {
      out.push(`${e.method.toUpperCase()} ${redactUrl(e.url)}`);
      out.push(...headerLines(e.requestHeaders).map(indent));
      const rq = bodyLines(e.requestBody, e.requestHeaders);
      if (rq.length) out.push('', ...rq.map(indent));
      out.push(`→ ${e.status ?? 'no status'}${e.state === 'mocked' ? ' (mocked)' : ''}${e.kind === 'grpc' && e.grpc?.statusCode !== undefined ? `, gRPC ${e.grpc.statusCode} ${grpcCodeName(e.grpc.statusCode)}` : ''}`);
      out.push(...headerLines(e.responseHeaders).map(indent));
      const rs = bodyLines(e.responseBody, e.responseHeaders);
      if (rs.length) out.push('', ...rs.map(indent));
      if (e.kind) out.push('', ...frameLines(e).map(indent));
      out.push('');
    }
  }
  return out.join('\n');
}
