/**
 * CONTRACTS §25.2: what a body can be shown as (image, SVG, PDF, multipart parts). Pure; only called for the exchange
 * whose details are open. Every byte comes from traffic: the type is sniffed, and nothing here throws on a bad body.
 */
import { cleanName, MULTIPART_LIMITS, parseMultipart, sniffType, type MultipartPart } from '@flutter-intercept/proxy/multipart';
import type { Body } from './protocol';
import { checkSvg, checkSvgBytes, SVG_MAX_COPIES } from './svg';
import { bodyByteLength, headerValue, splitUrl, type Headers } from './util';

export const SVG_MAX_BYTES = 2 * 1024 * 1024;
/** Text of a multipart part is shown up to this size. */
export const PART_TEXT_MAX_BYTES = 64 * 1024;
/** Parts listed before "Show all". */
export const PARTS_SHOWN = 100;

export type SniffedType = NonNullable<ReturnType<typeof sniffType>>;

/** CONTRACTS §25.3: the types the host opens; everything else can only be saved. */
const OPENABLE: ReadonlySet<SniffedType> = new Set(['png', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'pdf']);
export const canOpen = (type: SniffedType | undefined): type is SniffedType => !!type && OPENABLE.has(type);

export const TYPE_NAME: Record<SniffedType, string> = {
  png: 'PNG image', jpeg: 'JPEG image', gif: 'GIF image', webp: 'WebP image', bmp: 'BMP image', ico: 'icon', avif: 'AVIF image', pdf: 'PDF document',
};
const IMAGE_MIME: Record<Exclude<SniffedType, 'pdf'>, string> = {
  png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
};
/** Declared types drawn as an image when the first bytes are not a known type. */
const DECLARED_IMAGE = /^image\/(png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|avif)$/;
const SVG_MIME = 'image/svg+xml';

export const mimeOf = (contentType: string | undefined): string => (contentType ?? '').split(';', 1)[0].trim().toLowerCase();

// ---------------------------------------------------------------- bytes

