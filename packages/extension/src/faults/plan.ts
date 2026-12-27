/**
 * What the resilience check can test and how (CONTRACTS §26.9, §28.4). Pure: exchanges in, endpoints and rules out, no vscode.
 *
 * - **Endpoint**: the app's own GET requests with one origin and one `routeTemplate`, any query; over GraphQL also one
 *   operation. Offered when one of them had a 2xx JSON answer.
 * - **Rule**: for exactly these requests. The matcher is a regex built from the calls that were seen: fixed segments as they
 *   are, and in the place of an id the kinds of id seen there (number, token, short hash). It never matches a URL of another
 *   route: `/users/me` is not `/users/{id}`. A kind of id nobody has seen yet isn't matched either.
 * - **Answers**: 500, 401, `timeout`, `offline` and `broken-json` are made up here and never reach a server. `empty`, `null-fields` and
 *   `wrong-types` change the real answer; where a mock, a replay or any rule of the user made the app's answer, that one is changed and
 *   nothing reaches a server: only one rule applies to a request, so behind the check's the user's `mapRemote` wouldn't send it to its
 *   own server.
 */
import { createHash } from 'crypto';
import type { Exchange, Matcher, MutateOp, Rule, RuleAction } from '@flutter-intercept/proxy';
import { MAX_MUTATE_OPS } from '@flutter-intercept/proxy/grpc-meta';
import { formatPath } from '@flutter-intercept/proxy/jsonpath';
import { isInvalidMatcher, matches } from '@flutter-intercept/proxy/rules';
import { redactUrl } from '../agent/redact';
import { isIdSegment, routeTemplate } from '../codegen/route';
import { MAX_VALUES, rootType, stringValue, walkJson } from '../errors/json';
import type { JsonType } from '../errors/message';
import { parseJsonTree, type JsonNode } from '../mocks/splice';
import type { FaultCandidate, FaultCase } from './types';

export const MAX_FAULT_ENDPOINTS = 30;
/**
 * How long the app waits for an answer in the `timeout` case before it gets a 504 (what a gateway in front of a dead server
 * says). Time limits in apps are mostly 5–30 s, so one of those runs out first; an app without a limit would wait for ever, and
 * with it the check, since a screen that is still loading doesn't ask again.
 */
export const TIMEOUT_ANSWER_MS = 35_000;
/** §28.4: a text that ends too early, as when a server or a gateway broke off. `jsonDecode` names the place and shows the text. */
export const BROKEN_JSON = '{"resilienceCheck": [1, 2,';

/** Ids of the check's rules: `Exchange.matchedRuleId` of a bad answer. The user's own rules never have it. */
export const CHECK_RULE_PREFIX = 'fault-check-';
export const isCheckRuleId = (id: unknown): boolean => typeof id === 'string' && id.startsWith(CHECK_RULE_PREFIX);

const MAX_URL_CHARS = 4096;
const MAX_ROUTE_CHARS = 500;
/** Calls looked at for the kinds of id, and answers for their shape, newest first. */
const MAX_CALLS = 50;
const MAX_SAMPLES = 5;
/** Longer answers are judged by their first character. */
const MAX_PARSED_CHARS = 1024 * 1024;
const MAX_LISTS = MAX_MUTATE_OPS;
const MAX_WRONG_FIELDS = MAX_MUTATE_OPS;
const MAX_FIELD_NAME = 200;

interface Target {
  /** Scheme and authority as sent. */
  rawOrigin: string;
  origin: string;
  host: string;
  /** As sent, never empty. */
  path: string;
  template: string;
  operation?: string;
  url: string;
}

const HOST = /^(?:\[[0-9a-f:.]+\]|[^\s:@[\]*]+)(?::\d{1,5})?$/;
const OPERATION = /^[_A-Za-z][_0-9A-Za-z]{0,199}$/;

/** A plain GET of the app itself through the proxy. */
function isAppGet(e: Exchange): boolean {
  return !!e && typeof e.url === 'string' && e.method === 'GET' && !e.initiator && !e.browserInternal && !e.kind && !e.captured && !e.cors?.preflight;
}

