// @vitest-environment happy-dom
// v0.20.0 in the panel (CONTRACTS §28): "Why is there no traffic?", sample traffic and the report of a request.
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/components/App';
import type { Exchange, HostMsg, NoTrafficAnswer, OpenedFile, ViewMsg } from '../src/protocol';
import type { Host } from '../src/host';
import { ACTION_LABEL, actionLabel, answersTitle } from '../src/noTraffic';
import { HELP_WAIT_MS } from '../src/state/help';
import { ex, status } from './fixtures';

let root: HTMLElement;
let posted: ViewMsg[];
let listener: ((m: HostMsg) => void) | undefined;
let copied: string[];

const pass = (ms = 1) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function mount(persisted?: unknown) {
  const host: Host = {
    post: (m) => { posted.push(m); }, getState: <T,>() => persisted as T | undefined, setState: () => {},
    onMessage: (l) => { listener = l; return () => { listener = undefined; }; },
  };
  await act(() => { render(<App host={host} />, root); });
}
const emit = async (...msgs: HostMsg[]) => { for (const m of msgs) listener!(m); await pass(); };
async function show(list: Exchange[] = [], persisted?: object) {
  await mount({ view: 'traffic', ...persisted });
  await emit({ type: 'snapshot', exchanges: list, rules: [], status });
}
const $ = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = root) => scope.querySelector(sel) as T | null;
const $$ = (sel: string, scope: ParentNode = root) => Array.from(scope.querySelectorAll<HTMLElement>(sel));
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const nameOf = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
const maybe = (label: string, scope: ParentNode = root) => $$('button', scope).find((b) => nameOf(b) === label) as HTMLButtonElement | undefined;
const button = (label: string, scope: ParentNode = root) => {
  const b = maybe(label, scope);
  if (!b) throw new Error(`button ${label} not found in: ${$$('button', scope).map(nameOf).join(' | ')}`);
  return b;
};
const click = async (el: HTMLElement) => { await act(() => { el.focus(); el.click(); }); await pass(); };
const key = (el: Element, k: string, over: KeyboardEventInit = {}) => act(() => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over })); });
const sent = <T extends ViewMsg['type']>(t: T) => posted.filter((m) => m.type === t) as Extract<ViewMsg, { type: T }>[];

beforeEach(() => {
  vi.useFakeTimers();
  posted = [];
  copied = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t: string) => { copied.push(t); return Promise.resolve(); } } });
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });

const WHY = 'Why is there no traffic?';
const answer = (over: Partial<NoTrafficAnswer> = {}): NoTrafficAnswer => ({ reason: 'no-app', certain: true, text: 'No app is running.', ...over });
const why = async (...answers: NoTrafficAnswer[]) => { await click(button(WHY)); await emit({ type: 'noTraffic', answers }); };
const items = () => $$('.nt-answer').map(text);

