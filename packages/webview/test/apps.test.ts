// Several apps at once (CONTRACTS §27.2): who sent a request, the filter, the restarts, whom the resilience check is for.
import { describe, expect, it } from 'vitest';
import { appLabel, appShort, appsView, endpointsOf, keptApps, likelyApp, runningApps } from '../src/apps';
import { parseFilter } from '../src/filter';
import { faultReport, faultSummary } from '../src/faults';
import type { AppInfo, Exchange, FaultCandidate, FaultRun, HostMsg } from '../src/protocol';
import { DIVIDER_TEXT, runDividers } from '../src/runs';
import { checkedApp, EMPTY_FILTERS, filterExchanges, hasActiveFilters, initialState, reducer, type Action, type State } from '../src/state';
import { ex, status } from './fixtures';
import { TIME_SCALE } from './time-scale';

const info = (app: string, place: string, over: Partial<AppInfo> = {}): AppInfo => ({ app, name: 'shop', device: 'Pixel 9', place, running: true, ...over });
const PHONE = info('android:1', 'p1');
const TABLET = info('ios:2', 'p2', { device: 'iPad' });
const by = (id: string, app?: string, over: Partial<Exchange> = {}) => ex({ id, app, ...over });
const ids = (l: readonly Exchange[]) => l.map((e) => e.id);

describe('which app', () => {
  it('a process that took over from another one is the same app', () => {
    const v = appsView([by('a', 'android:1'), by('b', 'android:9'), by('c', 'ios:2')], [info('android:1', 'p1', { running: false }), info('android:9', 'p1'), TABLET]);
    expect(v.groups).toMatchObject([{ key: 'p1', count: 2, app: 'android:9', running: true }, { key: 'p2', count: 1 }]);
    expect(v.several).toBe(true);
    // The old process may not be known as ended yet, nor come first.
    expect(appsView([], [PHONE, info('android:9', 'p1')]).groups).toMatchObject([{ app: 'android:9', running: true }]);
    expect(appsView([], [PHONE, info('android:0', 'p1', { running: false })]).groups).toMatchObject([{ app: 'android:1', running: true }]);
    expect(v.of('android:1')).toBe(v.of('android:9'));
  });

  it('one app with requests isn\'t several, whatever else is known; requests of no app are nobody\'s', () => {
    const v = appsView([by('a', 'android:1'), by('b')], [PHONE, TABLET]);
    expect([v.several, v.of(undefined), v.groups.map((g) => g.count)]).toEqual([false, undefined, [1, 0]]);
  });

  it('a process the host doesn\'t know goes by its system; one number on two devices is claimed by none', () => {
    const v = appsView([by('a', 'android:1'), by('b', 'macos:7'), by('c', 'macos:8')], [PHONE]);
    expect(v.of('macos:7')).toMatchObject({ key: 'os:macos', name: 'macOS app', count: 2 });
    const twice = appsView([by('a', 'android:1'), by('b', 'ios:2')], [PHONE, info('android:1', 'p3', { device: 'Emulator' }), TABLET]);
    expect([twice.of('android:1'), twice.several]).toEqual([undefined, false]);
  });

  it('names from an app are text: "__proto__" is a name like any other', () => {
    const v = appsView([by('a', '__proto__:1'), by('b', 'constructor')], [info('__proto__:1', '__proto__', { name: '__proto__' })]);
    expect(v.groups.map((g) => [g.key, g.name, g.count])).toEqual([['__proto__', '__proto__', 1], ['os:constructor', 'constructor app', 1]]);
  });

  it('says in few words what tells them apart', () => {
    const v = appsView([], [PHONE, TABLET, info('x', 'p3', { name: 'driver' }), info('y', 'p4')]);
    const [phone, tablet, driver, second] = v.groups;
    expect([appLabel(phone), appLabel(second), appLabel({ name: 'macOS app', device: '' })]).toEqual(['shop on Pixel 9', 'shop on Pixel 9 (2)', 'macOS app']);
    expect(appShort(phone, [phone, tablet])).toEqual({ main: 'Pixel 9', sub: '' });
    expect(appShort(phone, [phone, driver])).toEqual({ main: 'shop', sub: '' });
    expect(appShort(phone, [phone, tablet, driver])).toEqual({ main: 'shop', sub: 'Pixel 9' });
  });

  it('is worked out once per list, and fast for a full one', () => {
    const list = Array.from({ length: 5000 }, (_, i) => by(String(i), i % 2 ? 'android:1' : 'ios:2'));
    const apps = [PHONE, TABLET];
    const start = performance.now();
    const v = appsView(list, apps);
    for (let i = 0; i < 1000; i++) expect(appsView(list, apps)).toBe(v);
    expect(performance.now() - start).toBeLessThan(60 * TIME_SCALE);
  });
});

