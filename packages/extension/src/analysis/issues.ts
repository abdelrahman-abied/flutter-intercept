/**
 * Duplicate requests and N+1 (CONTRACTS §25.4). Pure: exchanges in, issues out, never throws on odd traffic.
 *
 * - **Considered**: the app's own HTTP(S) requests, finished or still open. Not: `initiator`, `browserInternal`, `kind`,
 *   OPTIONS, `Range` requests (one file in pieces), media and font responses (an unanswered request is judged by its file extension, so a page of images does
 *   not show up while it loads).
 * - **duplicate**: requests with the same method, URL and body that overlap in time, or `duplicateMin` of them within
 *   `duplicateWindowMs`. Every failed attempt excuses one later identical request (its retry); 304 answers are left out.
 * - **n+1**: a chain of requests (each ≤ `nPlusOneGapMs` after the one before) with one method, origin, route template
 *   and call site, to `nPlusOneMin` URLs that differ in an id segment or in one query parameter that is neither paging nor
 *   search text (searching while the user types is no N+1).
 *
 * A parameter that is only there to get past a cache (`_=<ms>`, `cb=…`, a time in `t` / `ts`) counts for neither, nor does
 * a page number in the path (`/page/2`) for an N+1. URLs over MAX_URL_CHARS are left out (REVIEW-17 #9, #10).
 *
 * One issue per id (kind, method, origin, route, call site): when the same thing happens again later, its requests are
 * added to that issue, and the first request of each burst is not counted as extra.
 */
import { createHash } from 'crypto';
import type { Body, Exchange } from '@flutter-intercept/proxy';
import { redactUrl } from '../agent/redact';
import { routeTemplate } from '../codegen/route';
import { fieldWords } from '../mocks/secrets';
import { requestBodyHash } from '../recordings/replay';
import type { TrafficIssue } from '../ui/protocol';

export type { TrafficIssue } from '../ui/protocol';

export const ISSUE_DEFAULTS = { duplicateMin: 3, duplicateWindowMs: 2000, nPlusOneMin: 5, nPlusOneGapMs: 1000, maxIssues: 100 };

/** N+1 without a known call site needs more evidence. */
const N_PLUS_ONE_MIN_WITHOUT_SOURCE = 10;
const MAX_IDS = 200;
const MAX_ROUTE_CHARS = 500;
/** URLs with more parameters are only compared by path. */
const MAX_PARAMS = 16;
/** Longer URLs are not looked at: the analysis runs every second while traffic flows. */
const MAX_URL_CHARS = 4096;
/**
 * `durationMs` is taken after the answer was passed on, so an identical request the app sends right after an answer can
 * seem to start a moment before it. This much (at most a tenth of the duration) is not an overlap.
 */
const FINISH_LAG_MS = 5;

const PAGING = new Set(['page', 'offset', 'cursor', 'limit', 'skip', 'after', 'before', 'start']);
/** Search text: each key press asks again, and no list of ids could replace that. */
const SEARCH = new Set(['q', 'query', 'search', 'term', 'keyword', 'prefix']);
/** Parameters that only get a request past a cache: any value, or only a time. */
const CACHE_BUSTER = /^(?:_|cb|_cb|nocache|cache_?bust(?:er)?|rnd|rand|random|nonce)$/i;
const TIME_BUSTER = /^_?(?:t|ts|time|timestamp)$/i;
const TIME_VALUE = /^\d{10,19}$/;
/** `/page/2`, `/offset/40`: a list read page by page. */
const PATH_PAGE = /\/(page|pages|offset|cursor|skip|start)\/\d+(?=\/|$)/gi;
const RETRY_STATUS = new Set([401, 408, 429]);
const MEDIA_TYPE = /^(?:image|video|audio|font)\/|^application\/(?:x-)?font-|^application\/vnd\.ms-fontobject/;
const MEDIA_FILE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|mp4|m4v|mov|webm|mp3|m4a|aac|ogg|wav|woff2?|ttf|otf|eot)$/i;

interface Target {
  origin: string;
  host: string;
  path: string;
  query: string; // with its "?", without cache busters
  template: string; // path only
  /** The path without page numbers: what an N+1 is told apart by. */
  place: string;
  params?: [string, string][];
}

interface Site {
  key: string;
  frame: number;
  fn: string;
  location: string;
}

interface Item {
  e: Exchange;
  order: number;
  start: number;
  /** When the app had its answer; Infinity while it waits. */
  answered: number;
  method: string;
  target: Target;
  site?: Site;
  retry: boolean;
}

