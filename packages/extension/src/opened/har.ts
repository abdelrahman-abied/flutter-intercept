/**
 * A HAR file as exchanges the panel can show (CONTRACTS §26.7). Pure, no vscode, no fs.
 *
 * Reads HAR 1.1 / 1.2 as browsers and proxies write it, and our own export (agent/har.ts) with everything HAR holds of it:
 * `_state`, `_error`, `_graphql`, `_grpc`, … are read wherever they have the right form. Nothing in the file is trusted: an
 * entry without a usable method, URL or start time is left out and counted, everything else that makes no sense is left out
 * of its entry. Only a file that is no HAR at all throws. `problems` say what happened and never quote the file.
 *
 * Cost of a 100 MB file, measured, on the caller's thread: 0.2–0.6 s, about 1 s with 50 headers per request; 0.1 s of it is the
 * look at its structure before `JSON.parse`. Up to 0.5 GB more process memory while it opens (text, parsed tree), about
 * 100–150 MB once the caller drops the text.
 */
import type { Body, Exchange, ExchangeState, GraphqlInfo, Timings } from '@flutter-intercept/proxy';
import { detectGraphql } from '@flutter-intercept/proxy/rules';
import { eventFrames, grpcFields, webSocketFrames } from './streams';
import type { OpenedTraffic } from './types';
import { amount, amountOf, bodyOfBytes, bodyOfText, base64Bytes, countOf, fileName, headerOf, headersOf, isObj, lineOf, listOf, numbered, objOf, screenOf, textOf, urlOf, type HeaderMap, type Obj } from './values';

/** CONTRACTS §26.7. The host checks the file's size before it reads it. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_REQUESTS = 20_000;
export const MAX_PROBLEMS = 5;
/**
 * What `JSON.parse` costs depends on the values, not on the size: 99 MB of `{}` take 11 s and 2 GB. A dense export of 100 MB with
 * 20 000 requests has 1.4 million objects and lists, 4.4 million values in all, 7 levels deep.
 */
export const MAX_CONTAINERS = 4_000_000;
export const MAX_VALUES = 8_000_000;
export const MAX_DEPTH = 200;

const MAX_URL_CHARS = 64 * 1024;
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 300;
/** The last time a JavaScript date can hold. */
const MAX_TIME = 8.64e15;
/** GraphQL is looked for in request bodies up to this (each is parsed once more). */
const MAX_GRAPHQL_CHARS = 256 * 1024;

const METHOD = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/;
const MEDIA_TYPE = /^[\w.+-]{1,100}\/[\w.+-]{1,100}(?:\s*;.*)?$/;
const FINAL_STATES: ReadonlySet<unknown> = new Set<ExchangeState>(['completed', 'mocked', 'blocked', 'aborted', 'error']);
const OPEN_STATES: ReadonlySet<unknown> = new Set<ExchangeState>(['pending', 'paused-request', 'paused-response']);
/** agent/har.ts marks a body that was over the cap with this comment. */
const TRUNCATED_COMMENT = /^body truncated by Flutter Intercept/;

/** A sentence the user can act on; never file content. */
export class OpenFileError extends Error {
  readonly name = 'OpenFileError';
}

interface Tally {
  notAnEntry: number;
  badUrl: number;
  badTime: number;
  beyondLimit: number;
  cutBodies: number;
  missingBodies: number;
  notBase64: number;
}

/** More objects, lists or values than any real export? One pass over the text, before anything is built from it. */
function tooManyParts(text: string): boolean {
  let containers = 0;
  let commas = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // a string: up to its closing quote
      for (i++; i < text.length; i++) {
        const s = text.charCodeAt(i);
        if (s === 0x5c) i++;
        else if (s === 0x22) break;
      }
    } else if (c === 0x2c) {
      if (++commas + containers > MAX_VALUES) return true;
    } else if (c === 0x7b || c === 0x5b) {
      if (++containers > MAX_CONTAINERS || containers + commas > MAX_VALUES || ++depth > MAX_DEPTH) return true;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return false;
}

/** `log.entries`, or a readable error. */
function entriesOf(text: string, file: string): { log: Obj; entries: unknown[] } {
  const no = (why: string): never => {
    throw new OpenFileError(`"${file}" can't be opened: ${why}`);
  };
  if (typeof text !== 'string' || !text.trim()) return no('the file is empty.');
  if (text.length > MAX_FILE_BYTES) return no('it is larger than 100 MB.');
  if (tooManyParts(text)) return no('its content is far more complex than recorded traffic, and reading it could use up all memory.');
  let data: unknown;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    // the parser's own message quotes the file
    return no('it is not a HAR file (its content is not valid JSON; an incomplete download looks like that too).');
  }
  const top = objOf(data);
  if (Array.isArray(top.entries) && typeof top.version === 'number' && !top.log) return no('it is a Flutter Intercept recording, not a HAR file. Open it from "Recordings".');
  const log = objOf(top.log);
  if (!Array.isArray(log.entries)) return no('it is not a HAR file (it has no list of requests, "log.entries").');
  return { log, entries: log.entries };
}

