/**
 * Checked readers for a file the user opens (CONTRACTS §26.7, §26.14): everything in it is untrusted. Each reader takes
 * `unknown` and gives a value of the exact type or nothing; none of them throws, and none puts file content in a text.
 */
import { isUtf8 } from 'buffer';
import type { Body, Exchange } from '@flutter-intercept/proxy';

export type HeaderMap = Record<string, string | string[]>;

/** What a body is cut at, as in live traffic (packages/proxy/src/body.ts `BODY_CAP_BYTES`). */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_HEADERS = 500;
const MAX_HEADER_VALUE_CHARS = 64 * 1024;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const objOf = (v: unknown): Obj => (isObj(v) ? v : {});
export const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A string of at most `max` characters; a longer one is no value (it isn't what the field is for). */
export function textOf(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.length <= max ? v : undefined;
}

/** A finite number ≥ 0. HAR writes -1 for "unknown". */
export function amountOf(v: unknown, max = 1e12): number | undefined {
  return typeof v === 'number' && v >= 0 && v <= max ? v : undefined;
}

export function countOf(v: unknown): number | undefined {
  return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined;
}

/** One line to show, without control characters. */
export function lineOf(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  // sliced first: the rest of a huge string isn't worth reading
  const t = v.slice(0, max * 2).replace(/[\0-\x1f\x7f]+/g, ' ').trim();
  return t ? t.slice(0, max) : undefined;
}

const MAX_SCREEN_CHARS = 200;
/** C0, DEL, C1, line separators and bidi controls. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * A screen name (CONTRACTS §26.5) as the proxy's `cleanScreen` lets it in (packages/proxy/src/trace.ts): cut at the first `?` or
 * `#`, where tokens travel. Kept here because the package only exports that file with the whole proxy; a test compares the two.
 */
export function screenOf(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const args = v.search(/[?#]/);
  let s = (args < 0 ? v : v.slice(0, args)).replace(UNPRINTABLE, '').trim();
  if (s.length > MAX_SCREEN_CHARS) {
    const last = s.charCodeAt(MAX_SCREEN_CHARS - 1);
    s = s.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_SCREEN_CHARS - 1 : MAX_SCREEN_CHARS); // never half a character
  }
  return s ? Buffer.from(s, 'utf8').toString('utf8') : undefined; // a copy: a slice keeps the whole text alive
}

/**
 * HAR's `[{name, value}]` as live exchanges hold headers: lower-case names, a repeated one as a list in file order.
 * HTTP/2 pseudo headers (`:path`) say what method and URL already say and are no headers to resend; names of an object's
 * prototype are left out. Older Chrome joins several cookies with a line break.
 */
export function headersOf(list: unknown): HeaderMap {
  const byName = new Map<string, string[]>();
  let n = 0;
  for (const item of listOf(list)) {
    if (n >= MAX_HEADERS) break;
    if (!isObj(item) || typeof item.name !== 'string') continue;
    const name = item.name.length <= 260 ? item.name.trim().toLowerCase() : '';
    if (!TOKEN.test(name) || PROTOTYPE_KEYS.has(name)) continue;
    const raw = typeof item.value === 'number' ? String(item.value) : item.value;
    if (typeof raw !== 'string') continue;
    const capped = raw.length > MAX_HEADER_VALUE_CHARS ? raw.slice(0, MAX_HEADER_VALUE_CHARS) : raw;
    const values = name === 'set-cookie' ? capped.split('\n') : [capped];
    for (const v of values) {
      if (n >= MAX_HEADERS) break;
      const clean = /[\r\n\0]/.test(v) ? v.replace(/[\r\n\0]+/g, ' ').trim() : v;
      const known = byName.get(name);
      if (known) known.push(clean);
      else byName.set(name, [clean]);
      n++;
    }
  }
  const out: HeaderMap = {};
  for (const [k, v] of byName) out[k] = v.length === 1 ? v[0] : v;
  return out;
}

export function headerOf(h: HeaderMap, name: string): string | undefined {
  const v = Object.prototype.hasOwnProperty.call(h, name) ? h[name] : undefined;
  return Array.isArray(v) ? v[0] : v;
}

/** The bytes `t` stands for if it is base64 without line breaks. */
function base64Length(t: string): number {
  return (t.length / 4) * 3 - (t.endsWith('==') ? 2 : t.endsWith('=') ? 1 : 0);
}

/**
 * The bytes of a base64 text (line breaks allowed), or undefined when it isn't one. Node skips what doesn't belong there,
 * so the length tells; no regex, these texts can have 100 MB.
 */
export function base64Bytes(text: string): Buffer | undefined {
  const t = /\s/.test(text) ? text.replace(/\s+/g, '') : text;
  if (t.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(t, 'base64');
  return bytes.length === base64Length(t) ? bytes : undefined;
}

/** `buf` up to `max` bytes as text, or undefined when it isn't UTF-8. A character split by the cut is left out. */
export function utf8Prefix(buf: Buffer, max: number): string | undefined {
  if (buf.length <= max) return isUtf8(buf) ? buf.toString('utf8') : undefined;
  for (let end = max; end > max - 4 && end > 0; end--) {
    const part = buf.subarray(0, end);
    if (isUtf8(part)) return part.toString('utf8');
  }
  return undefined;
}

/** A body as live exchanges hold it: text when the bytes are UTF-8, else base64; at most 5 MB. */
export function bodyOfBytes(bytes: Buffer, truncated = false): Body {
  const t = utf8Prefix(bytes, MAX_BODY_BYTES);
  const body: Body = t !== undefined ? { text: t, encoding: 'utf8' } : { text: bytes.subarray(0, MAX_BODY_BYTES).toString('base64'), encoding: 'base64' };
  return truncated || bytes.length > MAX_BODY_BYTES ? { ...body, truncated: true } : body;
}

/** The same for text. A cut one goes through a buffer, so it doesn't keep the whole original in memory. */
export function bodyOfText(text: string, truncated = false): Body {
  // a UTF-16 unit is at most 3 bytes
  if (text.length * 3 > MAX_BODY_BYTES && Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    return { text: utf8Prefix(Buffer.from(text.slice(0, MAX_BODY_BYTES), 'utf8'), MAX_BODY_BYTES) ?? '', encoding: 'utf8', truncated: true };
  }
  return truncated ? { text, encoding: 'utf8', truncated: true } : { text, encoding: 'utf8' };
}

const HTTP_URL = /^(?:https?|wss?):\/\/[^/?#\\]/i;

/** An absolute http(s) / ws(s) URL as the file has it; one with spaces or control characters is written properly. */
export function urlOf(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' || v.length > max || !HTTP_URL.test(v)) return undefined;
  try {
    const u = new URL(v);
    return /[\0-\x20\x7f]/.test(v) ? u.href : v;
  } catch {
    return undefined;
  }
}

/** Oldest first, and the ids of this file: `open-<fileId>-<n>`, from 1. */
export function numbered(exchanges: Exchange[], fileId: string): Exchange[] {
  exchanges.sort((a, b) => a.startedAt - b.startedAt);
  exchanges.forEach((e, i) => (e.id = exchangeId(fileId, i)));
  return exchanges;
}

export const exchangeId = (fileId: string, index: number): string => `open-${fileId}-${index + 1}`;

/** The name shown for a file: its last path segment, one line. */
export function fileName(name: string, fallback: string): string {
  const base = typeof name === 'string' ? (name.slice(-1000).split(/[\\/]/).pop() ?? '') : '';
  return lineOf(base, 200) ?? fallback;
}

/** "1 request has", "1,200 requests have". */
export const amount = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
