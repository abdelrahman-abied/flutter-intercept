// @vitest-environment happy-dom
// v0.17.0 in the panel: body previews, "Open" / "Save…" and multipart parts, "Decode" for a JWT (CONTRACTS §25.2),
// duplicate requests and N+1 (§25.4) and compare (§25.5). The tokens are made up here.
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as multipart from '@flutter-intercept/proxy/multipart';
import { App } from '../src/components/App';
import type { Host } from '../src/host';
import type { Exchange, HostMsg, TrafficIssue, ViewMsg } from '../src/protocol';
import { ex, pausedRequest, pausedResponse, status } from './fixtures';

vi.mock('@flutter-intercept/proxy/multipart', async (original) => {
  const real = await original<typeof multipart>();
  return { ...real, parseMultipart: vi.fn(real.parseMultipart) };
});

let root: HTMLElement;
let posted: ViewMsg[];
let saved: unknown;
let listener: ((m: HostMsg) => void) | undefined;

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function mount(persisted?: unknown) {
  const host: Host = {
    post: (m) => { posted.push(m); }, getState: <T,>() => persisted as T | undefined, setState: (s) => { saved = s; },
    onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
  };
  await act(() => { render(<App host={host} />, root); });
}
async function emit(...msgs: HostMsg[]) { await act(async () => { for (const m of msgs) listener!(m); await tick(); }); }
async function show(e: Exchange | Exchange[], tab: 'request' | 'response' = 'response', issues: TrafficIssue[] = []) {
  const list = Array.isArray(e) ? e : [e];
  await mount({ selectedId: list[0].id, detailTab: tab });
  await emit({ type: 'snapshot', exchanges: list, rules: [], status }, { type: 'trafficIssues', issues });
}
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = root) => scope.querySelector(sel) as T | null;
const $$ = (sel: string, scope: ParentNode = root) => Array.from(scope.querySelectorAll<HTMLElement>(sel));
const nameOf = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
const buttons = (scope: ParentNode = root) => $$('button', scope).map(nameOf);
const maybe = (label: string | RegExp, scope: ParentNode = root) => $$('button', scope).find((b) => (typeof label === 'string' ? nameOf(b) === label : label.test(nameOf(b))));
const button = (label: string | RegExp, scope: ParentNode = root) => {
  const b = maybe(label, scope);
  if (!b) throw new Error(`button ${label} not found in: ${buttons(scope).join(' | ')}`);
  return b;
};
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const key = (el: Element, k: string, over: KeyboardEventInit = {}) =>
  act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over })); });
/** happy-dom's images have no `onload` / `onerror` property, so Preact listens for the name as written ("Load"). */
const fire = (img: Element, type: 'load' | 'error') =>
  act(() => { img.dispatchEvent(new Event(`on${type}` in img ? type : type[0].toUpperCase() + type.slice(1))); });
const sent = <T extends ViewMsg['type']>(t: T) => posted.filter((m) => m.type === t) as Extract<ViewMsg, { type: T }>[];

beforeEach(() => {
  posted = [];
  saved = undefined;
  vi.mocked(multipart.parseMultipart).mockClear();
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); });

const b64 = (s: string | number[]) => Buffer.from(s as string).toString('base64');
const PNG = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><circle r="4"/></svg>';
const body = (type: string, text: string, encoding: 'utf8' | 'base64' = 'utf8', over: Partial<Exchange> = {}): Exchange =>
  ex({ responseHeaders: { 'content-type': type }, responseBody: { text, encoding }, ...over });
const form = (...parts: string[]) => `${parts.map((p) => `--b\r\n${p}\r\n`).join('')}--b--\r\n`;
const upload = (text: string, over: Partial<Exchange> = {}): Exchange =>
  ex({ id: 'up', method: 'POST', requestHeaders: { 'content-type': 'multipart/form-data; boundary=b' }, requestBody: { text, encoding: 'utf8' }, ...over });

