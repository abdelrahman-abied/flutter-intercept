/**
 * Dev harness data for v0.19.0 (CONTRACTS §27), made up and off until asked for: several apps, a WebSocket mock at work with
 * its rule and a connection to a real server to try "Mock this" on, and a resilience check that an agent started.
 */
import type { AppError, AppInfo, Exchange, FaultCandidate, FaultCase, Frame, HostMsg, Rule } from '../src/protocol';

export interface FakeHost19 {
  params: URLSearchParams;
  send(m: HostMsg): void;
  all(): Exchange[];
  add(ex: Exchange): void;
  update(ex: Exchange, patch: Partial<Exchange>): Exchange;
  addRule(r: Rule): void;
  check(keys: string[], cases: FaultCase[], restart: boolean, over: { app?: string; by?: 'agent' }): void;
}

const APPS: AppInfo[] = [
  { app: 'android:4711', name: 'shop', device: 'Pixel 9', place: 'p1', running: true },
  { app: 'ios:812', name: 'shop', device: 'iPhone 16 simulator', place: 'p2', running: true },
  { app: 'macos:9920', name: 'back_office', device: 'macOS', place: 'p3', running: true },
  { app: 'android:5120', name: 'driver', device: 'Pixel 9', place: 'p4', running: false },
  { app: 'android:77', name: 'shop', device: 'Android emulator', place: 'p5', running: false },
  { app: 'android:78', name: 'shop', device: 'Android emulator', place: 'p6', running: true },
];
/** The first app's process before it was restarted. */
const BEFORE: AppInfo = { app: 'android:4502', name: 'shop', device: 'Pixel 9', place: 'p1', running: false };

const RULE: Rule = {
  id: 'v19_ws_mock', enabled: true, name: 'Prices without a server', match: { url: 'wss://live.shop.example.com/prices*' },
  action: {
    kind: 'wsMock', protocol: 'prices.v2',
    onOpen: [{ text: '{"type":"welcome","session":"s_1"}' }, { text: '{"type":"price","sku":305,"amount":61.5}', delayMs: 400 }],
    replies: [
      { contains: '"type":"subscribe"', messages: [{ text: '{"type":"subscribed","id":"{{$.id}}"}' }] },
      { contains: '"type":"ping"', times: 3, messages: [{ text: '{"type":"pong"}' }] },
      { contains: '"type":"buy"', messages: [{ text: '{"type":"error","reason":"market closed"}', delayMs: 800 }] },
      { contains: '"type":"bye"', messages: [] },
    ],
    repeat: { messages: [{ text: '{"type":"price","sku":305,"amount":61.9}' }], everyMs: 1000 },
    close: { afterMs: 120_000, code: 4001, reason: 'demo over' },
  },
};

const size = (t: string) => new TextEncoder().encode(t).length;

