// CONTRACTS §26.2: Flutter's structured errors over our own VM-service WebSocket: the events' mapping, the feed that
// keeps the connection, and what the session watcher does with it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFlutterErrorFeed, RECONNECT_MS, STRUCTURED_ERRORS_RPC } from '../../src/vm/flutterErrors';
import { connectWsTransport, MAX_FLUTTER_ERROR_CHARS, type VmTransport, type VmTransportEvent, type WebSocketLike } from '../../src/vm/transport';
import type { VmHostDeps } from '../../src/vm/types';
import { createSessionWatcher } from '../../src/vm/watcher';

type Answer = unknown | ((params: Record<string, unknown>) => unknown);

/** A VM service behind a fake WebSocket. An Error answer is an RPC error, with its `code`. */
class FakeWs implements WebSocketLike {
  static all: FakeWs[] = [];
  static refuse = 0;
  static answers: Record<string, Answer> = {};
  readyState = 0;
  sent: { method: string; params: Record<string, unknown> }[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeWs.all.push(this);
    setTimeout(() => (FakeWs.refuse > 0 ? (FakeWs.refuse--, this.onerror?.({})) : ((this.readyState = 1), this.onopen?.({}))), 0);
  }
  send(data: string): void {
    const m = JSON.parse(data) as { id: string; method: string; params: Record<string, unknown> };
    this.sent.push({ method: m.method, params: m.params });
    const a = FakeWs.answers[m.method];
    const v = typeof a === 'function' ? (a as (p: Record<string, unknown>) => unknown)(m.params) : a;
    const reply = v instanceof Error ? { id: m.id, error: { code: (v as { code?: number }).code ?? 113, message: v.message } } : { id: m.id, result: v ?? { type: 'Success' } };
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', ...reply }) }), 0);
  }
  notify(streamId: string, event: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: 'streamNotify', params: { streamId, event } }) });
  }
  error(n: number, timestamp = n): void {
    this.notify('Extension', { type: 'Event', kind: 'Extension', extensionKind: 'Flutter.Error', timestamp, extensionData: { description: `error ${n}` } });
  }
  switched(value: string, extension = STRUCTURED_ERRORS_RPC): void {
    this.notify('Extension', { type: 'Event', kind: 'Extension', extensionKind: 'Flutter.ServiceExtensionStateChanged', timestamp: 1, extensionData: { extension, value } });
  }
  registered(isolateId: string, extensionRPC = STRUCTURED_ERRORS_RPC): void {
    this.notify('Isolate', { type: 'Event', kind: 'ServiceExtensionAdded', extensionRPC, isolate: { id: isolateId, name: 'main' } });
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

const URI = 'ws://127.0.0.1:5000/tok=/ws';
const rpcError = (message: string, code: number) => Object.assign(new Error(message), { code });
const run = (ms = 20) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  FakeWs.all = [];
  FakeWs.refuse = 0;
  FakeWs.answers = {
    getVM: { type: 'VM', isolates: [{ id: 'isolates/1', name: 'main', isSystemIsolate: false }, { id: 'isolates/0', name: 'vm-service', isSystemIsolate: true }] },
    [STRUCTURED_ERRORS_RPC]: { enabled: 'true' },
  };
});
afterEach(() => vi.useRealTimers());