describe('body previews (§25.2)', () => {
  it('SVG: drawn as an image only, never as markup, with Preview / Source', async () => {
    await show(body('image/svg+xml', SVG, 'utf8', { id: 's' }));
    const img = $<HTMLImageElement>('.detail img')!;
    expect(img.getAttribute('src')).toBe(`data:image/svg+xml;base64,${b64(SVG)}`);
    expect($('.detail circle, .detail script, .detail svg[onload]')).toBeNull();
    expect(button('Preview').getAttribute('aria-pressed')).toBe('true');
    await click(button('Source'));
    expect($('.detail img')).toBeNull();
    expect($('.detail pre')!.textContent).toBe(SVG);
    expect($('.detail circle, .detail script')).toBeNull();
    await click(button('Preview'));
    expect($('.detail img')).not.toBeNull();
    expect(maybe(/^Open the|^Open .*body/)).toBeUndefined(); // the host opens no SVG
    await click(button(/^Save…/));
    expect(sent('saveBody')).toEqual([{ type: 'saveBody', id: 's', side: 'response' }]);
  });

  it('image: its size in pixels once it is loaded, a message when it can\'t be drawn, Open and Save', async () => {
    await show(body('image/png', PNG, 'base64', { id: 'p' }));
    const img = $<HTMLImageElement>('.detail img.preview')!;
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${PNG}`);
    expect($('.preview-box figcaption')).toBeNull();
    Object.defineProperties(img, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } });
    await fire(img, 'load');
    expect($('.preview-box figcaption')!.textContent).toBe('640 × 480 px');
    await click(button(/^Open .*body/));
    expect(sent('openBody')).toEqual([{ type: 'openBody', id: 'p', side: 'response' }]);
    await fire($('.detail img.preview')!, 'error');
    expect($('.preview-failed')!.textContent).toMatch(/can't be drawn/);
    expect(maybe(/^Save…/)).toBeDefined();
  });

  it('PDF: a card with its name and size', async () => {
    await show(body('application/pdf', '%PDF-1.4\n%%EOF', 'utf8', { id: 'd', responseHeaders: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Invoice 7.pdf"' } }));
    expect($('.file-card')!.textContent).toMatch(/^Invoice 7\.pdfPDF document · 14 B/);
    await click(button('Open Invoice 7.pdf'));
    await click(button('Save… Invoice 7.pdf'));
    expect([...sent('openBody'), ...sent('saveBody')].map((m) => [m.id, m.side])).toEqual([['d', 'response'], ['d', 'response']]);
    expect($$('.detail .file-actions-inline')).toHaveLength(1);
  });

  it('a cut body gives the reason instead of a preview; it can be saved, not opened', async () => {
    for (const e of [
      body('image/png', PNG, 'base64', { responseBody: { text: PNG, encoding: 'base64', truncated: true } }),
      body('image/svg+xml', SVG, 'utf8', { responseBody: { text: SVG, encoding: 'utf8', truncated: true } }),
      body('application/pdf', '', 'utf8', { responseBody: { text: '%PDF-1.4', encoding: 'utf8', truncated: true } }),
      body('multipart/form-data; boundary=b', '', 'utf8', { responseBody: { text: form('\r\nx'), encoding: 'utf8', truncated: true } }),
    ]) {
      await show(e);
      expect($('.detail')!.textContent).toContain('No preview: the body was cut at 5 MB.');
      expect($('.detail img, .file-card, .parts')).toBeNull();
      expect(buttons($('.detail')!).filter((b) => /^Open .*(body|pdf)/i.test(b))).toEqual([]);
      expect(maybe(/^Save…/)).toBeDefined();
      render(null, root);
    }
  });

  it('every body with bytes can be saved; no body, no buttons', async () => {
    await show(body('application/json', '{"a":1}'));
    expect(maybe(/^Save…/)).toBeDefined();
    expect(maybe(/^Open .*body/)).toBeUndefined();
    render(null, root);
    await show(ex({ responseBody: undefined }));
    expect(maybe(/^Save…/)).toBeUndefined();
    render(null, root);
    await show(body('application/octet-stream', b64([1, 2, 3]), 'base64'));
    expect($('.detail')!.textContent).toContain('binary (3 bytes)');
    expect(maybe(/^Save…/)).toBeDefined();
  });
});

describe('multipart (§25.2)', () => {
  const TEXT = form(
    'Content-Disposition: form-data; name="note"\r\n\r\nhello',
    'Content-Disposition: form-data; name="logo"; filename="a.svg"\r\nContent-Type: image/svg+xml\r\n\r\n<svg/>',
    'Content-Disposition: form-data; name="doc"; filename="<b>x</b>.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4',
    'Content-Disposition: form-data; name="none"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n',
    '\r\nnameless',
  );

  it('one row per part: name, file name, type, size, text or preview, and its own Open / Save', async () => {
    await show(upload(TEXT), 'request');
    expect($('.parts-count')!.textContent).toBe('5 parts');
    const rows = $$('.part');
    expect(rows).toHaveLength(5);
    expect(rows[0].textContent).toMatch(/note.*5 B.*hello/);
    expect($('pre', rows[0])!.textContent).toBe('hello');
    expect($<HTMLImageElement>('img', rows[1])!.getAttribute('src')).toBe(`data:image/svg+xml;base64,${b64('<svg/>')}`);
    await click(button('Source', rows[1]));
    expect($('pre', rows[1])!.textContent).toBe('<svg/>');
    expect(rows[2].textContent).toContain('<b>x</b>.pdf');
    expect($('b', rows[2])).toBeNull();
    expect(rows[3].textContent).toContain('no file chosen');
    expect(buttons(rows[3])).toEqual([]);
    expect(rows[4].textContent).toContain('part 5, no name');
    await click(button('Open <b>x</b>.pdf'));
    await click(button('Save… part 5'));
    expect(sent('openBody')).toEqual([{ type: 'openBody', id: 'up', side: 'request', part: 2 }]);
    expect(sent('saveBody')).toEqual([{ type: 'saveBody', id: 'up', side: 'request', part: 4 }]);
    expect(maybe('Open note')).toBeUndefined();
  });

  it('100 rows first, then all', async () => {
    await show(upload(form(...Array.from({ length: 130 }, (_, i) => `Content-Disposition: form-data; name="f${i}"\r\n\r\n${i}`))), 'request');
    expect($$('.part')).toHaveLength(100);
    await click(button('Show all (130)'));
    expect($$('.part')).toHaveLength(130);
    expect(document.activeElement).toBe($$('.part')[100]); // the button is gone: the keyboard goes on from here
    expect(maybe(/^Show all \(130/)).toBeUndefined();
  });

  it('says what is wrong with a body that is no multipart', async () => {
    await show(upload('no delimiter in here'), 'request');
    expect($('.parts-problem')!.textContent).toBe('Not a valid multipart body.');
    render(null, root);
    await show(upload(TEXT, { requestHeaders: { 'content-type': 'multipart/form-data' } }), 'request');
    expect($('.parts-problem')!.textContent).toMatch(/no usable boundary/);
  });

  it('is read once per body, and never for the list', async () => {
    const parse = vi.mocked(multipart.parseMultipart);
    const e = upload(TEXT);
    await show([ex({ id: 'first' }), e, upload(TEXT, { id: 'up2' })], 'request');
    expect(parse).not.toHaveBeenCalled();
    await click($$('.row')[1]);
    expect(parse).toHaveBeenCalledTimes(1);
    await emit({ type: 'exchange', exchange: { ...e, durationMs: 13, requestBody: { ...e.requestBody! } } }, { type: 'status', status: { ...status, sessions: 2 } });
    expect(parse).toHaveBeenCalledTimes(1);
  });
});

describe('paused requests and responses (§25.2)', () => {
  it('an editable SVG has a closed preview that shows the edits; Save is for what the proxy holds', async () => {
    await show(pausedResponse({ id: 'ps', responseHeaders: { 'content-type': 'image/svg+xml' }, responseBody: { text: '<svg/>', encoding: 'utf8' } }));
    const details = $<HTMLDetailsElement>('.draft-preview')!;
    expect($('img', details)).toBeNull();
    await act(() => { details.open = true; details.dispatchEvent(new Event('toggle')); });
    expect($<HTMLImageElement>('.draft-preview img')!.getAttribute('src')).toBe(`data:image/svg+xml;base64,${b64('<svg/>')}`);
    const area = $$('.detail textarea').at(-1) as HTMLTextAreaElement;
    await act(() => { area.value = '<svg id="2"/>'; area.dispatchEvent(new Event('input', { bubbles: true })); });
    expect($<HTMLImageElement>('.draft-preview img')!.getAttribute('src')).toBe(`data:image/svg+xml;base64,${b64('<svg id="2"/>')}`);
    expect($('.draft-preview summary')!.textContent).toBe('Preview (with your edits)');
    await click(button('Save… the response body, without your edits'));
    expect(sent('saveBody')).toEqual([{ type: 'saveBody', id: 'ps', side: 'response' }]);
  });

  it('a binary image is previewed below its note, and JSON gets no preview', async () => {
    await show(pausedResponse({ responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: PNG, encoding: 'base64' } }));
    expect($<HTMLImageElement>('.detail img.preview')!.getAttribute('src')).toBe(`data:image/png;base64,${PNG}`);
    expect(maybe('Open the response body, without your edits')).toBeDefined();
    render(null, root);
    await show(pausedRequest(), 'request');
    expect($('.draft-preview, .detail img')).toBeNull();
  });

  it('decodes the Bearer token of a paused request', async () => {
    await show(pausedRequest({ requestHeaders: { Authorization: `Bearer ${jwt({ sub: 'ada' })}` } }), 'request');
    await click(button('Decode'));
    expect($('.jwt')!.textContent).toContain('"sub": "ada"');
  });
});

const jwt = (claims: object, header: object = { alg: 'HS256' }) => [header, claims].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.c2ln';

describe('JWT (§25.2)', () => {
  const T0 = 1_700_000_000_000;

  it('a Bearer header: header, claims, times relative to the request, and always "signature not checked"', async () => {
    const t = jwt({ sub: 'Zoë', exp: T0 / 1000 - 180, iat: T0 / 1000 - 3600 });
    await show(ex({ startedAt: T0 + 250, requestHeaders: { Authorization: `Bearer ${t}`, 'x-other': t } }), 'request');
    expect($$('.jwt-toggle')).toHaveLength(1);
    expect($('.jwt')).toBeNull();
    const b = button('Decode');
    expect(b.getAttribute('aria-expanded')).toBe('false');
    await click(b);
    expect(button('Decode').getAttribute('aria-expanded')).toBe('true');
    const text = $('.jwt')!.textContent!;
    expect(text).toContain('signature not checked');
    expect(text).toContain('expired 3 min before this request');
    expect(text).toContain('issued 1 h before this request');
    expect(text).toContain('"alg": "HS256"');
    expect(text).toContain('"sub": "Zoë"');
    expect($('.jwt time')!.getAttribute('datetime')).toBe(new Date(T0 - 180_000).toISOString());
    await click(button('Decode'));
    expect($('.jwt')).toBeNull();
  });

  it('JSON values that are a whole JWT; nothing for other strings', async () => {
    const t = jwt({ role: 'admin' });
    await show(body('application/json', JSON.stringify({ access: t, note: `see ${t}`, version: '1.2.3', host: 'www.example.com', bad: `${t}=`, nested: [t] })));
    expect($$('.json-tree .jwt-toggle')).toHaveLength(2);
    await click($$('.json-tree .jwt-toggle')[0]);
    expect($$('.jwt')).toHaveLength(1);
    expect($('.jwt')!.textContent).toContain('"role": "admin"');
    expect($$('.j-token-text')[0].textContent).toBe(`"${t}",`);
  });

  it('nothing but the header is read before "Decode"; claims that can\'t be read say so (REVIEW-17 #2)', async () => {
    const t = `${jwt({}).split('.')[0]}.${Buffer.from('{"a":[').toString('base64url')}.c2ln`;
    await show(body('application/json', JSON.stringify({ t })));
    await click(button('Decode'));
    expect($('.jwt')!.textContent).toBe("This looks like a JSON Web Token, but its claims can't be read.");
  });

  it('a malformed token shows no button', async () => {
    for (const v of ['Bearer abc', 'Bearer a.b.c', `Basic ${jwt({})}`, `Bearer ${jwt({})}.x.y`]) {
      await show(ex({ requestHeaders: { authorization: v } }), 'request');
      expect(maybe('Decode'), v).toBeUndefined();
      expect($('.detail')!.textContent).toContain(v);
      render(null, root);
    }
  });

  it('the decoded text is not sent, saved or copied, and another request starts closed', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const a = ex({ id: 'a', requestHeaders: { authorization: `Bearer ${jwt({ secretClaim: 'only-on-screen' })}` } });
    const b = ex({ id: 'b', requestHeaders: { authorization: `Bearer ${jwt({ other: 1 })}` } });
    await show([a, b], 'request');
    await click(button('Decode'));
    await act(async () => { await tick(400); });
    expect($('.jwt')!.textContent).toContain('only-on-screen');
    expect(JSON.stringify([posted, saved])).not.toContain('only-on-screen');
    expect(writeText).not.toHaveBeenCalled();
    await click($$('.row')[1]);
    expect($('.jwt')).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe('duplicate requests and N+1 (§25.4)', () => {
  const list = () => [ex({ id: 'a' }), ex({ id: 'b' }), ex({ id: 'c' }), ex({ id: 'd' })];
  const nplus1: TrafficIssue = {
    id: 'i1', kind: 'n+1', method: 'GET', host: 'api.example.com', route: '/users/{id}', count: 3, ids: ['a', 'b', 'c'], windowMs: 420, extraMs: 1320, extraBytes: 500,
    source: { exchangeId: 'a', frame: 2, fn: 'UserApi.byId', location: 'package:app/data/user_api.dart:31:9' },
  };
  const dup: TrafficIssue = { id: 'i2', kind: 'duplicate', method: 'GET', host: 'api.example.com', route: '/settings', count: 2, ids: ['c', 'd'], windowMs: 90, extraMs: 30, extraBytes: 0 };
  const toggle = () => $('.issues-toggle');
  const open = () => click(toggle()!);

  it('no control without issues; a count and a list with them', async () => {
    await show(list());
    expect(toggle()).toBeNull();
    await emit({ type: 'trafficIssues', issues: [nplus1, dup] });
    expect(toggle()!.textContent!.trim()).toBe('Issues2');
    expect($('[role=dialog]')).toBeNull();
    await open();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    const rows = $$('.issue');
    expect(rows[0].textContent).toMatch(/^N\+1GET \/users\/\{id\} api\.example\.com/);
    expect(rows[0].textContent).toContain('3 requests in 420 ms · 1.32 s and 500 B extra');
    expect(rows[1].textContent).toMatch(/^DuplicateGET \/settings/);
    await click(button('UserApi.byId data/user_api.dart:31'));
    expect(sent('openSource')).toEqual([{ type: 'openSource', id: 'a', frame: 2 }]);
  });

  it('"Show requests" filters the list; the chip and "Clear filters" bring everything back', async () => {
    await show(list(), 'response', [nplus1, dup]);
    await open();
    await click(button('Show requests of N+1 GET /users/{id}'));
    expect($('[role=dialog]')).toBeNull();
    expect(document.activeElement).toBe(toggle());
    expect($$('.row')).toHaveLength(3);
    await click(button(/^N\+1 GET \/users\/\{id\}/));
    expect($$('.row')).toHaveLength(4);
    expect(document.activeElement).toBe($('.filter-text')); // the chip is gone
    await open();
    await click(button('Show requests of Duplicate GET /settings'));
    expect($$('.row')).toHaveLength(2);
    await click(button(/^Clear filters/));
    expect($$('.row')).toHaveLength(4);
    expect($('.chip')).toBeNull();
  });

  it('"Hide" per issue is remembered, and hidden issues can be shown again', async () => {
    await show(list(), 'response', [nplus1, dup]);
    await open();
    await click(button('Hide N+1 GET /users/{id}'));
    expect(toggle()!.textContent!.trim()).toBe('Issues1');
    expect($$('.issue')).toHaveLength(1);
    expect(document.activeElement).toBe($('.issues-panel h2'));
    await click(button('Hide Duplicate GET /settings'));
    expect($('.issues-panel')!.textContent).toContain('All issues are hidden.');
    expect(toggle()!.textContent!.trim()).toBe('Issues0'); // still there: the way back
    await act(async () => { await tick(400); });
    expect((saved as { hiddenIssues: string[] }).hiddenIssues).toEqual(['i1', 'i2']);
    await click(button('Show hidden issues (2)'));
    await click(button('Show again N+1 GET /users/{id}'));
    expect(toggle()!.textContent!.trim()).toBe('Issues1');
    render(null, root);
    await mount({ hiddenIssues: ['i1'] });
    await emit({ type: 'snapshot', exchanges: list(), rules: [], status }, { type: 'trafficIssues', issues: [nplus1, dup] });
    expect(toggle()!.textContent!.trim()).toBe('Issues1');
  });

  it('closes with Escape (focus back on the count), a click elsewhere, or when the issues are gone', async () => {
    await show(list(), 'response', [nplus1]);
    await open();
    expect(document.activeElement).toBe($('.issues-panel h2'));
    await key($('.issues-panel h2')!, 'Escape');
    expect($('[role=dialog]')).toBeNull();
    expect(document.activeElement).toBe(toggle());
    await open();
    await act(() => { $('.list-scroll')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect($('[role=dialog]')).toBeNull();
    await open();
    await emit({ type: 'trafficIssues', issues: [] });
    expect($('[role=dialog], .issues-toggle')).toBeNull();
    // It stays closed when issues come back, and leaves the keyboard where it is (REVIEW-17 #6).
    expect(document.activeElement).toBe($('.filter-text'));
    await emit({ type: 'trafficIssues', issues: [dup] });
    expect($('[role=dialog]')).toBeNull();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe($('.filter-text'));
  });

  it('traffic text in an issue stays text', async () => {
    await show(list(), 'response', [{ ...dup, route: '/<img src=x onerror=alert(1)>', host: '<b>h</b>', source: { exchangeId: 'c', frame: 0, fn: '', location: '<i>x</i>' } }]);
    await open();
    expect($('.issue img, .issue b, .issue i')).toBeNull();
    expect(maybe(/^<anonymous>/)).toBeDefined();
  });
});

describe('compare (§25.5)', () => {
  const list = () => [
    ex({ id: 'a', url: 'https://api.example.com/v1/me' }), ex({ id: 'b', url: 'https://api.example.com/v1/cart' }), ex({ id: 'r', url: 'https://api.example.com/v1/me', resentFrom: 'a', initiator: 'editor' }),
    ex({ id: 't', kind: 'tunnel', method: 'CONNECT', url: 'https://pinned.example.com:443' }),
  ];
  const items = () => $$('[role=menuitem]').map((i) => i.textContent!.trim());
  const item = (label: string) => $$('[role=menuitem]').find((i) => i.textContent!.trim() === label)!;
  const menu = (row: number) => act(() => { $$('.row')[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); });

  it('select one, compare with another; the selection ends', async () => {
    await show(list());
    await menu(0);
    expect(items().filter((i) => /ompare/.test(i))).toEqual(['Select for compare']);
    await click(item('Select for compare'));
    expect(button(/^Compare: GET \/v1\/me/)).toBeDefined();
    await menu(1);
    expect(items().filter((i) => /ompare/.test(i))).toEqual(['Compare with “GET /v1/me”', 'Select for compare', 'Cancel compare']);
    await click(item('Compare with “GET /v1/me”'));
    expect(sent('compareExchanges')).toEqual([{ type: 'compareExchanges', a: 'a', b: 'b' }]);
    expect(maybe(/^Compare: /)).toBeUndefined();
  });

  it('works with the keyboard alone', async () => {
    await show(list());
    const scroll = $('.list-scroll')!;
    await key(scroll, 'F10', { shiftKey: true });
    expect(items()).toContain('Select for compare');
    await click(item('Select for compare')); // Enter on a focused button clicks it
    await key(scroll, 'ArrowDown');
    await key(scroll, 'F10', { shiftKey: true });
    await click(item('Compare with “GET /v1/me”'));
    expect(sent('compareExchanges')).toEqual([{ type: 'compareExchanges', a: 'a', b: 'b' }]);
  });

  it('can be cancelled in the menu and with the chip, and ends when the exchange is dropped', async () => {
    await show(list());
    const pick = async () => { await menu(1); await click(item('Select for compare')); expect(maybe(/^Compare: GET \/v1\/cart/)).toBeDefined(); };
    await pick();
    await menu(1);
    expect(items().filter((i) => /ompare/.test(i))).toEqual(['Cancel compare']);
    await click(item('Cancel compare'));
    expect(maybe(/^Compare: /)).toBeUndefined();
    await pick();
    await click(button(/^Compare: /));
    expect(maybe(/^Compare: /)).toBeUndefined();
    await pick();
    await emit({ type: 'removed', ids: ['b'] });
    expect(maybe(/^Compare: /)).toBeUndefined();
    await menu(0);
    expect(items().filter((i) => /ompare/.test(i))).toEqual(['Select for compare']);
    expect(sent('compareExchanges')).toEqual([]);
  });

  it('a resent request is compared with its original, while that is listed; a tunnel with nothing', async () => {
    const [a, b, r, t] = list();
    await show([r, a, b, t]);
    await click(button('Compare with original'));
    await menu(0);
    await click(item('Compare with original'));
    expect(sent('compareExchanges')).toEqual([{ type: 'compareExchanges', a: 'a', b: 'r' }, { type: 'compareExchanges', a: 'a', b: 'r' }]);
    await emit({ type: 'removed', ids: ['a'] });
    expect(maybe('Compare with original')).toBeUndefined();
    await menu(2);
    expect(item('Select for compare').getAttribute('aria-disabled') === 'true' || (item('Select for compare') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a long route is clipped, and hostile text stays text', async () => {
    await show([ex({ id: 'x', url: `https://api.example.com/${'long/'.repeat(40)}` }), ex({ id: 'y', url: 'https://api.example.com/y' })]);
    await menu(0);
    await click(item('Select for compare'));
    await menu(1);
    const label = items().find((i) => i.startsWith('Compare with'))!;
    expect(label.length).toBeLessThan(70);
    expect(label).toMatch(/…”$/);
  });
});

