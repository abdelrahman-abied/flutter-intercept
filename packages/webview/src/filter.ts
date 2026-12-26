/**
 * DevTools-style filter language for the traffic list (ROADMAP WP4). Pure: no DOM.
 *
 *   free words          URL contains the word (case-insensitive); "quoted phrase" works too
 *   m:POST              method (comma = any of: m:GET,POST)
 *   s:404 s:4xx s:error status (exact, class pattern with x, or network error / reset / abort)
 *   t:json              response content class: json html image text xml binary other (prefix ok)
 *   body:token          decoded request + response UTF-8 bodies contain it (case-insensitive)
 *   body:"a phrase"           CONTRACTS §26.10: the host searches the bodies the panel doesn't have
 *   h:name  h:name=val  request or response header present / value contains val
 *   state:paused        exchange state (prefix ok: paused → paused-request + paused-response),
 *                       plus `simulated`, `resent`, `sent` (sent from the editor or an agent)
 *   src:api.dart        a source frame's uri contains it
 *   screen:/cart        CONTRACTS §26.5: the name of the screen the app showed contains it
 *   app:shop            CONTRACTS §27.2: the app's name, its device or its process (`android:4711`) contains it;
 *                       app:"Pixel 9"; comma = any of
 *   contract:error      model check result (CONTRACTS §10.5): error | warning (worst is a warning) | ok |
 *                       unchecked (no result, or the host could not check it); prefix ok, comma = any of
 *   kind:ws             CONTRACTS §11: ws (websocket) | sse | http (plain) | tunnel (TLS passthrough, §14.2) |
 *                       grpc (gRPC calls, §16); prefix ok, comma = any of
 *   t:grpc              gRPC calls and undecrypted gRPC tunnels (CONTRACTS §16.5: `grpc` is a content class)
 *   grpc:unavailable    gRPC status: a code name (prefix ok, `_` optional) or number 0–16, `error` (any status but OK,
 *                       or ended without one), `pending` (still open), `stream` (more than one message either way),
 *                       `web` (gRPC-Web calls, CONTRACTS §19.1);
 *                       comma = any of; `-grpc:ok` = everything but successful gRPC calls
 *   op:getUser          GraphQL operation name, case-insensitive prefix; comma = any of
 *   cors:problem        CORS diagnosis: problem | ok | preflight | patched (prefix ok, comma = any of)
 *   captured:native     recorded from the app's HTTP profile (read-only); captured:proxy = the rest
 *   browser:internal    Flutter Web: the browser's own traffic (hidden from the list unless asked for); browser:app = the rest
 *   -token              negates any of the above
 *
 * Tokens are AND-ed. A token with an empty value (`m:` while typing) is ignored; a token with an invalid
 * value is ignored and reported in `errors`. Unknown `key:` prefixes (e.g. `https://…`) are URL words.
 *
 * Performance: lowercased body text is cached per Body object (WeakMap), so a keystroke never
 * re-lowercases multi-MB bodies; the parsed filter is cached per text.
 */
import type { Body, ContractSummary, Exchange, ExchangeState } from './protocol';
import { CONTRACT_STATUSES, contractStatus, type ContractStatus } from './contract';
import { headerValue, isJsonContentType, statusClassOf } from './util';
import { CORS_STATUSES, corsMatches, type CorsStatus } from './coverage';
import { grpcCodesMatching, isGrpc, isGrpcStreaming } from './grpc';

export type ContentClass = 'json' | 'html' | 'image' | 'text' | 'xml' | 'binary' | 'grpc' | 'other';
export const CONTENT_CLASSES: readonly ContentClass[] = ['json', 'html', 'image', 'text', 'xml', 'binary', 'grpc', 'other'];

const STATES: readonly ExchangeState[] = [
  'pending', 'paused-request', 'paused-response', 'completed', 'mocked', 'blocked', 'aborted', 'error',
];
/** Extra `state:` values that are not ExchangeState names. */
const STATE_EXTRAS = ['simulated', 'resent', 'sent'] as const;

export const FILTER_KEYS = ['m', 's', 't', 'body', 'h', 'state', 'src', 'screen', 'app', 'contract', 'kind', 'op', 'cors', 'captured', 'browser', 'grpc'] as const;
type Key = (typeof FILTER_KEYS)[number];
const ALIASES: Record<string, Key> = {
  m: 'm', method: 'm', s: 's', status: 's', t: 't', type: 't', body: 'body', h: 'h', header: 'h',
  state: 'state', is: 'state', src: 'src', source: 'src', screen: 'screen', app: 'app', contract: 'contract', model: 'contract',
  kind: 'kind', op: 'op', operation: 'op', gql: 'op', cors: 'cors', captured: 'captured', browser: 'browser', grpc: 'grpc',
};

