// @vitest-environment happy-dom
// CONTRACTS §26.10 in the panel: a body the host left out is asked for once when it is shown, its place is quiet until it is
// here, and nothing on screen says "No body" (or sends an empty one) meanwhile.
import { render } from 'preact';
import { useReducer } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/components/App';
import { BodyRequests, BodySearchNote } from '../src/components/BodyPreview';
import { AppContext } from '../src/context';
import type { Host } from '../src/host';
import type { Body, Exchange, HostMsg, ViewMsg } from '../src/protocol';
import { initialState, reducer, type Action, type State } from '../src/state';
import { SEARCH_DELAY_MS } from '../src/state/bodies';
import { RESEND_WAIT_MS, resend } from '../src/state/composer';
import { bodyByteLength, formatBytes } from '../src/util';
import { ex, pausedResponse, status } from './fixtures';

let root: HTMLElement;
let posted: ViewMsg[];
let listener: ((m: HostMsg) => void) | undefined;

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function emit(...msgs: HostMsg[]) { await act(async () => { for (const m of msgs) listener!(m); await tick(); }); }
async function show(list: Exchange[], tab: 'request' | 'response' = 'response') {
  const host: Host = {
    post: (m) => { posted.push(m); }, getState: <T,>() => ({ selectedId: list[0].id, detailTab: tab }) as T, setState: () => {},
    onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
  };
  await act(() => { render(<App host={host} />, root); });
  await emit({ type: 'snapshot', exchanges: list, rules: [], status });
}
const $ = <T extends Element = HTMLElement>(sel: string) => root.querySelector(sel) as T | null;
const $$ = (sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel));
const nameOf = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
const button = (label: string | RegExp) => {
  const b = $$('button').find((x) => (typeof label === 'string' ? nameOf(x) === label : label.test(nameOf(x))));
  if (!b) throw new Error(`button ${label} not found in: ${$$('button').map(nameOf).join(' | ')}`);
  return b as HTMLButtonElement;
};
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const type = (el: HTMLInputElement | HTMLTextAreaElement, v: string) => act(() => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); });
const sent = <T extends ViewMsg['type']>(t: T) => posted.filter((m) => m.type === t) as Extract<ViewMsg, { type: T }>[];

beforeEach(() => { posted = []; root = document.createElement('div'); document.body.appendChild(root); });
afterEach(() => { render(null, root); root.remove(); });

const utf8 = (text: string): Body => ({ text, encoding: 'utf8' });
const omit = (b: Body): Body => ({
  text: '', encoding: b.encoding, ...(b.truncated ? { truncated: true } : {}), omitted: true, bytes: bodyByteLength(b), ...(b.encoding === 'utf8' ? { head: b.text.slice(0, 64) } : {}),
});
const json = (name: string) => utf8(JSON.stringify({ user: { name, address: { city: 'Oslo', geo: { lat: 1 } } }, pad: 'x'.repeat(3000) }));
const big = (id: string, b: Body = json(id), over: Partial<Exchange> = {}) => ex({ id, responseBody: omit(b), ...over });
const answer = (id: string, b: Body = json(id)): HostMsg => ({ type: 'bodies', id, response: b });
const unseen = (el: Element | null) => (el as HTMLElement | null)?.style.visibility === 'hidden';
const views = () => $$('.tab-body .body-view');

