// v0.18.0 state (CONTRACTS §26.4, §26.7, §26.9): opened files beside live traffic, app errors, the resilience check.
import { describe, expect, it } from 'vitest';
import type { AppError, Exchange, FaultRun, Frame, HostMsg, OpenedFile } from '../src/protocol';
import {
  exchangeById, filterExchanges, initialState, isOpenedId, liveFilters, reducer, shownExchanges, shownFile, toPersisted, visibleErrors,
  type Action, type State,
} from '../src/state';
import { errorKey } from '../src/appErrors';
import { ex, pausedRequest, status } from './fixtures';

const run = (s: State, ...actions: Action[]) => actions.reduce(reducer, s);
const host = (...msgs: HostMsg[]): Action => ({ type: 'host', msgs });
const live = (): Exchange[] => [ex({ id: 'a' }), ex({ id: 'b', method: 'POST' }), ex({ id: 'c' })];
const start = (exchanges = live()) => run(initialState(), host({ type: 'snapshot', exchanges, rules: [], status }));
const file = (over: Partial<OpenedFile> = {}): OpenedFile => ({ id: 'f1', name: 'bug.har', kind: 'har', count: 2, skipped: 0, problems: [], ...over });
const inFile = (id = 'f1', n = 2) => Array.from({ length: n }, (_, i) => ex({ id: `open-${id}-${i}` }));
const opened = (f = file(), exchanges = inFile(f.id), more?: true): HostMsg => ({ type: 'openedTraffic', file: f, exchanges, ...(more ? { more } : {}) });
const ids = (l: readonly Exchange[]) => l.map((e) => e.id);
const error = (over: Partial<AppError> = {}): AppError => ({
  id: 'err-1', at: 1000, lastAt: 1000, count: 1, sessionId: 's', source: 'flutter', message: 'boom', frames: [], links: [], ...over,
});

