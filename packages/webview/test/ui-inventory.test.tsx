// @vitest-environment happy-dom
/**
 * CONTRACTS §25.1 "No feature lost": every control (accessible name) and every fact the panel shows, in fixed states.
 * test/ui-inventory.json was written from 0.16.0 before the design refresh. A control may move to another place (a menu,
 * behind "Show all"); an entry may not disappear. New controls are fine. To add states: FI_WRITE_INVENTORY=1 (review
 * the diff: a removed name is a lost feature).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/components/App';
import type { Host } from '../src/host';
import type { AppError, AppInfo, Exchange, HostMsg, Rule, Status, TrafficIssue } from '../src/protocol';

const FILE = join(__dirname, 'ui-inventory.json');
const WRITE = process.env.FI_WRITE_INVENTORY === '1';
const written: Record<string, { controls: string[]; facts: string[] }> = {};
/** The file holds each name once and, per state, indexes into that list. */
function load(): typeof written {
  if (!existsSync(FILE)) return {};
  const f = JSON.parse(readFileSync(FILE, 'utf8')) as { names: string[]; states: Record<string, { controls: number[]; facts: number[] }> };
  return Object.fromEntries(Object.entries(f.states).map(([k, v]) => [k, { controls: v.controls.map((i) => f.names[i]), facts: v.facts.map((i) => f.names[i]) }]));
}
function save(): void {
  const names = [...new Set(Object.values(written).flatMap((v) => [...v.controls, ...v.facts]))].sort();
  const at = new Map(names.map((n, i) => [n, i]));
  const states = Object.entries(written).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify({ controls: v.controls.map((x) => at.get(x)), facts: v.facts.map((x) => at.get(x)) })}`);
  writeFileSync(FILE, `{\n "names": [\n${names.map((n) => `  ${JSON.stringify(n)}`).join(',\n')}\n ],\n "states": {\n${states.join(',\n')}\n }\n}\n`);
}
const known = load();

let root: HTMLElement;
let listener: ((m: HostMsg) => void) | undefined;
const tick = () => new Promise((r) => setTimeout(r, 0));

const T0 = 1_700_000_000_000;
const json = { 'content-type': 'application/json' };
function ex(id: string, over: Partial<Exchange> = {}): Exchange {
  return {
    id, startedAt: T0, method: 'GET', url: `https://api.example.com/items/${id}?q=1`, requestHeaders: { accept: 'application/json' }, state: 'completed',
    status: 200, durationMs: 12, responseHeaders: json, responseBody: { text: '{"ok":true}', encoding: 'utf8' }, ...over,
  };
}
const source: Exchange['source'] = {
  appFrame: 1,
  frames: [
    { fn: 'DioMixin.fetch', uri: 'package:dio/src/dio_mixin.dart', line: 500, column: 1 },
    { fn: 'CartApi.add', uri: 'package:app/data/cart_api.dart', line: 19, column: 5 },
  ],
};

