// @vitest-environment happy-dom
// v0.18.0 in the panel: app errors (CONTRACTS §26.4), screen and restart dividers (§26.5), WebSocket messages (§26.6),
// opened files (§26.7) and the resilience check (§26.9).
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/components/App';
import { caseLabel } from '../src/faults';
import { FAULT_CASES } from '../src/protocol';
import type { AppError, Exchange, FaultRun, HostMsg, OpenedFile, Rule, ViewMsg, WsEdit } from '../src/protocol';
import type { Host } from '../src/host';
import { ex, pausedRequest, rule, status } from './fixtures';

let root: HTMLElement;
let posted: ViewMsg[];
let listener: ((m: HostMsg) => void) | undefined;
let copied: string[];

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function mount(persisted?: unknown) {
  const host: Host = {
    post: (m) => { posted.push(m); }, getState: <T,>() => persisted as T | undefined, setState: () => {},
    onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
  };
  await act(() => { render(<App host={host} />, root); });
}
const emit = (...msgs: HostMsg[]) => act(async () => { for (const m of msgs) listener!(m); await tick(); });
async function show(list: Exchange[], over: { persisted?: object; rules?: Rule[]; more?: HostMsg[] } = {}) {
  await mount({ view: 'traffic', ...over.persisted });
  await emit({ type: 'snapshot', exchanges: list, rules: over.rules ?? [], status }, ...(over.more ?? []));
}
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = root) => scope.querySelector(sel) as T | null;
const $$ = (sel: string, scope: ParentNode = root) => Array.from(scope.querySelectorAll<HTMLElement>(sel));
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const nameOf = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim() || (b.getAttribute('title') ?? '');
const maybe = (label: string | RegExp, scope: ParentNode = root) => $$('button', scope).find((b) => (typeof label === 'string' ? nameOf(b) === label : label.test(nameOf(b))));
const button = (label: string | RegExp, scope: ParentNode = root) => {
  const b = maybe(label, scope);
  if (!b) throw new Error(`button ${label} not found in: ${$$('button', scope).map(nameOf).join(' | ')}`);
  return b;
};
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); await tick(); });
const key = (el: Element, k: string, over: KeyboardEventInit = {}) =>
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over })); });
const type = (el: Element, value: string) => act(() => { (el as HTMLInputElement).value = value; el.dispatchEvent(new Event('input', { bubbles: true })); });
const sent = <T extends ViewMsg['type']>(t: T) => posted.filter((m) => m.type === t) as Extract<ViewMsg, { type: T }>[];
const rows = () => $$('.row[role=option], .row:not(.run-divider)').filter((r) => !r.classList.contains('run-divider'));
const menuOf = async (row: number) => {
  await act(() => { rows()[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
  return $$('[role=menu] [role=menuitem]').map((m) => text(m));
};

beforeEach(() => {
  posted = [];
  copied = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t: string) => { copied.push(t); return Promise.resolve(); } } });
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); vi.restoreAllMocks(); });

// ---------------------------------------------------------------- §26.4

const frame = (fn: string, file: string, line: number) => ({ fn, uri: `package:app/${file}`, line, column: 3 });
const NULL_ERROR: AppError = {
  id: 'err-1', at: 1_700_000_000_000, lastAt: 1_700_000_000_000, count: 1, sessionId: 's', source: 'flutter', library: 'widgets library',
  message: "type 'Null' is not a subtype of type 'String'\nThe relevant error-causing widget was FutureBuilder", appFrame: 1,
  frames: [{ fn: '_Future._complete', uri: 'dart:async/future_impl.dart', line: 1, column: 1 }, frame('User.fromJson', 'models/user.dart', 24)],
  links: [{ exchangeId: 'me', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }, { kind: 'call', fn: 'UserApi.me' }] }],
};
const NEARBY: AppError = {
  id: 'err-2', at: 1_700_000_001_000, lastAt: 1_700_000_003_000, count: 3, sessionId: 's', source: 'unhandled', message: 'A RenderFlex overflowed', frames: [],
  links: [
    { exchangeId: 'orders', confidence: 'possible', evidence: [{ kind: 'class', name: 'OrderTile' }] },
    { exchangeId: 'evicted', confidence: 'possible', evidence: [{ kind: 'call', fn: 'OrdersApi.page' }] },
  ],
};
const traffic = () => [
  ex({ id: 'me', url: 'https://api.example.com/v1/me' }), ex({ id: 'orders', url: 'https://api.example.com/v1/orders' }), ex({ id: 'other', url: 'https://api.example.com/v1/other' }),
];
const errors = (list = [NULL_ERROR, NEARBY]): HostMsg => ({ type: 'appErrors', errors: list });

