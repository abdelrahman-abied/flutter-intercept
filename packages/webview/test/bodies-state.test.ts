// CONTRACTS §26.10 state: bodies the host left out are read through bodyText() only, answers are kept while they are the
// body the exchange has now, and `body:` in the filter asks the host. Nothing takes an omitted body for an empty one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentClassOf } from '../src/filter';
import type { Body, Exchange, HostMsg, ViewMsg } from '../src/protocol';
import {
  composerFromExchange, composeSend, computeEdit, currentDraft, filterExchanges, initialState, isBodyEditable, reducer, resendRequest,
  toPersisted, unsendableBody, type Action, type State,
} from '../src/state';
import { bodySearching, bodyText, createBodySearch, SEARCH_AGAIN_MS, SEARCH_DELAY_MS, withBodies } from '../src/state/bodies';
import { composerWaits, type NotSent, RESEND_WAIT_MS, resend, sendWaiting } from '../src/state/composer';
import { bodyByteLength } from '../src/util';
import { ex, pausedRequest, pausedResponse, status } from './fixtures';

const run = (s: State, ...actions: Action[]) => actions.reduce(reducer, s);
const host = (...msgs: HostMsg[]): Action => ({ type: 'host', msgs });
const whole = (text: string, over: Partial<Body> = {}): Body => ({ text, encoding: 'utf8', ...over });
/** What the host sends for `b` when it is over 2 KB. */
const omit = (b: Body): Body => ({
  text: '', encoding: b.encoding, ...(b.truncated ? { truncated: true } : {}), omitted: true, bytes: bodyByteLength(b), head: b.encoding === 'utf8' ? b.text.slice(0, 64) : '',
});
const BIG = whole(JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `Item ${i}` })), secretWord: 'Zanzibar' }));
const big = (over: Partial<Exchange> = {}) => ex({ responseBody: omit(BIG), ...over });
const start = (...list: Exchange[]) => run(initialState(), host({ type: 'snapshot', exchanges: list, rules: [], status }));
const answer = (id: string, response: Body | null = BIG, request?: Body): HostMsg => ({ type: 'bodies', id, ...(request ? { request } : {}), ...(response ? { response } : {}) });
const kind = (s: State, id: string, side: 'request' | 'response' = 'response') => bodyText(s.exchanges.find((e) => e.id === id)!, side, s).kind;
const shown = (s: State) => filterExchanges(s.exchanges, s.filters, s.contracts, s.bodies.found).map((e) => e.id);