/** Throws an OpenFileError only when `text` is no HAR file (or over the limit). `name`: shown; `id`: part of the exchange ids. */
export function parseHar(text: string, name: string, id: string): OpenedTraffic {
  const file = fileName(name, 'HAR file');
  const { log, entries } = entriesOf(text, file);
  const ours = objOf(log.creator).name === 'Flutter Intercept';
  const t: Tally = { notAnEntry: 0, badUrl: 0, badTime: 0, beyondLimit: 0, cutBodies: 0, missingBodies: 0, notBase64: 0 };
  const exchanges: Exchange[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (exchanges.length >= MAX_REQUESTS) {
      t.beyondLimit = entries.length - i;
      break;
    }
    const e = exchangeOf(entries[i], ours, t);
    if (e) exchanges.push(e);
  }
  numbered(exchanges, id);
  return { id, name: file, kind: 'har', count: exchanges.length, skipped: entries.length - exchanges.length, problems: problemsOf(t, entries.length), exchanges };
}

function problemsOf(t: Tally, entries: number): string[] {
  const out: string[] = [];
  if (!entries) out.push('The file holds no requests.');
  if (t.beyondLimit) out.push(`Only the first ${MAX_REQUESTS.toLocaleString('en-US')} requests are shown; ${amount(t.beyondLimit, 'more is', 'more are')} in the file.`);
  if (t.badUrl) out.push(`${amount(t.badUrl, 'entry was', 'entries were')} left out: no http(s) or WebSocket address (for example data: or blob:).`);
  if (t.badTime) out.push(`${amount(t.badTime, 'entry was', 'entries were')} left out: no readable start time.`);
  if (t.notAnEntry) out.push(`${amount(t.notAnEntry, 'entry was', 'entries were')} left out: not a HAR request.`);
  if (t.missingBodies) out.push(`The file doesn't hold the body of ${amount(t.missingBodies, 'answer', 'answers')} (the tool that wrote it left it out).`);
  if (t.cutBodies) out.push(`${amount(t.cutBodies, 'body was', 'bodies were')} longer than 5 MB and cut.`);
  if (t.notBase64) out.push(`${amount(t.notBase64, "body is marked as base64 but isn't", "bodies are marked as base64 but aren't")}; shown as text.`);
  return out.slice(0, MAX_PROBLEMS);
}

// ------------------------------------------------------------------ one entry

/** `2026-12-25T21:55:03.120+02:00`, with or without fraction and zone; `Date.parse` alone would also take "1". */
const ISO_TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;

function timeOf(v: unknown): number | undefined {
  const s = textOf(v, 64);
  const at = s && ISO_TIME.test(s) ? Date.parse(s) : NaN;
  return at >= 0 && at <= MAX_TIME ? at : undefined;
}