type KindValue = 'ws' | 'sse' | 'http' | 'tunnel' | 'grpc';
const KIND_VALUES: readonly { name: string; kind: KindValue }[] = [
  { name: 'ws', kind: 'ws' }, { name: 'websocket', kind: 'ws' }, { name: 'sse', kind: 'sse' }, { name: 'http', kind: 'http' },
  { name: 'tunnel', kind: 'tunnel' }, { name: 'passthrough', kind: 'tunnel' }, { name: 'grpc', kind: 'grpc' },
];
const kindOf = (e: Exchange): KindValue =>
  (e.kind === 'websocket' ? 'ws' : e.kind === 'sse' ? 'sse' : e.kind === 'tunnel' ? 'tunnel' : e.kind === 'grpc' ? 'grpc' : 'http');

export const FILTER_HINT =
  'Filter: words match the URL · m:POST · s:404 s:4xx s:error · t:json|html|image|text|xml|binary|other · ' +
  'body:token body:"a phrase" · h:name h:name=value · state:paused|mocked|blocked|error|simulated|resent · ' +
  'src:file.dart · screen:/cart · app:name app:"Pixel 9" · contract:error|warning|ok|unchecked · kind:ws|sse|http|tunnel|grpc · op:getUser (GraphQL) · ' +
  't:grpc · grpc:ok|unavailable|14|error|pending|stream|web · ' +
  'cors:problem|ok|preflight · captured:native · browser:internal|app · -token negates';

/** Longest text of one `body:` (what the host is asked to look for). */
export const BODY_TEXT_MAX = 1000;

/** CONTRACTS §26.10: the host's answers to `body:` searches, by the text in lower case. */
export type BodyMatches = ReadonlyMap<string, { seq: number; ids: ReadonlySet<string> }>;

/** What a filter can see besides the exchange itself. */
export interface FilterContext { contracts?: Record<string, ContractSummary>; bodies?: BodyMatches; /** `appTexts`. */ apps?: ReadonlyMap<string, string> }
type Pred = (e: Exchange, ctx: FilterContext) => boolean;
interface Term { pred: Pred; negate: boolean; cost: number }

export interface ParsedFilter {
  terms: Term[];
  errors: string[];
  /** True when nothing would be filtered (all tokens empty / invalid). */
  empty: boolean;
  /** Canonical keys of the valid tokens (e.g. `browser`, which also un-hides browser-internal traffic). */
  keys: Set<string>;
  /** What the `body:` tokens look for: lower case, each once. */
  bodies: string[];
}

// ---------------------------------------------------------------- tokenizer

export interface RawToken { negate: boolean; key?: string; value: string }

/** Splits on whitespace; `"…"` groups (also after `key:`); a leading `-` negates. Unclosed quotes run to the end. */
export function tokenize(text: string): RawToken[] {
  const out: RawToken[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    let negate = false;
    if (text[i] === '-' && i + 1 < n && !/\s/.test(text[i + 1])) { negate = true; i++; }
    let key: string | undefined;
    // key: letters followed by ':' (only known keys become filter keys; others stay URL words).
    const m = /^([A-Za-z]+):/.exec(text.slice(i, i + 12));
    if (m && ALIASES[m[1].toLowerCase()] && !(text.slice(i + m[0].length, i + m[0].length + 2) === '//')) {
      key = m[1].toLowerCase();
      i += m[0].length;
    }
    let value = '';
    if (text[i] === '"') {
      i++;
      const end = text.indexOf('"', i);
      value = end < 0 ? text.slice(i) : text.slice(i, end);
      i = end < 0 ? n : end + 1;
    } else {
      const start = i;
      while (i < n && !/\s/.test(text[i])) i++;
      value = text.slice(start, i);
    }
    out.push({ negate, key, value });
  }
  return out;
}

// ---------------------------------------------------------------- caches

const lowerBody = new WeakMap<Body, string>();
/** Lowercased UTF-8 body text, computed once per Body object. Binary bodies are never searched, omitted ones by the host. */
export function lowerBodyText(b: Body | undefined): string {
  if (!b || b.encoding !== 'utf8' || !b.text) return '';
  let s = lowerBody.get(b);
  if (s === undefined) {
    s = b.text.toLowerCase();
    lowerBody.set(b, s);
  }
  return s;
}

/** CONTRACTS §26.10: a body of this exchange was left out of what the host sent. */
export const hasOmitted = (e: Pick<Exchange, 'requestBody' | 'responseBody'>): boolean => !!(e.requestBody?.omitted || e.responseBody?.omitted);

