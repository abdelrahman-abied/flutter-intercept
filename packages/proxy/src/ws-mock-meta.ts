// CONTRACTS §27.1: what a WebSocket mock may say (its limits and checks), and how a recorded connection becomes one. Free of
// Node APIs: rules.ts gives it to the hosts, and the webview bundles that. The mock at work is in ws-mock.ts.
import { isBase64 } from './grpc-meta';
import { parsePath } from './jsonpath';
import type { Exchange, Frame, RuleAction, WsMockMessage, WsMockReply } from './types';
import { utf8Length } from './utf8';
import { type TimedStep, wsScript } from './ws-script';

export type WsMockAction = Extract<RuleAction, { kind: 'wsMock' }>;

const KB = 1024;

export const WS_MOCK_LIMITS = {
  /** Messages per list (`onOpen`, one reply, `repeat`). */
  messages: 100,
  replies: 50,
  /** Per message, also with its placeholders filled in. */
  messageBytes: 256 * KB,
  /** All messages of one rule. */
  ruleBytes: 1024 * KB,
  containsChars: 200,
  /** `{{$.id}}` per message. */
  placeholders: 20,
  delayMs: 60_000,
  minEveryMs: 50,
  everyMs: 3_600_000,
  closeAfterMs: 3_600_000,
  reasonBytes: 123,
  /** Replies that wait for their `delayMs`, per connection, and bytes that aren't with the app yet. */
  waiting: 1000,
  waitingBytes: 8 * KB * KB,
} as const;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_PROTOCOL_CHARS = 200;
const MAX_TIMES = 1_000_000;

/**
 * A reply's text in pieces: literal text at the even places, the JSON path of a `{{$…}}` at the odd ones. A `{{` without a
 * `$` after it, or without an end, is text like any other. Linear.
 */
export function wsMockPieces(text: string): string[] {
  const out: string[] = [];
  let done = 0;
  let from = 0;
  for (;;) {
    const open = text.indexOf('{{', from);
    if (open < 0) break;
    let path = open + 2;
    while (text[path] === ' ') path++;
    if (text[path] !== '$') {
      from = open + 1; // `{{{$.id}}`: the second brace may begin one
      continue;
    }
    const end = text.indexOf('}}', path);
    if (end < 0) break;
    out.push(text.slice(done, open), text.slice(path, end).trimEnd());
    done = from = end + 2;
  }
  out.push(text.slice(done));
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): boolean => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/** `what` as an object with no other keys than `keys` (a misspelt `delay` would otherwise be ignored in silence). */
function shapeProblem(what: string, v: unknown, keys: readonly string[]): string | undefined {
  if (!isObject(v)) return `${what} must be an object.`;
  const odd = Object.keys(v).find((k) => v[k] !== undefined && !keys.includes(k));
  return odd === undefined ? undefined : `${what} has an unknown setting ${JSON.stringify(odd.slice(0, 40))} (${keys.join(', ')}).`;
}

/**
 * Exactly one of `text` / `base64` (none when `optional`), within `max` bytes. For every WebSocket message that is made up:
 * a mock's, one sent from the panel, an edit at a breakpoint (§26.6).
 */
export function wsPayloadProblem(e: { text?: unknown; base64?: unknown }, max: number, optional: boolean): string | undefined {
  if (e.text !== undefined && e.base64 !== undefined) return 'Give either text or base64, not both.';
  const tooBig = `The message is over ${max < KB * KB ? `${max / KB} KB` : `${max / KB / KB} MB`}.`;
  if (e.text !== undefined) {
    if (typeof e.text !== 'string') return 'The text of the message must be text.';
    return e.text.length > max || utf8Length(e.text) > max ? tooBig : undefined;
  }
  if (e.base64 !== undefined) {
    if (typeof e.base64 !== 'string') return 'The binary message is not base64.';
    if (base64Bytes(e.base64) > max) return tooBig;
    return isBase64(e.base64) ? undefined : 'The binary message is not base64.';
  }
  return optional ? undefined : 'The message needs text or base64.';
}

const base64Bytes = (v: string): number => Math.floor((v.replace(/={1,2}$/, '').length * 3) / 4);
const messageBytes = (m: WsMockMessage): number => (m.text !== undefined ? utf8Length(m.text) : base64Bytes(m.base64 ?? ''));

