/**
 * Secret redaction for everything an agent can read (CONTRACTS §8). Applies to tool results and
 * HAR exports only — never to what the app receives. Pure, no `vscode`.
 *
 * - Headers: name is authorization / proxy-authorization / cookie / set-cookie, or contains
 *   token|secret|api-key|session|password|auth → "[redacted]" (every element of a multi-value header).
 * - URL query params and JSON fields at any depth whose NAME matches
 *   pass(word)|token|secret|api-key|session|auth|credential|client-secret → "[redacted]".
 * - JSON bodies are redacted structurally by a small scanner that copies the text verbatim and only
 *   swaps the values of sensitive keys, so nothing is ever re-parsed into JS numbers (integers beyond
 *   2^53, `1.0`, exponent forms and formatting all survive byte for byte). Text that isn't valid JSON
 *   falls back to a regex on `"name": "value"` pairs. `application/x-www-form-urlencoded` bodies are
 *   redacted like a query string.
 * - REVIEW-4 #9: VALUES that look like credentials are redacted whatever their key or header name: JWTs
 *   (`eyJ….….…`, also inside longer text), the credential after `Bearer` / `Basic` (≥ 16 chars with a digit), and whole values that are
 *   long opaque tokens (≥ 32 chars of [A-Za-z0-9_-.~+/=] with upper case, lower case AND digits — so hex
 *   hashes, UUIDs and ordinary ids are kept). Applied to header values, query values, path segments, JSON
 *   string values and (JWT / Bearer only) any other text body.
 * - CONTRACTS §11.5 (GraphQL): sensitive inline arguments in GraphQL documents (`login(password: "x")`) — in a
 *   JSON `query` string, an `application/graphql` body, or a `?query=` parameter — and sensitive keys inside a
 *   `?variables=` / `?extensions=` JSON parameter. `variables` in JSON bodies are covered by the structural pass.
 * - CONTRACTS §11.5 (frames): WebSocket / SSE text is redacted like a body (`redactFrameText`), plus
 *   `name: value` lines with a sensitive name (STOMP-style headers).
 * - REVIEW-17 #8: URLs inside header values, JSON strings and other text (absolute, or relative with a query), OAuth codes
 *   (`?code=`), path parameters (`;jsessionid=`), JSON inside a JSON string, and in text that is no JSON also
 *   `name=value`, `name: value`, `<name>value</name>` and `<input name=… value=…>` with a sensitive name.
 * - CONTRACTS §14.6 (multipart): `multipart/form-data` bodies (boundary from the content-type, ≤ 5 MB) are parsed:
 *   secret-named fields → "[redacted]", file parts → "[file <name>, N bytes]", other fields redacted like a body of
 *   their own content-type; also when the body was recorded as binary (`redactBody`). Unparseable → the text rules.
 * - CONTRACTS §28.3 (v0.20.0): parameters and `user:password@` of an address inside another one, also encoded several times; the variables a
 *   GraphQL document gives to a secret argument; `{"name": "password", "value": …}`; JSON that is cut, several JSON values one after the
 *   other; private keys (PEM); forms sent with another content type; a name and its value in a sentence (`bad request: password=…`).
 *
 * Everything here is hostile input: every step is linear in the text, and what is nested is read a few levels deep, then hidden.
 */
import type { Body } from '@flutter-intercept/proxy';
import { AUTH_SCHEME, isOpaqueToken, isPrefixedToken, isSecretName, JWT_ANY, RELATIVE_URL_IN_TEXT, scrubNamedText, TOKEN_PREFIX as KEY_PREFIX } from '../mocks/secrets';

export { isOpaqueToken } from '../mocks/secrets';

export const REDACTED = '[redacted]';

const HEADER_EXACT = /^(authorization|proxy-authorization|cookie|set-cookie)$/i;
const HEADER_CONTAINS = /(token|secret|api[-_]?key|session|password|auth)/i;
const FIELD = /(pass(word)?|token|secret|api[-_]?key|session|auth|credential|client[-_]?secret)/i;
/** Key headers by name (the copy's generic `-key` suffix rule is not used here: `Idempotency-Key` stays settable). */
const HEADER_KEYS = /^(?:ocp-apim-subscription-key|x-functions-key)$/i;

/** REVIEW-16 #5: also every name the shared check (`mocks/secrets.ts` `isSecretName`) calls secret (`x-request-sig`, `x-csrf`, `x-access-key`). */
export function isSensitiveHeader(name: string): boolean {
  return HEADER_EXACT.test(name) || HEADER_CONTAINS.test(name) || HEADER_KEYS.test(name) || isSecretName(name);
}

/** REVIEW-16 #5: the substring rule, plus the shared word rule (`pin`, `otp`, `sid`, `verificationCode`, `csrf`, `ssn` …). */
export function isSensitiveField(name: string): boolean {
  return FIELD.test(name) || isSecretName(name);
}

/** REVIEW-16 #7: linear (one attempt per base64url run), shared with the traffic sanitiser. */
const JWT = JWT_ANY;

/** Up to its end, or as far as it can be one: a text that was cut has none. A quote ends it, so nothing after the value goes. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[A-Za-z0-9+/=\s\\:.,()]|-(?!----))*(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----)?/g;
/** `sk_live_…`, `ghp_…` and other known kinds of keys, anywhere in a text. */
const KNOWN_KEY = new RegExp(`(?<![A-Za-z0-9_-])${KEY_PREFIX.source.slice(1)}[A-Za-z0-9_-]*`, 'g');
const KEY_HINT = /gh[pousr]_|github_pat_|[sr]k_|sk-|xox[abprs]-|AKIA|AIza|glpat-|npm_/;

/**
 * `text` with credential-looking values blanked (REVIEW-4 #9). `whole` = the text is one value (a header,
 * query or JSON string value), so a long opaque token as the entire value is redacted too.
 */
export function redactSecretValues(text: string, whole = false): string {
  if (whole && (isOpaqueToken(text) || isPrefixedToken(text))) return REDACTED;
  let out = text;
  if (out.includes('PRIVATE KEY')) out = out.replace(PRIVATE_KEY, REDACTED);
  if (KEY_HINT.test(out)) out = out.replace(KNOWN_KEY, REDACTED);
  if (!out.includes('eyJ') && !/bearer|basic|token|api-?key/i.test(out)) return out;
  // a credential after the scheme has a digit (prose like "basic informational" is kept)
  return out.replace(JWT, REDACTED).replace(AUTH_SCHEME, (m, scheme: string, sp: string, cred: string) => (/\d/.test(cred) ? `${scheme}${sp}${REDACTED}` : m));
}

export type Headers = Record<string, string | string[]>;

/**
 * REVIEW-5 #8: `Sec-WebSocket-Protocol` often carries a token as a subprotocol: `access_token, <token>`,
 * `bearer, <token>`, Kubernetes' `base64url.bearer.authorization.k8s.io.<token>`. Elements that are credentials
 * (opaque / JWT), follow a sensitive marker, or carry a `bearer.` prefixed token are redacted; protocol names stay.
 */
export function redactWebSocketProtocols(value: string): string {
  const parts = value.split(',').map((x) => x.trim());
  let afterMarker = false;
  return parts
    .map((p) => {
      const marker = afterMarker;
      // a bare marker word (`access_token`, `bearer`, `token`), not a protocol name that merely contains one
      afterMarker = /^[A-Za-z][A-Za-z_-]{0,40}$/.test(p) && (isSensitiveField(p) || /^bearer$/i.test(p));
      if (marker && p) return REDACTED;
      const k8s = /^(.*\bbearer\.[a-z0-9.-]*?k8s\.io\.)(.+)$/i.exec(p);
      if (k8s) return `${k8s[1]}${REDACTED}`;
      return redactSecretValues(p, true);
    })
    .join(', ');
}

/**
 * REVIEW-13 #3: a header map's own entries with string values only (a non-string element — e.g. an inherited
 * `constructor` a parser merged in — is dropped, a non-string value skips the entry). Never reads inherited properties.
 */
export function ownHeaderEntries(headers: Headers | undefined): [string, string | string[]][] {
  const out: [string, string | string[]][] = [];
  if (!headers || typeof headers !== 'object') return out;
  for (const k of Object.keys(headers)) {
    const v = Object.getOwnPropertyDescriptor(headers, k)?.value as unknown;
    if (typeof v === 'string') out.push([k, v]);
    else if (Array.isArray(v)) out.push([k, v.filter((x): x is string => typeof x === 'string')]);
  }
  return out;
}

/** Sets `k` as an own property (a key named `__proto__` stays a plain entry). */
export function setOwn<T>(o: Record<string, T>, k: string, v: T): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

