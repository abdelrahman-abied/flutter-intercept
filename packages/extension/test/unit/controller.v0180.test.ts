// CONTRACTS §26 (v0.18.0) in the shared controller: bodies on demand, the body search, what a panel gets when it
// attaches, app errors and WebSocket messages. Opened files: controller.files.test.ts; the check: controller.check.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exchange, Rule } from '@flutter-intercept/proxy';
import { toFileRule } from '../../src/rules/file';
import { listedBody, SEARCH_UPDATE_MS, UI_MAX_BODY_BYTES } from '../../src/ui/bodies';
import type { HostMsg } from '../../src/ui/protocol';
import { validateRule } from '../../src/ui/validate';
import { TIME_SCALE } from './timing';
import { cleanUp, ex, harFile, of, problems, setup, text, thrown } from './v0180.fakes';

afterEach(cleanUp);
const long = (n = UI_MAX_BODY_BYTES + 1) => 'x'.repeat(n);

describe('bodies the panel gets (§26.10)', () => {
  it('leaves a body over 2 KB out, with its size and first characters', () => {
    const body = `{"a":"${long(3000)}"}`;
    expect(listedBody(text(body))).toEqual({ text: '', encoding: 'utf8', omitted: true, bytes: 3008, head: body.slice(0, 64) });
    expect(listedBody(text(body, { truncated: true }))).toMatchObject({ omitted: true, truncated: true, bytes: 3008 });
    for (const small of [text(''), text(long(UI_MAX_BODY_BYTES))]) expect(listedBody(small)).toBe(small);
    expect(listedBody(text(long())).omitted).toBe(true);
  });

  it('counts bytes, not characters: UTF-8 and base64', () => {
    const arabic = 'م'.repeat(1025); // 2050 bytes
    expect(listedBody(text(arabic))).toMatchObject({ omitted: true, bytes: 2050 });
    const bin = (n: number) => ({ text: Buffer.alloc(n, 7).toString('base64'), encoding: 'base64' as const });
    expect(listedBody(bin(2048)).omitted).toBeUndefined(); // 2732 characters
    expect(listedBody(bin(2049))).toEqual({ text: '', encoding: 'base64', omitted: true, bytes: 2049 }); // no head: it isn't text
  });

  it('is used in the snapshot and in every update; the host keeps the whole body', async () => {
    const { host, ask, got, c } = setup();
    host.push(ex('a', { requestBody: text(long()), responseBody: text(`[${long(5000)}]`) }));
    c.flush();
    await ask({ type: 'ready' });
    for (const e of [of(got, 'exchange')[0].exchange, of(got, 'snapshot')[0].exchanges[0]]) {
      expect(e.requestBody).toMatchObject({ text: '', omitted: true, bytes: 2049 });
      expect(e.responseBody).toMatchObject({ text: '', omitted: true, bytes: 5002 });
    }
    expect(host.store.get('a')?.responseBody?.text).toHaveLength(5002);
  });

  it('a paused request keeps its bodies: they are edited in the panel', async () => {
    const { host, ask, got } = setup();
    host.push(ex('p', { state: 'paused-request', requestBody: text(long()), responseBody: undefined }));
    host.push(ex('q', { state: 'paused-response', responseBody: text(long()) }));
    await ask({ type: 'ready' });
    const [p, q] = of(got, 'snapshot')[0].exchanges;
    expect(p.requestBody?.text).toHaveLength(2049);
    expect(q.responseBody?.text).toHaveLength(2049);
  });

  it('getBodies answers with the whole bodies, only to the panel that asked', async () => {
    const { host, ask, got, c } = setup();
    const other: HostMsg[] = [];
    c.attach((m) => other.push(m));
    const a = ex('a', { requestBody: text(long()), responseBody: { text: Buffer.alloc(9000, 1).toString('base64'), encoding: 'base64' } });
    host.push(a);
    host.push(ex('none', { responseBody: undefined }));
    await ask({ type: 'getBodies', id: 'a' });
    await ask({ type: 'getBodies', id: 'none' });
    await ask({ type: 'getBodies', id: 'gone' });
    expect(of(got, 'bodies')).toEqual([
      { type: 'bodies', id: 'a', request: a.requestBody, response: a.responseBody },
      { type: 'bodies', id: 'none' },
      { type: 'bodies', id: 'gone', gone: true },
    ]);
    expect(of(other, 'bodies')).toEqual([]);
    for (const id of [undefined, 5, '', 'x'.repeat(300), {}]) await ask({ type: 'getBodies', id });
    expect(problems(got)).toHaveLength(5);
  });

  it('"Mock this" and a changed field use the whole body, although the panel never had it', async () => {
    const { host, ask, got } = setup();
    const body = JSON.stringify({ name: 'A', pad: long(4000) });
    host.push(ex('a', { responseBody: text(body) }));
    await ask({ type: 'createRuleFromExchange', id: 'a', action: 'mock' });
    expect(problems(got)).toEqual([]);
    const action = host.rules[0].action as Extract<Rule['action'], { kind: 'mock' }>;
    expect(JSON.parse(action.body).pad).toHaveLength(4000);
  });
});

