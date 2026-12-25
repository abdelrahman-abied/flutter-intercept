/**
 * Two requests side by side (CONTRACTS §25.5). Pure, never throws on odd traffic.
 *
 * `exchangeDiffTexts(a, b)` gives each exchange in the §12.5 normal form of diff.ts: method and URL, sorted headers
 * without the volatile ones, pretty JSON bodies, binary bodies as size and a short hash, frames one per line.
 *
 * The texts are redacted like agent views (agent/redact.ts decides what is secret), because editors expose open
 * documents to other tools. A secret that is not the same on both sides reads `[redacted, differs]`: for every
 * `[redacted]` the raw value behind it is found again and compared with the one at the same place of the other exchange
 * (header or cookie name, URL segment, query / form parameter, JSON path, form-data part; in other text, its position).
 * Only the answer "same or not" reaches the text, never a value, its hash or its length. With `marks: false` (agents, when
 * one side can hold their guess) the two sides are not compared at all: whatever is derived from the answer, like the
 * number of characters left out, would give it away (REVIEW-17 #1).
 */
import { createHash } from 'crypto';
import type { Body, Exchange, Frame } from '@flutter-intercept/proxy';
import {
  multipartBoundary, ownHeaderEntries, REDACTED, redactBody, redactFrameText, redactGrpcMetadata, redactHeaders, redactSecretValues,
  redactText, redactUrl, setOwn, type Headers,
} from '../agent/redact';
import { grpcCodeName } from '../grpc/service';
import { bodyLines, byKey, cookieNames, textLines, VOLATILE_HEADERS, VOLATILE_PREFIX } from './diff';
import { frameLines } from './frames';

export const REDACTED_DIFFERS = '[redacted, differs]';

const MAX_JSON_DEPTH = 512;
const MAX_ERROR_CHARS = 8000; // below the cut of redactText

// ------------------------------------------------------------------ redacted text that remembers what it hides

interface Secret {
  /** Offset of the `[redacted]` in the text. */
  at: number;
  /** The raw value. Compared, never shown. */
  raw: string;
  /** Where it sits; undefined = somewhere in free text. */
  place?: string;
}

interface Redacted {
  text: string;
  secrets: Secret[];
}

class Writer implements Redacted {
  text = '';
  readonly secrets: Secret[] = [];

  add(text: string): this {
    this.text += text;
    return this;
  }

  secret(place: string | undefined, raw: string): this {
    this.secrets.push({ at: this.text.length, raw, place: place === undefined ? undefined : shortPlace(place) });
    return this.add(REDACTED);
  }

  /** `red` is `raw` after redaction, all of it at one place. */
  part(place: string | undefined, raw: string, red: string): this {
    if (!red.includes(REDACTED)) return this.add(red);
    const values = hidden(raw, red);
    red.split(REDACTED).forEach((text, i) => {
      if (i) this.secret(place, values[i - 1]);
      this.add(text);
    });
    return this;
  }

