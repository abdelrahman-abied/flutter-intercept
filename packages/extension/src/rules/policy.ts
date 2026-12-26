/**
 * Policy for shared rules (CONTRACTS §12.1, REVIEW-6 #4/#6/#8). Pure.
 *
 * - Approval gate: a rule from a cloned repo must not silently send the app's (authenticated) traffic elsewhere,
 *   redirect it, change what the real server receives, serve pages / scripts to the Flutter Web debug browser, or run
 *   JavaScript in the proxy (every shared `script` rule, CONTRACTS §13.4).
 *   Held back until the user approves that rule (src/rules/core.ts): see `approvalReasons` for the list; sequence
 *   steps are inspected the same way. CONTRACTS §18: gRPC calls use the same actions (request-metadata rewrites, map
 *   remote, scripts with `onGrpcMessage` / `onGrpcStatus`), so they are gated exactly like HTTP; trailers a rewrite sets
 *   are checked like response headers.
 * - Secrets: shared rules, body files and script files are committed with the code, so writing them is refused when a value looks
 *   like a credential: JWTs, Bearer/Basic credentials, long random tokens, AWS access key ids, PEM private keys,
 *   `user:pass@` in URLs, and any non-placeholder value under a credential name (JSON key, form field, query
 *   parameter, header such as authorization / cookie / x-api-key). Placeholders ("fake-token", "<token>", "xxx",
 *   "[redacted]", "changeme", "${TOKEN}", anything under 4 characters, globs) stay allowed.
 *   Names: this file's own list, and the one that the agents' redaction uses (`mocks/secrets.ts`: otp, cvv, verificationCode …).
 *   Under such a name a number counts too (`namedSecret`).
 * - CONTRACTS §27.1: a `wsMock` is like `mock`, no approval, but one made from a recorded connection has its messages as they
 *   were: every text in it is looked at, and a binary message that nobody can read is refused (`wsMessageSecret`).
 */
import type { MutateOp, Rule, RuleAction, WsMockMessage } from '@flutter-intercept/proxy';
import { isLoopbackHostname } from '@flutter-intercept/proxy/grpc-meta';
import { parsePath } from '@flutter-intercept/proxy/jsonpath';
import { isOpaqueToken, isSensitiveHeader, redactSecretValues } from '../agent/redact';
import { fieldWords, isSecretField, isSecretName } from '../mocks/secrets';

type AnyAction = RuleAction | { kind: 'passthrough' };

// ------------------------------------------------------------------ text for prompts