/** The body's bytes; undefined when its base64 is damaged. */
export function bodyBytes(body: Pick<Body, 'text' | 'encoding'>): Uint8Array | undefined {
  if (body.encoding !== 'base64') return new TextEncoder().encode(body.text);
  try {
    const bin = atob(body.text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** The signature is in the first bytes: the rest of the body is not decoded for it. */
const HEAD_CHARS = 1024;
export function sniffBody(body: Pick<Body, 'text' | 'encoding'>): SniffedType | undefined {
  const head = bodyBytes({ text: body.text.slice(0, HEAD_CHARS), encoding: body.encoding });
  return head && sniffType(head);
}

// ---------------------------------------------------------------- whole bodies

export interface BodyPreviewKind {
  kind: 'image' | 'svg' | 'pdf' | 'multipart';
  /** What the first bytes say it is. */
  type?: SniffedType;
  /** kind `image`: the type of the data URL. */
  mime?: string;
  /** Why it can't be shown, in words. */
  blocked?: string;
}

const CUT = 'No preview: the body was cut at 5 MB.';

/** How the body can be previewed; undefined = as text or as "binary" only. */
export function previewOf(body: Body | undefined, contentType: string | undefined): BodyPreviewKind | undefined {
  if (!body?.text) return undefined;
  const mime = mimeOf(contentType);
  const type = sniffBody(body);
  // Text that only starts like an image file ("GIF89a …") stays text unless it is declared as one.
  const image = type && type !== 'pdf' && (body.encoding === 'base64' || mime.startsWith('image/')) ? type : undefined;
  let found: BodyPreviewKind | undefined;
  if (type === 'pdf') found = { kind: 'pdf', type };
  else if (image) found = { kind: 'image', type: image, mime: IMAGE_MIME[image] };
  else if (mime === SVG_MIME) found = { kind: 'svg' };
  else if (mime.startsWith('multipart/')) found = { kind: 'multipart' };
  else if (body.encoding === 'base64' && DECLARED_IMAGE.test(mime)) found = { kind: 'image', mime };
  if (!found) return undefined;
  if (body.truncated) return { ...found, blocked: CUT };
  const blocked = found.kind === 'svg' ? svgBlocked(body) : found.type && tooManyPixels(bodyBytes({ text: body.text.slice(0, 64), encoding: body.encoding }));
  return blocked ? { ...found, blocked } : found;
}

const SVG_TOO_LARGE = 'No preview: SVG images are drawn up to 2 MB.';

function svgBlocked(body: Body): string | undefined {
  if (bodyByteLength(body)! > SVG_MAX_BYTES) return SVG_TOO_LARGE;
  if (body.encoding !== 'base64') return checkSvg(body.text).problem;
  const bytes = bodyBytes(body);
  return bytes ? checkSvgBytes(bytes).problem : undefined; // damaged base64 draws nothing
}

/** A picture of one colour is a few kB in a file and four bytes per pixel in memory. */
export const MAX_PIXELS = 100_000_000;

/** From the first bytes; 0 × 0 for a JPEG, BMP, icon or AVIF (their size is further in, or they don't shrink that far). */
function pixelSize(head: Uint8Array): [number, number] {
  const at = new DataView(head.buffer, head.byteOffset, head.byteLength);
  switch (sniffType(head)) {
    case 'png': return [at.getUint32(16), at.getUint32(20)];
    case 'gif': return [at.getUint16(6, true), at.getUint16(8, true)];
    case 'webp': {
      if (head.length < 32) return [0, 0];
      const chunk = at.getUint32(12);
      if (chunk === 0x56503858 /* VP8X */) return [(at.getUint32(24, true) & 0xffffff) + 1, (at.getUint32(26, true) >>> 8) + 1];
      if (chunk !== 0x5650384c /* VP8L */) return [at.getUint16(26, true) & 0x3fff, at.getUint16(28, true) & 0x3fff];
      const bits = at.getUint32(21, true);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    default: return [0, 0];
  }
}

function tooManyPixels(head: Uint8Array | undefined): string | undefined {
  if (!head || head.length < 24) return undefined;
  const [w, h] = pixelSize(head);
  if (w * h <= MAX_PIXELS) return undefined;
  return `No preview: the image is very large (${w.toLocaleString('en-US')} × ${h.toLocaleString('en-US')} px).`;
}

/** The only way an SVG is drawn: as an <img>, where scripts and external references don't run. */
export const svgSrc = (body: Pick<Body, 'text' | 'encoding'>): string =>
  `data:${SVG_MIME};base64,${body.encoding === 'base64' ? body.text : toBase64(new TextEncoder().encode(body.text))}`;

export const imageSrc = (mime: string, base64: string): string => `data:${mime};base64,${base64}`;

/** The last path segment without anything that looks like a folder. */
const baseName = (name: string): string => name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1).trim();

/** The `filename` of a Content-Disposition value, by the rules the parts are read with. */
function dispositionName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  // eslint-disable-next-line no-control-regex
  const part = `--x\r\ncontent-disposition: ${value.replace(/[\x00-\x1f]/g, ' ')}\r\n\r\n\r\n--x--`;
  // Header text is one character per byte (a raw UTF-8 name arrives that way too).
  const bytes = /[^\x00-\xff]/.test(part) ? new TextEncoder().encode(part) : Uint8Array.from(part, (c) => c.charCodeAt(0));
  return parseMultipart(bytes, 'multipart/mixed; boundary=x').parts[0]?.filename;
}

/** A name for a body on screen (the host makes its own, safe one when it saves). */
export function bodyName(url: string | undefined, headers: Headers | undefined, fallback: string): string {
  const named = baseName(dispositionName(headerValue(headers, 'content-disposition')) ?? '');
  if (named) return named;
  let last = baseName(splitUrl(url ?? '').path.split(/[?#]/, 1)[0]);
  try { last = decodeURIComponent(last); } catch { /* keep it as sent */ }
  return cleanName(baseName(last)) || fallback;
}

// ---------------------------------------------------------------- multipart

/** `MultipartResult.problem` in words. */
export function multipartProblem(problem: string, shown: number): string {
  switch (problem) {
    case 'no-boundary': return 'The content type has no usable boundary, so the parts can\'t be told apart.';
    case 'too-large': return `Too large to read its parts (at most ${MULTIPART_LIMITS.bytes / (1024 * 1024)} MB).`;
    case 'too-many-parts': return `Only the first ${shown.toLocaleString('en-US')} parts are read.`;
    default: return shown ? 'Not a complete multipart body: this is what could be read.' : 'Not a valid multipart body.';
  }
}

export type PartView =
  | { kind: 'empty' }
  /** `note` = why the picture isn't drawn. */
  | { kind: 'text'; text: string; note?: string }
  | { kind: 'long-text' }
  | { kind: 'image'; type?: SniffedType; src: string }
  | { kind: 'svg'; src: string; text?: string }
  | { kind: 'file'; type?: SniffedType; note?: string };

const TEXT_TYPE = /^text\/|^application\/(?:[\w.-]+\+)?(?:json|xml)$|^application\/x-www-form-urlencoded$/;

/** Control characters other than tab, line breaks and form feed. */
function hasControls(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === 0x7f || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0c && c !== 0x0d)) return true;
  }
  return false;
}

/** UTF-8 text; undefined = not text. */
function textOf(bytes: Uint8Array): string | undefined {
  if (hasControls(bytes)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** What the SVG parts of one body may still add up to: a thousand harmless ones are as slow as one that isn't. */
export interface SvgBudget { copies: number }
export const svgBudget = (): SvgBudget => ({ copies: SVG_MAX_COPIES });

/** How one part is shown. `body` = the whole body the part's range points into. */
export function partView(body: Uint8Array, part: Pick<MultipartPart, 'start' | 'end' | 'contentType'>, budget: SvgBudget = svgBudget()): PartView {
  const bytes = body.subarray(part.start, part.end);
  if (!bytes.length) return { kind: 'empty' };
  const type = sniffType(bytes);
  if (type === 'pdf') return { kind: 'file', type };
  // Text that only starts like an image file stays text.
  if (type && (part.contentType?.startsWith('image/') || hasControls(bytes.subarray(0, 512)))) {
    const note = tooManyPixels(bytes.subarray(0, 48));
    return note ? { kind: 'file', type, note } : { kind: 'image', type, src: imageSrc(IMAGE_MIME[type], toBase64(bytes)) };
  }
  const short = bytes.length <= PART_TEXT_MAX_BYTES ? textOf(bytes) : undefined;
  if (part.contentType === SVG_MIME) {
    if (bytes.length > SVG_MAX_BYTES) return { kind: 'file', note: SVG_TOO_LARGE };
    const check = checkSvgBytes(bytes);
    const note = check.problem ?? (check.copies > budget.copies ? 'No preview: the SVG images of this body repeat too much to be drawn at once.' : undefined);
    if (note) return short === undefined ? { kind: 'file', note } : { kind: 'text', text: short, note };
    budget.copies -= check.copies;
    return { kind: 'svg', src: imageSrc(SVG_MIME, toBase64(bytes)), text: short };
  }
  if (short !== undefined) return { kind: 'text', text: short };
  if (bytes.length > PART_TEXT_MAX_BYTES && (part.contentType === undefined || TEXT_TYPE.test(part.contentType))) return { kind: 'long-text' };
  if (part.contentType && DECLARED_IMAGE.test(part.contentType)) return { kind: 'image', src: imageSrc(part.contentType, toBase64(bytes)) };
  return { kind: 'file' };
}
