/**
 * Dev harness data for v0.20.0 (CONTRACTS §28), made up: the answers to "Why is there no traffic?", the sample traffic and the
 * report of a request.
 *
 * URL params:  ?empty=1&stream=0 for the empty panel · ?why=off|several|maybe|tunnel|never|error · ?whyMs=1200
 *              ?report=never|error|long · ?reportMs=300 · ?sample=never
 */
import type { Exchange, HostMsg, NoTrafficAnswer, OpenedFile, ViewMsg } from '../src/protocol';

export interface FakeHost20 {
  params: URLSearchParams;
  send(m: HostMsg): void;
  find(id: string): Exchange | undefined;
  openFile(file: OpenedFile, exchanges: Exchange[]): void;
}

const AGAIN = 'Stop the app and start it again (a hot restart is not enough).';
const NO_APP: NoTrafficAnswer[] = [
  { reason: 'no-app', certain: true, text: 'No app that Flutter Intercept could prepare is running.', fix: 'Start your app here with F5 (Run > Start Debugging).', action: 'start-app' },
  { reason: 'no-app', certain: false, text: 'If your app is running, it may have been started in a terminal or in another window, and Flutter Intercept can\'t see it there.', fix: 'Stop it there and start it here with F5 (Run > Start Debugging).' },
];
const WHY: Record<string, NoTrafficAnswer[]> = {
  'no-app': NO_APP,
  off: [{ reason: 'off', certain: true, text: 'Flutter Intercept is turned off, so apps start without it.', fix: 'Turn it on, then start your app with F5 (Run > Start Debugging).', action: 'turn-on' }],
  several: [
    { reason: 'no-reverse', certain: true, app: 'shop (Pixel 9)', text: 'The Android device has lost its connection to Flutter Intercept on this computer (adb reverse).', fix: 'Connect it again; the app can keep running.', action: 'reconnect' },
    { reason: 'bypass', certain: true, app: 'driver', text: 'Requests of this app to api.example.com, cdn.example.com and login.example.com go to the server directly, not through Flutter Intercept.', fix: 'Look for HttpOverrides or connectionFactory in the code of the app, and leave them out in debug builds.', action: 'guide' },
    { reason: 'started-before', certain: true, app: 'backoffice_with_a_very_long_name_that_wraps', text: 'This app was started while Flutter Intercept was turned off.', fix: AGAIN, action: 'restart-app' },
    { reason: 'nothing-sent', certain: false, app: 'tool', text: 'This app may not have sent a request yet.', fix: 'Use the app so that it sends one, then look again.' },
    { reason: 'unknown', certain: false, app: 'tool', text: 'Flutter Intercept doesn\'t know why this app shows no requests.', fix: 'Look at the log for this launch.', action: 'show-log' },
  ],
  maybe: [{ reason: 'nothing-sent', certain: false, text: 'This app may not have sent a request yet.', fix: 'Use the app so that it sends one, then look again.' }],
  tunnel: [{ reason: 'passthrough', certain: true, text: 'Connections of this app to pinned.example.com are passed on without being read.', fix: 'Show the connections that are passed on, and see why.', action: 'show-tunnels' }],
  filtered: [{ reason: 'filtered', certain: true, text: 'There are 28 requests, but the filters of the panel hide them.', fix: 'Clear the filters.', action: 'clear-filters' }],
};

const JSON_CT = { 'content-type': 'application/json' };
function sample(): Exchange[] {
  const at = Date.parse('2026-01-14T09:12:00Z');
  const rows: [string, string, number, unknown][] = [
    ['GET', 'config', 200, { newCheckout: true }], ['POST', 'login', 200, { user: 'Ada', plan: 'pro' }], ['GET', 'products?page=1', 200, { items: [{ id: 1, name: 'Trail shoe', price: 89.5 }], next: 2 }],
    ['GET', 'products/1', 200, { id: 1, name: 'Trail shoe', price: 89.5, sizes: [40, 41, 42] }], ['GET', 'products/99', 404, { error: 'not_found' }], ['POST', 'cart', 201, { items: 1, total: 89.5 }],
    ['GET', 'recommendations', 500, { error: 'internal' }],
  ];
  return rows.map(([method, path, status, body], i) => ({
    id: `open-sample-${i + 1}`, startedAt: at + i * 700, method, url: `https://api.shop.example/v1/${path}`, state: 'completed', status, durationMs: 40 + ((i * 53) % 260),
    requestHeaders: { accept: 'application/json', ...(method === 'POST' ? JSON_CT : {}) }, ...(method === 'POST' ? { requestBody: { text: '{"made":"up"}', encoding: 'utf8' as const } } : {}),
    responseHeaders: JSON_CT, responseBody: { text: JSON.stringify(body), encoding: 'utf8' as const },
  }));
}

/** Like the real one in its shape. It has markup of a server in it: the dialog shows it as text. */
function report(e: Exchange, long: boolean): string {
  const path = new URL(e.url).pathname;
  const body = e.responseBody?.text || e.responseBody?.head || '(no body)';
  return [
    `# ${e.method} ${path} answered ${e.status ?? 'nothing'}, and the app failed`, '',
    `- When: ${new Date(e.startedAt).toISOString()}`, `- URL: ${e.url}`, `- Status: ${e.status ?? '-'}`, `- Duration: ${e.durationMs ?? '-'} ms`, '',
    '## Request', '', '```http', 'accept: application/json', 'authorization: [redacted]', '```', '',
    '## Response', '', '```json', body, '```', '',
    '## App error', '', "type 'Null' is not a subtype of type 'String'", '', 'Field `name` was null; `lib/models/user.dart:24`', '', '<img src=x onerror=alert(1)>', '',
    '## Try it', '', '```sh', `curl '${e.url}' -H 'accept: application/json'`, '```', '',
    ...(long ? Array.from({ length: 300 }, (_, i) => `line ${i + 1} ${'long '.repeat(12)}`) : []),
  ].join('\n');
}

export function createV20(host: FakeHost20) {
  const { params, send } = host;
  const later = (m: HostMsg, ms: number) => setTimeout(() => send(m), ms);
  return {
    handle(msg: ViewMsg): boolean {
      switch (msg.type) {
        case 'explainNoTraffic': {
          const why = params.get('why') ?? 'no-app';
          const ms = Number(params.get('whyMs') ?? 1200);
          if (why === 'error') later({ type: 'error', message: 'This is not available here.' }, ms);
          else if (why !== 'never') later({ type: 'noTraffic', answers: WHY[why] ?? NO_APP }, ms);
          return true;
        }
        case 'noTrafficAction': console.info(`[fake-host] would do: ${msg.action}`); return true;
        case 'openSample': {
          const list = sample();
          if (params.get('sample') !== 'never') host.openFile({ id: 'sample', name: 'Sample traffic, made up', kind: 'sample', count: list.length, skipped: 0, problems: [] }, list);
          return true;
        }
        case 'makeReport': {
          const e = host.find(msg.id);
          const mode = params.get('report');
          const ms = Number(params.get('reportMs') ?? 300);
          if (mode === 'error' || !e) later({ type: 'error', message: 'This request is no longer available.' }, ms);
          else if (mode !== 'never') later({ type: 'report', id: msg.id, markdown: report(e, mode === 'long') }, ms);
          return true;
        }
        case 'saveReport': later({ type: 'bodySaved', name: 'report.md' }, 300); return true;
        default: return false;
      }
    },
  };
}
