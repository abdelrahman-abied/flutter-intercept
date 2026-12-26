// CONTRACTS §26.5: the screen a request was made on and the start of the app it belongs to, carried by the trace.
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InterceptProxy } from '../src';
import { cleanScreen, MAX_SCREEN_CHARS, parseTraceBody, TRACE_RUNS_MAX, TraceJoin } from '../src/trace';
import { nextExchange, settled, startProxy, startUpstream, viaProxy, type Upstream } from './helpers';
import { bestOfMs, budget } from './timing';

const STACK = '#0      HomeState.load (package:demo_app/home.dart:42:5)';
const parse = (v: unknown) => parseTraceBody(Buffer.from(JSON.stringify(v)));

describe('parseTraceBody', () => {
  it('older entries send neither: the same result as before', () => {
    expect(parse({ traces: [{ id: 'k3x9ab-1', stack: STACK }] })).toEqual([{ id: 'k3x9ab-1', stack: STACK }]);
  });

  it('screen per trace; run (the id up to its last "-") only with `main: true`', () => {
    const traces = [{ id: 'k3-x9_ab-12', stack: STACK, screen: '/home' }, { id: 'nodashes', stack: STACK }, { id: '-leading', stack: STACK }];
    expect(parse({ traces, main: true })).toEqual([
      { id: 'k3-x9_ab-12', stack: STACK, screen: '/home', run: 'k3-x9_ab' },
      { id: 'nodashes', stack: STACK },
      { id: '-leading', stack: STACK },
    ]);
    for (const main of [undefined, false, 1, 'true', {}, null]) {
      expect(parse({ traces, main })[0]).toEqual({ id: 'k3-x9_ab-12', stack: STACK, screen: '/home' });
    }
  });

  it('a screen is plain text of at most 200 characters, or absent', () => {
    expect(cleanScreen('  /home\n\u0000\u202e/admin\u2066\u200f\u001b[31m  ')).toBe('/home/admin[31m');
    expect(cleanScreen('الرئيسية 🏠')).toBe('الرئيسية 🏠');
    for (const none of ['', '   ', '\n\t\u200e', undefined, null, 5, {}, ['/home']]) expect(cleanScreen(none)).toBeUndefined();
    expect(cleanScreen('x'.repeat(5000))).toBe('x'.repeat(MAX_SCREEN_CHARS));
    // Never half of a character at the cut.
    const cut = cleanScreen(`${'x'.repeat(MAX_SCREEN_CHARS - 1)}🏠🏠`)!;
    expect(cut).toBe('x'.repeat(MAX_SCREEN_CHARS - 1));
    expect(cleanScreen(`${'x'.repeat(MAX_SCREEN_CHARS - 2)}🏠🏠`)).toBe(`${'x'.repeat(MAX_SCREEN_CHARS - 2)}🏠`);
    // Control characters don't use up the length, and the entry itself stays when its screen is no good.
    expect(cleanScreen('\u0007'.repeat(400) + 'Cart')).toBe('Cart');
    expect(parse({ traces: [{ id: 'k3x9ab-1', stack: STACK, screen: { __proto__: null, a: 1 } }] })).toEqual([{ id: 'k3x9ab-1', stack: STACK }]);
    const hostile = '\u202e '.repeat(300_000);
    expect(bestOfMs(() => cleanScreen(hostile))).toBeLessThan(budget(60));
  });
});

