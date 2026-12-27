/**
 * Dev harness data for v0.18.0 (CONTRACTS §26), made up: app errors with their requests, a restart in the middle of the
 * list, screens, a chat connection to send on and to pause, opened files, the resilience check, and bodies over 2 KB left
 * out until the panel asks for them (§26.10).
 */
import type {
  AppError, Body, Exchange, FaultCandidate, FaultCase, FaultRun, FaultState, Frame, HostMsg, OpenedFile, StackFrame, ViewMsg, WsEdit, WsPause,
} from '../src/protocol';

export interface FakeHost {
  params: URLSearchParams;
  send(m: HostMsg): void;
  all(): Exchange[];
  find(id: string): Exchange | undefined;
  add(ex: Exchange): void;
  update(ex: Exchange, patch: Partial<Exchange>): Exchange;
  canRestart: boolean;
  /** v0.19.0: which app called an endpoint last. */
  withApp?(c: FaultCandidate, i: number): FaultCandidate;
  /** Errors of other samples (dev/fake-v19.ts). */
  moreErrors?(): AppError[];
}

const API = 'https://api.shop.example.com/v1';
const UA = { 'user-agent': 'Dart/3.5 (dart:io)', 'accept-encoding': 'gzip' };
const JSON_CT = { 'content-type': 'application/json; charset=utf-8' };
const json = (v: unknown): Body => ({ text: JSON.stringify(v), encoding: 'utf8' });
const size = (t: string) => new TextEncoder().encode(t).length;
const frame = (dir: Frame['dir'], at: number, text: string, over: Partial<Frame> = {}): Frame => ({ dir, at, kind: 'text', text, size: size(text), ...over });
const fr = (fn: string, path: string, line: number, column: number): StackFrame => ({ fn, uri: path.includes(':') ? path : `package:shop/${path}`, line, column });

const LIMIT = 2048;
/** What the host sends of a body: over 2 KB only its size and first characters. */
export function forPanel(ex: Exchange): Exchange {
  if (ex.state.startsWith('paused')) return ex;
  const cut = (b: Body | undefined): Body | undefined => {
    if (!b || b.omitted) return b;
    const bytes = b.encoding === 'base64' ? Math.floor((b.text.replace(/=+$/, '').length * 3) / 4) : size(b.text);
    return bytes <= LIMIT ? b : { text: '', encoding: b.encoding, ...(b.truncated ? { truncated: true as const } : {}), omitted: true, bytes, ...(b.encoding === 'utf8' ? { head: b.text.slice(0, 64) } : {}) };
  };
  const out = { ...ex };
  if (ex.requestBody) out.requestBody = cut(ex.requestBody);
  if (ex.responseBody) out.responseBody = cut(ex.responseBody);
  return out;
}

const FILES: { file: OpenedFile; make: (id: string) => Exchange[] }[] = [
  {
    file: {
      id: 'f1', name: 'checkout-bug.har', kind: 'har', count: 46, skipped: 2,
      problems: ['Entry 12: no request URL.', 'Entry 31: the time of the request can\'t be read.'],
    },
    make: (id) => Array.from({ length: 46 }, (_, i): Exchange => {
      const at = Date.parse('2026-01-14T09:12:00Z') + i * 640;
      const bad = i === 40;
      const routes = [['GET', 'cart'], ['GET', `products/${300 + i}`], ['POST', 'checkout/quote'], ['GET', 'me'], ['GET', 'recommendations?limit=8']] as const;
      const [method, path] = bad ? (['POST', 'checkout/confirm'] as const) : routes[i % routes.length];
      return {
        id: `open-${id}-${i + 1}`, startedAt: at, method, url: `https://staging.shop.example.com/v1/${path}`, state: 'completed', status: bad ? 422 : 200,
        durationMs: 60 + ((i * 37) % 240), requestHeaders: { ...UA, ...(method === 'POST' ? JSON_CT : {}) },
        ...(method === 'POST' ? { requestBody: json({ cartId: 'c_19', items: 3 }) } : {}), responseHeaders: JSON_CT,
        responseBody: json(bad ? { error: 'address_missing', field: 'shipping.zip' } : { ok: true, items: [{ id: 300 + i, price: { amount: 24.5, currency: 'EUR' } }] }),
      };
    }),
  },
];