const lowerUrl = new WeakMap<Exchange, string>();
function urlLower(e: Exchange): string {
  let s = lowerUrl.get(e);
  if (s === undefined) { s = e.url.toLowerCase(); lowerUrl.set(e, s); }
  return s;
}

const contentClassCache = new WeakMap<Exchange, ContentClass>();

/** Content class of the response (by content-type, else sniffed from the body); gRPC calls / tunnels are `grpc`. */
export function contentClassOf(e: Pick<Exchange, 'responseHeaders' | 'responseBody'> & Partial<Pick<Exchange, 'kind' | 'grpcTunnel'>>): ContentClass {
  const cached = contentClassCache.get(e as Exchange);
  if (cached) return cached;
  const c = computeContentClass(e);
  contentClassCache.set(e as Exchange, c);
  return c;
}

function computeContentClass(e: Pick<Exchange, 'responseHeaders' | 'responseBody'> & Partial<Pick<Exchange, 'kind' | 'grpcTunnel'>>): ContentClass {
  if (e.kind === 'grpc' || (e.kind === 'tunnel' && e.grpcTunnel)) return 'grpc';
  const ct = headerValue(e.responseHeaders, 'content-type');
  const mime = (ct ?? '').split(';')[0].trim().toLowerCase();
  const body = e.responseBody;
  if (mime) {
    if (mime.startsWith('application/grpc')) return 'grpc';
    if (isJsonContentType(mime)) return 'json';
    if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
    if (mime === 'application/xml' || mime === 'text/xml' || mime.endsWith('+xml')) return 'xml';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('text/') || /(javascript|ecmascript|x-www-form-urlencoded|graphql|yaml)/.test(mime)) return 'text';
    if (/^(audio|video|font)\//.test(mime) || /(octet-stream|pdf|zip|gzip|protobuf|grpc|msgpack|wasm)/.test(mime)) return 'binary';
    if (body?.encoding === 'base64') return 'binary';
    return 'other';
  }
  if (!body || (body.encoding === 'utf8' && !body.text && !body.omitted)) return 'other';
  if (body.encoding === 'base64') return 'binary';
  // CONTRACTS §26.10: an omitted body comes with its first characters.
  const head = (body.omitted ? body.head ?? '' : body.text.slice(0, 64)).trimStart();
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  if (/^<!doctype html|^<html/i.test(head)) return 'html';
  if (head.startsWith('<')) return 'xml';
  return 'text';
}

function anyHeader(h: Exchange['requestHeaders'] | undefined, name: string, value?: string): boolean {
  if (!h) return false;
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() !== name) continue;
    if (value === undefined) return true;
    const v = h[k];
    const vs = Array.isArray(v) ? v : [v];
    for (const x of vs) if (x.toLowerCase().includes(value)) return true;
  }
  return false;
}

/**
 * What the host found for `text`; while it still searches, what it found for a shorter one the user typed before: a row
 * that was listed for "tok" doesn't go away and come back for "toke".
 */
function foundFor(bodies: BodyMatches, text: string): ReadonlySet<string> | undefined {
  const exact = bodies.get(text);
  if (exact) return exact.ids;
  let best = '';
  for (const k of bodies.keys()) if (k.length > best.length && text.includes(k)) best = k;
  return bodies.get(best)?.ids;
}

// ---------------------------------------------------------------- compile

const STATUS_PATTERN = /^[1-5][0-9x]{2}$/;

function statusPred(raw: string): Pred | string {
  const alts = raw.toLowerCase().split(',').filter(Boolean);
  const preds: Pred[] = [];
  for (const v of alts) {
    if (v === 'error' || v === 'err') { preds.push((e) => statusClassOf(e) === 'error'); continue; }
    if (!STATUS_PATTERN.test(v)) return `s:${raw} — use a status (404), a class (4xx) or error`;
    if (!v.includes('x')) { const s = Number(v); preds.push((e) => e.status === s); continue; }
    preds.push((e) => {
      if (e.status === undefined) return false;
      const s = String(e.status);
      for (let k = 0; k < 3; k++) if (v[k] !== 'x' && v[k] !== s[k]) return false;
      return true;
    });
  }
  return preds.length === 1 ? preds[0] : (e, x) => preds.some((p) => p(e, x));
}

function contentPred(raw: string): Pred | string {
  const wanted = new Set<ContentClass>();
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    const hits = CONTENT_CLASSES.filter((c) => c.startsWith(v));
    if (!hits.length) return `t:${raw} — use ${CONTENT_CLASSES.join(', ')}`;
    hits.forEach((c) => wanted.add(c));
  }
  return (e) => wanted.has(contentClassOf(e));
}

