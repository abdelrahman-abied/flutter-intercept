/**
 * CONTRACTS §28.3: one request as Markdown for a colleague, most likely one who works on the server. Pure.
 *
 * A report is made to be sent: secrets are taken out always, whatever the setting for agents says (clean.ts), headers nobody
 * knows are named without their value, and text of the app or the server can't end the code it stands in (markdown.ts). It
 * begins with what Flutter Intercept did to the request: nobody should look for the reason of an answer the server never gave.
 */
import { STATUS_CODES } from 'http';
import { fileURLToPath } from 'url';
import type { Body, Exchange, Frame, Rule, RuleAction, StackFrame } from '@flutter-intercept/proxy';
import { sniffType } from '@flutter-intercept/proxy/multipart';
import { isSensitiveHeader, ownHeaderEntries, REDACTED, redactFrameText, redactGrpcMetadata, redactHeaders, redactMockFrameText, redactSecretValues, redactText, redactUrl, setOwn, type Headers } from '../agent/redact';
import { toSnippet } from '../codegen/snippets';
import { hidePathKeys } from '../errors/message';
import type { AppError, ErrorEvidence, ErrorLink } from '../errors/types';
import { isCheckRuleId } from '../faults/plan';
import { grpcCodeName } from '../grpc/service';
import { COLLECTION_RULE_PREFIX } from '../mocks/types';
import type { OpenedFile } from '../opened/types';
import { projectRelative } from '../source/resolve';
import { cleanMessage, cleanUrl, scrub, Secrets } from './clean';
import { fence, inlineCode, shorten, visible } from './markdown';

export const MAX_REPORT_CHARS = 20_000;
export const MAX_REPORT_BODY_CHARS = 4_000;

const MAX_ERRORS = 3;
const MAX_ERROR_CHARS = 700;
const MAX_URL_CHARS = 1_500;
const MAX_HEADER_CHARS = 300;
const MAX_HEADERS_CHARS = 1_500;
const MAX_OTHER_HEADERS = 20;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 300;
const MAX_MESSAGES_CHARS = 3_000;
const MAX_NOTES = 5;

export type ReportError = Pick<AppError, 'message' | 'links'> & Partial<Pick<AppError, 'at' | 'lastAt' | 'count' | 'frames' | 'appFrame' | 'widget'>>;

export interface ReportOptions {
  /** The app's errors; those linked to this request are told. For agents: with the message and links they may see. */
  errors?: readonly ReportError[];
  /** The app's name, when several run. Never the device's: people name those after themselves. */
  app?: string;
  /** The rule with the id `matchedRuleId`, when it is still there. Not for a request of an opened file. */
  rule?: Pick<Rule, 'name' | 'action'>;
  /** The opened file the request is from. */
  file?: Pick<OpenedFile, 'kind' | 'name'>;
  /** The project folders: a source file is named by its path in them, any other by its name. */
  projectRoots?: readonly string[];
}

/** Why there is no report of this request; undefined = there is one. */
export function reportRefusal(e: Pick<Exchange, 'kind'>): string | undefined {
  return e.kind === 'tunnel' ? "This connection was passed through without being read, so there is nothing to report. Its server's address is all that is known." : undefined;
}

/** Throws a readable Error for a tunnel; anything else gives a text of at most 20,000 characters. */
export function requestReport(e: Exchange, options: ReportOptions = {}): string {
  const refusal = reportRefusal(e);
  if (refusal) throw new Error(refusal);
  const secrets = Secrets.of(e);
  let text = '';
  for (const max of [MAX_REPORT_BODY_CHARS, 2_000, 500, 100]) {
    text = build(e, options, secrets, max);
    if (text.length <= MAX_REPORT_CHARS) break;
  }
  return text;
}

/** What "Save…" offers: `report-GET-v1-orders-42.md`. A name every system takes. */
export function reportFileName(e: Exchange): string {
  const path = pathOf(cleanUrl(String(e.url ?? ''), Secrets.of(e))).replace(/%[0-9A-F]{2}|\[redacted\]/gi, '-');
  const name = `${methodOf(e)}-${path}`.replace(/[^A-Za-z0-9._]+/g, '-').replace(/(^|-)[-.]+/g, '$1').slice(0, 60).replace(/[-.]+$/, '');
  return `report-${name || 'request'}.md`;
}