function exchangeOf(v: unknown, ours: boolean, t: Tally): Exchange | undefined {
  const request = isObj(v) && isObj(v.request) ? v.request : undefined;
  if (!isObj(v) || !request || typeof request.method !== 'string' || !METHOD.test(request.method)) {
    t.notAnEntry++;
    return undefined;
  }
  let url = urlOf(request.url, MAX_URL_CHARS);
  if (!url) {
    t.badUrl++;
    return undefined;
  }
  const startedAt = timeOf(v.startedDateTime);
  if (startedAt === undefined) {
    t.badTime++;
    return undefined;
  }
  const response = objOf(v.response);
  const content = objOf(response.content);
  const isSocket = /^wss?:/i.test(url) || v._resourceType === 'websocket' || Array.isArray(v._webSocketMessages);
  if (isSocket) url = url.replace(/^http/i, 'ws'); // some tools keep the address of the upgrade request
  const requestHeaders = headersOf(request.headers);
  const responseHeaders = headersOf(response.headers);
  if (!ours) {
    // Only where the tool wrote no headers at all: never a header the app or the server did not send.
    typeFrom(requestHeaders, objOf(request.postData).mimeType);
    typeFrom(responseHeaders, content.mimeType);
  }

  const notes: string[] = [];
  const e: Exchange = { id: '', startedAt, method: request.method.toUpperCase(), url, requestHeaders, state: 'completed' };
  const durationMs = amountOf(v.time);
  if (durationMs !== undefined) e.durationMs = durationMs;
  const status = Number.isInteger(response.status) && (response.status as number) >= 100 && (response.status as number) <= 999 ? (response.status as number) : undefined;
  if (status !== undefined) e.status = status;
  if (status !== undefined || Object.keys(responseHeaders).length) e.responseHeaders = responseHeaders;

  if (e.method === 'CONNECT') e.kind = 'tunnel';
  else if (isSocket) Object.assign(e, { kind: 'websocket' }, webSocketFrames(v._webSocketMessages, countOf(v._framesDropped) ?? 0, startedAt));
  else {
    const requestBody = requestBodyOf(request, requestHeaders, notes, t);
    if (requestBody) e.requestBody = requestBody;
    const grpc = grpcFields(v._grpc, url, startedAt);
    if (grpc) Object.assign(e, { kind: 'grpc' }, grpc);
    else {
      const body = responseBodyOf(content, notes, t);
      if (body) e.responseBody = body;
      const events = listOf(v._eventSourceMessages);
      if (events.length || (!body && /^\s*text\/event-stream\b/i.test(headerOf(responseHeaders, 'content-type') ?? ''))) {
        Object.assign(e, { kind: 'sse' }, eventFrames(events, countOf(v._framesDropped) ?? 0, startedAt));
      }
      if (!body && !events.length && (amountOf(content.size) ?? 0) > 0 && e.method !== 'HEAD' && status !== 304) {
        t.missingBodies++;
        notes.push("The file doesn't hold the body of this answer.");
      }
    }
    const graphql = v._graphql !== undefined ? graphqlOf(v._graphql) : !ours && !grpc ? graphqlIn(e) : undefined;
    if (graphql) e.graphql = graphql;
  }

  const timings = timingsOf(v, ours);
  if (timings) e.timings = timings;
  stateOf(e, v, response, notes);
  ownFields(e, v, notes);
  if (notes.length) e.notes = [...new Set(notes)].slice(0, MAX_NOTES);
  return e;
}

function typeFrom(headers: HeaderMap, mimeType: unknown): void {
  const type = textOf(mimeType, 300);
  if (type && MEDIA_TYPE.test(type) && type !== 'x-unknown' && !Object.keys(headers).length) headers['content-type'] = type;
}

/** How it ended: our own `_state`, else what the status and the tool's error text say. */
function stateOf(e: Exchange, v: Obj, response: Obj, notes: string[]): void {
  const error = lineOf(v._error, 1000) ?? lineOf(response._error, 1000);
  if (FINAL_STATES.has(v._state)) {
    e.state = v._state as ExchangeState;
    if (error) e.error = error;
    return;
  }
  if (OPEN_STATES.has(v._state)) {
    // nobody will ever resume or answer it: it isn't live
    e.state = 'aborted';
    notes.push('Had no complete answer yet when the file was written.');
    if (error) e.error = error;
    return;
  }
  if (e.status === undefined && e.kind !== 'tunnel') e.state = 'error';
  if (error) e.error = error;
  else if (e.state === 'error') e.error = 'The file has no answer for this request.';
}

// ------------------------------------------------------------------ bodies

function bodyOf(text: string, encoding: unknown, truncated: boolean, notes: string[], t: Tally): Body {
  let body: Body | undefined;
  if (typeof encoding === 'string' && encoding.toLowerCase() === 'base64') {
    const bytes = base64Bytes(text);
    if (bytes) body = bodyOfBytes(bytes, truncated);
    else {
      t.notBase64++;
      notes.push('A body is marked as base64 in the file but is not; shown as text.');
    }
  }
  body ??= bodyOfText(text, truncated);
  if (body.truncated && !truncated) t.cutBodies++;
  return body;
}

function requestBodyOf(request: Obj, headers: HeaderMap, notes: string[], t: Tally): Body | undefined {
  const data = request.postData;
  if (!isObj(data)) {
    if ((amountOf(request.bodySize) ?? 0) > 0) notes.push("The file doesn't hold the body of this request.");
    return undefined;
  }
  const params = listOf(data.params);
  if (typeof data.text === 'string' && (data.text || !params.length)) return bodyOf(data.text, data.encoding, TRUNCATED_COMMENT.test(textOf(data.comment, 200) ?? ''), notes, t);
  if (!params.length) return undefined;
  const type = headerOf(headers, 'content-type') ?? textOf(data.mimeType, 300) ?? '';
  if (/^\s*multipart\//i.test(type)) {
    notes.push("The file lists the form's fields but doesn't hold the body itself.");
    return undefined;
  }
  notes.push("The body was put together from the form's fields in the file.");
  const parts: string[] = [];
  for (const p of params) {
    if (!isObj(p) || typeof p.name !== 'string') continue;
    parts.push(`${encode(p.name)}=${typeof p.value === 'string' ? encode(p.value) : ''}`);
  }
  return bodyOf(parts.join('&'), undefined, false, notes, t);
}