describe('app errors (§26.4)', () => {
  it('there is a button only when there are errors; it lists them newest first, with the reason in words', async () => {
    await show(traffic());
    expect(maybe(/^App errors/)).toBeUndefined();
    await emit(errors());
    expect(nameOf(button(/^App errors/))).toBe('App errors2');
    await click(button(/^App errors/));
    const items = $$('[role=dialog] .app-error');
    expect(items.map((i) => text($('.err-title', i)))).toEqual(['A RenderFlex overflowed', "type 'Null' is not a subtype of type 'String'"]);
    expect(text($('.err-links', items[1]))).toMatch(/^Likely cause: GET \/v1\/me 200 — name is null in this response, the app expects String; same function UserApi\.me/);
    expect(text($('.err-times', items[0]))).toBe('3 times');
    expect($$('.err-link', items[0]).map(text)).toEqual([
      'Possibly related: GET /v1/orders 200 — same class OrderTileShow request GET /v1/orders',
      'Possibly related: same function OrdersApi.page (the request is no longer kept)',
    ]);
    expect(text(items[0])).not.toMatch(/caus/i);
  });

  it('opens the app\'s own line and any line of the stack; the whole message is one click away', async () => {
    await show(traffic(), { more: [errors([NULL_ERROR])] });
    await click(button(/^App errors/));
    await click(button(/^User\.fromJson/));
    expect(sent('openErrorSource')).toEqual([{ type: 'openErrorSource', id: 'err-1' }]);
    expect(text($('[role=dialog]'))).not.toContain('error-causing widget');
    await click(button(/^Details/));
    expect($('.err-details pre')!.textContent).toBe(NULL_ERROR.message);
    await click($$('.err-details .frame-btn')[0]);
    expect(sent('openErrorSource')[1]).toEqual({ type: 'openErrorSource', id: 'err-1', frame: 0 });
  });

  it('"Show request" selects it and gives the focus back; Escape closes', async () => {
    await show(traffic(), { more: [errors()] });
    await click(button(/^App errors/));
    expect(document.activeElement).toBe($('#errors-title'));
    await click(button('Show request GET /v1/me'));
    expect($('[role=dialog]')).toBeNull();
    expect(text($('.detail .url'))).toContain('/v1/me');
    expect(document.activeElement).toBe(button(/^App errors/));
    await click(button(/^App errors/));
    await key($('[role=dialog]')!, 'Escape');
    expect($('[role=dialog]')).toBeNull();
    expect(document.activeElement).toBe(button(/^App errors/));
  });

  it('hidden: not listed, counted or marked any more, and it can come back', async () => {
    await show(traffic(), { more: [errors()] });
    expect($$('.err-badge')).toHaveLength(2);
    await click(button(/^App errors/));
    await click(button(/^Hide type 'Null'/));
    expect(nameOf(button(/^App errors/))).toBe('App errors1');
    expect($$('.err-badge')).toHaveLength(1);
    expect(document.activeElement).toBe($('#errors-title'));
    await click(button('Show hidden app errors (1)'));
    await click(button(/^Show again/));
    expect($$('.err-badge')).toHaveLength(2);
    await emit({ type: 'cleared' });
    expect(maybe(/^App errors/)).toBeUndefined();
    expect($('[role=dialog]')).toBeNull();
  });

  it('the list says it on the request: a cause only when it is likely', async () => {
    await show(traffic(), { more: [errors()] });
    const badges = rows().map((r) => $('.err-badge', r));
    expect(badges.map(text)).toEqual(['caused an error', 'error nearby', '']);
    expect(badges[0]!.title).toMatch(/^Likely cause of an app error: type 'Null'/);
    expect(badges[1]!.title).toBe('Possibly related to an app error: A RenderFlex overflowed\nsame class OrderTile');
  });

  it('the detail says it at the top, with the next steps', async () => {
    await show(traffic(), { more: [errors()], persisted: { selectedId: 'me' } });
    const line = $('.app-error-line')!;
    expect(text($('.err-line-text', line))).toBe("Likely caused an app error: type 'Null' is not a subtype of type 'String' — name is null in this response, the app expects String; same function UserApi.me");
    expect($('.err-line-text', line)!.title).toMatch(/^Likely cause of an app error: type 'Null' .*\nname is null .*UserApi\.me$/); // long names are cut
    await click(button('Open line', line));
    await click(button('Mock this', line));
    expect(sent('openErrorSource')).toEqual([{ type: 'openErrorSource', id: 'err-1' }]);
    expect(sent('createRuleFromExchange')).toEqual([{ type: 'createRuleFromExchange', id: 'me', action: 'mock' }]);
    await click(button('Show error', line));
    expect($('[role=dialog] .app-error.marked')!.id).toContain('err-1');
    await key($('[role=dialog]')!, 'Escape');
    await click(rows()[1]);
    expect(text($('.app-error-line'))).toMatch(/^App error nearby, possibly related: A RenderFlex overflowed — same class OrderTile/);
    expect(maybe('Open line', $('.app-error-line')!)).toBeUndefined(); // no line of the app in it
    await click(rows()[2]);
    expect($('.app-error-line')).toBeNull();
  });

  it('text of the app is isolated: right-to-left names don\'t turn our words around', async () => {
    const rtl = { ...NULL_ERROR, message: 'خطأ', links: [{ exchangeId: 'me', confidence: 'likely' as const, evidence: [{ kind: 'call' as const, fn: 'خدمة.تحميل' }] }] };
    await show(traffic(), { more: [errors([rtl])], persisted: { selectedId: 'me' } });
    await click(button(/^App errors/));
    for (const el of [$('.err-title'), $('.err-reason code'), $('.app-error-line [dir=auto]')]) expect(el!.getAttribute('dir')).toBe('auto');
    expect($('.err-lead')!.closest('[dir]')?.getAttribute('dir') ?? 'ltr').not.toBe('auto');
  });
});

// ---------------------------------------------------------------- §26.5

