// @vitest-environment happy-dom
// v0.19.0 in the panel: WebSocket mocks (CONTRACTS §27.1), several apps (§27.2) and the resilience check with them.
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/components/App';
import type { AppError, AppInfo, Exchange, FaultRun, HostMsg, Rule, ViewMsg } from '../src/protocol';
import type { Host } from '../src/host';
import { ex, rule, status } from './fixtures';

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
  return b as HTMLButtonElement;
};
const click = (el: Element) => act(async () => { (el as HTMLElement).click(); await tick(); });
const type = (el: Element, value: string) => act(() => { (el as HTMLInputElement).value = value; el.dispatchEvent(new Event('input', { bubbles: true })); });
const sent = <T extends ViewMsg['type']>(t: T) => posted.filter((m) => m.type === t) as Extract<ViewMsg, { type: T }>[];
const rows = () => $$('.row').filter((r) => !r.classList.contains('run-divider'));
const paths = () => rows().map((r) => text($('.c-path', r)));
const menuOf = async (row: number) => {
  await act(() => { rows()[row].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 })); });
  return $$('[role=menu] [role=menuitem]') as HTMLButtonElement[];
};

beforeEach(() => {
  posted = [];
  copied = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t: string) => { copied.push(t); return Promise.resolve(); } } });
  root = document.createElement('div');
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); root.remove(); vi.restoreAllMocks(); });

// ---------------------------------------------------------------- §27.1

const WS = 'wss://live.example.com/prices';
const socket = (over: Partial<Exchange> = {}) => ex({ id: 'ws', kind: 'websocket', url: WS, status: 101, state: 'pending', durationMs: undefined, responseBody: undefined,
  frames: [{ dir: 'receive', at: 1, kind: 'text', text: '{"type":"welcome"}', size: 18 }, { dir: 'send', at: 2, kind: 'text', text: 'hi', size: 2 }], ...over });
const mocked = (over: Partial<Exchange> = {}) => socket({ simulated: 'WebSocket mock', matchedRuleId: 'm', ...over });
const mockRule = (action: Partial<Extract<Rule['action'], { kind: 'wsMock' }>> = {}, over: Partial<Rule> = {}): Rule =>
  rule({ id: 'm', match: { url: 'wss://live.example.com/*' }, action: { kind: 'wsMock', onOpen: [{ text: '{"type":"welcome"}' }], ...action }, ...over });

