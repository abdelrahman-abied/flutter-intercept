// Takes the README pictures again (packages/extension/media/screenshots), from the dev harness with made-up data only.
//   npm run dev                                  in another terminal
//   node dev/screenshots.mjs [folder] [name…]    all pictures, or only the named ones
// Needs Chrome: CHROME=<path> when it isn't in /Applications. FI_DEV_URL when the harness isn't on port 5178.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [folder, ...only] = process.argv.slice(2);
const OUT = resolve(folder ?? join(here, '../../extension/media/screenshots'));
const BASE = process.env.FI_DEV_URL ?? 'http://127.0.0.1:5178';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// ---------------------------------------------------------------- scenes

/** Runs in the page: what the scenes below use to click and to speak for the extension. */
const LIB = `
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const host = async (...msgs) => { for (const m of msgs) window.postMessage(m, '*'); await wait(120); };
  const all = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length);
  const label = (e) => e.getAttribute('aria-label') ?? e.textContent.trim();
  const need = (e, what) => { if (!e) throw new Error('not on the page: ' + what); return e; };
  const click = async (name, sel = 'button, summary, [role=tab], [role=menuitem]') => {
    need(all(sel).find((e) => (name instanceof RegExp ? name.test(label(e)) || name.test(e.textContent) : label(e) === name || e.textContent.trim() === name)), name).click();
    await wait(120);
  };
  const row = async (text) => { need(all('.row').findLast((e) => e.textContent.includes(text)), 'row ' + text).click(); await wait(200); };
`;
/** Only plain HTTP traffic: no WebSocket, gRPC, tunnel or certificate samples. */
const PLAIN = 'n=28&coverage=0&v8=0&v14=0&grpc=0&grpcMessages=0&v17=0';

const shop = {
  id: 'shop-api', overrides: 0, name: 'Shop API', file: 'api/shop.postman_collection.json', format: 'postman', enabled: true,
  unmatched: 'passthrough', endpoints: 24, mocked: 24, noExample: 0, generated: 0, off: 0, unresolved: [],
  origins: ['https://api.shop.example'], problems: [],
};
const store = {
  enabled: true, snapshots: [], changed: true, problems: [], dynamic: 'random',
  resources: [
    { name: 'todos', path: '/todos/:id', idField: 'id', count: 4, remembers: true, detected: true },
    { name: 'users', path: '/users/:id', idField: 'id', count: 10, remembers: true, detected: true },
    { name: 'orders', path: '/orders/:orderId', idField: 'orderId', count: 0, remembers: true, detected: true, overridden: true },
  ],
  auth: { available: true, enabled: true, login: 'POST /auth/login', refresh: 'POST /auth/refresh', ttlSeconds: 3600, protect: 'declared', sessions: 2, problems: [] },
};
const collections = (...list) => ({
  type: 'snapshot', exchanges: [], rules: [],
  status: { proxyRunning: true, port: 8899, interceptEnabled: true, sessions: 1, collections: list },
});
const ep = (method, path, name, folder, examples, over = {}) => ({
  key: `${method} {{baseUrl}}${path}`, method, name, folder, url: `https://api.shop.example${path}`,
  examples: examples.map(([n, status]) => ({ name: n, status })), ...over,
});
const USER = 'GET {{baseUrl}}/users/:id';
const js = JSON.stringify;

