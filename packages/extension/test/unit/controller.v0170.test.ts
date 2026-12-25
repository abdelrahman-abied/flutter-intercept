// CONTRACTS §25 in the controller: saving / opening / comparing (§25.3, §25.5), traffic issues (§25.4), one `removed` per
// flush and O(1) lookups (§25.6), validation of the new messages (§25.9).
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { analyzeTraffic } from '../../src/analysis/issues';
import type { AuthAnalysis } from '../../src/analysis/types';
import type { ContractService } from '../../src/contract/types';
import { BODY_CUT_WARNING, BODY_SAVE_CONFIRM, NO_PROJECT_FOR_PREVIEW, NOT_OPENABLE, PREVIEW_DIR } from '../../src/ui/bodyFiles';
import { InterceptController, type ControllerDeps, type ControllerHost } from '../../src/ui/controller';
import type { HostMsg, TrafficIssue } from '../../src/ui/protocol';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
const GONE = 'That exchange is no longer available.';

class FakeHost extends EventEmitter implements ControllerHost {
  running = true;
  port = 9100;
  store = new Map<string, Exchange>();
  rules: Rule[] = [];
  resumed: unknown[] = [];
  listed = 0; // getExchanges() calls: each one copies the whole store
  max = Infinity;
  getExchanges() {
    this.listed++;
    return [...this.store.values()].map((e) => ({ ...e }));
  }
  getExchange(id: string) {
    const e = this.store.get(id);
    return e && { ...e };
  }
  hasExchange(id: string) {
    return this.store.has(id);
  }
  getRules() {
    return this.rules;
  }
  setRules(r: Rule[]) {
    this.rules = r;
  }
  clear() {
    for (const [id, e] of this.store) if (e.state !== 'pending') this.store.delete(id);
  }
  resume(id: string, edit?: unknown) {
    this.resumed.push([id, edit]);
  }
  abort() {}
  async send() {
    return { id: 'sent' };
  }
  /** As the proxy's store: the new state first, then the ids evicted to make room. */
  push(e: Exchange) {
    this.store.set(e.id, e);
    this.emit('exchange', { ...e });
    const removed: string[] = [];
    for (const [id, x] of this.store) {
      if (this.store.size <= this.max) break;
      if (x.state === 'pending') continue;
      this.store.delete(id);
      removed.push(id);
    }
    if (removed.length) this.emit('removed', removed);
  }
  evict(...ids: string[]) {
    for (const id of ids) this.store.delete(id);
    this.emit('removed', ids);
  }
}

const ex = (id: string, over: Partial<Exchange> = {}): Exchange => ({
  id,
  startedAt: 1000,
  durationMs: 20,
  method: 'GET',
  url: `https://api.example.com/v1/items/${id}`,
  requestHeaders: {},
  state: 'completed',
  status: 200,
  responseHeaders: { 'content-type': 'application/json' },
  responseBody: { text: '{}', encoding: 'utf8' },
  ...over,
});

const controllers: InterceptController[] = [];
function setup(deps: Partial<ControllerDeps> = {}) {
  const host = new FakeHost();
  const c = new InterceptController({ host, saveRules: () => undefined, getEnabled: () => true, setEnabled: async () => undefined, throttleMs: 50, ...deps });
  controllers.push(c);
  const got: HostMsg[] = [];
  const view = (m: HostMsg) => got.push(m);
  c.attach(view);
  const replies: HostMsg[] = [];
  return { host, c, got, view, replies, ask: (m: unknown) => c.handle(m, (r) => replies.push(r)) };
}
const short = (msgs: HostMsg[]) =>
  msgs.map((m) => (m.type === 'exchange' ? `${m.exchange.id}:${m.exchange.state}` : m.type === 'removed' ? `-${m.ids.join()}` : m.type === 'contract' ? `contract ${m.results.map((r) => r.id).join()}` : m.type));
const errors = (msgs: HostMsg[]) => msgs.flatMap((m) => (m.type === 'error' ? [m.message] : []));