const EXCHANGES: Record<string, Exchange> = {
  plain: ex('plain', { source, timings: { dnsMs: 1, connectMs: 2, tlsMs: 3, waitMs: 4, receiveMs: 2 } as Exchange['timings'] }),
  post: ex('post', { method: 'POST', requestHeaders: json, requestBody: { text: '{"a":1}', encoding: 'utf8' }, status: 404 }),
  image: ex('image', { responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: 'iVBORw0KGgo=', encoding: 'base64' } }),
  mocked: ex('mocked', { state: 'mocked', matchedRuleId: 'r-mock' }),
  agentRule: ex('agentRule', { state: 'blocked', status: undefined, matchedRuleId: 'r-agent', responseBody: undefined }),
  resent: ex('resent', { initiator: 'editor', resentFrom: 'plain' }),
  byAgent: ex('byAgent', { initiator: 'agent' }),
  simulated: ex('simulated', { simulated: 'Slow 3G: +400 ms, 400 kbps' }),
  error: ex('error', { state: 'error', status: undefined, error: 'connect ECONNREFUSED', responseBody: undefined }),
  gaveUp: ex('gaveUp', { state: 'error', status: undefined, error: 'Client closed the connection while the request was paused', responseBody: undefined }),
  pausedReq: ex('pausedReq', { state: 'paused-request', method: 'POST', status: undefined, durationMs: undefined, responseHeaders: undefined, responseBody: undefined, requestBody: { text: '{"qty":1}', encoding: 'utf8' } }),
  pausedRes: ex('pausedRes', { state: 'paused-response', durationMs: undefined }),
  websocket: ex('websocket', { kind: 'websocket', status: 101, frames: [{ dir: 'send', at: T0, kind: 'text', text: 'hi', size: 2 }] }),
  sse: ex('sse', { kind: 'sse', frames: [{ dir: 'receive', at: T0, kind: 'event', text: 'x', size: 1, event: 'tick' }] }),
  grpc: ex('grpc', { kind: 'grpc', method: 'POST', url: 'https://api.example.com/shop.v1.Cart/Add', grpc: { service: 'shop.v1.Cart', method: 'Add', statusCode: 0, messagesSent: 1, messagesReceived: 1 }, responseBody: undefined }),
  tunnel: ex('tunnel', { kind: 'tunnel', method: 'CONNECT', url: 'https://pinned.example.com:443', status: undefined, tunnelBytes: { sent: 10, received: 20 }, responseHeaders: undefined, responseBody: undefined }),
  native: ex('native', { captured: 'vm-profile' }),
  cors: ex('cors', { requestHeaders: { origin: 'http://localhost:5000' }, cors: { problem: 'no Access-Control-Allow-Origin for http://localhost:5000' } }),
  graphql: ex('graphql', { method: 'POST', graphql: { operationName: 'GetUser', operationType: 'query' } as Exchange['graphql'] }),
  noExample: ex('noExample', { state: 'mocked', status: 501, matchedRuleId: 'col:shop:GET /items', responseHeaders: { ...json, 'x-flutter-intercept': 'no-example' } }),
  notes: ex('notes', { notes: ['mutate: no schema for /x'], scriptLog: ['hello'], clientCertificate: '*.corp.example' }),
  learned: ex('learned', { state: 'error', status: undefined, error: 'TLS failed', learnedPassthrough: { reason: 'client-certificate', host: 'mtls.example.com', port: 443 }, needsClientCertificate: { host: 'mtls.example.com', port: 443 } }),
};