const JSON_CT = { 'content-type': 'application/json' };
const API = 'https://api.shop.example.com/v1';
const RULES = [
  { id: 'shared_flags_file', enabled: true, shared: true, name: 'Feature flags (team mock file)', match: { method: 'GET', url: `${API}/flags` }, action: { kind: 'mock', status: 200, headers: JSON_CT, body: '{}', bodyFile: '.vscode/flutter-intercept/mocks/flags.json' } },
  { id: 'rule_bp_cart', enabled: true, name: 'Inspect cart writes', match: { method: 'POST', url: `${API}/cart/*` }, action: { kind: 'breakpoint', phase: 'request' } },
  { id: 'rule_seq_profile', enabled: true, name: 'Profile save: 500, then the real server', match: { method: 'PUT', url: `${API}/profile` }, action: { kind: 'sequence', then: 'passthrough', steps: [{ action: { kind: 'mock', status: 500, headers: JSON_CT, body: '{}' }, count: 1 }] } },
  { id: 'rule_throttle_feed', enabled: true, name: 'Slow feed', match: { method: 'GET', url: `${API}/feed` }, action: { kind: 'throttle', latencyMs: 1200, kbps: 256 } },
  { id: 'rule_mutate_shot', enabled: true, name: 'Product image → null', match: { method: 'GET', url: `${API}/products/*` }, action: { kind: 'mutate', ops: [{ path: '$.image', op: 'null' }] } },
  { id: 'rule_block_ads', enabled: true, name: 'No ads', match: { url: 'https://ads.*' }, action: { kind: 'block', mode: 'reset' } },
  { id: 'rule_bp_me', enabled: false, name: 'Break on /me response', match: { method: 'GET', url: `${API}/me` }, action: { kind: 'breakpoint', phase: 'response' } },
];
/** No shared rule waiting for approval, so the pictures don't all show that bar. */
const CALM = `await host(${js({ type: 'status', status: { proxyRunning: true, port: 8899, interceptEnabled: true, sessions: 1 } })});`;
/** One upload with a drawn photo (no real picture), a JSON part and a PDF. */
const UPLOAD = `
  const c = Object.assign(document.createElement('canvas'), { width: 360, height: 200 }), g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 200); sky.addColorStop(0, '#f6b26b'); sky.addColorStop(1, '#fde7c8'); g.fillStyle = sky; g.fillRect(0, 0, 360, 200);
  g.fillStyle = '#fff4d6'; g.beginPath(); g.arc(270, 62, 26, 0, 7); g.fill();
  for (const [color, y, k] of [['#7a93ac', 110, 30], ['#4f6d7a', 140, 22], ['#2f4858', 168, 14]]) {
    g.fillStyle = color; g.beginPath(); g.moveTo(0, 200); for (let x = 0; x <= 360; x += 4) g.lineTo(x, y + Math.sin(x / 38 + y) * k); g.lineTo(360, 200); g.fill();
  }
  const png = atob(c.toDataURL('image/png').split(',')[1]), b = 'dio-boundary-1764';
  const part = (head, bytes) => '--' + b + '\\r\\ncontent-disposition: form-data; ' + head + '\\r\\n\\r\\n' + bytes + '\\r\\n';
  const body = part('name="review"\\r\\ncontent-type: application/json', '{"stars": 5, "text": "Fits well, quick delivery"}')
    + part('name="photo"; filename="view from the tent.png"\\r\\ncontent-type: image/png', png)
    + part('name="receipt"; filename="receipt.pdf"\\r\\ncontent-type: application/pdf', '%PDF-1.4\\n' + ' '.repeat(18000) + '\\n%%EOF') + '--' + b + '--\\r\\n';
  await host({ type: 'exchange', exchange: {
    id: 'shot_upload', startedAt: Date.now(), method: 'POST', url: '${API}/reviews', state: 'completed', status: 201, durationMs: 412,
    requestHeaders: { 'content-type': 'multipart/form-data; boundary=' + b }, requestBody: { text: btoa(body), encoding: 'base64' },
    responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"id":"r_310","state":"published"}', encoding: 'utf8' } } });`;
const NEW = PLAIN.replace('&v17=0', '');

