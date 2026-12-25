// v0.17.0 state (CONTRACTS §25.4, §25.5): the issue filter, hidden issues and the exchange picked for a compare.
import { describe, expect, it } from 'vitest';
import { hideIssue, issueFacts, issueLabel, issueLocation } from '../src/issues';
import type { Exchange, HostMsg, TrafficIssue } from '../src/protocol';
import { filterExchanges, hasActiveFilters, initialState, reducer, toPersisted, type Action, type State } from '../src/state';
import { ex, status } from './fixtures';

const issue = (over: Partial<TrafficIssue> = {}): TrafficIssue => ({
  id: 'i1', kind: 'n+1', method: 'GET', host: 'api.example.com', route: '/users/{id}', count: 2, ids: ['a', 'b'], windowMs: 420, extraMs: 1320, extraBytes: 12_000, ...over,
});
const run = (s: State, ...actions: Action[]) => actions.reduce(reducer, s);
const host = (...msgs: HostMsg[]): Action => ({ type: 'host', msgs });
const list = (): Exchange[] => [ex({ id: 'a' }), ex({ id: 'b', method: 'POST' }), ex({ id: 'c' })];
const start = (issues = [issue()]) => run(initialState(), host({ type: 'snapshot', exchanges: list(), rules: [], status }, { type: 'trafficIssues', issues }));
const shown = (s: State) => filterExchanges(s.exchanges, s.filters).map((e) => e.id);

describe('issues (§25.4)', () => {
  it('"Show requests" filters the list to the issue, and it is an active filter', () => {
    const s = run(start(), { type: 'showIssue', id: 'i1' });
    expect(shown(s)).toEqual(['a', 'b']);
    expect(s.filters.issue).toEqual({ id: 'i1', label: 'N+1 GET /users/{id}', ids: ['a', 'b'] });
    expect(hasActiveFilters(s.filters)).toBe(true);
    expect(shown(run(s, { type: 'clearFilters' }))).toEqual(['a', 'b', 'c']);
  });

  it('other filters stay, unless they hide one of its requests', () => {
    const kept = run(start(), { type: 'setFilters', patch: { text: 'items' } }, { type: 'showIssue', id: 'i1' });
    expect(kept.filters.text).toBe('items');
    expect(shown(kept)).toEqual(['a', 'b']);
    const dropped = run(start(), { type: 'setFilters', patch: { method: 'GET', showBrowser: true } }, { type: 'showIssue', id: 'i1' });
    expect(dropped.filters).toMatchObject({ method: '', showBrowser: true });
    expect(shown(dropped)).toEqual(['a', 'b']);
  });

  it('follows the issue when it grows', () => {
    const s = run(start(), { type: 'showIssue', id: 'i1' });
    expect(run(s, host({ type: 'trafficIssues', issues: [issue()] })).filters).toBe(s.filters);
    expect(shown(run(s, host({ type: 'trafficIssues', issues: [issue({ ids: ['a', 'b', 'c'], count: 3 })] })))).toEqual(['a', 'b', 'c']);
    expect(shown(run(s, host({ type: 'trafficIssues', issues: [] })))).toEqual(['a', 'b']); // the filter is the user's
  });

  it('ends when none of its requests is listed any more (removed, cleared, new snapshot)', () => {
    const s = run(start(), { type: 'showIssue', id: 'i1' });
    expect(run(s, host({ type: 'removed', ids: ['a'] })).filters.issue).toBeDefined();
    expect(run(s, host({ type: 'removed', ids: ['a', 'b'] })).filters.issue).toBeUndefined();
    const cleared = run(s, host({ type: 'cleared' }));
    expect([cleared.filters.issue, cleared.trafficIssues]).toEqual([undefined, []]);
    expect(run(s, host({ type: 'snapshot', exchanges: [ex({ id: 'z' })], rules: [], status })).filters.issue).toBeUndefined();
  });

  it('says so when the requests are gone, and ignores an unknown issue', () => {
    const s = start([issue({ ids: ['gone'] })]);
    const after = run(s, { type: 'showIssue', id: 'i1' });
    expect(after.filters.issue).toBeUndefined();
    expect(after.notice?.text).toMatch(/no longer listed/);
    expect(run(s, { type: 'showIssue', id: 'nope' })).toBe(s);
  });

  it('hidden ids are kept across sessions, bounded, and read back safely', () => {
    const s = run(start(), { type: 'hideIssue', id: 'i1', hidden: true });
    expect(toPersisted(s).hiddenIssues).toEqual(['i1']);
    expect(run(initialState(), { type: 'restore', persisted: toPersisted(s) }).hiddenIssues).toEqual(['i1']);
    expect(run(s, { type: 'hideIssue', id: 'i1', hidden: false }).hiddenIssues).toEqual([]);
    expect(run(initialState(), { type: 'restore', persisted: { hiddenIssues: ['a', 3, null] } as never }).hiddenIssues).toEqual(['a']);
    expect(run(initialState(), { type: 'restore', persisted: { hiddenIssues: 'x' } as never }).hiddenIssues).toEqual([]);
    const many = Array.from({ length: 600 }, (_, i) => `i${i}`).reduce((all, id) => hideIssue(all, id, true), [] as string[]);
    expect([many.length, many.at(-1)]).toEqual([500, 'i599']);
  });

  it('issue words', () => {
    expect(issueLabel(issue({ kind: 'duplicate', route: '/settings' }))).toBe('Duplicate GET /settings');
    expect(issueFacts(issue())).toMatch(/^2 requests in 420 ms · 1\.32 s and .*kB extra$/);
    expect(issueFacts(issue({ extraMs: 0, extraBytes: 0 }))).toBe('2 requests in 420 ms');
    expect(issueLocation('package:app/data/stock_api.dart:27:11')).toBe('data/stock_api.dart:27');
    expect(issueLocation('odd')).toBe('odd');
  });
});

describe('select for compare (§25.5)', () => {
  it('holds one listed exchange until it is dropped, evicted, cleared or gone from a snapshot', () => {
    const s = run(start(), { type: 'selectForCompare', id: 'a' });
    expect(s.compareId).toBe('a');
    expect(run(s, { type: 'selectForCompare', id: 'b' }).compareId).toBe('b');
    expect(run(s, { type: 'selectForCompare' }).compareId).toBeUndefined();
    expect(run(s, { type: 'selectForCompare', id: 'nope' }).compareId).toBeUndefined();
    expect(run(s, host({ type: 'removed', ids: ['b'] })).compareId).toBe('a');
    expect(run(s, host({ type: 'removed', ids: ['a'] })).compareId).toBeUndefined();
    expect(run(s, host({ type: 'cleared' })).compareId).toBeUndefined();
    expect(run(s, host({ type: 'snapshot', exchanges: list().slice(1), rules: [], status })).compareId).toBeUndefined();
    expect(run(s, host({ type: 'snapshot', exchanges: list(), rules: [], status })).compareId).toBe('a');
  });

  it('is not saved, and does not count as a filter', () => {
    const s = run(start(), { type: 'selectForCompare', id: 'a' });
    expect(JSON.stringify(toPersisted(s))).not.toContain('compareId');
    expect(hasActiveFilters(s.filters)).toBe(false);
  });
});