describe('the app of a trace POST (CONTRACTS §27.2)', () => {
  const traces = [{ id: 'k3x9ab-1', stack: STACK }];
  const app = (v: unknown, main?: true) => parse({ traces, app: v, ...(main ? { main } : {}) })[0];

  it('<os>:<pid>, for the main isolate and a background one', () => {
    expect(app({ os: 'android', pid: 12345 }, true)).toEqual({ id: 'k3x9ab-1', stack: STACK, run: 'k3x9ab', app: 'android:12345' });
    expect(app({ os: 'macos', pid: 1 })).toEqual({ id: 'k3x9ab-1', stack: STACK, app: 'macos:1' });
    expect(app({ os: 'ios', pid: 2 ** 31 - 1, name: 'more' })!.app).toBe('ios:2147483647');
  });

  it('anything else is ignored, the trace stays', () => {
    const none = [undefined, null, 'android:1', [], {}, { os: 'android' }, { pid: 1 }];
    const os = ['', 'Android', 'a b', 'x'.repeat(21), 'an\u202edroid', 'a:1', 5, null, ['ios']].map((o) => ({ os: o, pid: 1 }));
    const pid = [0, -1, 1.5, 2 ** 31, '5', null, NaN, [5], true].map((p) => ({ os: 'ios', pid: p }));
    for (const v of [...none, ...os, ...pid]) expect(app(v)).toEqual({ id: 'k3x9ab-1', stack: STACK });
  });

  it('a request is known to be of an app from earlier ones of its isolate', () => {
    const j = new TraceJoin();
    expect(j.appOf('k3x9ab-7')).toBeUndefined();
    j.trace('k3x9ab-1', { stack: STACK, app: 'ios:5' }, []);
    expect(j.appOf('k3x9ab-7')).toBe('ios:5');
    expect(j.exchange('k3x9ab-1', 'e')).toMatchObject({ app: 'ios:5' });
    j.trace('k3x9ab-2', { stack: STACK }, []); // names none: what is known stays
    expect(j.appOf('k3x9ab-7')).toBe('ios:5');
    for (const id of ['k3x9ac-7', 'nodashes', '-leading', '__proto__-1']) expect(j.appOf(id)).toBeUndefined();
    j.clear();
    expect(j.appOf('k3x9ab-7')).toBeUndefined();
  });

  it('…of a bounded number of isolates: the ones heard last', () => {
    const j = new TraceJoin();
    j.trace('first-1', { stack: STACK, app: 'ios:1' }, []);
    j.trace('second-1', { stack: STACK, app: 'ios:2' }, []);
    for (let i = 0; i < TRACE_RUNS_MAX - 2; i++) j.trace(`run${i}-1`, { stack: STACK, app: 'ios:3' }, []);
    j.trace('first-2', { stack: STACK, app: 'ios:1' }, []);
    j.trace('new-1', { stack: STACK, app: 'ios:4' }, []);
    expect([j.appOf('first-9'), j.appOf('second-9'), j.appOf('new-9')]).toEqual(['ios:1', undefined, 'ios:4']);
  });
});

it('a screen ends at its arguments: tokens travel in a query and in a fragment', () => {
  expect(cleanScreen('/orders?user=SECRET#x')).toBe('/orders');
  expect(cleanScreen('/callback#access_token=SECRET&state=1?y')).toBe('/callback');
  expect(cleanScreen(' /a\u202e #b')).toBe('/a');
  for (const none of ['?a=1', '#token', ' \n#x']) expect(cleanScreen(none)).toBeUndefined();
});

it('what is kept of a trace does not keep the rest of its POST', () => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  const heap = () => {
    gc();
    return process.memoryUsage().heapUsed / 1024 / 1024;
  };
  const MANY = 60;
  const grown = (entry: (i: number) => object, keep: (e: ReturnType<typeof parseTraceBody>[number]) => unknown) => {
    const kept: unknown[] = [];
    const before = heap();
    for (let i = 0; i < MANY; i++) kept.push(keep(parse({ traces: [{ id: `abcdefgh-${i}`, stack: STACK, ...entry(i) }] })[0]));
    const mb = heap() - before;
    expect(kept).toHaveLength(MANY);
    return mb;
  };
  const big = (i: number) => 'x'.repeat(900_000) + i;
  // each would be about 50 MB
  expect(grown((i) => ({ stack: big(i) }), (e) => e)).toBeLessThan(10);
  expect(grown((i) => ({ screen: `/a-longer-screen-name?${big(i)}` }), (e) => e)).toBeLessThan(10);
  // On the exchange: the frames, not the 16 KB they were read from (a wide character makes that 32 KB).
  const deep = (i: number) => ({ stack: `${STACK}\n${`\u0627${i}`.repeat(9000)}` });
  const joined = grown(deep, (e) => {
    const j = new TraceJoin();
    j.trace(e.id, e, []);
    return j.exchange(e.id, 'x')!.source;
  });
  expect(joined).toBeLessThan(0.8);
});

it('TraceJoin keeps screen and run with the raw stack, both ways round, also for a redirect', () => {
  const j = new TraceJoin(100, 1000);
  j.exchange('k3x9ab-1', 'ex1', [], 0);
  const t = { stack: STACK, screen: '/cart', run: 'k3x9ab' };
  expect(j.trace('k3x9ab-1', t, [], 1)).toMatchObject({ exchangeIds: ['ex1'], info: { screen: '/cart', run: 'k3x9ab' } });
  const again = j.exchange('k3x9ab-1', 'ex2', [], 2)!;
  expect(again).toMatchObject({ screen: '/cart', run: 'k3x9ab' });
  expect(again.source.frames[0].fn).toBe('HomeState.load');
  j.trace('older-1', { stack: STACK }, [], 3);
  expect(Object.keys(j.exchange('older-1', 'ex3', [], 4)!)).toEqual(['source']);
});