  append(r: Redacted, place: string): this {
    const before = shortPlace(place);
    for (const s of r.secrets) this.secrets.push({ at: this.text.length + s.at, raw: s.raw, place: `${before}\n${s.place ?? ''}` });
    return this.add(r.text);
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

/** Longer names become a digest: a place is repeated for every secret below it (REVIEW-17 #2). */
const MAX_PLACE_CHARS = 100;
const shortPlace = (s: string) => (s.length > MAX_PLACE_CHARS ? `#${digest(s)}` : s);

/**
 * The raw values behind each `[redacted]` of `red`, found by the text around them. Quotes count as part of the value:
 * redaction puts them around numbers too. When the text around doesn't fit, all of `raw` stands for every value.
 */
function hidden(raw: string, red: string): string[] {
  if (red === REDACTED) return [raw];
  const around = red.split(/"?\[redacted\]"?/);
  const n = around.length - 1;
  const out: string[] = [];
  let pos = raw.startsWith(around[0]) ? around[0].length : -1;
  for (let i = 1; i <= n && pos !== -1; i++) {
    const end = i < n ? raw.indexOf(around[i], pos) : raw.endsWith(around[n]) ? raw.length - around[n].length : -1;
    if (end < pos) pos = -1;
    else {
      out.push(raw.slice(pos, end));
      pos = end + around[i].length;
    }
  }
  return pos === -1 ? new Array<string>(n).fill(digest(raw)) : out;
}

/** The secrets of one exchange by section (URL, request headers, …) and place. */
class Places {
  private readonly sections = new Map<string, { named: Map<string, string[]>; loose: string[]; all: Set<string> }>();

  add(section: string, r: Redacted | undefined): void {
    if (!r?.secrets.length) return;
    let s = this.sections.get(section);
    if (!s) this.sections.set(section, (s = { named: new Map(), loose: [], all: new Set() }));
    for (const { place, raw } of r.secrets) {
      s.all.add(raw);
      if (place === undefined) s.loose.push(raw);
      else {
        const known = s.named.get(place);
        if (known) known.push(raw);
        else s.named.set(place, [raw]);
      }
    }
  }

  /** `r` of this exchange as text, its secrets marked where `other` has another value at the same place. */
  mark(section: string, r: Redacted, other: Places, seen = new Map<string, number>()): string {
    const mine = this.sections.get(section);
    const theirs = other.sections.get(section);
    if (!mine || !theirs) return r.text; // nothing hidden there: any difference is visible
    let out = '';
    let copied = 0;
    let loose = 0;
    for (const s of r.secrets) {
      let differs: boolean;
      if (s.place !== undefined) {
        const n = seen.get(s.place) ?? 0;
        seen.set(s.place, n + 1);
        const value = theirs.named.get(s.place)?.[n];
        differs = value !== undefined ? value !== s.raw : theirs.loose.length > 0 && !theirs.all.has(s.raw);
      } else {
        const n = loose++;
        differs = theirs.loose.length === mine.loose.length ? theirs.loose[n] !== s.raw : !theirs.all.has(s.raw);
      }
      if (!differs) continue;
      out += r.text.slice(copied, s.at) + REDACTED_DIFFERS;
      copied = s.at + REDACTED.length;
    }
    return out + r.text.slice(copied);
  }
}

// ------------------------------------------------------------------ URL and form parameters

const ENCODED_REDACTED = encodeURIComponent(REDACTED);

function decoded(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** `a=1&token=x` and its redacted form, which has the same parameters in the same order. */
function writeParams(w: Writer, raw: string, red: string, kind: string): void {
  const rawParts = raw.split('&');
  const redParts = red.split('&');
  if (rawParts.length !== redParts.length) {
    w.part(kind, raw, red);
    return;
  }
  redParts.forEach((part, i) => {
    if (i) w.add('&');
    const eq = part.indexOf('=');
    if (eq === -1) {
      w.add(part);
      return;
    }
    const value = part.slice(eq + 1);
    const rawValue = rawParts[i].slice(eq + 1);
    const place = `${kind}${decoded(part.slice(0, eq))}`;
    w.add(part.slice(0, eq + 1));
    if (value.includes(ENCODED_REDACTED)) {
      // a GraphQL document or JSON in one parameter: redacted inside and encoded again
      const red = decoded(value);
      const values = hidden(decoded(rawValue), red);
      red.split(REDACTED).forEach((text, j) => {
        if (j) w.secret(place, values[j - 1]);
        w.add(encodeURIComponent(text));
      });
    } else w.part(place, rawValue, value);
  });
}

function splitUrl(url: string): { origin: string; path: string; query?: string; fragment?: string } {
  const hash = url.indexOf('#');
  const main = hash === -1 ? url : url.slice(0, hash);
  const q = main.indexOf('?');
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(main)?.[0] ?? '';
  return {
    origin,
    path: main.slice(origin.length, q === -1 ? undefined : q),
    ...(q !== -1 ? { query: main.slice(q + 1) } : {}),
    ...(hash !== -1 ? { fragment: url.slice(hash + 1) } : {}),
  };
}

function redactedUrl(url: string): Redacted {
  const w = new Writer();
  const raw = splitUrl(url);
  const red = splitUrl(redactUrl(url));
  w.part('user', raw.origin, red.origin);
  const segments = raw.path.split('/');
  red.path.split('/').forEach((s, i) => w.add(i ? '/' : '').part(`/${i}`, segments[i] ?? '', s));
  if (red.query !== undefined) writeParams(w.add('?'), raw.query ?? '', red.query, '?');
  if (red.fragment !== undefined) {
    w.add('#');
    if (raw.fragment?.includes('=')) writeParams(w, raw.fragment, red.fragment, '#');
    else w.part('#', raw.fragment ?? '', red.fragment);
  }
  return w;
}

// ------------------------------------------------------------------ headers

/** A header value that is one URL (Location, Referer): absolute, or relative with a query. */
const URL_VALUE = /^(?:[a-z][a-z0-9+.-]{0,30}:\/\/\S*|\.{0,2}\/[^\s?]*\?\S*)$/i;

function writeCookie(w: Writer, pair: string): void {
  const eq = pair.indexOf('=');
  const name = pair.slice(0, eq).trim();
  // without a name, or with a credential in its place, all of it is the value
  if (eq === -1 || redactSecretValues(name, true) !== name) w.secret('cookie ', pair);
  else w.add(`${name}=`).secret(`cookie ${name}`, pair.slice(eq + 1).trim());
}

/** One entry per header line, without the volatile headers. Cookies keep their names (and attributes) only. */
function redactedHeaders(headers: Headers | undefined, grpc: boolean): Redacted[] {
  const byName = new Map<string, string[]>();
  for (const [k, v] of ownHeaderEntries(headers)) {
    const name = k.toLowerCase();
    if (VOLATILE_HEADERS.has(name) || VOLATILE_PREFIX.test(name)) continue;
    const values = byName.get(name) ?? [];
    values.push(...(Array.isArray(v) ? v : [v]));
    byName.set(name, values);
  }
  const lines: Redacted[] = [];
  for (const [name, values] of byName) {
    if (name === 'cookie') {
      for (const v of values) {
        const w = new Writer().add('cookie: ');
        v.split(';').map((p) => p.trim()).filter(Boolean).forEach((p, i) => writeCookie(i ? w.add('; ') : w, p));
        lines.push(w);
      }
    } else if (name === 'set-cookie') {
      for (const v of values) {
        const pair = v.split(';')[0];
        const w = new Writer().add('set-cookie: ');
        writeCookie(w, pair);
        lines.push(w.add(cookieNames(name, v).slice(pair.split('=')[0].trim().length + 2))); // after "name=…"
      }
    } else {
      // a subprotocol list is one list over all its lines (redactHeaders)
      const raw = name === 'sec-websocket-protocol' ? [values.join(', ')] : values;
      const one: Headers = {};
      setOwn<string | string[]>(one, name, raw);
      const red = ownHeaderEntries((grpc ? redactGrpcMetadata : redactHeaders)(one))[0]?.[1] ?? [];
      (Array.isArray(red) ? red : [red]).forEach((r, i) => {
        const w = new Writer().add(`${name}: `);
        const value = raw[i] ?? '';
        lines.push(r !== REDACTED && URL_VALUE.test(value) ? w.append(redactedUrl(value), name) : w.part(name, value, r));
      });
    }
  }
  return lines;
}

// ------------------------------------------------------------------ bodies

/** The end of the JSON string that starts at `i`. */
function stringEnd(s: string, i: number): number {
  for (let j = i + 1; j < s.length; j++) {
    const c = s.charCodeAt(j);
    if (c === 34) return j + 1;
    if (c === 92) j++;
  }
  throw new SyntaxError('unterminated string');
}

/** The end of the JSON value that starts at `i` (no recursion). */
function valueEnd(s: string, i: number): number {
  let depth = 0;
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === '"') j = stringEnd(s, j);
    else if (c === '{' || c === '[') {
      depth++;
      j++;
    } else if (c === '}' || c === ']') {
      if (depth === 0) break;
      depth--;
      j++;
    } else if (depth === 0) {
      while (j < s.length && !' \t\r\n,:]}'.includes(s[j])) j++;
    } else {
      j++;
      continue;
    }
    if (depth === 0) break;
  }
  if (j === i || depth !== 0) throw new SyntaxError('value expected');
  return j;
}

/** A JSON value without the white space between its tokens; a string in one spelling. Numbers stay as written. */
function canonicalJson(text: string): string {
  if (text.startsWith('"')) return JSON.stringify(JSON.parse(text));
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const end = c === '"' ? stringEnd(text, i) : i + 1;
    if (!' \t\r\n'.includes(c)) out += text.slice(i, end);
    i = end;
  }
  return out;
}

