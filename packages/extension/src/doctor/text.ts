/** CONTRACTS §28.1: what may stand in an answer. It leaves the computer with an agent or a screenshot: no path, serial, address, token or query. */

const MAX_IN = 2000;
const MAX_REASON = 160;
const MAX_HOST = 60;

/** C0 / C1 controls, zero-width and bidi characters. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;
const IPV4 = /\d{1,3}(?:\.\d{1,3}){3}/;

/** At most `max` characters, never half a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

export const plain = (s: string, max: number): string => cut(s.slice(0, MAX_IN).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim(), max);

/** Where an absolute path begins: `/x`, `~/`, `C:\`, `C:/`, `\\server`, not in the middle of a word or a path. */
const PATH_START = /(^|[^\p{L}\p{N}_.~\\/-])(?=(?:\/|~[\\/]|\\\\)[^\s'"`)]|[A-Za-z]:[\\/])/gu;

/**
 * Absolute paths → their last part. A path may have spaces ("/Users/Jo Smith/app"), and nobody can tell where it ends: from where one
 * begins to where the next one does, everything up to the last separator goes. That can cost a word, never show a folder.
 */
function cutPaths(s: string): string {
  const starts: number[] = [];
  for (const m of s.matchAll(PATH_START)) {
    const at = m.index + m[1].length;
    if (starts.length === 0 || at !== starts[starts.length - 1] + 2) starts.push(at); // the `/` of `C:/` is no path of its own
  }
  if (!starts.length) return s;
  let out = s.slice(0, starts[0]);
  starts.forEach((from, i) => {
    const part = s.slice(from, starts[i + 1]).replace(/[\\/]{1,10}(?=['"`)\s,;]|$)/g, ''); // a folder keeps its name
    out += part.slice(Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\')) + 1);
  });
  return out;
}

/** The text of a skip or an error as it may be shown. '' when nothing is left. */
export function plainReason(reason: string | undefined): string {
  let s = (reason ?? '').slice(0, MAX_IN).replace(UNSAFE, ' ').replace(/^(?:[A-Za-z]{0,30}Error: )+/, '');
  s = s.replace(/\bfile:\/\/(?=\/)/gi, '').replace(/[a-z][a-z0-9+.-]{0,20}:\/\/[^\s'"`)]+/gi, '…');
  s = cutPaths(s);
  s = s.replace(/(?:[\w.-]{1,100}[\\/]){1,30}(?=[\w-][\w-]{0,100}\.\w)/g, ''); // lib/main.dart
  s = s.replace(/[^\s'"`(]{1,100}@[^\s'"`)]{1,100}/g, '…');
  s = s.replace(/\b(token|password|passphrase|secret|key)(\s?[=:]\s?)[^\s'"`),;]+/gi, '$1$2…');
  s = s.replace(/\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?/g, '…').replace(/(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}/gi, '…');
  // tokens, UDIDs, serials: long, or capitals and digits only; a word without a digit stays
  s = s.replace(/[A-Za-z0-9+_=-]{8,}/g, (w) => (/\d/.test(w) && (w.length >= 20 || /^[A-Z0-9]+$/.test(w)) ? '…' : w));
  s = s.replace(/[A-Za-z0-9]{8,}/g, (w) => (/(?:\d\D*){3}/.test(w) && /[A-Za-z]/.test(w) ? '…' : w)); // a serial in small letters
  return plain(s.replace(/\s*\u2014\s*/g, ', '), MAX_REASON).replace(/[.\s]+$/, '');
}

/** A host as a name: lower case, no port. Undefined for an address, or for what isn't one. */
export function hostName(host: string): string | undefined {
  const h = host.slice(0, 300).toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63}){0,20}$/.test(h) || /^[\d.]+$/.test(h) || IPV4.test(h)) return undefined;
  return cut(h, MAX_HOST);
}

/** "a.example, b.example and c.example"; undefined without a name. */
export function hostList(hosts: readonly string[]): string | undefined {
  const names = [...new Set(hosts.flatMap((h) => hostName(h) ?? []))].slice(0, 3);
  if (names.length < 2) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
