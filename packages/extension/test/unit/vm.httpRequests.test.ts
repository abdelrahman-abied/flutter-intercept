// CONTRACTS §28.1: the app's own list of requests, read once when somebody asks (`VmWatcher.httpRequests`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BYPASS_WINDOW_MS, createVmSessionCore, HTTP_LIST_MS, type NativeClientsMode } from '../../src/vm/core';
import type { ProfileEntry } from '../../src/vm/profile';
import type { VmTransport, VmTransportEvent } from '../../src/vm/transport';

const LOG = 'ext.dart.io.httpEnableTimelineLogging';
const LIST = 'ext.dart.io.getHttpProfile';
const MAIN = 'isolates/1';
const PORT = 9123;

let n = 0;
type Over = { traced?: boolean; proxy?: number; error?: string; open?: boolean; method?: string };
const entry = (uri: string, o: Over = {}): ProfileEntry => ({
  id: String(++n),
  method: o.method ?? 'GET',
  uri,
  startTime: Date.now() * 1000,
  endTime: Date.now() * 1000 + 1,
  request: { headers: o.traced ? { 'x-fi-id': ['a-1'] } : {}, ...(o.proxy ? { proxyDetails: { host: 'localhost', port: o.proxy } } : {}), ...(o.error ? { error: o.error } : {}) },
  ...(o.open || o.error ? {} : { response: { statusCode: 200, startTime: Date.now() * 1000 + 2, endTime: Date.now() * 1000 + 3 } }),
});
const native = (pkg?: string): ProfileEntry => ({ id: `from_package/${++n}`, method: 'GET', uri: 'https://native.example/', startTime: 1, request: { ...(pkg ? { connectionInfo: { package: `package:${pkg}` } } : {}) }, response: {} });

function app(o: { routed?: boolean; mode?: NativeClientsMode; isolates?: string[]; windowMs?: number } = {}) {
  /** What the VM has, by isolate. */
  const on = new Map<string, boolean>();
  const entries = new Map<string, ProfileEntry[]>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const silent = new Set<string>();
  let gone: string | undefined;
  let emit: (e: VmTransportEvent) => void = () => undefined;
  const ids = o.isolates ?? [MAIN];
  const transport: VmTransport = {
    kind: 'dap',
    async call(method, params = {}) {
      calls.push({ method, params });
      const id = String(params.isolateId);
      if (method === 'getVM') return { isolates: ids.map((i) => ({ id: i, name: i === MAIN ? 'main' : 'worker' })) };
      if (method === 'getIsolate') return { id, name: id === MAIN ? 'main' : 'worker', extensionRPCs: [LOG, LIST], libraries: [{ uri: 'package:app/main.dart' }] };
      if (silent.has(id)) return new Promise(() => undefined);
      if (id === gone) throw new Error('Collected');
      if (method === LOG) {
        if (params.enabled === undefined) return { type: 'HttpTimelineLoggingState', enabled: on.get(id) === true };
        on.set(id, params.enabled === 'true');
        return { type: 'Success' };
      }
      if (method === LIST) return { type: 'HttpProfile', timestamp: Date.now() * 1000, requests: entries.get(id) ?? [] };
      throw new Error(method);
    },
    onEvent(l) {
      emit = l;
      return () => undefined;
    },
    close: () => undefined,
  };
  const core = createVmSessionCore('session-1', {
    record: () => [],
    update: () => undefined,
    setWarnings: () => undefined,
    log: () => undefined,
    nativeClients: () => o.mode ?? 'profile',
    ...(o.routed ? { nativeRouted: () => true } : {}),
    isOurProxy: (_h, p) => p === PORT,
    proxySaw: () => undefined,
    ...(o.windowMs !== undefined ? { bypassWindowMs: o.windowMs } : {}),
  });
  return {
    core, calls, on, silent, entries,
    start: () => core.start(transport),
    has: (list: ProfileEntry[], id = MAIN) => void entries.set(id, list),
    exit: (id: string) => (gone = id, emit({ kind: 'isolate-exit', isolateId: id } as VmTransportEvent)),
    collected: (id: string) => (gone = id),
    turnedOn: () => calls.filter((c) => c.method === LOG && c.params.enabled === 'true').length,
  };
}

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('for how long the list was kept', () => {
  it('since it was turned on; an empty list then says that nothing was sent', async () => {
    const a = app();
    await a.start();
    await pass(12_000);
    expect(await a.core.httpRequests()).toEqual({ keptMs: 12_000, around: [], native: [], failed: 0, pending: 0, through: 0 });
  });

  it('0 once the window is over; the question turns it on again, for the next one', async () => {
    const a = app();
    await a.start();
    await pass(BYPASS_WINDOW_MS + 30_000);
    expect(a.on.get(MAIN)).toBe(false);
    expect((await a.core.httpRequests())!.keptMs).toBe(0);
    await pass(7000);
    expect(a.on.get(MAIN)).toBe(true);
    expect((await a.core.httpRequests())!.keptMs).toBe(7000);
    await pass(BYPASS_WINDOW_MS + 5000); // and off again by itself
    expect(a.on.get(MAIN)).toBe(false);
  });

  it('0 when somebody else turned it off, whatever we think', async () => {
    const a = app();
    await a.start();
    await pass(10_000);
    a.on.set(MAIN, false);
    expect((await a.core.httpRequests())!.keptMs).toBe(0);
  });

  it('with nativeClients "off" it is read but never turned on', async () => {
    const a = app({ mode: 'off' });
    await a.start();
    await pass(10_000);
    expect((await a.core.httpRequests())!.keptMs).toBe(0);
    await pass(10_000);
    expect(a.turnedOn()).toBe(0);
    a.on.set(MAIN, true); // DevTools: since when, nobody knows
    expect((await a.core.httpRequests())!.keptMs).toBe(0);
  });

  it('the shortest of all isolates; one that does not answer in time may have sent something', async () => {
    const a = app({ isolates: [MAIN, 'isolates/2'] });
    await a.start();
    await pass(10_000);
    expect((await a.core.httpRequests())!.keptMs).toBe(10_000);
    a.silent.add('isolates/2');
    const asked = a.core.httpRequests();
    await pass(HTTP_LIST_MS);
    expect((await asked)!.keptMs).toBe(0);
  });
});