const SCENES = {
  'traffic-dark': { size: [1400, 600], query: PLAIN, run: `${CALM} await row('page=4&limit='); await click('Response');` },
  'traffic-light': { size: [1400, 600], query: `${PLAIN}&theme=vscode-light`, run: `${CALM} await row('page=4&limit='); await click('Response');` },
  'paused-response-dark': {
    size: [1400, 660], query: PLAIN,
    run: `${CALM} await row('paused res');
      const body = need(all('textarea').at(-1), 'body editor');
      if (!body.value.includes('"plan": "pro"')) throw new Error('the sample body changed');
      body.value = body.value.replace('"plan": "pro"', '"plan": "free"');
      body.dispatchEvent(new Event('input', { bubbles: true })); await wait(200);`,
  },
  'mock-this-dark': { size: [1400, 640], query: PLAIN, run: `${CALM} await host(${js({ type: 'rules', rules: RULES })}); await row('/v1/products/167'); await click(/^Mock/); await click('Format');` },
  'rules-dark': { size: [1400, 400], query: PLAIN, run: `${CALM} await host(${js({ type: 'rules', rules: RULES })}); await click(/^Rules/);` },
  'previews-dark': { size: [1400, 600], query: PLAIN, run: `${CALM} ${UPLOAD} await row('/v1/reviews'); await click('Request');` },
  'jwt-dark': { size: [1400, 600], query: `${NEW}&v18=0`, run: `${CALM} need(all('.row').findLast((e) => e.textContent.includes('/v1/me') && e.textContent.includes('401')), 'the 401').click(); await wait(200); await click('Request'); await click(/^Decode/);` },
  'issues-dark': { size: [1400, 480], query: `${NEW}&v18=0`, run: `${CALM} await row('/v1/settings'); await click(/issues/i);` },
  'app-errors-dark': { size: [1400, 600], query: NEW, run: `${CALM} await click(/^App errors/); await click(/^Details of type/);` },
  'resilience-check-dark': {
    size: [1400, 600], query: `${NEW}&faultMs=30`,
    run: `${CALM} await click(/Resilience check/); await click(/^All 5/, 'label, button'); await click(/^Start/); await wait(1700);`,
  },
  'websocket-edit-dark': {
    size: [1400, 600], query: `${NEW}&wsPaused=1`,
    run: `${CALM} await row('/chat'); await click(/^Request/);
      const text = need(all('.ws-pause-editor textarea')[0], 'the held message');
      text.value = '{"type":"order","orderId":"o_7731","items":[],"total":0}';
      text.dispatchEvent(new Event('input', { bubbles: true })); await wait(200);`,
  },
  'websocket-mock-dark': {
    size: [1400, 760], query: `${NEW}&wsMock=1`,
    run: `${CALM} await click(/^Rules/); need([...need(all('.rule-item').find((e) => e.textContent.includes('Prices without a server')), 'the mock rule').querySelectorAll('button')].find((b) => label(b) === 'Edit'), 'Edit').click(); await wait(200);
      const action = need(all('legend').find((e) => e.textContent === 'Action'), 'the action');
      let pane = action.parentElement; while (pane.scrollHeight <= pane.clientHeight || !/auto|scroll/.test(getComputedStyle(pane).overflowY)) pane = pane.parentElement;
      pane.scrollTop += action.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8; await wait(200);`,
  },
  'two-apps-dark': {
    size: [1400, 600], query: `${NEW}&apps=2`,
    run: `${CALM} await row('/v1/orders?page=1'); await click('Response');`,
  },
  'collections-dark': {
    size: [1180, 700], query: PLAIN,
    run: `await click(/^Collections/);
      await host(${js(collections(
        {
          ...shop, endpoints: 46, mocked: 42, noExample: 3, off: 1, overrides: 2, limited: { reasons: ['sets cookies', 'redirects'], answers: 2 },
          seen: { notInCollection: [{ method: 'GET', path: '/cart/{id}', count: 4 }, { method: 'DELETE', path: '/cart', count: 1 }], noExample: [{ endpoint: 'POST {{baseUrl}}/auth/refresh', count: 2 }] },
        },
        { ...shop, id: 'petstore', name: 'Petstore', file: 'api/petstore.yaml', format: 'openapi', endpoints: 19, mocked: 19, unmatched: 'fail', origins: ['https://petstore.example'] },
        { ...shop, id: 'analytics', name: 'Analytics', file: 'api/analytics.postman_collection.json', endpoints: 3, mocked: 0, unresolved: ['analyticsHost'], origins: [] },
      ))});
      await click(/^Shop API/);
      await host(${js({ type: 'collectionEndpoints', id: 'shop-api', endpoints: [
        ep('POST', '/auth/login', 'Log in', ['Auth'], [['Success', 200], ['Wrong password', 401]], { selected: 'Wrong password', overridden: true }),
        ep('POST', '/auth/refresh', 'Refresh', ['Auth'], []),
        ep('GET', '/users/me', 'Me', ['Users'], [['OK', 200]]),
        ep('GET', '/users/:id', 'User by id', ['Users'], [['Found', 200], ['Missing', 404]]),
        ep('GET', '/v2/orders/:orderId/items', 'Order items', ['Users', 'Orders'], [['OK', 200]], { off: true, overridden: true }),
      ] })});
      await click(/not in the collection · /);`,
  },
  'remembered-data-dark': {
    size: [1180, 600], query: PLAIN,
    run: `await click(/^Collections/);
      await host(${js(collections({ ...shop, store }, { ...shop, id: 'payments', name: 'Payments', file: 'api/payments/bruno.json', format: 'bruno', endpoints: 9, mocked: 6, noExample: 3, origins: ['https://pay.shop.example'] }))});
      await click(/^Shop API/); await click('Data'); await click('todos');
      await host(${js({ type: 'storeItems', id: 'shop-api', resource: 'todos', offset: 0, total: 4, items: [
        { id: 1, title: 'Buy coffee beans', completed: false, userId: 1 }, { id: 2, title: 'Call the bank', completed: true, userId: 1 },
        { id: 3, title: 'Book flights', completed: false, userId: 2 }, { id: 7, title: 'Created by the app just now', completed: false, userId: 1 },
      ] })});`,
  },
  'out-of-date-dark': {
    size: [1180, 600], query: PLAIN,
    run: `await click(/^Collections/);
      await host(${js(collections({ ...shop, store, drift: { endpoints: 1, line: 'GET /users/:id now has avatar (and 2 more)' } }))});
      await click(/^Shop API/); await click(/^Out of date:/);
      await host(${js({ type: 'collectionEndpoints', id: 'shop-api', endpoints: [
        ep('POST', '/auth/login', 'Log in', ['Auth'], [['Success', 200], ['Wrong password', 401]]),
        ep('GET', '/users/:id', 'User by id', ['Users'], [['Found', 200], ['Missing', 404]], {
          drift: [{ endpoint: USER, status: 200, samples: 3, since: 1_766_000_000_000, changes: [
            { kind: 'added', path: 'avatar', to: 'string' }, { kind: 'type', path: 'age', from: 'int', to: 'string' }, { kind: 'removed', path: 'nickname', from: 'string' }] }],
        }),
        ep('GET', '/todos', 'Todos', ['Todos'], [['OK', 200]]),
        ep('POST', '/todos', 'Add todo', ['Todos'], [['Created', 201]]),
      ] })});`,
  },
};