describe('app: in the filter', () => {
  const list = [by('a', 'android:1'), by('b', 'ios:2'), by('c')];
  const found = (text: string, apps = [PHONE, TABLET]) => ids(filterExchanges(list, { ...EMPTY_FILTERS, text }, undefined, undefined, apps));

  it('the name, the device or the process; a comma is "or"; - turns it around', () => {
    expect(found('app:shop')).toEqual(['a', 'b']);
    expect(found('app:"pixel 9"')).toEqual(['a']);
    expect(found('app:ios:2')).toEqual(['b']);
    expect(found('app:ipad,pixel')).toEqual(['a', 'b']);
    expect(found('app:shop -app:ipad')).toEqual(['a']);
    expect(found('-app:ipad')).toEqual(['a', 'c']); // one without an app isn't the iPad's
    expect(found('app:nobody')).toEqual([]);
  });

  it('works by process for one the host doesn\'t know; without a value it is no filter yet', () => {
    expect(found('app:android', [])).toEqual(['a']);
    expect(parseFilter('app:')).toMatchObject({ empty: true, errors: [] });
  });
});

describe('the chips\' filter', () => {
  const list = [by('a', 'android:1'), by('b', 'ios:2'), by('c')];
  const start = (over: Partial<State['filters']> = {}) => [
    { type: 'host', msgs: [{ type: 'snapshot', exchanges: list, rules: [], status }, { type: 'apps', apps: [PHONE, TABLET] }] satisfies HostMsg[] } as Action,
    { type: 'setFilters', patch: over } as Action,
  ].reduce(reducer, initialState());

  it('shows what these apps sent, any of them', () => {
    const shown = (apps: string[]) => ids(filterExchanges(list, { ...EMPTY_FILTERS, apps }, undefined, undefined, [PHONE, TABLET]));
    expect([shown(['p1']), shown(['p1', 'p2']), shown([])]).toEqual([['a'], ['a', 'b'], ['a', 'b', 'c']]);
    expect([hasActiveFilters({ ...EMPTY_FILTERS, apps: ['p1'] }), hasActiveFilters({ ...EMPTY_FILTERS, apps: [] })]).toEqual([true, false]);
  });

  it('an app the host doesn\'t know any more isn\'t filtered to; the filter object stays the same otherwise', () => {
    const s = start({ apps: ['p1', 'p2'] });
    expect(keptApps(['p1', 'os:macos', 'gone'], [PHONE])).toEqual(['p1', 'os:macos']);
    const same = reducer(s, { type: 'host', msgs: [{ type: 'apps', apps: [PHONE, { ...TABLET, running: false }] }] });
    expect(same.filters).toBe(s.filters);
    expect(reducer(s, { type: 'host', msgs: [{ type: 'apps', apps: [TABLET] }] }).filters.apps).toEqual(['p2']);
    expect(reducer(s, { type: 'host', msgs: [{ type: 'apps', apps: [] }] }).filters.apps).toBeUndefined();
  });

  it('while an opened file is shown the apps still come in, and its own filters aren\'t touched', () => {
    let s = start({ apps: ['p1'] });
    s = reducer(s, { type: 'host', msgs: [{ type: 'openedTraffic', file: { id: 'f', name: 'a.har', kind: 'har', count: 1, skipped: 0, problems: [] }, exchanges: [ex({ id: 'open-f-0' })] }] });
    s = reducer(s, { type: 'host', msgs: [{ type: 'apps', apps: [TABLET] }] });
    expect([s.insight.apps, s.filters.apps]).toEqual([[TABLET], undefined]);
    s = reducer(s, { type: 'showFile' });
    expect(s.filters.apps).toBeUndefined(); // p1 is gone
  });
});

