/**
 * The WebSocket mock in the rule editor (CONTRACTS §27.1): form ↔ action, what is wrong at which field, one-line texts.
 * Pure. The limits and what a message may be are the proxy's own (`rules`); only the words for a form's field are from here.
 */
import { WEBSOCKET_ACTIONS, WS_MOCK_LIMITS, wsMockPieces, wsMockProblem, type WsMockAction } from '@flutter-intercept/proxy/rules';
import type { WsMockMessage, WsMockReply } from '@flutter-intercept/proxy/types';
import type { Exchange, RuleAction } from './protocol';
import { utf8ByteLength, validateJson } from './util';

export { WS_MOCK_LIMITS } from '@flutter-intercept/proxy/rules';

/** One message as the editor holds it. */
export interface WsRow {
  text: string;
  /** `text` is base64. */
  binary: boolean;
  delayMs: string;
  /** It came as an empty message: sent as one, where an empty box is otherwise nothing yet. */
  empty?: true;
}

export interface WsReplyForm {
  /** '' = any message. */
  contains: string;
  messages: WsRow[];
  /** '' = every time. */
  times: string;
  /** Shown whole or as one line; undefined = by how many there are. Kept here, so that it moves along with the reply. */
  open?: boolean;
}

export interface WsMockForm {
  onOpen: WsRow[];
  replies: WsReplyForm[];
  repeat: WsRow[];
  repeatEvery: string;
  repeatTimes: string;
  /** '' = the connection stays open. */
  closeAfter: string;
  closeCode: string;
  closeReason: string;
  protocol: string;
}

export const newWsRow = (): WsRow => ({ text: '', binary: false, delayMs: '' });
export const newWsReply = (): WsReplyForm => ({ contains: '', messages: [newWsRow()], times: '' });

/** The simple case: one box for the start, one reply. What stays empty isn't sent. */
export const emptyWsMock = (): WsMockForm => ({
  onOpen: [newWsRow()], replies: [newWsReply()], repeat: [],
  repeatEvery: '1000', repeatTimes: '', closeAfter: '', closeCode: '', closeReason: '', protocol: '',
});

// ---------------------------------------------------------------- form ↔ action

const text = (n: number | undefined): string => (n === undefined ? '' : String(n));

const rowsOf = (list: readonly WsMockMessage[] | undefined): WsRow[] => (list ?? []).map((m) => ({
  text: m.text ?? m.base64 ?? '', binary: m.text === undefined, delayMs: m.delayMs ? String(m.delayMs) : '',
  ...((m.text ?? m.base64 ?? '') === '' ? { empty: true as const } : {}),
}));

export function wsMockToForm(a: WsMockAction): WsMockForm {
  return {
    ...emptyWsMock(),
    onOpen: rowsOf(a.onOpen),
    replies: (a.replies ?? []).map((r) => ({ contains: r.contains ?? '', messages: rowsOf(r.messages), times: text(r.times) })),
    repeat: rowsOf(a.repeat?.messages),
    ...(a.repeat ? { repeatEvery: String(a.repeat.everyMs), repeatTimes: text(a.repeat.times) } : {}),
    closeAfter: text(a.close?.afterMs), closeCode: text(a.close?.code), closeReason: a.close?.reason ?? '',
    protocol: a.protocol ?? '',
  };
}

export const isBlankRow = (r: WsRow): boolean => !r.empty && (r.binary ? !r.text.trim() : r.text === '');

function messageOf(r: WsRow): WsMockMessage {
  const delay = Number(r.delayMs.trim());
  return { ...(r.binary ? { base64: r.text.replace(/\s+/g, '') } : { text: r.text }), ...(delay > 0 ? { delayMs: delay } : {}) };
}

const messagesOf = (rows: readonly WsRow[]): WsMockMessage[] => rows.filter((r) => !isBlankRow(r)).map(messageOf);

/** A reply nobody filled in. One with its messages taken away stays: it says that the app gets no answer. */
const isBlankReply = (r: WsReplyForm): boolean => !r.contains && !r.times.trim() && r.messages.length > 0 && r.messages.every(isBlankRow);