describe('the Extension stream of the WebSocket transport', () => {
  async function open() {
    const p = connectWsTransport(URI, FakeWs, { streams: ['Extension'] });
    await run();
    const events: VmTransportEvent[] = [];
    (await p).onEvent((e) => events.push(e));
    return { ws: FakeWs.all[0], events };
  }

  it('passes on Flutter.Error with its raw data, and a switched service extension; nothing else', async () => {
    const { ws, events } = await open();
    expect(ws.sent).toEqual([{ method: 'streamListen', params: { streamId: 'Extension' } }]);
    ws.error(1, 1000);
    ws.switched('false');
    for (const extensionKind of ['Flutter.Frame', 'Flutter.Navigation', 'my.app.event', 7, undefined]) ws.notify('Extension', { extensionKind, extensionData: { a: 1 } });
    for (const extensionData of [undefined, null, 'text', 5]) ws.notify('Extension', { extensionKind: 'Flutter.Error', extensionData });
    ws.notify('Extension', { extensionKind: 'Flutter.ServiceExtensionStateChanged', extensionData: { extension: 7 } });
    ws.notify('Extension', { extensionKind: 'Flutter.Error', extensionData: { description: 'x' }, timestamp: 'soon' });
    expect(events).toEqual([
      { kind: 'flutter-error', data: { description: 'error 1' }, at: 1000 },
      { kind: 'extension-state', rpc: STRUCTURED_ERRORS_RPC, value: 'false' },
      { kind: 'flutter-error', data: { description: 'x' }, at: undefined },
    ]);
  });

  it('an event over the limit is not parsed; a large answer to a call still is', async () => {
    const { ws, events } = await open();
    const parse = vi.spyOn(JSON, 'parse');
    const text = 'x'.repeat(MAX_FLUTTER_ERROR_CHARS);
    try {
      ws.notify('Extension', { extensionKind: 'Flutter.Error', extensionData: { text } });
      expect(parse).not.toHaveBeenCalled();
      expect(events).toEqual([{ kind: 'flutter-error-too-large', chars: expect.any(Number) }]);
      ws.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', id: '999', result: { text } }) });
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('the feed of structured errors', () => {
  function feed(connect: () => Promise<VmTransport> = () => connectWsTransport(URI, FakeWs, { streams: [] })) {
    const errors: unknown[] = [];
    const on: boolean[] = [];
    const logs: string[] = [];
    const f = createFlutterErrorFeed({ connect, onError: (d) => errors.push((d as { description: string }).description), onSubscribed: (v) => on.push(v), log: (m) => logs.push(m) });
    return { f, errors, on, logs };
  }

  it('listens to both streams before it asks the app whether it posts them', async () => {
    const { f, on, errors } = feed();
    f.start();
    f.start(); // once only
    await run();
    expect(FakeWs.all).toHaveLength(1);
    expect(FakeWs.all[0].sent).toEqual([
      { method: 'streamListen', params: { streamId: 'Isolate' } },
      { method: 'streamListen', params: { streamId: 'Extension' } },
      { method: 'streamListen', params: { streamId: 'Debug' } },
      { method: 'getVM', params: {} },
      { method: STRUCTURED_ERRORS_RPC, params: { isolateId: 'isolates/1' } },
    ]);
    expect(on).toEqual([true]);
    FakeWs.all[0].error(1);
    expect(errors).toEqual(['error 1']);
    f.stop();
    expect(on).toEqual([true, false]);
    expect(FakeWs.all[0].readyState).toBe(3);
    await run(60_000);
    expect(FakeWs.all).toHaveLength(1); // no new connection after a stop
  });

  it('is never on where the app does not post them: no-debug (off), profile and plain Dart (not registered), an odd answer', async () => {
    for (const answer of [{ enabled: 'false' }, rpcError('Unknown method', -32601), {}, 'yes']) {
      FakeWs.answers[STRUCTURED_ERRORS_RPC] = answer;
      const { f, on, logs } = feed();
      f.start();
      await run();
      f.stop();
      expect(on).toEqual([]);
      expect(logs).toEqual([]);
    }
  });

  it('an app that starts later, a hot restart, and a tool that switches them', async () => {
    FakeWs.answers.getVM = { type: 'VM', isolates: [] };
    const { f, on } = feed();
    f.start();
    await run();
    const ws = FakeWs.all[0];
    expect(on).toEqual([]);
    ws.registered('isolates/7', 'ext.flutter.debugPaint');
    await run();
    expect(on).toEqual([]);
    ws.registered('isolates/7');
    await run();
    expect(on).toEqual([true]);
    ws.registered('isolates/8'); // hot restart: the same answer changes nothing
    await run();
    expect(on).toEqual([true]);
    ws.switched('false', 'ext.flutter.debugPaint');
    expect(on).toEqual([true]);
    ws.switched('false');
    ws.switched('true');
    expect(on).toEqual([true, false, true]);
    ws.switched('false');
    ws.error(1); // it posts them after all
    expect(on).toEqual([true, false, true, false, true]);
    f.stop();
  });

  it('takes the history DDS sends on the first connection, and not again after a reconnect', async () => {
    const { f, on, errors } = feed();
    // DDS sends what it kept while it answers `streamListen`.
    let history = [1, 2];
    FakeWs.answers.streamListen = (p: Record<string, unknown>) => {
      if (p.streamId === 'Extension') for (const n of history) FakeWs.all.at(-1)!.error(n);
      return undefined;
    };
    f.start();
    await run();
    expect(errors).toEqual(['error 1', 'error 2']);
    FakeWs.all[0].error(3);
    FakeWs.all[0].error(3); // two in one tick of the clock are two
    expect(errors).toEqual(['error 1', 'error 2', 'error 3', 'error 3']);
    history = [1, 2, 3, 3, 4];
    FakeWs.all[0].close();
    expect(on).toEqual([true, false]);
    await run(RECONNECT_MS[0] + 20);
    expect(errors).toEqual(['error 1', 'error 2', 'error 3', 'error 3', 'error 4']);
    expect(on).toEqual([true, false, true]);
    f.stop();
  });

  it('gives up after three new connections in a session; false meanwhile', async () => {
    FakeWs.refuse = 100;
    const { f, on, logs } = feed();
    f.start();
    await run(60_000);
    expect(FakeWs.all).toHaveLength(1 + RECONNECT_MS.length);
    expect(on).toEqual([]);
    expect(logs).toHaveLength(1 + RECONNECT_MS.length);
    expect(logs[0]).toContain('come from the console only');
    f.stop();
  });

  it('a VM service without the stream: one line, closed, no retry; a stream that is already ours is fine', async () => {
    FakeWs.answers.streamListen = (p: Record<string, unknown>) => (p.streamId === 'Extension' ? rpcError('nope', -32602) : undefined);
    const a = feed();
    a.f.start();
    await run(60_000);
    expect(a.on).toEqual([]);
    expect(a.logs).toHaveLength(1);
    expect(FakeWs.all).toHaveLength(1);
    expect(FakeWs.all[0].readyState).toBe(3);
    FakeWs.answers.streamListen = rpcError('Stream already subscribed', 103);
    const b = feed();
    b.f.start();
    await run();
    expect(b.on).toEqual([true]);
    b.f.stop();
  });

  it('stopped while connecting: the connection is closed, nothing is told', async () => {
    const { f, on } = feed();
    f.start();
    f.stop();
    await run(60_000);
    expect(FakeWs.all).toHaveLength(1);
    expect(FakeWs.all[0].readyState).toBe(3);
    expect(FakeWs.all[0].sent).toEqual([]);
    expect(on).toEqual([]);
  });

  it('says once that an error was too large', async () => {
    const { f, logs, errors } = feed();
    f.start();
    await run();
    const text = 'x'.repeat(MAX_FLUTTER_ERROR_CHARS);
    for (let i = 0; i < 2; i++) FakeWs.all[0].notify('Extension', { extensionKind: 'Flutter.Error', extensionData: { text } });
    expect(errors).toEqual([]);
    expect(logs).toEqual(['a Flutter error of 1024 KB was left out (too large)']);
    f.stop();
  });
});

describe('the session watcher', () => {
  const mainOnly = { type: 'VM', isolates: [{ id: 'isolates/1', name: 'main', isSystemIsolate: false }] };
  /** Dart-Code's debug adapter answers, so the watcher itself needs no WebSocket. */
  const dap = async (_cmd: string, args: unknown) => ((args as { method: string }).method === 'getVM' ? mainOnly : { name: 'main', extensionRPCs: [] });

  function host(over: Partial<VmHostDeps> = {}, isolates: 'intercept' | 'warn' = 'warn') {
    const errors: [string, unknown][] = [];
    const on: [string, boolean][] = [];
    const logs: string[] = [];
    const w = createSessionWatcher({
      record: () => [],
      update: () => undefined,
      setWarnings: () => undefined,
      log: (m) => logs.push(m),
      nativeClients: () => 'off',
      backgroundIsolates: () => isolates,
      webSocket: FakeWs,
      onFlutterError: (id, d) => errors.push([id, d]),
      onStructuredErrors: (id, v) => on.push([id, v]),
      ...over,
    });
    const start = async (uri = URI) => {
      w.sessionStarted('s1', dap);
      await w.attach({ sessionId: 's1' });
      w.customEvent('s1', 'dart.debuggerUris', { vmServiceUri: uri }, dap);
      await run();
    };
    /** The connections that listen to the Extension stream. */
    const feeds = () => FakeWs.all.filter((s) => s.sent.some((m) => m.params.streamId === 'Extension'));
    return { w, errors, on, logs, start, feeds };
  }

  it('its own connection beside the debug adapter, whatever the background-isolate setting is', async () => {
    for (const isolates of ['warn', 'intercept'] as const) {
      FakeWs.all = [];
      const h = host({}, isolates);
      await h.start();
      expect(h.logs.join('\n')).toContain("watching via Dart-Code's debug adapter");
      expect(h.feeds()).toHaveLength(1);
      expect(h.on).toEqual([['s1', true]]);
      h.feeds()[0].error(1);
      expect(h.errors).toEqual([['s1', { description: 'error 1' }]]);
      h.w.customEvent('s1', 'dart.debuggerUris', { vmServiceUri: URI }, dap); // told twice, connected once
      await run();
      expect(h.feeds()).toHaveLength(1);
      h.w.detach('s1');
      expect(h.on.at(-1)).toEqual(['s1', false]);
      expect(h.feeds()[0].readyState).toBe(3);
      h.w.dispose();
    }
  });

  it('the debugger stops the app at an error, at a breakpoint, by hand; it runs again', async () => {
    const stops: [string, string | undefined][] = [];
    const h = host({ onStopped: (id, why) => stops.push([id, why]) });
    await h.start();
    const debug = (kind: string, id: string | undefined = 'isolates/1') => h.feeds()[0].notify('Debug', { type: 'Event', kind, isolate: { id, name: 'main' } });
    const seen = () => stops.splice(0).map(([id, why]) => `${id} ${why}`);
    for (const kind of ['PauseStart', 'PauseExit', 'PausePostRequest', 'BreakpointAdded', 'Inspect', 'Resume']) debug(kind); // every isolate starts and ends so
    expect(seen()).toEqual([]);
    debug('PauseException');
    debug('PauseException');
    debug('Resume');
    expect(seen()).toEqual(['s1 exception', 's1 undefined']);
    debug('PauseBreakpoint');
    debug('PauseException', 'isolates/2'); // two at once: the error is told
    debug('Resume', 'isolates/2');
    debug('Resume');
    expect(seen()).toEqual(['s1 other', 's1 exception', 's1 other', 's1 undefined']);
    debug('PauseInterrupted');
    h.feeds()[0].notify('Isolate', { kind: 'IsolateExit', isolate: { id: 'isolates/1' } }); // a hot restart ends it
    expect(seen()).toEqual(['s1 other', 's1 undefined']);
    debug('PauseException'); // told after its end (a page that was loaded again): nothing would take it back
    expect(seen()).toEqual([]);
    debug('PauseException', 'isolates/3');
    h.w.detach('s1');
    expect(seen()).toEqual(['s1 exception', 's1 undefined']);
    h.w.dispose();
  });

  it('a lost connection says "runs"; the next one asks', async () => {
    const stops: (string | undefined)[] = [];
    const h = host({ onStopped: (_, why) => stops.push(why) });
    await h.start();
    h.feeds()[0].notify('Debug', { kind: 'PauseException', isolate: { id: 'isolates/1' } });
    expect(FakeWs.all[0].sent.some((m) => m.method === 'getIsolate')).toBe(false);
    FakeWs.answers.getIsolate = { type: 'Isolate', pauseEvent: { kind: 'PauseException' } };
    h.feeds()[0].close();
    expect(stops).toEqual(['exception', undefined]);
    await run(RECONNECT_MS[0] + 20);
    expect(stops).toEqual(['exception', undefined, 'exception']);
    h.w.dispose();
  });

  it('an app without a Debug stream still tells its errors', async () => {
    FakeWs.answers.streamListen = (p: Record<string, unknown>) => (p.streamId === 'Debug' ? rpcError('no such stream', 100) : { type: 'Success' });
    const h = host();
    await h.start();
    h.feeds()[0].error(1);
    expect(h.on).toEqual([['s1', true]]);
    expect(h.errors).toHaveLength(1);
    h.w.dispose();
  });

  it('none without a listener, or with the setting off or unreadable', async () => {
    const throws = () => {
      throw new Error('no settings');
    };
    for (const over of [{ onFlutterError: undefined }, { appErrors: () => false }, { appErrors: throws }]) {
      FakeWs.all = [];
      const h = host(over);
      await h.start();
      expect(FakeWs.all).toEqual([]);
      expect(h.on).toEqual([]);
      h.w.dispose();
    }
    const h = host({ appErrors: () => true });
    await h.start();
    expect(h.feeds()).toHaveLength(1);
    h.w.dispose();
  });

  it('app errors turned on while the app runs: connected then, once', async () => {
    let on = false;
    const h = host({ appErrors: () => on });
    await h.start();
    h.w.sessionStarted('not ours', dap);
    h.w.appErrorsChanged();
    await run();
    expect(h.feeds()).toHaveLength(0);
    on = true;
    h.w.appErrorsChanged();
    h.w.appErrorsChanged();
    await run();
    expect(h.feeds()).toHaveLength(1);
    expect(h.on).toEqual([['s1', true]]);
    h.w.dispose();
  });

  it('this machine only, and the address (it holds a token) is never logged', async () => {
    const away = host();
    await away.start('ws://192.0.2.10:5000/tok=/ws');
    expect(FakeWs.all).toEqual([]);
    away.w.dispose();
    FakeWs.refuse = 100;
    const h = host();
    await h.start();
    await run(60_000);
    expect(h.logs.join('\n')).toContain('Flutter errors come from the console only');
    expect([...away.logs, ...h.logs].join('\n')).not.toMatch(/tok=|5000|192\.0\.2/);
    expect(h.on).toEqual([]);
    h.w.dispose();
  });

  it('a listener that throws costs nothing', async () => {
    let calls = 0;
    const boom = () => {
      calls++;
      throw new Error('boom');
    };
    const h = host({ onFlutterError: boom, onStructuredErrors: boom });
    await h.start();
    h.feeds()[0].error(1);
    h.feeds()[0].error(2);
    expect(calls).toBe(3);
    h.w.sessionEnded('s1');
    expect(h.feeds()[0].readyState).toBe(3);
    h.w.dispose();
  });
});