export function redactHeaders(headers: Headers | undefined): Headers | undefined {
  if (!headers) return headers;
  const out: Headers = {};
  for (const [k, v] of ownHeaderEntries(headers)) {
    if (k.toLowerCase() === 'sec-websocket-protocol') {
      // One list across repeated header lines, so `access_token` + `<token>` on two lines is caught too.
      setOwn(out, k, Array.isArray(v) ? [redactWebSocketProtocols(v.join(', '))] : redactWebSocketProtocols(v));
      continue;
    }
    setOwn(
      out,
      k,
      isSensitiveHeader(k)
        ? Array.isArray(v)
          ? v.map(() => REDACTED)
          : REDACTED
        : Array.isArray(v)
          ? v.map(redactValue)
          : redactValue(v),
    );
  }
  return out;
}

/** gRPC metadata the redaction never blanks: the protocol's own fields (status, encodings, timeouts, rich error details). */
const GRPC_PROTOCOL_METADATA = /^(grpc-(status|message|encoding|accept-encoding|timeout|status-details-bin|previous-rpc-attempts|retry-pushback-ms)|content-type|te|user-agent)$/i;

/**
 * CONTRACTS §16.4: gRPC request / response headers and trailers for agents and redacted exports — `redactHeaders`
 * (authorization, cookies, token-ish names, credential-looking values), and every custom binary (`*-bin`) entry is
 * "[redacted]": its bytes are opaque (serialized tokens, session blobs) and can't be redacted by name inside.
 */
export function redactGrpcMetadata(headers: Headers | undefined): Headers | undefined {
  const out = redactHeaders(headers);
  if (!out) return out;
  for (const [k, v] of ownHeaderEntries(out)) {
    if (/-bin$/i.test(k) && !GRPC_PROTOCOL_METADATA.test(k)) setOwn(out, k, Array.isArray(v) ? v.map(() => REDACTED) : REDACTED);
  }
  return out;
}

/**
 * REVIEW-17 #8: an OAuth authorization code (`?code=4/0AX4Xf…`): long, letters and digits. A country, a product or an
 * error code of that name stays.
 */
const isAuthCode = (name: string, value: string) => /^code$/i.test(name) && value.length >= 10 && !/\s/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);

/** `decodeURIComponent` that a broken escape doesn't stop: `%FF` beside a secret must not hide it from the rules. */
function decode(s: string): string {
  if (!s.includes('%')) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%[0-7][0-9a-f]/gi, (x) => String.fromCharCode(parseInt(x.slice(1), 16)));
  }
}

const decodeParam = (s: string): string => decode(s.replace(/\+/g, ' '));

function encode(s: string): string {
  try {
    return encodeURIComponent(s);
  } catch {
    return encodeURIComponent(Buffer.from(s, 'utf8').toString('utf8')); // half a character
  }
}

/** `[redacted]`, also encoded, as often as something around it was. */
const HIDDEN = /(?:\[|%(?:25)*5B)redacted(?:\]|%(?:25)*5D)/i;
const HIDDEN_START = new RegExp(`^${HIDDEN.source}(?![A-Za-z0-9])`, 'i');
const HIDDEN_END = new RegExp(`${HIDDEN.source}$`, 'i');
/** Whether something is hidden in it. */
export const holdsRedacted = (s: string): boolean => HIDDEN.test(s);

/** Redacts `a=1&token=x` style text (query strings, urlencoded bodies), keeping order and raw keys. */
export function redactQueryString(qs: string): string {
  return queryString(qs, 0);
}