/** Why the action of a WebSocket mock can't be used (setRules refuses it), or undefined. */
export function wsMockProblem(a: WsMockAction): string | undefined {
  const L = WS_MOCK_LIMITS;
  let bytes = 0;
  /** `answers`: a reply, whose text may take values from the app's message. */
  const listProblem = (what: string, v: unknown, answers: boolean): string | undefined => {
    if (!Array.isArray(v)) return `${what}: expected a list of messages.`;
    if (v.length > L.messages) return `${what}: at most ${L.messages} messages.`;
    for (let i = 0; i < v.length; i++) {
      const at = `${what}, message ${i + 1}`;
      const m = v[i] as WsMockMessage;
      const shape = shapeProblem(at, m, ['text', 'base64', 'delayMs']);
      if (shape) return shape;
      const why = wsPayloadProblem(m, L.messageBytes, false);
      if (why) return `${at}: ${why}`;
      if (m.delayMs !== undefined && !isInt(m.delayMs, 0, L.delayMs)) return `${at}: delayMs must be a whole number from 0 to ${L.delayMs}.`;
      if ((bytes += messageBytes(m)) > L.ruleBytes) return `The messages of a WebSocket mock can be at most ${L.ruleBytes / KB / KB} MB together.`;
      if (m.text === undefined) continue;
      const paths = wsMockPieces(m.text).filter((_, n) => n % 2);
      if (!paths.length) continue;
      if (!answers) return `${at}: {{${paths[0].slice(0, 60)}}} takes a value from the app's message, so it works in replies only.`;
      if (paths.length > L.placeholders) return `${at}: at most ${L.placeholders} values from the app's message.`;
      for (const p of paths) {
        try {
          if (parsePath(p).some((s) => 'wildcard' in s)) return `${at}: {{${p.slice(0, 60)}}} must name one value, without *.`;
        } catch (e) {
          return `${at}: ${(e as Error).message.slice(0, 200)}`;
        }
      }
    }
    return undefined;
  };

  const shape = shapeProblem('A WebSocket mock', a, ['kind', 'onOpen', 'replies', 'repeat', 'close', 'protocol']);
  if (shape) return shape;
  if (a.onOpen !== undefined) {
    const why = listProblem('onOpen', a.onOpen, false);
    if (why) return why;
  }
  if (a.replies !== undefined) {
    if (!Array.isArray(a.replies)) return 'replies must be a list.';
    if (a.replies.length > L.replies) return `A WebSocket mock can have at most ${L.replies} replies.`;
    for (let i = 0; i < a.replies.length; i++) {
      const what = `Reply ${i + 1}`;
      const r = a.replies[i];
      const why = shapeProblem(what, r, ['contains', 'messages', 'times']) ?? listProblem(what, r.messages, true);
      if (why) return why;
      if (r.contains !== undefined && (typeof r.contains !== 'string' || r.contains.length > L.containsChars)) return `${what}: contains must be text of at most ${L.containsChars} characters.`;
      if (r.times !== undefined && !isInt(r.times, 1, MAX_TIMES)) return `${what}: times must be a whole number from 1 to ${MAX_TIMES}.`;
    }
  }
  if (a.repeat !== undefined) {
    const r = a.repeat;
    const why = shapeProblem('repeat', r, ['messages', 'everyMs', 'times']) ?? listProblem('repeat', r.messages, false);
    if (why) return why;
    if (!r.messages.length) return 'repeat needs at least one message.';
    if (!isInt(r.everyMs, L.minEveryMs, L.everyMs)) return `repeat: everyMs must be a whole number from ${L.minEveryMs} to ${L.everyMs}.`;
    if (r.times !== undefined && !isInt(r.times, 1, MAX_TIMES)) return `repeat: times must be a whole number from 1 to ${MAX_TIMES}.`;
  }
  if (a.close !== undefined) {
    const c = a.close;
    const why = shapeProblem('close', c, ['afterMs', 'code', 'reason']);
    if (why) return why;
    if (!isInt(c.afterMs, 0, L.closeAfterMs)) return `close: afterMs must be a whole number from 0 to ${L.closeAfterMs}.`;
    if (c.code !== undefined && c.code !== 1000 && !isInt(c.code, 3000, 4999)) return 'close: code must be 1000 or 3000–4999.';
    if (c.reason !== undefined && (typeof c.reason !== 'string' || utf8Length(c.reason) > L.reasonBytes)) return `close: reason must be text of at most ${L.reasonBytes} bytes.`;
  }
  if (a.protocol !== undefined && (typeof a.protocol !== 'string' || a.protocol.length > MAX_PROTOCOL_CHARS || !TOKEN.test(a.protocol))) {
    return 'protocol must be the name of one subprotocol, e.g. graphql-ws.';
  }
  return undefined;
}

