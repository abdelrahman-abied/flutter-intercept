/** CONTRACTS §26.2: cleaning of text the app controls. Pure, linear in the input. */

const ANSI = /\x1b(?:\[[0-9;:?]{0,32}[ -/]?[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g;
/** C0 and C1 controls except tab and newline, line separators, and marks that reorder the text around them. */
const CONTROLS = /[\0-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

export function stripAnsi(line: string): string {
  return line.includes('\x1b') ? line.replace(ANSI, '') : line;
}

/** At most `max` characters, never half of a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * `s` without control characters, trimmed, ≤ `max`. Newlines stay. The result is a copy: a slice of a chunk would keep
 * the whole chunk (up to megabytes) in memory for as long as the error is listed.
 */
export function cleanText(s: string, max: number): string {
  const t = cut(s.slice(0, max * 2).replace(CONTROLS, '').trim(), max).trimEnd();
  return ` ${t}`.slice(1);
}

/** The same on one line. */
export const cleanLine = (s: string, max: number): string => cleanText(s.slice(0, max * 2).replace(/\s+/g, ' '), max);

/** At most `max` characters of `s` as they are, copied like the above. */
export const copyOf = (s: string, max: number): string => ` ${cut(s, max)}`.slice(1);

/**
 * The widget in `FutureBuilder<User> FutureBuilder:file:///…/main.dart:21:41`. The place is left out: it is an absolute path.
 */
export function widgetName(s: string): string | undefined {
  const at = s.indexOf('://');
  let name = s;
  if (at >= 0) {
    const sp = s.lastIndexOf(' ', at);
    name = sp >= 0 ? s.slice(0, sp) : s.slice(0, Math.max(0, s.indexOf(':')));
  }
  return cleanLine(name, 200) || undefined;
}

/** The widget in the first sentence: "The following _TypeError was thrown building FutureBuilder<User>(dirty, state: …):". */
export function builtWidget(sentence: string): string | undefined {
  const at = sentence.indexOf(' building ');
  if (at < 0) return undefined;
  const from = at + ' building '.length;
  const end = sentence.indexOf('(', from);
  return end > from ? cleanLine(sentence.slice(from, end), 200) || undefined : undefined;
}

/** The class in "The following FormatException was thrown building X(dirty):"; undefined for `assertion` and `message`, which are no names. */
export function thrownClass(sentence: string): string | undefined {
  const name = /^The following (.{1,200}?)(?: object)? was thrown\b/.exec(sentence)?.[1];
  return name === undefined || name === 'assertion' || name === 'message' || name.startsWith('_') ? undefined : name;
}

/**
 * Flutter takes `FormatException: ` off the message it shows, because its first sentence names the class: without it the message no
 * longer says what went wrong. Put back, unless it is there (`DioException [bad response]: …`).
 */
export function withClass(name: string | undefined, message: string): string {
  if (name === undefined || !message.trim() || (message.startsWith(name) && !/[\w$]/.test(message[name.length] ?? ''))) return message;
  return `${name}: ${message}`;
}