interface Draft {
  kind: TrafficIssue['kind'];
  method: string;
  target: Target;
  route: string;
  site?: Site;
  /** One per burst, each oldest first. */
  runs: Item[][];
  last: number;
}

type Limits = typeof ISSUE_DEFAULTS;

function limitsOf(opts: Partial<Limits> | undefined): Limits {
  const pick = (k: keyof Limits, min: number) => {
    const v = opts?.[k];
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(min, v) : ISSUE_DEFAULTS[k];
  };
  return {
    duplicateMin: pick('duplicateMin', 2),
    duplicateWindowMs: pick('duplicateWindowMs', 0),
    nPlusOneMin: pick('nPlusOneMin', 2),
    nPlusOneGapMs: pick('nPlusOneGapMs', 0),
    maxIssues: pick('maxIssues', 0),
  };
}

// ------------------------------------------------------------------ what is considered

const isOpen = (e: Exchange) => e.state === 'pending' || e.state === 'paused-request' || e.state === 'paused-response';

/** Failed the way that makes an app try again. A blocked request without a status is a reset connection to the app. */
function isFailure(e: Exchange): boolean {
  if (isOpen(e)) return false;
  if (e.state === 'error' || (e.state === 'blocked' && e.status === undefined)) return true;
  return typeof e.status === 'number' && (e.status >= 500 || RETRY_STATUS.has(e.status));
}

/** One file read in pieces: the same URL again and again on purpose. */
function isPartial(h: Exchange['requestHeaders'] | undefined): boolean {
  if (!h || typeof h !== 'object') return false;
  for (const k of Object.keys(h)) if (k.length === 5 && k.toLowerCase() === 'range') return true;
  return false;
}

function contentType(h: Exchange['responseHeaders']): string {
  if (!h || typeof h !== 'object') return '';
  for (const k of Object.keys(h)) {
    if (k.length !== 12 || k.toLowerCase() !== 'content-type') continue;
    const v: unknown = h[k];
    const s: unknown = Array.isArray(v) ? v[0] : v;
    return typeof s === 'string' ? s.trim().toLowerCase() : '';
  }
  return '';
}

