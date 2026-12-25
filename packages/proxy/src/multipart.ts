// CONTRACTS §25.2: the multipart parser and the type sniffer shared by the webview (preview) and the extension host (save
// / open), so a part's index means the same bytes on both sides (`@flutter-intercept/proxy/multipart`). Bundled into a
// browser: Uint8Array, TextDecoder and plain JS only, no imports. Never throws; every byte is read a fixed number of
// times whatever the body holds (no RegExp over the body).

export const MULTIPART_LIMITS = { bytes: 5 * 1024 * 1024, parts: 1000, headerBytes: 16 * 1024, headers: 100 };

export interface MultipartPart {
  /** Position in the body, 0-based (always the position in `parts` too). */
  index: number;
  name?: string;
  /** Control and bidi-override characters removed; may hold path separators: never use it as a path as it is. */
  filename?: string;
  /** Lower case, without parameters. */
  contentType?: string;
  headers: [string, string][];
  /** The content's byte range in the body (`end` exclusive). */
  start: number;
  end: number;
}

export interface MultipartResult {
  /** What could be read, also next to a `problem`. */
  parts: MultipartPart[];
  /** 'no-boundary' | 'malformed' | 'too-large' | 'too-many-parts' */
  problem?: string;
}

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;
const DASH = 0x2d;

/** RFC 2046: a boundary has at most 70 characters. */
const MAX_BOUNDARY = 70;

/** C0 / C1 controls, soft hyphen, line separators, bidi controls and characters without a width that no script needs. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
/** Blank wherever they stand alone: spaces, fillers, joiners (which Persian and emoji need between letters), selectors. */
const BLANK = /^(?:[\s\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200c\u200d\u2800\u3164\ufe00-\ufe0f\uffa0]|[\u{e0000}-\u{e0fff}])*$/u;

/** A name from the traffic as it may stand on screen; '' when nothing of it could be seen. */
export function cleanName(name: string): string {
  const s = name.replace(UNSAFE, '');
  return BLANK.test(s) ? '' : s;
}

/**
 * The parameters of a header value (`type; a=b; c="d"`), names in lower case, the first one of a name wins. In a quoted
 * value only `\"` and `\\` are escapes: browsers and Dart send a file name's own backslashes as they are.
 */
function headerParams(value: string): Map<string, { value: string; quoted: boolean }> {
  const out = new Map<string, { value: string; quoted: boolean }>();
  let p = value.indexOf(';');
  while (p !== -1 && p < value.length) {
    p++; // at a ';'
    let q = p;
    while (q < value.length && value[q] !== '=' && value[q] !== ';') q++;
    const name = value.slice(p, q).trim().toLowerCase();
    if (value[q] !== '=') {
      p = q; // no value
      continue;
    }
    q++;
    while (value[q] === ' ' || value[q] === '\t') q++;
    let text = '';
    const quoted = value[q] === '"';
    if (quoted) {
      let from = ++q;
      while (q < value.length && value[q] !== '"') {
        if (value[q] === '\\' && (value[q + 1] === '"' || value[q + 1] === '\\')) {
          text += value.slice(from, q);
          from = ++q; // the escaped character itself
        }
        q++;
      }
      text += value.slice(from, q);
    }
    const next = value.indexOf(';', q);
    if (!quoted) text = value.slice(q, next === -1 ? value.length : next).trim();
    if (name && !out.has(name)) out.set(name, { value: text, quoted });
    p = next;
  }
  return out;
}