/** The action the form describes. Only what `wsMockCheck` finds nothing wrong with. */
export function wsMockFromForm(f: WsMockForm): WsMockAction {
  const a: WsMockAction = { kind: 'wsMock' };
  const onOpen = messagesOf(f.onOpen);
  if (onOpen.length) a.onOpen = onOpen;
  const replies = f.replies.filter((r) => !isBlankReply(r)).map((r): WsMockReply => ({
    ...(r.contains ? { contains: r.contains } : {}), // as typed: spaces count
    messages: messagesOf(r.messages),
    ...(r.times.trim() ? { times: Number(r.times) } : {}),
  }));
  if (replies.length) a.replies = replies;
  const messages = messagesOf(f.repeat);
  if (messages.length) a.repeat = { messages, everyMs: Number(f.repeatEvery), ...(f.repeatTimes.trim() ? { times: Number(f.repeatTimes) } : {}) };
  if (f.closeAfter.trim()) {
    a.close = { afterMs: Number(f.closeAfter), ...(f.closeCode.trim() ? { code: Number(f.closeCode) } : {}), ...(f.closeReason ? { reason: f.closeReason } : {}) };
  }
  if (f.protocol.trim()) a.protocol = f.protocol.trim();
  return a;
}

// ---------------------------------------------------------------- checks

/** What is wrong with one message, per field. */
export interface WsRowCheck { text?: string; delayMs?: string }

export interface WsMockCheck {
  onOpen: WsRowCheck[];
  replies: { contains?: string; times?: string; messages: WsRowCheck[] }[];
  repeat: WsRowCheck[];
  repeatEvery?: string;
  repeatTimes?: string;
  closeAfter?: string;
  closeCode?: string;
  closeReason?: string;
  protocol?: string;
  /** About the mock as a whole, e.g. too many bytes together. */
  all?: string;
  /** Something under "More" is wrong: it is shown then. */
  more: boolean;
  ok: boolean;
}

const L = WS_MOCK_LIMITS;
const MAX_TIMES = 1_000_000;
const num = (n: number): string => n.toLocaleString('en-US');

/** Why `s` isn't a whole number in the range, or undefined. Empty counts as "not set". */
function numberProblem(s: string, min: number, max: number, what: string): string | undefined {
  const t = s.trim();
  return !t || (/^\d+$/.test(t) && +t >= min && +t <= max) ? undefined : `${what}: a whole number from ${num(min)} to ${num(max)}.`;
}

const MS = 'Milliseconds';

function rowCheck(r: WsRow, reply: boolean): WsRowCheck {
  const c: WsRowCheck = {};
  const delay = numberProblem(r.delayMs, 0, L.delayMs, MS);
  if (delay) c.delayMs = delay;
  if (!isBlankRow(r)) {
    const { delayMs: _delay, ...m } = messageOf(r);
    // The proxy's own words, without the place it names: the message stands right there.
    const why = wsMockProblem({ kind: 'wsMock', ...(reply ? { replies: [{ messages: [m] }] } : { onOpen: [m] }) })?.replace(/^(onOpen|Reply 1), message 1: /, '');
    if (why) c.text = why[0].toUpperCase() + why.slice(1);
  }
  return c;
}

const bad = (c: WsRowCheck): boolean => !!(c.text || c.delayMs);

export function wsMockCheck(f: WsMockForm): WsMockCheck {
  const rows = (list: readonly WsRow[], reply = false): WsRowCheck[] => list.map((r) => rowCheck(r, reply));
  const c: WsMockCheck = {
    onOpen: rows(f.onOpen),
    replies: f.replies.map((r) => {
      const times = numberProblem(r.times, 1, MAX_TIMES, 'How often');
      return {
        messages: rows(r.messages, true),
        ...(r.contains.length > L.containsChars ? { contains: `At most ${L.containsChars} characters.` } : {}),
        ...(times ? { times } : {}),
      };
    }),
    repeat: rows(f.repeat),
    more: false,
    ok: true,
  };
  const set = (key: 'repeatEvery' | 'repeatTimes' | 'closeAfter' | 'closeCode' | 'closeReason' | 'protocol', why: string | undefined) => {
    if (why) c[key] = why;
  };
  if (f.repeat.some((r) => !isBlankRow(r))) {
    set('repeatEvery', f.repeatEvery.trim() ? numberProblem(f.repeatEvery, L.minEveryMs, L.everyMs, MS) : `Say how often: ${MS.toLowerCase()} from ${L.minEveryMs}.`);
    set('repeatTimes', numberProblem(f.repeatTimes, 1, MAX_TIMES, 'How often'));
  }
  set('closeAfter', numberProblem(f.closeAfter, 0, L.closeAfterMs, MS)
    ?? (!f.closeAfter.trim() && (f.closeCode.trim() || f.closeReason) ? 'Say when to close: milliseconds after the connection opened.' : undefined));
  const code = f.closeCode.trim();
  if (code && code !== '1000' && !/^[34]\d{3}$/.test(code)) c.closeCode = 'Use 1000, or 3000 to 4999.';
  if (utf8ByteLength(f.closeReason) > L.reasonBytes) c.closeReason = `At most ${L.reasonBytes} bytes.`;
  set('protocol', f.protocol.trim() ? wsMockProblem({ kind: 'wsMock', protocol: f.protocol.trim() }) && 'The name of one subprotocol, without spaces, e.g. graphql-ws.' : undefined);

  c.more = c.repeat.some(bad) || !!(c.repeatEvery || c.repeatTimes || c.closeAfter || c.closeCode || c.closeReason || c.protocol);
  const fields = c.more || c.onOpen.some(bad) || c.replies.some((r) => r.contains || r.times || r.messages.some(bad));
  // What no single field explains: the size of all messages together, too many of them.
  if (!fields) c.all = wsMockProblem(wsMockFromForm(f));
  c.ok = !fields && !c.all;
  return c;
}