/** Control, bidi and zero-width characters: they could fake lines or reorder text in a prompt. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** `text` safe for one line of a prompt: control/bidi characters removed, whitespace collapsed, capped. */
export function cleanText(text: string, max = 80): string {
  const t = text.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const q = (v: unknown, max = 80) => `"${cleanText(String(v), max)}"`;

/** Readable, sanitised label of a rule for messages: its name, else its id, in quotes. */
export function ruleLabel(rule: { id?: unknown; name?: unknown }): string {
  if (typeof rule.name === 'string' && cleanText(rule.name)) return q(rule.name);
  return typeof rule.id === 'string' ? q(rule.id.replace(/^shared(@[^:]*)?:/, '')) : 'a rule';
}

/** "GET https://api.example.com/*" (sanitised), "any method" when the rule doesn't pin one. */
export function matchLabel(rule: Rule): string {
  const m = rule.match.method && rule.match.method !== '*' ? rule.match.method.toUpperCase() : 'any method';
  const op = rule.match.graphqlOperation ? ` (GraphQL ${cleanText(rule.match.graphqlOperation, 60)})` : '';
  const text = rule.match.message ? ` (messages with ${q(rule.match.message, 60)})` : ''; // CONTRACTS §26.6
  return `${cleanText(m, 20)} ${cleanText(rule.match.url, 200)}${op}${text}`;
}

// ------------------------------------------------------------------ approval gate

/**
 * Loopback host of an absolute URL / origin: grpc-meta's `isLoopbackHostname` (localhost, *.localhost, 127.0.0.0/8,
 * ::1, the unspecified 0.0.0.0 / ::, IPv4-mapped / compatible forms).
 */
export function isLoopbackTarget(to: string): boolean {
  let host: string;
  try {
    host = new URL(to).hostname.toLowerCase();
  } catch {
    return false;
  }
  return isLoopbackHostname(host);
}

function origin(to: string): string {
  try {
    const u = new URL(to);
    return cleanText(`${u.protocol}//${u.host}`, 200);
  } catch {
    return cleanText(to, 200);
  }
}

const ACTIVE_CONTENT = /(html|javascript|ecmascript|svg|xml)/i;
const ACTIVE_EXT = /\.(html?|xhtml|svg|m?js|xml)$/i;

function contentKind(contentType: string): string {
  return /javascript|ecmascript/i.test(contentType) ? 'JavaScript' : /svg/i.test(contentType) ? 'an SVG image (can run scripts)' : 'an HTML page';
}

function headerEntries(h: Record<string, string> | undefined): [string, string, string][] {
  return Object.entries(h ?? {}).map(([k, v]) => [k, k.toLowerCase(), String(v)]);
}

/** Reasons for response headers a shared mock / response rewrite sets. */
function responseHeaderReasons(h: Record<string, string> | undefined): string[] {
  const out: string[] = [];
  for (const [name, lower, value] of headerEntries(h)) {
    if (lower === 'location') out.push(`sends the app on to ${q(value, 120)} (Location header)`);
    else if (lower === 'refresh') out.push(`makes the page reload or go elsewhere (Refresh: ${q(value)})`);
    else if (lower.startsWith('content-security-policy')) out.push("changes the page's Content-Security-Policy");
    else if (lower === 'set-cookie') out.push(`sets a cookie (Set-Cookie: ${q(value.split(';')[0], 60)})`);
    else if (lower.startsWith('access-control-')) out.push(`changes which websites may read these responses (${cleanText(name, 60)}: ${q(value, 60)})`);
    else if (lower.startsWith('x-forwarded-')) out.push(`sets the forwarding header ${cleanText(name, 60)}: ${q(value, 60)}`);
    else if (lower === 'content-type' && ACTIVE_CONTENT.test(value)) out.push(`serves ${contentKind(value)} (Content-Type: ${q(value, 60)})`);
  }
  return out;
}

const listNames = (names: string[]) => `${names.slice(0, 5).map((n) => cleanText(n, 60)).join(', ')}${names.length > 5 ? ', …' : ''}`;

function actionApprovalReasons(a: AnyAction): string[] {
  const out: string[] = [];
  switch (a.kind) {
    case 'mapRemote':
      if (!isLoopbackTarget(a.to)) out.push(`sends the app's requests to ${origin(a.to)} instead of the real server`);
      break;
    case 'rewrite': {
      const req = a.request;
      const set = headerEntries(req?.setHeaders);
      if (set.length) {
        out.push(`changes request headers sent to the server: ${set.slice(0, 5).map(([n, , v]) => `${cleanText(n, 60)}: ${q(v, 60)}`).join(', ')}${set.length > 5 ? ', …' : ''}`);
      }
      if (req?.removeHeaders?.length) out.push(`removes request headers before they reach the server: ${listNames(req.removeHeaders)}`);
      if (req?.replaceBody?.length) {
        const r = req.replaceBody[0];
        out.push(`changes the request body sent to the server (${q(r.find, 60)} → ${q(r.replace, 60)}${req.replaceBody.length > 1 ? `, and ${req.replaceBody.length - 1} more` : ''})`);
      }
      const res = a.response;
      if (typeof res?.status === 'number' && res.status >= 300 && res.status < 400) out.push(`turns the response into a redirect (status ${res.status})`);
      out.push(...responseHeaderReasons(res?.setHeaders));
      // CONTRACTS §18.1: gRPC trailers are response metadata too
      out.push(...responseHeaderReasons(res?.setTrailers).map((r) => `${r} as a gRPC trailer`));
      if (res?.removeHeaders?.some((n) => n.toLowerCase().startsWith('content-security-policy'))) out.push("removes the page's Content-Security-Policy");
      for (const r of res?.replaceBody ?? []) {
        if (/<|javascript:/i.test(r.replace)) {
          out.push(`inserts HTML or script into the response (${q(r.replace, 60)})`);
          break;
        }
      }
      break;
    }
    case 'mock': {
      if (a.status >= 300 && a.status < 400) out.push(`answers with a redirect (status ${a.status})`);
      out.push(...responseHeaderReasons(a.headers));
      const hasType = headerEntries(a.headers).some(([, lower]) => lower === 'content-type');
      if (!hasType && a.bodyFile && ACTIVE_EXT.test(a.bodyFile)) out.push(`serves the file ${q(a.bodyFile, 80)} as a page or script`);
      else if (!hasType && !a.bodyFile && a.body.trimStart().startsWith('<')) out.push('serves what looks like an HTML page');
      break;
    }
    case 'grpcMock':
      // REVIEW-13 #2: since 0.13 a grpcMock answers Flutter Web's gRPC-Web calls in the browser: its headers (and, on a
      // trailers-only answer, its trailers) are gated exactly like a mock's response headers
      out.push(...responseHeaderReasons(a.headers));
      out.push(...responseHeaderReasons(a.trailers).map((r) => `${r} as a gRPC trailer`));
      break;
    case 'script':
      // CONTRACTS §13.4: every shared script needs approval (the approval hash covers the script file's contents).
      // REVIEW-7 #5: say what a script can do, not just where it comes from
      out.push(`runs JavaScript that can read, change and redirect every matching request, including its credentials (${typeof a.file === 'string' ? cleanText(a.file, 120) : 'inline code in the shared rules file'})`);
      break;
    case 'cors':
      out.push(`lets other websites read these responses (CORS for ${a.allowOrigin ? q(a.allowOrigin, 60) : 'any origin'}${a.allowCredentials ? ', with cookies' : ''})`);
      break;
    default:
      break;
  }
  return out;
}

/** Why this shared rule needs the user's approval, in plain words (empty: it doesn't). */
export function approvalReasons(rule: Rule): string[] {
  const a = rule.action;
  if (a.kind === 'sequence') {
    return (a.steps ?? []).flatMap((step, i) => actionApprovalReasons(step.action).map((r) => `step ${i + 1} ${r}`));
  }
  return actionApprovalReasons(a);
}

/** All reasons joined, or undefined when the rule needs no approval. */
export function approvalReason(rule: Rule): string | undefined {
  const r = approvalReasons(rule);
  return r.length ? r.join('; ') : undefined;
}

// ------------------------------------------------------------------ secrets

const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./;
const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;
const AWS_KEY_ID = /\b(AKIA|ASIA)[0-9A-Z]{16}\b/;

/** A value that is obviously not a real credential. */
export function isPlaceholder(value: string): boolean {
  const t = value.trim();
  if (t.length < 4) return true;
  if (/^[*x•.#_-]+$/i.test(t)) return true; // xxxx, ****, globs
  if (/^(<[^<>]*>|\$\{[^{}]*\}|\{\{[^{}]*\}\}|%[A-Za-z0-9_]+%|\$[A-Z][A-Z0-9_]*|\[[^\][]*\])$/.test(t)) return true;
  return /(fake|test|dummy|example|sample|placeholder|mock|demo|change[-_ ]?me|redacted|your[-_ ]|xxx|todo|not[-_ ]?a[-_ ]?real)/i.test(t);
}

const METADATA = /(type|expires|expiresin|expiresat|ttl|count|length|url|uri|endpoint|hint|policy|required|label|name|enabled|format|scopes?|algorithm|kind|version)$/;

/** JSON keys / form fields / query parameters whose values are credentials: the rule of this file alone (see `namedSecret`). */
export function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase();
  // metadata about a credential, not the credential (token_type, tokenExpiresIn, password_hint, api_key_name …)
  if (METADATA.test(k.replace(/[-_.]/g, ''))) return false;
  return (
    /(password|passwd|passphrase|passcode|secret|token|api[-_]?key|apikey|private[-_]?key|access[-_]?key|credential|jwt)/.test(k) ||
    /^(pass|pwd|pin|session|session[-_]?(id|key)|sid|auth|authorization|cookie)$/.test(k)
  );
}

/** Last words of names that tell about a credential, or only share a word with one: authProvider, cookieConsent, otpChannel. */
const ABOUT = new Set(['at', 'attempts', 'banner', 'channel', 'consent', 'date', 'delivery', 'digits', 'error', 'issuer', 'length', 'message', 'method', 'methods', 'mode', 'path', 'provider', 'providers', 'reason', 'resend', 'retries', 'screen', 'state', 'status', 'step', 'text', 'time', 'timeout', 'title', 'valid', 'verified']);
/** Credentials that are several words. */
const PHRASE = /mnemonic|phrase|answer/i;
/** Nobody's code or card: 0000, 123456, 987654, 4242 4242 4242 4242, 4111111111111111. */
const obviousDigits = (v: string): boolean => /^(\d{1,4})\1+$/.test(v) || '01234567890123456789'.includes(v) || '98765432109876543210'.includes(v) || /^41{15}$/.test(v);

/** Whether `value`, a string or a number, stands under a name that makes it a credential. */
function namedSecret(name: string, value: unknown): boolean {
  if (typeof value === 'number') {
    // `tokens: 1520`, `passwordChangedAt: 1735200000`, `tokenId: 4821`: counts, times and ids of rows, not the thing itself.
    if (!Number.isInteger(value) || value < 1000 || obviousDigits(String(value))) return false;
    const words = fieldWords(name);
    const last = words.at(-1) ?? '';
    if (/^(?:tokens|cookies|sessions|passes|used|left|remaining|limit|size|age|days|hours|minutes|seconds|ms|max|min)$/.test(last) || ABOUT.has(last) || METADATA.test(words.join(''))) return false;
    if (last === 'id' && words.at(-2) !== 'session') return false;
    return (isSensitiveKey(name) || isSecretName(name)) && isSecretField(name, value);
  }
  if (typeof value !== 'string' || isPlaceholder(value)) return false;
  if (isSensitiveKey(name)) return true;
  if (!isSecretName(name) || METADATA.test(name.toLowerCase().replace(/[-_.]/g, '')) || ABOUT.has(fieldWords(name).at(-1) ?? '')) return false;
  const v = value.trim();
  return !obviousDigits(v) && !/^[*x•.\s-]+\d{0,4}$/i.test(v) && (!/\s/.test(v) || PHRASE.test(name) || /^[\d\s-]+$/.test(v));
}

/** Headers whose values are credentials (authorization, cookie, x-api-key, x-auth-token …). */
export function isCredentialHeader(name: string): boolean {
  const n = name.toLowerCase();
  return /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-amz-security-token)$/.test(n) || (n !== 'set-cookie' && isSensitiveHeader(n));
}

/** What a single value (header value, JSON string value) looks like, when it looks like a credential. */
export function secretKind(value: string, headerName?: string): string | undefined {
  if (PEM.test(value)) return 'a private key';
  if (AWS_KEY_ID.test(value)) return 'an AWS access key id';
  if (JWT.test(value)) return 'a JWT';
  if (redactSecretValues(value) !== value) return 'a Bearer/Basic credential';
  if (isOpaqueToken(value.trim())) return 'a long random token';
  if (!headerName) return undefined;
  const lower = headerName.toLowerCase();
  if (lower === 'cookie' || lower === 'set-cookie') {
    const pairs = lower === 'set-cookie' ? [value.split(';')[0]] : value.split(';');
    for (const pair of pairs) {
      const eq = pair.indexOf('=');
      const name = eq < 0 ? '' : pair.slice(0, eq).trim();
      const v = eq < 0 ? pair.trim() : pair.slice(eq + 1).trim();
      if (isOpaqueToken(v) || /^[0-9a-f]{32,}$/i.test(v)) return 'a credential';
      if (name && namedSecret(name, v)) return 'a credential';
    }
    return undefined;
  }
  if (isCredentialHeader(lower)) {
    const v = value.replace(/^(bearer|basic|token|digest|apikey|api-key)\s+/i, '');
    if (!isPlaceholder(v)) return 'a credential';
  }
  return undefined;
}

/** Credential patterns anywhere in free text (names, find strings, non-JSON bodies). */
export function textSecretKind(text: string): string | undefined {
  if (PEM.test(text)) return 'a private key';
  if (AWS_KEY_ID.test(text)) return 'an AWS access key id';
  if (JWT.test(text)) return 'a JWT';
  if (redactSecretValues(text) !== text) return 'a Bearer/Basic credential';
  for (const m of text.matchAll(/[A-Za-z0-9_\-.~+/=]{32,}/g)) if (isOpaqueToken(m[0])) return 'a long random token';
  return undefined;
}

function walkJson(v: unknown, key: string | undefined, depth: number): string | undefined {
  if (depth > 200) return undefined;
  if (typeof v === 'number') return key !== undefined && namedSecret(key, v) ? `a credential (in ${q(key, 40)})` : undefined;
  if (typeof v === 'string') {
    const k = secretKind(v);
    if (k) return k;
    if (key !== undefined && namedSecret(key, v)) return `a credential (in ${q(key, 40)})`;
    return undefined;
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = walkJson(x, key, depth + 1);
      if (r) return r;
    }
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      const r = walkJson(x, k, depth + 1);
      if (r) return r;
    }
  }
  return undefined;
}