/** ?apps=2 … 6: so many apps; ?wsMock=1: the mock, its connection and one to a real server; ?check=agent: a running check. */
export function createV19(host: FakeHost19) {
  const n = Math.min(APPS.length, Number(host.params.get('apps') ?? 0));
  const apps = n ? [BEFORE, ...APPS.slice(0, n)] : [];
  const started = Date.now();
  const socket = (id: string, agoMs: number, url: string, messages: [Frame['dir'], number, string][], over: Partial<Exchange>): Exchange => ({
    id, startedAt: started - agoMs, method: 'GET', url, kind: 'websocket', status: 101, state: 'pending', run: 'run-2',
    requestHeaders: { 'user-agent': 'Dart/3.5 (dart:io)', connection: 'Upgrade', upgrade: 'websocket' }, responseHeaders: { connection: 'Upgrade', upgrade: 'websocket' },
    frames: messages.map(([dir, at, text]) => ({ dir, at: started - agoMs + at, kind: 'text' as const, text, size: size(text) })), ...over,
  });

  function sockets() {
    host.addRule(RULE);
    const mocked: [Frame['dir'], number, string][] = [
      ['receive', 12, '{"type":"welcome","session":"s_1"}'], ['receive', 415, '{"type":"price","sku":305,"amount":61.5}'],
      ['send', 600, '{"type":"subscribe","id":"a-7","sku":305}'], ['receive', 602, '{"type":"subscribed","id":"a-7"}'], ['receive', 1010, '{"type":"price","sku":305,"amount":61.9}'],
    ];
    const real: [Frame['dir'], number, string][] = [
      ['receive', 40, '{"type":"hello","version":3}'], ['send', 300, '{"type":"track","id":"t-1","order":"o_7731"}'], ['receive', 390, '{"type":"tracking","id":"t-1","status":"on the way"}'],
      ['send', 900, '{"type":"ping"}'], ['receive', 930, '{"type":"pong"}'], ['send', 1500, '{"type":"ping"}'], ['receive', 1532, '{"type":"pong"}'],
    ];
    host.add(socket('v19_prices', 1700, 'wss://live.shop.example.com/prices?sku=305', mocked, { matchedRuleId: RULE.id, simulated: 'WebSocket mock' }));
    host.add(socket('v19_prices_over', 9000, 'wss://live.shop.example.com/prices?sku=12', mocked.slice(0, 4), { matchedRuleId: RULE.id, simulated: 'WebSocket mock', state: 'mocked', durationMs: 4100 }));
    // Everything a mock can't take over: gone and cut messages, a placeholder, a question it can't recognise, too many, the end.
    const busy = socket('v19_busy', 1650, 'wss://live.shop.example.com/busy', [
      ['receive', 10, '{"type":"template","text":"{{$.name}}"}'], ['send', 20, ''], ['receive', 30, '{"type":"what"}'], ['send', 40, '{"type":"all"}'],
      ...Array.from({ length: 130 }, (_, i): [Frame['dir'], number, string] => ['receive', 50 + i, `{"type":"price","sku":${i}}`]),
    ], { state: 'completed', durationMs: 1500, framesDropped: 40 });
    busy.frames!.push(
      { dir: 'receive', at: started - 300, kind: 'text', text: '{"type":"cat', size: 90_000, truncated: true },
      { dir: 'receive', at: started - 200, kind: 'close', size: 0, closeCode: 1001 },
    );
    host.add(busy);
    host.add(socket('v19_track', 1600, 'wss://live.shop.example.com/tracking', real, { state: 'completed', durationMs: 1550 }));
  }

  return {
    ready() {
      if (host.params.get('wsMock') === '1' && !host.all().some((e) => e.id === 'v19_prices')) sockets();
      if (n) {
        const ofTheApp = host.all().filter((e) => !e.initiator && !e.captured && !e.browserInternal && !e.app);
        let turn = 0;
        ofTheApp.forEach((e, i) => {
          const a = i % 5 < 3 || n < 2 ? APPS[0] : APPS[1 + (turn++ % (n - 1))];
          host.update(e, a === APPS[0] ? { app: e.run === 'run-1' ? BEFORE.app : a.app } : { app: a.app, run: `run-${a.place}` });
        });
        host.send({ type: 'apps', apps });
      }
      if (host.params.get('check') === 'agent') {
        host.check(['GET api.shop.example.com /v1/me', 'GET api.shop.example.com /v1/products'], ['error-500', 'timeout', 'null-fields', 'wrong-types'], true, { by: 'agent', ...(n > 1 ? { app: APPS[0].app } : {}) });
      }
    },
    /** An error that no request explains: only the host can say whose it is. */
    errors: (): AppError[] => (n > 1 ? [{
      id: 'v19_err', at: started, lastAt: started, count: 1, sessionId: 's2', source: 'unhandled', message: 'Bad state: No element', app: APPS[1].app, links: [],
      frames: [{ fn: 'CartBloc.selected', uri: 'package:shop/blocs/cart_bloc.dart', line: 58, column: 12 }], appFrame: 0,
    }] : []),
    /** Who called an endpoint last. */
    withApp: (c: FaultCandidate, i: number): FaultCandidate => (n ? { ...c, app: APPS[i % Math.min(2, n)].app } : c),
  };
}