describe('bodyText', () => {
  it('whole, omitted, gone', () => {
    let s = start(big({ id: 'a' }), ex({ id: 'small' }), ex({ id: 'none', responseBody: undefined }));
    expect([kind(s, 'a'), kind(s, 'small'), kind(s, 'none')]).toEqual(['omitted', 'whole', 'whole']);
    s = run(s, host(answer('a')));
    expect(bodyText(s.exchanges[0], 'response', s)).toEqual({ kind: 'whole', body: BIG });
    expect(withBodies(s.exchanges[0], s).responseBody).toBe(BIG);
    s = run(s, host({ type: 'bodies', id: 'a', gone: true }));
    expect(kind(s, 'a')).toBe('gone');
    expect(withBodies(s.exchanges[0], s)).toEqual(s.exchanges[0]);
  });

  it('an answer without the side, or with a body that is omitted again, is "gone" and never empty', () => {
    const s = start(big({ id: 'a' }));
    expect(kind(run(s, host({ type: 'bodies', id: 'a' })), 'a')).toBe('gone');
    expect(kind(run(s, host(answer('a', omit(BIG)))), 'a')).toBe('gone');
  });

  it('keeps the last 3 answers', () => {
    const s = run(start(...['a', 'b', 'c', 'd'].map((id) => big({ id }))), host(answer('a'), answer('b'), answer('c'), answer('a'), answer('d')));
    expect(['a', 'b', 'c', 'd'].map((id) => kind(s, id))).toEqual(['whole', 'omitted', 'whole', 'whole']);
  });

  it('an update keeps the answer while the body is the same, and drops only the side that changed', () => {
    const a = big({ id: 'a', state: 'pending', status: undefined, requestBody: omit(BIG), responseBody: undefined });
    let s = run(start(a), host(answer('a', null, BIG)));
    s = run(s, host({ type: 'exchange', exchange: { ...a, screen: '/cart' } }));
    expect(kind(s, 'a', 'request')).toBe('whole');
    const { asks } = s.bodies;
    s = run(s, host({ type: 'exchange', exchange: { ...a, state: 'completed', status: 200, responseBody: omit(BIG) } }));
    expect([kind(s, 'a', 'request'), kind(s, 'a')]).toEqual(['whole', 'omitted']);
    expect(s.bodies.asks).toBe(asks + 1);
    s = run(s, host(answer('a', BIG, BIG)), host({ type: 'exchange', exchange: { ...a, state: 'completed', status: 200, responseBody: { ...omit(BIG), bytes: 9999 } } }));
    expect(kind(s, 'a')).toBe('omitted');
  });

  it('an answer that is already the body of a later update stays (the host batches its updates)', () => {
    const a = big({ id: 'a' });
    const later = whole(`${BIG.text} `);
    const s = run(start(a), host(answer('a', later)), host({ type: 'exchange', exchange: { ...a, responseBody: omit(later) } }));
    expect(bodyText(s.exchanges[0], 'response', s)).toEqual({ kind: 'whole', body: later });
  });

  it('a body edited at a breakpoint is asked for again, even with the same size and first characters', () => {
    const a = big({ id: 'a', state: 'pending' });
    const s = run(start(a), host(answer('a')), host({ type: 'exchange', exchange: { ...a, state: 'paused-response', responseBody: BIG } }),
      host({ type: 'exchange', exchange: { ...a, state: 'completed' } }));
    expect(kind(s, 'a')).toBe('omitted');
  });

  it('a new list, "Clear", an evicted request and a closed file forget their answers', () => {
    const s = run(start(big({ id: 'a' }), big({ id: 'b' })), host(answer('a'), answer('b'), answer('open-f1-3')));
    const ids = (x: State) => x.bodies.answers.map((y) => y.id);
    expect(ids(run(s, host({ type: 'removed', ids: ['a'] })))).toEqual(['b', 'open-f1-3']);
    expect(ids(run(s, host({ type: 'trafficFileClosed', id: 'f1' })))).toEqual(['a', 'b']);
    for (const m of [{ type: 'cleared' }, { type: 'snapshot', exchanges: s.exchanges, rules: [], status }] as HostMsg[]) {
      const after = run(s, host(m));
      expect(ids(after)).toEqual([]);
      expect([after.bodies.asks, after.bodies.lists]).toEqual([s.bodies.asks + 1, s.bodies.lists + 1]);
    }
  });
});