describe('a body that is shown (§26.10)', () => {
  it('is asked for once; its place says the size, never "No body"; then it is there', async () => {
    await show([big('a')]);
    expect(sent('getBodies')).toEqual([{ type: 'getBodies', id: 'a' }]);
    const text = $('.tab-body')!.textContent!;
    expect($('.body-wait')!.textContent).toBe(`application/json${formatBytes(bodyByteLength(json('a')))}Save…Loading…`);
    expect(text).not.toContain('No body');
    expect($('.body-wait')!.getAttribute('aria-busy')).toBe('true');
    await click(button('Save… response body')); // the host has the body
    expect(sent('saveBody')).toEqual([{ type: 'saveBody', id: 'a', side: 'response' }]);
    await emit({ type: 'status', status: { ...status, sessions: 2 } }, { type: 'exchange', exchange: big('other') });
    expect(sent('getBodies')).toHaveLength(1);
    await emit(answer('a'));
    expect($('.body-wait')).toBeNull();
    expect($('.json-tree')!.textContent).toContain('"a"');
    expect(sent('getBodies')).toHaveLength(1);
  });

  it('the same answer serves both sides; a small body asks nothing', async () => {
    const req = json('req');
    await show([big('a', json('a'), { method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: omit(req) })], 'request');
    await emit({ type: 'bodies', id: 'a', request: req, response: json('a') });
    expect($('.json-tree')!.textContent).toContain('"req"');
    await click($$('.tab').find((t) => t.textContent === 'Response')!);
    expect($('.json-tree')!.textContent).toContain('"a"');
    expect(sent('getBodies')).toHaveLength(1);
    await show([ex({ id: 's' })]);
    expect(sent('getBodies')).toHaveLength(1);
  });

  it('an update with other bytes asks again, any other update doesn\'t', async () => {
    const a = big('a');
    await show([a]);
    await emit({ type: 'exchange', exchange: { ...a, responseBody: omit(json('longer name')) } });
    expect(sent('getBodies')).toHaveLength(2); // while waiting
    await emit(answer('a', json('longer name')));
    await emit({ type: 'exchange', exchange: { ...a, responseBody: omit(json('longer name')), screen: '/home' } });
    expect([sent('getBodies').length, $('.body-wait')]).toEqual([2, null]);
    await emit({ type: 'exchange', exchange: { ...a, responseBody: omit(json('another, much longer name')) } });
    expect(sent('getBodies')).toHaveLength(3);
    expect($('.body-wait')).not.toBeNull();
  });

  it('while the next body is on its way, the last one keeps its place unseen: scroll position, "Raw" and open fields stay', async () => {
    await show([big('a'), big('b'), big('c')]);
    await emit(answer('a'));
    const tree = $('.json-tree')!;
    const closed = () => $$('.j-tw').filter((x) => x.getAttribute('aria-expanded') === 'false');
    await click(closed()[0]); // user.address
    expect($('.json-tree')!.textContent).toContain('"Oslo"');
    await click($('#ex-b')!);
    expect(sent('getBodies').map((m) => m.id)).toEqual(['a', 'b']);
    expect($('.json-tree')).toBe(tree);
    expect(unseen(tree.closest('.body-view'))).toBe(true);
    expect(unseen($('.body-wait'))).toBe(false);
    await emit(answer('b'));
    expect(unseen(tree.closest('.body-view'))).toBe(false);
    expect([$('.json-tree') === tree, $('.json-tree')!.textContent!.includes('"Oslo"'), $('.json-tree')!.textContent!.includes('"b"')]).toEqual([true, true, true]);
    await click(button('Raw'));
    await click($('#ex-c')!);
    await emit(answer('c'));
    expect(button('Raw').getAttribute('aria-pressed')).toBe('true');
    expect($('.tab-body pre')!.textContent).toBe(json('c').text);
  });

  it('keeps 3: going back to an older one asks again; the host no longer having it is said', async () => {
    await show(['a', 'b', 'c', 'd'].map((id) => big(id)));
    for (const id of ['a', 'b', 'c', 'd']) { await click($(`#ex-${id}`)!); await emit(answer(id)); }
    await click($('#ex-b')!);
    expect(sent('getBodies')).toHaveLength(4);
    await click($('#ex-a')!);
    expect(sent('getBodies')).toHaveLength(5);
    await emit({ type: 'bodies', id: 'a', gone: true });
    expect($('.tab-body')!.textContent).toContain('This body is no longer available');
    expect(views()).toHaveLength(0);
    expect($('.tab-body')!.textContent).not.toContain('No body');
  });

  it('a new snapshot (another host after a reconnect) is asked again', async () => {
    const list = [big('a')];
    await show(list);
    await emit({ type: 'snapshot', exchanges: list, rules: [], status });
    expect(sent('getBodies')).toHaveLength(2);
  });

  it('pictures and parts: the preview comes with the body', async () => {
    const png: Body = { text: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(2500).fill(0)]).toString('base64'), encoding: 'base64' };
    const parts = utf8(`--b\r\nContent-Disposition: form-data; name="note"\r\n\r\n${'x'.repeat(3000)}\r\n--b--\r\n`);
    await show([big('p', png, { responseHeaders: { 'content-type': 'image/png' } }), big('m', parts, { responseHeaders: { 'content-type': 'multipart/form-data; boundary=b' } })]);
    expect($('.tab-body img')).toBeNull();
    expect($('.tab-body')!.textContent).not.toMatch(/binary|damaged/);
    await emit(answer('p', png));
    expect($<HTMLImageElement>('.tab-body img')!.getAttribute('src')).toBe(`data:image/png;base64,${png.text}`);
    await click($('#ex-m')!);
    expect($$('.tab-body').some((x) => /Not a|0 parts/.test(x.textContent!))).toBe(false);
    await emit(answer('m', parts));
    expect($$('.part-name').map((x) => x.textContent)).toEqual(['note']);
  });

  it('the list: size and "+" of an omitted body; "Generate Dart model" for JSON told by its first characters', async () => {
    await show([big('a', { ...json('a'), truncated: true }), big('t', json('t'), { responseHeaders: {} })]);
    expect($('#ex-a .c-size')!.textContent).toBe(`${formatBytes(bodyByteLength(json('a')))}+`);
    await click($('#ex-t')!);
    await click(button('Generate…'));
    const item = $$('[role=menuitem]').find((x) => x.textContent!.includes('Generate Dart model'))! as HTMLButtonElement;
    expect([item.disabled, item.getAttribute('aria-disabled') === 'true']).toEqual([false, false]);
  });
});