describe('searchBodies (§26.10)', () => {
  const answers = (got: HostMsg[]) => of(got, 'bodyMatches').map((m) => [m.seq, [...m.ids].sort()]);

  it('finds text in either body, in any case, and says so when there is none', async () => {
    const { host, ask, got } = setup();
    host.push(ex('req', { requestBody: text(`${long()} Needle`) }));
    host.push(ex('res', { responseBody: text('{"a":"NEEDLE"}') }));
    host.push(ex('no'));
    host.push(ex('bin', { responseBody: { text: Buffer.from('needle').toString('base64'), encoding: 'base64' } }));
    await ask({ type: 'searchBodies', seq: 1, text: 'needle' });
    await vi.waitFor(() => expect(answers(got)).toEqual([[1, ['req', 'res']]]));
    await ask({ type: 'searchBodies', seq: 2, text: 'nothing like it' });
    await vi.waitFor(() => expect(answers(got)[1]).toEqual([2, []])); // the panel waits for an answer
  });

  it('looks at new and changed requests as they arrive, and says only what changed', async () => {
    const { host, ask, got } = setup();
    host.push(ex('a', { responseBody: text('needle') }));
    await ask({ type: 'searchBodies', seq: 1, text: 'needle' });
    await vi.waitFor(() => expect(answers(got)).toHaveLength(1));
    host.push(ex('b', { state: 'pending', responseBody: undefined }));
    await new Promise((r) => setTimeout(r, SEARCH_UPDATE_MS + 60));
    expect(answers(got)).toHaveLength(1); // nothing new to tell
    host.push(ex('b', { responseBody: text('a needle too') }));
    await vi.waitFor(() => expect(answers(got).at(-1)).toEqual([1, ['a', 'b']]), { timeout: 3000 });
    host.evict('a');
    host.push(ex('d', { responseBody: text('needle') }));
    await vi.waitFor(() => expect(answers(got).at(-1)).toEqual([1, ['b', 'd']]), { timeout: 3000 });
  });

  it('a newer search ends the last one, an empty text ends it without a new one, a late older one is ignored', async () => {
    const { host, ask, got } = setup();
    for (let i = 0; i < 50; i++) host.push(ex(`e${i}`, { responseBody: text(`needle ${i}`) }));
    void ask({ type: 'searchBodies', seq: 1, text: 'needle' });
    void ask({ type: 'searchBodies', seq: 3, text: 'needle 4' });
    void ask({ type: 'searchBodies', seq: 2, text: 'needle 5' });
    await vi.waitFor(() => expect(answers(got)).toHaveLength(1));
    expect(answers(got)[0][0]).toBe(3);
    await ask({ type: 'searchBodies', seq: 4, text: '' });
    host.push(ex('new', { responseBody: text('needle 4') }));
    await new Promise((r) => setTimeout(r, SEARCH_UPDATE_MS + 100));
    expect(answers(got)).toHaveLength(1);
  });

  it('a panel that is gone is not searched for any more', async () => {
    const { host, ask, got, detach } = setup();
    host.push(ex('a', { responseBody: text('needle') }));
    await ask({ type: 'searchBodies', seq: 1, text: 'needle' });
    detach();
    await new Promise((r) => setTimeout(r, 60));
    expect(answers(got)).toEqual([]);
  });

  it('works in slices: 60 MB of bodies never hold the thread for long', async () => {
    const { host, ask, got } = setup();
    for (let i = 0; i < 600; i++) host.store.set(`e${i}`, ex(`e${i}`, { responseBody: text(`${i}${'aB'.repeat(50_000)}`) }));
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 1);
    try {
      await ask({ type: 'searchBodies', seq: 1, text: '599ab' });
      last = performance.now();
      await vi.waitFor(() => expect(answers(got)).toEqual([[1, ['e599']]]), { timeout: 20_000, interval: 5 });
    } finally {
      clearInterval(beat);
    }
    expect(longest).toBeLessThan(50 * TIME_SCALE); // CONTRACTS §26.10
  });

  it('refuses what is not a search', async () => {
    const { ask, got } = setup();
    for (const m of [{ seq: -1, text: 'a' }, { seq: 1.5, text: 'a' }, { seq: '1', text: 'a' }, { seq: 1 }, { seq: 1, text: 5 }, { seq: 1, text: 'a'.repeat(1001) }, { seq: 1, text: 'a', re: true }]) {
      await ask({ type: 'searchBodies', ...m });
    }
    expect(problems(got)).toHaveLength(7);
  });
});