function build(e: Exchange, o: ReportOptions, secrets: Secrets, maxBody: number): string {
  const errors = errorsOf(e, o.errors ?? []);
  const url = cleanUrl(String(e.url ?? ''), secrets);
  const request = headersOf(e.requestHeaders, e.kind === 'grpc', secrets);
  const parts = [`# ${title(e, url, errors)}`];
  const did = whatWeDid(e, o, secrets);
  if (did.length) parts.push(did.map((n) => `> ${n}`).join('\n>\n'));
  parts.push(facts(e, o, url, secrets), ...errorSection(e, errors, o, secrets));
  parts.push('## Request', ...side(e, 'request', request, secrets, maxBody));
  if (e.status !== undefined || e.responseHeaders || e.responseBody) {
    parts.push('## Answer', ...side(e, 'response', headersOf(e.responseHeaders, e.kind === 'grpc', secrets), secrets, maxBody));
  }
  parts.push(...messages(e, secrets));
  const end = `---\n\nRecorded in a debug session with Flutter Intercept. Secrets that were recognised read \`${REDACTED}\`.`;
  const used = parts.join('\n\n').length + end.length + 100;
  return `${[...parts, ...curl(e, url, request, secrets, maxBody, MAX_REPORT_CHARS - used), end].join('\n\n')}\n`;
}

// ------------------------------------------------------------------ first lines