describe('restart and screen (§26.5)', () => {
  const at = (s: number) => 1_700_000_000_000 + s * 1000;
  const list = () => [ex({ id: 'a', run: 'r1' }), ex({ id: 'b', run: 'r1' }), ex({ id: 'c', run: 'r2', screen: '/cart' }), ex({ id: 'd', run: 'r2' })]
    .map((e, i) => ({ ...e, startedAt: at(i) }));

  it('a line before the first request of a run; a screen reader hears it with that request', async () => {
    await show(list());
    const all = $$('.row');
    expect(all.map((r) => r.classList.contains('run-divider'))).toEqual([false, false, true, false, false]);
    expect(text(all[2])).toMatch(/^App restarted \d\d:\d\d:\d\d$/);
    expect(all[2].getAttribute('aria-hidden')).toBe('true');
    expect(all[2].getAttribute('role')).toBeNull();
    expect(text($('.sr-only', all[3]))).toMatch(/^App restarted \d\d:\d\d:\d\d\.$/);
    expect($$('[role=option]')).toHaveLength(4);
  });

  it('the keyboard goes over the line; a click on it selects nothing', async () => {
    await show(list(), { persisted: { selectedId: 'b' } });
    await key($('[role=listbox]')!, 'ArrowDown');
    expect($('.row.selected')!.id).toContain('c');
    await click($('.run-divider')!);
    expect($('.row.selected')!.id).toContain('c');
  });

  it('"Since last restart" is there once there was one', async () => {
    await show(list().slice(0, 2));
    expect(maybe('Since last restart')).toBeUndefined();
    await emit({ type: 'snapshot', exchanges: list(), rules: [], status });
    expect(button('Since last restart').title).toBe('Show only what came since the app was last restarted: 2 earlier requests are left out. An app that goes on beside it stays in the list.');
    await click(button('Since last restart'));
    expect(button('Since last restart').getAttribute('aria-pressed')).toBe('true');
    expect(rows()).toHaveLength(2);
    // The first run is heard again: it was another device all along. Nothing is hidden, and the filter can still be ended.
    await emit({ type: 'exchange', exchange: ex({ id: 'e', run: 'r1', startedAt: at(9) }) });
    expect(rows()).toHaveLength(5);
    expect(text($('.run-divider'))).toMatch(/^App started /);
    await click(button('Since last restart'));
    expect(maybe('Since last restart')).toBeUndefined();
  });

  it('two devices and no restart: "Since last restart" isn\'t offered', async () => {
    await show([ex({ id: 'a1', run: 'a', startedAt: at(0) }), ex({ id: 'b1', run: 'b', startedAt: at(1) }), ex({ id: 'a2', run: 'a', startedAt: at(2) })]);
    expect(text($('.run-divider'))).toMatch(/^App started /);
    expect(maybe('Since last restart')).toBeUndefined();
  });

  it('the screen is in the facts and in the tooltip', async () => {
    await show(list(), { persisted: { selectedId: 'c' } });
    expect(text($('.fact-screen'))).toBe('· screen /cart');
    expect($('.fact-screen bdi')).not.toBeNull();
    expect($('.c-path', rows()[2])!.title).toMatch(/\nScreen: \/cart$/);
  });
});

// ---------------------------------------------------------------- §26.7

const FILE: OpenedFile = { id: 'f1', name: 'checkout-bug.har', kind: 'har', count: 2, skipped: 2, problems: ['Entry 12: no request URL.'] };
const inFile = () => [
  ex({ id: 'open-f1-0', method: 'POST', url: 'https://staging.example.com/v1/pay', status: 422, matchedRuleId: 'r1', source: { appFrame: 0, frames: [frame('Pay.send', 'pay.dart', 3)] } }),
  ex({ id: 'open-f1-1', url: 'https://staging.example.com/v1/me' }),
];
const opened = (over: Partial<OpenedFile> = {}, exchanges = inFile()): HostMsg => ({ type: 'openedTraffic', file: { ...FILE, ...over }, exchanges });