function queryString(qs: string, nested: number): string {
  if (!qs) return qs;
  const parts = qs.split('&');
  // GraphQL over GET: ?query=<document>&variables=<JSON>&extensions=<JSON>, in any order
  let secret: Set<string> | undefined;
  for (const part of parts) if (part.startsWith('query=') && /\$|%24/.test(part)) redactGraphqlDocument(decodeParam(part.slice(6)), (secret ??= new Set()));
  return parts
    .map((part) => {
      if (!part) return part;
      const eq = part.indexOf('=');
      const rawKey = eq === -1 ? part : part.slice(0, eq);
      const key = decodeParam(rawKey);
      if (isSensitiveField(key)) return `${rawKey}=${REDACTED}`;
      if (eq === -1) return part;
      const rawValue = part.slice(eq + 1);
      const value = decodeParam(rawValue);
      if (isAuthCode(key, value) || redactSecretValues(value, true) !== value) return `${rawKey}=${REDACTED}`;
      const graphql = key === 'query' && value.includes('{') && !/^\s*[[{]\s*"/.test(value);
      const inside = graphql ? redactGraphqlDocument(value) : key === 'variables' && isJsonLike(value) ? redactJson(value, nested + 1, secret) : redactParam(value, nested);
      if (inside === value) return part;
      return `${rawKey}=${rawValue === value && !graphql && key !== 'variables' ? inside : encode(inside)}`;
    })
    .join('&');
}

/** An address in an address in an address …: this deep it is read, below that it is hidden whole. */
const MAX_NESTED_PARAMS = 4;
const isJsonLike = (s: string): boolean => /^\s*[[{]/.test(s);
const ENCODED_SIGN = /%(?:25){0,8}(?:3D|40)/i;

/** A decoded parameter or path segment: an address, parameters without one, JSON, a sentence, or one of them encoded once more. */
function redactParam(value: string, nested: number): string {
  const encoded = value.includes('%') && ENCODED_SIGN.test(value);
  if (!encoded && !/[=@:{[]/.test(value)) return value;
  if (nested >= MAX_NESTED_PARAMS) return encoded || /[?&;][^=]{1,200}=|:\/\/[^/?#]*@/.test(value) ? REDACTED : value;
  if (isJsonLike(value)) return redactPairs(redactJson(value, nested + 1));
  if (/^\s*[a-z][a-z0-9+.-]*:\/\//i.test(value)) return urlAt(value, nested + 1);
  if (/\s/.test(value)) return redactPairs(urlsIn(value, nested + 1));
  if (value.includes('=')) return /^[^=]*[?#]/.test(value) ? urlAt(value, nested + 1) : queryString(value, nested + 1);
  if (!encoded) return urlsIn(value, nested + 1);
  const once = decode(value);
  if (once === value) return value;
  const red = redactParam(once, nested + 1);
  return red === once ? value : red === REDACTED ? red : encode(red);
}

/** REVIEW-20 #1: a document names at most this many; with more, all variables count (`ALL_VARIABLES`, which no variable can be called). */
const MAX_VARIABLES = 100;
const ALL_VARIABLES = '*';
/** Whether `$name` stands for a secret, by what `redactGraphqlDocument` found. */
export const isSecretVariable = (secret: ReadonlySet<string> | undefined, name: string): boolean => !!secret && (secret.has(name) || secret.has(ALL_VARIABLES));

const NAME_START = /[_A-Za-z]/;
const NAME_CHAR = /[_0-9A-Za-z]/;
const NUM_CHAR = /[0-9.eE+-]/;

/**
 * A GraphQL document with the literal values of sensitive arguments / input fields replaced:
 * `login(password: "hunter2")` → `login(password: "[redacted]")`, every literal of a list after a sensitive name
 * (`tokens: ["a", "b"]`), and a sensitive variable's default (`$password: String = "x"`). Variable references
 * carry no literal and are kept. Credential-looking values (JWT, Bearer) are redacted anywhere. One linear pass
 * over GraphQL tokens (strings, block strings, comments ending at LF or CR), so hostile input can't make it slow.
 * `variables` gets the names of the variables that stand for a secret value (`login(password: $p)`).
 */
export function redactGraphqlDocument(doc: string, variables?: Set<string>): string {
  if (!doc.includes(':')) return redactSecretValues(doc);
  const n = doc.length;
  let out = '';
  let copied = 0;
  let lastName: string | undefined; // the name token right before the current position
  let lastIsVar = false; // that name followed a `$`
  let dollar = false;
  let sensitive = false; // a sensitive name followed by ':' (or a sensitive variable's '=') awaits its value
  let typeMode = false; // inside `$secret: Type` before an optional `= default`
  let listDepth = 0; // > 0: inside a list or object that is the value of a sensitive name: every literal is redacted
  const replace = (from: number, to: number) => {
    out += `${doc.slice(copied, from)}"${REDACTED}"`;
    copied = to;
  };
  const reset = () => {
    sensitive = false;
    typeMode = false;
    lastName = undefined;
    lastIsVar = false;
  };
  let i = 0;
  while (i < n) {
    const c = doc[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '﻿') {
      i++;
      continue;
    }
    if (c === '#') {
      let j = i + 1;
      while (j < n && doc[j] !== '\n' && doc[j] !== '\r') j++;
      i = j;
      continue;
    }
    if (c === '"') {
      let end: number;
      if (doc.startsWith('"""', i)) {
        const e = doc.indexOf('"""', i + 3);
        end = e === -1 ? n : e + 3;
      } else {
        let j = i + 1;
        while (j < n && doc[j] !== '"' && doc[j] !== '\n' && doc[j] !== '\r') j += doc[j] === '\\' ? 2 : 1;
        end = Math.min(n, j + 1);
      }
      if (sensitive || listDepth > 0) replace(i, end);
      reset();
      dollar = false;
      i = end;
      continue;
    }
    if (NAME_START.test(c)) {
      let j = i + 1;
      while (j < n && NAME_CHAR.test(doc[j])) j++;
      if (dollar && (sensitive || listDepth > 0)) {
        const name = doc.slice(i, j);
        if (variables && !variables.has(name)) variables.add(variables.size < MAX_VARIABLES ? name : ALL_VARIABLES);
      }
      if (!typeMode) {
        // an enum / boolean / null value is not a secret literal
        sensitive = false;
        lastName = doc.slice(i, j);
        lastIsVar = dollar;
      }
      dollar = false;
      i = j;
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i + 1;
      while (j < n && NUM_CHAR.test(doc[j])) j++;
      if (sensitive || listDepth > 0) replace(i, j);
      reset();
      dollar = false;
      i = j;
      continue;
    }
    dollar = false;
    if (c === ':') {
      const secret = lastName !== undefined && isSensitiveField(lastName);
      typeMode = secret && lastIsVar;
      sensitive = secret && !lastIsVar;
      lastName = undefined;
      lastIsVar = false;
    } else if (c === '[' || (c === '{' && (sensitive || listDepth > 0))) {
      if (sensitive || listDepth > 0) listDepth++;
      else if (!typeMode) reset();
    } else if (c === ']' || (c === '}' && listDepth > 0)) {
      if (listDepth > 0) listDepth--;
      else if (!typeMode) reset();
    } else if (c === '!' && typeMode) {
      // `$password: String!` → still waiting for `=`
    } else if (c === '=' && typeMode) {
      typeMode = false;
      sensitive = true;
    } else {
      if (c === '$') {
        dollar = true;
        i++;
        continue;
      }
      // other punctuation: ( ) { } ! = @ | & … — a value inside a sensitive list keeps listDepth
      sensitive = false;
      typeMode = false;
      lastName = undefined;
      lastIsVar = false;
    }
    i++;
  }
  return redactSecretValues(out + doc.slice(copied));
}

/** Path segments that are JWTs / opaque tokens (e.g. `/reset/eyJ…`) → "[redacted]". */
/** REVIEW-16 #9: a Telegram bot token as a path segment (`/bot123456:AAH…/getMe`). */
const TELEGRAM_BOT_SEGMENT = /^bot\d{5,}:[A-Za-z0-9_-]{20,}$/;
/** REVIEW-16 #9: webhook URLs whose path after a marker is the credential (Slack, Discord). */
const WEBHOOK_PATHS: { host: RegExp; marker: string }[] = [
  { host: /^hooks\.slack\.com$/i, marker: 'services' },
  { host: /^(?:[a-z0-9-]+\.)?discord(?:app)?\.com$/i, marker: 'webhooks' },
];

/** REVIEW-17 #8: `cart;jsessionid=8F2…;v=1`: parameters of a path segment are redacted like those of a query. */
function redactMatrix(seg: string): string {
  const [name, ...params] = seg.split(';');
  return [name, ...params.map((p) => (p.includes('=') ? redactQueryString(p) : p))].join(';');
}

function redactPath(p: string, host: string, nested: number): string {
  const segs = p.split('/');
  const hook = WEBHOOK_PATHS.find((w) => w.host.test(host));
  const after = hook ? segs.indexOf(hook.marker) : -1;
  return segs
    .map((seg, i) => {
      if (after !== -1 && i > after && seg) return REDACTED;
      if (TELEGRAM_BOT_SEGMENT.test(seg)) return `bot${REDACTED}`;
      const v = decode(seg);
      if (redactSecretValues(v, true) !== v) return REDACTED;
      // §28.3: `/proxy/https://user:password@host/…`, `/proxy/https%3A%2F%2F…`
      if (i >= 2 && segs[i - 1] === '' && seg.includes('@') && /^[a-z][a-z0-9+.-]*:$/i.test(segs[i - 2])) return `${REDACTED}${seg.slice(seg.lastIndexOf('@'))}`;
      const shown = seg.includes(';') && seg.includes('=') ? redactMatrix(seg) : seg;
      const once = decode(shown);
      if (once === shown || !/[=@%{]/.test(once)) return shown;
      const inside = redactParam(once, nested);
      return inside === once ? shown : encode(inside);
    })
    .join('/');
}

/**
 * The URL as agents see it: userinfo (`user:pass@`) → `[redacted]@` (REVIEW-5 #5: imported profile URLs can carry
 * it), path segments / query values / fragment parameters that are secrets → `[redacted]`.
 */
export function redactUrl(url: string): string {
  return urlAt(url, 0);
}

/** `https://user:passw`: no port, so the text was cut before the `@`. A placeholder (`:*`, `:{port}`) is none. */
const NO_PORT = /\/\/[^[\]:]*:(?=\d*[^\d])[^:*{}<>$]+$/;

/** `nested`: how many addresses this one is in. */
function urlAt(url: string, nested: number): string {
  const hashAt = url.indexOf('#');
  const main = hashAt === -1 ? url : url.slice(0, hashAt);
  const q = main.indexOf('?');
  const pathEnd = q === -1 ? main.length : q;
  const rawAuth = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(main)?.[0] ?? '';
  let auth = rawAuth;
  const at = rawAuth.lastIndexOf('@');
  if (at !== -1) {
    const start = rawAuth.indexOf('//') + 2;
    auth = `${rawAuth.slice(0, start)}${REDACTED}@${rawAuth.slice(at + 1)}`;
  } else if (NO_PORT.test(rawAuth)) auth = `${rawAuth.slice(0, rawAuth.indexOf('//') + 2)}${REDACTED}`;
  const host = (rawAuth.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('@').pop() ?? '').replace(/:\d+$/, '');
  let out = auth + redactPath(main.slice(rawAuth.length, pathEnd), host, nested);
  if (q !== -1) out += `?${queryString(main.slice(q + 1), nested)}`;
  if (hashAt !== -1) out += `#${redactFragment(url.slice(hashAt + 1), nested)}`;
  return out;
}

/** `#access_token=…&state=…` (OAuth implicit flow) like a query; a fragment that is itself a credential → redacted. */
function redactFragment(frag: string, nested: number): string {
  if (!frag) return frag;
  if (frag.includes('=')) return queryString(frag, nested);
  const v = decode(frag);
  return redactSecretValues(v, true) !== v ? REDACTED : frag;
}

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>`]+/gi;
/** A run of what `encodeURIComponent` leaves: only that is decoded and encoded again, so a `pin:` beside it stays readable for the other rules. */
const ENCODED_RUN = /[\w.~%*!()+-]+/g;
const ADDRESS_END = /[\s"'`&<>\\,;]|$/g;

/**
 * REVIEW-17 #8: `text` with every URL in it as `redactUrl` shows it, also relative ones with a query (`Location`, `Link`,
 * `Refresh`, a `next` link in JSON), and encoded ones. Only where a URL could hold something: with a user, a query, a fragment or path parameters.
 */
export function redactUrlsIn(text: string): string {
  return urlsIn(text, 0);
}

function urlsIn(text: string, nested: number): string {
  let out = text;
  if (text.includes('/') && /[?@#;]/.test(text)) {
    if (out.includes('://')) out = out.replace(URL_IN_TEXT, (u) => urlAt(u, nested));
    if (out.includes('?')) out = out.replace(RELATIVE_URL_IN_TEXT, (_m, lead: string, u: string) => `${lead}${urlAt(u, nested)}`);
  }
  if (out.includes('%') && ENCODED_SIGN.test(out)) {
    out = encodedIn(out, nested);
  }
  return out;
}

/** `https%3A%2F%2F…%3Ftoken%3D…` by itself. In an address it was read before this. */
function encodedIn(text: string, nested: number): string {
  let out = '';
  let from = 0;
  ENCODED_RUN.lastIndex = 0;
  for (let m = ENCODED_RUN.exec(text); m; m = ENCODED_RUN.exec(text)) {
    if (!m[0].includes('%') || !ENCODED_SIGN.test(m[0])) continue;
    const red = redactParam(m[0], nested);
    if (red === m[0]) continue;
    out += text.slice(from, m.index) + red;
    from = ENCODED_RUN.lastIndex;
    if (!HIDDEN_END.test(red)) continue;
    ADDRESS_END.lastIndex = from; // `%3Dabc/def=`: the rest of the value isn't encoded
    from = ENCODED_RUN.lastIndex = ADDRESS_END.exec(text)?.index ?? text.length;
  }
  return out + text.slice(from);
}

/** One value with credentials blanked: itself (`redactSecretValues`) or inside what it holds (URLs, JSON, a sentence). */
const redactValue = (v: string): string => redactString(v);
const MAX_REDACT_TEXT = 8192;

/**
 * Free text for agents (an exchange's `error`, a CORS note): every URL in it as `redactUrl` shows it, plus
 * credential-looking values (REVIEW-5 #5: dart:io errors embed `uri = <full url>`). Cut at 8 KB.
 */
export function redactText(text: string): string {
  const t = text.length > MAX_REDACT_TEXT ? `${text.slice(0, MAX_REDACT_TEXT)}…` : text;
  const out = redactUrlsIn(t.replace(URL_IN_TEXT, (u) => redactUrl(u)));
  return redactPairs(out.includes('"') ? redactJsonLikeText(out) : redactSecretValues(out));
}

// ------------------------------------------------------------------ CONTRACTS §28.3: a name and its value in a sentence

/** The name, then where its value begins: `password=`, `'password': '`, `--password=`, `password =>`, `\"password\":\"`. */
const PAIR_NAME = /(?:^|[\s"'`&;,?!#>${(|[:=@*\\])-{0,2}([A-Za-z_][\w.-]{0,99})["'`\]\\]{0,16}\s{0,3}(=>?|:)\s{0,3}(["'`\\]{0,16})(?:(?:Bearer|Basic|Digest|Token|Api-?Key)\s{1,3})?/gi;
const VALUE_END = /[\s&;,"'`<>\\]/g;
const SCHEME_END = /(?:Bearer|Basic|Digest|Token|Api-?Key)$/i;
const AFTER_SCHEME = /^(?:\s{1,3}[^\s&;,"'`<>\\]{4,})?/;
const NEXT_NAME = /^(?:Authorization|(?:Set-)?Cookie|Token|Password|Secret):$/i;
const AFTER_NAME = /^(?:\s{1,3}["']?(?:(?:Bearer|Basic|Digest|Token|Api-?Key)\s{1,3})?[^\s&;,"'`<>\\]+)?/;
const TEMPLATE = /^\$?\{[^{}]{0,100}\}/;
const NOTHING = /^(?:null|true|false|undefined|none|nil)$/i;
/** `cvv: 913` is a secret, `auth: 401` and `session: 3 of 5` are not. */
const SHORT_CODE = /(?:pin|cvv|cvc|otp|code)\d?$/i;
const MAX_QUOTED = 4096;
/** In a sentence. A longer one is no word that says something. */
const MAX_SAYING = 200;
/** Names written as one word that `isSecretName` doesn't take apart. */
const ONE_WORD = /(?:^|[_.-])(?:db|my|user|admin|root|login|mail|smtp|ftp)pass$|(?:session|auth)key$/i;

export interface PairRules {
  /** Any value after a colon counts, and any name with a secret in it (`author`). False: a sentence, where "Invalid token: expired" says something. */
  strict?: boolean;
  /** The names that count in a sentence (default: by whole words, so `author=` and `passed:` don't). */
  isName?: (name: string) => boolean;
  /** Values that are none. */
  keep?: (value: string) => boolean;
}

/**
 * `bad request: password=hunter2` → `bad request: password=[redacted]`. In "bad request: password=x" the first name must not take the second one
 * for its value, so this is no single pattern: after a name that is no secret the search goes on right behind it.
 */
export function redactPairs(text: string, { strict = false, isName = (n) => isSecretName(n) || ONE_WORD.test(n), keep }: PairRules = {}): string {
  if (!text.includes('=') && !text.includes(':')) return text;
  let out = '';
  let from = 0;
  /** Where the next value ends; kept, or `password:password:…` looks for it from every name. */
  let nextEnd = -1;
  PAIR_NAME.lastIndex = 0;
  for (let m = PAIR_NAME.exec(text); m; m = PAIR_NAME.exec(text)) {
    const at = PAIR_NAME.lastIndex;
    const [, name, sign, quote] = m;
    PAIR_NAME.lastIndex = at - 1; // its last sign may stand before the next name
    const loose = strict || sign[0] === '=';
    if (!(strict ? isSensitiveField(name) : isName(name))) continue;
    let end = -1;
    if (quote && text[at - 1] === quote[quote.length - 1]) {
      const close = text.slice(at, at + MAX_QUOTED).indexOf(quote);
      if (close >= 0) end = at + close;
      else if (loose && /["']/.test(quote)) end = at + (/^[^\r\n]*/.exec(text.slice(at, at + MAX_QUOTED))?.[0].length ?? 0); // cut
    }
    if (end < 0) {
      if (nextEnd < at) {
        VALUE_END.lastIndex = at;
        nextEnd = VALUE_END.exec(text)?.index ?? text.length;
      }
      end = nextEnd;
    }
    if (SCHEME_END.test(text.slice(Math.max(at, end - 10), end))) end = AFTER_SCHEME.exec(text.slice(end, end + MAX_QUOTED))![0].length + end; // `auth: type=Bearer abc`
    for (let n = 0; n < 4 && NEXT_NAME.test(text.slice(Math.max(at, end - 42), end)); n++) end += AFTER_NAME.exec(text.slice(end, end + MAX_QUOTED))![0].length; // `Authorization: Cookie: abc`
    const value = text.slice(at, end);
    if (!value.trim() || HIDDEN_START.test(value) || NOTHING.test(value) || TEMPLATE.test(value) || keep?.(value)) continue;
    if (!loose && value.length <= MAX_SAYING && (value.length < 3 || !/[^A-Za-z.!:)\]]/.test(value) || (/^\d{1,3}\D?$/.test(value) && !SHORT_CODE.test(name)) || /^[a-z][a-z0-9+.-]{0,30}:\/\//i.test(value))) continue;
    out += text.slice(from, at) + REDACTED;
    from = end;
    PAIR_NAME.lastIndex = end;
  }
  return out + text.slice(from);
}

// ------------------------------------------------------------------ lossless JSON redaction

class JsonScanError extends Error {}

const NUM = /-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/y;

/** Members by which an entry of a list names itself (`{"name": "password", "value": …}`), and those that hold what it stands for. */
export const NAME_KEYS: ReadonlySet<string> = new Set(['name', 'key', 'field', 'header', 'param', 'parameter', 'id', 'property', 'label']);
/** Validation answers and JSON Patch say where the value is from: `"path": "/user/password"`, `"loc": ["body", "password"]`. */
const PATH_KEYS: ReadonlySet<string> = new Set(['path', 'loc']);
/** Any value of these counts. They are all that `type`, `kind`, `path` and `loc` name. */
const PLAIN_VALUES: ReadonlySet<string> = new Set(['value', 'val', 'rejectedvalue', 'input', 'newvalue', 'oldvalue']);
/** The others are texts for people as well: only one word counts there. */
export const VALUE_KEYS: ReadonlySet<string> = new Set([...PLAIN_VALUES, 'content', 'text', 'data', 'default']);
const MAX_VALUE_KEY = 13;

/** The value of `name`, `key` …: a name that is secret by whole words ("Passenger" is none), not a sentence with such a word. */
export const isSecretWord = (v: unknown): boolean =>
  typeof v === 'string' && /^[\w.$:[\]/-]{1,100}(?: [\w.$:[\]/-]{1,30}){0,2}$/.test(v) && (isSecretName(v) || ONE_WORD.test(v) || HEADER_KEYS.test(v));

/** The last name in a path, a text or a list: not `auth` in `/auth/city`, but `tokens` in `/tokens/0`. */
function isSecretPath(v: unknown): boolean {
  const steps: unknown[] = typeof v === 'string' ? (v.length > 1_000 ? [] : v.split(/[/.[\]"']+/)) : Array.isArray(v) ? v.slice(-20) : [];
  return isSecretWord(steps.filter((s) => typeof s === 'string' && !/^\d*$/.test(s)).pop());
}

type Range = [from: number, to: number];
interface Edit {
  from: number;
  to: number;
  text: string;
}

const HIDE = JSON.stringify(REDACTED);

/** `text` with the edits made; one inside another has no effect. */
function applyEdits(text: string, edits: Edit[], end = text.length): string {
  edits.sort((a, b) => a.from - b.from || b.to - a.to);
  let out = '';
  let copied = 0;
  for (const e of edits) {
    if (e.from < copied) continue;
    out += text.slice(copied, e.from) + e.text;
    copied = e.to;
  }
  return out + text.slice(copied, end);
}

/** Whether the member `key` holds the secret that its object names. `first` = how the value begins in JSON, `inner` = it without its quotes. */
function isNamedValue(named: boolean, typed: boolean, key: string, first: string, inner: string): boolean {
  const lower = key.length > MAX_VALUE_KEY ? '' : key.toLowerCase();
  const plain = PLAIN_VALUES.has(lower);
  if (!(named || (typed && plain)) || !VALUE_KEYS.has(lower)) return false;
  return plain ? /["{[\d-]/.test(first) && inner !== '' : first === '"' && inner !== '' && !/\s/.test(inner);
}

/** What a member says about its object. */
function namesSecret(key: string, value: () => unknown): 'named' | 'typed' | undefined {
  const lower = key.length > 9 ? '' : key.toLowerCase();
  if (PATH_KEYS.has(lower)) return isSecretPath(value()) ? 'typed' : undefined;
  const typed = lower === 'type' || lower === 'kind';
  if (!(typed || NAME_KEYS.has(lower)) || !isSecretWord(value())) return undefined;
  return typed ? 'typed' : 'named';
}

/** The same for a decoded object: whether its member `key` is hidden, or would be with the value `v`. Its names are read once. */
export function namedSecrets(o: Record<string, unknown>): (key: string, v?: unknown) => boolean {
  let said: Set<unknown> | undefined;
  return (key, v = o[key]) => {
    if (!couldBeNamed(key, v)) return false;
    said ??= new Set(Object.keys(o).map((k) => namesSecret(k, () => o[k])));
    return couldBeNamed(key, v, said.has('named'), said.has('typed'));
  };
}

function couldBeNamed(key: string, v: unknown, named = true, typed = true): boolean {
  const [first, inner] = typeof v === 'string' ? ['"', v] : typeof v === 'number' ? ['0', '0'] : v !== null && typeof v === 'object' ? ['{', '{'] : ['', ''];
  return isNamedValue(named, typed, key, first, inner);
}

/** What the members of one object say about each other. They can come in any order, so their values are hidden when it ends. */
class Members {
  /** The member that is being read. */
  key?: string;
  from = 0;
  private named = false;
  private typed = false;
  private readonly values: { key: string; range: Range }[] = [];
  /** GraphQL: the variables that the `query` beside `variables` gives to a secret argument. */
  secret = new Set<string>();
  private readonly variables: { key: string; range: Range }[] = [];
  private readonly variablesTexts: Range[] = [];

  /** `of`: this is the `variables` object of that one. */
  constructor(private readonly of?: Members) {}

  /** A member was read. `word` = its value as text. */
  add(text: string, key: string, from: number, to: number, word: () => string): void {
    this.of?.variables.push({ key, range: [from, to] });
    const isText = text[from] === '"';
    if (key === 'variables' && isText) this.variablesTexts.push([from, to]);
    if (key.length > MAX_VALUE_KEY) return;
    const isPath = text[from] === '[' && PATH_KEYS.has(key.toLowerCase());
    const says = (isText || isPath) && to - from < 1_000 ? namesSecret(key, isPath ? () => listOf(text.slice(from, to)) : word) : undefined;
    if (says) this[says] = true;
    if (VALUE_KEYS.has(key.toLowerCase())) this.values.push({ key, range: [from, to] });
  }

  /** The text ended, or stopped being JSON, in the value of `key`: whether that is hidden. */
  hidesOpen(text: string): boolean {
    if (this.key === undefined) return false;
    return isSecretVariable(this.of?.secret, this.key) || isNamedValue(this.named, this.typed, this.key, text[this.from] ?? '', text.slice(this.from + 1, this.from + 1_000));
  }

  end(text: string, edits: Edit[], nested: number): void {
    if (this.named || this.typed) {
      for (const { key, range: [from, to] } of this.values) {
        const inner = text[from] === '"' ? text.slice(from + 1, to - 1) : '0';
        if (isNamedValue(this.named, this.typed, key, text[from], inner)) edits.push({ from, to, text: HIDE });
      }
    }
    if (!this.secret.size) return;
    for (const { key, range: [from, to] } of this.variables) if (isSecretVariable(this.secret, key)) edits.push({ from, to, text: HIDE });
    for (const [from, to] of this.variablesTexts) edits.push({ from, to, text: JSON.stringify(redactVariablesText(unquote(text.slice(from, to)), this.secret, nested)) });
  }
}

/** The texts of a list. Not by JSON.parse, which is slow where it fails. */
const listOf = (json: string): string[] => (json.match(/"(?:[^"\\]|\\.)*"/g) ?? []).map(unquote);

/** `"variables": "{\"p\": …}"` */
export function redactVariablesText(text: string, secret: Set<string>, nested = 0): string {
  return nested < MAX_NESTED && isJsonLike(text) ? redactJson(text, nested + 1, secret) : redactString(text, undefined, nested);
}

/** A JSON string literal as text; one that is cut, or no JSON after all, as far as it goes. */
function unquote(literal: string): string {
  const raw = literal.slice(1, literal.length > 1 && literal.endsWith('"') ? -1 : undefined);
  if (!raw.includes('\\')) return raw;
  // By hand: JSON.parse throws at each one with a bad escape, and a text can have a million of them (REVIEW-20 #10).
  return raw
    .replace(/\\(?:u([0-9a-f]{4})|(u[0-9a-f]{0,3}$)|(.)|$)/gis, (_m, hex?: string, cut?: string, c?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : cut || !c ? '' : (ESCAPES[c] ?? c)));
}
const ESCAPES: Partial<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };

/**
 * Walks `text` as JSON and returns it with the values of sensitive keys replaced by "[redacted]".
 * Everything else is copied verbatim. Throws JsonScanError if `text` isn't a single JSON value.
 */
export function redactJsonText(text: string, nested = 0): string {
  return scanJson(text, nested, true);
}

/** §28.3: also JSON that is cut, several values one after the other, and what only begins like JSON. `secret`: GraphQL variables, when `text` is an object of them. */
const redactJson = (text: string, nested: number, secret?: Set<string>): string => scanJson(text, nested, false, secret);

function scanJson(text: string, nested: number, strict: boolean, secret?: Set<string>): string {
  let i = 0;
  const n = text.length;
  const edits: Edit[] = [];
  const open: Members[] = [];
  /** Everything before it was read to its end. */
  let done = 0;
  /** > 0: in a value that is hidden as a whole. */
  let mute = 0;

  const ws = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  };
  const fail = (what: string): never => {
    throw new JsonScanError(`${what} at ${i}`);
  };
  /** Scans a string literal at i (must be '"'), returns its raw text. */
  const str = (): string => {
    const start = i;
    if (text[i] !== '"') fail('string expected');
    i++;
    while (i < n && text[i] !== '"') {
      const c = text.charCodeAt(i);
      if (c < 0x20) fail('control character in string');
      if (text[i] === '\\') {
        i++;
        if (text[i] === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) fail('bad \\u escape');
          i += 5;
          continue;
        }
        if (!'"\\/bfnrt'.includes(text[i] ?? '')) fail('bad escape');
      }
      i++;
    }
    if (i >= n) fail('unterminated string');
    i++;
    return text.slice(start, i);
  };
  const textOf = (raw: string): string => (raw.includes('\\') ? (JSON.parse(raw) as string) : raw.slice(1, -1));

  /** Scans one value at i. `key` = its key in the object `parent`. */
  const value = (key?: string, parent?: Members): void => {
    const c = text[i];
    if (c === '{') {
      const m = new Members(key === 'variables' ? parent : undefined);
      open.push(m);
      i++;
      ws();
      if (!mute) done = i;
      if (text[i] === '}') {
        i++;
        open.pop();
        return;
      }
      for (;;) {
        const rawKey = str();
        const key = textOf(rawKey);
        ws();
        if (text[i] !== ':') fail("':' expected");
        i++;
        ws();
        m.key = key;
        m.from = i;
        if (mute) value();
        else if (isSensitiveField(key)) {
          mute++;
          value();
          mute--;
          edits.push({ from: m.from, to: i, text: HIDE });
        } else {
          value(key, m);
          m.add(text, key, m.from, i, () => textOf(text.slice(m.from, i)));
        }
        m.key = undefined;
        ws();
        if (!mute) done = i;
        if (text[i] === ',') {
          i++;
          ws();
          if (!mute) done = i;
          continue;
        }
        if (text[i] === '}') {
          i++;
          if (!mute) m.end(text, edits, nested);
          open.pop();
          return;
        }
        fail("',' or '}' expected");
      }
    }
    if (c === '[') {
      i++;
      ws();
      if (!mute) done = i;
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value();
        ws();
        if (!mute) done = i;
        if (text[i] === ',') {
          i++;
          ws();
          continue;
        }
        if (text[i] === ']') {
          i++;
          return;
        }
        fail("',' or ']' expected");
      }
    }
    const start = i;
    if (c === '"') {
      const raw = str();
      if (mute) return;
      const decoded = textOf(raw);
      const cleaned = redactString(decoded, key, nested, parent?.secret);
      if (cleaned !== decoded) edits.push({ from: start, to: i, text: JSON.stringify(cleaned) });
    } else if (((NUM.lastIndex = i), NUM.test(text))) i = NUM.lastIndex;
    else if (text.startsWith('true', i)) i += 4;
    else if (text.startsWith('false', i)) i += 5;
    else if (text.startsWith('null', i)) i += 4;
    else fail('value expected');
  };

  /** Stands for the object that `secret` comes from. */
  const top = new Members();
  if (secret) top.secret = secret; // by reference: one document may stand beside thousands of `variables`
  const root = secret && 'variables';
  try {
    ws();
    do {
      value(root, top);
      ws();
      if (strict && i !== n) fail('trailing characters');
      done = i;
    } while (i < n);
    top.end(text, edits, nested);
    return applyEdits(text, edits);
  } catch (e) {
    if (strict) throw e;
  }
  // Cut, or no JSON from here on. What was open is judged by what is known of it; the outermost value that is hidden takes all in it along.
  const hidden = open.find((m) => (m.key !== undefined && isSensitiveField(m.key)) || m.hidesOpen(text));
  const end = hidden ? valueEnd(text, hidden.from) : 0;
  if (hidden && end > hidden.from) {
    edits.push({ from: hidden.from, to: end, text: HIDE });
    done = end;
  }
  const names = new Set(open.flatMap((m) => [...m.secret]));
  const tail = jsonPairs(text.slice(done), nested, names);
  for (const m of open) m.secret = names; // a document that is cut
  for (const m of [top, ...open]) m.end(text, edits, nested);
  return applyEdits(text, edits.filter((e) => e.from < done), done) + tail;
}

/** Where the value at `i` ends in a text that may be no JSON: after its quote or bracket, or with the text. */
function valueEnd(text: string, i: number): number {
  const n = text.length;
  const stringEnd = (at: number): number => {
    let j = at + 1;
    while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    return Math.min(n, j + 1);
  };
  if (text[i] === '"') return stringEnd(i);
  if (text[i] !== '{' && text[i] !== '[') {
    LITERAL.lastIndex = i;
    return LITERAL.test(text) ? LITERAL.lastIndex : i;
  }
  let depth = 0;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      i = stringEnd(i);
      continue;
    }
    i++;
    if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) break;
  }
  return i;
}

const LITERAL = /-?\d[\d.eE+-]*|true|false|null/y;
const NOT_SPACE = /\S/g;

/** `"name": value` and texts in quotes anywhere in a text that is no JSON (any more). `secret` gets and gives the names of GraphQL variables. */
function jsonPairs(text: string, nested: number, secret: Set<string>): string {
  const n = text.length;
  const edits: Edit[] = [];
  const afterSpace = (i: number): number => {
    NOT_SPACE.lastIndex = i;
    return NOT_SPACE.exec(text)?.index ?? n;
  };
  const graphql = text.includes('variables');
  const pairs: { key: string; from: number; to: number }[] = [];
  /** A text value without its secrets; whether there were any. */
  const clean = (from: number, to: number, key?: string): boolean => {
    const inner = unquote(text.slice(from, to));
    const cleaned = redactString(inner, key, nested, secret);
    if (cleaned !== inner) edits.push({ from, to, text: JSON.stringify(cleaned) });
    return cleaned !== inner;
  };
  let members = new Members();
  let last = 0;
  let p = text.indexOf('"');
  while (p >= 0) {
    if (text[p - 1] === '\\') {
      p = text.indexOf('"', p + 1); // no name begins at an escaped quote
      continue;
    }
    const end = valueEnd(text, p);
    const colon = afterSpace(end);
    if (text[colon] !== ':') {
      if (clean(p, end)) p = text.indexOf('"', end);
      else p = end < n ? end - 1 : -1; // its last quote may be the first one of the next
      continue;
    }
    const key = unquote(text.slice(p, end));
    const from = afterSpace(colon + 1);
    const opens = text[from] === '{' || text[from] === '[';
    if (/[{}]/.test(text.slice(last, p))) {
      members.end(text, edits, nested);
      members = new Members();
    }
    members.key = key;
    members.from = from;
    const hide = isSensitiveField(key) || members.hidesOpen(text);
    const to = opens && !hide ? from + 1 : valueEnd(text, from); // the end of every bracket in a bracket would be looked for again and again
    if (hide && to > from) edits.push({ from, to, text: HIDE });
    else if (!opens && to > from) {
      if (graphql) pairs.push({ key, from, to });
      if (text[from] === '"') clean(from, to, key);
      members.add(text, key, from, to, () => unquote(text.slice(from, to)));
    }
    if (opens && !hide && text[from] === '[' && PATH_KEYS.has(key.toLowerCase())) members.add(text, key, from, from + text.slice(from, from + 200).indexOf(']') + 1, () => '');
    last = opens && !hide ? from : to;
    p = text.indexOf('"', to);
  }
  members.end(text, edits, nested);
  if (secret.size) for (const { key, from, to } of pairs) if (isSecretVariable(secret, key)) edits.push({ from, to, text: HIDE });
  return applyEdits(text, edits);
}

/** JSON in a JSON string (`"payload": "{\\"token\\":…}"`) is read this many levels deep. */
const MAX_NESTED = 3;

/** One text value, of a header or of JSON (`key` = its name there): itself, or what is secret in it. `variables` as for `redactGraphqlDocument`. */
export function redactString(text: string, key?: string, nested = 0, variables?: Set<string>): string {
  const cleaned = redactSecretValues(text, true);
  if (cleaned === REDACTED) return cleaned;
  // A GraphQL request's document: sensitive inline arguments (CONTRACTS §11.5).
  // Always, also when a JWT was already replaced (REVIEW-5 #8).
  return key === 'query' && cleaned.includes('{') && !/^\s*[[{]\s*"/.test(cleaned) ? redactGraphqlDocument(cleaned, variables) : redactInside(cleaned, nested);
}

/** REVIEW-17 #8: a string value that holds JSON, a form, URLs or a sentence of its own. */
function redactInside(text: string, nested: number): string {
  const json = isJsonLike(text) && text.includes('"');
  if (json && nested < MAX_NESTED) return redactPairs(redactJson(text, nested + 1));
  if (isForm(text)) return redactQueryString(text);
  // JSON deeper than that is read as text
  return redactPairs(redactUrlsIn(text), { strict: json });
}

/** Text that isn't valid JSON: `"name": value` pairs, also when it is cut. */
export function redactJsonLikeText(text: string): string {
  return redactSecretValues(isJsonLike(text) ? redactJson(text, 0) : jsonPairs(text, 0, new Set()));
}

/** `a=1&password=x`, whatever it says it is: names, then values, and more than one or without a space. */
function isForm(text: string): boolean {
  const eq = text.indexOf('=');
  if (eq < 1 || eq > 300 || !/^[\w.%+*[\]-]+$/.test(text.slice(0, eq))) return false;
  const t = text.trimEnd();
  if (/[\r\n]/.test(t)) return false;
  return !t.includes('&') ? !/\s/.test(t) : t.split('&').every((p) => /^[\w.%+*[\]-]{0,300}(?:=|$)/.test(p));
}

function headerValue(headers: Headers | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  return undefined;
}

/** Redacts a decoded text body according to its content type (JSON, urlencoded, multipart, or JSON-ish text). */
export function redactBodyText(text: string, headers?: Headers): string {
  const rawCt = headerValue(headers, 'content-type') ?? '';
  const ct = rawCt.toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) return redactQueryString(text);
  if (ct.includes('multipart/form-data') && text.length <= MAX_MULTIPART_BYTES) {
    const out = redactMultipart(Buffer.from(text, 'utf8'), rawCt);
    if (out !== undefined) return out;
  }
  if (ct.includes('application/graphql')) return redactGraphqlDocument(text);
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"') || ct.includes('json')) {
    try {
      return redactJsonText(text);
    } catch {
      // cut, several values, or something else: the rules for text come on top (§28.3)
    }
  }
  if (isForm(text)) return redactQueryString(text);
  // text, multipart, GraphQL strings …: JWTs and Bearer credentials anywhere (REVIEW-4 #9); XML and HTML elements,
  // `name=value` and `name: value` with a sensitive name, and URLs (REVIEW-17 #8)
  const lines = text.includes(':') ? text.replace(BODY_LINE, (whole, lead: string, name: string, sep: string) => (isSecretWord(name) ? `${lead}${name}${sep}${REDACTED}` : whole)) : text;
  const out = lines.includes('"') ? redactJsonLikeText(lines) : redactSecretValues(lines);
  // `Bearer` isn't the value yet (REVIEW-20 #7)
  const schemes = SCHEME_WORD.test(out) ? out.replace(SCHEME_PAIR, (whole, lead: string, name: string) => (isSecretName(name) ? `${lead}${REDACTED}` : whole)) : out;
  return redactUrlsIn(redactPairs(scrubNamedText(schemes, isSensitiveField, undefined, REDACTED), { strict: true }));
}

const SCHEME_WORD = /(?:Bearer|Basic|Digest|Token|Api-?Key)\s/i;
/** `curl -H 'Authorization: Bearer abc'`. A word with a colon is the next name. */
const SCHEME_PAIR = /((?<![\w-])([A-Za-z][\w-]{0,63})["']?\s{0,3}[:=]\s{0,3}["']?(?:Bearer|Basic|Digest|Token|Api-?Key)\s{1,3})[^\s&;,"'`<>\\]{0,4096}[^\s&;,"'`<>\\:]/gi;
/** `Cookie: a=1; b=2`: all of a header's line, also as curl prints it (`> Cookie: …`). By whole words: an `author:` may be in any text. */
const BODY_LINE = /^([ \t]{0,16}(?:[<>][ \t]{0,4})?)([A-Za-z0-9_-]{1,100})([ \t]{0,8}:[ \t]{0,8})(?![ \t"'{[])(.+)$/gm;

const HEADER_LINE = /^([A-Za-z0-9_-]+)([ \t]*:[ \t]*)(\S.*)$/gm;

/**
 * CONTRACTS §11.5: one WebSocket message / SSE event text as agents see it — JSON structurally, other text by
 * pattern (`"name": value` pairs, `name: value` lines with a sensitive name, JWT / Bearer credentials).
 */
export function redactFrameText(text: string): string {
  const t = text.trimStart();
  if (/^[[{"]/.test(t)) {
    try {
      return redactJsonText(text);
    } catch {
      // not one JSON value: fall through to the patterns
    }
  }
  const lines = text.includes(':')
    ? text.replace(HEADER_LINE, (whole, name: string, sep: string) => (isSensitiveHeader(name) || isSensitiveField(name) ? `${name}${sep}${REDACTED}` : whole))
    : text;
  return redactPairs(redactUrlsIn(lines.includes('"') ? redactJsonLikeText(lines) : redactSecretValues(lines)));
}

/** CONTRACTS §27.4: how long a message of the app may be to be compared with a rule of an agent: what `get_frames` has of one. */
export const AGENT_VIEW_MAX_CHARS = 64 * 1024;

/** CONTRACTS §27.4: what the rules of agents are compared with while secrets are redacted: exactly what the tools show. */
export function agentView(what: 'url' | 'message', text: string): string | undefined {
  if (what === 'url') return redactUrl(text);
  return text.length > AGENT_VIEW_MAX_CHARS ? undefined : redactFrameText(text);
}

/**
 * CONTRACTS §27.4: a frame that a WebSocket mock sent. The `{{$.…}}` of a mock of the user took values out of a message of the app as it was
 * (those of an agent's have them redacted already). In JSON the rules that hid one there hide it here; JSON inside it breaks that, and then more
 * is hidden.
 */
export function redactMockFrameText(text: string): string {
  try {
    JSON.parse(text);
    return redactFrameText(text);
  } catch {
    // `{"x":{\"token\":…}}`: the inside of a text, without its quotes
    return redactLogLine(redactFrameText(text.replace(/\\(["\\/])/g, '$1')))
      .split('"')
      .map((s) => redactSecretValues(s, true))
      .join('"');
  }
}

/** What follows a hidden value without a space belongs to it: no JSON goes on like that. */
const LOG_PAIR = /([A-Za-z0-9_.-]+)(["']?\s*[=:]\s*)("\[redacted\]"[^\s,;&)}\]:][^\s,;&)]*|"[^"]*"|'[^']*'|[^\s,;&)]+)/g;
/** REVIEW-7 #8: `context.log('token', value)` → `token <value>`: a sensitive name, whitespace, the value (optionally after "to" / "is" …). */
const LOG_WS_PAIR = /(^|[\s,;(\[{])([A-Za-z0-9_.-]+)(\s+)(?:(to|is|was|as|for|of|=)(\s+))?([^\s,;)}]+)/gi;
const NAME_WORD = /^[("'`[{<]*([A-Za-z0-9_.-]*[A-Za-z0-9_-])["'`:]*$/;
/** REVIEW-7 #8: well-known credential prefixes (GitHub, Stripe, Slack, AWS access keys, Google API keys). */
const TOKEN_PREFIX = /^(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|[sr]k_(live|test)_[A-Za-z0-9]{6,}|xox[abprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,})/;
const WORD_EDGE = /^([("'`\[{<]*)(.*?)([)"'`\]}>,;:.!?]*)$/s;

/** `com/v1/userOrders/5f2c9d0e8b7a…`: words, versions, numbers and hex ids between slashes. Base64 with a slash in it doesn't look like that. */
function isPathLike(run: string): boolean {
  return run.includes('/') && run.split(/[/._-]/).every((p) => /^(?:(?:[A-Z]?[a-z]+)(?:[A-Z][a-z]+)*\d{0,3}|[0-9a-f]*|[0-9A-F]*)$/.test(p));
}

/**
 * CONTRACTS §13.4: one `scriptLog` line (free text a user's script logged) as agents see it: URLs and JSON like
 * `redactText` / `redactFrameText`; `name=value` / `name: value` pairs and (REVIEW-7 #8) `name value` with a sensitive
 * name anywhere in the line; every `Bearer <credential>`; and any word that is an opaque token or carries a known
 * credential prefix. Errs on redacting too much (prose like "password is wrong" loses a word).
 */
/**
 * REVIEW-12 #3: base64 runs (≥ 16 characters of the standard alphabet, padded, or mixing letters with digits / `+`)
 * become `[base64 N bytes]` — a script may log a gRPC message's `base64`, whose protobuf strings would otherwise pass.
 * Paths (`/a/b`) and plain words are kept.
 */
export function redactBase64Runs(text: string): string {
  return text.replace(/(^|[^A-Za-z0-9+/=_-])([A-Za-z0-9+/]{16,}={0,2})(?=$|[^A-Za-z0-9+/=_-])/g, (whole, lead: string, run: string) => {
    if (run === REDACTED) return whole;
    const padded = run.endsWith('=');
    const mixed = /[0-9+]/.test(run) && /[A-Za-z]/.test(run);
    if (!padded && !mixed) return whole;
    if (!padded && (run.startsWith('/') || isPathLike(run))) return whole;
    const bytes = Math.floor((run.length * 3) / 4) - (run.endsWith('==') ? 2 : run.endsWith('=') ? 1 : 0);
    return `${lead}[base64 ${bytes} bytes]`;
  });
}

export function redactLogLine(line: string): string {
  return redactBase64Runs(redactLogLineText(line));
}

function redactLogLineText(line: string): string {
  const base = redactFrameText(redactText(line));
  const sensitive = (name: string) => isSensitiveField(name) || isSensitiveHeader(name);
  return base
    .replace(LOG_PAIR, (whole, name: string, sep: string, value: string) => {
      const q = /^["']/.test(value) ? value[0] : '';
      if (value.slice(q.length, value.length - q.length) === REDACTED || !sensitive(name)) return whole;
      return `${name}${sep}${q}${REDACTED}${q}`;
    })
    .replace(/\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(LOG_WS_PAIR, (whole, lead: string, name: string, sp: string, link: string | undefined, sp2: string | undefined, value: string) => {
      if (!sensitive(name) || value.includes(REDACTED)) return whole;
      return `${lead}${name}${sp}${link ? `${link}${sp2}` : ''}${REDACTED}${/[\]"'.]+$/.exec(value)?.[0] ?? ''}`;
    })
    .split(/(\s+)/)
    .map((word, n, all) => {
      const m = WORD_EDGE.exec(word);
      if (!m || !m[2] || word.includes(REDACTED)) return word;
      // LOG_WS_PAIR takes words two by two: `login failed for password hunter2x` has the name where it looks for a value. Prose goes on there
      // ("unexpected token in"), so only what has a digit.
      const name = n > 1 && /\d/.test(m[2]) ? NAME_WORD.exec(all[n - 2])?.[1] : undefined;
      if (name !== undefined && sensitive(name)) return `${m[1]}${REDACTED}${m[3]}`;
      return (isOpaqueToken(m[2]) && !isPathLike(m[2])) || TOKEN_PREFIX.test(m[2]) ? `${m[1]}${REDACTED}${m[3]}` : word;
    })
    .join('');
}

// ------------------------------------------------------------------ CONTRACTS §14.6 multipart/form-data

/** Multipart bodies larger than this are not parsed (the text rules apply). */
export const MAX_MULTIPART_BYTES = 5 * 1024 * 1024;
/** At most this many parts are shown; the rest are summarised. */
export const MAX_MULTIPART_PARTS = 1000;

/** The `boundary` parameter of a multipart content-type (RFC 2046: 1-70 characters), or undefined. */
export function multipartBoundary(contentType: string): string | undefined {
  const m = /;\s*boundary\s*=\s*(?:"([^"]{1,70})"|([^\s;"]{1,70}))(?=\s*(?:;|$))/i.exec(contentType);
  const b = m?.[1] ?? m?.[2];
  return b && !/[\r\n]/.test(b) ? b : undefined;
}

function dispositionParam(disposition: string, name: string): string | undefined {
  // filename*=UTF-8''…  (RFC 5987) wins over filename=
  const ext = new RegExp(`;\\s*${name}\\*\\s*=\\s*([^;]+)`, 'i').exec(disposition);
  if (ext) {
    const v = ext[1].trim().replace(/^[A-Za-z0-9_-]*'[A-Za-z-]*'/, '');
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^;\\s]*))`, 'i').exec(disposition);
  if (!m) return undefined;
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2];
}

/** latin1 (byte) string → UTF-8 text when it is valid UTF-8, else undefined. */
function utf8Of(bytes: string): string | undefined {
  const buf = Buffer.from(bytes, 'latin1');
  const text = buf.toString('utf8');
  return Buffer.byteLength(text, 'utf8') === buf.length && !text.includes('\uFFFD') ? text : undefined;
}

function cleanName(v: string): string {
  return (utf8Of(v) ?? v).replace(/[\r\n"\\]+/g, ' ').slice(0, 200);
}

/**
 * A `multipart/form-data` body as agents see it (CONTRACTS §14.6), rebuilt with the same boundary: part headers kept
 * (Content-Disposition with names; other part headers redacted like headers), values replaced — secret-named fields →
 * "[redacted]", file parts (a `filename`) → "[file <name>, N bytes]", binary values → "[binary N bytes]", other text
 * redacted like a body of the part's content-type. `bytes` is the raw body; undefined when it has no boundary, is
 * larger than MAX_MULTIPART_BYTES or doesn't parse (the caller falls back to the text rules). A truncated body ends
 * with the parts that were complete plus "[truncated]".
 */
export function redactMultipart(bytes: Buffer, contentType: string): string | undefined {
  if (bytes.length > MAX_MULTIPART_BYTES) return undefined;
  const boundary = multipartBoundary(contentType);
  if (!boundary) return undefined;
  const s = bytes.toString('latin1');
  const delim = `--${boundary}`;
  let pos: number;
  if (s.startsWith(delim)) pos = 0;
  else {
    const at = s.indexOf(`\n${delim}`);
    if (at === -1) return undefined;
    pos = at + 1;
  }
  const out: string[] = [];
  let parts = 0;
  let closed = false;
  let truncated = false;
  while (pos < s.length) {
    // at a delimiter line
    let p = pos + delim.length;
    if (s.startsWith('--', p)) {
      closed = true;
      break;
    }
    while (s[p] === ' ' || s[p] === '\t') p++;
    if (s.startsWith('\r\n', p)) p += 2;
    else if (s[p] === '\n') p += 1;
    else if (p >= s.length) {
      truncated = true;
      break;
    } else return undefined; // not a delimiter after all
    // part headers
    let headEnd = s.indexOf('\r\n\r\n', p);
    let bodyStart = headEnd + 4;
    const lf = s.indexOf('\n\n', p);
    if (lf !== -1 && (headEnd === -1 || lf < headEnd)) {
      headEnd = lf;
      bodyStart = lf + 2;
    }
    if (headEnd === -1) {
      truncated = true;
      break;
    }
    const headerLines = s.slice(p, headEnd).split(/\r?\n/).filter((l) => l.length > 0);
    // part body: up to the next delimiter line
    const nextCrlf = s.indexOf(`\r\n${delim}`, bodyStart);
    const nextLf = s.indexOf(`\n${delim}`, bodyStart);
    let bodyEnd: number;
    let next: number;
    if (nextCrlf !== -1 && (nextLf === -1 || nextCrlf <= nextLf)) {
      bodyEnd = nextCrlf;
      next = nextCrlf + 2;
    } else if (nextLf !== -1) {
      bodyEnd = nextLf;
      next = nextLf + 1;
    } else {
      bodyEnd = s.length;
      next = s.length;
      truncated = true;
    }
    parts++;
    if (parts > MAX_MULTIPART_PARTS) {
      let more = 1;
      let q = next;
      while (q < s.length && !s.startsWith('--', q + delim.length)) {
        more++;
        const n2 = s.indexOf(`\n${delim}`, q + 1);
        if (n2 === -1) break;
        q = n2 + 1;
      }
      out.push(`${delim}\r\n\r\n[${more} more parts]`);
      closed = true;
      break;
    }
    const headers: Record<string, string> = {};
    const shownHeaders: string[] = [];
    for (const line of headerLines) {
      const c = line.indexOf(':');
      if (c <= 0) return undefined;
      const name = line.slice(0, c).trim();
      const value = line.slice(c + 1).trim();
      headers[name.toLowerCase()] = value;
      const lower = name.toLowerCase();
      if (lower === 'content-disposition') {
        shownHeaders.push(`${name}: ${(utf8Of(value) ?? value).replace(/(;\s*filename\*?\s*=\s*)("(?:[^"\\]|\\.)*"|[^;]*)/gi, (_m, pre: string, v: string) => `${pre}${redactSecretValues(v)}`)}`);
      } else if (lower === 'content-type') {
        shownHeaders.push(`${name}: ${value}`);
      } else {
        const r = redactHeaders({ [name]: utf8Of(value) ?? value }) ?? {};
        shownHeaders.push(`${name}: ${String(r[name])}`);
      }
    }
    const disposition = headers['content-disposition'] ?? '';
    const field = dispositionParam(disposition, 'name');
    const filename = dispositionParam(disposition, 'filename');
    const raw = s.slice(bodyStart, bodyEnd);
    const size = raw.length; // latin1: one char per byte
    let value: string;
    const partCt = headers['content-type'] ?? '';
    if (filename !== undefined) {
      value = `[file ${redactSecretValues(cleanName(filename)) || 'unnamed'}, ${size} bytes]`;
    } else if (field !== undefined && isSensitiveField(cleanName(field))) {
      value = REDACTED;
    } else {
      const text = utf8Of(raw);
      if (text === undefined || /^(image|audio|video|font)\/|octet-stream|application\/(zip|pdf|gzip|x-protobuf|protobuf)/i.test(partCt)) value = `[binary ${size} bytes]`;
      else if (/multipart\//i.test(partCt)) value = `[nested multipart, ${size} bytes]`;
      else {
        const whole = redactSecretValues(text, true);
        value = whole !== text && whole === REDACTED ? REDACTED : redactBodyText(text, partCt ? { 'content-type': partCt } : undefined);
      }
    }
    out.push(`${delim}\r\n${shownHeaders.join('\r\n')}${shownHeaders.length ? '\r\n' : ''}\r\n${value}${truncated && bodyEnd === s.length ? ' [truncated]' : ''}`);
    pos = next;
  }
  if (!parts && !closed) return undefined;
  return `${out.join('\r\n')}\r\n${closed && !truncated ? `${delim}--\r\n` : '[truncated]'}`;
}

/**
 * A recorded body as agents see it with redaction on: text bodies through `redactBodyText`; a binary (`base64`)
 * `multipart/form-data` body parsed by `redactMultipart` and returned as text (`encoding: 'utf8'`); other binary
 * bodies unchanged (callers summarise them).
 */
export function redactBody(b: Body, headers?: Headers): Body {
  if (b.encoding === 'utf8') return { ...b, text: redactBodyText(b.text, headers) };
  const ct = headerValue(headers, 'content-type') ?? '';
  if (!/multipart\/form-data/i.test(ct)) return b;
  // base64 text is 4/3 of the bytes: skip the decode when it can't fit
  if (b.text.length > Math.ceil((MAX_MULTIPART_BYTES * 4) / 3) + 4) return b;
  const out = redactMultipart(Buffer.from(b.text, 'base64'), ct);
  return out === undefined ? b : { text: out, encoding: 'utf8', ...(b.truncated ? { truncated: true } : {}) };
}