describe('what it cannot tell', () => {
  it('the main isolate does not answer (a breakpoint), is gone, or there is no connection yet', async () => {
    const a = app();
    expect(await a.core.httpRequests()).toBeUndefined();
    await a.start();
    a.silent.add(MAIN);
    const asked = a.core.httpRequests();
    await pass(HTTP_LIST_MS);
    expect(await asked).toBeUndefined();
    a.silent.clear();
    a.collected(MAIN);
    expect(await a.core.httpRequests()).toBeUndefined();
    a.core.stop();
    expect(await a.core.httpRequests()).toBeUndefined();
  });
});

describe('what was sent', () => {
  const ask = async (list: ProfileEntry[], saw?: (q: { url: string }) => boolean | undefined) => {
    const a = app({ mode: 'off' });
    await a.start();
    a.has(list);
    return (await a.core.httpRequests(saw))!;
  };

  it('https: through our proxy, through none, through another one', async () => {
    const r = await ask([entry('https://ok.example/', { proxy: PORT, traced: true }), entry('https://own.example/a'), entry('https://own.example/b'), entry('https://sock.example/', { traced: true }), entry('https://corp.example/', { proxy: 8080 })]);
    expect(r.through).toBe(1);
    expect(r.around).toEqual([{ host: 'corp.example', own: true }, { host: 'sock.example', own: false }, { host: 'own.example', own: true }]);
  });

  it('whose client it was is not known when no request has our mark', async () => {
    expect((await ask([entry('https://a.example/')])).around).toEqual([{ host: 'a.example', own: false }]);
  });

  it('plain http: only the proxy knows; when it cannot tell, nobody is blamed', async () => {
    const list = [entry('http://a.example/', { traced: true })];
    expect((await ask(list, () => false)).around).toEqual([{ host: 'a.example', own: false }]);
    expect(await ask(list, () => true)).toMatchObject({ around: [], through: 1 });
    expect(await ask(list, () => undefined)).toMatchObject({ around: [], through: 1 });
    expect(await ask(list, () => { throw new Error('x'); })).toMatchObject({ around: [], through: 1 });
  });

  it('failed and waiting ones, unless they are with the proxy', async () => {
    const list = [entry('https://a.example/', { error: 'SocketException' }), entry('https://a.example/', { error: 'HttpException', proxy: PORT }), entry('http://a.example/w', { open: true }), entry('http://b.example/w', { open: true })];
    expect(await ask(list, (q) => q.url.includes('b.example') || undefined)).toMatchObject({ failed: 1, pending: 1, through: 2, around: [] });
  });

  it('native clients by name; our own trace channel, tunnels and rubbish count for nothing', async () => {
    const r = await ask([native('cronet_http'), native('cronet_http'), native(), entry('http://trace.flutter-intercept.invalid/v1/traces', { method: 'POST' }), entry('https://a.example:443', { method: 'CONNECT' }), { id: 'x' } as ProfileEntry, entry('not a url')]);
    expect(r).toEqual({ keptMs: 0, around: [], native: ['', 'cronet_http'], failed: 0, pending: 0, through: 0 });
  });

  it('REVIEW-20 #2.2: a native client that is routed through the proxy does not go around it; one that rejects our certificate says so', async () => {
    const failed = (error: string): ProfileEntry => ({ ...native('cronet_http'), request: { connectionInfo: { package: 'package:cronet_http' }, error }, response: undefined });
    const a = app({ mode: 'proxy', routed: true });
    await a.start();
    const done = { ...native('cronet_http'), response: { endTime: 2 } };
    a.has([done, failed('net::ERR_CONNECTION_RESET')]);
    expect(await a.core.httpRequests()).toMatchObject({ native: [], through: 1, failed: 1 });
    a.has([failed('net::ERR_CERT_AUTHORITY_INVALID')]);
    expect(await a.core.httpRequests()).toMatchObject({ native: [], through: 0, failed: 0, untrusted: ['cronet_http'] });
    const b = app({ mode: 'proxy' });
    await b.start();
    b.has([done]);
    expect(await b.core.httpRequests()).toMatchObject({ native: ['cronet_http'], through: 0 });
    expect(await b.core.httpRequests(() => true)).toMatchObject({ native: [], through: 1 });
  });

  it('at most three hosts, the newest ones; those of a background isolate say so', async () => {
    const a = app({ isolates: [MAIN, 'isolates/2'], mode: 'off' });
    await a.start();
    a.has(['a', 'b', 'c', 'd'].map((h) => entry(`https://${h}.example/`)));
    expect((await a.core.httpRequests())!.around.map((x) => x.host)).toEqual(['d.example', 'c.example', 'b.example']);
    a.has([]);
    a.has([entry('https://w.example/')], 'isolates/2');
    expect((await a.core.httpRequests())!.around).toEqual([{ host: 'w.example', own: false, isolate: true }]);
    a.exit('isolates/2');
    expect((await a.core.httpRequests())!.around).toEqual([]);
  });
});