// ---------------------------------------------------------------- "Mock this" on a recorded connection

/** The keys that say what kind of message it is, the first one present counts. */
const KIND_KEYS = ['type', 'event', 'action', 'op', 'method', 'cmd', 'command'];
/** Recorded gaps shorter than this are how the network works, not what the server does. */
const MIN_GAP_MS = 50;

/** The members of a JSON object in its text: where each begins (the key's quote), its value begins, and it ends. */
function membersOf(text: string): Map<string, { at: number; value: number; end: number }> | undefined {
  if (!/^\s*\{/.test(text)) return undefined;
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  // Valid JSON from here on: quotes and brackets are enough to find the members.
  const out = new Map<string, { at: number; value: number; end: number }>();
  let depth = 0;
  let at = -1;
  let key = '';
  let value = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const from = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      if (depth === 1 && value < 0) {
        at = from;
        key = JSON.parse(text.slice(from, i + 1)) as string;
      }
    } else if (c === ':' && depth === 1 && value < 0) {
      value = i + 1;
      while (/\s/.test(text[value])) value++;
    } else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']' || c === ',') {
      if (depth === 1 && value >= 0) {
        out.set(key, { at, value, end: value + text.slice(value, i).trimEnd().length }); // the last of equal keys counts, as in JSON.parse
        value = -1;
      }
      if (c !== ',') depth--;
    }
  }
  return out;
}