describe('what a panel gets when it attaches', () => {
  it('in this order: snapshot, appErrors, contract, authFlows, trafficIssues, faultRun, openedTraffic, recordings', async () => {
    const list = vi.fn(async () => []);
    const { host, ask, got, c, errors } = setup(
      { recordings: { list } as never, chooseTrafficFile: async () => harFile(3), analyzeAuth: () => ({ flows: [] }), analyzeTraffic: () => [] },
      { errors: true },
    );
    host.push(ex('a', { responseBody: text('{"name":null}') }));
    errors.sessionStarted('s');
    errors.console('s', thrown('boom'));
    await vi.waitFor(() => expect(errors.errors()).toHaveLength(1), { timeout: 3000 });
    await c.openTrafficFile();
    c.contractResults.set('a', { exchangeId: 'a', model: 'User', status: 'ok', violations: [] } as never);
    c.flush();
    await new Promise((r) => setTimeout(r, 300)); // app errors come together at most every 250 ms
    got.length = 0;
    await ask({ type: 'ready' });
    expect(got.map((m) => m.type)).toEqual(['snapshot', 'appErrors', 'contract', 'authFlows', 'trafficIssues', 'faultRun', 'openedTraffic', 'recordings']);
    expect(of(got, 'appErrors')[0].errors.map((e) => e.message)).toEqual(['boom']);
    expect(of(got, 'faultRun')[0]).toEqual({ type: 'faultRun' });
    expect(of(got, 'openedTraffic')[0].exchanges).toHaveLength(3);
  });

  it('says "no errors" too: a panel that was connected before may still show some', async () => {
    const { ask, got } = setup({}, { errors: true });
    await ask({ type: 'ready' });
    expect(got.map((m) => m.type).slice(0, 2)).toEqual(['snapshot', 'appErrors']);
    expect(of(got, 'appErrors')[0].errors).toEqual([]);
  });

  it('without app errors (an older host) neither they nor the check are mentioned', async () => {
    const { ask, got } = setup();
    await ask({ type: 'ready' });
    expect(got.filter((m) => m.type === 'appErrors' || m.type === 'faultRun')).toEqual([]);
    await ask({ type: 'getFaultEndpoints' });
    expect(problems(got)).toEqual(['The resilience check is not available here.']);
  });
});