describe('the WebSocket mock in the rule editor (§27.1)', () => {
  const url = () => $<HTMLInputElement>('.re-url')!;
  const kind = (label: string) => $$('.rule-editor .radio').find((l) => text(l) === label)!.querySelector('input')!;
  const messages = (id: string) => $$(`#ws-${id} textarea`) as unknown as HTMLTextAreaElement[];
  const saved = () => sent('setRules').at(-1)?.rules.at(-1);
  async function edit(r?: Rule) {
    await mount({ view: 'rules' });
    await emit({ type: 'snapshot', exchanges: [], rules: r ? [r] : [], status });
    await click(r ? $$('button').find((b) => b.title.startsWith('Edit'))! : button(/Add rule/));
  }
  const save = () => click($('.rule-editor button[type=submit]')!);

  it('the simple case: a message at the start and one reply, in the boxes that are there', async () => {
    await edit();
    await type(url(), 'wss://live.example.com/*');
    await click(kind('WebSocket mock'));
    expect([messages('open').length, messages('r0').length, $$('.ws-more fieldset').length]).toEqual([1, 1, 0]);
    expect(text($('.ws-silent'))).toMatch(/the app would hear nothing/);
    await type(messages('open')[0], '{"type":"welcome"}');
    expect($('.ws-silent')).toBeNull();
    await type($('.ws-contains')!, '"type":"ping"');
    await type(messages('r0')[0], '{"type":"pong","id":{{$.id}}}');
    expect(text($('.ws-mock'))).toContain('{{$.id}} stands for the id in the app\'s message');
    await save();
    expect(saved()).toMatchObject({ match: { url: 'wss://live.example.com/*' }, action: {
      kind: 'wsMock', onOpen: [{ text: '{"type":"welcome"}' }], replies: [{ contains: '"type":"ping"', messages: [{ text: '{"type":"pong","id":{{$.id}}}' }] }],
    } });
    expect(Object.keys(saved()!.action)).toEqual(['kind', 'onOpen', 'replies']);
  });

  it('the rest is behind "More", which is open when the rule uses it', async () => {
    await edit(mockRule());
    const more = () => button(/^More/);
    expect([more().getAttribute('aria-expanded'), text(more())]).toEqual(['false', 'Morerepeat a message, close the connection, subprotocol']);
    await click(more());
    await click($('#ws-repeat .ws-add')!);
    expect(document.activeElement).toBe(messages('repeat')[0]);
    await type(messages('repeat')[0], 'tick');
    const field = (label: string) => $$('.ws-more label').find((l) => text(l).startsWith(label))!.querySelector('input')!;
    await type(field('Every (ms)'), '20');
    await save();
    expect(sent('setRules')).toEqual([]);
    expect([field('Every (ms)').getAttribute('aria-invalid'), text(document.getElementById(field('Every (ms)').getAttribute('aria-describedby')!))])
      .toEqual(['true', 'Milliseconds: a whole number from 50 to 3,600,000.']);
    await type(field('Every (ms)'), '500');
    await type(field('After (ms)'), '2000');
    await type(field('Code'), '4001');
    await type(field('Subprotocol'), 'prices.v2');
    await save();
    expect(saved()!.action).toEqual({ kind: 'wsMock', onOpen: [{ text: '{"type":"welcome"}' }], repeat: { messages: [{ text: 'tick' }], everyMs: 500 }, close: { afterMs: 2000, code: 4001 }, protocol: 'prices.v2' });
  });

  it('a rule with those settings shows them at once; its line in the list says what it does', async () => {
    await edit(mockRule({ repeat: { messages: [{ text: 'tick' }], everyMs: 1000 }, close: { afterMs: 5000 } }));
    expect(button(/^More/).getAttribute('aria-expanded')).toBe('true');
    expect(messages('repeat')[0].value).toBe('tick');
    expect(text($('.rule-sub'))).toContain('WebSocket mock: 1 message at the start, 1 message every 1 s, closes after 5 s');
  });

  it('JSON that isn\'t is only said, and sent as typed; a binary message must be base64', async () => {
    await edit(mockRule());
    await type(messages('open')[0], '{"type":}');
    expect(text($('#ws-open .hint'))).toMatch(/^Not valid JSON .* It is sent as it is\.$/);
    await save();
    expect(saved()!.action).toMatchObject({ onOpen: [{ text: '{"type":}' }] });
    await click($$('button').find((b) => b.title.startsWith('Edit'))!);
    await click($('#ws-open input[type=checkbox]')!);
    await save();
    expect(sent('setRules')).toHaveLength(1);
    expect(text($('#ws-open .msg.error'))).toBe('The binary message is not base64.');
    await type(messages('open')[0], 'AAEC');
    await save();
    expect(saved()!.action).toMatchObject({ onOpen: [{ base64: 'AAEC' }] });
  });

  it('many replies are one line each; one with a mistake can\'t be hidden, one that moves stays open', async () => {
    const replies = ['a', 'b', 'c', 'd'].map((c) => ({ contains: c, messages: [{ text: c.toUpperCase() }] }));
    await edit(mockRule({ replies }));
    const heads = () => $$('.ws-reply .ws-toggle').map((b) => `${text(b)} ${b.getAttribute('aria-expanded')}`);
    expect(heads()).toEqual(['Reply 1a → A false', 'Reply 2b → B false', 'Reply 3c → C false', 'Reply 4d → D false']);
    await click(button(/^Reply 2/));
    await click(button('Move reply 2 up'));
    expect(heads()).toEqual(['Reply 1 true', 'Reply 2a → A false', 'Reply 3c → C false', 'Reply 4d → D false']);
    expect(document.activeElement).toBe(button('Move reply 1 down')); // "up" is off at the top
    await type($('#ws-reply-0 .small-field input')!, '0');
    await save();
    expect(button(/^Reply 1/).disabled).toBe(true);
    expect(text($('#ws-reply-0 .msg.error'))).toBe('How often: a whole number from 1 to 1,000,000.');
    await type($('#ws-reply-0 .small-field input')!, '2');
    await click(button('Remove reply 4'));
    await save();
    expect(saved()!.action).toMatchObject({ replies: [{ contains: 'b', times: 2 }, { contains: 'a' }, { contains: 'c' }] });
    expect(JSON.stringify(saved())).not.toContain('open"'); // what is shown isn't part of the rule
  });

  it('a reply that came with a mistake is open from the start', async () => {
    await edit(mockRule({ replies: ['a', 'b', 'c', 'd'.repeat(201)].map((contains) => ({ contains, messages: [] })) }));
    expect($$('.ws-reply .ws-toggle').map((b) => b.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false', 'true']);
    expect(text($('#ws-reply-3 .msg.error'))).toBe('At most 200 characters.');
  });

  it('a mock made from a busy connection shows its first messages; all of them are saved', async () => {
    await edit(mockRule({ onOpen: Array.from({ length: 60 }, (_, i) => ({ text: `m${i}` })) }));
    expect(messages('open')).toHaveLength(10);
    await save();
    expect((saved()!.action as { onOpen: unknown[] }).onOpen).toHaveLength(60);
    await click($$('button').find((b) => b.title.startsWith('Edit'))!);
    await click(button('Show all 60 messages'));
    expect(messages('open')).toHaveLength(60);
  });

  it('the pattern and the kind must be about the same thing, and one click makes them', async () => {
    await edit();
    await type(url(), 'https://live.example.com/*');
    expect($('.ws-kind-note')).toBeNull();
    await click(kind('WebSocket mock'));
    await save();
    expect(sent('setRules')).toEqual([]);
    expect(text($('.rule-editor .msg.error'))).toContain('A WebSocket mock needs a URL that starts with ws:// or wss://');
    await click(button('Use wss://'));
    expect([url().value, $('.rule-editor .msg.error')]).toEqual(['wss://live.example.com/*', null]);
    await click(kind('Mock response'));
    expect(text($('.ws-kind-note'))).toMatch(/^This URL is about WebSocket connections, which this mock doesn't answer\./);
    await click(button('Use a WebSocket mock'));
    expect([kind('WebSocket mock').checked, $('.ws-kind-note')]).toEqual([true, null]);
    await click(kind('Mutate JSON'));
    expect(text($('.ws-kind-note'))).toMatch(/this action does nothing/);
    await click(kind('Block'));
    expect($('.ws-kind-note')).toBeNull();
  });

  it('a message that looks like HTML is text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await edit(mockRule({ replies: Array.from({ length: 4 }, () => ({ contains: evil, messages: [{ text: evil }] })), protocol: 'x' }, { name: evil }));
    expect(root.querySelector('img')).toBeNull();
    expect(text($('.ws-reply-sum'))).toContain(evil);
  });
});

describe('a WebSocket in the traffic (§27.1)', () => {
  it('"Mock this" asks for a WebSocket mock, from the details and the menu, and opens it when it is there', async () => {
    await show([socket()], { persisted: { selectedId: 'ws' } });
    await click(button('Mock this', $('.detail-actions')!));
    expect(sent('createRuleFromExchange')).toEqual([{ type: 'createRuleFromExchange', id: 'ws', action: 'wsMock' }]);
    await emit({ type: 'rules', rules: [mockRule()] });
    expect([text($('[role=tab][aria-selected=true]')).startsWith('Rules'), ($('#ws-open textarea') as HTMLTextAreaElement).value]).toEqual([true, '{"type":"welcome"}']);
    await click($$('[role=tab]').find((t) => text(t).startsWith('Traffic'))!);
    await click((await menuOf(0)).find((m) => text(m) === 'Mock this')!);
    expect(sent('createRuleFromExchange')[1]).toMatchObject({ action: 'wsMock' });
  });

  describe('what "Mock this" left out (§27.9)', () => {
    const NOTES = ['3 messages left out: not recorded in full.', 'The server closed this connection (1001); the mock keeps it open.'];
    const lines = () => $$('.rule-notes li').map(text);
    async function mock(notes?: string[], id = 'm') {
      await show([socket()], { persisted: { selectedId: 'ws' } });
      await click(button('Mock this', $('.detail-actions')!));
      await emit({ type: 'rules', rules: [mockRule({}, { id }), rule({ id: 'other' })], ...(notes ? { notes } : {}) });
    }
    const tab = (name: string) => click($$('[role=tab]').find((t) => text(t).startsWith(name))!);

    it('is said at the top of the editor, each sentence once, as information', async () => {
      await mock([...NOTES, NOTES[0]]);
      expect(lines()).toEqual(NOTES);
      expect([$('.rule-notes')!.className, $('.rule-notes')!.getAttribute('role'), text($('.rule-notes')).startsWith('Not in this mock:')]).toEqual(['msg info rule-notes', 'note', true]);
      expect($('.rule-notes')!.compareDocumentPosition($('.re-body')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('stays while the editor is open: other tabs, new rules from the host; and goes with it', async () => {
      await mock(NOTES);
      await tab('Traffic');
      await emit({ type: 'rules', rules: [mockRule(), rule({ id: 'other' })] });
      await tab('Rules');
      expect(lines()).toEqual(NOTES);
      await click(button('Cancel', $('.rule-editor')!));
      await click($$('button[title=Edit]')[0]);
      expect([!!$('.rule-editor'), $('.rule-notes')]).toEqual([true, null]);
    });

    it('is about that rule only: another one that is opened, or made next, has none of it', async () => {
      await mock(NOTES);
      await click($$('button[title=Edit]')[1]);
      expect([!!$('.rule-editor'), $('.rule-notes')]).toEqual([true, null]);
      await click($$('button[title=Edit]')[0]);
      expect($('.rule-notes')).toBeNull();
    });

    it('a long list: five and how many more; without notes nothing is there', async () => {
      await mock(Array.from({ length: 8 }, (_, i) => `Note ${i}.`));
      expect(lines()).toEqual(['Note 0.', 'Note 1.', 'Note 2.', 'Note 3.', 'Note 4.', 'and 3 more']);
      for (const none of [undefined, []]) {
        render(null, root);
        await mock(none);
        expect([!!$('.rule-editor'), $('.rule-notes')]).toEqual([true, null]);
      }
    });

    it('notes of a rule nobody asked for here (another panel did) are not shown', async () => {
      await mount({ view: 'rules' });
      await emit({ type: 'snapshot', exchanges: [], rules: [], status }, { type: 'rules', rules: [mockRule()], notes: NOTES });
      await click($('button[title=Edit]')!);
      expect([!!$('.rule-editor'), $('.rule-notes')]).toEqual([true, null]);
    });
  });

  it('one seen as http(s) can\'t be mocked, and says why', async () => {
    await show([socket({ url: 'https://live.example.com/prices' })], { persisted: { selectedId: 'ws' } });
    const b = button('Mock this', $('.detail-actions')!);
    expect([b.disabled, b.title]).toEqual([true, 'Its address doesn\'t start with ws:// or wss://, which a WebSocket mock needs']);
  });

  it('a mocked one says so while it is open, once; what it talks to is the mock', async () => {
    await show([mocked(), socket({ id: 'real' }), mocked({ id: 'slow', simulated: 'Slow 3G · WebSocket mock' }), mocked({ id: 'over', state: 'mocked' })], { persisted: { selectedId: 'ws' }, rules: [mockRule()] });
    expect(rows().map((r) => $$('.c-state .badge', r).map(text))).toEqual([['mocked'], ['pending'], ['mocked', 'sim'], ['mocked']]);
    expect(text($('.detail .state-mocked'))).toBe('mocked');
    expect(text($('.detail-facts'))).toContain('WebSocket mock: 1 message at the start');
    await click($$('.tabs [role=tab]').find((t) => text(t).startsWith('Messages'))!);
    expect($$('.fr-dir').map((d) => d.title)).toEqual(['Sent by the mock', 'Sent by the app']);
    await click(button(/^Send a message/));
    expect(button(/To the mock/).title).toBe('The mock gets it as if the app had sent it');
    await click(rows()[1]);
    await click($$('.tabs [role=tab]').find((t) => text(t).startsWith('Messages'))!);
    expect($$('.fr-dir')[0].title).toBe('Received from the server');
  });
});

// ---------------------------------------------------------------- §27.2

const PHONE: AppInfo = { app: 'android:1', name: 'shop', device: 'Pixel 9', place: 'p1', running: true };
const TABLET: AppInfo = { app: 'ios:2', name: 'shop', device: 'iPad', place: 'p2', running: true };
const DRIVER: AppInfo = { app: 'macos:3', name: 'driver', device: 'macOS', place: 'p3', running: false };
const apps = (...list: AppInfo[]): HostMsg => ({ type: 'apps', apps: list });
const get = (id: string, app?: string, over: Partial<Exchange> = {}) => ex({ id, app, url: `https://api.example.com/${id}`, ...over });
const chips = () => $$('.app-chips .app-chip') as HTMLButtonElement[];
const two = () => [get('a', 'android:1', { run: 'r1' }), get('b', 'ios:2', { run: 'r2' }), get('c'), get('d', 'android:1', { run: 'r1' })];

describe('several apps (§27.2)', () => {
  it('one app: nothing on screen changes, whatever the host says', async () => {
    const list = [get('a', 'android:1', { run: 'r1' }), get('b', 'android:1', { run: 'r2' }), get('c')];
    await show(list, { persisted: { selectedId: 'a' } });
    const before = root.innerHTML;
    await emit(apps(PHONE));
    expect(root.innerHTML).toBe(before);
    await emit(apps(PHONE, TABLET)); // known, but silent so far
    expect(root.innerHTML).toBe(before);
    expect(text($('.run-divider'))).toMatch(/^App restarted/);
  });

  it('with two, a chip each: what tells them apart, how many requests, whether it runs', async () => {
    await show([...two(), get('e', 'macos:3')], { more: [apps(PHONE, TABLET, DRIVER)] });
    expect(chips().map((c) => c.getAttribute('aria-label'))).toEqual(['shop on Pixel 9, 2 requests, running', 'shop on iPad, 1 request, running', 'driver on macOS, 1 request, not running']);
    expect(chips().map((c) => [!!$('.dot.running', c), !!$('.dot.ended', c)])).toEqual([[true, false], [true, false], [false, true]]);
    await emit({ type: 'snapshot', exchanges: two(), rules: [], status });
    expect(chips().map(text)).toEqual(['Pixel 92', 'iPad1']); // the same app on both: its name says nothing
  });

  it('a pressed chip shows only its app, two show both; requests of no app come back with the last one', async () => {
    await show(two(), { more: [apps(PHONE, TABLET)] });
    await click(chips()[1]);
    expect([chips()[1].getAttribute('aria-pressed'), paths()]).toEqual(['true', ['/b']]);
    await click(chips()[0]);
    expect(paths()).toEqual(['/a', '/b', '/d']);
    await click(chips()[0]);
    await click(chips()[1]);
    expect(paths()).toEqual(['/a', '/b', '/c', '/d']);
    await click(chips()[0]);
    await click($$('.toolbar button').find((b) => /Clear (all )?filters/i.test(nameOf(b)))!);
    expect(paths()).toHaveLength(4);
  });

  it('more than four: the rest in a menu, but never a pressed one', async () => {
    const many = Array.from({ length: 6 }, (_, i): AppInfo => ({ app: `linux:${i}`, name: `app${i}`, device: 'Linux', place: `q${i}`, running: true }));
    await show(many.map((a) => get(a.name, a.app)), { more: [apps(...many)] });
    expect(chips().map((c) => text($('.app-chip-name', c)))).toEqual(['app0', 'app1', 'app2']);
    await click(button('3 more apps'));
    await click($$('[role=menuitem]').find((m) => text(m) === 'app4 on Linux (1)')!);
    expect([paths(), chips().map((c) => c.getAttribute('aria-pressed'))]).toEqual([['/app4'], ['false', 'false', 'false', 'true']]);
    expect(maybe('2 more apps')).toBeDefined();
  });

  it('what the list is filtered to always has its chip, also without requests', async () => {
    await show(two(), { more: [apps(PHONE, TABLET)] });
    await click(chips()[1]);
    await emit({ type: 'snapshot', exchanges: [get('a', 'android:1')], rules: [], status });
    expect(paths()).toEqual([]);
    expect(chips().map((c) => c.getAttribute('aria-label'))).toEqual(['shop on iPad, 0 requests, running']);
    await click(chips()[0]);
    expect([paths(), chips()]).toEqual([['/a'], []]);
  });

  it('restarts name their app, also for a screen reader; the row and the details say who asked', async () => {
    const list = [get('a', 'android:1', { run: 'r1' }), get('b', 'ios:2', { run: 'r2' }), get('c', 'android:9', { run: 'r3' }), get('d', 'ios:2', { run: 'r2' })];
    await show(list, { persisted: { selectedId: 'c' }, more: [apps({ ...PHONE, running: false }, { ...PHONE, app: 'android:9' }, TABLET)] });
    expect($$('.run-divider').map((d) => text(d).replace(/[\d:]+$/, '').trim())).toEqual(['shop on iPad started', 'shop on Pixel 9 restarted']);
    expect(text($('.sr-only', rows()[2]))).toMatch(/^shop on Pixel 9 restarted/);
    expect(text($('.fact-app'))).toBe('· app shop on Pixel 9');
    expect($('.c-path', rows()[1])!.title).toContain('App: shop on iPad');
    await click(button(/^Since last restart/));
    expect(paths()).toEqual(['/b', '/c', '/d']);
  });

  it('an app error names its own app; one that doesn\'t say, that of the requests it is linked to; else nothing', async () => {
    const error = (id: string, exchangeId?: string, app?: string): AppError => ({ id, at: 1, lastAt: 1, count: 1, sessionId: 's', source: 'flutter', message: id, frames: [], app,
      links: exchangeId ? [{ exchangeId, confidence: 'likely', evidence: [] }] : [] });
    await show(two(), { more: [apps(PHONE, TABLET), { type: 'appErrors', errors: [error('e1', 'b'), error('e2', 'gone'), error('e3', undefined, 'android:1'), error('e4', 'b', 'android:1')] }] });
    await click(button(/^App errors/));
    expect(Object.fromEntries($$('.app-error').map((e) => [text($('.err-title', e)), text($('.err-app', e))]))).toEqual({ e1: 'shop on iPad', e2: '', e3: 'shop on Pixel 9', e4: 'shop on Pixel 9' });
  });

  it('an opened file has no apps: no chips, no names, and the ones of the live list come back', async () => {
    await show(two(), { more: [apps(PHONE, TABLET)] });
    await emit({ type: 'openedTraffic', file: { id: 'f', name: 'a.har', kind: 'har', count: 2, skipped: 0, problems: [] }, exchanges: [get('open-f-0', 'android:1'), get('open-f-1', 'ios:2')] });
    await click(rows()[0]);
    expect([chips(), !!$('.detail'), $('.fact-app')]).toEqual([[], true, null]);
    await click(button(/^Back to live/));
    expect(chips()).toHaveLength(2);
  });

  it('names are text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    await show(two(), { persisted: { selectedId: 'a' }, more: [apps({ ...PHONE, name: evil }, { ...TABLET, device: evil })] });
    expect(root.querySelector('img')).toBeNull();
    expect(text($('.fact-app'))).toContain(evil);
  });
});

describe('the resilience check with several apps (§27.2, §27.3)', () => {
  const ENDPOINTS: HostMsg = { type: 'faultEndpoints', canRestart: false, endpoints: [
    { key: 'ka', method: 'GET', host: 'api.example.com', route: '/a', count: 1, app: 'android:1' }, { key: 'kb', method: 'GET', host: 'api.example.com', route: '/b', count: 1, app: 'ios:2' },
  ] };
  const RUN = (over: Partial<FaultRun> = {}): FaultRun => ({ state: 'running', restart: false, startedAt: 1, app: 'ios:2',
    endpoints: [{ key: 'kb', method: 'GET', host: 'api.example.com', route: '/b', cases: { 'error-500': { state: 'testing' } } }], ...over });
  const radios = () => $$('.check-apps label');
  const routes = () => $$('.check-list code').map(text);

  it('asks which app; the endpoints and the start follow the choice', async () => {
    await show(two(), { more: [apps(PHONE, TABLET, DRIVER)] });
    await click(button('Resilience check'));
    await emit(ENDPOINTS);
    expect(radios().map((r) => [text(r), r.querySelector('input')!.checked])).toEqual([['shop on Pixel 9', true], ['shop on iPad', false]]); // the last heard; driver doesn't run
    expect(routes()).toEqual(['/a']);
    await emit({ type: 'exchange', exchange: get('z', 'ios:2') }); // the other one is heard meanwhile: the choice made for the user stays
    expect([paths().length, radios()[0].querySelector('input')!.checked]).toEqual([5, true]);
    await click($('.check-list input')!);
    await click(radios()[1].querySelector('input')!);
    expect(routes()).toEqual(['/b']);
    expect(button(/^Start/).disabled).toBe(true); // what was chosen of the other app doesn't count
    await click($('.check-list input')!);
    await click(button(/^Start/));
    expect(sent('startFaultRun')).toMatchObject([{ endpoints: ['kb'], app: 'ios:2' }]);
  });

  it('one app that runs: no question, and the message is as it was', async () => {
    await show(two(), { more: [apps(PHONE, { ...TABLET, running: false })] });
    await click(button('Resilience check'));
    await emit(ENDPOINTS);
    expect([$('.check-apps'), routes()]).toEqual([null, ['/a', '/b']]);
    await click($('.check-list input')!);
    await click(button(/^Start/));
    expect(Object.keys(sent('startFaultRun')[0])).not.toContain('app');
  });

  it('the bar, the results and the report name the app; a check an agent started says so and can be stopped', async () => {
    await show(two(), { more: [apps(PHONE, TABLET), { type: 'faultRun', run: RUN({ by: 'agent' }) }] });
    expect(text($('.fault-bar strong'))).toBe('Resilience check started by an agent: shop on iPad is getting bad answers on purpose');
    await click(button('Stop check'));
    expect(sent('stopFaultRun')).toHaveLength(1);
    await click(button('Show results'));
    expect(text($('.check-sum'))).toBe('Running: 0 of 1 done · no app error · shop on iPad · started by an agent');
    await click(button('Copy report'));
    expect(copied[0]).toContain('App: `shop`');
    await emit({ type: 'faultRun', run: RUN({ state: 'stopped', by: 'agent' }) });
    expect(root.textContent).toContain('An agent\'s resilience check of shop on iPad stopped');
  });
});

// ---------------------------------------------------------------- §27.5

describe('gRPC-Web like any gRPC call (§27.5)', () => {
  const web = (over: Partial<Exchange> = {}) => ex({
    id: 'w', kind: 'grpc', method: 'POST', url: 'https://api.example.com/demo.Users/GetUser', grpc: { service: 'demo.Users', method: 'GetUser', status: 0, web: 'binary' },
    requestHeaders: { 'content-type': 'application/grpc-web+proto' }, responseHeaders: { 'content-type': 'application/grpc-web+proto' }, responseBody: undefined,
    frames: [{ dir: 'send', at: 1, kind: 'message', size: 4, base64: 'CgJ1MQ==' }, { dir: 'receive', at: 2, kind: 'message', size: 4, base64: 'CgJ1MQ==' }], ...over,
  } as Partial<Exchange>);

  it('script, rewrite, map remote, resend and edit are offered; the note says what else applies', async () => {
    await show([web()], { persisted: { selectedId: 'w' } });
    const items = await menuOf(0);
    for (const l of [/^Script for this/, /^Rewrite this/, /^Map this/, /^Resend$/, /^Edit and resend/, /^Break on this/, /^Mock this/]) {
      expect([String(l), items.find((i) => l.test(text(i)))?.disabled]).toEqual([String(l), false]);
    }
    expect(text($('.grpc-web-note'))).toMatch(/HTTP rules and CORS rules apply too/);
  });

  it('a message held at a breakpoint opens the gRPC editor, a request held as a whole the HTTP one', async () => {
    const held = { state: 'paused-request' as const, status: undefined, pausedAt: Date.now(), pauseDeadline: Date.now() + 60_000 };
    await show([web(held)], { persisted: { selectedId: 'w' } });
    expect($('.pause-editor')!.getAttribute('aria-label')).toBe('Edit paused request');
    await emit({ type: 'snapshot', exchanges: [web({ ...held, grpcPause: { kind: 'message', dir: 'send', index: 0, size: 4, base64: 'CgJ1MQ==' } })], rules: [], status });
    expect($('.pause-editor')!.getAttribute('aria-label')).toBe('Edit the held gRPC message');
  });
});
