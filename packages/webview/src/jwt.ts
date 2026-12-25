/**
 * CONTRACTS §25.2: a JSON Web Token read for the panel — header, claims and its times relative to the request. Pure.
 * Nothing is verified (the panel always says so), and the decoded text never leaves the panel: no message, no saved
 * state, no clipboard.
 */
import { decodeJsonString, formatJson, parseJsonLossless, type JsonNode } from './json';

/** Longer tokens are not offered for decoding (headers and tokens are a few kB). */
export const JWT_MAX_CHARS = 64 * 1024;
/** Headers are read for every token-like string on screen, so a longer one isn't (certificates in it are a few kB). */
export const JWT_MAX_HEADER_CHARS = 16 * 1024;
/** Deeper claims are shown as sent: every level indents all that is in it, so the text would grow with the square. */
export const JWT_MAX_DEPTH = 40;

/** Three base64url segments without padding; an unsigned token has an empty third one. */
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export type TimeClaim = 'exp' | 'iat' | 'nbf';
const TIME_CLAIMS: readonly TimeClaim[] = ['exp', 'iat', 'nbf'];

export interface DecodedJwt {
  /** Pretty-printed up to JWT_MAX_DEPTH, every token as sent (big numbers keep their digits). */
  header: string;
  claims: string;
  /** The time claims that are numbers a date can hold, as epoch ms. */
  times: { claim: TimeClaim; at: number }[];
}

type JsonObject = Extract<JsonNode, { t: 'obj' }>;

const base64urlDecode = (s: string): string => atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));

/** How deep valid JSON is nested. */
function depthOf(json: string): number {
  let depth = 0;
  let max = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (c === '"') {
      i++;
      while (i < json.length && json[i] !== '"') i += json[i] === '\\' ? 2 : 1;
    } else if (c === '{' || c === '[') max = Math.max(max, ++depth);
    else if (c === '}' || c === ']') depth--;
  }
  return max;
}

function readSegment(segment: string): { text: string; node: JsonObject } | undefined {
  if (segment.length % 4 === 1) return undefined; // no byte count gives this length
  try {
    const bin = base64urlDecode(segment);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const parsed = parseJsonLossless(text);
    if (!parsed.ok || parsed.value.t !== 'obj') return undefined;
    return { text: (depthOf(text) <= JWT_MAX_DEPTH ? formatJson(text) : undefined) ?? text, node: parsed.value };
  } catch {
    return undefined;
  }
}

/** The last member of that name, like JSON.parse, when it is a number. */
function numberOf(node: JsonObject, key: string): number | undefined {
  let hit: JsonNode | undefined;
  for (const e of node.entries) if (decodeJsonString(e.keyRaw) === key) hit = e.value;
  return hit?.t === 'num' ? Number(hit.raw) : undefined;
}

/** Whether "Decode" is offered for `text`: cheap, because it is asked for every string on screen. The claims aren't read yet. */
export function looksLikeJwt(text: string): boolean {
  if (text.length > JWT_MAX_CHARS || !COMPACT.test(text)) return false;
  const [h, c] = text.split('.', 2);
  if (h.length > JWT_MAX_HEADER_CHARS || c.length % 4 === 1 || !readSegment(h)) return false;
  return /^[ \t\r\n]*\{/.test(base64urlDecode(c.slice(0, 64)));
}

/** `text` when it is a whole JWT; undefined for anything else (JWE, padding, other JSON, bad UTF-8, text around it). */
export function decodeJwt(text: string): DecodedJwt | undefined {
  if (text.length > JWT_MAX_CHARS || !COMPACT.test(text)) return undefined;
  const [h, c] = text.split('.', 2);
  const header = readSegment(h);
  const claims = header && readSegment(c);
  if (!claims) return undefined;
  const times: DecodedJwt['times'] = [];
  for (const claim of TIME_CLAIMS) {
    const at = (numberOf(claims.node, claim) ?? NaN) * 1000;
    if (!Number.isNaN(new Date(at).getTime())) times.push({ claim, at });
  }
  return { header: header.text, claims: claims.text, times };
}

/** The token of an `Authorization` value with the Bearer scheme. */
export function bearerToken(value: string): string | undefined {
  return /^\s*bearer +([^\s,]+)\s*$/i.exec(value.slice(0, JWT_MAX_CHARS + 16))?.[1];
}

/** "45 s", "3 min", "2 h 5 min", "3 days 4 h", "2 years". */
function spanText(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 1) return 'less than 1 s';
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  if (d < 365) return `${d} day${d === 1 ? '' : 's'}${d < 7 && h % 24 ? ` ${h % 24} h` : ''}`;
  const y = Math.floor(d / 365);
  return `${y.toLocaleString('en-US')} year${y === 1 ? '' : 's'}`;
}

/** A time claim relative to the request; `bad` = the token was not valid (yet, or any more) when it was sent. */
export function claimText(claim: TimeClaim, at: number, requestAt: number): { text: string; bad: boolean } {
  // Claims are whole seconds, so the request is taken at its whole second too: a token of an hour says "1 h", not "59 min".
  if (at % 1000 === 0) requestAt = Math.floor(requestAt / 1000) * 1000;
  const before = at <= requestAt;
  const away = `${spanText(Math.abs(requestAt - at))} ${before ? 'before' : 'after'} this request`;
  if (claim === 'exp') return before ? { text: `expired ${away}`, bad: true } : { text: `expires ${away}`, bad: false };
  if (claim === 'nbf') return before ? { text: `valid since ${away}`, bad: false } : { text: `not valid until ${away}`, bad: true };
  return { text: `issued ${away}`, bad: false };
}

/** Local time: "2026-12-25 11:38:22". */
export function localDateTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