describe('app errors (§26.4)', () => {
  const withError = async (deps = {}) => {
    const s = setup(deps, { errors: true });
    s.host.push(ex('a', { responseBody: text('{"name":null}') }));
    s.errors.sessionStarted('s');
    s.errors.console('s', thrown('boom'));
    await vi.waitFor(() => expect(of(s.got, 'appErrors').at(-1)?.errors).toHaveLength(1), { timeout: 3000 });
    return { ...s, error: s.errors.errors()[0] };
  };

  it('come on change, and "Clear traffic" clears them', async () => {
    const { ask, got, errors, error } = await withError();
    expect(error).toMatchObject({ message: 'boom', source: 'unhandled', sessionId: 's' });
    got.length = 0;
    await ask({ type: 'clear' });
    expect(errors.errors()).toEqual([]);
    expect(of(got, 'appErrors').at(-1)?.errors).toEqual([]);
    expect(got.findIndex((m) => m.type === 'cleared')).toBeLessThan(got.findIndex((m) => m.type === 'snapshot'));
    await new Promise((r) => setTimeout(r, 400));
    expect(of(got, 'appErrors')).toHaveLength(1); // not once more for the change
  });

  it('a burst of errors is at most one message per 250 ms', async () => {
    const at: number[] = [];
    let last: unknown[] = [];
    const s = setup({}, { errors: true });
    s.c.attach((m) => {
      if (m.type !== 'appErrors') return;
      at.push(performance.now());
      last = m.errors;
    });
    s.errors.sessionStarted('s');
    for (let i = 0; i < 40; i++) {
      s.errors.console('s', thrown(`boom ${i}`, i + 1));
      await new Promise((r) => setTimeout(r, 25));
    }
    await vi.waitFor(() => expect(at.length).toBeGreaterThan(2), { timeout: 5000 });
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThan(230);
    // the last state always comes
    await vi.waitFor(() => expect(last).toEqual(s.errors.errors()), { timeout: 3000 });
    expect(last.length).toBeGreaterThan(1);
  });

  it('openErrorSource opens the frame the panel names, or the app\'s own line', async () => {
    const openStackFrame = vi.fn(async () => undefined);
    const { ask, got, error } = await withError({ openStackFrame });
    await ask({ type: 'openErrorSource', id: error.id });
    await ask({ type: 'openErrorSource', id: error.id, frame: 1 });
    expect(problems(got)).toEqual([]);
    expect(openStackFrame.mock.calls).toEqual([[error.frames[error.appFrame!]], [error.frames[1]]]);
  });

  it('openErrorSource checks the id and the index, and takes nothing else', async () => {
    const openStackFrame = vi.fn(async () => undefined);
    const { ask, got, error } = await withError({ openStackFrame });
    const bad = [{ frame: -1 }, { frame: 1.5 }, { frame: '0' }, { frame: 999 }, { frame: error.frames.length }, { id: 'err-999' }, { id: 7 }, { uri: 'file:///etc/passwd' }];
    for (const over of bad) await ask({ type: 'openErrorSource', id: error.id, ...over });
    expect(problems(got)).toHaveLength(bad.length);
    expect(openStackFrame).not.toHaveBeenCalled();
  });
});