it('runs that sent requests stay known when many others only post traces (§27.2)', () => {
  const j = new TraceJoin();
  const heard = (id: string, app: string) => j.trace(id, { stack: STACK, app }, []);
  heard('before-1', 'ios:1');
  j.exchange('before-2', 'e1'); // the trace first
  j.exchange('after-1', 'e2');
  heard('after-1', 'ios:2'); // the request first
  heard('silent-1', 'ios:3');
  for (let i = 0; i < TRACE_RUNS_MAX + 50; i++) heard(`forged${i}-1`, 'ios:9');
  expect([j.appOf('before-9'), j.appOf('after-9'), j.appOf('silent-9')]).toEqual(['ios:1', 'ios:2', undefined]);
  // Still bounded when all of them sent some.
  for (let i = 0; i < TRACE_RUNS_MAX; i++) {
    j.exchange(`real${i}-1`, 'e');
    heard(`real${i}-1`, 'ios:4');
  }
  expect([j.appOf('before-9'), j.appOf('real0-9')]).toEqual([undefined, 'ios:4']);
});

describe('on the exchange', () => {
  let up: Upstream;
  let proxy: InterceptProxy;
  beforeAll(async () => {
    up = await startUpstream();
  });
  afterAll(async () => {
    await up?.close();
  });
  beforeEach(async () => {
    proxy = await startProxy();
  });
  afterEach(async () => {
    await proxy.stop();
  });

  const post = (body: unknown) =>
    viaProxy(proxy.port, 'http://trace.flutter-intercept.invalid/v1/traces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path: string, id: string) => viaProxy(proxy.port, `${up.httpUrl}${path}`, { headers: { 'x-fi-id': id } });
  const find = async (path: string) => (await settled(proxy)).find((e) => e.url.endsWith(path))!;

  it('source, screen and run are set together, whichever comes first; a redirect that reuses the id has them too', async () => {
    await post({ main: true, traces: [{ id: 'run1aa-1', stack: STACK, screen: '/orders' }] });
    await get('/json?first', 'run1aa-1');
    await get('/json?redirected', 'run1aa-1');
    for (const path of ['?first', '?redirected']) {
      const e = await find(path);
      expect(e).toMatchObject({ screen: '/orders', run: 'run1aa' });
      expect(e.source?.frames[0].fn).toBe('HomeState.load');
    }

    await get('/json?late', 'run1aa-2');
    const before = await find('?late');
    expect([before.source, before.screen, before.run]).toEqual([undefined, undefined, undefined]);
    const joined = nextExchange(proxy, (e) => e.id === before.id && !!e.source);
    await post({ main: true, traces: [{ id: 'run1aa-2', stack: STACK, screen: 'Cart\u202e' }] });
    expect(await joined).toMatchObject({ screen: 'Cart', run: 'run1aa', state: 'completed' });
    // The first trace wins: the same id again changes nothing.
    await post({ main: true, traces: [{ id: 'run1aa-2', stack: STACK, screen: 'Elsewhere' }] });
    expect((await find('?late')).screen).toBe('Cart');
  });

  it('the app is set with them, also for a background isolate, which has no run', async () => {
    const app = { os: 'android', pid: 12345 };
    await post({ main: true, app, traces: [{ id: 'main1a-1', stack: STACK, screen: '/orders' }] });
    await get('/json?main', 'main1a-1');
    expect(await find('?main')).toMatchObject({ app: 'android:12345', run: 'main1a', screen: '/orders' });
    await get('/json?back', 'back1a-1');
    expect((await find('?back')).app).toBeUndefined();
    await post({ app, traces: [{ id: 'back1a-1', stack: STACK }] });
    const e = await find('?back');
    expect(e.app).toBe('android:12345');
    expect('run' in e).toBe(false);
  });

  it('an older entry, and a background isolate, leave them out', async () => {
    await post({ traces: [{ id: 'older1-1', stack: STACK }] });
    await get('/json?older', 'older1-1');
    const e = await find('?older');
    expect(e.source).toBeDefined();
    expect('screen' in e || 'run' in e || 'app' in e).toBe(false);
  });
});