/** An http(s) URL in parts, or undefined. The user info is dropped here and never comes back. */
function targetOf(url: string): Target | undefined {
  const m = /^(https?):\/\/([^/?#\\]*)([^?#]*)(\?[^#]*)?/i.exec(url);
  if (!m) return undefined;
  const scheme = m[1].toLowerCase();
  const host = m[2].slice(m[2].lastIndexOf('@') + 1).toLowerCase().replace(scheme === 'https' ? /:443$/ : /:80$/, '');
  if (!/^(?:\[[0-9a-f:.]+\]|[^\s:@[\]]+)(?::\d{1,5})?$/.test(host)) return undefined;
  const path = m[3] || '/';
  return { origin: `${scheme}://${host}`, host, path, query: withoutCacheBusters(m[4] ?? ''), template: routeTemplate(path), place: path.replace(PATH_PAGE, '/$1/*') };
}

function withoutCacheBusters(query: string): string {
  if (query.length < 2) return '';
  const all = query.slice(1).split('&');
  const kept = all.filter((part) => {
    const eq = part.indexOf('=');
    const name = eq === -1 ? part : part.slice(0, eq);
    return !CACHE_BUSTER.test(name) && !(TIME_BUSTER.test(name) && TIME_VALUE.test(part.slice(name.length + 1)));
  });
  return kept.length === all.length ? query : kept.length ? `?${kept.join('&')}` : '';
}

/** The GraphQL operation: one endpoint answers them all, so an issue is about one of them. */
function operationOf(e: Exchange): string {
  const name: unknown = e.graphql?.operationName;
  return typeof name === 'string' && /^[_A-Za-z][_0-9A-Za-z]{0,99}$/.test(name) ? ` (${name})` : '';
}

/** The app's call site: function and place, as the panel shows it. */
function siteOf(e: Exchange): Site | undefined {
  const frame = e.source?.appFrame;
  const frames: unknown = e.source?.frames;
  if (typeof frame !== 'number' || !Array.isArray(frames)) return undefined;
  const f = frames[frame] as { fn?: unknown; uri?: unknown; line?: unknown; column?: unknown } | undefined;
  if (!f || typeof f.fn !== 'string' || typeof f.uri !== 'string') return undefined;
  const line = typeof f.line === 'number' ? `:${f.line}${typeof f.column === 'number' ? `:${f.column}` : ''}` : '';
  const location = `${f.uri}${line}`;
  return { key: `${f.fn}\n${location}`, frame, fn: f.fn, location };
}

/** The exchanges that count, oldest first. */
function consider(exchanges: readonly Exchange[]): Item[] {
  const items: Item[] = [];
  const seen = new Set<string>();
  const targets = new Map<string, Target | undefined>();
  for (const e of exchanges) {
    if (!e || typeof e.id !== 'string' || typeof e.url !== 'string' || typeof e.method !== 'string' || !Number.isFinite(e.startedAt)) continue;
    if (e.initiator || e.browserInternal || e.kind || e.url.length > MAX_URL_CHARS || seen.has(e.id)) continue;
    const method = e.method.toUpperCase();
    if (method === 'OPTIONS' || isPartial(e.requestHeaders)) continue;
    let target = targets.get(e.url);
    if (!target) {
      if (targets.has(e.url)) continue;
      target = targetOf(e.url);
      targets.set(e.url, target);
      if (!target) continue;
    }
    const ct = contentType(e.responseHeaders);
    if (ct ? MEDIA_TYPE.test(ct) : MEDIA_FILE.test(target.path)) continue;
    seen.add(e.id);
    const ms = typeof e.durationMs === 'number' && e.durationMs > 0 && Number.isFinite(e.durationMs) ? e.durationMs : 0;
    items.push({
      e,
      order: items.length,
      start: e.startedAt,
      answered: isOpen(e) ? Infinity : e.startedAt + ms - Math.min(FINISH_LAG_MS, ms / 10),
      method,
      target,
      site: siteOf(e),
      retry: false,
    });
  }
  return items.sort(byStart);
}

const byStart = (a: Item, b: Item) => a.start - b.start || a.order - b.order;

function groupBy(items: Iterable<Item>, keyOf: (x: Item) => string): Item[][] {
  const groups = new Map<string, Item[]>();
  for (const x of items) {
    const k = keyOf(x);
    const g = groups.get(k);
    if (g) g.push(x);
    else groups.set(k, [x]);
  }
  return [...groups.values()];
}

// ------------------------------------------------------------------ body hashes

const MAX_HASHES = 2000;
/**
 * Hashes of final exchanges by id, oldest dropped first. An entry answers only for the body it was made from: an id
 * used again (another session, a changed record) with another body never gets the old hash. The body is held weakly.
 */
const hashes = new Map<string, { startedAt: number; body: WeakRef<Body>; hash: string }>();

function bodyHash(e: Exchange, body: Body): string {
  const known = hashes.get(e.id);
  if (known && known.startedAt === e.startedAt) {
    const b = known.body.deref();
    if (b && (b === body || (b.encoding === body.encoding && b.text === body.text))) return known.hash;
  }
  const hash = requestBodyHash(body) ?? '';
  if (!isOpen(e)) {
    hashes.delete(e.id);
    if (hashes.size >= MAX_HASHES) hashes.delete(hashes.keys().next().value as string);
    hashes.set(e.id, { startedAt: e.startedAt, body: new WeakRef(body), hash });
  }
  return hash;
}

const textOf = (b: Body | undefined): string => (b && typeof b.text === 'string' ? b.text : '');

/**
 * What a body can be told apart by without reading it. A truncated body is only known in part: it is equal to another
 * only when both were cut, the kept text (length here, content in the hash) is equal, and so is the declared length.
 */
function bodySize(e: Exchange): string {
  const b = e.requestBody;
  const text = textOf(b);
  if (!b || !text) return '';
  if (!b.truncated) return `${b.encoding}:${text.length}`;
  let declared = '';
  for (const [k, v] of Object.entries(e.requestHeaders ?? {})) if (k.toLowerCase() === 'content-length') declared = String(v);
  return `${b.encoding}:${text.length}:cut:${declared}`;
}

/** Groups of ≥ 2 identical requests. Bodies are hashed only when URL and body size are the same. */
function identicalRequests(items: Item[]): Item[][] {
  const out: Item[][] = [];
  const answered = items.filter((x) => x.e.status !== 304);
  for (const g of groupBy(answered, (x) => `${x.method}\n${x.target.origin}${x.target.path}${x.target.query}`)) {
    if (g.length < 2) continue;
    for (const same of groupBy(g, (x) => bodySize(x.e))) {
      if (same.length < 2) continue;
      if (!textOf(same[0].e.requestBody)) out.push(same);
      else for (const s of groupBy(same, (x) => bodyHash(x.e, x.e.requestBody!))) if (s.length > 1) out.push(s);
    }
  }
  return out;
}

// ------------------------------------------------------------------ duplicates

/** Marks the retries among identical requests: each failure excuses one request sent after it. */
function markRetries(items: Item[]): void {
  const failures = items.filter((x) => isFailure(x.e)).map((x) => Math.max(x.answered, x.start + 0.5)); // never before itself
  if (!failures.length) return;
  failures.sort((a, b) => a - b);
  let next = 0;
  let unused = 0;
  for (const x of items) {
    while (next < failures.length && failures[next] <= x.start) {
      next++;
      unused++;
    }
    if (unused > 0) {
      x.retry = true;
      unused--;
    }
  }
}

/** The bursts among identical requests (oldest first): the first request, then those that were not needed. */
function duplicateRuns(items: Item[], o: Limits): Item[][] {
  markRetries(items);
  const sent: number[] = []; // requests up to here that are not retries
  for (const [i, x] of items.entries()) sent.push((i ? sent[i - 1] : 0) + (x.retry ? 0 : 1));
  const enough = (from: number, to: number, min: number) => 1 + sent[to] - sent[from] >= min;

  const ranges: [number, number][] = [];
  // sent before an earlier one was answered
  let from = 0;
  let answered = items[0].answered;
  for (let i = 1; i <= items.length; i++) {
    if (i < items.length && items[i].start < answered) {
      answered = Math.max(answered, items[i].answered);
      continue;
    }
    if (enough(from, i - 1, 2)) ranges.push([from, i - 1]);
    if (i === items.length) break;
    from = i;
    answered = items[i].answered;
  }
  // too many within the window
  let lo = 0;
  for (let i = 1; i < items.length; i++) {
    while (items[i].start - items[lo].start > o.duplicateWindowMs) lo++;
    if (enough(lo, i, o.duplicateMin)) ranges.push([lo, i]);
  }

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const p = merged[merged.length - 1];
    if (p && r[0] <= p[1]) p[1] = Math.max(p[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged.map(([a, b]) => items.slice(a, b + 1).filter((x, i) => i === 0 || !x.retry));
}

/** The call site all of them share. A request whose trace is not known (yet) does not count against it. */
function commonSite(run: Item[]): Site | undefined {
  const first = run.find((x) => x.site)?.site;
  return first && run.every((x) => !x.site || x.site.key === first.key) ? first : undefined;
}

// ------------------------------------------------------------------ N+1

/** Not the id of an N+1. `pageToken`, `page_size` and `start_index` are paging too. */
function isPagingOrSearch(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName);
  } catch {
    // as sent
  }
  return fieldWords(name).some((w) => PAGING.has(w) || SEARCH.has(w));
}

/** The parameters that are neither paging nor search text, by name; repeated ones as one value. */
function paramsOf(t: Target): [string, string][] {
  if (t.params) return t.params;
  const byName = new Map<string, string>();
  for (const part of t.query.slice(1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const name = eq === -1 ? part : part.slice(0, eq);
    const before = byName.get(name);
    byName.set(name, before === undefined ? part.slice(name.length) : `${before}&${part.slice(name.length)}`);
    if (byName.size > MAX_PARAMS) return (t.params = []);
  }
  return (t.params = [...byName].filter(([n]) => !isPagingOrSearch(n)).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The requests of `chain` that belong to ≥ `min` URLs which are equal except for one parameter. */
function varyOneParam(chain: Item[], min: number): Item[] {
  const numbers = new Map<string, number>(); // short stand-ins, so long queries are read once
  const numberOf = (s: string) => {
    let n = numbers.get(s);
    if (n === undefined) numbers.set(s, (n = numbers.size));
    return n;
  };
  const groups = new Map<string, { values: Set<number>; items: Item[] }>();
  for (const x of chain) {
    const params = paramsOf(x.target);
    const pairs = params.map(([n, v]) => numberOf(`${n}${v}`));
    const path = numberOf(x.target.place);
    params.forEach(([name], i) => {
      const key = `${path}|${numberOf(name)}|${pairs.filter((_, j) => j !== i).join()}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { values: new Set(), items: [] }));
      g.values.add(pairs[i]);
      g.items.push(x);
    });
  }
  const members = new Set<Item>();
  for (const g of groups.values()) if (g.values.size >= min) for (const x of g.items) members.add(x);
  return chain.filter((x) => members.has(x));
}

/** The N+1 among requests of one method, origin, route and call site that followed each other closely. */
function nPlusOneOf(chain: Item[], min: number): Item[] {
  if (chain.length < min || new Set(chain.map((x) => x.target.place + x.target.query)).size < min) return [];
  // one template, another path: another id segment
  if (new Set(chain.map((x) => x.target.place)).size >= min) return chain;
  return varyOneParam(chain, min);
}

// ------------------------------------------------------------------ issues

/** Sizes by body: a final exchange keeps its body object, and counting the bytes of megabytes of text takes time. */
const sizes = new WeakMap<Body, { text: string; bytes: number }>();

const bytesOf = (b: Body | undefined): number => {
  const text = textOf(b);
  if (!b || !text) return 0;
  const known = sizes.get(b);
  if (known && known.text === text) return known.bytes;
  const bytes = Buffer.byteLength(text, b.encoding === 'base64' ? 'base64' : 'utf8');
  sizes.set(b, { text, bytes });
  return bytes;
};

function toIssue(d: Draft): TrafficIssue {
  const all = d.runs.length === 1 ? d.runs[0] : d.runs.flat().sort(byStart);
  let extraMs = 0;
  let extraBytes = 0;
  for (const run of d.runs) {
    for (let i = 1; i < run.length; i++) {
      const { e } = run[i];
      if (typeof e.durationMs === 'number' && e.durationMs > 0 && Number.isFinite(e.durationMs)) extraMs += e.durationMs;
      extraBytes += bytesOf(e.requestBody) + bytesOf(e.responseBody);
    }
  }
  const s = d.site;
  const at = s && all.find((x) => x.site?.key === s.key);
  return {
    id: createHash('sha256').update(JSON.stringify([d.kind, d.method, d.target.origin, d.route, s?.key ?? ''])).digest('hex').slice(0, 16),
    kind: d.kind,
    method: d.method,
    host: d.target.host,
    route: d.route.length > MAX_ROUTE_CHARS ? `${d.route.slice(0, MAX_ROUTE_CHARS)}…` : d.route,
    count: all.length,
    ids: all.slice(0, MAX_IDS).map((x) => x.e.id),
    windowMs: Math.round(all[all.length - 1].start - all[0].start),
    extraMs: Math.round(extraMs),
    extraBytes,
    // the frame's index belongs to that exchange: the same call site can sit deeper in another stack
    ...(at?.site ? { source: { exchangeId: at.e.id, frame: at.site.frame, fn: at.site.fn, location: at.site.location } } : {}),
  };
}

/** Duplicate requests and N+1 in `exchanges` (any order), newest first. */
export function analyzeTraffic(exchanges: readonly Exchange[], opts?: Partial<typeof ISSUE_DEFAULTS>): TrafficIssue[] {
  const o = limitsOf(opts);
  const items = consider(exchanges);
  const drafts = new Map<string, Draft>();
  const routes = new Map<string, string>(); // origin + template → the path as shown, secrets in it blanked
  const add = (kind: Draft['kind'], run: Item[], site: Site | undefined) => {
    const { method, target } = run[0];
    const full = target.origin + target.template;
    let route = routes.get(full);
    if (route === undefined) routes.set(full, (route = redactUrl(full).slice(target.origin.length)));
    if (kind === 'duplicate') route += operationOf(run[0].e); // identical bodies: the same operation in all of them
    const last = run[run.length - 1].start;
    const key = [kind, method, target.origin, route, site?.key ?? ''].join('\n');
    const d = drafts.get(key);
    if (d) {
      d.runs.push(run);
      d.last = Math.max(d.last, last);
    } else drafts.set(key, { kind, method, target, route, site, runs: [run], last });
  };

  const claimed = new Set<Item>(); // an exchange belongs to one issue: duplicate wins
  for (const same of identicalRequests(items)) {
    for (const run of duplicateRuns(same, o)) {
      for (const x of run) claimed.add(x);
      add('duplicate', run, commonSite(run));
    }
  }

  for (const g of groupBy(items, (x) => `${x.method}\n${x.target.origin}${x.target.template}\n${x.site?.key ?? ''}`)) {
    const min = g[0].site ? o.nPlusOneMin : Math.max(N_PLUS_ONE_MIN_WITHOUT_SOURCE, o.nPlusOneMin);
    if (g.length < min) continue;
    let chain: Item[] = [];
    for (let i = 0; i < g.length; i++) {
      if (i && g[i].start - g[i - 1].start > o.nPlusOneGapMs) {
        const run = nPlusOneOf(chain, min);
        if (run.length) add('n+1', run, g[0].site);
        chain = [];
      }
      if (!claimed.has(g[i])) chain.push(g[i]); // a duplicate still keeps the chain together
    }
    const run = nPlusOneOf(chain, min);
    if (run.length) add('n+1', run, g[0].site);
  }

  return [...drafts.values()].sort((a, b) => b.last - a.last || b.runs[0][0].start - a.runs[0][0].start).slice(0, o.maxIssues).map(toIssue);
}
