// The messages of an open WebSocket (CONTRACTS §26.6): send one from the panel, hold them at a breakpoint, change or
// drop them. ws-flow.ts makes one WsConnection per passed-through connection, replay-flow.ts one per replayed one.
//
// A direction a breakpoint rule asks for gets a gate: `send` of the socket its messages go to is replaced, on top of the
// throttle's (paceWebSocket), so a message is paused first and paced afterwards. A direction without such a rule keeps
// its own `send`: nothing runs per message but a counter.

import WebSocket from 'ws';
import { payloadFrame } from './frames';
import { matcherMessage, WS_HOLD_MAX_BYTES } from './rules';
import type { Decision, PacedWs } from './flow-types';
import type { Exchange, Frame, Rule, WsEdit, WsPause } from './types';
import { MB, toBuffer } from './proxy-util';
import type { ProxyContext } from './proxy-context';

type Dir = Frame['dir'];

/** What a held message costs besides its payload; counted with it, so tiny messages reach the limits too. */
export const WS_HELD_OVERHEAD_BYTES = 300;
/** Bytes held at WebSocket breakpoints across all connections. */
export const WS_HOLD_TOTAL_MAX_BYTES = 64 * MB;

/** Bytes held right now (heldCost), shared by every connection of one proxy. */
export interface WsHeldBudget {
  bytes: number;
}

interface Held {
  data: unknown;
  buf: Buffer;
  binary: boolean;
  /** Position among the messages the app / the server sent in this direction. */
  index: number;
  opts: unknown;
  cb?: () => void;
}

interface Breakpoint {
  rule: Rule;
  send: boolean;
  receive: boolean;
  /** Matcher.message in UTF-8: only text messages containing it. */
  text?: Buffer;
}

const noop = () => undefined;

const heldCost = (m: Held): number => m.buf.length + WS_HELD_OVERHEAD_BYTES;

/** One open WebSocket: `app` is the socket to the app, `server` the one to the server (none on a replayed connection). */
export class WsConnection {
  private readonly count: Record<Dir, number> = { send: 0, receive: 0 };
  private breakpoints: Breakpoint[] = [];
  private sendGate?: WsGate;
  private receiveGate?: WsGate;
  /** The gate whose first message is shown as paused, and the other one when it waits for its turn. */
  private active?: WsGate;
  private next?: WsGate;
  private timer?: NodeJS.Timeout;
  /** One side closed: nothing is held any more. */
  private closing = false;
  private done = false;

  constructor(
    private readonly px: ProxyContext,
    readonly ex: Exchange,
    private readonly sockets: {
      app: PacedWs;
      server?: PacedWs;
      /** Reset the app's connection and end the server's (abort). */
      kill: () => void;
      /** Replayed connections: the recording plays the server, and takes messages sent to it. */
      toRecording?: (data: Buffer) => void;
    },
    readonly budget: WsHeldBudget,
  ) {}

  /** Record a message that arrived; a gated one is recorded when it goes on (`WsGate.deliver`). */
  arrived(dir: Dir, data: unknown, binary: boolean): void {
    this.count[dir]++;
    const gate = dir === 'send' ? this.sendGate : this.receiveGate;
    if (gate?.open) return;
    this.record(dir, toBuffer(data), binary);
  }

  record(dir: Dir, buf: Buffer, binary: boolean, extra?: Pick<Frame, 'dropped' | 'edited' | 'injected'>): void {
    const f = payloadFrame(dir, binary ? 'binary' : 'text', buf);
    this.px.book.addFrame(this.ex, extra ? Object.assign(f, extra) : f);
  }

  lastIndex(dir: Dir): number {
    return this.count[dir] - 1;
  }