/**
 * Walks a JSON text and its redacted form together: they are equal except that the value of a secret key is
 * `"[redacted]"` and strings may be redacted inside. Undefined when they are not JSON or don't match.
 */
function redactedJson(raw: string, red: string): Redacted | undefined {
  /** One step of a JSON path; `place` = the whole path, never long, made only when a secret is below it. */
  interface Step {
    up?: Step;
    key: string;
    place?: string;
  }
  const placeOf = (s: Step): string => (s.place ??= s.up ? shortPlace(placeOf(s.up) + s.key) : '$');
  const secrets: Secret[] = [];
  let i = 0;
  let j = 0;
  const fail = (): never => {
    throw new SyntaxError('no match');
  };
  const ws = () => {
    while (i < raw.length && ' \t\r\n'.includes(raw[i])) i++;
    while (j < red.length && ' \t\r\n'.includes(red[j])) j++;
  };
  const both = (c: string) => {
    if (raw[i] !== c || red[j] !== c) fail();
    i++;
    j++;
    ws();
  };
  const value = (step: Step, depth: number): void => {
    if (depth > MAX_JSON_DEPTH) fail();
    const open = red[j];
    if ((open === '{' || open === '[') && raw[i] === open) {
      const close = open === '{' ? '}' : ']';
      both(open);
      for (let n = 0; red[j] !== close; n++) {
        if (n) both(',');
        let key = `[${n}]`;
        if (open === '{') {
          const name = red.slice(j, stringEnd(red, j));
          if (!name.startsWith('"') || !raw.startsWith(name, i)) fail();
          i += name.length;
          j += name.length;
          ws();
          both(':');
          key = name.includes('\\') ? canonicalJson(name) : name;
        }
        value({ up: step, key }, depth + 1);
        ws();
      }
      both(close);
      return;
    }
    const rawEnd = valueEnd(raw, i);
    const redEnd = valueEnd(red, j);
    const r = raw.slice(i, rawEnd);
    const x = red.slice(j, redEnd);
    if (x.includes(REDACTED)) {
      const shown = JSON.parse(x) as string;
      const values = shown === REDACTED || !r.startsWith('"') ? [canonicalJson(r)] : hidden(JSON.parse(r) as string, shown);
      let at = x.indexOf(REDACTED);
      for (const v of values) {
        if (at === -1) fail();
        secrets.push({ at: j + at, raw: v, place: placeOf(step) });
        at = x.indexOf(REDACTED, at + 1);
      }
    } else if (r !== x) fail();
    i = rawEnd;
    j = redEnd;
  };
  try {
    ws();
    value({ key: '' }, 0);
    ws();
    if (i !== raw.length || j !== red.length) fail();
  } catch {
    return undefined;
  }
  return { text: red, secrets };
}

