// Request → source traces (CONTRACTS §9.1/§9.2). The generated entry tags each request with an opaque
// `x-fi-id` header and posts the call-site stack out of band to a host that never resolves; the proxy
// answers that host itself and joins the two. Both arrival orders work; both sides wait bounded.
import type { SourceInfo } from './types';
import { toSourceInfo } from './source';

/** Answered locally by the proxy (any scheme/port): 204, never forwarded, never recorded. */
export const TRACE_HOST = 'trace.flutter-intercept.invalid';
export const TRACE_PATH = '/v1/traces';
/** Request header carrying the trace id; stripped before anything goes upstream and from recordings. */
export const TRACE_HEADER = 'x-fi-id';
export const TRACE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Bounds (CONTRACTS §9.2): at most this many waiting entries per side, for at most this long. */
export const TRACE_PENDING_MAX = 2000;
export const TRACE_PENDING_MS = 60_000;
/** Trace POST body limit; larger (or content-encoded) bodies are ignored. */
export const TRACE_BODY_MAX = 1024 * 1024;
const MAX_STACK_CHARS = 16 * 1024;
/** CONTRACTS §26.5: longest screen name kept. */
export const MAX_SCREEN_CHARS = 200;
/** CONTRACTS §27.2: runs whose app is remembered; the ones heard last stay. */
export const TRACE_RUNS_MAX = 500;
/** The entry batches ≤ 50 per POST (CONTRACTS §9.1); more are ignored (REVIEW-3 #2). */
export const MAX_TRACES_PER_POST = 50;
/** Raw stacks waiting for their exchange: total characters kept (oldest evicted first). */
export const TRACE_PENDING_CHARS = 8 * 1024 * 1024;

export function isTraceHost(hostname: string): boolean {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '') === TRACE_HOST;
}