// ---------------------------------------------------------------- Chrome

const unknown = only.filter((n) => !SCENES[n]);
if (unknown.length) throw new Error(`No such picture: ${unknown.join(', ')}. There are: ${Object.keys(SCENES).join(', ')}`);
await fetch(`${BASE}/dev/index.html`).catch(() => { throw new Error(`Nothing answers on ${BASE}: start "npm run dev" first.`); });

const profile = mkdtempSync(join(tmpdir(), 'fi-shots-'));
const chrome = spawn(CHROME, ['--headless=new', '--hide-scrollbars', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let failed = 0;
try {
  const endpoint = await new Promise((ok, no) => {
    let text = '';
    chrome.on('error', no);
    chrome.stderr.on('data', (d) => { const m = /ws:\/\/\S+/.exec(text += d); if (m) ok(m[0]); });
    setTimeout(() => no(new Error('Chrome did not start.')), 15_000).unref();
  });
  const pages = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json`)).json();
  const ws = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m.result ?? m); waiting.delete(m.id); };
  const send = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });

  mkdirSync(OUT, { recursive: true });
  for (const [name, { size: [width, height], query, run }] of Object.entries(SCENES)) {
    if (only.length && !only.includes(name)) continue;
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    await send('Page.navigate', { url: 'about:blank' }); // a fresh page, not the previous scene's
    await send('Page.navigate', { url: `${BASE}/dev/index.html?bare=1&stream=0&seed=10&ui=null&${query}` });
    await new Promise((r) => setTimeout(r, 1200));
    const r = await send('Runtime.evaluate', { expression: `(async () => {${LIB}${run}; document.activeElement?.blur(); await wait(400); })()`, awaitPromise: true });
    if (r.exceptionDetails) { failed++; console.error(`FAIL ${name}: ${r.exceptionDetails.exception?.description?.split('\n')[0]}`); continue; }
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, 'base64'));
    console.log(`${name}.png  ${width * 2} × ${height * 2}`);
  }
  ws.close();
} finally {
  chrome.kill();
  await new Promise((r) => { chrome.once('exit', r); setTimeout(r, 3000).unref(); });
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
