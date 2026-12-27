/**
 * CONTRACTS §28.3: what is taken out of a report before other people read it. Pure.
 *
 * The agents' redaction (agent/redact.ts) decides what is a secret. On top of it, because a report leaves the computer and
 * nobody can call it back:
 * - a secret that was recognised in one place (a header, a cookie, a parameter, a field, the variable of a GraphQL `password`
 *   argument) is blanked wherever else it stands: servers like to repeat them ("no user with key …");
 * - long tokens in the middle of a sentence, links to reset a password, `<meta>` elements, "with password hunter2";
 * - after a colon in a sentence any name with a secret in it counts, in `{"name": "password", "text": …}` any text.
 * Every step is linear; what isn't shown is only looked at by those that need the whole text.
 */
import type { Body, Exchange } from '@flutter-intercept/proxy';
import {
  isOpaqueToken, isSecretVariable, isSecretWord, isSensitiveField, isSensitiveHeader, NAME_KEYS, namedSecrets, ownHeaderEntries, REDACTED, redactBody, redactFrameText, redactGraphqlDocument, redactJsonText, redactPairs,
  redactSecretValues, redactText, redactUrl, VALUE_KEYS, type Headers,
} from '../agent/redact';
import { INVISIBLE } from '../codegen/text';
import { hideQuotedText } from '../errors/message';
import { scrubAbsolutePaths } from '../grpc/service';
import { scrubNamedText } from '../mocks/secrets';

// ------------------------------------------------------------------ secrets of this request, wherever they are repeated

const MAX_SECRETS = 100;
const MAX_SECRET_CHARS = 4096;
/** Longer ones are found by their beginning: this bounds the search. */
const NEEDLE_CHARS = 128;
const MAX_PARSE_CHARS = 1024 * 1024;
const MAX_VALUES = 20_000;
const MAX_QUERY_CHARS = 64 * 1024;
const MAX_FRAMES = 100;
/** Values of fields with a secret's name that say nothing: blanking these words everywhere would only spoil the text. */
const PLAIN_WORDS = new Set(['bearer', 'basic', 'digest', 'password', 'active', 'inactive', 'expired', 'invalid', 'missing', 'required', 'enabled', 'disabled', 'unauthorized', 'forbidden', 'anonymous', 'undefined', 'redacted']);

function isTelling(v: string): boolean {
  if (v.length < 4 || v.length > MAX_SECRET_CHARS || REDACTED.includes(v) || PLAIN_WORDS.has(v.toLowerCase())) return false;
  // "google" is no password, and "2026" would take the year out of every date
  return /^[A-Za-z]+$/.test(v) ? v.length >= 8 : !/^\d+$/.test(v) || v.length >= 6;
}

/** Cookies are not judged by name, and most of them are no secrets (`lang=en-US`). */
const isCookieSecret = (v: string): boolean => v.length >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v);