/** At most `max` characters of `s`, never half of one. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const last = s.charCodeAt(max - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** What tells a message of the app from its others (`contains`), and the text of its `id`. Undefined: nothing can. */
function askOf(f: Frame): { contains: string; id?: string } | undefined {
  if (f.kind !== 'text' || !f.text) return undefined;
  const { text } = f;
  const members = membersOf(text);
  let contains = text;
  for (const k of KIND_KEYS) {
    const m = members?.get(k);
    if (!m || /^[{[n]/.test(text[m.value])) continue; // an object, a list or null says no kind
    contains = text.slice(m.at, m.end);
    break;
  }
  const m = members?.get('id');
  const id = m && /^(?:"[^]|-?\d)/.test(text.slice(m.value, m.value + 2)) ? text.slice(m.value, m.end) : undefined;
  return { contains: clip(contains, WS_MOCK_LIMITS.containsChars), ...(id !== undefined && id !== '""' ? { id } : {}) };
}

/** `{{$.id}}` in place of the `id` that the answer repeats from the app's message. */
function withId(text: string, id: string | undefined): string {
  const m = id === undefined || !text.includes(id) ? undefined : membersOf(text)?.get('id');
  if (!m || text.slice(m.value, m.end) !== id) return text;
  return `${text.slice(0, m.value)}${id[0] === '"' ? '"{{$.id}}"' : '{{$.id}}'}${text.slice(m.end)}`;
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * A mock that answers like the server of a recorded WebSocket: what came before the app's first message at the start, then an
 * answer for each kind of message the app sent (equal answers once; different ones to the same kind one after the other, the
 * last one goes on). `note`: one sentence for everything that isn't in it.
 */
export function wsMockFromExchange(e: Exchange, note: (text: string) => void = () => undefined): WsMockAction {
  if (e.kind !== 'websocket') throw new Error('Cannot mock this request as a WebSocket: it is not one.');
  const L = WS_MOCK_LIMITS;
  const { opening, asks, replies } = wsScript(e.frames);
  let incomplete = 0;
  let braces = 0;
  let unkeyed = 0;
  let over = 0;
  let bytes = 0;

  const messagesOf = (steps: readonly TimedStep[], id?: string): WsMockMessage[] => {
    const out: WsMockMessage[] = [];
    for (const { frame: f, delayMs } of steps) {
      if (f.kind !== 'text' && f.kind !== 'binary') continue;
      const payload = f.kind === 'text' ? f.text : f.base64;
      if (f.truncated || (payload === undefined && f.size > 0)) {
        incomplete++;
        continue;
      }
      if (f.kind === 'text' && wsMockPieces(payload ?? '').length > 1) {
        braces++;
        continue;
      }
      const m: WsMockMessage | undefined = out.length >= L.messages ? undefined : f.kind === 'text' ? { text: withId(payload ?? '', id) } : { base64: payload ?? '' };
      if (!m || wsPayloadProblem(m, L.messageBytes, false)) {
        over++;
        continue;
      }
      if (delayMs >= MIN_GAP_MS) m.delayMs = Math.round(delayMs);
      out.push(m);
    }
    return out;
  };
  /** Takes the messages into the rule while they fit. */
  const fit = (list: WsMockMessage[]): boolean => {
    const size = list.reduce((n, m) => n + messageBytes(m), 0);
    if (bytes + size > L.ruleBytes) {
      over += list.length;
      return false;
    }
    bytes += size;
    return true;
  };

  const action: WsMockAction = { kind: 'wsMock' };
  if (e.framesDropped) {
    // The start of the connection is gone: what is left before the first message kept came in the middle of it.
    note(`The first ${plural(e.framesDropped, 'message')} of this connection are no longer kept, so the mock doesn't have them.`);
  } else {
    const onOpen = messagesOf(opening);
    if (onOpen.length && fit(onOpen)) action.onOpen = onOpen;
  }

  // Without any text to tell the app's messages apart, their order does.
  const byOrder = !asks.some(askOf);
  interface Turns {
    contains?: string;
    list: { reply: WsMockReply; same: string }[];
    /** Messages of this kind that got no answer since the last one that did. */
    quiet: number;
  }
  const kinds = new Map<string, Turns>();
  let count = 0;
  asks.forEach((f, k) => {
    const ask = askOf(f);
    const messages = messagesOf(replies[k], ask?.id);
    if (!ask && !byOrder) {
      if (messages.length) unkeyed++;
      return;
    }
    const key = ask?.contains ?? '';
    let turns = kinds.get(key);
    if (!turns) kinds.set(key, (turns = { ...(ask ? { contains: key } : {}), list: [], quiet: 0 }));
    if (!messages.length) {
      turns.quiet++;
      return;
    }
    const same = JSON.stringify(messages.map((m) => [m.text, m.base64]));
    const last = turns.list.at(-1);
    if (last && !turns.quiet && last.same === same) {
      last.reply.times!++;
      return;
    }
    if (count + (turns.quiet ? 2 : 1) > L.replies) {
      over += messages.length;
      return;
    }
    if (!fit(messages)) return;
    const contains = turns.contains !== undefined ? { contains: turns.contains } : {};
    if (turns.quiet) turns.list.push({ reply: { ...contains, messages: [], times: turns.quiet }, same: '' });
    turns.list.push({ reply: { ...contains, messages, times: 1 }, same });
    count += turns.quiet ? 2 : 1;
    turns.quiet = 0;
  });
  // The longer text first: a shorter one can be part of it, and the first reply that fits answers.
  const ordered = [...kinds.values()].filter((t) => t.list.length).sort((a, b) => (b.contains?.length ?? 0) - (a.contains?.length ?? 0));
  if (ordered.length) {
    action.replies = ordered.flatMap((t) => {
      delete t.list.at(-1)!.reply.times; // the last answer of a kind goes on
      return t.list.map((x) => x.reply);
    });
  }

  const offered = headerText(e.requestHeaders, 'sec-websocket-protocol')?.split(',').map((s) => s.trim());
  const chosen = headerText(e.responseHeaders, 'sec-websocket-protocol')?.trim();
  if (chosen && offered && offered[0] !== chosen && offered.includes(chosen) && TOKEN.test(chosen)) action.protocol = chosen;

  if (incomplete) note(`${plural(incomplete, 'message')} left out: not recorded in full (over 64 KB, or hidden).`);
  if (braces) note(`${plural(braces, 'message')} left out: they contain {{$…}}, which a mock reads as a value of the app's message.`);
  if (unkeyed) note(`The answers to ${plural(unkeyed, 'binary or empty message')} of the app left out: a reply is chosen by the text of a message.`);
  if (over) note(`${plural(over, 'message')} left out: a mock has at most ${L.messages} messages per list, ${L.replies} replies and ${L.ruleBytes / KB / KB} MB.`);
  const end = (replies.at(-1) ?? opening).at(-1)?.frame;
  if (end?.kind === 'close') note(`The server closed this connection${end.closeCode !== undefined ? ` (${end.closeCode})` : ''}; the mock keeps it open.`);
  return action;
}

function headerText(headers: Exchange['requestHeaders'] | undefined, name: string): string | undefined {
  const v = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
  return Array.isArray(v) ? v.join(',') : v;
}