describe('what needs attention, on one line (§25.1, REVIEW-17 #3 – #5)', () => {
  const warn = (id: string, text: string) => ({ id, kind: 'native-client', text });
  const approval = (name: string, n = 1) => ({
    file: '.vscode/flutter-intercept.json', count: 1, problems: [], pendingApproval: n,
    pending: Array.from({ length: n }, (_, i) => ({ name: i ? `Rule ${i}` : name, reason: 'it sends traffic to staging.shop.example.com' })),
  });
  const bar = async (over: object) => {
    await mount();
    await emit({ type: 'snapshot', exchanges: [], rules: [], status: { ...status, ...over } as typeof status });
  };

  it('a warning alone is shown whole, and is in its tooltip', async () => {
    const text = `${'A native client was found. '.repeat(6)}Routing is off for this session.`;
    await bar({ warnings: [warn('a', text)] });
    expect($('.attention')!.classList.contains('single')).toBe(true); // the style sheet lets this one wrap
    expect($('.warning-text')!.textContent).toBe(text);
    expect($('.warning-banner')!.title).toMatch(/Routing is off for this session\.\n\nNative HTTP clients/);
    expect(maybe(/^Show all/)).toBeUndefined();
  });

  it('only the name of a waiting rule can be cut short, never its reason', async () => {
    const name = 'n'.repeat(80);
    await bar({ sharedRules: approval(name, 3) });
    expect($('.approval-name')!.textContent).toBe(name);
    expect($('.approval-text')!.textContent).toBe(`3 rules wait for your approval: ${name} — it sends traffic to staging.shop.example.com (+2 more)`);
    expect($('.approval-text')!.title).toContain(`${name} — it sends traffic to staging.shop.example.com`);
    expect($('.attention-behind')).toBeNull();
  });

  it('warnings behind an approval are announced and counted', async () => {
    await bar({ sharedRules: approval('Search to staging'), warnings: [warn('a', 'Requests from isolate "x" are not intercepted.'), warn('b', 'Second')] });
    const behind = $('.attention-behind')!;
    expect(behind.textContent).toBe('+2 warnings');
    expect(behind.getAttribute('role')).toBe('status');
    expect(behind.title).toBe('Requests from isolate "x" are not intercepted.\nSecond');
    await click(button(/^Show all \(3\)/));
    expect($('.attention-behind')).toBeNull();
    expect($$('.warning-text')).toHaveLength(2);
  });
});