  /** The breakpoint rules for this connection, in order; follows setRules while it is open. */
  setBreakpoints(rules: readonly Rule[]): void {
    if (this.done) return;
    this.breakpoints = rules.map((rule) => {
      const phase = rule.action.kind === 'breakpoint' ? rule.action.phase : undefined;
      const text = matcherMessage(rule.match);
      return {
        rule,
        send: phase === 'request' || phase === 'both',
        receive: phase === 'response' || phase === 'both',
        ...(text !== undefined ? { text: Buffer.from(text, 'utf8') } : {}),
      };
    });
    const { app, server } = this.sockets;
    if (!server) return; // replayed: a rule would have sent this connection to the real server
    if (this.wants('send')) this.sendGate ??= new WsGate(this, 'send', server);
    if (this.wants('receive')) this.receiveGate ??= new WsGate(this, 'receive', app);
    this.retire();
  }

  private wants(dir: Dir): boolean {
    return this.breakpoints.some((b) => b[dir]);
  }

  /** Take out gates no rule needs any more, once nothing waits in them. */
  retire(): void {
    if (this.sendGate && !this.sendGate.size && !this.wants('send')) {
      this.sendGate.remove();
      this.sendGate = undefined;
    }
    if (this.receiveGate && !this.receiveGate.size && !this.wants('receive')) {
      this.receiveGate.remove();
      this.receiveGate = undefined;
    }
  }

  /** The first rule that pauses this message. */
  breakpointFor(dir: Dir, m: Held): Rule | undefined {
    if (this.closing) return undefined;
    for (const b of this.breakpoints) {
      // `byAgent`: which message is held would tell an agent what is in it (CONTRACTS §27.4). No tool offers the text; none may.
      if (!b[dir] || (b.text && (b.rule.byAgent || m.binary || !m.buf.includes(b.text)))) continue;
      if (this.px.ruleSpent(b.rule)) continue;
      return b.rule;
    }
    return undefined;
  }

  /** Show `m` as paused. False: the other direction is paused now, this gate's turn comes after it. */
  hold(gate: WsGate, m: Held, rule: Rule): boolean {
    if (this.active) {
      this.next = gate;
      return false;
    }
    const { ex, px } = this;
    this.active = gate;
    gate.holding = true;
    px.countHit(rule); // `times` counts paused messages: a connection may stay open for the whole session
    ex.matchedRuleId ??= rule.id;
    const phase = gate.dir === 'send' ? 'request' : 'response';
    ex.state = `paused-${phase}`;
    ex.pausedAt = Date.now();
    ex.pauseDeadline = ex.pausedAt + px.breakpointTimeoutMs;
    const pause: WsPause = { dir: gate.dir, index: m.index, kind: m.binary ? 'binary' : 'text', size: m.buf.length };
    if (m.binary) pause.base64 = m.buf.toString('base64');
    else pause.text = m.buf.toString('utf8');
    ex.wsPause = pause;
    const settle = (d: Decision) => {
      if (px.paused.get(ex.id)?.settle !== settle) return;
      this.endPause();
      // Not live any more: finish() took care of what was held.
      if (d.kind === 'abort') this.abort();
      else if (d.kind === 'resume') this.resumed(gate, d.edit as WsEdit | undefined);
    };
    this.timer = setTimeout(() => settle({ kind: 'resume' }), px.breakpointTimeoutMs);
    this.timer.unref?.();
    px.paused.set(ex.id, { phase, settle });
    px.book.emitChange(ex);
    return true;
  }

  /** The held message is decided: off the exchange, out of `paused`. */
  private endPause(): void {
    const { ex, px } = this;
    if (!this.active) return;
    this.active.holding = false;
    this.active = undefined;
    clearTimeout(this.timer);
    px.paused.delete(ex.id);
    px.book.addPhase(ex, 'pausedMs', Date.now() - (ex.pausedAt ?? Date.now()));
    delete ex.pausedAt;
    delete ex.pauseDeadline;
    delete ex.wsPause;
    if (!this.done) ex.state = 'pending';
  }

  private resumed(gate: WsGate, edit: WsEdit | undefined): void {
    gate.goOn(edit);
    this.px.book.emitChange(this.ex);
    this.turn(gate);
  }

  /** After a pause: the direction that waited for its turn first, then the one that was paused. */
  turn(gate: WsGate): void {
    const other = this.next;
    this.next = undefined;
    if (other && other !== gate) other.pump();
    gate.pump();
  }