describe('WebSocket messages (§26.6)', () => {
  const socket = (over: Partial<Exchange> = {}) => ex('ws', { kind: 'websocket', url: 'wss://api.example.com/live', state: 'pending', status: 101, responseBody: undefined, frames: [], ...over });

  it('sendWsMessage sends one text or binary message', async () => {
    const { host, ask, got } = setup();
    host.push(socket());
    await ask({ type: 'sendWsMessage', id: 'ws', to: 'app', text: '' });
    await ask({ type: 'sendWsMessage', id: 'ws', to: 'server', base64: 'AQI=' });
    expect(problems(got)).toEqual([]);
    expect(host.calls).toEqual([['sendWsMessage', 'ws', { to: 'app', text: '' }], ['sendWsMessage', 'ws', { to: 'server', base64: 'AQI=' }]]);
  });

  it('refuses a wrong message, another kind of request, and passes the proxy\'s own reason on', async () => {
    const { host, ask, got } = setup();
    host.push(socket());
    host.push(ex('http'));
    const bad = [{}, { to: 'both', text: 'a' }, { to: 'app' }, { to: 'app', text: 5 }, { to: 'app', text: 'a', base64: 'AA==' }, { to: 'app', base64: '**' }, { to: 'app', text: 'a'.repeat(1024 * 1024 + 1) }, { to: 'app', text: 'a', close: true }];
    for (const m of bad) await ask({ type: 'sendWsMessage', id: 'ws', ...m });
    await ask({ type: 'sendWsMessage', id: 'http', to: 'app', text: 'a' });
    await ask({ type: 'sendWsMessage', id: 'nope', to: 'app', text: 'a' });
    expect(problems(got)).toHaveLength(bad.length + 2);
    expect(host.calls).toEqual([]);
    host.sendWsMessage = () => {
      throw new Error('This WebSocket is closed.');
    };
    await ask({ type: 'sendWsMessage', id: 'ws', to: 'app', text: 'a' });
    expect(problems(got).at(-1)).toBe('This WebSocket is closed.');
  });

  it('resume of a held message takes a WsEdit and nothing else', async () => {
    const { host, ask, got } = setup();
    host.push(socket({ state: 'paused-response', wsPause: { dir: 'in', index: 0, kind: 'text', text: 'hi', size: 2 } as never }));
    for (const edit of [undefined, { text: 'changed' }, { text: '' }, { base64: 'AA==' }, { drop: true }]) await ask({ type: 'resume', id: 'ws', edit });
    expect(problems(got)).toEqual([]);
    expect(host.calls).toEqual([undefined, { text: 'changed' }, { text: '' }, { base64: 'AA==' }, { drop: true }].map((e) => ['resume', 'ws', e]));
    host.calls = [];
    for (const edit of [{ status: 500 }, { body: 'x' }, { text: 1 }, { base64: '?' }, { drop: false }, { text: 'a', drop: true }, [], 'x']) await ask({ type: 'resume', id: 'ws', edit });
    expect(problems(got)).toHaveLength(8);
    expect(host.calls).toEqual([]);
  });

  it('resume passes on which message the decision is for', async () => {
    const { host, ask, got } = setup();
    host.push(socket({ state: 'paused-response', wsPause: { dir: 'receive', index: 3, kind: 'text', text: 'hi', size: 2 } }));
    const at = { dir: 'receive', index: 3 };
    for (const edit of [{ at }, { at, text: 'a' }, { at, drop: true }]) await ask({ type: 'resume', id: 'ws', edit });
    expect(problems(got)).toEqual([]);
    expect(host.calls).toEqual([{ at }, { at, text: 'a' }, { at, drop: true }].map((e) => ['resume', 'ws', e]));
    host.calls = [];
    const bad = [{ dir: 'both', index: 0 }, { dir: 'send' }, { dir: 'send', index: -1 }, { dir: 'send', index: 1.5 }, 'send:0', []];
    for (const wrong of bad) await ask({ type: 'resume', id: 'ws', edit: { at: wrong, drop: true } });
    expect(problems(got)).toHaveLength(bad.length);
    expect(host.calls).toEqual([]);
  });

  it('a decision that comes too late: the panel gets the message that is held now, or that none is', async () => {
    const { host, ask, got } = setup();
    const held = (index: number) => socket({ state: 'paused-response', wsPause: { dir: 'receive', index, kind: 'text', text: `m${index}`, size: 2 } });
    host.store.set('ws', held(4));
    await ask({ type: 'resume', id: 'ws', edit: { at: { dir: 'receive', index: 4 }, drop: true } });
    expect(of(got, 'exchange')).toEqual([]); // in time: the proxy's own update follows
    await ask({ type: 'resume', id: 'ws', edit: { at: { dir: 'receive', index: 3 }, drop: true } });
    expect(of(got, 'exchange').map((m) => m.exchange.wsPause)).toEqual([held(4).wsPause]);
    host.store.set('ws', socket());
    await ask({ type: 'resume', id: 'ws', edit: { at: { dir: 'receive', index: 4 } } });
    expect(of(got, 'exchange').at(-1)?.exchange.state).toBe('pending');
    expect(problems(got)).toEqual([]);
  });

  it('a panel that attaches while a large message is held gets all of it', async () => {
    const { host, c, got } = setup();
    const text = 'x'.repeat(3_000_000);
    host.push(socket({ state: 'paused-response', wsPause: { dir: 'receive', index: 0, kind: 'text', text, size: text.length } }));
    await vi.waitFor(() => expect(of(got, 'exchange')).toHaveLength(1));
    const later: HostMsg[] = [];
    const view = (m: HostMsg) => void later.push(m);
    c.attach(view);
    await c.handle({ type: 'ready' }, view);
    expect(of(later, 'snapshot')[0].exchanges[0].wsPause?.text).toBe(text);
  });

  it('a held message is not sent again with every update; another one, or none, is shown at once', async () => {
    const { host, got } = setup({ streamUpdateMs: 20 });
    const held = (index: number, note: string) => socket({ state: 'paused-response', notes: [note], wsPause: { dir: 'receive', index, kind: 'text', text: 'x'.repeat(8_000_000), size: 8_000_000 } });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const sent = () => of(got, 'exchange').map((m) => m.exchange.wsPause?.index);
    host.push(held(0, 'first'));
    await vi.waitFor(() => expect(sent()).toEqual([0]));
    for (let i = 0; i < 15; i++) {
      host.push(held(0, String(i)));
      await wait(20);
    }
    expect(sent()).toEqual([0]); // 8 MB: at most every 8 s
    host.push(held(1, 'next'));
    await vi.waitFor(() => expect(sent()).toEqual([0, 1]), { timeout: 2000 });
    host.push(socket());
    await vi.waitFor(() => expect(sent()).toEqual([0, 1, undefined]), { timeout: 2000 });
  });

  it('a small held message is sent with the updates of its connection, as often as of any open one', async () => {
    const { host, got } = setup({ streamUpdateMs: 100 });
    const held = (n: number) => socket({ state: 'paused-request', notes: [String(n)], wsPause: { dir: 'send', index: 0, kind: 'text', text: 'hi', size: 2 } });
    host.push(held(0));
    await vi.waitFor(() => expect(of(got, 'exchange')).toHaveLength(1));
    host.push(held(1));
    host.push(held(2));
    await vi.waitFor(() => expect(of(got, 'exchange').at(-1)?.exchange.notes).toEqual(['2']), { timeout: 2000 });
    expect(of(got, 'exchange')).toHaveLength(2);
  });

  it('match.message: only on a WebSocket breakpoint, at most 200 characters, and kept by setRules', async () => {
    const rule = (over: object, action: object = { kind: 'breakpoint', phase: 'both' }) => ({ id: 'r', enabled: true, match: { url: 'wss://api.example.com/**', ...over }, action });
    expect(validateRule(rule({ message: 'order' })).match).toEqual({ url: 'wss://api.example.com/**', message: 'order' });
    for (const bad of [rule({ message: 'a'.repeat(201) }), rule({ message: 5 }), rule({ message: 'a', url: 'https://a/**' }), rule({ message: 'a' }, { kind: 'block', mode: 'reset' }), rule({ messages: 'a' })]) expect(() => validateRule(bad)).toThrow();
    const { host, ask } = setup();
    await ask({ type: 'setRules', rules: [rule({ message: 'order' })] });
    expect(host.rules[0].match.message).toBe('order');
    // and by the shared file
    expect(toFileRule(host.rules[0], 'r')).toMatchObject({ match: { message: 'order' } });
  });
});