/** A longer text isn't looked at: only a hint, and it runs with every key typed. */
const JSON_CHECK_CHARS = 200_000;
const jsonNotes = new WeakMap<WsRow, string>();

/** The text begins like JSON and isn't: said, never refused (a server may send what it likes). '' = nothing to say. */
export function wsJsonNote(r: WsRow): string {
  if (r.binary || r.text.length > JSON_CHECK_CHARS || !/^\s*[[{]/.test(r.text)) return '';
  let note = jsonNotes.get(r);
  if (note === undefined) {
    const pieces = wsMockPieces(r.text);
    // A value from the app's message stands for itself: any will do. The place would be off then.
    const j = validateJson(pieces.map((p, i) => (i % 2 ? '0' : p)).join(''));
    note = j.ok ? '' : `Not valid JSON${pieces.length > 1 ? '' : ` (line ${j.line}, column ${j.column})`}: ${j.message}. It is sent as it is.`;
    jsonNotes.set(r, note);
  }
  return note;
}

// ---------------------------------------------------------------- patterns

const WS_KINDS: ReadonlySet<RuleAction['kind']> = new Set<RuleAction['kind']>([...WEBSOCKET_ACTIONS, 'breakpoint']);
/** The rule does something on a WebSocket connection. */
export const appliesToWs = (kind: RuleAction['kind']): boolean => WS_KINDS.has(kind);

/** `https://…` as the pattern of its WebSockets, `wss://…`; undefined when the scheme isn't written out. */
export function wsUrlOf(url: string): string | undefined {
  const m = /^http(s?):\/\//i.exec(url.trim());
  return m ? `ws${m[1].toLowerCase()}://${url.trim().slice(m[0].length)}` : undefined;
}

export const WS_MOCK_URL = 'A WebSocket mock needs a URL that starts with ws:// or wss://, e.g. wss://api.example.com/live*';

// ---------------------------------------------------------------- texts

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** 500 → "500 ms", 1500 → "1.5 s", 120000 → "2 min". */
export function shortMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${Math.round(ms / 10) / 100} s`;
}

/** The rules list: "WebSocket mock: 1 message at the start, 3 replies, 1 message every 1 s, closes after 5 s". */
export function describeWsMock(a: WsMockAction): string {
  const parts = [
    a.onOpen?.length ? `${plural(a.onOpen.length, 'message')} at the start` : '',
    a.replies?.length ? (a.replies.length === 1 ? '1 reply' : `${a.replies.length} replies`) : '',
    a.repeat ? `${plural(a.repeat.messages.length, 'message')} every ${shortMs(a.repeat.everyMs)}${a.repeat.times ? ` (${a.repeat.times}×)` : ''}` : '',
    a.close ? `closes after ${shortMs(a.close.afterMs)}` : '',
  ].filter(Boolean);
  return `WebSocket mock: ${parts.join(', ') || 'opens and says nothing'}`;
}

/** What `simulated` says from the start on a connection that a mock answers (`proxy/src/ws-flow.ts`). */
const SIMULATED = 'WebSocket mock';

/** A `wsMock` rule answers this connection, also while it is open (its state is `mocked` only when it is over). */
export const isWsMocked = (ex: Partial<Pick<Exchange, 'kind' | 'simulated'>>): boolean =>
  ex.kind === 'websocket' && !!ex.simulated && ex.simulated.split(' · ').includes(SIMULATED);

/** Who the app talks to on a WebSocket. */
export const wsPeer = (ex: Partial<Pick<Exchange, 'kind' | 'simulated'>>): 'mock' | 'server' => (isWsMocked(ex) ? 'mock' : 'server');

/** `simulated` only repeats what the "mocked" badge says. */
export const saysMocked = (ex: Pick<Exchange, 'state'> & Partial<Pick<Exchange, 'simulated'>>): boolean =>
  ex.simulated === SIMULATED && ex.state !== 'error';