function decoded(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** `login(password: $p)`: the names of variables that stand for a secret. */
function secretVariables(document: unknown): Set<string> {
  const out = new Set<string>();
  if (typeof document === 'string' && document.includes('$')) redactGraphqlDocument(document.slice(0, MAX_QUERY_CHARS), out);
  return out;
}

export class Secrets {
  private readonly found = new Set<string>();
  /** GraphQL variables whose values are secrets. */
  readonly variables = new Set<string>();
  /** The bodies of the report, cleaned: each is shown and sent again. */
  private readonly bodies = new Map<Body, CleanBody | undefined>();

  cleaned(b: Body, headers: Headers | undefined): CleanBody | undefined {
    if (!this.bodies.has(b)) this.bodies.set(b, cleanBody(b, headers));
    return this.bodies.get(b);
  }

  static of(e: Exchange): Secrets {
    const s = new Secrets();
    s.url(String(e.url ?? ''));
    s.headers(e.requestHeaders);
    s.body(e.requestBody, e.requestHeaders); // before the answer: there is room for a limited number
    s.headers(e.responseHeaders);
    s.body(e.responseBody, e.responseHeaders);
    let room = MAX_PARSE_CHARS;
    for (const f of Array.isArray(e.frames) ? e.frames.slice(-MAX_FRAMES) : []) {
      if (typeof f?.text !== 'string' || (room -= f.text.length) < 0) continue;
      s.values(parsed(f.text));
    }
    return s;
  }

  private add(value: unknown): void {
    const v = typeof value === 'number' ? String(value) : value;
    if (typeof v === 'string' && isTelling(v.trim()) && this.found.size < MAX_SECRETS) this.found.add(v.trim());
  }

  private params(text: string): void {
    for (const part of text.slice(0, MAX_QUERY_CHARS).split('&')) {
      const eq = part.indexOf('=');
      if (eq > 0 && isSensitiveField(decoded(part.slice(0, eq)))) this.add(decoded(part.slice(eq + 1)));
    }
  }

  private url(url: string): void {
    const user = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url)?.[1];
    if (user) this.add(decoded(user.slice(user.indexOf(':') + 1)));
    const q = url.search(/[?#]/);
    if (q < 0) return;
    const rest = url.slice(q + 1).replace('#', '&');
    this.params(rest);
    // GraphQL over GET
    const names = secretVariables(decoded(/(?:^|&)query=([^&]*)/.exec(rest)?.[1] ?? ''));
    const variables = names.size ? /(?:^|&)variables=([^&]*)/.exec(rest)?.[1] : undefined;
    if (variables) this.values({ query: '', variables: parsed(decoded(variables)) }, names);
  }

  private headers(headers: Headers | undefined): void {
    for (const [name, value] of ownHeaderEntries(headers)) {
      const lower = name.toLowerCase();
      for (const v of Array.isArray(value) ? value : [value]) {
        if (lower === 'cookie' || lower === 'set-cookie') {
          for (const pair of lower === 'cookie' ? v.split(';') : [v.split(';')[0]]) {
            const c = pair.slice(pair.indexOf('=') + 1).trim();
            if (isCookieSecret(c)) this.add(c);
          }
        } else if (isSensitiveHeader(name) && !/^(?:www|proxy)-authenticate$/.test(lower)) {
          const scheme = /^([A-Za-z-]{1,40})\s+(\S.*)$/.exec(v);
          this.add(scheme ? scheme[2] : v);
          if (scheme && /^basic$/i.test(scheme[1])) {
            const user = Buffer.from(scheme[2].slice(0, MAX_SECRET_CHARS), 'base64').toString('utf8');
            if (user.includes(':')) this.add(user.slice(user.indexOf(':') + 1));
          }
        }
      }
    }
  }

  private body(b: Body | undefined, headers: Headers | undefined): void {
    if (!b || typeof b.text !== 'string' || b.encoding !== 'utf8' || b.text.length > MAX_PARSE_CHARS) return;
    if (/x-www-form-urlencoded/i.test(contentTypeOf(headers) ?? '')) return this.params(b.text);
    this.values(parsed(b.text));
  }

  /** The values under secret names, at any depth, also of JSON inside a text. */
  private values(root: unknown, names?: Set<string>): void {
    const todo: { v: unknown; secret: boolean; nested: number }[] = [{ v: root, secret: false, nested: 0 }];
    for (let n = 0; todo.length && n < MAX_VALUES && this.found.size < MAX_SECRETS; n++) {
      const { v, secret, nested } = todo.pop()!;
      if (typeof v === 'string') {
        if (secret) this.add(v);
        else if (nested < 3 && /^\s*[[{]/.test(v)) todo.push({ v: parsed(v), secret, nested: nested + 1 });
      } else if (typeof v === 'number') {
        if (secret) this.add(v);
      } else if (Array.isArray(v)) {
        for (let i = Math.min(v.length, MAX_VALUES) - 1; i >= 0; i--) todo.push({ v: v[i], secret, nested });
      } else if (v !== null && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
        const variables = own('variables');
        const known = names ?? secretVariables(own('query'));
        if (known.size && variables !== null && typeof variables === 'object') {
          for (const name of known) this.variables.add(name);
          for (const name of Object.keys(variables).slice(0, MAX_VALUES)) {
            if (isSecretVariable(known, name)) todo.push({ v: (variables as Record<string, unknown>)[name], secret: true, nested });
          }
        }
        const named = [...NAME_KEYS].some((k) => isSecretWord(own(k)));
        const isNamed = namedSecrets(o); // also by `path` and `loc`
        for (const k of Object.keys(o).slice(0, MAX_VALUES)) todo.push({ v: o[k], secret: secret || isSensitiveField(k) || (named && VALUE_KEYS.has(k.toLowerCase())) || isNamed(k), nested });
      }
    }
  }

  /** `text` without any of them, as they are, as in an address or as in JSON. */
  blank(text: string): string {
    if (!this.found.size) return text;
    let out = text;
    for (const s of [...this.found].sort((a, b) => b.length - a.length)) {
      const forms = new Set([s, JSON.stringify(s).slice(1, -1)]);
      try {
        forms.add(encodeURIComponent(s));
      } catch {
        // half a character
      }
      for (const f of forms) out = blankOne(out, f);
    }
    return out;
  }
}

const isWord = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9]/.test(c);

/** A short one only as a whole word: "1234" is a PIN, "123456" beside it may be an order. */
function blankOne(text: string, secret: string): string {
  const needle = secret.slice(0, NEEDLE_CHARS);
  let at = text.indexOf(needle);
  if (at < 0) return text;
  let out = '';
  let from = 0;
  while (at >= 0) {
    let end = at + needle.length;
    while (end < text.length && end - at < secret.length && text[end] === secret[end - at]) end++;
    if (secret.length >= 8 || !((isWord(text[at - 1]) && isWord(text[at])) || (isWord(text[end - 1]) && isWord(text[end])))) {
      out += text.slice(from, at) + REDACTED;
      from = end;
    }
    at = text.indexOf(needle, end);
  }
  return out + text.slice(from);
}

function parsed(text: string): unknown {
  if (text.length > MAX_PARSE_CHARS || !/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function contentTypeOf(headers: Headers | undefined): string | undefined {
  for (const [k, v] of ownHeaderEntries(headers)) if (k.toLowerCase() === 'content-type') return Array.isArray(v) ? v[0] : v;
  return undefined;
}

// ------------------------------------------------------------------ steps for any text

/** Not `/` or `.`: an address or a path in the text is read by its own rules. */
const LONG_WORD = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}/g;
const BASE64 = /[A-Za-z0-9+/]{200,}={0,2}/g;

const PAIR_NAME = [...NAME_KEYS].join('|');
const PAIR_VALUE = [...VALUE_KEYS].join('|');
const LITERAL = String.raw`"(?:[^"\\]|\\.)*(?:"|$)|-?\d[\d.eE+-]{0,64}`;
const GAP = String.raw`\s{0,200}`;
const NAME_THEN_VALUE = new RegExp(String.raw`("(?:${PAIR_NAME})"${GAP}:${GAP}"([^"\\]{1,200})"${GAP},${GAP}"(?:${PAIR_VALUE})"${GAP}:${GAP})(?:${LITERAL})`, 'gi');
const VALUE_THEN_NAME = new RegExp(String.raw`("(?:${PAIR_VALUE})"${GAP}:${GAP})(?:${LITERAL})(${GAP},${GAP}"(?:${PAIR_NAME})"${GAP}:${GAP}"([^"\\]{1,200})")`, 'gi');
/** `<meta name="csrf-token" content="…">`; inputs and elements are the agents' rules. */
const META = /<meta\b[^<>]{0,2048}>/gi;
/** "login failed with password hunter2" */
const SPOKEN_PAIR = /(^|[\s"'(])([A-Za-z_][\w-]{0,63})(\s{1,3}(?:(?:is|was|of)\s{1,3})?["'`]?)([^\s"'`,;)]{4,4096})/g;

/** GraphQL: `password: $p` is no secret, `p: "…"` is. */
const isVariable = (secrets: Secrets) => (value: string): boolean => secrets.variables.has(/^\$(\w+)/.exec(value)?.[1] ?? '');

/** The steps every text goes through last. */
export function scrub(text: string, secrets: Secrets): string {
  let out = redactSecretValues(text).replace(LONG_WORD, (w) => (isOpaqueToken(w) ? REDACTED : w));
  if (out.includes('"')) {
    out = out
      .replace(NAME_THEN_VALUE, (whole, lead: string, name: string) => (isSecretWord(name) ? `${lead}"${REDACTED}"` : whole))
      .replace(VALUE_THEN_NAME, (whole, lead: string, rest: string, name: string) => (isSecretWord(name) ? `${lead}"${REDACTED}"${rest}` : whole));
  }
  if (/<meta\b/i.test(out)) {
    out = out.replace(META, (tag) => {
      const name = /\s(?:name|property)\s*=\s*["']?([^"'\s>]{1,200})/i.exec(tag)?.[1];
      return isSecretWord(name) ? tag.replace(/(\scontent\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `$1"${REDACTED}"`) : tag;
    });
  }
  out = redactPairs(out, { isName: isSensitiveField, keep: isVariable(secrets) });
  if (secrets.variables.size) out = scrubNamedText(out, (n) => secrets.variables.has(n), undefined, REDACTED);
  return secrets.blank(out);
}

// ------------------------------------------------------------------ addresses

/** `/password-reset/<64 hex digits>`: hex and ids are kept elsewhere, but here the link itself is the key. */
const LINK_WORD = /reset|verif|confirm|invit|activat|magic|unsubscribe|token|password|secret/i;

function redactLinks(url: string): string {
  const end = url.search(/[?#]/);
  const segments = (end < 0 ? url : url.slice(0, end)).split('/');
  for (let i = 4; i < segments.length; i++) {
    if (LINK_WORD.test(segments[i - 1]) && /^[\w~.=-]{16,}$/.test(segments[i]) && /\d/.test(segments[i])) segments[i] = REDACTED;
  }
  return segments.join('/') + (end < 0 ? '' : url.slice(end));
}

/** The address as a report shows it: nothing in it can't be seen, and no backtick. */
export function cleanUrl(url: string, secrets: Secrets): string {
  const out = scrub(redactLinks(redactUrl(url)), secrets);
  return out.replace(INVISIBLE, (ch) => {
    try {
      return encodeURIComponent(ch);
    } catch {
      return '';
    }
  }).replace(/`/g, '%60').replace(/ /g, '%20');
}

// ------------------------------------------------------------------ bodies

export interface CleanBody {
  text: string;
  /** Valid JSON, on as few lines as it came. */
  json: boolean;
}

/** A text body without what is recognised as a secret; undefined = binary. All of it: a cut before this would hide where a secret begins. */
function cleanBody(b: Body, headers: Headers | undefined): CleanBody | undefined {
  const type = contentTypeOf(headers) ?? '';
  if (b.encoding === 'base64') {
    const red = redactBody(b, headers); // an upload
    return red.encoding === 'utf8' ? { text: shrink(red.text), json: false } : undefined;
  }
  if (!/x-www-form-urlencoded|multipart\/form-data|application\/graphql/i.test(type) && /^\s*[[{"]/.test(b.text)) {
    try {
      return { text: shrink(redactJsonText(b.text)), json: true };
    } catch {
      // cut, several values, or no JSON after all
    }
  }
  return { text: shrink(redactBody(b, headers).text), json: false };
}

/** A file inside a JSON text takes the room of everything else, and says nothing. */
const shrink = (text: string): string =>
  text.replace(BASE64, (run) => (/[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) ? `[base64, ${Math.floor((run.length * 3) / 4).toLocaleString('en-US')} bytes]` : run));

// ------------------------------------------------------------------ messages of the app

const LOCAL_PATH = /^(?:\/(?:Users|home|root|private|var|tmp|data|storage|Volumes|mnt|opt)\/|[A-Za-z]:[\\/]|\\\\)/;

/** An error text: without what it quotes of a response, without secrets, and with files by their name only. */
export function cleanMessage(text: string, secrets: Secrets, fileName: (absolutePath: string) => string, roots: readonly string[] = []): string {
  const files = scrubAbsolutePaths(hideQuotedText(text), (p) => (LOCAL_PATH.test(p) ? fileName(p) : p), roots);
  return scrub(spokenPairs(redactFrameText(redactText(files))), secrets);
}

/** Every word may be the name: after one that is none the search goes on at the next word, not after what looked like its value (REVIEW-20 #5). */
function spokenPairs(text: string): string {
  let out = '';
  let from = 0;
  SPOKEN_PAIR.lastIndex = 0;
  for (let m = SPOKEN_PAIR.exec(text); m; m = SPOKEN_PAIR.exec(text)) {
    const [whole, lead, name, , value] = m;
    if (/\d/.test(value) && /[A-Za-z]/.test(value) && isSensitiveField(name)) {
      out += text.slice(from, m.index + whole.length - value.length) + REDACTED;
      from = SPOKEN_PAIR.lastIndex;
    } else SPOKEN_PAIR.lastIndex = m.index + lead.length + name.length;
  }
  return out + text.slice(from);
}