  /** Too much waits behind a breakpoint: this direction goes on unchanged. */
  overflow(gate: WsGate, note: string): void {
    const paused = this.active === gate;
    if (paused) this.endPause();
    if (this.next === gate) this.next = undefined;
    this.px.book.addNote(this.ex, note);
    gate.flush();
    if (paused) this.px.book.emitChange(this.ex);
    this.turn(gate);
  }

  /** One side closes (or failed): what is held goes on first, unchanged, and nothing is held from now on. */
  letGo(): void {
    if (this.closing || this.done) return;
    this.closing = true;
    const paused = !!this.active;
    this.endPause();
    this.next = undefined;
    this.sendGate?.flush();
    this.receiveGate?.flush();
    if (paused) this.px.book.emitChange(this.ex);
  }

  /** finish(): the exchange ends (proxy stopped, aborted); what is still held was never delivered. */
  ended(): void {
    if (this.done) return;
    this.done = true;
    this.endPause();
    this.next = undefined;
    for (const g of [this.sendGate, this.receiveGate]) {
      g?.discard();
      g?.remove();
    }
    this.sendGate = this.receiveGate = undefined;
  }

  private abort(): void {
    this.ex.error = 'Aborted at a breakpoint.';
    this.px.book.finish(this.ex, 'aborted');
    this.sockets.kill();
  }

  /** `sendWsMessage`: goes out at once, also past messages held at a breakpoint (the user is looking at them). */
  inject(to: 'app' | 'server', buf: Buffer, binary: boolean): void {
    const { app, server, toRecording } = this.sockets;
    const open = (s: PacedWs | undefined) => !s || s.readyState === WebSocket.OPEN;
    if (this.closing || !open(app) || !open(server)) throw new Error('This WebSocket is closing; the message was not sent.');
    const dir = to === 'server' ? 'send' : 'receive';
    this.record(dir, buf, binary, { injected: true });
    if (to === 'server' && !server) return toRecording?.(buf);
    const gate = to === 'server' ? this.sendGate : this.receiveGate;
    if (gate) gate.pass(buf, { binary }, noop);
    else (to === 'server' ? server! : app).send(buf, { binary }, noop);
  }

  note(text: string): void {
    this.px.book.addNote(this.ex, text);
  }
}

/** One direction with a breakpoint: messages go to `target` in order, the first may be held (WsConnection.hold). */
class WsGate {
  holding = false;
  /** Waiting messages from `head` on (the first is the held one); a head index, since shift() copies a long array. */
  private queue: Array<Held | undefined> = [];
  private head = 0;
  private bytes = 0;
  private pumping = false;
  /** The target's own (throttled or plain) send: past the breakpoint. */
  readonly pass: PacedWs['send'];
  private readonly restore: Array<() => void> = [];

  constructor(
    private readonly conn: WsConnection,
    readonly dir: Dir,
    private readonly target: PacedWs,
  ) {
    this.pass = target.send.bind(target);
    const close = target.close.bind(target);
    this.replace('send', (data, opts, cb) => this.message(data, opts, typeof opts === 'function' ? opts : cb));
    // Also called by `ws` itself when that side's close frame arrives, before it answers with its own.
    this.replace('close', (code, reason) => {
      conn.letGo();
      close(code, reason);
    });
  }

  private replace<K extends 'send' | 'close'>(key: K, fn: PacedWs[K]): void {
    const { target } = this;
    const own = Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
    target[key] = fn;
    this.restore.push(() => {
      if (own) target[key] = own;
      else delete (target as Partial<PacedWs>)[key]; // back to the class's method
    });
  }

  remove(): void {
    for (const undo of this.restore) undo();
    this.restore.length = 0;
  }

  get size(): number {
    return this.queue.length - this.head;
  }

  /** mockttp's pipe only forwards to an open socket (then `message` records); else the message is recorded on arrival. */
  get open(): boolean {
    return this.target.readyState === WebSocket.OPEN;
  }