describe('opened files (§26.7)', () => {
  it('opens from the toolbar and from an empty list', async () => {
    await show([]);
    await click(button('Open file…'));
    await click(button('open a HAR file'));
    expect(sent('openTrafficFile')).toHaveLength(2);
  });

  it('a bar says what is shown, what was skipped, and leads back', async () => {
    await show(traffic(), { persisted: { selectedId: 'me' } });
    await emit(opened());
    const bar = $('[role=group][aria-label="Opened file"]')!;
    expect(text($('.file-bar-text', bar))).toBe('An opened file is shown, not live traffic.checkout-bug.har · 2 requests, HAR file');
    expect($('.file-bar-text', bar)!.title).toBe('checkout-bug.har · 2 requests, HAR file'); // cut in a narrow panel
    expect($('bdi', bar)!.textContent).toBe('checkout-bug.har');
    expect(rows()).toHaveLength(2);
    expect(text($('.statusline'))).toContain('2 exchanges in the opened file');
    await click(button(/^2 skipped/, bar));
    expect(text($('.file-notes'))).toBe("2 entries couldn't be read and are not listed.Entry 12: no request URL.");
    await emit({ type: 'exchange', exchange: ex({ id: 'n1' }) }, { type: 'exchange', exchange: ex({ id: 'n2' }) });
    expect(rows()).toHaveLength(2);
    await click(button('Back to live · 2 new'));
    expect($('.file-bar')).toBeNull();
    expect(rows()).toHaveLength(5);
    expect(text($('.detail .url'))).toContain('/v1/me');
    expect(document.activeElement).toBe($('.filter-text'));
  });

  it('closing asks the host, which says when it is gone', async () => {
    await show(traffic());
    await emit(opened());
    await click(button('Close this file'));
    expect(sent('closeTrafficFile')).toEqual([{ type: 'closeTrafficFile', id: 'f1' }]);
    await emit({ type: 'trafficFileClosed', id: 'f1' });
    expect(rows()).toHaveLength(3);
    expect(maybe('Open file…')).toBeDefined();
  });

  it('with files open the button switches between them, live traffic and another file', async () => {
    await show(traffic());
    await emit(opened(), opened({ id: 'f2', name: 'two.har' }, [ex({ id: 'open-f2-0' })]));
    await click(button(/^Opened files|^Files/));
    expect($$('[role=menuitem]').map(text)).toEqual(['Live traffic', 'checkout-bug.har', 'Open file…']);
    await click($$('[role=menuitem]')[1]);
    expect($('.file-bar bdi')!.textContent).toBe('checkout-bug.har');
  });

  it('a request of a file: only what works without the app and the connection', async () => {
    await show(traffic(), { rules: [rule({ id: 'r1' })] });
    await emit(opened());
    await click(rows()[0]);
    const names = $$('.detail-actions button, .detail button').map(nameOf);
    for (const can of [/^Mock this$|^Mock/, /^Edit and send/, /^Copy/, /^Generate/]) expect(names.some((n) => can.test(n)), String(can)).toBe(true);
    for (const cannot of [/^Resend/, /^Block/, /^Break/, /^More/, /^Expire/, /Open source/, /model/i]) expect(names.filter((n) => cannot.test(n)), String(cannot)).toEqual([]);
    expect(text($('.detail-facts'))).toContain('matched a rule when it was recorded');
    await click(button(/^Mock/, $('.detail')!));
    expect(sent('createRuleFromExchange')).toEqual([{ type: 'createRuleFromExchange', id: 'open-f1-0', action: 'mock' }]);
    const menu = await menuOf(0);
    expect(menu).toEqual(expect.arrayContaining(['Mock this', 'Edit and send…', 'Select for compare']));
    expect(menu.filter((m) => /^(Resend|Block|Break|Open source|Expire)/.test(m))).toEqual([]);
  });

  it('compare works between a file and live traffic', async () => {
    await show(traffic());
    await emit(opened());
    await menuOf(1);
    await click($$('[role=menuitem]').find((m) => text(m) === 'Select for compare')!);
    await click(button(/^Back to live/));
    const menu = await menuOf(0);
    expect(menu.filter((m) => m.startsWith('Compare with'))).toEqual(['Compare with “GET /v1/me”']);
    await click($$('[role=menuitem]').find((m) => text(m).startsWith('Compare with “'))!);
    expect(sent('compareExchanges')).toEqual([{ type: 'compareExchanges', a: 'open-f1-1', b: 'me' }]);
  });

  it('what is about live traffic is off meanwhile, and says why', async () => {
    await show(traffic(), { more: [errors()] });
    await emit(opened());
    for (const gone of [/^App errors/, /^Resilience check/, 'paused only', /^Issues/]) expect(maybe(gone)).toBeUndefined();
    const clear = button(/^Clear traffic/);
    expect((clear as HTMLButtonElement).disabled).toBe(true);
    expect($$('[title]').some((e) => /live traffic/i.test(e.title) && (e as HTMLButtonElement).disabled)).toBe(true);
    // a paused request still leads to live traffic
    await emit({ type: 'exchange', exchange: pausedRequest({ id: 'p' }) });
    await click(button(/1 paused/));
    expect($('.file-bar')).toBeNull();
    expect($('.row.selected')!.id).toContain('p');
  });

  it('a recording has an "Open" of its own', async () => {
    await show(traffic(), { persisted: { view: 'recordings' }, more: [{ type: 'recordings', recordings: [{ id: 'r-9', name: 'Checkout', createdAt: 1, exchanges: 3, redacted: false }] }] });
    await click(button('Open “Checkout”'));
    expect(sent('openRecording')).toEqual([{ type: 'openRecording', id: 'r-9' }]);
    await emit(opened({ name: 'Checkout', kind: 'recording', skipped: 0, problems: [] }));
    expect(text($('.file-bar-text'))).toContain('2 requests, recording');
    expect($('.file-bar button.link')).toBeNull(); // nothing was skipped
  });
});

// ---------------------------------------------------------------- §26.6

