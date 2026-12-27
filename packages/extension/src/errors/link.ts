/**
 * CONTRACTS §26.3: which response caused an app error. Pure: the same input gives the same links.
 *
 * Evidence only (docs/spikes/app-errors.md §2). `likely` needs a fact that singles the response out (its value, its text, its status,
 * address or duration) and ≥ 4 points; the same function or class alone is `possible` at best. When such a fact holds for several
 * endpoints and nothing tells them apart, none of them is `likely`: a wrong request costs more time than no request.
 */
import type { Exchange, StackFrame } from '@flutter-intercept/proxy';
import { isFrameworkPackage, isGeneratedEntryFrame, packageOf } from '@flutter-intercept/proxy/source';
import { routeTemplate } from '../codegen/route';
import { checkedKeys, subjectAt, type Lines, type Subject } from './expression';
import { oddItem, rootType, scanKey, stringValue, walkJson, type Budget, type KeyQuery } from './json';
import { readMessage, type ErrorFacts, type FormatQuote, type JsonType } from './message';
import { cleanLine, copyOf } from './text';
import type { AppError, ErrorEvidence, ErrorLink } from './types';

export interface LinkDeps {
  /** A line of one of the project's own files (1-based), ≤ 1 000 chars. */
  sourceLine(uri: string, line: number): string | undefined;
  appPackages(): readonly string[];
}

/** `at`: when it happened (the last time, for an error that came again). */
export type LinkInput = Pick<AppError, 'at' | 'message' | 'frames' | 'appFrame'>;

const MAX_LINKS = 3;
const MAX_CANDIDATES = 200;
const WINDOW_MS = 120_000;
const MAX_BODY = 1024 * 1024;
/** The host records the end of an answer after the app has it, and reads the console a little after the app wrote. */
const LAG_MS = 50;
const LIKELY = 4;
const POSSIBLE = 2;
/** Per error, in all bodies together: keeps one error under 20 ms (§26.3). */
const budgetPerError = (): Budget => ({ chars: 1_100_000, values: 60_000 });

interface Point {
  weight: number;
  /** Singles the response out: only with such a point is a link `likely`. */
  strong: boolean;
  evidence?: ErrorEvidence;
}

interface Candidate {
  e: Exchange;
  /** Epoch ms of the answer; Infinity while there is none. */
  end: number;
  age: number;
  route: string;
  points: Point[];
  /** The error is in the function that sent this request (3), in one that called it (2), or in the same class (1). */
  call: 0 | 1 | 2 | 3;
}

const score = (c: Candidate): number => c.points.reduce((n, p) => n + p.weight, 0);
const isLikely = (c: Candidate): boolean => score(c) >= LIKELY && c.points.some((p) => p.strong && p.weight > 0);
const isOpen = (e: Exchange): boolean => e.state === 'pending' || e.state === 'paused-request' || e.state === 'paused-response';
const failed = (e: Exchange): boolean => e.state === 'error' || e.state === 'aborted' || e.state === 'blocked' || (typeof e.status === 'number' && e.status >= 400);
/** Its answer is one body the app reads whole. */
const isPlain = (e: Exchange): boolean => e.kind === undefined;

/** The responses that explain `error`, best first (≤ 3); [] without evidence. */
export function linkError(error: LinkInput, exchanges: readonly Exchange[], deps: LinkDeps): ErrorLink[] {
  const facts = readMessage(error.message);
  const candidates = pickCandidates(error, exchanges, facts);
  if (!candidates.length) return [];

  const isApp = appFrameTest(deps.appPackages());
  const appFrames = error.frames.filter(isApp);
  for (const c of candidates) addCall(c, appFrames, isApp);
  // The bodies of the most likely ones first: the budget may not last for all.
  candidates.sort((a, b) => b.call - a.call || b.end - a.end);

  const question = whatToLookFor(error, facts, deps);
  const budget = budgetPerError();
  for (const c of candidates) {
    addHttp(c, facts, error);
    if (c.end === Infinity || !isPlain(c.e)) continue;
    addQuote(c, facts, error.message, budget);
    if (question) addValue(c, question, budget);
    addLooseValue(c, facts, budget);
    addFailedAnswer(c, facts);
  }
  return choose(candidates);
}