const tmpDirs: string[] = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fi-c17-')));
  tmpDirs.push(d);
  return d;
};
afterEach(() => {
  controllers.splice(0).forEach((c) => c.dispose());
  vi.useRealTimers();
});
afterAll(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('evictions are coalesced (§25.6)', () => {
  beforeEach(() => void vi.useFakeTimers());

  it('a full store: at most 260 messages for 200 requests', () => {
    const { host, got } = setup();
    host.max = 100;
    for (let i = 0; i < 100; i++) host.push(ex(`old${i}`));
    vi.advanceTimersByTime(100);
    got.length = 0;
    for (let i = 0; i < 200; i++) {
      host.push(ex(`n${i}`, { state: 'pending', status: undefined }));
      vi.advanceTimersByTime(5);
      host.push(ex(`n${i}`));
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(100);
    expect(got.length).toBeLessThanOrEqual(260);
    // and the panel ends up with exactly the store's exchanges
    const shown = new Set(Array.from({ length: 100 }, (_, i) => `old${i}`));
    for (const m of got) {
      if (m.type === 'exchange') shown.add(m.exchange.id);
      if (m.type === 'removed') m.ids.forEach((id) => shown.delete(id));
    }
    expect([...shown].sort()).toEqual([...host.store.keys()].sort());
  });

  it('sends removed ids once, after the exchanges of the same flush', () => {
    const { host, got } = setup();
    host.store.set('a', ex('a')).set('b', ex('b'));
    host.evict('a');
    host.push(ex('c', { state: 'pending' }));
    host.evict('b');
    host.push(ex('d'));
    expect(got).toEqual([]); // nothing at once
    vi.advanceTimersByTime(60);
    expect(short(got)).toEqual(['c:pending', 'd:completed', '-a,b']);
    vi.advanceTimersByTime(500);
    expect(got).toHaveLength(3);
  });

  it('an id that is both pending and removed is only sent as removed, also when an update comes late', () => {
    const { host, got } = setup();
    host.push(ex('a'));
    host.evict('a');
    host.emit('exchange', ex('a', { status: 500 }));
    host.push(ex('b'));
    vi.advanceTimersByTime(60);
    expect(short(got)).toEqual(['b:completed', '-a']);
  });

  it('a held update of an open stream does not delay removals, and the stream keeps its pace', () => {
    const { host, got } = setup({ streamUpdateMs: 500 });
    const ws = () => host.push(ex('ws', { kind: 'websocket', state: 'pending', status: 101 }));
    ws();
    vi.advanceTimersByTime(60);
    ws();
    vi.advanceTimersByTime(60); // held until 500 ms
    host.store.set('a', ex('a'));
    host.evict('a');
    vi.advanceTimersByTime(60);
    expect(short(got)).toEqual(['ws:pending', '-a']);
    vi.advanceTimersByTime(500);
    expect(short(got)).toEqual(['ws:pending', '-a', 'ws:pending']);
  });

  it('the paused count and the contract results of evicted exchanges follow at once', async () => {
    const check = vi.fn(async (e: Exchange) => ({ exchangeId: e.id, checked: true, via: 'auto' as const, violations: [] }));
    const forgotten: string[][] = [];
    const { host, c, got } = setup({
      contract: { check, onDidChangeModels: () => ({ dispose: () => undefined }) } as unknown as ContractService,
      contractDebounceMs: 0,
      onContractRemoved: (ids) => forgotten.push(ids),
      throttleMs: 200,
    });
    const counts: number[] = [];
    c.onPausedCount((n) => counts.push(n));
    host.push(ex('p', { state: 'paused-request' }));
    host.push(ex('a'));
    host.push(ex('b'));
    await vi.advanceTimersByTimeAsync(100);
    expect(c.contractResult('a')).toBeDefined();
    host.evict('a', 'p');
    expect(counts).toEqual([1, 0]);
    expect(forgotten).toEqual([['a']]);
    expect(c.contractResult('a')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(short(got)).toEqual(['b:completed', 'contract b', '-a,p']); // no result for an exchange that is gone
  });

  it('select and ready send what is waiting first; clear and a proxy restart make it moot', async () => {
    const { host, c, got, replies, ask } = setup();
    host.store.set('a', ex('a')).set('b', ex('b')).set('d', ex('d'));
    host.evict('a');
    c.select('b');
    expect(short(got)).toEqual(['-a', 'select']);
    host.evict('b');
    await ask({ type: 'ready' });
    expect(short(got)).toEqual(['-a', 'select', '-b']);
    expect(replies[0]).toMatchObject({ type: 'snapshot', exchanges: [{ id: 'd' }] });
    got.length = 0;
    host.evict('d');
    c.clear();
    host.emit('state', true);
    host.emit('removed', ['x']);
    host.emit('state', true);
    vi.advanceTimersByTime(500);
    expect(short(got)).toEqual(['cleared', 'snapshot', 'snapshot', 'snapshot']);
  });
});

describe('one exchange is looked up without copying the store (§25.6)', () => {
  const deps: Partial<ControllerDeps> = {
    copyToClipboard: async () => undefined,
    openSource: async () => undefined,
    saveBytes: async (n) => `/x/${n}`,
    openTextDiff: async () => undefined,
  };
  it.each([
    ['resume', { type: 'resume', id: 'a' }],
    ['createRuleFromExchange', { type: 'createRuleFromExchange', id: 'a', action: 'mock' }],
    ['send', { type: 'send', request: { method: 'GET', url: 'https://api.example.com/' }, resentFrom: 'a' }],
    ['copySnippet', { type: 'copySnippet', id: 'a', format: 'curl' }],
    ['mutateField', { type: 'mutateField', id: 'a', path: '$.x', op: 'null' }],
    ['saveBody', { type: 'saveBody', id: 'a', side: 'response' }],
    ['compareExchanges', { type: 'compareExchanges', a: 'a', b: 'b' }],
  ])('%s', async (_t, msg) => {
    const { host, ask, replies } = setup(deps);
    host.store.set('a', ex('a')).set('b', ex('b'));
    await ask(msg);
    expect(errors(replies)).toEqual([]);
    expect(host.listed).toBe(0);
  });

  it('a host without getExchange still works', async () => {
    const { host, ask, replies } = setup(deps);
    host.store.set('a', ex('a'));
    Object.assign(host, { getExchange: undefined, hasExchange: undefined });
    await ask({ type: 'saveBody', id: 'a', side: 'response' });
    await ask({ type: 'saveBody', id: 'nope', side: 'response' });
    expect(replies).toEqual([{ type: 'bodySaved', name: 'a.json' }, { type: 'error', message: GONE }]);
  });
});

describe('traffic issues (§25.4)', () => {
  beforeEach(() => void vi.useFakeTimers());
  const issue = (id: string, count = 3): TrafficIssue => ({ id, kind: 'duplicate', method: 'GET', host: 'h', route: '/x', count, ids: ['a'], windowMs: 1, extraMs: 1, extraBytes: 1 });
  const issuesOf = (msgs: HostMsg[]) => msgs.flatMap((m) => (m.type === 'trafficIssues' ? [m.issues.map((i) => i.id).join()] : []));

  it('runs once per debounce and is broadcast only when the result changed', () => {
    let now = [issue('one')];
    const analyze = vi.fn(() => now);
    const { host, got } = setup({ analyzeTraffic: analyze });
    for (let i = 0; i < 20; i++) host.push(ex(`e${i}`));
    vi.advanceTimersByTime(900);
    expect(analyze).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(issuesOf(got)).toEqual(['one']);
    host.push(ex('more'));
    vi.advanceTimersByTime(1100);
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(issuesOf(got)).toEqual(['one']);
    now = [];
    host.evict('more');
    vi.advanceTimersByTime(1100);
    expect(issuesOf(got)).toEqual(['one', '']);
  });

  it('a new view gets the current ones, the others only a change', async () => {
    let now = [issue('one')];
    const { host, c, got } = setup({ analyzeTraffic: () => now });
    host.push(ex('a'));
    vi.advanceTimersByTime(1100);
    const second: HostMsg[] = [];
    const post = (m: HostMsg) => second.push(m);
    c.attach(post);
    await c.handle({ type: 'ready' }, post);
    expect(issuesOf(second)).toEqual(['one']);
    expect(issuesOf(got)).toEqual(['one']);
    now = [issue('two')];
    await c.handle({ type: 'ready' }, post); // changed, and no timer has run yet
    expect(issuesOf(second)).toEqual(['one', 'two']);
    expect(issuesOf(got)).toEqual(['one', 'two']);
    vi.advanceTimersByTime(5000);
    expect(issuesOf(got)).toEqual(['one', 'two']);
  });

  it('Clear and a proxy restart reset them; without an analyzer nothing is sent', async () => {
    const { host, c, got } = setup({ analyzeTraffic: (list) => (list.length ? [issue('one')] : []) });
    host.push(ex('a'));
    vi.advanceTimersByTime(1100);
    c.clear();
    expect(issuesOf(got)).toEqual(['one', '']);
    host.push(ex('b'));
    vi.advanceTimersByTime(1100);
    host.store.clear();
    host.emit('state', true);
    expect(issuesOf(got)).toEqual(['one', '', 'one', '']);
    const plain = setup();
    plain.host.push(ex('a'));
    await plain.ask({ type: 'ready' });
    vi.advanceTimersByTime(1100);
    expect(issuesOf([...plain.got, ...plain.replies])).toEqual([]);
    expect(plain.c.trafficIssues()).toEqual([]);
  });

  it('a failing analysis is logged and shows nothing; auth flows still work', () => {
    const logs: string[] = [];
    const { host, got } = setup({
      analyzeTraffic: () => {
        throw new Error('boom');
      },
      analyzeAuth: () => ({ flows: [{ steps: [] }] }) as never,
      log: (m) => logs.push(m),
    });
    host.push(ex('a'));
    vi.advanceTimersByTime(1100);
    expect(logs).toEqual(['traffic analysis failed: boom']);
    expect(got.map((m) => m.type)).toEqual(['exchange', 'authFlows']);
  });

  it('with the real analysis: identical requests that are still open show up', () => {
    const { host, c, got } = setup({ analyzeTraffic });
    for (const id of ['a', 'b']) host.push(ex(id, { url: 'https://api.example.com/v1/me?k=1', state: 'pending', status: undefined, durationMs: undefined }));
    vi.advanceTimersByTime(1100);
    const sent = got.flatMap((m) => (m.type === 'trafficIssues' ? m.issues : []));
    expect(sent).toMatchObject([{ kind: 'duplicate', method: 'GET', route: '/v1/me', count: 2, ids: ['a', 'b'] }]);
    expect(c.trafficIssues()).toEqual(sent);
  });
});

describe('saveBody / openBody (§25.3)', () => {
  const image = (over: Partial<Exchange> = {}) =>
    ex('a', { url: 'https://api.example.com/avatar?sig=s3cret', responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: PNG.toString('base64'), encoding: 'base64' }, ...over });

  it('saves the decoded bytes and answers with the base name only; cancelled = no answer', async () => {
    const saved: [string, Buffer][] = [];
    let to: string | undefined = path.join(path.sep, 'home', 'me', 'pic.png');
    const { host, ask, got, replies } = setup({ saveBytes: async (n, b) => (saved.push([n, Buffer.from(b)]), to) });
    host.store.set('a', image());
    await ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(saved).toEqual([['avatar.png', PNG]]);
    expect(replies).toEqual([{ type: 'bodySaved', name: 'pic.png' }]);
    to = undefined;
    await ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(replies).toHaveLength(1);
    expect(got).toEqual([]);
  });

  it('a cut body is only saved after the user was told', async () => {
    const saved: string[] = [];
    const asked: string[] = [];
    let yes = false;
    const deps: Partial<ControllerDeps> = { saveBytes: async (n) => (saved.push(n), `/x/${n}`), confirmWarning: async (m, b) => (asked.push(`${m}|${b}`), yes) };
    const { host, ask, replies } = setup(deps);
    host.store.set('a', image({ responseBody: { text: PNG.toString('base64'), encoding: 'base64', truncated: true } }));
    await ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect([asked, saved, replies]).toEqual([[`${BODY_CUT_WARNING}|${BODY_SAVE_CONFIRM}`], [], []]);
    yes = true;
    await ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(saved).toEqual(['avatar.png']);
    const mute = setup({ ...deps, confirmWarning: undefined });
    mute.host.store.set('a', host.store.get('a')!);
    await mute.ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(errors(mute.replies)[0]).toMatch(/^Not saved: .*cut/);
    expect(saved).toHaveLength(1);
  });

  it('opens an image from the preview folder; Clear and dispose empty it', async () => {
    const root = tmp();
    const opened: [string, string][] = [];
    const { host, c, ask, replies } = setup({ projectRoot: () => root, openPreview: async (f, t) => void opened.push([f, t]) });
    host.store.set('a', image());
    await ask({ type: 'openBody', id: 'a', side: 'response' });
    expect(replies).toEqual([]);
    expect(opened).toEqual([[expect.stringMatching(/avatar-fi[0-9a-f]{16}\.png$/), 'png']]);
    expect(path.dirname(opened[0][0])).toBe(path.join(root, PREVIEW_DIR));
    expect(fs.readFileSync(opened[0][0])).toEqual(PNG);
    c.clear();
    expect(fs.existsSync(opened[0][0])).toBe(false);
    host.store.set('a', image());
    await ask({ type: 'openBody', id: 'a', side: 'response' });
    c.dispose();
    expect(fs.readdirSync(path.join(root, PREVIEW_DIR))).toEqual(['.gitignore']);
  });

  it('refuses what only claims to be an image, a cut body, an evicted exchange and a missing part', async () => {
    const root = tmp();
    const openPreview = vi.fn(async () => undefined);
    const { host, ask, replies } = setup({ projectRoot: () => root, openPreview });
    host.store.set('html', image({ id: 'html', responseBody: { text: '<script>alert(1)</script>', encoding: 'utf8' } }));
    host.store.set('svg', image({ id: 'svg', responseHeaders: { 'content-type': 'image/svg+xml' }, responseBody: { text: '<svg/>', encoding: 'utf8' } }));
    host.store.set('cut', image({ id: 'cut', responseBody: { text: PNG.toString('base64'), encoding: 'base64', truncated: true } }));
    host.store.set('a', image());
    for (const id of ['html', 'svg', 'cut', 'evicted']) await ask({ type: 'openBody', id, side: 'response' });
    await ask({ type: 'openBody', id: 'a', side: 'response', part: 3 });
    await ask({ type: 'openBody', id: 'a', side: 'request' });
    expect(errors(replies)).toEqual([NOT_OPENABLE, NOT_OPENABLE, expect.stringContaining('cut'), GONE, "This response's body has no part 4.", 'This request has no body.']);
    expect(openPreview).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, PREVIEW_DIR))).toBe(false);
  });

  // REVIEW-17 #11
  it('one save dialog at a time, and not endless viewers', async () => {
    const root = tmp();
    let finish = (): void => undefined;
    const saveBytes = vi.fn(async (): Promise<string | undefined> => undefined);
    const openPreview = vi.fn(async () => undefined);
    const { host, c } = setup({ projectRoot: () => root, saveBytes, openPreview });
    host.store.set('a', image());
    const target = { id: 'a', side: 'response' } as const;
    saveBytes.mockImplementationOnce(() => new Promise((r) => (finish = () => r(undefined))));
    const first = c.saveBody(target);
    await expect(c.saveBody(target)).rejects.toThrow('already being saved');
    finish();
    await first;
    await c.saveBody(target);
    expect(saveBytes).toHaveBeenCalledTimes(2);
    const opened = await Promise.allSettled(Array.from({ length: 10 }, () => c.openBody(target)));
    expect(opened.filter((r) => r.status === 'fulfilled')).toHaveLength(6);
    expect(openPreview).toHaveBeenCalledTimes(6);
  });

  it('without a project folder only saving works; without the deps both are readable errors', async () => {
    const s = setup({ projectRoot: () => undefined, openPreview: async () => undefined, saveBytes: async (n) => `/x/${n}` });
    s.host.store.set('a', image());
    await s.ask({ type: 'openBody', id: 'a', side: 'response' });
    await s.ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(s.replies).toEqual([{ type: 'error', message: NO_PROJECT_FOR_PREVIEW }, { type: 'bodySaved', name: 'avatar.png' }]);
    const none = setup();
    none.host.store.set('a', image());
    await none.ask({ type: 'openBody', id: 'a', side: 'response' });
    await none.ask({ type: 'saveBody', id: 'a', side: 'response' });
    expect(errors(none.replies)).toEqual(['Opening a body is not available here.', 'Saving a body is not available here.']);
  });
});