/** Text that is JSON or anything else. */
function redactedText(raw: string, red: string): Redacted {
  if (!red.includes(REDACTED)) return { text: red, secrets: [] };
  return (/^\s*[[{]/.test(red) ? redactedJson(raw, red) : undefined) ?? new Writer().part(undefined, raw, red);
}

/** A form-data body (`raw` as latin1) and what redactMultipart made of it, part by part. */
function redactedMultipart(raw: string, red: string, boundary: string): Redacted {
  const delimiter = `\n--${boundary}`;
  const rawParts = `\n${raw}`.split(delimiter);
  const w = new Writer();
  `\n${red}`.split(delimiter).forEach((part, i) => {
    if (i) w.add(delimiter);
    const rawPart = rawParts[i] ?? '';
    const split = part.indexOf('\r\n\r\n');
    if (!part.includes(REDACTED) || split === -1) {
      w.part(`part ${i}`, rawPart, part);
      return;
    }
    const rawSplit = /\r?\n\r?\n/.exec(rawPart);
    const head = rawSplit ? rawPart.slice(0, rawSplit.index) : rawPart;
    const body = rawSplit ? rawPart.slice(rawSplit.index + rawSplit[0].length) : '';
    const name = /;\s*name\s*=\s*("[^"]*"|[^;\s]*)/i.exec(head)?.[1] ?? '';
    w.part(`head ${name}`, head, part.slice(0, split)).add('\r\n\r\n');
    w.append(redactedText(Buffer.from(body, 'latin1').toString('utf8'), part.slice(split + 4)), `part ${name}`);
  });
  return { text: w.text.slice(1), secrets: w.secrets.map((s) => ({ ...s, at: s.at - 1 })) }; // without the first \n
}

interface BodyView {
  redacted?: Redacted;
  /** A binary body: nothing to mark. */
  lines?: string[];
  truncated: boolean;
}

function redactedBody(b: Body | undefined, headers: Headers | undefined): BodyView | undefined {
  if (!b || typeof b.text !== 'string' || !b.text) return undefined;
  const truncated = !!b.truncated;
  const red = redactBody(b, headers);
  if (red.encoding === 'base64') return { lines: bodyLines(b, headers), truncated };
  if (!red.text.includes(REDACTED)) return { redacted: { text: red.text, secrets: [] }, truncated };
  let contentType = '';
  for (const [k, v] of ownHeaderEntries(headers)) if (k.toLowerCase() === 'content-type' && !contentType) contentType = Array.isArray(v) ? (v[0] ?? '') : v;
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    const w = new Writer();
    writeParams(w, b.text, red.text, '');
    return { redacted: w, truncated };
  }
  const boundary = /multipart\/form-data/i.test(contentType) ? multipartBoundary(contentType) : undefined;
  if (boundary) return { redacted: redactedMultipart(Buffer.from(b.text, b.encoding).toString('latin1'), red.text, boundary), truncated };
  return { redacted: redactedText(b.text, red.text), truncated };
}

// ------------------------------------------------------------------ one exchange

interface Side {
  e: Exchange;
  places: Places;
  url: Redacted;
  requestHeaders: Redacted[];
  responseHeaders: Redacted[];
  requestBody?: BodyView;
  responseBody?: BodyView;
  error?: Redacted;
  /** The frames whose text `frameLines` shows, in order; compared with the other side's by direction and number. */
  frames: { section: string; raw: string; redacted: Redacted }[];
}

function sideOf(e: Exchange): Side {
  const places = new Places();
  const tunnel = e.kind === 'tunnel'; // CONTRACTS §14.2: nothing inside was seen
  const grpc = e.kind === 'grpc';
  const error = typeof e.error === 'string' && e.error ? e.error.slice(0, MAX_ERROR_CHARS) : undefined;
  const side: Side = {
    e,
    places,
    url: redactedUrl(String(e.url ?? '')),
    requestHeaders: tunnel ? [] : redactedHeaders(e.requestHeaders, grpc),
    responseHeaders: tunnel ? [] : redactedHeaders(e.responseHeaders, grpc),
    requestBody: tunnel ? undefined : redactedBody(e.requestBody, e.requestHeaders),
    responseBody: tunnel ? undefined : redactedBody(e.responseBody, e.responseHeaders),
    error: error ? redactedText(error, redactText(error)) : undefined,
    frames: [],
  };
  const sent = { send: 0, receive: 0 };
  for (const f of framesOf(e)) {
    const n = sent[f.dir === 'send' ? 'send' : 'receive']++;
    if (typeof f.text !== 'string' || !f.text || f.base64 !== undefined || f.kind === 'binary') continue;
    const frame = { section: `frame ${f.dir} ${n}`, raw: f.text, redacted: redactedText(f.text, redactFrameText(f.text)) };
    side.frames.push(frame);
    places.add(frame.section, frame.redacted);
  }
  places.add('url', side.url);
  for (const h of side.requestHeaders) places.add('request headers', h);
  for (const h of side.responseHeaders) places.add('response headers', h);
  places.add('request body', side.requestBody?.redacted);
  places.add('response body', side.responseBody?.redacted);
  places.add('error', side.error);
  return side;
}

const framesOf = (e: Exchange): Frame[] => (Array.isArray(e.frames) ? e.frames.filter((f) => f && typeof f === 'object') : []);

function stateNote(e: Exchange): string {
  switch (e.state) {
    case 'completed':
      return '';
    case 'paused-request':
    case 'paused-response':
      return ' (paused at a breakpoint)';
    case 'pending':
      return ' (pending)';
    default:
      return ` (${String(e.state)})`;
  }
}

function textOf(side: Side, other: Side, marks: boolean): string {
  const { e } = side;
  const places = { mark: (section: string, r: Redacted, of: Places, seen?: Map<string, number>) => (marks ? side.places.mark(section, r, of, seen) : r.text) };
  const indent = (l: string) => (l ? `    ${l}` : '');
  const headers = (section: string, lines: Redacted[]) => {
    const seen = new Map<string, number>(); // one count over all lines of a header
    return lines.map((h) => places.mark(section, h, other.places, seen)).sort(byKey).map(indent);
  };
  const body = (section: string, b: BodyView | undefined) => {
    if (!b) return [];
    const lines = b.redacted ? textLines(places.mark(section, b.redacted, other.places), b.truncated) : (b.lines ?? []);
    return lines.length ? ['', ...lines.map(indent)] : [];
  };

  const out = [`${String(e.method ?? '').toUpperCase()} ${places.mark('url', side.url, other.places)}`];
  out.push(...headers('request headers', side.requestHeaders), ...body('request body', side.requestBody));
  const code = e.kind === 'grpc' ? e.grpc?.statusCode : undefined;
  out.push(`→ ${e.status ?? 'no status'}${stateNote(e)}${code !== undefined ? `, gRPC ${code} ${grpcCodeName(code) ?? ''}`.trimEnd() : ''}`);
  if (side.error) out.push(indent(`error: ${places.mark('error', side.error, other.places)}`));
  out.push(...headers('response headers', side.responseHeaders), ...body('response body', side.responseBody));
  if (e.kind === 'tunnel') {
    const bytes = e.tunnelBytes ? `: ${e.tunnelBytes.sent} bytes sent, ${e.tunnelBytes.received} received` : '';
    out.push(indent(`tunnel, not decrypted (no headers or bodies)${bytes}`));
  } else if (e.kind) {
    let next = 0;
    const redact = (text: string) => {
      const f = side.frames[next++];
      return f && f.raw === text ? places.mark(f.section, f.redacted, other.places) : redactFrameText(text);
    };
    out.push('', ...frameLines({ ...e, frames: framesOf(e) }, redact).map(indent));
  }
  return `${out.join('\n')}\n`;
}

/** Both exchanges as normalised, redacted text for the editor's diff: `a` left, `b` right. `marks: false` = never `differs`. */
export function exchangeDiffTexts(a: Exchange, b: Exchange, { marks = true }: { marks?: boolean } = {}): { left: string; right: string } {
  const x = sideOf(a);
  const y = sideOf(b);
  return { left: textOf(x, y, marks), right: textOf(y, x, marks) };
}