function statePred(raw: string): Pred | string {
  const preds: Pred[] = [];
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    const states = new Set(STATES.filter((s) => s.startsWith(v)));
    const extras = STATE_EXTRAS.filter((s) => s.startsWith(v));
    if (!states.size && !extras.length) return `state:${raw} — use paused, pending, completed, mocked, blocked, aborted, error, simulated, resent or sent`;
    if (states.size) preds.push((e) => states.has(e.state));
    for (const x of extras) {
      if (x === 'simulated') preds.push((e) => !!e.simulated);
      if (x === 'resent') preds.push((e) => !!e.resentFrom);
      if (x === 'sent') preds.push((e) => !!e.initiator);
    }
  }
  return preds.length === 1 ? preds[0] : (e, x) => preds.some((p) => p(e, x));
}

function contractPred(raw: string): Pred | string {
  const wanted = new Set<ContractStatus>();
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    const hits = CONTRACT_STATUSES.filter((c) => c.startsWith(v));
    if (!hits.length) return `contract:${raw} — use ${CONTRACT_STATUSES.join(', ')}`;
    hits.forEach((c) => wanted.add(c));
  }
  return (e, x) => wanted.has(contractStatus(x.contracts?.[e.id]));
}

function kindPred(raw: string): Pred | string {
  const wanted = new Set<KindValue>();
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    const hits = KIND_VALUES.filter((k) => k.name.startsWith(v));
    if (!hits.length) return `kind:${raw} — use ws, sse, http, tunnel or grpc`;
    hits.forEach((k) => wanted.add(k.kind));
  }
  return (e) => wanted.has(kindOf(e));
}

/** CONTRACTS §16.5 `grpc:` — status code names / numbers, error, pending, stream. Only gRPC calls match. */
function grpcPred(raw: string): Pred | string {
  const codes = new Set<number>();
  const preds: Pred[] = [];
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    if (v === 'error' || v === 'err' || v === 'fail' || v === 'failed') {
      preds.push((e) => isGrpc(e) && (e.grpc?.statusCode !== undefined ? e.grpc.statusCode !== 0 : e.state === 'error' || e.state === 'aborted' || e.state === 'blocked'));
      continue;
    }
    if (v === 'pending' || v === 'open') { preds.push((e) => isGrpc(e) && e.state === 'pending'); continue; }
    if (v === 'stream' || v === 'streaming') { preds.push((e) => isGrpc(e) && isGrpcStreaming(e)); continue; }
    if (v === 'web') { preds.push((e) => isGrpc(e) && !!e.grpc?.web); continue; } // CONTRACTS §19.1
    const hits = grpcCodesMatching(v);
    if (!hits.length) return `grpc:${raw} — use a status name (ok, unavailable, …), a code (0–16), error, pending, stream or web`;
    hits.forEach((c) => codes.add(c));
  }
  if (codes.size) preds.push((e) => isGrpc(e) && e.grpc?.statusCode !== undefined && codes.has(e.grpc.statusCode));
  return preds.length === 1 ? preds[0] : (e, x) => preds.some((p) => p(e, x));
}

function corsPred(raw: string): Pred | string {
  const wanted: CorsStatus[] = [];
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    const hits = CORS_STATUSES.filter((c) => c.startsWith(v));
    if (!hits.length) return `cors:${raw} — use ${CORS_STATUSES.join(', ')}`;
    wanted.push(...hits);
  }
  return (e) => wanted.some((w) => corsMatches(e, w));
}

function capturedPred(raw: string): Pred | string {
  const preds: Pred[] = [];
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    if ('native'.startsWith(v) || v === 'vm-profile' || v === 'profile') preds.push((e) => e.captured === 'vm-profile');
    else if ('proxy'.startsWith(v)) preds.push((e) => !e.captured);
    else return `captured:${raw} — use native or proxy`;
  }
  return preds.length === 1 ? preds[0] : (e, x) => preds.some((p) => p(e, x));
}

function browserPred(raw: string): Pred | string {
  const preds: Pred[] = [];
  for (const v of raw.toLowerCase().split(',').filter(Boolean)) {
    if ('internal'.startsWith(v)) preds.push((e) => !!e.browserInternal);
    else if ('app'.startsWith(v)) preds.push((e) => !e.browserInternal);
    else return `browser:${raw} — use internal or app`;
  }
  return preds.length === 1 ? preds[0] : (e, x) => preds.some((p) => p(e, x));
}