describe('compareExchanges (§25.5)', () => {
  const JWT = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(40)}.${'b'.repeat(43)}`;

  it('opens the redacted texts; titles and names hold no query and no secret', async () => {
    const calls: { title: string; left: { name: string; content: string }; right: { name: string; content: string } }[] = [];
    const { host, ask, replies } = setup({ openTextDiff: async (title, left, right) => void calls.push({ title, left, right }) });
    host.store.set('a', ex('a', { url: 'https://user:pw@api.example.com/v1/me?token=s3cret-1#frag', requestHeaders: { authorization: 'Bearer one-secret' } }));
    host.store.set('b', ex('b', { url: `https://api.example.com/reset/${JWT}\u202e?x=1`, requestHeaders: { authorization: 'Bearer two-secret' }, method: 'get' }));
    await ask({ type: 'compareExchanges', a: 'a', b: 'b' });
    expect(replies).toEqual([]);
    expect(calls).toHaveLength(1);
    const [{ title, left, right }] = calls;
    expect(title).toBe('GET /v1/me ↔ GET /reset/[redacted]');
    expect(left.name).toBe('GET /v1/me (1).txt');
    expect(right.name).toBe('GET /reset/[redacted] (2).txt');
    expect(left.content).toContain('https://');
    for (const secret of ['s3cret', 'user:pw', 'one-secret', 'two-secret', JWT]) expect(JSON.stringify(calls)).not.toContain(secret);
  });

  it('long paths and odd methods stay short', async () => {
    const titles: string[] = [];
    const { host, ask } = setup({ openTextDiff: async (t) => void titles.push(t) });
    host.store.set('a', ex('a', { url: `https://h.test/${'long/'.repeat(1000)}`, method: 'X\nY' }));
    host.store.set('b', ex('b', { url: 'nonsense' }));
    await ask({ type: 'compareExchanges', a: 'a', b: 'b' });
    expect(titles[0]).toMatch(/^HTTP \/long\/.*… ↔ GET nonsense$/);
    expect(titles[0].length).toBeLessThan(250);
  });

  it('an evicted exchange or a missing dep is a readable error', async () => {
    const { host, ask, replies } = setup();
    host.store.set('a', ex('a')).set('b', ex('b'));
    await ask({ type: 'compareExchanges', a: 'a', b: 'b' });
    await ask({ type: 'compareExchanges', a: 'a', b: 'gone' });
    expect(errors(replies)).toEqual(['Comparing requests is not available here.', GONE]);
  });
});