/** The boundary of a `multipart/*` content-type; undefined for any other type and for one that can't be a boundary. */
export function multipartBoundary(contentType: string | undefined): string | undefined {
  if (typeof contentType !== 'string' || !/^\s*multipart\//i.test(contentType)) return undefined;
  const b = headerParams(contentType).get('boundary');
  if (!b || !b.value || b.value.length > MAX_BOUNDARY) return undefined;
  for (let i = 0; i < b.value.length; i++) {
    const c = b.value.charCodeAt(i);
    // Header text is one character per byte; spaces and quotes only make sense inside a quoted value.
    if (c < SPACE || c === 0x7f || c > 0xff || (!b.quoted && (c === SPACE || c === 0x22))) return undefined;
  }
  return b.value;
}

interface Delimiter {
  /** The line break before it (its LF), or -1 at the start of the body. */
  lf: number;
  /** The first byte after the delimiter line. */
  next: number;
  /** `--boundary--` */
  close: boolean;
}

/**
 * The delimiter line at `at` (the start of a line): `--boundary`, `--` for the last one, padding, a line break or the end
 * of the body. A longer line (`--boundaryX`: a boundary this one is a prefix of) is content.
 */
function delimiterAt(body: Uint8Array, delim: Uint8Array, at: number): Delimiter | undefined {
  for (let i = 0; i < delim.length; i++) if (body[at + i] !== delim[i]) return undefined;
  let p = at + delim.length;
  const close = body[p] === DASH && body[p + 1] === DASH;
  if (close) p += 2;
  while (body[p] === SPACE || body[p] === TAB) p++;
  if (body[p] === CR) p++;
  if (p < body.length && body[p] !== LF) return undefined;
  return { lf: at - 1, next: Math.min(p + 1, body.length), close };
}

/** The first delimiter line whose line break is at `from` or later. */
function nextDelimiter(body: Uint8Array, delim: Uint8Array, from: number): Delimiter | undefined {
  for (let i = from; i < body.length; i++) {
    if (body[i] !== LF || body[i + 1] !== DASH) continue;
    const d = delimiterAt(body, delim, i + 1);
    if (d) return d;
  }
  return undefined;
}

/** The blank line that ends the headers starting at `from`; undefined without one in the part or in headerBytes. */
function blankLine(body: Uint8Array, delim: Uint8Array, from: number): { at: number; next: number } | undefined {
  let line = from;
  while (line < body.length && line - from <= MULTIPART_LIMITS.headerBytes) {
    if (body[line] === LF) return { at: line, next: line + 1 };
    if (body[line] === CR && body[line + 1] === LF) return { at: line, next: line + 2 };
    if (delimiterAt(body, delim, line)) return undefined;
    const lf = body.indexOf(LF, line);
    if (lf === -1) return undefined;
    line = lf + 1;
  }
  return undefined;
}

/** UTF-8 when it is valid, else one character per byte. */
function headerText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return String.fromCharCode(...bytes); // at most headerBytes of them
  }
}

/** Header lines, folded ones joined; `ok` is false when a line is not a header, or past `MULTIPART_LIMITS.headers` (left out). */
function readHeaders(text: string): { headers: [string, string][]; ok: boolean } {
  const headers: [string, string][] = [];
  let ok = true;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line) continue;
    const folded = line[0] === ' ' || line[0] === '\t';
    if (folded && headers.length) {
      headers[headers.length - 1][1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    const name = colon > 0 ? line.slice(0, colon).trim() : '';
    if (headers.length >= MULTIPART_LIMITS.headers) return { headers, ok: false };
    if (name) headers.push([name, line.slice(colon + 1).trim()]);
    else ok = false;
  }
  return { headers, ok };
}

/** RFC 5987 `UTF-8'lang'percent-encoded`; undefined for another charset or a bad escape. */
function extValue(v: string): string | undefined {
  const charset = v.indexOf("'");
  const lang = charset === -1 ? -1 : v.indexOf("'", charset + 1);
  if (lang === -1 || v.slice(0, charset).trim().toLowerCase() !== 'utf-8') return undefined;
  try {
    return decodeURIComponent(v.slice(lang + 1));
  } catch {
    return undefined;
  }
}

/** name, filename and contentType from the part's headers (the first header of a name counts). */
function describePart(headers: [string, string][]): Pick<MultipartPart, 'name' | 'filename' | 'contentType'> {
  const first = (name: string) => headers.find(([n]) => n.toLowerCase() === name)?.[1];
  const params = headerParams(first('content-disposition') ?? '');
  const name = params.get('name')?.value;
  const ext = params.get('filename*')?.value;
  const filename = (ext === undefined ? undefined : extValue(ext)) ?? params.get('filename')?.value;
  const contentType = cleanName((first('content-type') ?? '').split(';', 1)[0]).trim().toLowerCase();
  return {
    ...(name !== undefined ? { name: cleanName(name) } : {}),
    ...(filename !== undefined ? { filename: cleanName(filename) } : {}),
    ...(contentType ? { contentType } : {}),
  };
}

/**
 * The parts of a multipart body, with the byte range of each content. Lenient where the bytes are clear: LF line breaks,
 * preamble, epilogue, padding. 'malformed' still gives what could be read: without a final delimiter the last part runs
 * to the end of the body, and a part whose headers don't end has no headers and is all content. 'too-many-parts' gives
 * the first `MULTIPART_LIMITS.parts`; 'no-boundary' and 'too-large' none.
 */