const ws = (over: Partial<Exchange> = {}) => ex({
  id: 'ws', kind: 'websocket', url: 'wss://live.example.com/chat', state: 'pending', status: 101, durationMs: undefined, responseBody: undefined,
  frames: [
    { dir: 'send', at: 1_700_000_000_100, kind: 'text', text: 'hi', size: 2 },
    { dir: 'send', at: 1_700_000_000_200, kind: 'text', text: 'typing', size: 6, dropped: true },
    { dir: 'receive', at: 1_700_000_000_300, kind: 'text', text: 'hello', size: 5, edited: true },
    { dir: 'receive', at: 1_700_000_000_400, kind: 'text', text: 'test', size: 4, injected: true },
  ], ...over,
});
const held = (index: number, value = '{"a":1}', over: Partial<Exchange> = {}) => ws({ state: 'paused-request', wsPause: { dir: 'send', index, kind: 'text', text: value, size: value.length }, ...over });
/** Whether the press was taken, so that the browser does nothing with it. */
const pressOn = (el: Element, k: string, repeat: boolean) => {
  const e = new KeyboardEvent('keydown', { key: k, repeat, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e.defaultPrevented;
};
const openMessages = async (e: Exchange) => {
  await show([e], { persisted: { selectedId: e.id } });
  await click($$('.tabs [role=tab]').find((t) => /^Messages/.test(text(t)))!);
};

describe('sending a WebSocket message (§26.6)', () => {
  it('to the server or to the app, as text or base64; the text stays for the next one', async () => {
    await openMessages(ws());
    await click(button('Send a message…'));
    const form = $('form.ws-send')!;
    const box = () => $<HTMLTextAreaElement>('textarea', $('form.ws-send')!)!;
    expect(document.activeElement).toBe(box());
    await type(box(), '{"type":"ping"}');
    await click(button('Send to server', form));
    await click(button(/To the app$/, form));
    await key(box(), 'Enter', { ctrlKey: true });
    expect(box().value).toBe('{"type":"ping"}');
    await click(button('Base64', form));
    expect((button('Send to app', form) as HTMLButtonElement).disabled).toBe(true);
    expect(text($('[role=alert]', form))).toMatch(/base64/);
    await type(box(), 'AA EC');
    await click(button('Send to app', form));
    expect(sent('sendWsMessage')).toEqual([
      { type: 'sendWsMessage', id: 'ws', to: 'server', text: '{"type":"ping"}' },
      { type: 'sendWsMessage', id: 'ws', to: 'app', text: '{"type":"ping"}' },
      { type: 'sendWsMessage', id: 'ws', to: 'app', base64: 'AAEC' },
    ]);
    await key(box(), 'Escape');
    expect($('form.ws-send')).toBeNull();
    expect(document.activeElement).toBe(button('Send a message…'));
  });

  it('only while the connection is open, and not on one from a file', async () => {
    await openMessages(ws());
    await click(button('Send a message…'));
    await emit({ type: 'exchange', exchange: ws({ state: 'completed' }) });
    expect(maybe('Send a message…')).toBeUndefined();
    expect($('form.ws-send')).toBeNull();
    await emit(opened({}, [ws({ id: 'open-f1-0' })]));
    await click(rows()[0]);
    await click($$('.tabs [role=tab]').find((t) => /^Messages/.test(text(t)))!);
    expect(maybe('Send a message…')).toBeUndefined();
  });

  it('messages that didn\'t go from the app to the server as they are say so', async () => {
    await openMessages(ws());
    const badges = $$('.injected-badge, .dropped-badge, .edited-badge');
    expect(badges.map(text)).toEqual(['dropped', 'edited', 'sent by you']);
    expect(badges.map((b) => b.title)).toEqual([
      'Dropped at the breakpoint: it was never delivered', 'Edited at the breakpoint: this is what was delivered',
      "Sent by you from here to the app; the server didn't send it",
    ]);
  });
});

describe('a held WebSocket message (§26.6)', () => {
  const editor = () => $('form.ws-pause-editor')!;
  const box = () => $<HTMLTextAreaElement>('textarea', editor())!;
  const resolve = (name: string) => click(button(name, editor()));

  it('edit, unchanged, drop: each posts what §26.6 says', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    expect(text(editor())).toContain("Message 1 from the app is held: the server hasn't got it yet.");
    expect(box().value).toBe('{"a":1}');
    expect((button('Resume with edit', editor()) as HTMLButtonElement).disabled).toBe(true);
    await type(box(), '{"a":');
    expect(text($('.msg.warn', editor()))).toMatch(/isn't valid JSON any more/);
    await type(box(), '{"a":2}');
    await resolve('Resume with edit');
    expect(text($('.pe-summary'))).toMatch(/^Sent/);
    await emit({ type: 'exchange', exchange: held(1, 'two') });
    expect(box().value).toBe('two');
    await resolve('Resume unchanged');
    await emit({ type: 'exchange', exchange: held(2, 'three') });
    await resolve('Drop message');
    expect(sent('resume')).toEqual([
      { type: 'resume', id: 'ws', edit: { text: '{"a":2}', at: { dir: 'send', index: 0 } } },
      { type: 'resume', id: 'ws', edit: { at: { dir: 'send', index: 1 } } },
      { type: 'resume', id: 'ws', edit: { drop: true, at: { dir: 'send', index: 2 } } },
    ]);
  });

  it('the shortcut without an edit names its message too', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    await key(box(), 'Enter', { ctrlKey: true });
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'ws', edit: { at: { dir: 'send', index: 0 } } }]);
  });

  it('the next message arrives just before the click: the decision names the one that was on screen, and nothing hangs', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    await type(box(), 'changed');
    const next = held(1, 'next', { frames: [...ws().frames!, { dir: 'send', at: 1_700_000_000_500, kind: 'text', text: '{"a":1}', size: 7 }] });
    await act(async () => {
      listener!({ type: 'exchange', exchange: next });
      button('Resume with edit', editor()).click(); // not rendered again yet
      await tick();
    });
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'ws', edit: { text: 'changed', at: { dir: 'send', index: 0 } } }]);
    await emit({ type: 'exchange', exchange: next }); // the host's answer
    expect(text($('.notice'))).toContain("That message had already gone on, so your change wasn't used.");
    expect(box().value).toBe('next');
    expect(box().disabled).toBe(false);
    expect(text($('.pe-summary'))).toBe('No changes');
  });

  it('the next held message puts the keyboard back on the same button', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    button('Drop message', editor()).focus();
    await resolve('Drop message');
    (document.activeElement as HTMLElement | null)?.blur(); // a browser drops the focus of a button that gets disabled
    await emit({ type: 'exchange', exchange: held(1) });
    expect(document.activeElement).toBe(button('Drop message', editor()));
  });

  it('a key that is held down decides about one message only (REVIEW-18 part 2, #3); a new press counts', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    const ctrlEnter = (repeat: boolean) => key(box(), 'Enter', { ctrlKey: true, repeat });
    await ctrlEnter(false);
    await emit({ type: 'exchange', exchange: held(1) });
    await ctrlEnter(true);
    await ctrlEnter(true);
    expect(sent('resume').map((m) => (m.edit as WsEdit).at!.index)).toEqual([0]);
    await ctrlEnter(false);
    expect(sent('resume').map((m) => (m.edit as WsEdit).at!.index)).toEqual([0, 1]);
    // On a button the browser turns Enter and Space into a click, unless the key press is taken.
    await emit({ type: 'exchange', exchange: held(2) });
    expect([pressOn(button('Drop message', editor()), 'Enter', true), pressOn(button('Drop message', editor()), ' ', true)]).toEqual([true, true]);
    expect([pressOn(button('Drop message', editor()), 'Enter', false), pressOn(button('Drop message', editor()), ' ', false)]).toEqual([false, false]);
    // Typing isn't touched: a line of new lines, of blanks.
    expect([pressOn(box(), 'Enter', true), pressOn(box(), ' ', true)]).toEqual([false, false]);
  });

  it.each<[string, Exchange]>([
    ['a paused request', pausedRequest({ id: 'p' })],
    ['a held gRPC message', ex({ id: 'p', kind: 'grpc', state: 'paused-request', grpcPause: { kind: 'message', dir: 'send', index: 0, base64: 'CgI0Mg==', size: 4 } })],
    ['the end of a gRPC call', ex({ id: 'p', kind: 'grpc', state: 'paused-response', grpcPause: { kind: 'status', code: 0, trailers: {} } })],
  ])('the same for %s', async (_, paused) => {
    await show([paused], { persisted: { selectedId: 'p' } });
    const form = $('form.pause-editor')!;
    expect([pressOn(button('Resume unchanged', form), 'Enter', true), pressOn(button(/Abort/, form), ' ', true)]).toEqual([true, true]);
    expect(pressOn(button('Resume unchanged', form), 'Enter', false)).toBe(false);
    await key(form, 'Enter', { ctrlKey: true, repeat: true });
    expect(sent('resume')).toEqual([]);
    await key(form, 'Enter', { ctrlKey: true });
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'p' }]);
  });

  it('"Send a message": one press, one message', async () => {
    await openMessages(ws());
    await click(button(/^Send a message/));
    await type($<HTMLTextAreaElement>('.ws-send textarea')!, 'hi');
    for (const repeat of [false, true, true]) await key($('.ws-send textarea')!, 'Enter', { metaKey: true, repeat });
    expect(sent('sendWsMessage')).toHaveLength(1);
    expect(pressOn(button(/^Send to server/), 'Enter', true)).toBe(true);
  });

  it('an edit belongs to its message: it never goes out with the next one', async () => {
    await show([held(0)], { persisted: { selectedId: 'ws', detailTab: 'request' } });
    await type(box(), 'changed');
    await emit({ type: 'exchange', exchange: held(1, 'next') }); // its time ran out
    expect(box().value).toBe('next');
    expect(text($('.pe-summary'))).toBe('No changes');
  });

  it('a message of the server is in the Response tab; a binary one is edited as base64', async () => {
    await show([ws({ state: 'paused-response', wsPause: { dir: 'receive', index: 4, kind: 'binary', base64: 'AAEC', size: 3 } })], { persisted: { selectedId: 'ws', detailTab: 'response' } });
    expect(text(editor())).toContain('Message 5 from the server is held');
    expect(box().value).toBe('AAEC');
    await type(box(), '!!');
    expect((button('Resume with edit', editor()) as HTMLButtonElement).disabled).toBe(true);
    await type(box(), 'AAED');
    await key(box(), 'Enter', { metaKey: true });
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'ws', edit: { base64: 'AAED', at: { dir: 'receive', index: 4 } } }]);
  });
});