// ------------------------------------------------------------------ candidates

/** The app's own requests that were answered in the 2 minutes before the error (or were open, when the app gave up), newest first. */
function pickCandidates(error: LinkInput, exchanges: readonly Exchange[], facts: ErrorFacts): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of exchanges) {
    if (!e || typeof e.id !== 'string' || typeof e.url !== 'string' || typeof e.startedAt !== 'number') continue;
    if (e.initiator || e.browserInternal || e.kind === 'tunnel' || seen.has(e.id) || !(e.startedAt <= error.at)) continue;
    let end = isOpen(e) ? Infinity : e.startedAt + (typeof e.durationMs === 'number' && e.durationMs > 0 ? e.durationMs : 0);
    if (!isPlain(e) && end > error.at) end = lastMessage(e, error.at); // a stream answers message by message
    if (end > error.at + LAG_MS) {
      if (facts.timeoutMs === undefined) continue; // the app hadn't its answer yet
      end = Infinity;
    }
    const age = Math.max(0, error.at - end);
    if (end !== Infinity && age > WINDOW_MS) continue;
    seen.add(e.id);
    out.push({ e, end, age: end === Infinity ? 0 : age, route: '', points: [], call: 0 });
  }
  out.sort((a, b) => (b.end === a.end ? b.e.startedAt - a.e.startedAt : b.end - a.end));
  if (out.length > MAX_CANDIDATES) out.length = MAX_CANDIDATES;
  for (const c of out) c.route = routeOf(c.e);
  return out;
}

function lastMessage(e: Exchange, before: number): number {
  const frames = Array.isArray(e.frames) ? e.frames : [];
  for (let i = frames.length - 1; i >= Math.max(0, frames.length - 200); i--) {
    const at = frames[i]?.at;
    if (typeof at === 'number' && at <= before) return at;
  }
  return Infinity;
}

/** Two answers of one endpoint explain an error equally well: the newer one is shown. */
function routeOf(e: Exchange): string {
  const url = e.url.slice(0, 2000);
  const op = e.graphql?.operationName;
  return `${e.method} ${routeTemplate(url)}${typeof op === 'string' ? ` ${op.slice(0, 200)}` : ''}`;
}

// ------------------------------------------------------------------ same function, same class

function appFrameTest(appPackages: readonly string[]): (f: StackFrame) => boolean {
  return (f) => {
    if (!f || typeof f.uri !== 'string' || typeof f.fn !== 'string' || isGeneratedEntryFrame(f)) return false;
    const p = packageOf(f.uri);
    if (p === undefined) return f.uri.startsWith('file:');
    return appPackages.length ? appPackages.includes(p) : !isFrameworkPackage(p);
  };
}

/** `new Foo.bar.<anonymous closure>` → `Foo.bar`: a closure belongs to the function it is written in. */
function functionOf(f: StackFrame): string {
  let fn = f.fn.startsWith('new ') ? f.fn.slice(4) : f.fn;
  const closure = fn.indexOf('.<anonymous closure>');
  if (closure >= 0) fn = fn.slice(0, closure);
  return fn;
}

/** `fn` = functionOf(f). `new _PageState` (a field `final page = load();`) names no member, only the class. */
function classOf(f: StackFrame, fn: string): string | undefined {
  if (fn.includes('.')) return fn.slice(0, fn.indexOf('.'));
  return f.fn.startsWith('new ') ? fn : undefined;
}