describe('opened files (§26.7)', () => {
  it('a file takes the list; the live list, its selection and its filters come back as they were', () => {
    let s = run(start(), { type: 'select', id: 'b' }, { type: 'setFilters', patch: { method: 'POST' } }, { type: 'setView', view: 'rules' });
    s = run(s, host(opened()));
    expect(s.view).toBe('traffic');
    expect(shownFile(s)?.file.name).toBe('bug.har');
    expect(ids(shownExchanges(s))).toEqual(['open-f1-0', 'open-f1-1']);
    expect(ids(s.exchanges)).toEqual(['a', 'b', 'c']);
    expect(s).toMatchObject({ selectedId: undefined, filters: { method: '' } });
    expect(liveFilters(s).method).toBe('POST'); // an export or a recording is about live traffic

    s = run(s, { type: 'select', id: 'open-f1-1' }, { type: 'setFilters', patch: { text: 'items' } }, { type: 'showFile' });
    expect(shownFile(s)).toBeUndefined();
    expect(s).toMatchObject({ selectedId: 'b', filters: { method: 'POST', text: '' } });
    expect(ids(shownExchanges(s))).toEqual(['a', 'b', 'c']);

    s = run(s, { type: 'showFile', id: 'f1' }); // still open, with its own view
    expect(s).toMatchObject({ selectedId: 'open-f1-1', filters: { method: '', text: 'items' } });
  });

  it('only live traffic is kept across reloads', () => {
    const s = run(start(), { type: 'select', id: 'b' }, host(opened()), { type: 'select', id: 'open-f1-0' }, { type: 'setFilters', patch: { text: 'x' } });
    expect(toPersisted(s)).toMatchObject({ selectedId: 'b', filters: { text: '' } });
  });

  it('comes in parts: shown from the first one, complete after the last', () => {
    const all = inFile('f1', 5);
    let s = run(start(), host(opened(file({ count: 5 }), all.slice(0, 2), true)));
    expect(shownFile(s)).toMatchObject({ loading: true });
    s = run(s, { type: 'select', id: 'open-f1-1' }, host(opened(file({ count: 5 }), all.slice(2, 4), true), opened(file({ count: 5 }), all.slice(4))));
    expect(shownFile(s)?.loading).toBeUndefined();
    expect(ids(shownExchanges(s))).toEqual(ids(all));
    expect(s.selectedId).toBe('open-f1-1');
  });

  it('parts that go on while live traffic is on screen don\'t take it away', () => {
    const all = inFile('f1', 4);
    let s = run(start(), host(opened(file({ count: 4 }), all.slice(0, 2), true)), { type: 'showFile' });
    s = run(s, host(opened(file({ count: 4 }), all.slice(2))));
    expect(shownFile(s)).toBeUndefined();
    expect(s.insight.files[0].exchanges).toHaveLength(4);
  });

  it('a file the host sends again after a new connection is the same one: neither doubled nor shown', () => {
    let s = run(start(), host(opened()), { type: 'showFile' });
    s = run(s, host({ type: 'snapshot', exchanges: live(), rules: [], status }, opened()));
    expect(s.insight.files).toHaveLength(1);
    expect(shownFile(s)).toBeUndefined();
    // Half a file, then a new connection: the parts start again.
    const all = inFile('f2', 4);
    s = run(start(), host(opened(file({ id: 'f2', count: 4 }), all.slice(0, 2), true)));
    s = run(s, host({ type: 'snapshot', exchanges: live(), rules: [], status }, opened(file({ id: 'f2', count: 4 }), all.slice(0, 2), true), opened(file({ id: 'f2', count: 4 }), all.slice(2))));
    expect(ids(shownExchanges(s))).toEqual(ids(all));
  });

  it('the host started again: the same id with another name is another file, and it is shown', () => {
    const s = run(start(), host(opened()), { type: 'select', id: 'open-f1-0' }, host(opened(file({ name: 'other.har' }), inFile('f1', 3))));
    expect(shownFile(s)?.file.name).toBe('other.har');
    expect(shownExchanges(s)).toHaveLength(3);
    expect(s.selectedId).toBeUndefined();
  });

  it('live traffic goes on behind it and is counted', () => {
    let s = run(start(), { type: 'select', id: 'a' }, host(opened()), { type: 'select', id: 'open-f1-0' });
    s = run(s, host({ type: 'exchange', exchange: ex({ id: 'd' }) }, { type: 'exchange', exchange: ex({ id: 'd', status: 201 }) }, { type: 'exchange', exchange: ex({ id: 'e' }) }));
    expect(ids(s.exchanges)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(s.insight.live?.arrived).toBe(2);
    expect(s.selectedId).toBe('open-f1-0');
    expect(ids(shownExchanges(s))).toEqual(['open-f1-0', 'open-f1-1']);
    // "Clear traffic" clears the live list only
    s = run(s, host({ type: 'cleared' }));
    expect(s.exchanges).toEqual([]);
    expect(s.insight.live).toMatchObject({ arrived: 0, selectedId: undefined });
    expect(shownExchanges(s)).toHaveLength(2);
    expect(s.selectedId).toBe('open-f1-0');
  });

  it('what leads to a live request ends the file\'s turn: "Show" of a notification, a request that was sent, a paused one', () => {
    const inFileState = () => run(start([...live(), pausedRequest({ id: 'p' })]), host(opened()), { type: 'select', id: 'open-f1-0' });
    const s = run(inFileState(), host({ type: 'select', id: 'c' }));
    expect(shownFile(s)).toBeUndefined();
    expect(s.selectedId).toBe('c');
    expect(run(s, { type: 'showFile', id: 'f1' }).selectedId).toBe('open-f1-0'); // and the file kept its own
    // a request that is gone doesn't
    expect(shownFile(run(inFileState(), host({ type: 'select', id: 'gone' })))).toBeDefined();
    const sent = run(inFileState(), host({ type: 'sent', id: 'n' }, { type: 'exchange', exchange: ex({ id: 'n' }) }));
    expect(shownFile(sent)).toBeUndefined();
    expect(sent.selectedId).toBe('n');
    const paused = run(inFileState(), { type: 'showPaused' });
    expect(shownFile(paused)).toBeUndefined();
    expect(paused.selectedId).toBe('p');
  });

  it('closed: live traffic comes back; closing one that isn\'t on screen changes nothing else', () => {
    let s = run(start(), { type: 'select', id: 'a' }, host(opened(), opened(file({ id: 'f2', name: 'two.har' }), inFile('f2'))));
    expect(shownFile(s)?.file.id).toBe('f2');
    s = run(s, host({ type: 'trafficFileClosed', id: 'f1' }));
    expect(s.insight.files.map((f) => f.file.id)).toEqual(['f2']);
    expect(shownFile(s)?.file.id).toBe('f2');
    s = run(s, host({ type: 'trafficFileClosed', id: 'f2' }));
    expect(s.insight.files).toEqual([]);
    expect(s.selectedId).toBe('a');
    expect(run(s, host({ type: 'trafficFileClosed', id: 'f2' }))).toMatchObject({ insight: { files: [] } });
  });

  it('compare: a request of a file with a live one, until the file is closed', () => {
    let s = run(start(), host(opened()), { type: 'selectForCompare', id: 'open-f1-1' }, { type: 'showFile' });
    s = run(s, host({ type: 'exchange', exchange: ex({ id: 'd' }) }, { type: 'snapshot', exchanges: live(), rules: [], status }));
    expect(s.compareId).toBe('open-f1-1');
    expect(exchangeById(s, s.compareId)?.id).toBe('open-f1-1');
    expect(run(s, host({ type: 'trafficFileClosed', id: 'f1' })).compareId).toBeUndefined();
  });

  it('ids: only the ones of opened files are looked up there', () => {
    const s = run(start(), host(opened()));
    expect(exchangeById(s, 'b')?.id).toBe('b');
    expect(exchangeById(s, 'open-f1-0')?.id).toBe('open-f1-0');
    expect(exchangeById(s, 'open-f9-0')).toBeUndefined();
    expect(exchangeById(s, undefined)).toBeUndefined();
    expect([isOpenedId('open-f1-0'), isOpenedId('b'), isOpenedId(undefined)]).toEqual([true, false, false]);
  });
});

describe('app errors (§26.4)', () => {
  const two = [error(), error({ id: 'err-2', at: 2000 })];
  it('hidden ones stay hidden while they are there, and are forgotten with the traffic', () => {
    let s = run(start(), host({ type: 'appErrors', errors: two }), { type: 'hideError', key: errorKey(two[0]), hidden: true });
    expect(visibleErrors(s.insight).map((e) => e.id)).toEqual(['err-2']);
    s = run(s, host({ type: 'appErrors', errors: [{ ...two[0], count: 5 }, two[1]] }));
    expect(visibleErrors(s.insight).map((e) => e.id)).toEqual(['err-2']);
    expect(visibleErrors(run(s, { type: 'hideError', key: errorKey(two[0]), hidden: false }).insight)).toHaveLength(2);
    // the host starts again and counts from 1: another error with this id isn't the hidden one
    expect(visibleErrors(run(s, host({ type: 'appErrors', errors: [error({ at: 9000 })] })).insight)).toHaveLength(1);
    expect(run(s, host({ type: 'cleared' })).insight).toMatchObject({ appErrors: [], hiddenErrors: [] });
  });

  it('their list is about live traffic: it opens over it, and "Show request" selects it whatever was filtered', () => {
    let s = run(start(), host(opened(), { type: 'appErrors', errors: two }), { type: 'openPanel', panel: { kind: 'errors' } });
    expect(shownFile(s)).toBeUndefined();
    expect(s.insight.panel).toEqual({ kind: 'errors' });
    s = run(s, { type: 'setFilters', patch: { method: 'POST' } }, { type: 'showExchange', id: 'c' });
    expect(s).toMatchObject({ selectedId: 'c', filters: { method: '' }, insight: { panel: undefined } });
  });
});

describe('since the last restart (§26.5)', () => {
  it('lists the newest run only, with what came without one after it', () => {
    const list = [ex({ id: 'a', run: 'r1' }), ex({ id: 'b' }), ex({ id: 'c', run: 'r2' }), ex({ id: 'd', run: 'r2' })].map((e, i) => ({ ...e, startedAt: i * 1000 }));
    const s = run(start(list), { type: 'setFilters', patch: { sinceRestart: true } });
    expect(ids(filterExchanges(s.exchanges, s.filters))).toEqual(['c', 'd']);
    expect(ids(filterExchanges([...list, ex({ id: 'e', run: 'r3', startedAt: 4000 })], s.filters))).toEqual(['e']); // follows the next restart
  });
});

describe('resilience check (§26.9)', () => {
  const check = (over: Partial<FaultRun> = {}): FaultRun => ({
    state: 'running', restart: false, startedAt: 1,
    endpoints: [{ key: 'k', method: 'GET', host: 'api.example.com', route: '/me', cases: { 'error-500': { state: 'ok' }, timeout: { state: 'error', errorId: 'err-1' } } }], ...over,
  });
  it('says so once when it ends, also why it stopped by itself', () => {
    let s = run(start(), host({ type: 'faultRun', run: check() }));
    expect(s.notice).toBeUndefined();
    s = run(s, host({ type: 'faultRun', run: check({ state: 'done' }) }));
    expect(s.notice?.text).toBe('Resilience check done: 1 of 2 bad answers led to an app error.');
    const stopped = run(start(), host({ type: 'faultRun', run: check() }, { type: 'faultRun', run: check({ state: 'stopped', problem: 'The app could not be restarted.' }) }));
    expect(stopped.notice?.text).toBe('Resilience check stopped: 1 of 2 bad answers led to an app error. The app could not be restarted.');
  });
  it('an old result sent with a new connection is no news', () => {
    expect(run(start(), host({ type: 'faultRun', run: check({ state: 'done' }) })).notice).toBeUndefined();
    expect(run(start(), host({ type: 'faultRun', run: check() }, { type: 'faultRun' })).insight.faultRun).toBeUndefined();
  });
});

describe('a held WebSocket message (§26.6)', () => {
  const f = (over: Partial<Frame> = {}): Frame => ({ dir: 'send', at: 1, kind: 'text', text: 'x', size: 1, ...over });
  const ws = (index: number | undefined, frames: Frame[] = [], over: Partial<Exchange> = {}) => ex({
    id: 'w', kind: 'websocket', frames,
    ...(index === undefined ? { state: 'pending' } : { state: 'paused-request', wsPause: { dir: 'send', index, kind: 'text', text: 'x', size: 1 } }), ...over,
  });
  const decide = (index: number, act: 'edit' | 'go' | 'drop' = 'edit'): Action => ({ type: 'resolving', id: 'w', ws: { key: `send:${index}`, act } });
  const update = (exchange: Exchange) => host({ type: 'exchange', exchange });
  const LATE = "That message had already gone on, so your change wasn't used.";

  it('the next one can be decided at once, though the phase is the same', () => {
    let s = run(start([ws(0)]), decide(0));
    s = run(s, update(ws(0, [f({ dir: 'receive' })]))); // only its frames changed
    expect(s.resolving.w).toBeTruthy();
    s = run(s, update(ws(1, [f({ dir: 'receive' }), f({ edited: true })])));
    expect(s.resolving.w).toBeFalsy();
    expect(s.notice).toBeUndefined();
  });

  it('the next one is here before the click: nothing waits for an answer that changes nothing, and the user is told', () => {
    let s = run(start([ws(0)]), update(ws(1, [f()])), decide(0));
    expect(s.resolving.w).toBeUndefined();
    expect(s.notice?.text).toBe(LATE);
    s = run(s, { type: 'notice' }, decide(1), update(ws(1, [f()]))); // the host's answer to the late one: the decision on this one still counts
    expect(s.resolving.w).toBeTruthy();
    expect(s.notice).toBeUndefined();
    expect(run(start([ws(0)]), update(ws(undefined, [f()])), decide(0, 'go'))).toMatchObject({ resolving: {}, notice: { text: 'That message had already gone on.' } });
  });

  it('the next one is on its way when the user clicks: said when the message went on otherwise than decided', () => {
    const after = (act: 'edit' | 'go' | 'drop', frames: Frame[], next: number | undefined = 3, over: Partial<Exchange> = {}) =>
      run(start([ws(2, [f(), f({ text: 'b' })])]), decide(2, act), update(ws(next, frames, over))).notice?.text;
    const old = [f(), f({ text: 'b' })];
    expect(after('edit', [...old, f()])).toBe(LATE);
    expect(after('drop', [...old, f()])).toBe("That message had already gone on, so it wasn't dropped.");
    expect(after('edit', [...old, f()], undefined)).toBe(LATE); // nothing else is held
    expect(after('edit', [...old, f({ edited: true })])).toBeUndefined();
    expect(after('drop', [...old, f({ dropped: true })])).toBeUndefined();
    expect(after('go', [...old, f()])).toBeUndefined(); // what the user wanted
    // Not the message: the other direction, a ping, one the user sent, the next one that no breakpoint held.
    expect(after('edit', [...old, f({ dir: 'receive' }), f({ kind: 'ping' }), f({ injected: true }), f({ edited: true }), f()], 4)).toBeUndefined();
    // The panel gets the newest frames only: counted, or nothing said when the message is not among them.
    expect(after('edit', [f({ text: 'b' }), f()], 3, { framesDropped: 1 })).toBe(LATE);
    expect(after('edit', [f()], 9, { framesDropped: 8 })).toBeUndefined();
  });

  it('an abort waits for the connection, whichever message is held', () => {
    const s = run(start([ws(0)]), { type: 'resolving', id: 'w' }, update(ws(0)));
    expect(s.resolving.w).toBe(true);
    expect(run(s, update(ws(undefined, [], { state: 'aborted' }))).resolving.w).toBeUndefined();
  });
});