  private message(data: unknown, opts: unknown, cb: unknown): void {
    const m: Held = {
      data,
      buf: toBuffer(data),
      binary: (opts as { binary?: boolean } | undefined)?.binary === true,
      index: this.conn.lastIndex(this.dir),
      opts,
      ...(typeof cb === 'function' ? { cb: cb as () => void } : {}),
    };
    if (!this.size && !this.conn.breakpointFor(this.dir, m)) return this.deliver(m);
    const { budget } = this.conn;
    this.queue.push(m);
    this.bytes += heldCost(m);
    budget.bytes += heldCost(m);
    if (m.buf.length > WS_HOLD_MAX_BYTES) return this.conn.overflow(this, `A message over ${WS_HOLD_MAX_BYTES / MB} MB can't be held at a breakpoint; it went on unchanged.`);
    // One message alone may have the full size: its overhead doesn't count against it.
    if (this.size > 1 && this.bytes > WS_HOLD_MAX_BYTES) return this.conn.overflow(this, `More than ${WS_HOLD_MAX_BYTES / MB} MB of messages waited at a breakpoint; they went on unchanged.`);
    if (budget.bytes > WS_HOLD_TOTAL_MAX_BYTES) {
      return this.conn.overflow(this, `More than ${WS_HOLD_TOTAL_MAX_BYTES / MB} MB of WebSocket messages are held at breakpoints; those of this connection went on unchanged.`);
    }
    this.pump();
  }

  /** Deliver what doesn't match a breakpoint, up to the first message that does. A loop: a listener may resume at once. */
  pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.size && !this.holding) {
        const m = this.queue[this.head]!;
        const rule = this.conn.breakpointFor(this.dir, m);
        if (!rule) this.deliver(this.shift());
        else if (!this.conn.hold(this, m, rule)) break;
      }
    } finally {
      this.pumping = false;
    }
    if (!this.size) this.conn.retire();
  }

  /** The held message was decided. */
  goOn(edit: WsEdit | undefined): void {
    this.deliver(this.shift(), edit);
  }

  /** Everything that waits goes on, unchanged. */
  flush(): void {
    while (this.size) this.deliver(this.shift());
  }

  /** Everything that waits is recorded as never delivered. */
  discard(): void {
    while (this.size) {
      const m = this.shift();
      this.conn.record(this.dir, m.buf, m.binary, { dropped: true });
    }
  }

  private shift(): Held {
    const m = this.queue[this.head]!;
    this.queue[this.head++] = undefined;
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    }
    this.bytes -= heldCost(m);
    this.conn.budget.bytes -= heldCost(m);
    return m;
  }

  /** Record what is really delivered, and deliver it. */
  private deliver(m: Held, edit?: WsEdit): void {
    const { conn, dir } = this;
    if (edit?.drop || !this.open) {
      if (!edit?.drop) conn.note('A message held at a breakpoint was never delivered: the connection had closed.');
      conn.record(dir, m.buf, m.binary, { dropped: true });
      m.cb?.();
      return;
    }
    const changed = edit && editedMessage(m, edit);
    if (changed) {
      conn.record(dir, changed.buf, changed.binary, { edited: true });
      this.pass(changed.buf, { binary: changed.binary }, m.cb);
      return;
    }
    conn.record(dir, m.buf, m.binary);
    this.pass(m.data, m.opts, m.cb);
  }
}

/** The message an edit makes of `m`, or undefined when it says the same (then the original bytes go on). */
function editedMessage(m: Held, edit: WsEdit): { buf: Buffer; binary: boolean } | undefined {
  if (edit.text !== undefined) {
    // Compared as it was shown: text that wasn't valid UTF-8 goes on as it came unless it was really changed.
    if (!m.binary && edit.text === m.buf.toString('utf8')) return undefined;
    return { buf: Buffer.from(edit.text, 'utf8'), binary: false };
  }
  if (edit.base64 === undefined) return undefined;
  const buf = Buffer.from(edit.base64, 'base64');
  return m.binary && buf.equals(m.buf) ? undefined : { buf, binary: true };
}