function compileToken(t: RawToken): { pred: Pred; cost: number } | string | undefined {
  const key = t.key ? ALIASES[t.key] : undefined;
  const value = t.value;
  if (!key) {
    if (!value) return undefined;
    const v = value.toLowerCase();
    return { pred: (e) => urlLower(e).includes(v), cost: 1 };
  }
  if (!value.trim()) return undefined; // still typing: `m:`
  switch (key) {
    case 'm': {
      const ms = new Set(value.toUpperCase().split(',').filter(Boolean));
      return { pred: (e) => ms.has(e.method.toUpperCase()), cost: 0 };
    }
    case 's': {
      const p = statusPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'state': {
      const p = statePred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 't': {
      const p = contentPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 2 };
    }
    case 'h': {
      const eq = value.indexOf('=');
      const name = (eq < 0 ? value : value.slice(0, eq)).trim().toLowerCase();
      if (!name) return `h:${value} — use h:name or h:name=value`;
      const val = eq < 0 ? undefined : value.slice(eq + 1).toLowerCase();
      return { pred: (e) => anyHeader(e.requestHeaders, name, val) || anyHeader(e.responseHeaders, name, val), cost: 2 };
    }
    case 'src': {
      const v = value.toLowerCase();
      return {
        pred: (e) => !!e.source?.frames.some((f) => f.uri.toLowerCase().includes(v)),
        cost: 2,
      };
    }
    case 'screen': {
      const v = value.toLowerCase();
      return { pred: (e) => !!e.screen && e.screen.toLowerCase().includes(v), cost: 1 };
    }
    case 'app': {
      const vs = value.toLowerCase().split(',').map((v) => v.trim()).filter(Boolean);
      return {
        pred: (e, x) => {
          const text = e.app && (x.apps?.get(e.app) ?? e.app.toLowerCase());
          return !!text && vs.some((v) => text.includes(v));
        },
        cost: 1,
      };
    }
    case 'contract': {
      const p = contractPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'kind': {
      const p = kindPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'op': {
      const vs = value.toLowerCase().split(',').filter(Boolean);
      return {
        pred: (e) => {
          const name = e.graphql?.operationName?.toLowerCase();
          return name !== undefined && vs.some((v) => name.startsWith(v));
        },
        cost: 0,
      };
    }
    case 'cors': {
      const p = corsPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'captured': {
      const p = capturedPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'browser': {
      const p = browserPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'grpc': {
      const p = grpcPred(value);
      return typeof p === 'string' ? p : { pred: p, cost: 0 };
    }
    case 'body': {
      const v = value.toLowerCase(); // what the host gets and measures: some letters become two
      if (v.length > BODY_TEXT_MAX) return `body:${value.slice(0, 20)}… — use at most ${BODY_TEXT_MAX.toLocaleString('en-US')} characters`;
      return {
        // The host's word counts for an omitted body only: a body that is here is searched as it is now.
        pred: (e, x) => lowerBodyText(e.requestBody).includes(v) || lowerBodyText(e.responseBody).includes(v)
          || (!!x.bodies && hasOmitted(e) && !!foundFor(x.bodies, v)?.has(e.id)),
        cost: 9,
      };
    }
  }
}

let lastText: string | undefined;
let lastParsed: ParsedFilter | undefined;

/** Parse + compile the filter text (cached for the last text, so re-filtering on traffic is free). */
export function parseFilter(text: string): ParsedFilter {
  if (text === lastText && lastParsed) return lastParsed;
  const terms: Term[] = [];
  const errors: string[] = [];
  const keys = new Set<string>();
  const bodies = new Set<string>();
  for (const tok of tokenize(text)) {
    const c = compileToken(tok);
    if (c === undefined) continue;
    if (typeof c === 'string') { errors.push(c); continue; }
    terms.push({ pred: c.pred, negate: tok.negate, cost: c.cost });
    const key = tok.key && ALIASES[tok.key];
    if (key) keys.add(key);
    if (key === 'body') bodies.add(tok.value.toLowerCase());
  }
  // Cheap predicates first: `m:POST body:x` only searches bodies of POSTs.
  terms.sort((a, b) => a.cost - b.cost);
  const parsed: ParsedFilter = { terms, errors, empty: terms.length === 0, keys, bodies: [...bodies] };
  lastText = text;
  lastParsed = parsed;
  return parsed;
}

export function matchesFilter(e: Exchange, p: ParsedFilter, ctx: FilterContext = {}): boolean {
  for (const t of p.terms) if (t.pred(e, ctx) === t.negate) return false;
  return true;
}