export function isTraceUrl(url: string): boolean {
  try {
    return isTraceHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** What the entry says about one request (CONTRACTS §9.1, §26.5, §27.2). */
export interface TraceEntry {
  stack: string;
  /** Name of the route on screen when the request was made. */
  screen?: string;
  /** Which start of the app's main isolate made it (the id's prefix). */
  run?: string;
  /** `<os>:<pid>` of the app's process. */
  app?: string;
}

/** CONTRACTS §27.2: `<os>:<pid>`, as Exchange.app holds it. */
export const APP_ID_RE = /^[a-z]{1,20}:[1-9]\d{0,9}$/;

/** The `app` of a trace POST: undefined for anything but a plain os name and a process id. */
function appId(v: unknown): string | undefined {
  const { os, pid } = (v ?? {}) as { os?: unknown; pid?: unknown };
  if (typeof os !== 'string' || !/^[a-z]{1,20}$/.test(os)) return undefined;
  return typeof pid === 'number' && Number.isInteger(pid) && pid >= 1 && pid <= 0x7fffffff ? `${os}:${pid}` : undefined;
}

/** C0, DEL, C1, U+2028 / U+2029 and bidi controls: they can make a name read differently from what it is. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A copy: what `slice` / `trim` return keeps the whole text they were cut from alive (a POST is ≤ 1 MB). */
const copied = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');

/**
 * A screen name from the app: plain text on one line, ≤ MAX_SCREEN_CHARS, without arguments (cut at the first `?` or `#`:
 * tokens travel there); undefined when nothing is left.
 */
export function cleanScreen(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const args = v.search(/[?#]/);
  let s = (args < 0 ? v : v.slice(0, args)).replace(UNPRINTABLE, '').trim();
  if (s.length > MAX_SCREEN_CHARS) {
    const last = s.charCodeAt(MAX_SCREEN_CHARS - 1);
    s = s.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_SCREEN_CHARS - 1 : MAX_SCREEN_CHARS); // never half a character
  }
  return s ? copied(s) : undefined;
}

/** `<run>-<n>` → run: the entry's id prefix is made once per isolate. */
function runOf(id: string): string | undefined {
  const i = id.lastIndexOf('-');
  return i > 0 ? id.slice(0, i) : undefined;
}

/**
 * Parse a trace POST body: `{"traces":[{"id","stack","screen"?}],"main"?:true,"app"?:{"os","pid"}}`. `run` only for the
 * main isolate (`main`): a background isolate's ids say nothing about a restart. Invalid input → []. Never throws.
 */
export function parseTraceBody(body: Buffer): Array<{ id: string } & TraceEntry> {
  if (body.length === 0 || body.length > TRACE_BODY_MAX) return [];
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    return [];
  }
  const list = (json as { traces?: unknown })?.traces;
  if (!Array.isArray(list)) return [];
  const main = (json as { main?: unknown }).main === true;
  const app = appId((json as { app?: unknown }).app);
  const out: Array<{ id: string } & TraceEntry> = [];
  for (const t of list.slice(0, MAX_TRACES_PER_POST)) {
    const id = (t as { id?: unknown })?.id;
    const stack = (t as { stack?: unknown })?.stack;
    if (typeof id === 'string' && TRACE_ID_RE.test(id) && typeof stack === 'string') {
      const screen = cleanScreen((t as { screen?: unknown }).screen);
      const run = main ? runOf(id) : undefined;
      out.push({
        id,
        stack: stack.length > MAX_STACK_CHARS ? copied(stack.slice(0, MAX_STACK_CHARS)) : stack,
        ...(screen !== undefined ? { screen } : {}),
        ...(run !== undefined ? { run } : {}),
        ...(app !== undefined ? { app } : {}),
      });
    }
  }
  return out;
}

/** Insertion-ordered map with a size cap, an optional weight budget and a TTL; oldest entries go first. */
class Pending<V> {
  private readonly map = new Map<string, { v: V; at: number; w: number }>();
  private weight = 0;
  constructor(
    private readonly max: number,
    private readonly ttlMs: number,
    private readonly maxWeight = Infinity,
    private readonly weigh: (v: V) => number = () => 0,
  ) {}

  get size(): number {
    return this.map.size;
  }

  get(key: string, now = Date.now()): V | undefined {
    this.prune(now);
    return this.map.get(key)?.v;
  }

  set(key: string, v: V, now = Date.now()): void {
    this.delete(key); // re-insert at the end (fresh)
    const w = this.weigh(v);
    this.map.set(key, { v, at: now, w });
    this.weight += w;
    this.prune(now);
  }

  take(key: string, now = Date.now()): V | undefined {
    const v = this.get(key, now);
    this.delete(key);
    return v;
  }

  clear(): void {
    this.map.clear();
    this.weight = 0;
  }

  private delete(key: string): void {
    const e = this.map.get(key);
    if (!e) return;
    this.weight -= e.w;
    this.map.delete(key);
  }

  private prune(now: number): void {
    for (const [k, e] of this.map) {
      if (this.map.size > this.max || this.weight > this.maxWeight || now - e.at > this.ttlMs) this.delete(k);
      else break;
    }
  }
}

/** What a trace sets on the exchange it meets. */
export interface JoinedTrace {
  source: SourceInfo;
  screen?: string;
  run?: string;
  app?: string;
}

const joined = (t: TraceEntry, appPackages: readonly string[]): JoinedTrace => {
  const source = toSourceInfo(t.stack, appPackages);
  // The exchange keeps these for as long as it is listed, not the whole stack with them.
  for (const f of source.frames) {
    f.fn = copied(f.fn);
    f.uri = copied(f.uri);
  }
  return {
    source,
    ...(t.screen !== undefined ? { screen: t.screen } : {}),
    ...(t.run !== undefined ? { run: t.run } : {}),
    ...(t.app !== undefined ? { app: t.app } : {}),
  };
};

/**
 * Joins traces and exchanges. Traces are kept RAW (bounded by count, total size and TTL) and parsed only
 * when they meet an exchange, so posting traces nobody asks for costs no parsing (REVIEW-3 #2). A trace is
 * kept for its full TTL after it met an exchange, because a redirect followed by dart:io re-sends the same
 * headers (same `x-fi-id`) on a new exchange.
 */
export class TraceJoin {
  private readonly traces: Pending<TraceEntry>;
  private readonly waiting: Pending<string[]>;
  /** Id prefix (one per isolate) → app, the one heard last at the end. `used`: a request came with it, not only traces. */
  private readonly apps = new Map<string, { app: string; used: boolean }>();

  constructor(max = TRACE_PENDING_MAX, ttlMs = TRACE_PENDING_MS, maxChars = TRACE_PENDING_CHARS) {
    this.traces = new Pending(max, ttlMs, maxChars, (t) => t.stack.length + (t.screen?.length ?? 0));
    this.waiting = new Pending(max, ttlMs);
  }

  /** Sizes, for tests. */
  get pending(): { traces: number; exchanges: number } {
    return { traces: this.traces.size, exchanges: this.waiting.size };
  }

  /** An exchange carrying `traceId` was recorded: what the trace says if it is already in, else it waits. */
  exchange(traceId: string, exchangeId: string, appPackages: readonly string[] = [], now = Date.now()): JoinedTrace | undefined {
    const known = this.apps.get(runOf(traceId) ?? '');
    if (known) known.used = true;
    const t = this.traces.get(traceId, now);
    if (t !== undefined) return joined(t, appPackages);
    const ids = this.waiting.get(traceId, now) ?? [];
    if (ids.length < 16) this.waiting.set(traceId, [...ids, exchangeId], now);
    return undefined;
  }

  /**
   * A trace arrived. If exchanges were waiting for it: their ids and what it says; else it is stored
   * raw (`info` undefined, nothing parsed).
   */
  trace(
    traceId: string,
    trace: TraceEntry,
    appPackages: readonly string[],
    now = Date.now(),
  ): { info?: JoinedTrace; exchangeIds: string[] } {
    const { stack, screen, run, app } = trace;
    this.traces.set(traceId, { stack, screen, run, app }, now);
    const exchangeIds = this.waiting.take(traceId, now) ?? [];
    if (app !== undefined) this.heard(traceId, app, exchangeIds.length > 0);
    return exchangeIds.length ? { info: joined(trace, appPackages), exchangeIds } : { exchangeIds };
  }

  /** Over the limit a run without any request goes first: anybody on this machine can post traces, a web page too. */
  private heard(traceId: string, app: string, used: boolean): void {
    const run = runOf(traceId);
    if (run === undefined) return;
    const before = this.apps.get(run);
    this.apps.delete(run);
    this.apps.set(run, { app, used: used || !!before?.used });
    if (this.apps.size <= TRACE_RUNS_MAX) return;
    for (const [id, r] of this.apps) if (!r.used && id !== run) return void this.apps.delete(id);
    this.apps.delete(this.apps.keys().next().value!);
  }

  /** CONTRACTS §27.2: the app of a request from its `x-fi-id`, before its own trace is in: earlier traces of the isolate named it. */
  appOf(traceId: string): string | undefined {
    const run = runOf(traceId);
    return run === undefined ? undefined : this.apps.get(run)?.app;
  }

  clear(): void {
    this.traces.clear();
    this.waiting.clear();
    this.apps.clear();
  }
}