describe('restarts', () => {
  const apps = [info('android:1', 'p1', { running: false }), info('android:9', 'p1'), TABLET];
  const list = [by('a', 'android:1', { run: 'r1' }), by('b', 'ios:2', { run: 'r2' }), by('c', 'android:9', { run: 'r3' }), by('d', 'ios:2', { run: 'r2' }), by('e')];
  list.forEach((e, i) => { e.startedAt = i; });

  it('with two apps one restarts and the other goes on', () => {
    expect(runDividers(list, list, apps).map((d) => [d.index, DIVIDER_TEXT(d, d.app && appLabel(appsView(list, apps).of(d.app)!))]))
      .toEqual([[1, 'shop on iPad started'], [2, 'shop on Pixel 9 restarted']]);
    expect(ids(filterExchanges(list, { ...EMPTY_FILTERS, sinceRestart: true }, undefined, undefined, apps))).toEqual(['b', 'c', 'd', 'e']);
  });
});

describe('the resilience check', () => {
  const list = [by('a', 'android:1', { url: 'https://api.example.com/users/1' }), by('b', 'ios:2', { url: 'https://api.example.com/users/2' }), by('c', 'ios:2', { url: 'https://api.example.com/feed?x=1' })];
  const apps = [PHONE, TABLET, info('macos:3', 'p3', { running: false })];
  const v = appsView(list, apps);
  const [phone, tablet] = v.groups;

  it('is for one that runs: the one the list is filtered to, else the one heard last', () => {
    const running = runningApps(v);
    expect(running).toEqual([phone, tablet]);
    expect(likelyApp(running, v, list, undefined)).toBe(tablet);
    expect(likelyApp(running, v, list, ['p1'])).toBe(phone);
    expect(likelyApp(running, v, list, ['p1', 'p2'])).toBe(tablet);
    expect(likelyApp(running, v, [by('x')], undefined)).toBe(phone);
  });

  it('lists what that app calls: the host names only who called last', () => {
    const c = (route: string, app?: string): FaultCandidate => ({ key: route, method: 'GET', host: 'api.example.com', route, count: 1, ...(app ? { app } : {}) });
    const all = [c('/users/{id}', 'ios:2'), c('/feed', 'ios:2'), c('/old')];
    expect(endpointsOf(phone, all, v, list).map((e) => e.route)).toEqual(['/users/{id}', '/old']);
    expect(endpointsOf(tablet, all, v, list).map((e) => e.route)).toEqual(['/users/{id}', '/feed', '/old']);
  });

  const run = (over: Partial<FaultRun> = {}): FaultRun => ({ state: 'done', restart: false, startedAt: 1, app: 'android:1', endpoints: [{ key: 'k', method: 'GET', host: 'h', route: '/me', cases: { 'error-500': { state: 'ok' } } }], ...over });
  it('what it says at the end names the app when there are several, and an agent that started it', () => {
    expect(faultSummary(run(), 'shop on Pixel 9')).toBe('Resilience check of shop on Pixel 9 done: no app error after 1 bad answer.');
    expect(faultSummary(run({ by: 'agent' }))).toBe('An agent\'s resilience check done: no app error after 1 bad answer.');
    const end = (known: AppInfo[]) => [
      { type: 'snapshot', exchanges: [], rules: [], status }, { type: 'apps', apps: known }, { type: 'faultRun', run: run({ state: 'running' }) }, { type: 'faultRun', run: run() },
    ].reduce((s, m) => reducer(s, { type: 'host', msgs: [m as HostMsg] }), initialState());
    expect(end(apps).notice?.text).toBe('Resilience check of shop on Pixel 9 done: no app error after 1 bad answer.');
    expect(end([PHONE]).notice?.text).toBe('Resilience check done: no app error after 1 bad answer.');
    expect(checkedApp(end([PHONE]), run())).toBeUndefined();
  });

  it('the report names it on its own line, as code', () => {
    expect(faultReport(run(), 'sh`op\n| x')).toMatch(/^App: `[^`\n]*`$/m);
    expect(faultReport(run())).not.toContain('App:');
  });
});