describe('the new messages are untrusted (§25.9)', () => {
  const body = { id: 'a', side: 'response' };
  it.each([
    ['saveBody', { side: 'response' }, /id must be an exchange id/],
    ['saveBody', { ...body, id: '' }, /id must be/],
    ['saveBody', { ...body, id: 7 }, /id must be/],
    ['saveBody', { ...body, id: 'x'.repeat(201) }, /id must be/],
    ['saveBody', { id: 'a' }, /side must be/],
    ['openBody', { ...body, side: 'both' }, /side must be/],
    ['openBody', { ...body, side: '__proto__' }, /side must be/],
    ['openBody', { ...body, part: -1 }, /part must be an integer 0–999/],
    ['openBody', { ...body, part: 1000 }, /part must be/],
    ['openBody', { ...body, part: 1.5 }, /part must be/],
    ['openBody', { ...body, part: '1' }, /part must be/],
    ['openBody', { ...body, part: null }, /part must be/],
    ['saveBody', { ...body, name: '../../x' }, /unknown field "name"/],
    ['compareExchanges', { a: 'a' }, /b must be an exchange id/],
    ['compareExchanges', { a: ['a'], b: 'b' }, /a must be/],
    ['compareExchanges', { a: 'a', b: 'a' }, /two different/],
    ['compareExchanges', { a: 'a', b: 'b', c: 1 }, /unknown field "c"/],
  ])('%s %j', async (type, rest, message) => {
    const used = vi.fn(async () => undefined);
    const { host, ask, replies } = setup({ saveBytes: used, openPreview: used, openTextDiff: used, projectRoot: () => undefined });
    host.store.set('a', ex('a')).set('b', ex('b'));
    await ask({ type, ...rest });
    expect(errors(replies)).toEqual([expect.stringMatching(message)]);
    expect(replies).toHaveLength(1);
    expect(used).not.toHaveBeenCalled();
  });
});

describe('auth flows with two panels open (§12.3)', () => {
  it('a panel that opens does not swallow a change for the other one', async () => {
    let flows: AuthAnalysis['flows'] = [];
    const { c, host, got } = setup({ analyzeAuth: () => ({ flows }) });
    await c.handle({ type: 'ready' }, () => undefined);
    got.length = 0;
    flows = [{ steps: [{ exchangeId: 'a', role: 'unauthorized' }] }] as AuthAnalysis['flows'];
    host.push(ex('a'));
    const second: HostMsg[] = [];
    const view = (m: HostMsg) => second.push(m);
    c.attach(view);
    await c.handle({ type: 'ready' }, view); // before the debounce ran
    const seen = (msgs: HostMsg[]) => msgs.filter((m) => m.type === 'authFlows' && m.flows.length === 1).length;
    expect([seen(got), seen(second)]).toEqual([1, 1]);
  });
});