describe('editing waits for the body (§26.10)', () => {
  it('"Edit and resend": no editor and no Send until it is here; the body goes out whole', async () => {
    const req = json('order');
    await show([ex({ id: 'a', method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: omit(req) })]);
    await click(button('Edit and resend'));
    expect(sent('getBodies').at(-1)).toEqual({ type: 'getBodies', id: 'a' });
    expect($('.composer textarea')).toBeNull();
    expect($('.composer')!.textContent).toContain(`Loading ${formatBytes(bodyByteLength(req))}…`);
    expect(button('Send').disabled).toBe(true);
    await type($<HTMLInputElement>('.composer .pe-method')!, 'PUT');
    await emit({ type: 'bodies', id: 'a', request: req });
    expect($<HTMLTextAreaElement>('.composer textarea')!.value).toBe(req.text);
    await click(button('Send'));
    expect(sent('send')).toMatchObject([{ request: { method: 'PUT', body: req.text }, resentFrom: 'a' }]);
  });

  it('"Edit and resend" whose body never comes: says so after 10 s, can be sent without it or asked for again', async () => {
    const req = json('order');
    await show([ex({ id: 'a', method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: omit(req) })]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(() => { button('Edit and resend').click(); });
      await act(() => { vi.advanceTimersByTime(RESEND_WAIT_MS - 1); });
      expect(button('Send').disabled).toBe(true);
      await act(() => { vi.advanceTimersByTime(1); });
      expect($('.composer .msg.warn')!.textContent).toBe("The original body didn't arrive — it is not included.Try again");
      expect([button('Send').disabled, $<HTMLTextAreaElement>('.composer textarea')!.value]).toEqual([false, '']);
      await act(() => { button('Try again').click(); });
      expect([button('Send').disabled, $('.composer .msg.warn')]).toEqual([true, null]);
      expect(sent('getBodies')).toHaveLength(2); // one per try
    } finally { vi.useRealTimers(); }
    await emit({ type: 'bodies', id: 'a', request: req });
    expect($<HTMLTextAreaElement>('.composer textarea')!.value).toBe(req.text);
    await click(button('Send'));
    expect(sent('send')).toMatchObject([{ request: { body: req.text }, resentFrom: 'a' }]);
  });

  it('"Resend" whose body never comes says so, with the whole address in the tooltip', async () => {
    const url = `https://api.example.com/${'very-long/'.repeat(300)}?q=1`;
    await show([ex({ id: 'a', method: 'POST', url, requestBody: omit(json('order')) })]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(() => { button('Resend').click(); });
      await act(() => { vi.advanceTimersByTime(RESEND_WAIT_MS); });
      expect($('.notice-text')!.textContent).toMatch(/^Not sent again: the body of POST \/very-long\/.*didn't arrive in time\.$/);
      expect($('.notice-text')!.title).toContain(url);
      expect(sent('send')).toEqual([]);
      expect(button('Resend').disabled).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('the breakpoint editor: fields wait too, "Resume unchanged" doesn\'t; then the body can be edited', async () => {
    const b = json('held');
    await show([pausedResponse({ id: 'p', responseBody: omit(b) })]);
    expect(sent('getBodies')).toEqual([{ type: 'getBodies', id: 'p' }]);
    expect($('.pause-editor textarea')).toBeNull();
    expect($<HTMLInputElement>('.pe-status')!.disabled).toBe(true);
    expect([button('Resume with edits').disabled, button('Resume unchanged').disabled, button('Abort').disabled]).toEqual([true, false, false]);
    await emit(answer('p', b));
    expect($<HTMLTextAreaElement>('.pause-editor textarea')!.value).toBe(b.text);
    await type($<HTMLInputElement>('.pe-status')!, '201');
    await click(button('Resume with edits'));
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'p', edit: { status: 201 } }]);
  });

  it('the breakpoint editor when the host has no body to give: read-only, and never part of the edit', async () => {
    await show([pausedResponse({ id: 'p', responseBody: omit(json('held')) })]);
    await emit({ type: 'bodies', id: 'p', gone: true });
    expect($('.pause-editor textarea')).toBeNull();
    expect($('.body-readonly')!.textContent).toMatch(/no longer available.*forwarded unchanged/);
    await type($<HTMLInputElement>('.pe-status')!, '500');
    await click(button('Resume with edits'));
    expect(sent('resume')).toEqual([{ type: 'resume', id: 'p', edit: { status: 500 } }]);
  });
});

describe('BodyRequests and BodySearchNote', () => {
  let state: State;
  let dispatch: (a: Action) => void;
  const post = (m: ViewMsg) => { posted.push(m); };
  function Panel() {
    [state, dispatch] = useReducer(reducer, undefined, initialState);
    return <AppContext.Provider value={{ state, dispatch, post }}><BodyRequests /><BodySearchNote /></AppContext.Provider>;
  }
  const go = (...actions: Action[]) => act(() => { for (const a of actions) dispatch(a); });
  const host = (...msgs: HostMsg[]): Action => ({ type: 'host', msgs });
  const req = json('order');
  const start = async () => {
    await act(() => { render(<Panel />, root); });
    await go(host({ type: 'snapshot', exchanges: [big('a', json('a'), { method: 'POST', requestBody: omit(req) })], rules: [], status }));
  };

  it('asks the host for a `body:` filter and says so until it has answered; unmounting ends the search', async () => {
    vi.useFakeTimers();
    try {
      await start();
      expect(root.textContent).toBe('');
      await go({ type: 'setFilters', patch: { text: 'body:oslo' } });
      expect($('[role=status]')!.textContent).toBe('Searching bodies…');
      await act(() => { vi.advanceTimersByTime(SEARCH_DELAY_MS); });
      const [m] = sent('searchBodies');
      expect(m).toEqual({ type: 'searchBodies', seq: expect.any(Number), text: 'oslo' });
      await go(host({ type: 'bodyMatches', seq: m.seq, ids: ['a'] }));
      expect(root.textContent).toBe('');
      await act(() => { render(null, root); });
      expect(sent('searchBodies').map((x) => x.text)).toEqual(['oslo', '']);
    } finally { vi.useRealTimers(); }
  });

  it('sends a waiting "Resend" when the body is here, and says when it can\'t', async () => {
    await start();
    resend(state.exchanges[0], state, post, () => {});
    await go(host({ type: 'bodies', id: 'a', request: req }));
    expect(sent('send')).toMatchObject([{ request: { method: 'POST', body: req.text }, resentFrom: 'a' }]);
    await go(host({ type: 'snapshot', exchanges: state.exchanges, rules: [], status }));
    resend(state.exchanges[0], state, post, () => {});
    await go(host({ type: 'bodies', id: 'a', gone: true }));
    expect(sent('send')).toHaveLength(1);
    expect(state.notice!.text).toMatch(/^Not sent again/);
  });
});