function addCall(c: Candidate, appFrames: readonly StackFrame[], isApp: (f: StackFrame) => boolean): void {
  const src = c.e.source;
  if (!appFrames.length || !src || !Array.isArray(src.frames)) return;
  const own = src.appFrame !== undefined ? src.frames[src.appFrame] : undefined;
  const ownFn = own && isApp(own) ? functionOf(own) : undefined;
  const fns = new Set<string>();
  const classes = new Map<string, string>();
  for (const f of src.frames) {
    if (!isApp(f)) continue;
    const fn = functionOf(f);
    // Everything an app does is called from main(): sharing it says nothing, unless main() itself made the request.
    if (fn !== 'main' || f === own) fns.add(`${f.uri} ${fn}`);
    const cls = classOf(f, fn);
    if (cls) classes.set(`${f.uri} ${cls}`, cls);
  }
  let caller: string | undefined;
  let cls: string | undefined;
  for (const f of appFrames) {
    const fn = functionOf(f);
    if (own && fn === ownFn && f.uri === own.uri) {
      c.call = 3;
      c.points.push({ weight: 3, strong: false, evidence: { kind: 'call', fn: cleanLine(fn, 200) } });
      return;
    }
    if (fns.has(`${f.uri} ${fn}`)) caller ??= fn;
    cls ??= classes.get(`${f.uri} ${classOf(f, fn) ?? ''}`);
  }
  if (caller) {
    c.call = 2;
    c.points.push({ weight: 2, strong: false, evidence: { kind: 'call', fn: cleanLine(caller, 200) } });
  } else if (cls) {
    c.call = 1;
    c.points.push({ weight: 1, strong: false, evidence: { kind: 'class', name: cleanLine(cls, 200) } });
  }
}

// ------------------------------------------------------------------ status, address, duration

function addHttp(c: Candidate, facts: ErrorFacts, error: LinkInput): void {
  const { e } = c;
  if (e.kind === 'websocket' || e.kind === 'grpc') return;
  if (facts.status && e.status === facts.status.code && c.age <= 3000) {
    const weight = !facts.status.sure ? 3 : c.age <= 300 ? 6 : 4;
    c.points.push({ weight, strong: true, evidence: { kind: 'http', detail: 'status', status: e.status } });
  }
  const bad = failed(e);
  if (facts.uri && c.end !== Infinity && sameUrl(facts.uri, e.url) && (bad || c.age <= 3000)) {
    c.points.push({ weight: bad ? 6 : 5, strong: true, evidence: { kind: 'http', detail: 'url' } });
  } else if (facts.host && !facts.uri && bad && c.age <= 3000 && sameHost(facts.host, e.url)) {
    c.points.push({ weight: 3, strong: true, evidence: { kind: 'http', detail: 'url' } });
  }
  if (facts.timeoutMs !== undefined) {
    // Still open when the app gave up, or closed by the app just then.
    const waited = error.at - e.startedAt;
    const gaveUp = c.end === Infinity || (bad && e.state !== 'completed' && c.age <= 500);
    // The app's clock starts before the request is here, and its error takes a while to get here.
    const early = 30 + Math.min(500, facts.timeoutMs / 10);
    if (gaveUp && waited >= facts.timeoutMs - early && waited <= facts.timeoutMs * 1.05 + 400) {
      // Every open or failed request has lasted as long as a very short wait.
      c.points.push({ weight: facts.timeoutMs >= 200 ? 5 : 3, strong: true, evidence: { kind: 'http', detail: 'timeout' } });
    }
  }
}

/** The function in the error's stack sent this request, and its answer was a failure a moment before: `throw Exception('Failed to load')`. */
function addFailedAnswer(c: Candidate, facts: ErrorFacts): void {
  const { e } = c;
  if (c.call !== 3 || typeof e.status !== 'number' || e.status < 400 || c.age > 500) return;
  if (facts.status || c.points.some((p) => p.strong || p.weight < 0)) return;
  c.points.push({ weight: 2, strong: true, evidence: { kind: 'http', detail: 'status', status: e.status } });
}

function sameUrl(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length > 2000 || b.length > 2000) return false;
  const norm = (u: string) => {
    try {
      const url = new URL(u);
      url.hash = '';
      return url.href;
    } catch {
      return undefined;
    }
  };
  const x = norm(a);
  return x !== undefined && x === norm(b);
}