describe('the empty panel (§28.1)', () => {
  it('asks nothing by itself, also not when it is shown again', async () => {
    await show();
    await pass(60_000);
    await click($$('.view-tab')[1]);
    await click($$('.view-tab')[0]);
    expect(posted.map((m) => m.type)).toEqual(['ready']);
    expect([text($('.empty .lead')), !!maybe(WHY), !!maybe('Try with sample traffic')]).toEqual(['Press F5 to run your Flutter app — traffic appears here.', true, true]);
  });

  it('waits, then shows the answers: certain ones first, "Maybe" in words, the app, at most one button each', async () => {
    await show();
    await click(button(WHY));
    expect(sent('explainNoTraffic')).toHaveLength(1);
    expect(text($('.nt-title'))).toMatch(/Looking for the reason/);
    const b = button('Checking…');
    expect([b.getAttribute('aria-disabled'), document.activeElement === b]).toEqual(['true', true]);
    await click(b);
    expect(sent('explainNoTraffic')).toHaveLength(1);
    await emit({ type: 'noTraffic', answers: [
      answer({ certain: false, text: 'Maybe in a terminal.' }),
      answer({ reason: 'no-reverse', text: 'The device lost its connection.', fix: 'Connect it again.', action: 'reconnect', app: '<b>shop</b>' }),
    ] });
    expect(items()).toEqual(['Found<b>shop</b>: The device lost its connection.Connect it again.Connect again — <b>shop</b>', 'MaybeMaybe in a terminal.']);
    expect([text($('.nt-title')), $('.nt-title')!.getAttribute('role'), $('.nt-list b')]).toEqual(['Found the reason, and one more that may apply', 'status', null]);
    expect(document.activeElement).toBe(button('Check again')); // the same button all the time
    await click(button('Check again'));
    expect([sent('explainNoTraffic').length, items()]).toEqual([2, []]);
  });

  it('sends an action; what it may have changed is said, and what only shows something changes nothing', async () => {
    await show();
    await why(answer({ action: 'show-log' }), answer({ action: 'turn-on', text: 'It is off.' }));
    const changed = () => text($('.nt-changed'));
    await click(button('Show log'));
    expect(changed()).toBe('');
    await click(button('Turn on'));
    expect(sent('noTrafficAction').map((m) => m.action)).toEqual(['show-log', 'turn-on']);
    expect(changed()).toMatch(/Something has changed since/);
    await click(button('Check again'));
    expect(changed()).toBe('');
    await emit({ type: 'noTraffic', answers: [answer()] }, { type: 'status', status: { ...status, tlsPassthrough: ['a.example'] } });
    expect(changed()).toBe('');
    await emit({ type: 'status', status: { ...status, sessions: status.sessions + 1 } });
    expect(changed()).toMatch(/Something has changed since/);
  });

  it('no answer: no spinner is left, it can be asked again, and a late answer still counts', async () => {
    await show();
    await click(button(WHY));
    await pass(HELP_WAIT_MS - 50);
    expect($('.connection-spinner')).not.toBeNull();
    await pass(100);
    expect([$('.connection-spinner'), text($('.nt-title')), !!maybe('Check again')]).toEqual([null, 'No reason could be found.', true]);
    expect(text($('.nt-result'))).toMatch(/started here with F5, not in a terminal/);
    await emit({ type: 'noTraffic', answers: [answer()] });
    expect(items()).toEqual(['FoundNo app is running.']);
  });

  it('an error, an empty answer and broken ones end the waiting', async () => {
    await show();
    await click(button(WHY));
    await emit({ type: 'error', message: 'This is not available here.' });
    expect([text($('.nt-title')), text($('.host-error-text'))]).toEqual(['No reason could be found.', 'This is not available here.']);
    for (const answers of [[], null, [null, { text: 3 }]] as unknown as NoTrafficAnswer[][]) {
      await click(button('Check again'));
      await emit({ type: 'noTraffic', answers });
      expect(text($('.nt-title'))).toBe('No reason could be found.');
    }
    await click(button('Check again'));
    await emit({ type: 'noTraffic', answers: Array.from({ length: 9 }, () => answer({ action: 'constructor' as 'guide' })) });
    expect([items().length, $$('.nt-answer button').length]).toEqual([5, 0]);
  });

  it('an answer that nobody waits for is ignored', async () => {
    await show();
    await emit({ type: 'noTraffic', answers: [answer()] });
    expect([items(), !!maybe(WHY)]).toEqual([[], true]);
    await click(button(WHY));
    await click($$('.view-tab')[1]);
    await emit({ type: 'noTraffic', answers: [answer()] });
    await click($$('.view-tab')[0]);
    expect([items(), !!maybe(WHY)]).toEqual([[], true]);
  });

  it('goes away with the first request, the focus stays in the panel, and the answers are over', async () => {
    await show();
    await why(answer({ action: 'start-app' }));
    button('Start app').focus();
    await emit({ type: 'exchange', exchange: ex() });
    await pass(5);
    expect([$('.no-traffic'), $$('.row').length > 0, document.activeElement === $('.filter-text')]).toEqual([null, true, true]);
    await emit({ type: 'cleared' });
    expect([items(), !!maybe(WHY)]).toEqual([[], true]);
  });

  it('filters that hide everything are named instead, and clearing them is done here', async () => {
    const list = [ex(), ex()];
    await show(list, { filters: { text: 'nothing-like-it', method: '', statusClasses: [], pausedOnly: false, showBrowser: false } });
    expect(text($('.empty p'))).toBe('No exchanges match the filters. They hide all 2 requests so far.');
    expect([$('.empty h2'), maybe('Try with sample traffic')]).toEqual([null, undefined]);
    await why(answer({ reason: 'filtered', action: 'clear-filters', text: 'The filters hide them.' }));
    // more hidden requests don't take the answer away
    await emit({ type: 'exchange', exchange: ex() });
    expect(items()).toHaveLength(1);
    await click(button('Clear filters', $('.nt-answer')!));
    expect([$$('.row').length >= 3, sent('noTrafficAction')]).toEqual([true, []]);
  });

  it('clear-filters with a list that is behind asks for a new snapshot', async () => {
    await show();
    await why(answer({ reason: 'filtered', action: 'clear-filters' }));
    await click(button('Clear filters'));
    expect(sent('ready')).toHaveLength(2);
  });

  it('show-tunnels filters the list to them; when there are none any more it says so', async () => {
    const filters = { text: 'nothing-like-it', method: '', statusClasses: [], pausedOnly: false, showBrowser: false };
    await show([ex(), ex({ kind: 'tunnel', method: 'CONNECT', url: 'https://pinned.example.com:443' })], { filters });
    await why(answer({ reason: 'passthrough', action: 'show-tunnels' }));
    await click(button('Show connections'));
    expect([$<HTMLInputElement>('.filter-text')!.value, $$('.row').length, sent('noTrafficAction')]).toEqual(['kind:tunnel', 1, []]);
    render(null, root);
    await show([ex()], { filters });
    await why(answer({ reason: 'passthrough', action: 'show-tunnels' }));
    await click(button('Show connections'));
    expect(text($('.notice'))).toMatch(/no longer in the list/);
  });

  it('IDE wording has no F5', async () => {
    document.body.classList.add('fi-ide');
    try {
      await mount();
      await emit({ type: 'snapshot', exchanges: [], rules: [], status: { ...status, interceptEnabled: false } });
      await click(button(WHY));
      await pass(HELP_WAIT_MS + 1);
      expect(text($('.empty'))).toMatch(/Interception is off.*with Run or Debug/);
      expect(text($('.empty'))).not.toMatch(/F5/);
    } finally { document.body.classList.remove('fi-ide'); }
  });

  it('says how sure the answers are', () => {
    const t = (...sure: boolean[]) => answersTitle(sure.map((certain) => answer({ certain })));
    expect([t(true), t(true, true), t(true, false, false), t(false), t(false, false)]).toEqual([
      'Found the reason', 'Found 2 reasons', 'Found the reason, and 2 more that may apply', 'This may be the reason', 'One of these may be the reason',
    ]);
    expect([actionLabel(undefined), actionLabel('toString' as 'guide'), ...Object.values(ACTION_LABEL)].filter((x) => !x)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- §28.2

const file: OpenedFile = { id: 's1', name: 'x', kind: 'sample', count: 1, skipped: 0, problems: [] };
const SAMPLE: HostMsg = { type: 'openedTraffic', file, exchanges: [ex({ id: 'open-s1-1', url: 'https://api.shop.example/a' })] };

describe('sample traffic (§28.2)', () => {
  it('opens from the empty panel, says that it is made up and closes with one button', async () => {
    await show();
    await click(button('Try with sample traffic'));
    await click(button('Opening…'));
    expect(sent('openSample')).toHaveLength(1);
    await emit(SAMPLE);
    expect(text($('.file-bar-text strong'))).toBe('Sample traffic, made up');
    expect([text($('.file-bar-text .muted')), text($('.file-bar [role=status]')), maybe('Back to live')]).toEqual(['· 1 request', 'Sample traffic is shown: made up, not from your app.', undefined]);
    expect(text($('.statusline'))).toContain('1 exchange in the sample');
    await click(button('Close sample'));
    expect(sent('closeTrafficFile')).toEqual([{ type: 'closeTrafficFile', id: 's1' }]);
    await emit({ type: 'trafficFileClosed', id: 's1' });
    expect([!!maybe('Try with sample traffic'), $('.notice'), document.activeElement === $('.filter-text')]).toEqual([true, null, true]);
  });

  it('closed by the host while it is on screen: a note says why the list changed', async () => {
    await show();
    await emit(SAMPLE, { type: 'exchange', exchange: ex() });
    expect(text(button('Back to live · 1 new'))).toBe('Back to live · 1 new');
    await emit({ type: 'trafficFileClosed', id: 's1' });
    expect([text($('.notice-text')), $('.file-bar')]).toEqual(['The sample traffic was closed. This is your app\'s live traffic now.', null]);
  });

  it('is shown again when it is still open, and a host that says nothing leaves no "Opening…"', async () => {
    await show();
    await click(button('Try with sample traffic'));
    await pass(6000);
    expect(text($('.sample-problem'))).toMatch(/didn't open/);
    await emit(SAMPLE, { type: 'exchange', exchange: ex({ id: 'live' }) });
    await click(button('Back to live · 1 new'));
    await emit({ type: 'removed', ids: ['live'] });
    await click(button('Try with sample traffic'));
    expect([sent('openSample').length, !!$('.file-bar.sample')]).toEqual([1, true]);
  });
});

// ---------------------------------------------------------------- §28.3

describe('the report of a request (§28.3)', () => {
  const MD = '# GET /items answered 200\n\n<img src=x onerror="alert(1)">\n';
  const dialog = () => $('.report-dialog');
  const area = () => $<HTMLTextAreaElement>('.report-text');
  const e = ex({ id: 'r1', url: 'https://api.example.com/items?token=abc' });
  async function open(list: Exchange[] = [e]) {
    await show(list, { selectedId: list[0].id });
    await click($$('.detail button').find((b) => /^Copy/.test(text(b)))!);
    await click(button('Report…'));
  }
  const report = (id = 'r1'): HostMsg => ({ type: 'report', id, markdown: MD });

  it('asks the host, shows the text as text, and copies only then', async () => {
    await open();
    expect(sent('makeReport')).toEqual([{ type: 'makeReport', id: 'r1' }]);
    expect([text($('#report-title')), document.activeElement === $('#report-title'), button('Copy', dialog()!).disabled, button('Save…').disabled]).toEqual(['Report: GET /items', true, true, true]);
    expect(text(dialog())).toContain('Secrets that were recognised are removed. Read it before you send it.');
    await emit({ ...report('other'), markdown: 'wrong' } as HostMsg);
    expect(area()).toBeNull();
    await emit(report());
    expect([area()!.value, area()!.readOnly, $('.report-dialog img'), copied, document.activeElement === area(), area()!.selectionStart]).toEqual([MD, true, null, [], true, 0]);
    await emit({ ...report(), markdown: 'another' } as HostMsg);
    expect(area()!.value).toBe(MD);
    await click(button('Copy', dialog()!));
    expect([copied, text($('.report-done'))]).toEqual([[MD], 'Copied.']);
  });

  it('a clipboard that is not allowed: the text is selected and the keys are named', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('no')) } });
    document.execCommand = () => false;
    await open();
    await emit(report());
    await click(button('Copy', dialog()!));
    expect([text($('.report-done')), area()!.selectionEnd]).toEqual([expect.stringMatching(/couldn't be copied from here.*press (⌘C|Ctrl\+C)/), MD.length]);
  });

  it('Save… lets the host make it again; the file or the problem is said in the dialog', async () => {
    await open();
    await emit(report());
    await click(button('Save…'));
    expect(sent('saveReport')).toEqual([{ type: 'saveReport', id: 'r1' }]);
    await emit({ type: 'bodySaved', name: 'report.md' });
    expect(text($('.report-done'))).toBe('Saved report.md.');
    await click(button('Save…'));
    await emit({ type: 'error', message: 'Disk full.' });
    expect([text($('.report-dialog [role=alert]')), area()!.value]).toEqual(['Disk full.', MD]);
    await emit({ type: 'error', message: 'Something else.' });
    expect(text($('.report-dialog [role=alert]'))).toBe('Disk full.');
    // cancelled: a later error of something else isn't this report's
    await click(button('Save…'));
    await emit({ type: 'bodySaved' });
    await emit({ type: 'error', message: 'Rule "x": bad url' });
    expect([$('.report-dialog [role=alert]'), text($('.report-done'))]).toEqual([null, '']);
  });

  it('no answer or an error: no spinner is left, and it can be tried again', async () => {
    await open();
    await pass(HELP_WAIT_MS + 1);
    expect([text($('.report-dialog [role=alert]')), $('.report-dialog .connection-spinner'), maybe('Copy', dialog()!)]).toEqual(['No report came from Flutter Intercept.', null, undefined]);
    await click(button('Try again'));
    expect([sent('makeReport').length, !!$('.report-dialog .connection-spinner')]).toEqual([2, true]);
    await emit({ type: 'error', message: 'This request is gone.' });
    expect(text($('.report-dialog [role=alert]'))).toBe('This request is gone.');
    await emit(report()); // late
    expect([area()!.value, $('.report-dialog [role=alert]')]).toEqual([MD, null]);
  });

  it('Escape closes it and gives the focus back; Tab stays inside', async () => {
    await open();
    const opener = $$('.detail button').find((b) => /^Copy/.test(text(b)))!;
    await emit(report());
    await key($('#report-title')!, 'Escape');
    expect([dialog(), document.activeElement === opener]).toEqual([null, true]);
    await emit(report());
    expect(dialog()).toBeNull();
    await click(opener);
    await click(button('Report…'));
    await emit(report());
    $('#report-title')!.focus();
    await key($('#report-title')!, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(button('Save…'));
    await key(button('Save…'), 'Tab');
    expect(document.activeElement).toBe(button('Close (Esc)'));
  });

  it('is in the menu of a row, live or opened, and not for a tunnel', async () => {
    await show([e, ex({ kind: 'tunnel', method: 'CONNECT', url: 'https://pinned.example.com:443' })]);
    const item = async (row: number) => {
      await act(() => { $$('.row')[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
      return $$('[role=menuitem]').find((x) => text(x) === 'Report…') as HTMLButtonElement;
    };
    const off = await item(1);
    expect([off.disabled, off.title]).toEqual([true, expect.stringMatching(/not decrypted/)]);
    await key(off, 'Escape');
    await click(await item(0));
    expect(sent('makeReport')).toEqual([{ type: 'makeReport', id: 'r1' }]);
    await key($('#report-title')!, 'Escape');
    await emit(SAMPLE);
    await click(await item(0));
    expect(sent('makeReport')[1]).toEqual({ type: 'makeReport', id: 'open-s1-1' });
  });
});