export function parseMultipart(body: Uint8Array, contentType: string | undefined): MultipartResult {
  const boundary = multipartBoundary(contentType);
  if (!boundary) return { parts: [], problem: 'no-boundary' };
  if (!ArrayBuffer.isView(body) || !body.length) return { parts: [], problem: 'malformed' };
  if (body.length > MULTIPART_LIMITS.bytes) return { parts: [], problem: 'too-large' };

  const delim = Uint8Array.from(`--${boundary}`, (c) => c.charCodeAt(0));
  let d = delimiterAt(body, delim, 0) ?? nextDelimiter(body, delim, 0);
  if (!d) return { parts: [], problem: 'malformed' };

  const parts: MultipartPart[] = [];
  let ok = true;
  while (!d.close) {
    if (d.next >= body.length) {
      ok = false; // ends right after a delimiter line
      break;
    }
    if (parts.length >= MULTIPART_LIMITS.parts) return { parts, problem: 'too-many-parts' };
    const blank = blankLine(body, delim, d.next);
    const read = blank ? readHeaders(headerText(body.subarray(d.next, blank.at))) : { headers: [], ok: false };
    if (!read.ok) ok = false;
    const start: number = blank ? blank.next : d.next;
    // From the line break before `start`: a part without content may leave out its own (RFC 2046 §5.1.1).
    const next = nextDelimiter(body, delim, start - 1);
    let end = next ? next.lf : body.length;
    if (next && end > start && body[end - 1] === CR) end--;
    if (end < start) end = start;
    parts.push({ index: parts.length, ...describePart(read.headers), headers: read.headers, start, end });
    if (!next) {
      ok = false; // no final delimiter
      break;
    }
    d = next;
  }
  return ok ? { parts } : { parts, problem: 'malformed' };
}

// ---------------------------------------------------------------- sniffing

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
/** Sizes of the BMP info header in use: 'BM' alone also starts plain text. */
const BMP_HEADERS = [12, 16, 40, 52, 56, 64, 108, 124];
/** An `ftyp` box is read at most this far. */
const MAX_FTYP = 256;

const startsWith = (b: Uint8Array, sig: number[]): boolean => sig.every((v, i) => b[i] === v);

function asciiAt(b: Uint8Array, at: number, text: string): boolean {
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

const u16le = (b: Uint8Array, at: number): number => b[at] + b[at + 1] * 0x100;
const u32le = (b: Uint8Array, at: number): number => u16le(b, at) + u16le(b, at + 2) * 0x10000;
const u32be = (b: Uint8Array, at: number): number => b[at] * 0x1000000 + b[at + 1] * 0x10000 + b[at + 2] * 0x100 + b[at + 3];

/** One icon at least, and the first one's data after the directory (`00 00 01 00` alone is too common). */
function isIco(b: Uint8Array): boolean {
  if (b.length < 22 || !startsWith(b, [0, 0, 1, 0])) return false;
  const count = u16le(b, 4);
  return count > 0 && u32le(b, 18) >= 6 + 16 * count;
}

/** An ISO media file whose major or a compatible brand is AVIF. */
function isAvif(b: Uint8Array): boolean {
  if (!asciiAt(b, 4, 'ftyp')) return false;
  const brand = (at: number) => asciiAt(b, at, 'avif') || asciiAt(b, at, 'avis');
  if (brand(8)) return true;
  const end = Math.min(u32be(b, 0), b.length, MAX_FTYP);
  for (let at = 16; at + 4 <= end; at += 4) if (brand(at)) return true;
  return false;
}

/** What the first bytes are; undefined = not a known type. Never trusts the declared type. */
export function sniffType(bytes: Uint8Array): 'png' | 'jpeg' | 'gif' | 'webp' | 'bmp' | 'ico' | 'avif' | 'pdf' | undefined {
  if (!bytes || !(bytes.length > 0)) return undefined;
  if (startsWith(bytes, PNG)) return 'png';
  if (startsWith(bytes, JPEG)) return 'jpeg';
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'gif';
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'webp';
  if (asciiAt(bytes, 0, '%PDF-')) return 'pdf';
  if (asciiAt(bytes, 0, 'BM') && bytes.length >= 18 && BMP_HEADERS.includes(u32le(bytes, 14))) return 'bmp';
  if (isIco(bytes)) return 'ico';
  if (isAvif(bytes)) return 'avif';
  return undefined;
}