function targetOf(e: Exchange): Target | undefined {
  if (!isAppGet(e) || e.url.length > MAX_URL_CHARS) return undefined;
  const m = /^((https?):\/\/([^/?#\\]*))([^?#]*)/i.exec(e.url);
  if (!m) return undefined;
  const scheme = m[2].toLowerCase();
  const host = m[3].toLowerCase().replace(scheme === 'https' ? /:443$/ : /:80$/, '');
  const path = m[4];
  // `{` / `}` would look like a template's own place holder; a `*` or `\` has a meaning in a glob
  if (!HOST.test(host) || /[{}\\*\s]/.test(path)) return undefined;
  let operation: string | undefined;
  if (e.graphql) {
    // One URL for every operation: only a named one can be told apart.
    operation = e.graphql.operationName;
    if (e.graphql.batch || typeof operation !== 'string' || !OPERATION.test(operation)) return undefined;
  }
  return { rawOrigin: m[1], origin: `${scheme}://${host}`, host, path, template: routeTemplate(path || '/'), ...(operation ? { operation } : {}), url: e.url };
}

const keyOf = (t: Target): string => createHash('sha256').update(JSON.stringify(['GET', t.origin, t.template, t.operation ?? ''])).digest('hex').slice(0, 16);

/** The endpoint a request of the app belongs to, or undefined when it is none the check knows. */
export function endpointKeyOf(e: Exchange): string | undefined {
  const t = targetOf(e);
  return t && keyOf(t);
}

// ------------------------------------------------------------------ endpoints

/** The cases that change what the endpoint answers. */
type ChangedCase = 'empty' | 'null-fields' | 'wrong-types';

export interface PlannedEndpoint extends FaultCandidate {
  match: Matcher;
  /** The action of the cases that depend on the answer; absent = doesn't apply. */
  changed: Partial<Record<ChangedCase, RuleAction>>;
}

interface Group {
  key: string;
  calls: Target[];
  count: number;
  last: number;
  /** Who called it last, of those that name their app (§27.2). */
  app?: string;
  samples: Exchange[];
}

function contentType(e: Exchange): string {
  for (const [k, v] of Object.entries(e.responseHeaders ?? {})) if (k.toLowerCase() === 'content-type') return String(Array.isArray(v) ? v[0] : v).toLowerCase();
  return '';
}

/** Said to be JSON, or without a clear type and looking like it (no parsing here: this runs over the whole list). */
function isJsonAnswer(e: Exchange): boolean {
  const b = e.responseBody;
  if ((e.state !== 'completed' && e.state !== 'mocked') || !e.status || e.status < 200 || e.status > 299) return false;
  if (!b || b.omitted || b.encoding !== 'utf8') return false;
  const first = /\S/.exec(b.text)?.[0];
  if (!first) return false;
  const type = contentType(e);
  if (/^\s*[\w.+-]+\/(?:[\w.-]+\+)?json\b/.test(type)) return true;
  if (type && !/^\s*text\/plain\b/.test(type)) return false;
  return (first === '{' || first === '[') && (!!b.truncated || /[}\]]$/.test(b.text.slice(-100).trimEnd()));
}

/** The app's GET requests by endpoint; answers the check itself made or changed are no samples. */
function groups(exchanges: readonly Exchange[]): Map<string, Group> {
  const out = new Map<string, Group>();
  // newest first, whatever order the host keeps them in
  const sorted = [...exchanges].filter((e) => isAppGet(e) && !isCheckRuleId(e.matchedRuleId)).sort((a, b) => b.startedAt - a.startedAt);
  for (const e of sorted) {
    const t = targetOf(e);
    if (!t) continue;
    const key = keyOf(t);
    let g = out.get(key);
    if (!g) out.set(key, (g = { key, calls: [], count: 0, last: e.startedAt, samples: [] }));
    g.count++;
    g.app ??= e.app;
    if (g.calls.length < MAX_CALLS) g.calls.push(t);
    if (g.samples.length < MAX_SAMPLES && isJsonAnswer(e)) g.samples.push(e);
  }
  return out;
}

function candidateOf(g: Group): (FaultCandidate & { match: Matcher }) | undefined {
  const match = g.samples.length ? matcherFor(g.calls) : undefined;
  if (!match) return undefined;
  const t = g.calls[0];
  // secrets in a path are blanked, as everywhere a route is shown (§25.4)
  const route = redactUrl(t.origin + t.template).slice(t.origin.length) + (t.operation ? ` (${t.operation})` : '');
  return { key: g.key, method: 'GET', host: t.host, route: route.length > MAX_ROUTE_CHARS ? `${route.slice(0, MAX_ROUTE_CHARS)}…` : route, count: g.count, ...(g.app !== undefined ? { app: g.app } : {}), match };
}

/** What the user can choose from: at most 30, the ones the app called last first. */
export function faultCandidates(exchanges: readonly Exchange[]): FaultCandidate[] {
  const out: FaultCandidate[] = [];
  for (const g of [...groups(exchanges).values()].sort((a, b) => b.last - a.last)) {
    const c = candidateOf(g);
    if (!c) continue;
    const { match: _match, ...shown } = c;
    out.push(shown);
    if (out.length === MAX_FAULT_ENDPOINTS) break;
  }
  return out;
}

/** The chosen endpoints with everything their tests need; a key without traffic (any more) is missing. */
export function planEndpoints(exchanges: readonly Exchange[], keys: readonly string[]): PlannedEndpoint[] {
  const all = groups(exchanges);
  const out: PlannedEndpoint[] = [];
  for (const key of new Set(keys)) {
    const g = all.get(key);
    const c = g && candidateOf(g);
    if (g && c) out.push({ ...c, changed: changedAnswers(g.samples) });
  }
  return out;
}

/**
 * A rule of the user answers this endpoint now, and a check rule that changes the real answer gives way to it (§26.9): all
 * these cases from what is recorded, whoever answered, so that no server is asked.
 */
export function changedFromRecorded(exchanges: readonly Exchange[], key: string): PlannedEndpoint['changed'] {
  return changedAnswers(groups(exchanges).get(key)?.samples ?? [], true);
}

export function caseApplies(e: PlannedEndpoint, c: FaultCase): boolean {
  return c === 'empty' || c === 'null-fields' || c === 'wrong-types' ? !!e.changed[c] : true;
}

// ------------------------------------------------------------------ matching one endpoint

/** Each only matches texts that `isIdSegment` calls an id (unit-tested), so no other route can slip in. */
const ID_KINDS: readonly { test: RegExp; source: string }[] = [
  { test: /^-?\d{1,99}$/, source: '-?\\d{1,99}' },
  { test: /^(?=[\w+-]{0,98}\d)(?=[\w+-]{0,98}[A-Za-z])[\w+-]{16,99}={0,2}$/, source: '(?=[\\w+-]{0,98}\\d)(?=[\\w+-]{0,98}[A-Za-z])[\\w+-]{16,99}={0,2}' },
  { test: /^(?=[a-fA-F]{0,14}\d)(?=\d{0,14}[a-fA-F])[\da-fA-F]{8,15}$/, source: '(?=[a-fA-F]{0,14}\\d)(?=\\d{0,14}[a-fA-F])[\\da-fA-F]{8,15}' },
];

const literal = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
const decoded = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The regex source of the ids seen in one place; one of no known kind (escaped, very long) as it is. */
function idSource(seen: readonly string[]): string {
  const sources = new Set(seen.map((s) => ID_KINDS.find((k) => k.test.test(s))?.source ?? literal(s)));
  return sources.size === 1 ? [...sources][0] : `(?:${[...sources].join('|')})`;
}

function regexFor(calls: readonly Target[]): string {
  const paths = calls.map((c) => c.path.split('/'));
  const segments = paths[0].map((s, i) => (isIdSegment(decoded(s)) ? idSource(paths.map((p) => p[i])) : literal(s)));
  // any query, or none
  return `/^${literal(calls[0].rawOrigin)}${segments.join('\\/')}(?:\\?|$)/`;
}

/** A matcher for this endpoint and nothing else, or undefined. `calls`: newest first, all of one endpoint. */
export function matcherFor(calls: readonly Target[]): Matcher | undefined {
  const newest = calls[0];
  const same = calls.filter((c) => c.rawOrigin === newest.rawOrigin);
  const query = newest.url.indexOf('?');
  const base = query < 0 ? newest.url : newest.url.slice(0, query);
  const patterns = [
    () => regexFor(same),
    () => regexFor([newest]),
    // A rule's regex has 256 characters: past that, the address the app called last.
    () => `/^${literal(newest.rawOrigin + newest.path)}(?:\\?|$)/`,
    () => (query < 0 ? base : `${base}?*`),
  ];
  for (const make of patterns) {
    const match: Matcher = { method: 'GET', url: make(), ...(newest.operation ? { graphqlOperation: newest.operation } : {}) };
    if (!isInvalidMatcher(match) && matches(match, 'GET', newest.url)) return match;
  }
  return undefined;
}

// ------------------------------------------------------------------ empty, null and wrongly typed answers

interface Shape {
  empty?: MutateOp[];
  'null-fields'?: MutateOp[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const NO_FIELDS: MutateOp[] = [{ path: '$', op: 'set', valueJson: '{}' }];
const NO_ITEMS: MutateOp[] = [{ path: '$', op: 'set', valueJson: '[]' }];
const NULL_FIELDS: MutateOp[] = [{ path: '$[*]', op: 'null' }];
const NULL_ITEM_FIELDS: MutateOp[] = [{ path: '$[*][*]', op: 'null' }];

/** Lists of objects in an answer that wraps them (`{items: […], total}`, `{data: {items: […]}}`): "empty" is an empty list there. */
function wrappedLists(root: Record<string, unknown>): string[] {
  const isList = (v: unknown) => Array.isArray(v) && isObject(v[0]);
  const top = Object.keys(root).filter((k) => isList(root[k]));
  if (top.length) return top.map((k) => formatPath([{ key: k }]));
  return Object.keys(root).flatMap((k) => {
    const inner = root[k];
    return isObject(inner) ? Object.keys(inner).filter((i) => isList(inner[i])).map((i) => formatPath([{ key: k }, { key: i }])) : [];
  });
}

/** How an answer like this one is made empty, and its fields null. Nothing for what is empty already or has no fields. */
function shapeOf(e: Exchange): Shape {
  const body = e.responseBody;
  const text = body?.text.trim() ?? '';
  if (body?.truncated || text.length > MAX_PARSED_CHARS) {
    return text[0] === '[' ? { empty: NO_ITEMS, 'null-fields': NULL_ITEM_FIELDS } : text[0] === '{' ? { empty: NO_FIELDS, 'null-fields': NULL_FIELDS } : {};
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return {};
  }
  if (Array.isArray(root)) {
    return { ...(root.length ? { empty: NO_ITEMS } : {}), ...(root.some((x) => isObject(x) && Object.keys(x).length) ? { 'null-fields': NULL_ITEM_FIELDS } : {}) };
  }
  if (!isObject(root) || !Object.keys(root).length) return {};
  const lists = wrappedLists(root).slice(0, MAX_LISTS);
  return {
    empty: lists.length ? lists.map((path) => ({ path, op: 'set' as const, valueJson: '[]' })) : NO_FIELDS,
    ...(Object.values(root).some((v) => v !== null) ? { 'null-fields': NULL_FIELDS } : {}),
  };
}

function changedAnswers(samples: readonly Exchange[], recorded = false): PlannedEndpoint['changed'] {
  const out: PlannedEndpoint['changed'] = {};
  // Made up by a mock, a collection or a recording (there may be no server to ask), or by a rule the check's would hide.
  const byRule = (e?: Exchange) => e?.state === 'mocked' || !!e?.matchedRuleId;
  const mocked = recorded || byRule(samples[0]);
  const alike = samples.filter((e) => recorded || byRule(e) === mocked);
  const shapes = alike.map((e) => ({ e, shape: shapeOf(e) }));
  // `{items: []}` doesn't show that `items` is a list of things: an older answer that does goes first
  const lists = shapes.filter((s) => s.shape.empty !== NO_FIELDS);
  for (const { e, shape } of [...lists, ...shapes]) {
    for (const c of ['empty', 'null-fields'] as const) {
      const ops = shape[c];
      if (out[c] || !ops) continue;
      const action: RuleAction | undefined = mocked ? changedMock(e, ops) : { kind: 'mutate', ops };
      if (action) out[c] = action;
    }
  }
  const wrong = wrongTypes(alike, mocked);
  if (wrong) out['wrong-types'] = wrong;
  return out;
}

/** The recorded answer with `ops` applied to its text (numbers stay as written: `1.0` is a double in Dart). */
function changedMock(e: Exchange, ops: readonly MutateOp[]): RuleAction | undefined {
  const text = e.responseBody && !e.responseBody.truncated ? e.responseBody.text : undefined;
  const root = text === undefined ? undefined : parseJsonTree(text).root;
  if (text === undefined || !root) return undefined;
  let body: string;
  if (ops === NO_FIELDS || ops === NO_ITEMS) body = ops[0].valueJson!;
  else if (ops === NULL_FIELDS) body = nulled(root, text);
  else if (ops === NULL_ITEM_FIELDS) body = root.type === 'array' ? `[${root.items.map((i) => nulled(i, text)).join(',')}]` : text;
  else {
    const paths = new Set(ops.map((o) => o.path));
    const spans: JsonNode[] = [];
    const find = (n: JsonNode, at: { key: string }[]) => {
      if (n.type === 'array' && paths.has(formatPath(at))) spans.push(n);
      else if (n.type === 'object' && at.length < 2) for (const m of n.members) find(m.value, [...at, { key: m.key }]);
    };
    find(root, []);
    body = text;
    for (const n of spans.sort((a, b) => b.start - a.start)) body = `${body.slice(0, n.start)}[]${body.slice(n.end)}`;
  }
  return answerLike(e, body);
}

const answerLike = (e: Exchange, body: string): RuleAction => ({ kind: 'mock', status: e.status ?? 200, headers: { 'content-type': contentType(e) || 'application/json' }, body });

function nulled(n: JsonNode, text: string): string {
  if (n.type === 'object') return `{${n.members.map((m) => `${m.keyRaw}:null`).join(',')}}`;
  if (n.type === 'array') return `[${n.items.map(() => 'null').join(',')}]`;
  return text.slice(n.start, n.end);
}

/** What a field holds; Dart's `int` and `double` are one here, as a server writes `2` and `2.5` in the same field. */
type Kind = 'text' | 'number' | 'flag' | 'list' | 'object';
const KINDS: Readonly<Record<JsonType, Kind | undefined>> = { String: 'text', int: 'number', double: 'number', bool: 'flag', List: 'list', Map: 'object', Null: undefined };
const NODE_KINDS: Readonly<Record<JsonNode['type'], Kind>> = { string: 'text', number: 'number', literal: 'flag', array: 'list', object: 'object' };
/** §28.4: what stands there instead. */
const OTHER_TYPE: Readonly<Record<Kind, string>> = { text: '1', number: '"text"', flag: '"text"', list: '{}', object: '[]' };

interface Fields {
  /** Fields of the objects in a top-level list, else of the one object. */
  list: boolean;
  /** undefined: not the same everywhere, so left alone. */
  kinds: Map<string, Kind | undefined>;
  /** Fields with a value in every object that was seen. */
  always: Set<string>;
}

/** The fields of these answers (newest first) in the scope of `null-fields`. An answer kept in part counts as far as it goes. */
function fieldsOf(samples: readonly Exchange[]): Fields | undefined {
  let list: boolean | undefined;
  let objects = 0;
  const kinds: Fields['kinds'] = new Map();
  const filled = new Map<string, number>();
  for (const { responseBody: body } of samples) {
    const text = body?.text.trim() ?? '';
    const root = rootType(text);
    if ((root !== 'List' && root !== 'Map') || (list !== undefined && list !== (root === 'List'))) continue;
    const at = root === 'List' ? 2 : 1;
    const found: Map<string, Kind | undefined>[] = [];
    let depth = 0;
    let own: Map<string, Kind | undefined> | undefined;
    let key: string | undefined;
    const holds = (type: JsonType) => {
      if (depth === at && own && key !== undefined) own.set(key, KINDS[type]); // given twice: Dart keeps the last one
    };
    const end = walkJson(
      text,
      {
        open(array) {
          holds(array ? 'List' : 'Map');
          if (++depth === at) own = array ? undefined : new Map();
        },
        close() {
          if (depth-- !== at || !own) return;
          found.push(own);
          own = undefined;
        },
        key(start, stop) {
          if (depth === at) key = stop - start <= MAX_FIELD_NAME ? stringValue(text, start, stop) : undefined;
        },
        value: holds,
      },
      { chars: MAX_PARSED_CHARS, values: MAX_VALUES },
    );
    if (end === 'invalid' || (end === 'cut' && !body?.truncated)) continue; // nothing to change in it
    if (!found.length && own) found.push(own);
    if (found.length) list = root === 'List';
    for (const fields of found) {
      objects++;
      for (const [name, kind] of fields) {
        if (!kind) continue;
        filled.set(name, (filled.get(name) ?? 0) + 1);
        kinds.set(name, !kinds.has(name) || kinds.get(name) === kind ? kind : undefined);
      }
    }
  }
  return list === undefined ? undefined : { list, kinds, always: new Set([...filled].flatMap(([name, n]) => (n === objects ? [name] : []))) };
}

/**
 * Each field in another type (§28.4), at most 20 fields; nothing when no field has one type. The proxy's `set` also writes where a field is
 * null or missing, so in a real answer only fields that always had a value are changed; in a recorded one the nulls are seen and stay.
 */
function wrongTypes(samples: readonly Exchange[], mocked: boolean): RuleAction | undefined {
  const fields = fieldsOf(samples);
  if (!fields) return undefined;
  const chosen = new Map<string, Kind>();
  for (const [name, kind] of fields.kinds) if (kind && chosen.size < MAX_WRONG_FIELDS && (mocked || fields.always.has(name))) chosen.set(name, kind);
  if (!chosen.size) return undefined;
  if (!mocked) {
    const ops = [...chosen].map(([key, kind]): MutateOp => ({ path: formatPath([...(fields.list ? [{ wildcard: true as const }] : []), { key }]), op: 'set', valueJson: OTHER_TYPE[kind] }));
    return { kind: 'mutate', ops };
  }
  for (const e of samples) {
    const body = e.responseBody && !e.responseBody.truncated ? wronglyTyped(e.responseBody.text, fields.list, chosen) : undefined;
    if (body !== undefined) return answerLike(e, body);
  }
  return undefined;
}

/** `text` with the values of these fields replaced, everything else as written; undefined when it has none of them. */
function wronglyTyped(text: string, list: boolean, fields: ReadonlyMap<string, Kind>): string | undefined {
  const { root } = parseJsonTree(text);
  const objects = !root ? [] : list ? (root.type === 'array' ? root.items : []) : [root];
  let body = '';
  let from = 0;
  for (const o of objects) {
    if (o.type !== 'object') continue;
    for (const { key, value: v } of o.members) {
      const kind = fields.get(key);
      if (!kind || kind !== NODE_KINDS[v.type] || (v.type === 'literal' && v.raw === 'null')) continue;
      body += text.slice(from, v.start) + OTHER_TYPE[kind];
      from = v.end;
    }
  }
  return from ? body + text.slice(from) : undefined;
}

// ------------------------------------------------------------------ the rule for one case

export const CASE_NAMES: Readonly<Record<FaultCase, string>> = {
  'error-500': '500 error',
  unauthorized: '401 unauthorized',
  timeout: 'timeout',
  offline: 'offline',
  empty: 'empty answer',
  'null-fields': 'null fields',
  'wrong-types': 'wrong types',
  'broken-json': 'broken JSON',
};

function madeUp(status: number, error: string, headers: Record<string, string> = {}, delayMs?: number): RuleAction {
  return {
    kind: 'mock',
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ error, message: 'Resilience check of Flutter Intercept: this answer is made up.' }),
    ...(delayMs ? { delayMs } : {}),
  };
}

function actionFor(e: PlannedEndpoint, c: FaultCase): RuleAction | undefined {
  switch (c) {
    case 'error-500':
      return madeUp(500, 'Internal Server Error');
    case 'unauthorized':
      return madeUp(401, 'Unauthorized', { 'www-authenticate': 'Bearer' });
    case 'timeout':
      return madeUp(504, 'Gateway Timeout', {}, TIMEOUT_ANSWER_MS);
    case 'offline':
      // the connection closes without an answer, as with the offline network profile
      return { kind: 'fault', fault: 'dns' };
    case 'broken-json':
      return { kind: 'mock', status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: BROKEN_JSON };
    default:
      return e.changed[c];
  }
}

/**
 * The host-only rule of one test: this endpoint, once. `offline` twice: a browser sends a GET again by itself when a connection it
 * had used before closes without an answer, and the app would never know (measured with Chrome). The runner takes the rule away.
 */
export function checkRule(e: PlannedEndpoint, c: FaultCase, id: string): Rule | undefined {
  const action = actionFor(e, c);
  return action && { id: `${CHECK_RULE_PREFIX}${id}`, enabled: true, name: `Resilience check: ${CASE_NAMES[c]}`, match: e.match, action, times: c === 'offline' ? 2 : 1 };
}

/** Did the app get what the case promises? False: it left first, or the real answer couldn't be changed. */
export function gotAnswer(e: Exchange, rule: Rule, c: FaultCase): boolean {
  // It waited until the 504, or gave up: that's `error` without a status in the proxy (no server was asked, nothing else fails here).
  if (c === 'timeout') return e.state === 'mocked' || e.state === 'aborted' || (e.state === 'error' && e.status === undefined);
  if (rule.action.kind === 'fault') return e.state === 'blocked';
  if (rule.action.kind === 'mock') return e.state === 'mocked' && e.status === rule.action.status;
  return e.state === 'completed' && !!e.status && e.status >= 200 && e.status <= 299 && /(?:^| · )Mutated: /.test(e.simulated ?? '');
}
