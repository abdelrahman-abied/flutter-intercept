/**
 * CONTRACTS §28.3: text of an app or a server inside Markdown. Pure.
 *
 * Such text only ever stands in a code fence or between single backticks: there no renderer reads links, images, HTML,
 * headings or `@names` in it. Characters nobody sees (controls, marks that turn the direction around) are written out.
 */
import { jsonSafe } from '../codegen/text';
import { REDACTED } from '../agent/redact';
import { cut } from '../errors/text';

const UNSEEN = /(?![\t\n])[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** More backticks in a row than this are counted, not shown: a fence has to be longer than any of them. */
const MAX_TICKS = 10;
const MANY_TICKS = /`{11,}/g;

/** `text` with every character that doesn't show as `<U+202E>`, in JSON as `\u202e`. Line ends become `\n`. */
export function visible(text: string, json = false): string {
  const t = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  return json ? jsonSafe(t) : t.replace(UNSEEN, (ch) => `<U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`);
}

/** One line in code font. It has no backtick, so nothing in it can end it. */
export function inlineCode(text: string, max = 200): string {
  // Cut before and after: a sign that is written out gets longer.
  const line = visible(cut(text, max * 2).replace(/\s+/g, ' ')).replace(/`/g, "'").trim();
  const shown = cut(line, max);
  return shown ? `\`${shown}${shown.length < line.length ? '…' : ''}\`` : '(empty)';
}

/** A code block that `text` can't end. `lang` is one of our own words. */
export function fence(text: string, lang = 'text'): string {
  const t = text.replace(MANY_TICKS, (run) => `${'`'.repeat(MAX_TICKS)}[… ${(run.length - MAX_TICKS).toLocaleString('en-US')} more backticks]`);
  let longest = 2;
  for (const run of t.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const marks = '`'.repeat(longest + 1);
  return `${marks}${lang}\n${t}${t.endsWith('\n') ? '' : '\n'}${marks}`;
}

/** At most `max` characters, up to the end of a line when one is near; never half a character or half a `[redacted]`. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = cut(text, max);
  const line = out.lastIndexOf('\n');
  if (line >= max - 400 && line > 0) return out.slice(0, line);
  const mark = out.lastIndexOf('[');
  if (mark > out.length - REDACTED.length && REDACTED.startsWith(out.slice(mark))) out = out.slice(0, mark);
  return out;
}