/** v0.17.0 (CONTRACTS §25.2 – §25.5), in states of their own: the ones above stay as 0.16.0 had them. */
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const JWT = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: '42', iat: T0 / 1000 - 3600, nbf: T0 / 1000 - 3600, exp: T0 / 1000 - 180 })}.c2ln`;
const CRLF = '\r\n';
const V17: Record<string, Exchange> = {
  svg: ex('svg', { responseHeaders: { 'content-type': 'image/svg+xml' }, responseBody: { text: '<svg/>', encoding: 'utf8' } }),
  pdf: ex('pdf', { responseHeaders: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Invoice.pdf"' }, responseBody: { text: '%PDF-1.4', encoding: 'utf8' } }),
  cut: ex('cut', { responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: 'iVBORw0KGgo=', encoding: 'base64', truncated: true } }),
  upload: ex('upload', {
    method: 'POST', requestHeaders: { 'content-type': 'multipart/form-data; boundary=b' },
    requestBody: {
      encoding: 'utf8',
      text: ['--b', 'Content-Disposition: form-data; name="note"', '', 'hello', '--b', 'Content-Disposition: form-data; name="receipt"; filename="receipt.pdf"', 'Content-Type: application/pdf', '', '%PDF-1.4',
        '--b', 'Content-Disposition: form-data; name="logo"; filename="logo.svg"', 'Content-Type: image/svg+xml', '', '<svg/>', '--b', 'Content-Disposition: form-data; name="photo"; filename=""', '', '', '--b--', ''].join(CRLF),
    },
  }),
  token: ex('token', { requestHeaders: { authorization: `Bearer ${JWT}` }, responseBody: { text: JSON.stringify({ accessToken: JWT }), encoding: 'utf8' } }),
  resent2: ex('resent2', { initiator: 'editor', resentFrom: 'token' }),
  pausedSvg: ex('pausedSvg', { state: 'paused-response', durationMs: undefined, responseHeaders: { 'content-type': 'image/svg+xml' }, responseBody: { text: '<svg/>', encoding: 'utf8' } }),
};
const ISSUES: TrafficIssue[] = [
  {
    id: 'iss-1', kind: 'n+1', method: 'GET', host: 'api.example.com', route: '/items/{id}', count: 3, ids: ['svg', 'pdf', 'cut'], windowMs: 420, extraMs: 1320, extraBytes: 500,
    source: { exchangeId: 'svg', frame: 1, fn: 'ItemsApi.byId', location: 'package:app/data/items_api.dart:27:5' },
  },
  { id: 'iss-2', kind: 'duplicate', method: 'GET', host: 'api.example.com', route: '/settings', count: 2, ids: ['token', 'resent2'], windowMs: 90, extraMs: 30, extraBytes: 0 },
];

/** v0.18.0 (CONTRACTS §26.4 – §26.9). */
const frames18: Exchange['frames'] = [
  { dir: 'send', at: T0, kind: 'text', text: 'hi', size: 2 }, { dir: 'receive', at: T0, kind: 'text', text: 'x', size: 1, edited: true },
  { dir: 'send', at: T0, kind: 'text', text: 'typing', size: 6, dropped: true }, { dir: 'receive', at: T0, kind: 'text', text: 'test', size: 4, injected: true },
];
const V18: Record<string, Exchange> = {
  before: ex('before', { run: 'run-1', durationMs: 0 }), // over when the other run starts
  caused: ex('caused', { run: 'run-2', screen: '/profile', source }),
  nearby: ex('nearby', { run: 'run-2' }),
  bad: ex('bad', { run: 'run-2', state: 'mocked', status: 500, matchedRuleId: 'fault-check-1' }),
  open: ex('open', { kind: 'websocket', url: 'wss://live.example.com/chat', status: 101, state: 'pending', durationMs: undefined, frames: frames18 }),
  held: ex('held', { kind: 'websocket', url: 'wss://live.example.com/feed', status: 101, state: 'paused-request', durationMs: undefined, frames: frames18, wsPause: { dir: 'send', index: 2, kind: 'text', text: '{"a":1}', size: 7 } }),
};
const ERRORS: AppError[] = [
  {
    id: 'err-1', at: T0, lastAt: T0, count: 1, sessionId: 's', source: 'flutter', library: 'widgets library', widget: 'FutureBuilder<User>', message: "type 'Null' is not a subtype of type 'String'\nmore",
    frames: [{ fn: 'User.fromJson', uri: 'package:app/models/user.dart', line: 24, column: 5 }], appFrame: 0,
    links: [{ exchangeId: 'caused', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }],
  },
  {
    id: 'err-2', at: T0, lastAt: T0, count: 3, sessionId: 's', source: 'unhandled', message: 'A RenderFlex overflowed', frames: [],
    links: [{ exchangeId: 'nearby', confidence: 'possible', evidence: [{ kind: 'class', name: 'OrderTile' }] }, { exchangeId: 'gone', confidence: 'possible', evidence: [{ kind: 'call', fn: 'OrdersApi.page' }] }],
  },
];
const CHECK: Extract<HostMsg, { type: 'faultRun' }>['run'] = {
  state: 'running', restart: true, startedAt: T0,
  endpoints: [{
    key: 'k', method: 'GET', host: 'api.example.com', route: '/items/{id}',
    cases: {
      'error-500': { state: 'ok', exchangeId: 'bad' }, unauthorized: { state: 'error', errorId: 'err-1' }, timeout: { state: 'testing' }, offline: { state: 'waiting' },
      empty: { state: 'not-applicable' }, 'null-fields': { state: 'not-called' },
    },
  }],
};
const OPENED: Extract<HostMsg, { type: 'openedTraffic' }> = {
  type: 'openedTraffic', file: { id: 'f1', name: 'bug.har', kind: 'har', count: 1, skipped: 2, problems: ['Entry 3: no request URL.'] },
  exchanges: [ex('open-f1-0', { matchedRuleId: 'old', url: 'https://staging.example.com/items/1' })],
};

/** v0.19.0 (CONTRACTS §27.1, §27.2). */
const V19_RULE: Rule = {
  id: 'r-ws', enabled: true, name: 'Prices without a server', match: { url: 'wss://live.example.com/*' },
  action: {
    kind: 'wsMock', protocol: 'prices.v2', onOpen: [{ text: '{"type":"welcome"}' }, { base64: 'AAEC', delayMs: 5 }],
    replies: [{ contains: '"type":"ping"', messages: [{ text: '{"type":}' }], times: 2 }, ...['a', 'b', 'c'].map((contains) => ({ contains, messages: [] }))],
    repeat: { messages: [{ text: 'tick' }], everyMs: 1000 }, close: { afterMs: 5000, code: 4001, reason: 'over' },
  },
};
const V19_APPS: AppInfo[] = [
  { app: 'android:1', name: 'shop', device: 'Pixel 9', place: 'p1', running: true }, { app: 'ios:2', name: 'shop', device: 'iPad', place: 'p2', running: true },
  ...[3, 4, 5].map((n) => ({ app: `macos:${n}`, name: `tool${n}`, device: 'macOS', place: `p${n}`, running: n === 3 })),
];
const V19: Record<string, Exchange> = {
  before: ex('before', { app: 'android:1', run: 'run-1' }),
  caused: ex('caused', { app: 'ios:2', run: 'run-2', source }),
  ...Object.fromEntries([3, 4, 5].map((n) => [`tool${n}`, ex(`tool${n}`, { app: `macos:${n}`, run: `run-${n}` })])),
  open: ex('open', { kind: 'websocket', url: 'wss://live.example.com/prices', status: 101, state: 'pending', durationMs: undefined, frames: frames18, app: 'android:1', simulated: 'WebSocket mock', matchedRuleId: 'r-ws' }),
};

const RULES: Rule[] = [
  { id: 'r-shared', enabled: true, shared: true, name: 'Team flags', match: { url: '*/flags' }, action: { kind: 'block', mode: 'reset' } } as unknown as Rule,
  { id: 'r-mock', enabled: true, name: 'Mock items', match: { method: 'GET', url: '*/items/mocked*' }, action: { kind: 'mock', status: 200, headers: {}, body: '{}' } } as unknown as Rule,
  { id: 'r-agent', enabled: true, name: '[agent] Block it', match: { url: '*/items/agentRule*' }, action: { kind: 'block', mode: 'reset' }, times: 3 } as unknown as Rule,
  { id: 'r-off', enabled: false, name: 'Off', match: { url: '*/off' }, action: { kind: 'breakpoint', phase: 'both' } } as unknown as Rule,
];

const STATUS: Status = {
  proxyRunning: true, port: 8899, interceptEnabled: true, sessions: 1,
  lan: { host: '192.0.2.10', port: 9000 },
  agent: { access: 'full', clients: 1, mcpUrl: 'http://127.0.0.1:1/mcp' } as Status['agent'],
  networkProfile: { kind: 'throttle', latencyMs: 300, kbps: 800 } as unknown as Status['networkProfile'],
  warnings: [
    { id: 'w1', kind: 'background-isolate', text: 'Requests from background isolate "decoder" are not intercepted.' },
    { id: 'w2', kind: 'native-client', text: 'This app also uses a native HTTP client.' },
    { id: 'w3', kind: 'bypass', text: 'Requests to metrics.example.com bypass the proxy.' },
  ] as Status['warnings'],
  sharedRules: { file: '.vscode/flutter-intercept.json', count: 1, problems: ['Rule 5 skipped: match.url is required.'], pendingApproval: 2, pending: [{ name: 'Search to staging', reason: 'it sends traffic to staging.example.com' }, { name: 'Sign all', reason: 'it sets request headers' }] },
  upstreamProxy: '127.0.0.1:8888', upstreamProxyInsecure: true, upstreamProxySource: 'flutterIntercept',
  tlsPassthrough: ['pinned.example.com', '*.bank.example'],
  clientCertificates: [{ host: '*.corp.example' }, { host: 'bad.example', problem: 'file not found' }],
  learnedPassthrough: [{ host: 'mtls.example.com', port: 443, reason: 'client-certificate' }],
  autoPassthrough: true,
  grpc: { enabled: true, decryptHosts: ['api.example.com'], schema: { methods: 3, messages: 5, problems: [] } },
  collections: [{
    id: 'shop', name: 'Shop API', file: 'shop.json', format: 'postman', enabled: true, unmatched: 'passthrough', endpoints: 3, mocked: 2, noExample: 1, generated: 0, off: 0,
    unresolved: [], origins: ['https://api.example.com'], problems: [], overrides: 0,
  }],
};

const clean = (s: string) => s.replace(/\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?/g, '<time>').replace(/\s+/g, ' ').trim();
/** Accessible name as the panel sets it: aria-label, a wrapping label, the text, then title / placeholder. */
function nameOf(el: Element): string {
  const label = el.getAttribute('aria-label') ?? el.closest('label')?.textContent ?? '';
  return clean(label || el.textContent || el.getAttribute('title') || el.getAttribute('placeholder') || '');
}

const controls = new Set<string>();
const facts = new Set<string>();
const FACTS = '.badge, .statusline > *, .detail-facts, .source, .msg, .warning-text, .approval-list li, .approval-text, .replay-text, .host-error-text, .pause-banner, .list-head span, .row > span, .url, .section-title, .rule-sub, .hint, .upstream-chip, .c-host, .c-path, .c-state'
  + ', .file-main, .parts-count, .part-line > :not(.file-actions-inline, .seg), .jwt-note, .jwt-title, .jwt-times span, .issue-what, .issue-sub, .chip-text'
  + ', .err-link-text, .err-line-text, .run-divider, .file-bar-text, .file-notes, .check-sum, .check-cell, .check-table th, .ws-pause-what, .pe-summary'
  + ', .ws-mock legend, .nt-title, .nt-answer, .nt-changed, .report-note, .ws-reply-head, .check-apps legend, .err-app, .rule-notes li';

function collect(): void {
  for (const el of root.querySelectorAll('button, [role=tab], [role=menuitem], input, select, textarea')) {
    controls.add(nameOf(el));
    if (el.tagName === 'SELECT') for (const o of el.querySelectorAll('option')) controls.add(`${nameOf(el).slice(0, 40)} › ${clean(o.textContent ?? '')}`);
  }
  for (const el of root.querySelectorAll('[role=listbox], [role=separator][tabindex], [role=menu], [role=dialog]')) controls.add(clean(el.getAttribute('aria-label') ?? ''));
  for (const el of root.querySelectorAll(FACTS)) facts.add(clean(el.textContent ?? ''));
  for (const el of root.querySelectorAll('[title]')) facts.add(`title: ${clean(el.getAttribute('title') ?? '')}`);
}

const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const escape = (el: Element) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });

/** Everything reachable from here without changing the view: opens each menu and each closed expander once. */
async function collectAll(): Promise<void> {
  collect();
  const closed = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]:not([disabled])'));
  for (let i = 0; i < closed().length; i++) {
    const b = closed()[i];
    const menu = b.getAttribute('aria-haspopup') === 'menu';
    await click(b);
    collect();
    if (menu) {
      const m = root.querySelector('[role=menu]');
      if (m) await escape(m);
    } else if (b.isConnected && b.getAttribute('aria-expanded') === 'true') {
      await click(b);
    }
  }
}

async function mount(persisted?: unknown, status: Status = STATUS, exchanges = EXCHANGES): Promise<void> {
  const host: Host = { post: () => {}, getState: <T,>() => persisted as T | undefined, setState: () => {}, onMessage: (l) => { listener = l; return () => {}; } };
  await act(() => { render(<App host={host} />, root); });
  await act(async () => {
    listener!({ type: 'snapshot', exchanges: Object.values(exchanges), rules: RULES, status });
    listener!({ type: 'recordings', recordings: [{ id: 'rec', name: 'Checkout', createdAt: T0, exchanges: 3, redacted: true }] });
    listener!({ type: 'authFlows', flows: [{ steps: [{ exchangeId: 'plain', role: 'unauthorized', at: T0 }], problem: 'The retry got 401 again' }] } as unknown as HostMsg);
    await tick();
  });
}

function check(state: string): void {
  const now = { controls: [...controls].filter(Boolean).sort(), facts: [...facts].filter(Boolean).sort() };
  if (WRITE) { written[state] = now; return; }
  expect(known[state], `state "${state}" is not in ui-inventory.json`).toBeDefined();
  // A name also counts when it is part of a longer one now (e.g. a menu label with a hint), a tooltip inside a longer tooltip.
  const has = (list: string[], x: string) => list.includes(x) || (x.startsWith('title: ')
    ? list.some((y) => y.startsWith('title: ') && y.includes(x.slice('title: '.length)))
    : list.some((y) => y.includes(x)));
  expect({ controls: known[state].controls.filter((c) => !has(now.controls, c)), facts: known[state].facts.filter((f) => !has(now.facts, f)) })
    .toEqual({ controls: [], facts: [] });
}

beforeEach(() => {
  controls.clear();
  facts.clear();
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); });

describe('UI inventory (CONTRACTS §25.1): nothing from 0.16.0 is lost', () => {
  for (const [name, e] of Object.entries(EXCHANGES)) {
    it(`request details: ${name}`, async () => {
      const paused = e.state.startsWith('paused');
      await mount({ view: 'traffic', selectedId: e.id, detailTab: paused && e.state === 'paused-request' ? 'request' : 'response', filters: { text: `items` , method: '', statusClasses: [], pausedOnly: false, showBrowser: false } });
      if (!root.querySelector('.detail')) await mountWithoutFilter(e.id);
      await collectAll();
      const expire = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Expire token…');
      if (expire && !expire.disabled) { await click(expire); collect(); }
      for (const t of Array.from(root.querySelectorAll('.tabs [role=tab]'))) { await click(t); collect(); }
      const row = root.querySelector('.row.selected');
      if (row) {
        await act(() => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
        collect();
      }
      check(`details:${name}`);
    });
  }

  for (const view of ['traffic', 'rules', 'collections', 'recordings', 'auth']) {
    it(`view: ${view}`, async () => {
      await mount({ view });
      await act(async () => { listener!({ type: 'error', message: 'Something was refused' }); await tick(); });
      await collectAll();
      check(`view:${view}`);
    });
  }

  it('rule editor, replay, proxy stopped, empty', async () => {
    await mount({ view: 'rules' }, { ...STATUS, replay: { recording: 'Checkout', fallback: 'fail' } });
    const add = Array.from(root.querySelectorAll('button')).find((b) => b.textContent?.includes('Add rule'))!;
    await click(add);
    await collectAll();
    await act(async () => { listener!({ type: 'snapshot', exchanges: [], rules: [], status: { proxyRunning: false, interceptEnabled: false, sessions: 0 } }); await tick(); });
    collect();
    check('editor-and-empty');
  });

  for (const [name, e] of Object.entries(V17)) {
    it(`v0.17.0 request details: ${name}`, async () => {
      await mount({ view: 'traffic', selectedId: e.id, detailTab: 'response' }, STATUS, V17);
      for (const t of Array.from(root.querySelectorAll('.tabs [role=tab]'))) {
        await click(t);
        await collectAll();
        for (const d of root.querySelectorAll('details')) { await act(() => { d.open = true; d.dispatchEvent(new Event('toggle')); }); collect(); }
      }
      check(`v17:${name}`);
    });
  }

  it('v0.17.0: issues and compare', async () => {
    await mount({ view: 'traffic', selectedId: 'svg' }, STATUS, V17);
    await act(async () => { listener!({ type: 'trafficIssues', issues: ISSUES }); await tick(); });
    const named = (start: string) => Array.from(root.querySelectorAll('button')).find((b) => nameOf(b).startsWith(start))!;
    await click(root.querySelector('.issues-toggle')!);
    collect();
    await click(named('Hide '));
    await click(named('Show hidden issues'));
    collect();
    await click(named('Show requests'));
    collect();
    const menu = (row: number) => act(() => { root.querySelectorAll('.row')[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
    await menu(0);
    collect();
    await click(named('Select for compare'));
    await menu(1);
    collect();
    check('v17:issues-and-compare');
  });

  const send = (...msgs: HostMsg[]) => act(async () => { for (const m of msgs) listener!(m); await tick(); });
  const press = (start: string) => click(Array.from(root.querySelectorAll('button')).find((b) => nameOf(b).startsWith(start))!);
  const everyTab = async () => {
    for (const t of Array.from(root.querySelectorAll('.tabs [role=tab]'))) { await click(t); await collectAll(); }
  };

  it('v0.18.0: app errors, restarts, since last restart', async () => {
    await mount({ view: 'traffic', selectedId: 'caused' }, STATUS, V18);
    await send({ type: 'appErrors', errors: ERRORS });
    await everyTab();
    await click(root.querySelector('.errors-toggle')!);
    await press('Details');
    collect();
    await press('Hide A RenderFlex');
    await press('Show hidden app errors');
    collect();
    await press('Since last restart');
    collect();
    check('v18:errors');
  });

  it('v0.18.0: resilience check', async () => {
    await mount({ view: 'traffic', selectedId: 'bad' }, STATUS, V18);
    await click(root.querySelector('.check-toggle')!);
    await send({ type: 'faultEndpoints', canRestart: true, endpoints: [{ key: 'k', method: 'GET', host: 'api.example.com', route: '/items/{id}', count: 4 }, { key: 'k2', method: 'GET', host: 'api.example.com', route: '/me', count: 1 }] });
    collect();
    await send({ type: 'appErrors', errors: ERRORS }, { type: 'faultRun', run: CHECK });
    collect();
    await send({ type: 'faultRun', run: { ...CHECK!, state: 'stopped', problem: 'The app could not be restarted.' } });
    collect();
    check('v18:check');
  });

  it('v0.18.0: an opened file', async () => {
    await mount({ view: 'traffic', selectedId: 'caused' }, STATUS, V18);
    await send(OPENED);
    await collectAll();
    await click(root.querySelector('.row')!);
    await everyTab();
    await act(() => { root.querySelector('.row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
    collect();
    check('v18:file');
  });

  it('v0.18.0: WebSocket messages', async () => {
    await mount({ view: 'traffic', selectedId: 'open' }, STATUS, V18);
    await everyTab();
    await click(Array.from(root.querySelectorAll('.tabs [role=tab]')).find((t) => t.textContent!.startsWith('Messages'))!);
    await press('Send a message');
    collect();
    await click(Array.from(root.querySelectorAll<HTMLElement>('.row')).find((r) => r.textContent!.includes('/feed'))!);
    await everyTab();
    check('v18:websocket');
  });

  it('v0.18.0: a breakpoint for WebSocket messages', async () => {
    await mount({ view: 'rules' });
    await send({ type: 'rules', rules: [{ id: 'ws', enabled: true, match: { url: 'wss://live.example.com/*', message: 'order' }, action: { kind: 'breakpoint', phase: 'both' } }] });
    await click(root.querySelector('.rule-buttons button[title=Edit]')!);
    collect();
    check('v18:rule');
  });

  it('v0.18.0: the custom network profile', async () => {
    await mount({ view: 'traffic' });
    await click(root.querySelector('button[title="Edit the custom profile"]')!);
    collect();
    check('v18:profile');
  });

  it('v0.19.0: a WebSocket mock in the rule editor', async () => {
    await mount({ view: 'rules' });
    const edit = () => click(root.querySelector('.rule-buttons button[title=Edit]')!);
    await send({ type: 'rules', rules: [V19_RULE] });
    await edit();
    collect();
    for (const b of Array.from(root.querySelectorAll('.ws-reply .ws-toggle'))) await click(b);
    collect();
    await click(root.querySelector('.rule-editor .re-actions button[type=button]')!);
    // Another kind on the same pattern, and the mock on another one.
    await send({ type: 'rules', rules: [{ ...V19_RULE, action: { kind: 'mock', status: 200, body: '' } }] });
    await edit();
    collect();
    await press('Use a WebSocket mock');
    const url = root.querySelector<HTMLInputElement>('.re-url')!;
    await act(() => { url.value = 'https://live.example.com/*'; url.dispatchEvent(new Event('input', { bubbles: true })); });
    await click(root.querySelector('.rule-editor button[type=submit]')!);
    collect();
    check('v19:ws-mock');
  });

  it('v0.19.0: what "Mock this" left out', async () => {
    await mount({ view: 'traffic', selectedId: 'open' }, STATUS, V18);
    await press('Mock this');
    await send({ type: 'rules', rules: [V19_RULE, ...RULES], notes: Array.from({ length: 7 }, (_, i) => `${i + 1} messages left out.`) });
    collect();
    check('v19:mock-notes');
  });

  it('v0.19.0: several apps', async () => {
    await mount({ view: 'traffic', selectedId: 'open' }, STATUS, V19);
    await send({ type: 'apps', apps: V19_APPS }, { type: 'appErrors', errors: [...ERRORS, { ...ERRORS[1], id: 'err-3', message: 'Bad state', app: 'macos:3', links: [] }] });
    await everyTab();
    await click(Array.from(root.querySelectorAll('.tabs [role=tab]')).find((t) => t.textContent!.startsWith('Messages'))!);
    await press('Send a message');
    collect();
    await click(root.querySelector('.errors-toggle')!);
    collect();
    await click(root.querySelector('.app-chip')!);
    collect();
    check('v19:apps');
  });

  it('v0.19.0: resilience check with several apps, started by an agent', async () => {
    await mount({ view: 'traffic' }, STATUS, V19);
    await send({ type: 'apps', apps: V19_APPS });
    await click(root.querySelector('.check-toggle')!);
    await send({ type: 'faultEndpoints', canRestart: true, endpoints: [{ key: 'k', method: 'GET', host: 'api.example.com', route: '/items/{id}', count: 4 }] });
    collect();
    await send({ type: 'faultRun', run: { ...CHECK!, app: V19_APPS[0].app, by: 'agent' } });
    collect();
    check('v19:check');
  });

  it('v0.20.0: why there is no traffic, sample traffic, the report', async () => {
    await mount({ view: 'traffic' }, STATUS, {});
    collect();
    await press('Why is there no traffic?');
    collect();
    await send({ type: 'noTraffic', answers: [
      { reason: 'no-reverse', certain: true, app: 'shop', text: 'The device has lost its connection.', fix: 'Connect it again.', action: 'reconnect' },
      { reason: 'nothing-sent', certain: false, text: 'This app may not have sent a request yet.' },
    ] });
    await press('Connect again');
    collect();
    await send({ ...OPENED, file: { ...OPENED.file, name: 'x', kind: 'sample', skipped: 0, problems: [] } });
    collect();
    await click(root.querySelector('.row')!);
    await press('Copy as');
    await press('Report…');
    await send({ type: 'report', id: 'open-f1-0', markdown: '# GET /items/1' });
    collect();
    check('v20:first-steps');
  });

  if (WRITE) it('writes the inventory', save);
});

async function mountWithoutFilter(id: string): Promise<void> {
  render(null, root);
  await mount({ view: 'traffic', selectedId: id });
}