function sameHost(host: { name: string; port?: number }, url: string): boolean {
  if (!host.name) return false;
  try {
    const u = new URL(url.slice(0, 2000));
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return u.hostname === host.name && (host.port === undefined || host.port === port);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ the error quotes the body

function addQuote(c: Candidate, facts: ErrorFacts, message: string, budget: Budget): void {
  const body = bodyText(c.e);
  if (body === undefined) return;
  let point: Point | undefined;
  if (facts.quote) point = quoted(body, facts.quote, c, budget);
  if (!point && facts.endsAt !== undefined) point = endsTooEarly(body, facts.endsAt, c, budget);
  if (!point && body.length >= 16 && budget.chars > 0) {
    // `throw Exception(response.body)`
    const head = body.slice(0, 1000).trimStart();
    const nl = head.indexOf('\n');
    const start = head.slice(0, nl < 0 ? 200 : Math.min(nl, 200)).trimEnd();
    budget.chars -= 200;
    if (start.length >= 16 && !/^[[{<\s]*$/.test(start) && message.includes(start)) point = { weight: 5, strong: true };
    // `throw ApiException(json['message'])`
    else if (failed(c.e) && c.age <= 3000 && body.length <= 64 * 1024 && holdsPartOf(body, message, budget)) point = { weight: 4, strong: true };
  }
  if (point) c.points.push({ ...point, evidence: { kind: 'quote' } });
}

/** `int.parse(text)`: no key in sight, but the value it could not read, if it is long enough, is one of the body's strings. */
function addLooseValue(c: Candidate, facts: ErrorFacts, budget: Budget): void {
  const { value } = facts;
  if (value === undefined || value.length < 8 || budget.chars <= 0 || c.points.some((p) => p.strong || p.weight < 0)) return;
  if (mentions(bodyText(c.e) ?? '', [JSON.stringify(value)], budget)) c.points.push({ weight: 3, strong: true, evidence: { kind: 'quote' } });
}

/** A FormatException shows one line of its source around the place that failed: the body must have just that, just there. */
function quoted(body: string, q: FormatQuote, c: Candidate, budget: Budget): Point | undefined {
  // Only what a console can't have changed: an app reads UTF-8 without a charset as Latin-1.
  const text = q.text.trimEnd();
  if (!text) {
    // jsonDecode('')
    return q.character !== undefined && !q.cutBefore && body.length <= 1000 && !body.trim() && c.age <= 3000 ? { weight: 2, strong: true } : undefined;
  }
  const plain = (/^[\x20-\x7e]*/.exec(text)?.[0] ?? '').trimEnd();
  if (q.character !== undefined && plain) {
    const line = q.line ?? 1;
    if (body.length < line) return undefined; // not that many line breaks in it
    let start = 0;
    for (let n = 1; n < line; n++) {
      if (budget.chars <= 0) return undefined; // the server decides how many lines there are
      const next = body.indexOf('\n', start) + 1;
      budget.chars -= 8 + (((next || body.length) - start) >> 4);
      if (!next) return undefined;
      start = next;
    }
    let at = start;
    if (q.cutBefore) {
      const failedAt = start + q.character - 1;
      // Only whether the line ends within 75 characters matters: a line can be the whole body.
      const near = body.slice(failedAt, failedAt + 80);
      const nl = near.indexOf('\n');
      const end = failedAt + (nl < 0 ? near.length : near[nl - 1] === '\r' ? nl - 1 : nl);
      at = end - failedAt < 75 ? end - 75 : failedAt - 36;
    }
    if (at >= 0 && body.startsWith(plain, at)) {
      const whole = !q.cutBefore && !q.cutAfter && body.length <= text.length + 100 && body.trim() === text.trim();
      return { weight: plain.length >= 8 || whole ? 5 : 2, strong: true };
    }
  }
  // Somewhere else in it: the app decoded a part, or this is another body that looks alike.
  return plain.length >= 20 && mentions(body, [plain], budget) ? { weight: 3, strong: true } : undefined;
}

/** The body is JSON that stops after just that many bytes. */
function endsTooEarly(body: string, bytes: number, c: Candidate, budget: Budget): Point | undefined {
  // UTF-8 has 1 to 3 bytes for each UTF-16 unit
  if (body.length > bytes || body.length * 3 < bytes || budget.chars <= 0) return undefined;
  budget.chars -= body.length >> 3;
  if (Buffer.byteLength(body) !== bytes) return undefined;
  if (!body.trim()) return c.age <= 3000 ? { weight: 2, strong: true } : undefined; // many answers have no body
  const idle = () => undefined;
  const end = walkJson(body, { open: idle, close: idle, key: idle, value: idle }, budget);
  return end === 'cut' || end === 'limit' ? { weight: 5, strong: true } : undefined;
}

/** A string of the JSON body, ≥ 10 characters, is in the message. */
function holdsPartOf(body: string, message: string, budget: Budget): boolean {
  let found = false;
  const end = walkJson(
    body,
    {
      open: () => undefined,
      close: () => undefined,
      key: () => undefined,
      value(type, start, stop) {
        if (found || type !== 'String' || stop - start < 10 || budget.chars <= 0) return;
        budget.chars -= message.length >> 3;
        const s = stringValue(body, start, stop)?.trim();
        found = s !== undefined && s.length >= 10 && message.includes(s);
      },
    },
    budget,
  );
  return found && end !== 'invalid';
}

function bodyText(e: Exchange): string | undefined {
  const b = e.responseBody;
  if (!b || b.omitted) return b ? undefined : '';
  return typeof b.text === 'string' && b.encoding === 'utf8' && b.text.length <= MAX_BODY ? b.text : undefined;
}

// ------------------------------------------------------------------ the value the error names

interface Question {
  subject: Subject;
  query?: KeyQuery;
  /** Quick look before a body is read: without one of these there is no answer in it, */
  needles: string[];
  /** unless a key may be missing and most of these are there. */
  siblings: string[];
  wrong: KeyQuery['wrong'];
  /** The type a whole document must have. */
  document?: JsonType;
  expected?: string;
  /** The value itself was compared, not its type. */
  exact: boolean;
  empty: boolean;
}

/** Which value would explain the error: from its text and the source line it points at. undefined = it names none. */
function whatToLookFor(error: LinkInput, facts: ErrorFacts, deps: LinkDeps): Question | undefined {
  const { type } = facts;
  const wanted: JsonType | undefined = facts.isNull || facts.requiredKey ? 'Null' : facts.listIndexed ? 'List' : type?.actual;
  const byValue = facts.value !== undefined || facts.badDate === true;
  if (!wanted && !byValue && !facts.empty) return undefined;

  const f = error.appFrame !== undefined ? error.frames[error.appFrame] : undefined;
  const lines: Lines = (offset) => {
    if (!f || f.line === undefined || f.line + offset < 1) return undefined;
    const text = deps.sourceLine(f.uri, f.line + offset);
    return typeof text === 'string' ? text.slice(0, 1000) : undefined;
  };
  let subject: Subject | undefined;
  if (facts.key !== undefined) {
    subject = { names: [facts.key], literal: true, item: false, siblings: f?.line ? checkedKeys(lines).filter((k) => k !== facts.key) : [] };
  } else if (f?.line !== undefined && f.column !== undefined) {
    subject = subjectAt(lines, f.column, facts.empty || facts.listIndexed || calledOnIt(error.message) ? 'receiver' : 'value');
  }
  if (facts.empty) subject ??= { names: [], document: 'maybe', literal: false, item: false, siblings: [] };
  if (!subject) return undefined;

  const { value } = facts;
  const wrong: KeyQuery['wrong'] = byValue
    ? // an enum's name, or the `1` that stands in its place
      (t, text, start, end) => (t === 'String' ? isWrongText(stringValue(text, start, end), value) : value !== undefined && end - start <= 200 && text.slice(start, end) === value)
    : facts.requiredKey
      ? () => false
      : (t) => t === wanted;
  return {
    subject,
    wrong,
    ...(wanted && !facts.requiredKey ? { document: wanted } : {}),
    ...(facts.listIndexed ? { expected: 'Map' } : type?.expected ? { expected: cleanLine(type.expected, 60) } : {}),
    exact: value !== undefined,
    empty: facts.empty === true,
    needles: subject.names.map((k) => `"${k}"`),
    siblings: wanted === 'Null' && subject.literal ? subject.siblings.map((k) => `"${k}"`) : [],
    ...(subject.names.length
      ? {
          query: {
            names: subject.names,
            ...(subject.parent ? { parent: subject.parent } : {}),
            item: subject.item,
            ...(subject.indexed ? { indexed: true } : {}),
            siblings: subject.siblings,
            wrong,
            // Only for a key in the code: that a response has no `selected` says nothing about `state.selected!`.
            missing: wanted === 'Null' && subject.literal && !subject.item,
          },
        }
      : {}),
  };
}

/** A member was called on it (NoSuchMethodError): the error is at the member, the value before it. */
const calledOnIt = (message: string): boolean => message.includes('NoSuchMethodError');

/** What `DateTime.parse` accepts starts like this; everything else it refuses. */
const DATE = /^[+-]?\d{4,6}-?\d\d-?\d\d(?:[ T]|$)/;
const isWrongText = (s: string | undefined, value: string | undefined): boolean => s !== undefined && (value !== undefined ? s === value : !DATE.test(s));

function addValue(c: Candidate, q: Question, budget: Budget): void {
  const body = bodyText(c.e);
  if (body === undefined || budget.chars <= 0 || budget.values <= 0) return;
  const point = q.empty ? emptyList(body, c, q, budget) : (q.query && atKey(body, c, q, q.query, budget)) || ofDocument(body, c, q, budget);
  if (point) c.points.push(point);
}

const valuePoint = (weight: number, strong: boolean, path: string, actual: string, expected?: string): Point => ({
  weight,
  strong,
  evidence: { kind: 'value', path, ...(expected ? { expected } : {}), actual },
});

function mentions(body: string, needles: readonly string[], budget: Budget): boolean {
  return needles.some((n) => {
    if (budget.chars <= 0) return false;
    // Searching is far cheaper than reading, but a text made for it makes a long needle slow.
    budget.chars -= body.length >> 3;
    return body.includes(n);
  });
}

/** Two thirds of them, as scanKey asks of an object without the key. Stops when too many are missing. */
function mostOf(body: string, needles: readonly string[], budget: Budget): boolean {
  let missing = 0;
  return needles.length > 0 && needles.every((n) => mentions(body, [n], budget) || ++missing * 3 <= needles.length);
}

function atKey(body: string, c: Candidate, q: Question, query: KeyQuery, budget: Budget): Point | undefined {
  const blind = query.missing && !query.siblings.length && c.call >= 2; // a missing key, and no other key to know the object by
  if (!mentions(body, q.needles, budget) && !blind && !mostOf(body, q.siblings, budget)) return undefined;
  const r = scanKey(body, query, budget);
  if (r.end === 'invalid') return undefined; // jsonDecode never got through it
  if (r.wrong) {
    const { path, type, shape, notList } = r.wrong;
    if (q.exact) return { weight: shape ? 5 : 2, strong: shape, evidence: { kind: 'quote' } };
    const expected = notList ? 'List' : q.expected;
    if (shape && !q.subject.generic) return valuePoint(4, true, path, type, expected);
    // Such a value, but not such an object; or a field name every class has: only for a request of that code.
    return c.call ? valuePoint(2, false, path, type, expected) : undefined;
  }
  if (r.missing) {
    const { path, sure } = r.missing;
    if (sure === 3) return valuePoint(4, true, path, 'missing', q.expected);
    if (sure === 2) return c.call ? valuePoint(2, true, path, 'missing', q.expected) : undefined;
    if (!r.present && c.call) return valuePoint(1, false, path, 'missing', q.expected);
  }
  // The value the error names is there and fine: this response is not the cause (known only when all of it was read).
  if (r.present && r.end === 'complete' && !q.subject.generic) return { weight: -4, strong: false };
  return undefined;
}

/** The whole document has the wrong type. Every object is a Map, so this counts only for a request of the code that failed. */
function ofDocument(body: string, c: Candidate, q: Question, budget: Budget): Point | undefined {
  const { document: whole, item } = q.subject;
  if (!whole || !q.document) return undefined;
  const root = rootType(body) ?? 'Null';
  if (item) {
    const odd = root === 'List' ? oddItem(body, q.wrong, budget) : undefined;
    return odd ? valuePoint(whole === 'yes' || c.call ? 3 : 2, true, `[${odd.index}]`, odd.type, q.expected) : undefined;
  }
  if (c.call < 2) return undefined;
  if (root === q.document) return valuePoint(2, whole === 'yes' || root === 'List' || root === 'Map', '$', root, q.expected);
  return whole === 'yes' ? { weight: -4, strong: false } : undefined;
}

/** `first`, `[0]` … on an empty list: the list at that key, or the whole answer. */
function emptyList(body: string, c: Candidate, q: Question, budget: Budget): Point | undefined {
  if (/^\s{0,100}\[\s{0,100}\]\s{0,100}$/.test(body)) return valuePoint(c.age <= 1000 ? 3 : 2, true, '$', 'empty List');
  if (!q.query || !mentions(body, q.needles, budget)) return undefined;
  let filled = false;
  for (const name of q.query.names) {
    const key = `"${name}"`;
    for (let i = body.indexOf(key), n = 0; i >= 0 && n < 200; i = body.indexOf(key, i + key.length), n++) {
      const list = /^\s{0,100}:\s{0,100}\[\s{0,100}(\]?)/.exec(body.slice(i + key.length, i + key.length + 320));
      if (list?.[1]) return !q.subject.generic ? valuePoint(4, true, copyOf(name, 200), 'empty List') : c.call ? valuePoint(2, false, copyOf(name, 200), 'empty List') : undefined;
      filled ||= list !== null;
    }
  }
  return filled ? { weight: -4, strong: false } : undefined;
}

// ------------------------------------------------------------------ the answer

function choose(candidates: Candidate[]): ErrorLink[] {
  const scored = candidates.map((c) => ({ c, s: score(c), likely: isLikely(c) })).filter((x) => x.s >= POSSIBLE && x.c.points.some((p) => p.weight > 0));
  scored.sort((a, b) => Number(b.likely) - Number(a.likely) || b.s - a.s || b.c.end - a.c.end || b.c.e.startedAt - a.c.e.startedAt);
  const best = scored[0];
  if (!best) return [];
  // As good as the best one, one per endpoint: the answer that came last.
  const equal: typeof scored = [];
  for (const x of scored) if (x.likely === best.likely && x.s === best.s && !equal.some((y) => y.c.route === x.c.route)) equal.push(x);
  // A failed request or a body that can't be read is reported at once: then an answer of just now beats the older ones. A bad
  // value may be used much later (a build), unless the code that asked for it is in the stack.
  const atOnce = best.c.call >= 2 || best.c.points.some((p) => p.strong && (p.evidence?.kind === 'http' || p.evidence?.kind === 'quote'));
  const clear = equal.length === 1 || (atOnce && best.c.end !== Infinity && best.c.age <= 300 && equal.slice(1).every((x) => x.c.age >= 1000));
  const confidence = best.likely && clear ? 'likely' : 'possible';
  // Several are shown only when each has a fact of its own. That a function sent more requests than the last one says nothing.
  return (best.likely && !clear ? equal.slice(0, MAX_LINKS) : [best]).map(({ c }) => ({
    exchangeId: c.e.id,
    confidence,
    evidence: [...c.points].sort((a, b) => b.weight - a.weight).flatMap((p) => (p.evidence ? [p.evidence] : [])),
  }));
}