describe('readers of an omitted body', () => {
  it('its size is what the host says, its class comes from the first characters', () => {
    expect(bodyByteLength(omit(BIG))).toBe(BIG.text.length);
    const cls = (text: string, type?: string) => contentClassOf({ responseHeaders: type ? { 'content-type': type } : {}, responseBody: omit(whole(text.padEnd(3000, ' '))) });
    expect([cls('  {"a":1'), cls('<!DOCTYPE html>'), cls('<feed>'), cls('hello'), cls('x', 'application/json')]).toEqual(['json', 'html', 'xml', 'text', 'json']);
    expect(contentClassOf({ responseHeaders: {}, responseBody: omit(whole('AAAA'.repeat(900), { encoding: 'base64' })) })).toBe('binary');
  });

  it('the pause editor never sends an empty body for one it does not have', () => {
    for (const [paused, side] of [[pausedRequest({ id: 'p', requestBody: omit(BIG) }), 'request'], [pausedResponse({ id: 'p', responseBody: omit(BIG) }), 'response']] as const) {
      let s = start(paused);
      expect(isBodyEditable(omit(BIG))).toBe(false);
      s = run(s, { type: 'patchDraft', id: 'p', patch: { headers: [{ name: 'x-a', value: '1' }] } });
      expect(computeEdit(s.exchanges[0], currentDraft(s, s.exchanges[0])!)).toEqual({ headers: { 'x-a': '1' } });
      // With the body here, a fresh draft has it.
      s = run(start(paused), host(side === 'request' ? answer('p', null, BIG) : answer('p')));
      expect(currentDraft(s, s.exchanges[0])!.body).toBe(BIG.text);
      s = run(s, { type: 'patchDraft', id: 'p', patch: { headers: [] } });
      expect(computeEdit(withBodies(s.exchanges[0], s), currentDraft(s, s.exchanges[0])!)).toEqual({ headers: {} });
    }
  });

  it('"Edit and resend" waits for the body and gets it, also while it is hidden', () => {
    const post = ex({ id: 'a', method: 'POST', requestBody: omit(BIG) });
    let s = run(start(post), { type: 'openComposer', id: 'a' });
    expect(composerWaits(s.composer!)).toBe(true);
    s = run(s, { type: 'patchComposer', patch: { method: 'PUT' } }, { type: 'closeComposer' }, host(answer('b', null, whole('other'))));
    expect(composerWaits(s.composer!)).toBe(true);
    s = run(s, host(answer('a', null, BIG)));
    expect(composerWaits(s.composer!)).toBe(false);
    expect(composeSend(s.composer!)).toMatchObject({ method: 'PUT', body: BIG.text });
    // Later answers don't touch what the user typed since.
    s = run(s, { type: 'patchComposer', patch: { body: 'mine' } }, host(answer('a', null, BIG)));
    expect(s.composer!.draft.body).toBe('mine');
    // A reload while it waits: it still waits.
    const saved = JSON.parse(JSON.stringify(toPersisted(run(start(post), { type: 'openComposer', id: 'a' }))));
    expect(composerWaits(run(initialState(), { type: 'restore', persisted: saved }).composer!)).toBe(true);
  });

  it('"Edit and resend" says why it goes without the body: binary, cut, gone', () => {
    const open = (b: Body) => run(start(ex({ id: 'a', method: 'POST', requestBody: b })), { type: 'openComposer', id: 'a' });
    expect(open(omit(whole('AAAA', { encoding: 'base64' }))).composer!.bodyNote).toMatch(/binary/);
    expect(open(omit(whole('x', { truncated: true }))).composer!.bodyNote).toMatch(/truncated/);
    const gone = run(open(omit(BIG)), host({ type: 'bodies', id: 'a', gone: true }));
    expect(gone.composer!.bodyNote).toMatch(/no longer available — it is not included/);
    expect(composerWaits(gone.composer!)).toBe(false);
    // No body, an empty one and a new request don't wait.
    expect([ex({ requestBody: undefined }), ex({ requestBody: whole('') })].map((e) => composerWaits(composerFromExchange(e)))).toEqual([false, false]);
    expect(composerWaits(run(start(), { type: 'openComposer' }).composer!)).toBe(false);
  });

  it('"Resend" is never sent without the body: it waits for it, and says so when it can\'t have it', () => {
    vi.useFakeTimers();
    try {
      const a = ex({ id: 'a', method: 'POST', url: 'https://api.example.com/cart', requestBody: omit(BIG), requestHeaders: {} });
      const s = start(a);
      const posted: ViewMsg[] = [];
      const post = (m: ViewMsg) => { posted.push(m); };
      const late: NotSent[] = [];
      const onLate = (p: NotSent) => { late.push(p); };
      expect([resendRequest(a), unsendableBody(a)]).toEqual([undefined, undefined]);
      resend(a, s, post, onLate);
      expect(posted).toEqual([{ type: 'getBodies', id: 'a' }]);
      expect([sendWaiting(s, post), posted.length]).toEqual([undefined, 1]);
      const got = run(s, host(answer('a', null, BIG)));
      expect(sendWaiting(got, post)).toBeUndefined();
      expect(posted[1]).toEqual({ type: 'send', request: { method: 'POST', url: a.url, body: BIG.text }, resentFrom: 'a' });
      expect([sendWaiting(got, post), posted.length]).toEqual([undefined, 2]); // once
      resend(a, got, post, onLate); // here already
      expect(posted[2]).toMatchObject({ type: 'send', request: { body: BIG.text } });
      resend(a, s, post, onLate);
      expect(sendWaiting(run(s, host({ type: 'bodies', id: 'a', gone: true })), post)).toEqual({
        text: 'Not sent again: the body of POST /cart is no longer available.',
        title: 'Not sent again: the body of POST https://api.example.com/cart is no longer available.',
      });
      resend(a, s, post, onLate);
      vi.setSystemTime(Date.now() + RESEND_WAIT_MS + 1);
      expect(sendWaiting(got, post)?.text).toMatch(/didn't arrive in time/);
      expect(posted.filter((m) => m.type === 'send')).toHaveLength(2);
      // Nothing to wait for: a body that can't be resent as text.
      resend(ex({ id: 'b', requestBody: omit(whole('AAAA', { encoding: 'base64' })) }), s, post, onLate);
      expect(posted.at(-1)).toEqual({ type: 'getBodies', id: 'a' });
      expect(late).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('"Resend" whose body never comes says so after 10 s, once, and can be pressed again (REVIEW-18 part 2, #5)', () => {
    vi.useFakeTimers();
    try {
      const a = ex({ id: 'a', method: 'POST', url: `https://api.example.com/${'very-long/'.repeat(500)}`, requestBody: omit(BIG), requestHeaders: {} });
      const s = start(a);
      const posted: ViewMsg[] = [];
      const late: NotSent[] = [];
      const press = () => resend(a, s, (m) => { posted.push(m); }, (p) => { late.push(p); });
      press();
      vi.advanceTimersByTime(RESEND_WAIT_MS - 1);
      expect(late).toEqual([]);
      press(); // again: one wait, from now
      vi.advanceTimersByTime(RESEND_WAIT_MS - 1);
      expect(late).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(late).toHaveLength(1);
      expect(late[0].text).toMatch(/^Not sent again: the body of POST \/very-long\/.*… didn't arrive in time\.$/);
      expect(late[0].text.length).toBeLessThan(130);
      expect(late[0].title).toContain(a.url);
      // The body comes after all: a request long after the click would be a surprise.
      sendWaiting(run(s, host(answer('a', null, BIG))), (m) => { posted.push(m); });
      expect(posted.map((m) => m.type)).toEqual(['getBodies', 'getBodies']);
      press();
      expect(posted.at(-1)).toEqual({ type: 'getBodies', id: 'a' });
    } finally { vi.useRealTimers(); }
  });
});

describe('`body:` with omitted bodies', () => {
  let posted: Extract<ViewMsg, { type: 'searchBodies' }>[];
  let search: ReturnType<typeof createBodySearch>;
  let s: State;
  const go = (...actions: Action[]) => { s = run(s, ...actions); search.update(s); };
  const type = (text: string) => go({ type: 'setFilters', patch: { text } });
  const found = (...ids: string[]) => go(host({ type: 'bodyMatches', seq: posted.at(-1)!.seq, ids }));
  const texts = () => posted.map((m) => m.text);

  beforeEach(() => {
    vi.useFakeTimers();
    posted = [];
    search = createBodySearch((m) => { posted.push(m as typeof posted[number]); });
    s = start(big({ id: 'a' }), big({ id: 'b', method: 'POST' }), ex({ id: 'small', responseBody: whole('{"tok":1}') }), ex({ id: 'c' }));
    search.update(s);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('small bodies are found at once, the host is asked once after the last key', () => {
    type('body:t');
    type('body:To');
    expect(shown(s)).toEqual(['small']);
    expect([posted.length, bodySearching(s)]).toEqual([0, true]);
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    type('body:Tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(posted).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['tok']);
    found('b');
    expect([shown(s), bodySearching(s)]).toEqual([['b', 'small'], false]);
    vi.advanceTimersByTime(60_000);
    expect(posted).toHaveLength(1);
    // The host adds what arrives later.
    go(host({ type: 'exchange', exchange: big({ id: 'd' }) }));
    found('b', 'd');
    expect(shown(s)).toEqual(['b', 'small', 'd']);
  });

  it('combines with other keys and with negation', () => {
    type('m:GET -body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    found('a', 'b');
    expect(shown(s)).toEqual(['c']);
    type('m:POST body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(posted).toHaveLength(1); // the same text: known already
    expect(shown(s)).toEqual(['b']);
  });

  it('a row that matched the shorter text stays until the host has answered for the longer one', () => {
    type('body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    found('a', 'b');
    type('body:toke');
    expect([shown(s), bodySearching(s)]).toEqual([['a', 'b'], true]);
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    found('a');
    expect(shown(s)).toEqual(['a']);
    type('body:other');
    expect(shown(s)).toEqual([]);
  });

  it('ends the host\'s search when the filter no longer needs it, and never starts one without omitted bodies', () => {
    type('body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    type('m:GET');
    expect(texts()).toEqual(['tok', '']);
    expect(posted[1].seq).toBeGreaterThan(posted[0].seq);
    type('body:tok');
    type('');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(posted).toHaveLength(2);
    s = start(ex({ id: 'small' }));
    type('body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect([posted.length, bodySearching(s)]).toEqual([2, false]);
  });

  it('several `body:` take turns, and the first is searched again for what came since', () => {
    type('body:tok -body:zan');
    vi.advanceTimersByTime(SEARCH_DELAY_MS * 4);
    expect(texts()).toEqual(['tok']); // not before the first has answered
    found('a', 'b');
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    found('a', 'b'); // more of the same answer
    vi.advanceTimersByTime(SEARCH_DELAY_MS - 1);
    expect(texts()).toEqual(['tok']);
    vi.advanceTimersByTime(1);
    expect(texts()).toEqual(['tok', 'zan']);
    found('b');
    expect(shown(s)).toEqual(['a', 'small']);
    vi.advanceTimersByTime(60_000);
    expect(posted).toHaveLength(2);
    go(host({ type: 'exchange', exchange: big({ id: 'd' }) }));
    vi.advanceTimersByTime(SEARCH_AGAIN_MS);
    expect(texts()).toEqual(['tok', 'zan', 'tok']);
    found('d'); // what it found before stays while it starts from the beginning
    expect(shown(s)).toEqual(['a', 'small', 'd']);
    vi.advanceTimersByTime(SEARCH_AGAIN_MS);
    expect(texts()).toEqual(['tok', 'zan', 'tok', 'zan']);
    found('b', 'd');
    expect(shown(s)).toEqual(['a', 'small']);
    vi.advanceTimersByTime(60_000);
    expect(posted).toHaveLength(4);
  });

  it('asks again after a new snapshot (another host), and ignores an answer nobody asked for', () => {
    type('body:tok');
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    found('a');
    go(host({ type: 'snapshot', exchanges: s.exchanges, rules: [], status }));
    expect([shown(s), bodySearching(s)]).toEqual([['small'], true]);
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(texts()).toEqual(['tok', 'tok']);
    const before = s;
    go(host({ type: 'bodyMatches', seq: 7, ids: ['c'] }));
    expect(s).toBe(before);
  });

  it('stops with the panel', () => {
    type('body:tok');
    search.stop();
    vi.advanceTimersByTime(60_000);
    expect(posted).toEqual([]);
  });
});