/** `encodeURIComponent`, also for a lone surrogate (it throws there). */
const encode = (s: string): string => encodeURIComponent(Buffer.from(s, 'utf8').toString('utf8'));

function responseBodyOf(content: Obj, notes: string[], t: Tally): Body | undefined {
  if (typeof content.text !== 'string') return undefined;
  return bodyOf(content.text, content.encoding, TRUNCATED_COMMENT.test(textOf(content.comment, 200) ?? ''), notes, t);
}

// ------------------------------------------------------------------ timings, GraphQL, our own fields

/**
 * The reverse of agent/har.ts `harTimings`. HAR has one phase (`blocked`) for what comes before the connection; ours holds
 * three of them there, so it becomes the first (`requestMs`).
 */
function timingsOf(v: Obj, ours: boolean): Timings | undefined {
  const h = v.timings;
  if (!isObj(h) || (ours && h.blocked === undefined)) return undefined; // ours without `blocked`: no phases were known
  const tls = amountOf(h.ssl);
  const connect = amountOf(h.connect);
  const phases: Timings = {
    requestMs: amountOf(h.blocked),
    dnsMs: amountOf(h.dns),
    // HAR counts TLS in both; a tool whose `connect` is the smaller one didn't
    connectMs: connect === undefined ? undefined : connect >= (tls ?? 0) ? connect - (tls ?? 0) : connect,
    tlsMs: tls,
    sendMs: amountOf(h.send),
    waitMs: amountOf(h.wait),
    receiveMs: amountOf(h.receive),
  };
  const out: Timings = {};
  for (const k of Object.keys(phases) as (keyof Timings)[]) if (phases[k] !== undefined) Object.assign(out, { [k]: phases[k] });
  if (v._reusedConnection === true) out.reused = true;
  return Object.keys(out).length ? out : undefined;
}

function graphqlOf(v: unknown): GraphqlInfo | undefined {
  if (!isObj(v)) return undefined;
  const name = lineOf(v.operationName, 200);
  const type = v.operationType;
  const batch = countOf(v.batch);
  return {
    ...(name ? { operationName: name } : {}),
    ...(type === 'query' || type === 'mutation' || type === 'subscription' ? { operationType: type } : {}),
    ...(v.persisted === true ? { persisted: true } : {}),
    ...(batch ? { batch } : {}),
  };
}

/** Another tool's file: the operation, as the proxy finds it in live traffic. */
function graphqlIn(e: Exchange): GraphqlInfo | undefined {
  const body = e.requestBody?.encoding === 'utf8' && !e.requestBody.truncated ? e.requestBody.text : undefined;
  if ((body?.length ?? 0) > MAX_GRAPHQL_CHARS) return undefined;
  try {
    return detectGraphql({ method: e.method, url: e.url, contentType: headerOf(e.requestHeaders, 'content-type') ?? '', body })?.info;
  } catch {
    return undefined;
  }
}

function hostPort(v: unknown): { host: string; port: number } | undefined {
  if (!isObj(v)) return undefined;
  const host = lineOf(v.host, 255);
  return host && Number.isInteger(v.port) && (v.port as number) > 0 && (v.port as number) < 65536 ? { host, port: v.port as number } : undefined;
}

function ownFields(e: Exchange, v: Obj, notes: string[]): void {
  const rule = lineOf(v._matchedRuleId, 200);
  if (rule) e.matchedRuleId = rule;
  const screen = screenOf(v._screen);
  if (screen) e.screen = screen;
  if (v._captured === 'vm-profile') e.captured = 'vm-profile';
  const learned = hostPort(v._learnedPassthrough);
  const reason = objOf(v._learnedPassthrough).reason;
  if (learned && (reason === 'client-certificate' || reason === 'pinned')) e.learnedPassthrough = { reason, ...learned };
  const certificate = hostPort(v._needsClientCertificate);
  if (certificate) e.needsClientCertificate = certificate;
  const own = listOf(v._notes).slice(0, MAX_NOTES).map((n) => lineOf(n, MAX_NOTE_CHARS)).filter((n): n is string => !!n);
  notes.unshift(...own);
  if (v._fromCache === 'memory' || v._fromCache === 'disk') notes.push("Answered from the browser's cache.");
}
