// CONTRACTS §27.1: the server of a WebSocket mock. It takes the place of the connection to the real server
// (`upstreamWebSocket`), so recording, message breakpoints, throttle and the panel's messages work as on any other
// connection (ws-flow.ts). No Node socket behind it: what the app sends is answered in the same turn.

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import type { PacedWs } from './flow-types';
import { parseJsonText, stringifyJsonText } from './json-text';
import { selectPath } from './jsonpath';
import { MB, toBuffer } from './proxy-util';
import type { WsMockMessage } from './types';
import { WS_HELD_OVERHEAD_BYTES } from './ws-messages';
import { WS_MOCK_LIMITS, wsMockPieces, type WsMockAction } from './ws-mock-meta';

/** A longer message of the app isn't read for `{{$…}}`: nothing that carries an id is that long. */
const ASK_MAX_BYTES = MB;
const ASK_MAX_VALUES = 200_000;

interface Message {
  data: Buffer;
  binary: boolean;
  delayMs: number;
  /** A text with `{{$…}}`: literal text and paths in turn (wsMockPieces), filled in per message of the app. */
  pieces?: string[];
}

interface Script {
  onOpen: Message[];
  replies: { contains?: Buffer; messages: Message[]; times: number }[];
  repeat?: { messages: Message[]; everyMs: number; times: number };
}

/** Decoded once per rule, not per connection. */
const scripts = new WeakMap<WsMockAction, Script>();

function scriptOf(action: WsMockAction): Script {
  const known = scripts.get(action);
  if (known) return known;
  const prepare = (list: readonly WsMockMessage[]): Message[] =>
    list.map((m) => {
      const pieces = m.text === undefined ? [] : wsMockPieces(m.text);
      return {
        data: m.text !== undefined ? Buffer.from(m.text, 'utf8') : Buffer.from(m.base64 ?? '', 'base64'),
        binary: m.text === undefined,
        delayMs: m.delayMs ?? 0,
        ...(pieces.length > 1 ? { pieces } : {}),
      };
    });
  const script: Script = {
    onOpen: prepare(action.onOpen ?? []),
    replies: (action.replies ?? []).map((r) => ({
      ...(r.contains ? { contains: Buffer.from(r.contains, 'utf8') } : {}),
      messages: prepare(r.messages),
      times: r.times ?? Infinity,
    })),
    ...(action.repeat ? { repeat: { messages: prepare(action.repeat.messages), everyMs: action.repeat.everyMs, times: action.repeat.times ?? Infinity } } : {}),
  };
  scripts.set(action, script);
  return script;
}

const cost = (m: Message): number => m.data.length + WS_HELD_OVERHEAD_BYTES;

/** Messages that go out one after the other. */
interface Run {
  messages: Message[];
  /** The next one to send. */
  at: number;
  /** Not with the app yet. */
  left: number;
  timer?: NodeJS.Timeout;
  /** It answers a message of the app (WS_MOCK_LIMITS.waiting). */
  reply: boolean;
  /** It is counted in `waiting`. */
  waiting?: boolean;
  delivered?: () => void;
}

/** A longer message of the app isn't even turned into text for a rule of an agent (the host's own limit is lower, CONTRACTS §27.4). */
const VIEW_MAX_BYTES = 1024 * 1024;