describe('a breakpoint for WebSocket messages (§26.6)', () => {
  const field = () => $$('.rule-editor label, form label').find((l) => /^Only messages that contain/.test(text(l)));
  it('"Only messages that contain" is there for a ws:// breakpoint only, and is saved with it', async () => {
    await show([], { persisted: { view: 'rules' }, rules: [rule({ id: 'r1', match: { url: 'wss://live.example.com/*' }, action: { kind: 'breakpoint', phase: 'both' } }), rule({ id: 'r2', match: { url: 'https://a/*' } })] });
    const edit = () => $$('button').filter((b) => /^Edit/.test(nameOf(b)) || /^Edit/.test(b.title));
    await click(edit()[1]);
    expect(field()).toBeUndefined();
    await click(edit()[0]);
    const input = field()!.querySelector('input')!;
    await type(input, 'x'.repeat(201));
    expect($$('.rule-editor .msg.error, form .msg.error').map(text)).toContain('At most 200 characters.');
    await type(input, ' "type":"order" ');
    await click(button(/^Save/));
    const saved = sent('setRules').at(-1)!.rules.find((r) => r.id === 'r1')!;
    expect(saved.match.message).toBe(' "type":"order" '); // spaces count
  });
  it('the rule list shows it', async () => {
    await show([], { persisted: { view: 'rules' }, rules: [rule({ id: 'r1', match: { url: 'ws://a/*', message: 'order' } })] });
    expect(text($('.message-badge'))).toBe('message order');
  });
});