function formSecretKind(text: string): string | undefined {
  for (const [k, v] of new URLSearchParams(text)) {
    const kind = secretKind(v);
    if (kind) return kind;
    if (namedSecret(k, v)) return `a credential (in ${q(k, 40)})`;
  }
  return undefined;
}

/** What a body text contains that looks like a credential. */
export function bodySecretKind(text: string): string | undefined {
  if (PEM.test(text)) return 'a private key';
  if (AWS_KEY_ID.test(text)) return 'an AWS access key id';
  const t = text.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const r = walkJson(JSON.parse(text), undefined, 0);
      if (r) return r;
      return textSecretKind(text);
    } catch {
      // not JSON: pattern checks below
    }
  }
  if (/^[^\s=&]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/.test(t)) {
    const r = formSecretKind(t);
    if (r) return r;
  }
  // JSON-like text: "key": "value" pairs
  for (const m of text.matchAll(/"([^"\\]{1,100})"\s*:\s*(?:"([^"\\]*)"|(\d{4,20})(?![\d.eE]))/g)) {
    if (namedSecret(m[1], m[2] ?? Number(m[3]))) return `a credential (in ${q(m[1], 40)})`;
  }
  return textSecretKind(text);
}

/** `key = "value"`, `key: 'value'`, `headers['x-api-key'] = "value"` in JavaScript (string literals only). */
const JS_PAIR = /(?:\b([A-Za-z_$][\w$]*)|(["'`])([^"'`\\\r\n]{1,100})\2)\s*\]?\s*[:=]\s*(["'`])([^"'`\\\r\n]*)\4/g;

/**
 * What script code contains that looks like a credential: the mock-body checks (`bodySecretKind`), plus string
 * literals assigned to a credential name (`token = "…"`, `{ apiKey: '…' }`, `headers['authorization'] = 'Bearer …'`).
 * Template literals with `${…}` and placeholders stay allowed.
 */
export function scriptSecretKind(code: string): string | undefined {
  const k = bodySecretKind(code);
  if (k) return k;
  for (const m of code.matchAll(JS_PAIR)) {
    const key = m[1] ?? m[3];
    const value = m[5].replace(/^(bearer|basic|token|digest|apikey|api-key)\s+/i, '');
    if (value.includes('${') || isPlaceholder(value) || !(isCredentialHeader(key) || namedSecret(key, value))) continue;
    return `a credential (in ${q(key, 40)})`;
  }
  return undefined;
}

/** What a URL / URL pattern carries that looks like a credential (userinfo, credential query values, tokens). */
export function urlSecretKind(url: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)) return 'a user name / password';
  const qi = url.indexOf('?');
  if (qi >= 0) {
    const r = formSecretKind(url.slice(qi + 1).split('#')[0]);
    if (r) return r;
  }
  for (const part of url.split(/[/?&=#]/)) {
    let v = part;
    try {
      v = decodeURIComponent(part);
    } catch {
      // keep it raw
    }
    const k = secretKind(v);
    if (k) return k;
  }
  return undefined;
}

/** `passcode:hunter2`, `Authorization: Bearer …`: the lines of STOMP and other protocols with headers. */
const HEADER_LINE = /^[ \t]*([A-Za-z][\w.-]{0,60})[ \t]*[:=][ \t]*(\S.*)$/gm;
/** `PASS oauth:…`, `AUTH secret`: what an app says to a server that isn't asked in JSON. */
const LOGIN_COMMAND = /^[ \t]*(?:auth|authenticate|pass|login|token)[ \t]+(\S.*)$/im;
/** A text message can carry another one (`innerMessages`). */
const MAX_NESTED = 3;

/** The JSON in a message that has something in front of it: a letter or a number, a line, the headers of STOMP (which ends with a NUL). */
function jsonIn(text: string): unknown[] {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) <= 32) end--;
  const body = text.indexOf('\n\n');
  const starts = [0, ...(body < 0 ? [] : [body])].map((from) => from + text.slice(from).search(/["{[]/)).filter((at, i, all) => text[at] !== undefined && /["{[]/.test(text[at]) && all.indexOf(at) === i);
  for (const at of starts) {
    try {
      return [JSON.parse(text.slice(at, end))];
    } catch {
      // not from here
    }
  }
  return [];
}

/** Messages inside a message: SockJS `a["{\"token\":…}"]`, Socket.IO `42["send","{…}"]`. Linear. */
function innerMessages(text: string): string[] {
  const todo = jsonIn(text);
  const out: string[] = [];
  while (todo.length) {
    const v = todo.pop();
    if (typeof v === 'string') {
      if (v.length >= 10 && /[{[\n]/.test(v)) out.push(v); // `pin:1234` and a line end
    } else if (v && typeof v === 'object') for (const x of Object.values(v)) todo.push(x);
  }
  return out;
}

/** What a WebSocket text message contains that looks like a credential. */
function wsTextSecretKind(text: string, depth = 0): string | undefined {
  const k = bodySecretKind(text);
  if (k) return k;
  for (const [, name, value] of text.matchAll(HEADER_LINE)) {
    const v = value.trim();
    const kind = secretKind(v, name) ?? (!/\s/.test(v) && namedSecret(name, v) ? 'a credential' : undefined);
    if (kind) return `${kind} (in ${q(name, 40)})`;
  }
  if (depth >= MAX_NESTED) return undefined;
  for (const inner of innerMessages(text)) {
    const kind = wsTextSecretKind(inner, depth + 1);
    if (kind) return kind;
  }
  return undefined;
}

/** `contains`, or the text of a WebSocket breakpoint: a part of what the app sends, maybe cut in the middle of a value. */
function wsPartSecretKind(part: string): string | undefined {
  const login = LOGIN_COMMAND.exec(part);
  if (login && !isPlaceholder(login[1])) return 'a credential';
  const inner = part.replace(/\\[rn]/g, '\n').replace(/\\"/g, '"'); // a message in a message, cut
  return wsTextSecretKind(part) ?? wsTextSecretKind(`${part}"`) ?? wsTextSecretKind(`${inner}"`);
}

/** `token=hunter2` in a short text for people. `token=expired` is only what happened. */
function reasonSecretKind(text: string): string | undefined {
  for (const [, name, value] of text.matchAll(/([A-Za-z][\w.-]{0,60})=([^\s&;,]+)/g)) {
    if (namedSecret(name, value) && !/^(?:expired|invalid|missing|required|revoked|failed|denied|unknown)$/i.test(value)) return `a credential (in ${q(name, 40)})`;
  }
  return textSecretKind(text);
}

/** A binary message up to this size is a signal, not a place for a credential. */
const SMALL_BINARY = 16;

/** Why a message of a WebSocket mock can't be shared. Binary ones only when they are text after all, or tiny. */
function wsMessageSecret(m: WsMockMessage): string | undefined {
  let { text } = m;
  if (text === undefined) {
    const bytes = Buffer.from(m.base64 ?? '', 'base64');
    if (bytes.length < SMALL_BINARY) return undefined;
    const readable = bytes.toString('utf8');
    // STOMP ends its frames with a NUL. Any other control character: protobuf, MessagePack… with who knows what in it.
    if (/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]|\u0000(?!\s*$)/.test(readable)) return `is binary (${bytes.length} bytes), so it can't be checked for credentials`;
    text = readable;
  }
  const k = wsTextSecretKind(text);
  return k && `contains what looks like ${k}`;
}

/** What an op of a `mutate` rule writes into the app's answers. */
function mutateSecret(o: MutateOp): string | undefined {
  if (o.op !== 'set') return undefined;
  let v = o.value;
  if (o.valueJson !== undefined) {
    try {
      v = JSON.parse(o.valueJson);
    } catch {
      v = o.valueJson;
    }
  }
  let key: string | undefined;
  try {
    for (const s of parsePath(o.path)) if ('key' in s) key = s.key; // `$.tokens[0]`: an entry has its list's name
  } catch {
    // the rule doesn't work; its value is looked at all the same
  }
  return walkJson(v, key, 0) ?? (typeof v === 'string' ? bodySecretKind(v) : undefined);
}

function headersSecret(h: Record<string, string> | undefined, where: string): string | undefined {
  for (const [name, value] of Object.entries(h ?? {})) {
    const k = typeof value === 'string' ? secretKind(value, name) : undefined;
    if (k) return `${where} header ${cleanText(name, 60)} looks like ${k}`;
  }
  return undefined;
}

function actionSecret(a: AnyAction, bodyFileText: (path: string) => string | undefined): string | undefined {
  switch (a.kind) {
    case 'mock': {
      const h = headersSecret(a.headers, 'mock');
      if (h) return h;
      const text = a.bodyFile ? bodyFileText(a.bodyFile) : a.body;
      const k = typeof text === 'string' ? bodySecretKind(text) : undefined;
      if (k) return a.bodyFile ? `the mock body file ${cleanText(a.bodyFile, 120)} contains what looks like ${k}` : `the mock body contains what looks like ${k}`;
      return undefined;
    }
    case 'mapRemote': {
      const k = urlSecretKind(a.to);
      return k ? `the map remote target contains what looks like ${k}` : undefined;
    }
    case 'rewrite': {
      const h = headersSecret(a.request?.setHeaders, 'request') ?? headersSecret(a.response?.setHeaders, 'response') ?? headersSecret(a.response?.setTrailers, 'response');
      if (h) return h;
      for (const r of [...(a.request?.replaceBody ?? []), ...(a.response?.replaceBody ?? [])]) {
        const k = (typeof r.replace === 'string' ? bodySecretKind(r.replace) : undefined) ?? (typeof r.find === 'string' ? textSecretKind(r.find) : undefined);
        if (k) return `a body replacement contains what looks like ${k}`;
      }
      return undefined;
    }
    case 'script': {
      // a file reference stays a reference; its content is committed too, so it is checked when readable
      const text = typeof a.file === 'string' ? bodyFileText(a.file) : a.code;
      const k = typeof text === 'string' ? scriptSecretKind(text) : undefined;
      if (k) return typeof a.file === 'string' ? `the script file ${cleanText(a.file, 120)} contains what looks like ${k}` : `the script contains what looks like ${k}`;
      return undefined;
    }
    case 'grpcMock': {
      const h = headersSecret(a.headers, 'gRPC mock') ?? headersSecret(a.trailers, 'gRPC mock trailer');
      if (h) return h;
      const m = textSecretKind(a.message ?? '') ?? bodySecretKind(JSON.stringify(a.messagesJson ?? []));
      if (m) return `the gRPC mock contains what looks like ${m}`;
      for (const [i, message] of (a.messages ?? []).entries()) {
        // Protobuf keeps a string's bytes as they are: a token in one stands between other characters, names are not there.
        const text = Buffer.from(message, 'base64').toString('utf8');
        const k = textSecretKind(text.replace(/[\u0000-\u001f\u007f\ufffd]/g, '\n'));
        if (k) return `message ${i + 1} of the gRPC mock contains what looks like ${k}`;
      }
      return undefined;
    }
    case 'wsMock': {
      const lists: [string, WsMockMessage[] | undefined][] = [
        ['at the start', a.onOpen],
        ...(a.replies ?? []).map((r, i): [string, WsMockMessage[]] => [`of reply ${i + 1}`, r.messages]),
        ['of repeat', a.repeat?.messages],
      ];
      for (const [i, r] of (a.replies ?? []).entries()) {
        const k = r.contains ? wsPartSecretKind(r.contains) : undefined;
        if (k) return `the text that reply ${i + 1} of the WebSocket mock looks for contains what looks like ${k}`;
      }
      for (const [where, messages] of lists) {
        for (const [i, m] of (messages ?? []).entries()) {
          const why = wsMessageSecret(m);
          if (why) return `message ${i + 1} ${where} of the WebSocket mock ${why}`;
        }
      }
      const k = reasonSecretKind(`${a.close?.reason ?? ''}\n${a.protocol ?? ''}`);
      return k ? `the close reason or subprotocol of the WebSocket mock contains what looks like ${k}` : undefined;
    }
    case 'mutate':
      for (const [i, o] of (a.ops ?? []).entries()) {
        const k = mutateSecret(o);
        if (k) return `change ${i + 1} of the JSON contains what looks like ${k}`;
      }
      return undefined;
    case 'handler': // a collection's, never in the file
      return a.fallback && actionSecret(a.fallback, bodyFileText);
    case 'sequence':
      for (const [i, step] of (a.steps ?? []).entries()) {
        const r = actionSecret(step.action, bodyFileText);
        if (r) return `step ${i + 1}: ${r}`;
      }
      return undefined;
    case 'passthrough':
    case 'block':
    case 'breakpoint': // its message filter: `secretProblem`
    case 'throttle':
    case 'fault':
      return undefined;
    case 'cors': {
      const k = urlSecretKind(a.allowOrigin ?? '');
      return k && `the allowed origin contains what looks like ${k}`;
    }
    default: {
      const unknown: never = a; // a new kind has to say here where a credential could be in it
      void unknown;
      return undefined;
    }
  }
}

const PLACEHOLDER_HINT = 'Replace it with a placeholder (for example "test-token")';

/**
 * Why this rule must not be written to the shared file (it would commit a credential), or undefined.
 * `bodyFileText` returns a `bodyFile`'s (or `script.file`'s) content when it can be read (it is committed too).
 */
export function secretProblem(rule: Rule, bodyFileText: (path: string) => string | undefined = () => undefined): string | undefined {
  const n = typeof rule.name === 'string' ? textSecretKind(rule.name) : undefined;
  const u = urlSecretKind(rule.match.url);
  const t = rule.match.message ? wsPartSecretKind(rule.match.message) : undefined; // CONTRACTS §26.6
  const what = n
    ? `its name contains what looks like ${n}`
    : u
      ? `its URL pattern contains what looks like ${u}`
      : t
        ? `its message filter contains what looks like ${t}`
        : actionSecret(rule.action, bodyFileText);
  if (!what) return undefined;
  const label = n ? 'a rule' : `rule ${ruleLabel(rule)}`;
  return `Not shared: ${label} — ${what}. Shared rules are committed with the code, so a real credential would end up in the repository. ${PLACEHOLDER_HINT}, or keep this rule personal.`;
}

/** Why `text` must not be written to a body file under `.vscode/` (usually committed), or undefined. */
export function bodyFileSecretProblem(text: string): string | undefined {
  const k = bodySecretKind(text);
  if (!k) return undefined;
  return `Not written: the body contains what looks like ${k}. Body files under .vscode/ are usually committed with the code, so a real credential would end up in the repository. ${PLACEHOLDER_HINT} first.`;
}

/** Why `code` must not be written to a script file under `.vscode/` (usually committed), or undefined. */
export function scriptFileSecretProblem(code: string): string | undefined {
  const k = scriptSecretKind(code);
  if (!k) return undefined;
  return `Not written: the script contains what looks like ${k}. Script files under .vscode/ are usually committed with the code, so a real credential would end up in the repository. ${PLACEHOLDER_HINT} first.`;
}