const CANDIDATES: FaultCandidate[] = [
  { key: 'GET api.shop.example.com /v1/me', method: 'GET', host: 'api.shop.example.com', route: '/v1/me', count: 6 },
  { key: 'GET api.shop.example.com /v1/products', method: 'GET', host: 'api.shop.example.com', route: '/v1/products', count: 11 },
  { key: 'GET api.shop.example.com /v1/products/{id}', method: 'GET', host: 'api.shop.example.com', route: '/v1/products/{id}', count: 9 },
  { key: 'GET api.shop.example.com /v1/orders/{id}/items', method: 'GET', host: 'api.shop.example.com', route: '/v1/orders/{id}/items', count: 2 },
  { key: 'GET cdn.shop.example.com /config/feature-flags.json', method: 'GET', host: 'cdn.shop.example.com', route: '/config/feature-flags.json', count: 1 },
];

export interface V18 { /** True when the message was one of §26.13 or about a held WebSocket message. */ handle(msg: ViewMsg): boolean; ready(): void; opened(id: string): Exchange | undefined; openFile(file: OpenedFile, exchanges: Exchange[]): void; startRun(keys: string[], cases: FaultCase[], restart: boolean, over?: Pick<FaultRun, 'app' | 'by'>): void }

export function createV18(host: FakeHost): V18 {
  const { send, find, update } = host;
  const on = (name: string) => host.params.get(name) === '1';
  const started = Date.now();
  let errors: AppError[] = [];
  const open = new Map<string, Exchange[]>();
  let run: FaultRun | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const add = (id: string, agoMs: number, over: Partial<Exchange>): Exchange => {
    const ex: Exchange = {
      id, startedAt: started - agoMs, method: 'GET', url: `${API}/`, requestHeaders: { ...UA }, state: 'completed', status: 200, durationMs: 84,
      responseHeaders: JSON_CT, run: 'run-2', timings: { requestMs: 1, reused: true, sendMs: 1, waitMs: 70, receiveMs: 12 }, ...over,
    };
    host.add(ex);
    send({ type: 'exchange', exchange: ex });
    return ex;
  };
  const source = (fn: string, path: string, line: number) => ({
    frames: [fr('DioMixin.fetch', 'package:dio/src/dio_mixin.dart', 512, 28), { ...fr(fn, path, line, 24), afterAsyncGap: true as const }, fr('_LoaderState.initState', 'ui/loader.dart', 19, 5)],
    appFrame: 1, client: 'dio',
  }) as unknown as Exchange['source'];

  function traffic() {
    // Everything before belongs to the run before the restart. What is still open doesn't: a restart closes its connections.
    for (const e of host.all()) {
      const open = e.state === 'pending' || e.state.startsWith('paused');
      if (!open && !e.initiator && !e.captured && !e.browserInternal && e.startedAt < started) update(e, { run: 'run-1', startedAt: e.startedAt - 5000 });
    }
    add('v18_flags', 3400, { url: 'https://cdn.shop.example.com/config/feature-flags.json', screen: '/', responseBody: json({ newCheckout: true, chat: true }), durationMs: 46 });
    add('v18_me', 3300, { url: `${API}/me`, screen: '/', source: source('UserApi.me', 'data/user_api.dart', 31), responseBody: json({ id: 42, name: null, email: 'ada@example.com', plan: 'pro' }), durationMs: 121 });
    add('v18_feed', 3000, { url: `${API}/feed`, screen: '/home', source: source('FeedApi.load', 'data/feed_api.dart', 18), state: 'error', status: undefined, responseHeaders: undefined, durationMs: 5004, error: 'The app closed the connection' });
    add('v18_orders', 2600, { url: `${API}/orders?page=1`, screen: '/orders', source: source('OrdersApi.page', 'data/orders_api.dart', 22), responseBody: json({ items: [{ id: 'o_1', total: 61.5 }], next: null }), durationMs: 96 });
    add('v18_long', 2200, {
      url: `${API}/catalog/export`, screen: '/orders/details', durationMs: 640,
      responseBody: json({ products: Array.from({ length: 160 }, (_, i) => ({ id: 1000 + i, title: `Trail shoe ${i + 1}`, price: { amount: 80 + i, currency: 'EUR' } })) }),
    });
    const sessionId = 'session-1';
    errors = [
      {
        id: 'err-1', sessionId, at: started - 2900, lastAt: started - 2900, count: 1, source: 'flutter', library: 'widgets library', widget: 'FutureBuilder<User>',
        message: 'type \'Null\' is not a subtype of type \'String\'',
        frames: [fr('User.fromJson', 'models/user.dart', 24, 28), fr('UserApi.me', 'data/user_api.dart', 34, 17), fr('_ProfilePageState.build.<anonymous closure>', 'ui/profile_page.dart', 52, 31), fr('_FutureBuilderState.build', 'package:flutter/src/widgets/async.dart', 638, 55)],
        appFrame: 0,
        links: [{ exchangeId: 'v18_me', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', actual: 'Null', expected: 'String' }, { kind: 'call', fn: 'UserApi.me' }] }],
      },
      {
        id: 'err-2', sessionId, at: started - 2400, lastAt: started - 900, count: 3, source: 'unhandled',
        message: 'TimeoutException after 0:00:05.000000: Future not completed\n#0 FeedApi.load',
        frames: [fr('FeedApi.load', 'data/feed_api.dart', 18, 5)], appFrame: 0,
        links: [{ exchangeId: 'v18_feed', confidence: 'likely', evidence: [{ kind: 'http', detail: 'timeout' }] }],
      },
      {
        id: 'err-3', sessionId, at: started - 1500, lastAt: started - 1500, count: 1, source: 'flutter', library: 'rendering library', widget: 'OrderTile',
        message: 'A RenderFlex overflowed by 18 pixels on the right.\n\nThe relevant error-causing widget was: Row\nConsider applying a flex factor (e.g. using an Expanded widget) to force the children of the RenderFlex to fit within the available space.',
        frames: [fr('OrderTile.build', 'ui/orders/order_tile.dart', 41, 12)], appFrame: 0,
        links: [{ exchangeId: 'v18_orders', confidence: 'possible', evidence: [{ kind: 'class', name: 'OrderTile' }] }, { exchangeId: 'gone-already', confidence: 'possible', evidence: [{ kind: 'call', fn: 'OrdersApi.page' }] }],
      },
    ];
    chat();
  }

  // ---------------------------------------------------------------- the chat connection

  const HELD = '{"type":"order","orderId":"o_7731","items":[{"id":305,"qty":1}],"total":61.5}';
  let held: WsPause[] = [];

  function chat() {
    const t = started - 1900;
    add('v18_chat', 1900, {
      url: 'wss://live.shop.example.com/chat?room=support', kind: 'websocket', status: 101, screen: '/support', durationMs: undefined, state: 'pending',
      requestHeaders: { ...UA, connection: 'Upgrade', upgrade: 'websocket' }, responseHeaders: { connection: 'Upgrade', upgrade: 'websocket' },
      frames: [
        frame('send', t + 40, '{"type":"join","room":"support"}'),
        frame('receive', t + 90, '{"type":"joined","members":3}'),
        frame('send', t + 400, '{"type":"message","text":"Where is my order?"}'),
        frame('receive', t + 700, '{"type":"message","from":"Lin","text":"One moment, I am looking."}'),
        frame('receive', t + 900, '{"type":"message","from":"Lin","text":"It left on Tuesday."}', { edited: true }),
        frame('send', t + 1100, '{"type":"typing"}', { dropped: true }),
        frame('receive', t + 1300, '{"type":"message","from":"Test","text":"Hello from the panel"}', { injected: true }),
      ],
    });
    if (on('wsPaused')) {
      held = [
        { dir: 'send', index: 3, kind: 'text', text: HELD, size: size(HELD) },
        { dir: 'send', index: 4, kind: 'binary', base64: 'AAECAwQFBgcICQ==', size: 10 },
      ];
      hold();
    }
  }
  function hold() {
    const ex = find('v18_chat');
    if (!ex) return;
    const [p] = held;
    const now = Date.now();
    update(ex, p
      ? { state: p.dir === 'send' ? 'paused-request' : 'paused-response', wsPause: p, pausedAt: now, pauseDeadline: now + 300_000 }
      : { state: 'pending', wsPause: undefined, pausedAt: undefined, pauseDeadline: undefined });
  }
  function decide(edit: WsEdit | undefined) {
    const ex = find('v18_chat')!;
    if (edit?.at && (edit.at.dir !== held[0].dir || edit.at.index !== held[0].index)) { update(ex, {}); return; }
    const p = held.shift()!;
    const text = edit?.text ?? (edit?.base64 === undefined ? p.text : undefined);
    const base64 = edit?.base64 ?? (edit?.text === undefined ? p.base64 : undefined);
    const f: Frame = {
      dir: p.dir, at: Date.now(), kind: text !== undefined ? 'text' : 'binary', ...(text !== undefined ? { text } : { base64 }),
      size: text !== undefined ? size(text) : atob(base64!).length, ...(edit?.drop ? { dropped: true as const } : edit?.text !== undefined || edit?.base64 !== undefined ? { edited: true as const } : {}),
    };
    update(ex, { frames: [...(ex.frames ?? []), f] });
    hold();
  }

  // ---------------------------------------------------------------- opened files

  function openFile(file: OpenedFile, exchanges: Exchange[]) {
    open.set(file.id, exchanges);
    const PART = 20;
    for (let i = 0; i < exchanges.length; i += PART) {
      send({ type: 'openedTraffic', file, exchanges: exchanges.slice(i, i + PART), ...(i + PART < exchanges.length ? { more: true as const } : {}) });
    }
  }

  // ---------------------------------------------------------------- resilience check

  const OUTCOME: Partial<Record<string, Partial<Record<FaultCase, FaultState>>>> = {
    '/v1/me': { unauthorized: 'error', 'null-fields': 'error', 'wrong-types': 'error' }, '/v1/products': { empty: 'ok', timeout: 'error', 'broken-json': 'error' },
    '/config/feature-flags.json': { empty: 'not-applicable', 'wrong-types': 'not-applicable' },
  };
  function startRun(keys: string[], cases: FaultCase[], restart: boolean, over: Pick<FaultRun, 'app' | 'by'> = {}) {
    run = {
      state: 'running', restart, startedAt: Date.now(), ...over,
      endpoints: CANDIDATES.filter((c) => keys.includes(c.key)).map(({ key, method, host: h, route }) => ({
        key, method, host: h, route, cases: Object.fromEntries(cases.map((c) => [c, { state: OUTCOME[route]?.[c] === 'not-applicable' ? 'not-applicable' : 'waiting' }])),
      })),
    };
    send({ type: 'faultRun', run });
    timer = setInterval(step, Number(host.params.get('faultMs') ?? 900));
    step();
  }
  function step() {
    if (!run) return;
    const copy: FaultRun = JSON.parse(JSON.stringify(run));
    let next: { state: FaultState } | undefined;
    for (const e of copy.endpoints) {
      for (const [c, r] of Object.entries(e.cases)) {
        if (r.state === 'testing') {
          r.state = OUTCOME[e.route]?.[c as FaultCase] ?? (copy.restart && e.route.includes('items') ? 'not-called' : 'ok');
          if (r.state === 'error') { r.exchangeId = 'v18_me'; r.errorId = 'err-1'; } else if (r.state === 'ok') r.exchangeId = 'v18_orders';
        } else if (r.state === 'waiting' && !next) next = r;
      }
    }
    const stopAt = Number(host.params.get('faultStop') ?? Infinity);
    if (copy.endpoints.flatMap((e) => Object.values(e.cases)).filter((r) => r.state !== 'waiting').length > stopAt) {
      Object.assign(copy, { state: 'stopped', problem: 'The app could not be restarted.' });
      clearInterval(timer);
    } else if (next) next.state = 'testing';
    else { copy.state = 'done'; clearInterval(timer); }
    run = copy;
    send({ type: 'faultRun', run });
  }

  const opened = (id: string) => [...open.values()].flat().find((e) => e.id === id);
  return {
    opened,
    openFile,
    startRun,
    ready() {
      if (!errors.length && host.params.get('v18') !== '0') traffic();
      send({ type: 'appErrors', errors: [...errors, ...(host.moreErrors?.() ?? [])] });
      if (run) send({ type: 'faultRun', run });
      for (const [id, exchanges] of open) openFile(FILES.find((f) => f.file.id === id)?.file ?? { id, name: 'Recording', kind: 'recording', count: exchanges.length, skipped: 0, problems: [] }, exchanges);
    },
    handle(msg) {
      switch (msg.type) {
        case 'openErrorSource': return true;
        case 'sendWsMessage': {
          const ex = find(msg.id);
          if (!ex || (ex.state !== 'pending' && !ex.wsPause)) { send({ type: 'error', message: 'This WebSocket is closed; the message was not sent.' }); return true; }
          const f: Frame = msg.text !== undefined
            ? frame(msg.to === 'server' ? 'send' : 'receive', Date.now(), msg.text, { injected: true })
            : { dir: msg.to === 'server' ? 'send' : 'receive', at: Date.now(), kind: 'binary', base64: msg.base64, size: atob(msg.base64!).length, injected: true };
          update(ex, { frames: [...(ex.frames ?? []), f] });
          return true;
        }
        case 'resume': if (msg.id !== 'v18_chat' || !held.length) return false; decide(msg.edit as WsEdit | undefined); return true;
        case 'abort': {
          if (msg.id !== 'v18_chat' || !held.length) return false;
          held = [];
          update(find(msg.id)!, { state: 'aborted', error: 'Aborted at a breakpoint.', wsPause: undefined, pausedAt: undefined, pauseDeadline: undefined, durationMs: Date.now() - find(msg.id)!.startedAt });
          return true;
        }
        case 'openTrafficFile': openFile(FILES[0].file, FILES[0].make('f1')); return true;
        case 'openRecording': {
          const exchanges = host.all().filter((e) => e.state === 'completed' && !e.kind).slice(0, 12).map((e, i) => {
            const { source: _s, run: _r, matchedRuleId: _m, ...rest } = e;
            return { ...rest, id: `open-f2-${i + 1}` };
          });
          openFile({ id: 'f2', name: 'Checkout, happy path', kind: 'recording', count: exchanges.length, skipped: 0, problems: [] }, exchanges);
          return true;
        }
        case 'closeTrafficFile': open.delete(msg.id); send({ type: 'trafficFileClosed', id: msg.id }); return true;
        case 'getBodies': {
          const ex = find(msg.id) ?? opened(msg.id);
          setTimeout(() => send(ex
            ? { type: 'bodies', id: msg.id, ...(ex.requestBody ? { request: ex.requestBody } : {}), ...(ex.responseBody ? { response: ex.responseBody } : {}) }
            : { type: 'bodies', id: msg.id, gone: true }), Number(host.params.get('bodyMs') ?? 10));
          return true;
        }
        case 'searchBodies': {
          const t = msg.text.toLowerCase();
          if (!t) return true;
          const hit = (b: Body | undefined) => b?.encoding === 'utf8' && b.text.toLowerCase().includes(t);
          const ids = [...host.all(), ...[...open.values()].flat()].filter((e) => hit(e.requestBody) || hit(e.responseBody)).map((e) => e.id);
          setTimeout(() => send({ type: 'bodyMatches', seq: msg.seq, ids }), 30);
          return true;
        }
        case 'getFaultEndpoints': send({ type: 'faultEndpoints', endpoints: host.withApp ? CANDIDATES.map(host.withApp) : CANDIDATES, canRestart: host.canRestart }); return true;
        case 'startFaultRun': startRun(msg.endpoints, msg.cases, msg.restart, msg.app ? { app: msg.app } : {}); return true;
        case 'stopFaultRun':
          clearInterval(timer);
          if (run?.state === 'running') { run = { ...run, state: 'stopped' }; send({ type: 'faultRun', run }); }
          return true;
        case 'clear': errors = []; return false;
        default: return false;
      }
    },
  };
}