// ---------------------------------------------------------------- §26.9

const RUN = (over: Partial<FaultRun> = {}): FaultRun => ({
  state: 'running', restart: false, startedAt: 1,
  endpoints: [
    { key: 'k1', method: 'GET', host: 'api.example.com', route: '/v1/me', cases: { 'error-500': { state: 'ok', exchangeId: 'me' }, unauthorized: { state: 'error', exchangeId: 'orders', errorId: 'err-1' }, timeout: { state: 'testing' } } },
    { key: 'k2', method: 'GET', host: 'api.example.com', route: '/v1/items/{id}', cases: { 'error-500': { state: 'waiting' }, unauthorized: { state: 'ok', exchangeId: 'evicted' }, timeout: { state: 'not-applicable' } } },
  ], ...over,
});
const ENDPOINTS = (canRestart = true): HostMsg => ({ type: 'faultEndpoints', canRestart, endpoints: [
  { key: 'k1', method: 'GET', host: 'api.example.com', route: '/v1/me', count: 6 }, { key: 'k2', method: 'GET', host: 'api.example.com', route: '/v1/items/{id}', count: 1 },
] });

describe('resilience check (§26.9)', () => {
  const box = (label: RegExp) => $$('.check-setup label').find((l) => label.test(text(l)))!.querySelector('input')!;

  it('what to test: endpoints of this session and the bad answers; nothing starts without a choice', async () => {
    await show(traffic());
    await click(button('Resilience check'));
    expect(sent('getFaultEndpoints')).toHaveLength(1);
    await emit(ENDPOINTS());
    expect((button('Start') as HTMLButtonElement).disabled).toBe(true);
    expect(button('Start').title).toBe('Choose at least one endpoint');
    // CONTRACTS §28.4: how many tests the choice makes at most, before Start; there from the beginning, or a screen reader is silent
    const total = $('.check-total')!;
    expect([total.getAttribute('role'), text(total)]).toEqual(['status', 'Choose at least one endpoint.']);
    expect($$('.check-cases label').map((l) => [text(l), l.querySelector('input')!.checked])).toEqual(FAULT_CASES.map((c) => [caseLabel(c), true]));
    await click(box(/^GET \/v1\/me/));
    expect(text(total)).toBe('At most 8 tests: 1 endpoint × 8 bad answers.');
    await click(box(/^Offline/));
    await click(box(/^Restart the app/));
    expect(text(total)).toMatch(/^At most 7 tests: 1 endpoint × 7 bad answers/);
    await click(button('Start'));
    expect(sent('startFaultRun')).toEqual([{ type: 'startFaultRun', endpoints: ['k1'], cases: FAULT_CASES.filter((c) => c !== 'offline'), restart: true }]);
    await click(box(/^All 2/));
    expect(text(total)).toMatch(/^At most 14 tests: 2 endpoints × 7 bad answers/);
    for (const c of FAULT_CASES) if (c !== 'offline') await click(box(new RegExp(`^${caseLabel(c)}`)));
    expect([text(total), (button('Start') as HTMLButtonElement).disabled]).toEqual(['Choose at least one bad answer.', true]);
  });

  it('a cell whose app error is gone opens nothing, and says so (REVIEW-18 part 2, #7)', async () => {
    await show(traffic(), { more: [errors(), { type: 'faultRun', run: RUN({ state: 'done' }) }] });
    await click(button(/^Resilience check/));
    const cell = () => $('.check-table .cc-error')!;
    expect([cell().tagName, cell().title]).toEqual(['BUTTON', 'The app reported an error after the bad answer. Show the app error']);
    // The setting turned off and on, or 100 newer errors: other errors have other ids; the request (`orders`) is still listed.
    await emit(errors([{ ...NEARBY, id: 'err-3' }]));
    expect([cell().tagName, cell().title]).toEqual(['SPAN', 'The app reported an error after the bad answer. This app error is no longer in the list.']);
    expect(text(cell())).toBe('App error — This app error is no longer in the list.');
  });

  it('long names are cut, with the whole of it in the tooltip (REVIEW-18 part 2, #6)', async () => {
    const path = `/v1/${'segment_'.repeat(300)}`, url = `https://api.example.com${path}?q=1`, fn = 'Generated'.repeat(40);
    const long: AppError = { ...NULL_ERROR, links: [{ exchangeId: 'long', confidence: 'likely', evidence: [] }], frames: [frame(fn, 'a.dart', 1)], appFrame: 0 };
    const run = RUN();
    await show([ex({ id: 'long', url })], { more: [errors([long]), { type: 'faultRun', run: { ...run, endpoints: [{ ...run.endpoints[0], route: path }] } }] });
    const now = $('.fault-progress span')!;
    expect([text(now).length, now.title.includes(path)]).toEqual([90, true]);
    await click(button('Show results'));
    expect($('.check-table tbody th')!.title).toBe(`GET api.example.com ${path}`);
    await click(button(/^App errors/));
    const route = $('.err-route')!;
    expect([text(route).length, route.title]).toEqual([160, `GET ${url}`]);
    await click(button(/^Details of/));
    expect($('.frame-btn')!.title).toBe(`${fn}\nOpen package:app/a.dart:1:3`);
  });

  it('a restart is only offered where the host can', async () => {
    await show(traffic());
    await click(button('Resilience check'));
    await emit(ENDPOINTS(false));
    expect($$('.check-setup label').some((l) => /Restart/.test(text(l)))).toBe(false);
    await emit({ type: 'faultEndpoints', endpoints: [], canRestart: false });
    expect(text($('.check-endpoints'))).toMatch(/None yet/);
  });

  it('while it runs a bar on every tab says so and stops it', async () => {
    await show(traffic(), { more: [{ type: 'faultRun', run: RUN() }] });
    for (const view of ['Traffic', 'Rules', 'Collections', 'Recordings', 'Auth']) {
      await click($$('[role=tab]').find((t) => text(t).startsWith(view))!);
      expect(text($('.fault-bar .replay-text')), view).toBe('Resilience check: the app is getting bad answers on purpose · 3 of 5 done · now GET /v1/me · timeout');
      await click(button('Stop check'));
    }
    expect(sent('stopFaultRun')).toHaveLength(5);
    await click(button('Show results')); // from any tab
    expect($('.check-table')).not.toBeNull();
    await emit({ type: 'faultRun', run: RUN({ state: 'stopped' }) });
    expect($('.fault-bar')).toBeNull();
  });

  it('an app the debugger has stopped: the bar and the results say what to do, and it goes away', async () => {
    await show(traffic(), { more: [{ type: 'faultRun', run: RUN() }] });
    await click(button('Show results'));
    const region = $('.fault-stopped-now')!; // there before it says something, or a screen reader is silent
    expect([region.getAttribute('role'), text(region)]).toEqual(['status', '']);
    await emit({ type: 'faultRun', run: RUN({ appStopped: true }) });
    expect(text(region)).toContain('The debugger has stopped the app, and the check waits. Press Continue (Resume) in the IDE.');
    expect(text($('.check-panel .msg.warn'))).toContain('Press Continue (Resume)');
    await emit({ type: 'faultRun', run: RUN() });
    expect(text(region)).toBe('');
    expect($('.check-panel .msg.warn')).toBeNull();
  });

  it('the table says each result with an icon and a word; a cell opens its error or its request', async () => {
    await show(traffic(), { more: [errors(), { type: 'faultRun', run: RUN() }] });
    await click(button(/^Resilience check/));
    const cells = () => $$('.check-table tbody tr').map((r) => $$('td', r).map((c) => text(c).replace(/ — .*/, '')));
    expect(cells()).toEqual([['OK', 'App error', 'Testing…'], ['Waiting', 'OK', "Doesn't apply"]]);
    expect($$('.check-cell').every((c) => !!$('svg', c))).toBe(true);
    expect($$('.check-table thead th').map(text)).toEqual(['Endpoint', '500 error', '401 unauthorized', 'Timeout']);
    expect($$('.check-table td button')).toHaveLength(2); // the evicted request has nothing to open
    await click($$('.check-table td button')[1]);
    expect($('.app-error.marked .err-title')!.textContent).toMatch(/^type 'Null'/);
    await click(button(/^Resilience check/));
    await click($$('.check-table td button')[0]);
    expect($('.row.selected')!.id).toContain('me');
    expect($('[role=dialog]')).toBeNull();
  });

  it('stopped by itself: says why; the report is Markdown without values', async () => {
    await show(traffic(), { more: [{ type: 'faultRun', run: RUN({ state: 'stopped', problem: 'The app could not be restarted.' }) }] });
    await click(button(/^Resilience check/));
    expect(text($('.check-sum'))).toBe('Stopped: 3 of 5 done · 1 app error');
    expect(text($('.check-panel .msg.warn'))).toBe('The app could not be restarted.');
    expect($$('.check-table td').map((c) => text(c))).toContain('Not finished');
    await click(button('Copy report'));
    expect(copied[0]).toMatch(/^## Resilience check\n/);
    expect(copied[0]).toContain('| `GET` | `api.example.com` | `/v1/me` | 401 unauthorized | **app error** |');
    expect(copied[0]).toContain('Stopped before the end. The app could not be restarted.');
    await click(button('New check…'));
    expect($('.check-setup')).not.toBeNull();
    expect(document.activeElement).toBe($('#check-title'));
    await click(button('Back to the results'));
    expect($('.check-table')).not.toBeNull();
  });

  it('an answer the check made says so on its request', async () => {
    await show([ex({ id: 'bad', status: 500, state: 'mocked', matchedRuleId: 'fault-check-1' })], { persisted: { selectedId: 'bad' } });
    expect(text($('.detail-facts'))).toContain('bad answer from the resilience check');
  });
});