export class WsMock extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  private readonly script: Script;
  /** How often each reply answered on this connection. */
  private readonly used: number[];
  private readonly runs = new Set<Run>();
  private readonly timers = new Set<NodeJS.Timeout>();
  /** Replies that wait for a `delayMs`. */
  private waiting = 0;
  /** Bytes the app doesn't have yet: waiting, held at a breakpoint, or on a slow link. */
  private bytes = 0;
  private over = false;
  private readonly noted = new Set<string>();

  constructor(
    private readonly app: PacedWs & { bufferedAmount?: number },
    private readonly action: WsMockAction,
    private readonly onNote: (text: string) => void,
    /**
     * CONTRACTS §27.4: a mock an agent added: its replies are chosen by, and filled from, the app's message as agents see it. Which one answered,
     * and what it says, would tell them the rest. Undefined: that message can't be shown.
     */
    private readonly view?: (text: string) => string | undefined,
  ) {
    super();
    this.script = scriptOf(action);
    this.used = this.script.replies.map(() => 0);
  }

  /** The connection is open: `onOpen`, then the rounds of `repeat`, and the time until `close` runs. */
  start(): void {
    const { close } = this.action;
    if (close) this.later(close.afterMs, () => this.close(close.code ?? 1000, close.reason ?? ''));
    const { onOpen, repeat } = this.script;
    this.say(onOpen, false, () => repeat && this.repeat(repeat));
  }

  /** A message of the app (WebSocket#send, as the pipe calls it on a connection to a server). */
  send(data: unknown, opts?: { binary?: boolean }, cb?: () => void): void {
    if (this.readyState === WebSocket.OPEN && !this.over) this.answer(toBuffer(data), opts?.binary === true);
    cb?.();
  }

  // `ws` answers the app's pings itself, for the mock; recorded like the pong of a server.
  ping(_data?: unknown, _mask?: unknown, cb?: () => void): void {
    cb?.();
  }
  pong(_data?: unknown, _mask?: unknown, cb?: () => void): void {
    cb?.();
  }

  /** The mock closes the connection. */
  close(code?: number, reason?: unknown): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.end(code, reason);
    try {
      this.app.close(code, reason === undefined ? undefined : String(reason));
    } catch {
      this.app.close();
    }
  }

  terminate(): void {
    this.end(1006);
  }

  /** The connection is over: nothing goes out any more, no timer is left. */
  end(code = 1005, reason: unknown = ''): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.stop();
    this.emit('close', code, Buffer.from(String(reason)));
  }

  /** The rule was removed or turned off, or its time is over: the connection stays, nobody answers on it. */
  ruleOver(): void {
    if (this.over || this.readyState !== WebSocket.OPEN) return;
    this.over = true;
    this.stop();
    this.note('The WebSocket mock was removed or turned off: this connection stays open, but nothing answers on it any more.');
  }

  /** What the app's side has buffered without reading it (pongs, which no limit here counts). */
  checkBuffered(): void {
    if ((this.app.bufferedAmount ?? 0) > WS_MOCK_LIMITS.waitingBytes) this.overflow();
  }

  private stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.runs.clear();
  }

  private later(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private note(text: string): void {
    if (this.noted.has(text)) return; // once per connection
    this.noted.add(text);
    this.onNote(text);
  }

  // ---------------------------------------------------------------- what it says

  private answer(ask: Buffer, binary: boolean): void {
    const { replies } = this.script;
    let text: Buffer | undefined = binary || this.view ? undefined : ask;
    let read = binary || !this.view;
    /** The message as this mock may read it; undefined: it can't. */
    const seen = (): Buffer | undefined => {
      if (read) return text;
      read = true;
      const shown = ask.length > VIEW_MAX_BYTES ? undefined : this.view!(ask.toString('utf8'));
      if (shown === undefined) this.note('A message of the app is too long for this mock, or can\'t be shown to agents: a reply that looks for a text in it, or takes a value from it, does without.');
      return (text = shown === undefined ? undefined : Buffer.from(shown, 'utf8'));
    };
    const i = replies.findIndex((r, n) => this.used[n] < r.times && (!r.contains || seen()?.includes(r.contains)));
    if (i < 0) return;
    this.used[i]++;
    const { messages } = replies[i];
    this.say(messages.some((m) => m.pieces) ? this.filled(messages, seen()) : messages, true);
  }

  private repeat({ messages, everyMs, times }: NonNullable<Script['repeat']>): void {
    let round = 0;
    let busy = false;
    const next = () => {
      this.later(everyMs, () => {
        // The app is still getting the last round (a breakpoint, a slow link, delays): rounds never pile up.
        if (!busy) {
          busy = true;
          round++;
          this.say(messages, false, () => (busy = false));
        }
        if (round < times && this.readyState === WebSocket.OPEN) next();
      });
    };
    next();
  }

  /** Send `messages` in order, each after its `delayMs`; lists run side by side. `delivered`: the app has them all. */
  private say(messages: Message[], reply: boolean, delivered?: () => void): void {
    if (!messages.length) {
      delivered?.();
      return;
    }
    const run: Run = { messages, at: 0, left: messages.length, reply, delivered };
    this.runs.add(run);
    for (const m of messages) this.bytes += cost(m);
    this.goOn(run);
    if (this.waiting > WS_MOCK_LIMITS.waiting || this.bytes > WS_MOCK_LIMITS.waitingBytes) this.overflow();
  }

  /** The messages that are due, up to the next one with a delay. */
  private goOn(run: Run, waited = false): void {
    while (this.runs.has(run) && run.at < run.messages.length) {
      const m = run.messages[run.at];
      if (m.delayMs > 0 && !waited) {
        if (run.reply && !run.waiting) {
          run.waiting = true;
          this.waiting++;
        }
        this.later(m.delayMs, () => this.goOn(run, true));
        return;
      }
      waited = false;
      run.at++;
      this.toApp(m, run);
    }
    if (run.waiting) this.waiting--;
    run.waiting = false;
  }

  private toApp(m: Message, run: Run): void {
    const { app } = this;
    const delivered = () => {
      this.bytes -= cost(m);
      if (--run.left || !this.runs.delete(run)) return;
      run.delivered?.();
    };
    if (app.readyState !== WebSocket.OPEN) return delivered();
    this.emit('message', m.data, m.binary); // recorded, as a message of a server is, before it goes on
    app.send(m.data, { binary: m.binary }, delivered);
  }

  private overflow(): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.note(`The app sent messages faster than the WebSocket mock could answer (over ${WS_MOCK_LIMITS.waiting} replies or ${WS_MOCK_LIMITS.waitingBytes / MB} MB waiting); the connection was closed (1013).`);
    this.close(1013, 'Too many replies waiting');
  }

  // ---------------------------------------------------------------- {{$.id}}

  /** The messages with the values of the app's message in them. A value it doesn't have is an empty text. */
  private filled(messages: Message[], ask: Buffer | undefined): Message[] {
    let root: unknown;
    let read = false;
    /** Null: too long. */
    const values = new Map<string, string | null>();
    const valueAt = (path: string): string | null => {
      const known = values.get(path);
      if (known !== undefined) return known;
      if (!read) {
        read = true;
        try {
          if (ask && ask.length <= ASK_MAX_BYTES) root = parseJsonText(ask.toString('utf8'), ASK_MAX_VALUES);
        } catch {
          /* not JSON: no value */
        }
      }
      const hit = root === undefined ? undefined : selectPath(root, path)[0];
      let text: string | null = '';
      if (!hit) this.note(`A reply of the WebSocket mock uses {{${path.slice(0, 60)}}}, which the app's message doesn't have: it was left empty.`);
      else if (typeof hit.value === 'string') text = JSON.stringify(hit.value).slice(1, -1);
      else {
        try {
          text = stringifyJsonText(hit.value, WS_MOCK_LIMITS.messageBytes);
        } catch {
          text = null;
        }
      }
      values.set(path, text);
      return text;
    };
    const out: Message[] = [];
    let skippedMs = 0;
    let bytes = this.bytes;
    for (const m of messages) {
      const next = m.pieces ? this.fill(m.pieces, m.delayMs, valueAt) : m;
      if (!next) {
        this.note(`A reply of the WebSocket mock was not sent: with the values of the app's message in it, it is over ${WS_MOCK_LIMITS.messageBytes / 1024} KB.`);
        skippedMs += m.delayMs; // those after it keep their time
        continue;
      }
      out.push(skippedMs ? { ...next, delayMs: next.delayMs + skippedMs } : next);
      skippedMs = 0;
      if ((bytes += cost(next)) > WS_MOCK_LIMITS.waitingBytes) break; // say() closes the connection
    }
    return out;
  }

  /** Undefined: too long. The first piece that says so ends it, so many paths into one long message cost little. */
  private fill(pieces: readonly string[], delayMs: number, valueAt: (path: string) => string | null): Message | undefined {
    let text = '';
    for (let i = 0; i < pieces.length; i++) {
      const piece = i % 2 ? valueAt(pieces[i]) : pieces[i];
      if (piece === null) return undefined;
      text += piece;
      if (text.length > WS_MOCK_LIMITS.messageBytes) return undefined;
    }
    const data = Buffer.from(text, 'utf8');
    return data.length > WS_MOCK_LIMITS.messageBytes ? undefined : { data, binary: false, delayMs };
  }
}