const methodOf = (e: Exchange): string => String(e.method ?? '').toUpperCase().replace(/[^!#$%&'*+.^_|~0-9A-Z-]/g, '').slice(0, 32) || 'GET';

function pathOf(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').replace(/[?#].*$/s, '') || '/';
}

const isOpen = (e: Exchange): boolean => e.state === 'pending' || e.state === 'paused-request' || e.state === 'paused-response';
const isWsMocked = (e: Exchange): boolean => e.kind === 'websocket' && /(?:^|· )WebSocket mock$/.test(e.simulated ?? '');
const isMocked = (e: Exchange): boolean => e.state === 'mocked' || isWsMocked(e);

function title(e: Exchange, url: string, errors: readonly LinkedError[]): string {
  const call = e.kind === 'grpc' && e.grpc ? `gRPC ${e.grpc.service}/${e.grpc.method}` : `${e.kind === 'websocket' ? 'WebSocket' : methodOf(e)} ${pathOf(url)}`;
  const operation = e.graphql?.operationName ? ` (${inlineCode(e.graphql.operationName, 60)})` : '';
  return `${inlineCode(call, 120)}${operation} ${outcome(e)}${errors.some((x) => x.link.confidence === 'likely') ? ', and the app failed' : ''}`;
}

function outcome(e: Exchange): string {
  if (isMocked(e)) return `was answered by a mock${e.status === undefined ? '' : ` with ${statusOf(e)}`}`;
  if (e.state === 'blocked') return 'was stopped by Flutter Intercept';
  if (e.state === 'error') return 'failed';
  if (e.state === 'aborted') return 'was cancelled';
  if (e.kind === 'grpc' && e.grpc?.statusCode !== undefined) return `answered ${statusOf(e)}`;
  if (e.kind === 'websocket' && e.status === 101) return 'was opened';
  if (e.status !== undefined && !(e.kind === undefined && isOpen(e))) return `answered ${statusOf(e)}`;
  return 'has no answer yet';
}

function statusOf(e: Exchange, withName = false): string {
  const code = e.kind === 'grpc' ? e.grpc?.statusCode : undefined;
  if (code !== undefined) return `gRPC ${Number(code)} ${grpcCodeName(code) ?? ''}`.trim();
  return `${Number(e.status)}${withName ? ` ${STATUS_CODES[Number(e.status)] ?? ''}` : ''}`.trim();
}

const ms = (n: number): string => (n < 10_000 ? `${Math.round(n).toLocaleString('en-US')} ms` : `${(n / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s`);
const bytes = (n: number): string => `${Math.max(0, n).toLocaleString('en-US')} ${n === 1 ? 'byte' : 'bytes'}`;
const isTime = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 8e15;

// ------------------------------------------------------------------ what Flutter Intercept did to it

const KIND: Record<RuleAction['kind'], string> = {
  mock: 'mock', block: 'block', breakpoint: 'breakpoint', throttle: 'slow down', fault: 'fault', mutate: 'changes fields of the answer', cors: 'CORS headers',
  sequence: 'several answers in turn', mapRemote: 'sends it to another server', rewrite: 'changes headers, status or body', script: 'script', grpcMock: 'gRPC mock',
  handler: 'mock with data of its own', wsMock: 'WebSocket mock',
};

function ruleWords(e: Exchange, o: ReportOptions, secrets: Secrets): string {
  if (isCheckRuleId(e.matchedRuleId)) return 'the resilience check';
  if (e.matchedRuleId?.startsWith(COLLECTION_RULE_PREFIX)) return 'a mock from an API collection';
  if (!o.rule) return 'a rule';
  const kind = KIND[o.rule.action.kind];
  return `the rule ${o.rule.name ? inlineCode(scrub(redactText(o.rule.name), secrets), 80) : 'without a name'}${kind ? ` (${kind})` : ''}`;
}

/** One paragraph each. The first one says whether the answer is the server's. */
function whatWeDid(e: Exchange, o: ReportOptions, secrets: Secrets): string[] {
  const out: string[] = [];
  const how = e.simulated ? inlineCode(scrub(redactText(String(e.simulated)), secrets), 200) : '';
  const by = ruleWords(e, o, secrets);
  if (o.file?.kind === 'sample') out.push('**This is sample traffic.** It comes with Flutter Intercept and is made up: there is no such app and no such server.');
  if (isMocked(e)) {
    out.push(
      /^Replayed\b/.test(e.simulated ?? '')
        ? `**This answer did not come from the server.** It was played back from a recording: ${how}.`
        : `**This answer did not come from the server.** Flutter Intercept made it up: ${by}${how ? `, ${how}` : ''}.`,
    );
  } else if (e.state === 'blocked') {
    out.push(`**The server is not the reason.** Flutter Intercept stopped this request or its answer on purpose: ${e.matchedRuleId ? by : 'its settings'}${how ? `, ${how}` : ''}.`);
  } else if (e.matchedRuleId) {
    out.push(`**What the app got may not be what the server sent.** Flutter Intercept worked on this request: ${by}${how ? `, ${how}` : ''}.`);
  } else if (how) out.push(`**Not under usual conditions.** Flutter Intercept worked on this request: ${how}.`);
  if (/(?:^|· )Mapped to /.test(e.simulated ?? '')) out.push('It went to another server than its address says.');
  const added = (e.timings?.pausedMs ?? 0) + (e.timings?.delayMs ?? 0);
  if (added >= 1) out.push(`${ms(added)} of its time were added here (a breakpoint or a delay), not by the server.${(e.timings?.pausedMs ?? 0) >= 1 ? ' At a breakpoint, what is sent on can be edited.' : ''}`);
  if (e.initiator) out.push(`The app did not send this request: ${e.initiator === 'agent' ? 'an AI agent' : 'a person'} sent it from Flutter Intercept${e.resentFrom ? ', as a copy of an earlier one that may have been edited' : ''}.`);
  if (e.cors?.patched) out.push('The CORS headers of the answer were added by Flutter Intercept.');
  const frames = framesOf(e);
  const touched = [['edited', frames.filter((f) => f.edited).length], ['sent by hand', frames.filter((f) => f.injected).length], ['held back', frames.filter((f) => f.dropped).length]] as const;
  if (touched.some(([, n]) => n)) out.push(`Messages that are not as the app or the server sent them: ${touched.filter(([, n]) => n).map(([what, n]) => `${n} ${what}`).join(', ')}.`);
  return out;
}

// ------------------------------------------------------------------ facts

function facts(e: Exchange, o: ReportOptions, url: string, secrets: Secrets): string {
  const out: string[] = [];
  const line = (name: string, value: string) => out.push(`- ${name}: ${value}`);
  const text = (t: string, max?: number) => inlineCode(scrub(redactText(t), secrets), max);
  if (isTime(e.startedAt)) line('Sent', new Date(e.startedAt).toISOString().replace('T', ' ').replace('Z', ' UTC'));
  line('Request', inlineCode(`${methodOf(e)} ${url}`, MAX_URL_CHARS));
  if (e.graphql?.operationName) line('GraphQL', `${e.graphql.operationType ?? 'operation'} ${inlineCode(e.graphql.operationName, 100)}`);
  const took = isTime(e.durationMs) ? `, after ${ms(e.durationMs)}` : '';
  const waited = isTime(e.timings?.waitMs) && !isMocked(e) && e.state !== 'blocked' ? ` (${ms(e.timings.waitMs)} of it waiting for the server)` : '';
  if (e.status !== undefined) line('Answer', `${e.kind === 'grpc' && e.grpc?.statusCode !== undefined ? `${statusOf(e)}, HTTP ${Number(e.status)}` : statusOf(e, true)}${took}${waited}`);
  else line('Answer', `none${took}`);
  if (e.grpc?.statusMessage) line('gRPC message', text(e.grpc.statusMessage, 300));
  if (e.error) line('Error', inlineCode(messageText(e.error, o, secrets), 500));
  if (o.app) line('App', inlineCode(o.app, 100));
  if (e.screen) line('Screen', text(redactUrl(String(e.screen)))); // often a path
  if (o.file && o.file.kind !== 'sample') line('From', `${o.file.kind === 'har' ? 'the file' : 'the recording'} ${text(o.file.name, 100)}`);
  for (const n of (e.notes ?? []).slice(0, MAX_NOTES)) if (typeof n === 'string') line('Note', inlineCode(messageText(n, o, secrets), 200));
  return out.join('\n');
}

const messageText = (t: string, o: ReportOptions, secrets: Secrets): string => cleanMessage(String(t).slice(0, 4_000), secrets, (p) => fileLabel(p, o), o.projectRoots);

/** A file by its path in the project, else by its name: folders tell who the user is. */
function fileLabel(absolute: string, o: ReportOptions): string {
  return projectRelative(absolute, [...(o.projectRoots ?? [])]) || (absolute.split(/[\\/]/).filter(Boolean).pop() ?? '…');
}

// ------------------------------------------------------------------ errors of the app

interface LinkedError {
  error: ReportError;
  link: ErrorLink;
}

/** The best reason first, then the newest. */
function errorsOf(e: Exchange, errors: readonly ReportError[]): LinkedError[] {
  const out: LinkedError[] = [];
  for (const error of errors) {
    const link = error.links?.find((l) => l.exchangeId === e.id);
    if (link) out.push({ error, link });
  }
  return out.sort((a, b) => Number(b.link.confidence === 'likely') - Number(a.link.confidence === 'likely') || (b.error.lastAt ?? 0) - (a.error.lastAt ?? 0));
}

const RANK: Record<ErrorEvidence['kind'], number> = { value: 0, quote: 1, http: 2, call: 3, class: 4 };
/** Dart's word for a JSON value → how it reads after "is", as in the panel. */
const IS: Record<string, string> = { Null: 'null', missing: 'missing', 'empty List': 'an empty list' };

function reason(x: ErrorEvidence, durationMs: number | undefined): string {
  switch (x.kind) {
    case 'value': {
      const is = Object.prototype.hasOwnProperty.call(IS, x.actual) ? IS[x.actual] : `of type ${inlineCode(x.actual, 100)}`;
      return `${x.path === '$' ? 'this answer' : inlineCode(hidePathKeys(x.path), 200)} is ${is}${x.path === '$' ? '' : ' in this answer'}${x.expected ? `, the app expects ${inlineCode(x.expected, 100)}` : ''}`;
    }
    case 'quote': return 'the error quotes this answer';
    case 'http':
      if (x.detail === 'timeout') return `the app gave up waiting for the answer${durationMs === undefined ? '' : ` after ${ms(durationMs)}`}`;
      return x.detail === 'url' ? 'the error names this address' : `the error names this status${x.status === undefined ? '' : `, ${Number(x.status)}`}`;
    case 'call': return `it happened in the function that sent the request, ${inlineCode(x.fn, 150)}`;
    case 'class': return `it happened in the class that sent the request, ${inlineCode(x.name, 150)}`;
  }
}

function errorSection(e: Exchange, errors: readonly LinkedError[], o: ReportOptions, secrets: Secrets): string[] {
  if (!errors.length) return [];
  const out = ['## What failed in the app'];
  for (const { error, link } of errors.slice(0, MAX_ERRORS)) {
    const why = [...link.evidence].sort((a, b) => RANK[a.kind] - RANK[b.kind]).slice(0, 2).map((x) => reason(x, e.durationMs)).join('; ');
    out.push(`${link.confidence === 'likely' ? 'Likely because of this request' : 'Possibly related'}${why ? `: ${why}` : ''}.`);
    out.push(fence(shorten(visible(messageText(error.message, o, secrets)), MAX_ERROR_CHARS)));
    const place = placeOf(error, o);
    const count = (error.count ?? 1) > 1 ? `It happened ${Number(error.count).toLocaleString('en-US')} times.` : '';
    if (place || count) out.push([place, count].filter(Boolean).join(' '));
  }
  if (errors.length > MAX_ERRORS) out.push(`${errors.length - MAX_ERRORS} more of the app's errors are linked to this request.`);
  return out;
}

function placeOf(error: ReportError, o: ReportOptions): string {
  const f = error.appFrame === undefined ? undefined : error.frames?.[error.appFrame];
  const widget = error.widget ? ` (widget ${inlineCode(error.widget, 100)})` : '';
  if (!f) return widget ? `In the app${widget}.` : '';
  return `In the app: ${inlineCode(`${sourceFile(f, o)}${f.line === undefined ? '' : `:${Number(f.line)}`}`, 200)}${f.fn ? `, ${inlineCode(f.fn, 150)}` : ''}${widget}.`;
}

/** `package:shop/src/me.dart` → `lib/src/me.dart (shop)`; a file outside of the project only by its name. */
function sourceFile(f: StackFrame, o: ReportOptions): string {
  const uri = String(f.uri);
  const p = /^package:([^/]+)\/(.+)$/.exec(uri);
  if (p) return `lib/${p[2]}`;
  if (!uri.startsWith('file:')) return uri;
  try {
    return fileLabel(fileURLToPath(uri), o);
  } catch {
    return uri.split('/').pop() || 'a file';
  }
}

// ------------------------------------------------------------------ headers

/** By which a server finds the request in its log. They look like tokens, and are none. */
const REQUEST_ID = /^(?:(?:x-)?(?:request|correlation|trace|transaction|operation|client-request)-?id|traceparent|x-b3-(?:traceid|spanid|parentspanid)|x-cloud-trace-context|x-amzn?-(?:trace-id|requestid|request-id|cf-id|cf-pop|id-2)|cf-ray|x-ms-(?:client-)?request-id|x-goog-request-id|x-vercel-id|fly-request-id|x-datadog-(?:trace|parent)-id|sentry-trace|x-served-by)$/;
const KNOWN = new RegExp(
  '^(?:accept|accept-language|accept-encoding|accept-ranges|access-control-.+|age|allow|cache-control|content-(?:type|encoding|language|disposition|range|length)|date|deprecation|etag|' +
    'expires|if-(?:match|none-match|modified-since|unmodified-since|range)|last-modified|location|origin|pragma|range|referer|retry-after|server|server-timing|sunset|upgrade|user-agent|vary|via|' +
    '(?:x-)?api-version|x-(?:app|client|sdk)-version|x-platform|(?:x-)?idempotency-key|x-(?:cache|error|error-code|powered-by|runtime|http-method-override)|x-graphql-.+|x-apollo-.+|' +
    '(?:x-)?ratelimit-.+|x-rate-limit-.+|sec-websocket-(?:protocol|version|extensions)|grpc-.+|te|trailer)$',
);
/** Of the connection to this computer, not of the request. */
const NOT_TOLD = /^(?::.*|host|connection|keep-alive|proxy-.+|transfer-encoding|x-fi-id)$/;

interface HeaderView {
  shown: { name: string; value: string; whole: boolean }[];
  /** Names of those whose value may be anything. */
  others: string[];
}

function headersOf(headers: Headers | undefined, grpc: boolean, secrets: Secrets): HeaderView {
  const out: HeaderView = { shown: [], others: [] };
  let room = MAX_HEADERS_CHARS;
  for (const [raw, value] of ownHeaderEntries(headers)) {
    const name = raw.toLowerCase();
    if (NOT_TOLD.test(name) || !/^[!#$%&'*+.^_|~0-9a-z-]{1,100}$/.test(name)) continue;
    const id = REQUEST_ID.test(name);
    if (!id && !KNOWN.test(name) && !isSensitiveHeader(name)) {
      if (!out.others.includes(name)) out.others.push(name);
      continue;
    }
    const one: Headers = {};
    setOwn<string | string[]>(one, name, value);
    const red = id ? value : (ownHeaderEntries((grpc ? redactGrpcMetadata : redactHeaders)(one))[0]?.[1] ?? '');
    for (const v of [...new Set(Array.isArray(red) ? red : [red])]) {
      const text = visible(id ? secrets.blank(redactSecretValues(v)) : v === REDACTED ? v : scrub(v, secrets)).replace(/\s+/g, ' ');
      const shown = shorten(text, MAX_HEADER_CHARS);
      room -= name.length + shown.length + 4;
      if (room < 0) {
        if (!out.others.includes(name)) out.others.push(name);
        break;
      }
      out.shown.push({ name, value: shown.length < text.length ? `${shown}…` : shown, whole: shown.length === text.length });
    }
  }
  return out;
}

const otherHeaders = (h: HeaderView): string => {
  const more = h.others.length - MAX_OTHER_HEADERS;
  return `${h.others.slice(0, MAX_OTHER_HEADERS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
};

// ------------------------------------------------------------------ bodies

function side(e: Exchange, which: 'request' | 'response', h: HeaderView, secrets: Secrets, maxBody: number): string[] {
  const out: string[] = [];
  const lines = h.shown.map((x) => `${x.name}: ${x.value}`);
  if (h.others.length) lines.push(`(not shown: ${otherHeaders(h)})`);
  out.push(lines.length ? fence(lines.join('\n')) : 'No headers.');
  // the messages say it all
  if (e.kind === 'websocket' || e.kind === 'grpc' || (which === 'response' && e.kind === 'sse' && framesOf(e).length)) return out;
  const body = which === 'request' ? e.requestBody : e.responseBody;
  const headers = which === 'request' ? e.requestHeaders : e.responseHeaders;
  if (body?.text || body?.omitted) out.push(...bodyOf(body, headers, secrets, maxBody));
  else if (which === 'request' ? !/^(?:GET|HEAD|OPTIONS|DELETE)$/.test(methodOf(e)) : methodOf(e) !== 'HEAD' && e.status !== 204 && e.status !== 304 && !isOpen(e)) out.push('Without a body.');
  return out;
}

const sizeOf = (b: Body): number =>
  b.omitted ? (b.bytes ?? 0) : b.encoding === 'base64' ? Math.floor((b.text.length * 3) / 4) - (b.text.endsWith('==') ? 2 : b.text.endsWith('=') ? 1 : 0) : Buffer.byteLength(b.text, 'utf8');

const mediaType = (headers: Headers | undefined): string => {
  for (const [k, v] of ownHeaderEntries(headers)) {
    if (k.toLowerCase() === 'content-type') return /^\s*([\w.+-]{1,60}\/[\w.+-]{1,60})/.exec(Array.isArray(v) ? (v[0] ?? '') : v)?.[1].toLowerCase() ?? '';
  }
  return '';
};

function bodyOf(b: Body, headers: Headers | undefined, secrets: Secrets, max: number): string[] {
  const type = mediaType(headers);
  const said = [type ? inlineCode(type) : '', bytes(sizeOf(b))].filter(Boolean).join(', ');
  const cutHere = b.truncated ? ' Only the beginning was recorded.' : '';
  if (b.omitted) return [`Body: ${said}, not loaded.`];
  const clean = secrets.cleaned(b, headers);
  if (!clean) {
    const sniffed = sniffType(Buffer.from(b.text.slice(0, 1_000), 'base64'));
    return [`Body: ${said}, binary${sniffed ? ` (${sniffed.toUpperCase()})` : ''}.${cutHere}`];
  }
  const view = shownText(clean.text, clean.json, secrets, max);
  const upload = type === 'multipart/form-data' ? ' Files are named, not included.' : '';
  return [`Body: ${said}.${cutHere}${upload}${view.whole ? '' : ` The first ${view.text.length.toLocaleString('en-US')} characters:`}`, fence(view.text, languageOf(type, clean.json))];
}

const languageOf = (type: string, json: boolean): string => (json ? 'json' : /\bhtml\b|\+html$/.test(type) ? 'html' : /\bxml$/.test(type) ? 'xml' : 'text');

/** What is shown of a long text is cut first: every step after this one costs by the character. */
const WINDOW_ROOM = 8_192;

/** `text` up to the last place where no word can be cut in two: half a token is not recognised. */
function windowOf(text: string, max: number): string {
  if (text.length <= max) return text;
  for (let i = max - 1; i > 0; i--) if (/[\s"'&,;<>]/.test(text[i])) return text.slice(0, i + 1);
  return `(${text.length.toLocaleString('en-US')} characters without a space)`;
}

function shownText(text: string, json: boolean, secrets: Secrets, max: number): { text: string; whole: boolean } {
  const finish = (t: string): string => visible(scrub(windowOf(t, max + WINDOW_ROOM), secrets), json);
  const compact = finish(text);
  const compactIsAll = text.length <= max + WINDOW_ROOM && compact.length <= max;
  if (json) {
    const laidOut = layout(text, max + WINDOW_ROOM + 1);
    const pretty = finish(laidOut);
    // On one line but complete says more than the first half of it, laid out.
    if (pretty.length <= max && laidOut.length <= max + WINDOW_ROOM) return { text: pretty, whole: true };
    if (!compactIsAll) return { text: shorten(pretty, max), whole: false };
  }
  return compactIsAll ? { text: compact, whole: true } : { text: shorten(compact, max), whole: false };
}

/** The first `max` characters of valid JSON with one value per line. Numbers and texts stay as they are written. */
function layout(text: string, max: number): string {
  const TOKEN = /\s*("(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+)/gy;
  let out = '';
  let depth = 0;
  let open = false;
  const line = () => `\n${' '.repeat(Math.min(2 * depth, 200))}`;
  for (let m = TOKEN.exec(text); m && out.length < max; m = TOKEN.exec(text)) {
    const t = m[1];
    const close = t === '}' || t === ']';
    if (close) depth--;
    if (open !== close) out += open || close ? line() : '';
    open = t === '{' || t === '[';
    if (open) depth++;
    out += t === ':' ? ': ' : t === ',' ? `,${line()}` : t;
  }
  return out.slice(0, max);
}

// ------------------------------------------------------------------ messages of a stream or a gRPC call

const framesOf = (e: Exchange): Frame[] => (Array.isArray(e.frames) ? e.frames.filter((f) => f && typeof f === 'object') : []);

function messages(e: Exchange, secrets: Secrets): string[] {
  const frames = framesOf(e);
  if (!frames.length) return e.kind === 'websocket' || e.kind === 'grpc' ? ['## Messages', 'None were recorded.'] : [];
  const last = frames.slice(-MAX_MESSAGES);
  const lines: string[] = [];
  let room = MAX_MESSAGES_CHARS;
  // the newest ones matter: from the end, as many as there is room for
  for (const f of last.reverse()) {
    const l = messageLine(e, f, secrets);
    room -= l.length + 1;
    if (room < 0) break;
    lines.unshift(l);
  }
  const all = frames.length + (Number(e.framesDropped) || 0);
  const which = lines.length < all ? ` The last ${lines.length}:` : '';
  return ['## Messages', `${all.toLocaleString('en-US')} ${all === 1 ? 'message' : 'messages'}.${which}`, fence(lines.join('\n'))];
}

function messageLine(e: Exchange, f: Frame, secrets: Secrets): string {
  const at = isTime(f.at) && isTime(e.startedAt) ? `+${(Math.max(0, f.at - e.startedAt) / 1000).toFixed(1)} s  ` : '';
  const who = f.kind === 'event' ? 'event' : f.dir === 'send' ? 'app → server' : 'server → app';
  const marks = [f.edited && 'edited', f.injected && 'sent by hand', f.dropped && 'held back', f.truncated && f.kind !== 'message' && 'cut'].filter(Boolean).join(', ');
  let what: string;
  if (f.kind === 'message') what = `message, ${bytes(Number(f.size))}${f.sizeUnknown ? ' compressed' : ''}`;
  else if (f.kind === 'binary' || (f.text === undefined && f.base64 !== undefined)) what = `${f.kind}, ${bytes(Number(f.size))}`;
  else {
    const raw = String(f.text ?? '').slice(0, 64 * 1024);
    const red = isWsMocked(e) && f.dir === 'receive' ? redactMockFrameText(raw) : redactFrameText(raw);
    const text = visible(scrub(windowOf(red, 2 * MAX_MESSAGE_CHARS + WINDOW_ROOM), secrets)).replace(/\s+/g, ' ').trim();
    const shown = shorten(text, MAX_MESSAGE_CHARS);
    const name = f.kind === 'event' && f.event ? `${visible(scrub(redactFrameText(f.event.slice(0, 100)), secrets)).replace(/\s+/g, ' ')}  ` : f.kind === 'text' || f.kind === 'event' ? '' : `${f.kind}${f.closeCode === undefined ? '' : ` ${Number(f.closeCode)}`}  `;
    what = `${name}${shown}${shown.length < text.length ? '…' : ''}`;
  }
  return `${at}${who}  ${what}${marks ? `  (${marks})` : ''}`.trimEnd();
}

// ------------------------------------------------------------------ cURL

function curl(e: Exchange, url: string, h: HeaderView, secrets: Secrets, maxBody: number, room: number): string[] {
  if (e.kind === 'websocket' || e.kind === 'grpc') return [];
  const none = (why: string) => ['## Send it again', `No command: ${why}.`];
  if (!/^https?:\/\//i.test(url) || url.length > MAX_URL_CHARS) return none('its address is too long or none that cURL takes');
  const headers: Headers = {};
  const left = new Set(h.others);
  for (const x of h.shown) {
    if (!x.whole) left.add(x.name);
    else if (x.name !== 'content-length') {
      const known = Object.prototype.hasOwnProperty.call(headers, x.name) ? headers[x.name] : undefined;
      setOwn<string | string[]>(headers, x.name, known === undefined ? x.value : [...(Array.isArray(known) ? known : [known]), x.value]);
    }
  }
  const command = (body: Body | undefined, fromFile = false): string[] | undefined => {
    // Beside the command, not as `#` lines in it: an interactive zsh runs those (REVIEW-20 #6).
    const notes = [
      ...(left.size ? [`Headers left out: ${inlineCode(otherHeaders({ shown: [], others: [...left] }), 2_500)}`] : []),
      ...(fromFile ? [`The body (${bytes(sizeOf(e.requestBody!))}) is not in this command: save it as \`body.bin\`.`] : []),
    ];
    const text = `${toSnippet({ method: methodOf(e), url, headers, ...(body ? { body } : {}) }, 'curl')}${fromFile ? ' \\\n  --data-binary @body.bin' : ''}`;
    const block = fence(text, 'sh');
    const hint = text.includes(REDACTED) ? [`Put your own values where it says \`${REDACTED}\`.`] : [];
    const all = ['## Send it again', ...notes, ...hint, block];
    return all.join('\n\n').length <= room ? all : undefined;
  };
  const b = e.requestBody;
  if (!b?.text) return command(undefined) ?? none('it is too long for this report');
  const clean = b.encoding === 'utf8' && mediaType(e.requestHeaders) !== 'multipart/form-data' ? secrets.cleaned(b, e.requestHeaders) : undefined;
  // On as few lines as the app sent it. It has to be all of it: half a body is another request.
  const text = clean && clean.text.length <= maxBody ? visible(scrub(clean.text, secrets), clean.json) : undefined;
  const whole = text !== undefined && text.length <= maxBody && !b.truncated && !/`{11,}/.test(text) ? command({ text, encoding: 'utf8' }) : undefined;
  return whole ?? command(undefined, true) ?? none('it is too long for this report');
}
