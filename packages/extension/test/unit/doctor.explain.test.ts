// CONTRACTS §28.1: for every reason a situation where it is named, and one that looks alike where it must not be (or not as certain).
import { describe, expect, it } from 'vitest';
import { explainApps, explainNoTraffic, MAX_ANSWERS, MAX_TEXT } from '../../src/doctor';
import type { AppFact, AppHttpList, LaunchFact, NoTrafficFacts } from '../../src/doctor/facts';
import type { NoTrafficAction, NoTrafficReason } from '../../src/doctor/types';

const NOW = 1_800_000_000_000;
const ALL: NoTrafficAction[] = ['turn-on', 'turn-on-web', 'start-app', 'restart-app', 'reconnect', 'clear-filters', 'show-tunnels', 'show-log', 'guide'];

const facts = (o: Partial<NoTrafficFacts> = {}): NoTrafficFacts => ({ now: NOW, ide: 'vscode', enabled: true, webEnabled: true, launches: [], apps: [], knowsAll: true, requests: 0, panelEmpty: true, can: ALL, ...o });
const app = (o: Partial<AppFact> = {}): AppFact => ({ name: 'shop', device: 'macos', since: NOW - 60_000, up: true, requests: 0, seen: false, unread: [], reach: 'ok', notes: [], ...o });
const list = (o: Partial<AppHttpList> = {}): AppHttpList => ({ keptMs: 40_000, around: [], native: [], failed: 0, pending: 0, through: 0, ...o });
const launch = (o: Partial<LaunchFact> = {}): LaunchFact => ({ at: NOW - 20_000, result: 'skip', started: false, ...o });

/** "reason" for a certain answer, "reason?" for a maybe. */
const said = (f: NoTrafficFacts) => explainNoTraffic(f).map((a) => `${a.reason}${a.certain ? '' : '?'}`);
const one = (a: Partial<AppFact>, f: Partial<NoTrafficFacts> = {}) => said(facts({ ...f, apps: [app(a)] }));

describe('no app runs here', () => {
  it('off: turned off and nothing runs; not when it is on', () => {
    expect(explainNoTraffic(facts({ enabled: false }))).toEqual([
      { reason: 'off', certain: true, text: 'Flutter Intercept is turned off, so apps start without it.', fix: 'Turn it on, then start your app with F5 (Run > Start Debugging).', action: 'turn-on' },
    ]);
    expect(said(facts())).not.toContain('off');
  });

  it('no-app: the one here is certain, the one in a terminal is only ever a maybe', () => {
    const answers = explainNoTraffic(facts());
    expect(answers.map((a) => [a.reason, a.certain, a.action])).toEqual([['no-app', true, 'start-app'], ['no-app', false, undefined]]);
    expect(answers[1].text).toContain('terminal');
    for (const f of [facts(), facts({ knowsAll: false }), facts({ ide: 'other' }), facts({ launches: [launch({ code: 'release' })] })]) {
      for (const a of explainNoTraffic(f)) if (/terminal/.test(a.text)) expect(a.certain).toBe(false);
    }
  });

  it('no-app is not said while an app runs, intercepted or not', () => {
    expect(one({})).not.toContain('no-app');
    expect(one({ skipped: { code: 'release' } })).toEqual(['release']);
  });

  it('a launch that is on its way: only a maybe, and nobody is told to start it again', () => {
    const [a, ...rest] = explainNoTraffic(facts({ launches: [launch({ result: 'rewrite' })] }));
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ reason: 'no-app', certain: false });
    expect(a.action).toBeUndefined();
    // it had its session, which is over; or it never came to anything
    expect(said(facts({ launches: [launch({ result: 'rewrite', started: true })] }))).toEqual(['no-app', 'no-app?']);
    expect(said(facts({ launches: [launch({ result: 'rewrite', at: NOW - 16 * 60_000 })] }))).toEqual(['no-app', 'no-app?']);
  });

  it('the last launch was left alone: named as a maybe, and only the last, and not an hour later', () => {
    const release = launch({ code: 'release' });
    expect(said(facts({ launches: [release] }))).toEqual(['no-app', 'release?', 'no-app?']);
    // a host that isn't told about such apps: maybe it runs, so nobody says that none does
    expect(said(facts({ launches: [release], knowsAll: false }))).toEqual(['release?', 'no-app?']);
    expect(said(facts({ launches: [release, launch({ result: 'rewrite', started: true })] }))).toEqual(['no-app', 'no-app?']);
    expect(said(facts({ launches: [{ ...release, at: NOW - 60 * 60_000 }] }))).toEqual(['no-app', 'no-app?']);
  });

  it('a last launch from when it was off, with a host that only knows its own sessions', () => {
    expect(said(facts({ launches: [launch({ code: 'off' })], knowsAll: false }))).toEqual(['started-before?', 'no-app?']);
    expect(said(facts({ launches: [launch({ code: 'off' })] }))).toEqual(['no-app', 'no-app?']); // here it would be known: it is over
    expect(said(facts({ launches: [launch({ code: 'web-off' })], webEnabled: false, knowsAll: false }))).toEqual(['web-off', 'no-app?']);
  });
});

describe('an app that is not intercepted', () => {
  it.each<[AppFact['skipped'], string, NoTrafficAction | undefined]>([
    [{ code: 'attached' }, 'attached', 'start-app'],
    [{ code: 'release' }, 'release', undefined],
    [{ code: 'test' }, 'test', 'start-app'],
    [{ code: 'web-server' }, 'web-server', undefined],
    [{ code: 'own-browser-profile' }, 'own-browser-profile', undefined],
    [{ code: 'no-lan' }, 'no-lan', 'restart-app'],
    [{ code: 'launch-failed', reason: 'x' }, 'launch-failed', 'show-log'],
    [{ code: 'launch-skipped', reason: 'x' }, 'launch-skipped', 'show-log'],
    [{ code: 'started-before' }, 'started-before', 'restart-app'],
  ])('%j', (skipped, reason, action) => {
    const answers = explainNoTraffic(facts({ apps: [app({ skipped })] }));
    expect(answers.map((a) => [a.reason, a.certain, a.action])).toEqual([[reason, true, action]]);
    // the same app, intercepted: none of it
    expect(one({})).not.toContain(reason);
  });

  it('off and web-off while the setting is off; started-before once it is on, also when only its folder has it on', () => {
    expect(one({ skipped: { code: 'off' } }, { enabled: false })).toEqual(['off']);
    expect(one({ skipped: { code: 'off' } })).toEqual(['started-before']);
    expect(one({ skipped: { code: 'off', on: false } })).toEqual(['off']);
    expect(one({ skipped: { code: 'off', on: true } }, { enabled: false })).toEqual(['started-before']);
    expect(one({ skipped: { code: 'web-off' } }, { webEnabled: false })).toEqual(['web-off']);
    expect(one({ skipped: { code: 'web-off' } })).toEqual(['started-before']);
  });

  it('nobody knows why: unknown, a maybe with the log', () => {
    expect(explainNoTraffic(facts({ apps: [app({ skipped: {} })] }))).toEqual([expect.objectContaining({ reason: 'unknown', certain: false, action: 'show-log' })]);
  });

  it('the text of the log line without folders, addresses and tokens', () => {
    const text = (code: 'launch-failed' | 'launch-skipped', reason: string) => explainNoTraffic(facts({ apps: [app({ skipped: { code, reason } })] }))[0].text;
    expect(text('launch-skipped', 'program does not exist: /Users/Jo Smith/work/shop/lib/dev.dart')).toBe('Flutter Intercept left this app alone: program does not exist: dev.dart.');
    expect(text('launch-failed', "Error: EACCES: permission denied, open 'C:\\Users\\Jo Smith\\shop\\.dart_tool\\x.dart'")).toBe("Flutter Intercept could not prepare this app: EACCES: permission denied, open 'x.dart'.");
    expect(text('launch-failed', '')).toBe('Flutter Intercept could not prepare this app: unknown problem.');
  });
});

describe('the way to the proxy', () => {
  it.each<[AppFact['reach'], string, NoTrafficAction]>([
    ['no-reverse', 'no-reverse', 'reconnect'],
    ['lan-closed', 'lan-closed', 'restart-app'],
    ['old-port', 'started-before', 'restart-app'],
    ['wrong-device', 'wrong-device', 'restart-app'],
  ])('%s', (reach, reason, action) => {
    // what goes to the server directly then is not the fault of the app's code
    const http = list({ around: [{ host: 'api.example', own: false }] });
    expect(explainNoTraffic(facts({ apps: [app({ reach, http })] })).map((a) => [a.reason, a.certain, a.action])).toEqual([[reason, true, action]]);
    for (const other of ['ok', 'unknown'] as const) expect(one({ reach: other })).not.toContain(reason);
  });

  it('wrong-device is not said of an app whose requests came', () => {
    expect(one({ reach: 'wrong-device', seen: true })).toEqual(['nothing-sent?']);
  });

  it('nobody could check: only a maybe, only with a sign of it, and not once a request came', () => {
    const lost: Partial<AppFact> = { device: 'android-device', reach: 'unknown', notes: ['unreachable'] };
    expect(one(lost)).toEqual(['no-reverse?']);
    expect(one({ ...lost, notes: [] })).toEqual(['nothing-sent?']);
    expect(one({ ...lost, reach: 'ok' })).toEqual(['nothing-sent?']);
    expect(one({ ...lost, seen: true })).toEqual(['nothing-sent?']);
    const iphone = explainNoTraffic(facts({ apps: [app({ ...lost, device: 'ios-device' })] }));
    expect(iphone).toEqual([expect.objectContaining({ reason: 'unknown', certain: false, fix: expect.stringContaining('Local Network') })]);
  });
});

describe('requests that went another way', () => {
  it('bypass: with the hosts, and what to look for', () => {
    const [a] = explainNoTraffic(facts({ apps: [app({ http: list({ around: [{ host: 'api.example', own: true }, { host: 'img.example', own: true }] }) })] }));
    expect(a).toEqual({
      reason: 'bypass',
      certain: true,
      text: 'Requests of this app to api.example and img.example go to the server directly, not through Flutter Intercept.',
      fix: 'Look for HttpOverrides or connectionFactory in the code of the app, and leave them out in debug builds.',
      action: 'guide',
    });
  });

  it('not when the list has no such request, or could not be read', () => {
    expect(one({ http: list({ through: 3 }) })).toEqual(['nothing-sent?']);
    expect(one({ http: undefined })).toEqual(['nothing-sent?']);
  });

  it('a phone that may not reach this computer: its code is not blamed for it', () => {
    const around = list({ around: [{ host: 'api.example', own: false }] });
    const phone = (o: Partial<AppFact>) => explainNoTraffic(facts({ apps: [app({ reach: 'unknown', http: around, ...o })] }))[0];
    expect(phone({ device: 'ios-device' })).toMatchObject({ reason: 'bypass', certain: true, fix: expect.stringContaining('Local Network') });
    expect(phone({ device: 'android-device' })).toMatchObject({ reason: 'bypass', action: 'reconnect' });
    // a client of the app's own, or an app that did reach it
    expect(phone({ device: 'android-device', http: list({ around: [{ host: 'api.example', own: true }] }) }).fix).toContain('HttpOverrides');
    expect(phone({ device: 'android-device', seen: true }).fix).toContain('HttpOverrides');
  });

  it('from a background isolate: said so', () => {
    expect(explainNoTraffic(facts({ apps: [app({ http: list({ around: [{ host: 'api.example', own: true, isolate: true }] }) })] }))[0].fix).toContain('background isolate');
  });

  it('an app with traffic, whose other requests go around the proxy', () => {
    const a = app({ requests: 4, seen: true, http: list({ around: [{ host: 'img.example', own: true }], through: 4 }) });
    expect(explainNoTraffic(facts({ apps: [a], requests: 4, panelEmpty: false })).map((x) => x.reason)).toEqual(['bypass', 'filtered']);
    expect(explainNoTraffic(facts({ apps: [a] }))[0].text).toMatch(/^Some requests of this app to img\.example/);
  });

  it('hosts are names: no address, no port, no more than three', () => {
    const text = (hosts: string[]) => explainNoTraffic(facts({ apps: [app({ http: list({ around: hosts.map((host) => ({ host, own: true })) }) })] }))[0].text;
    expect(text(['203.0.113.7'])).toBe('Requests of this app go to the server directly, not through Flutter Intercept.');
    expect(text(['[2001:db8::1]', 'a.example'])).toBe('Requests of this app to a.example go to the server directly, not through Flutter Intercept.');
    expect(text(['a.example', 'b.example', 'c.example', 'd.example'])).toContain('to a.example, b.example and c.example go');
    expect(text(['x'.repeat(63) + '.example', 'evil"<b>.example'])).not.toMatch(/x{61}|evil/);
  });

  it('native-client: with its name; not for an app that uses dart:io', () => {
    expect(explainNoTraffic(facts({ apps: [app({ http: list({ native: ['cronet_http', '', 'Evil <b>'] }) })] }))).toEqual([
      expect.objectContaining({ reason: 'native-client', certain: true, action: 'guide', text: "This app sends requests with a native HTTP client (cronet_http), which doesn't go through Flutter Intercept." }),
    ]);
    expect(one({ native: true })).toEqual(['native-client']);
    expect(explainNoTraffic(facts({ apps: [app({ native: true, http: list({ native: ['cronet_http'], untrusted: ['cronet_http', 'Evil <b>'] }) })] }))).toEqual([
      expect.objectContaining({ reason: 'native-client', certain: true, text: "Requests of a native HTTP client (cronet_http) failed: this app doesn't trust the certificate of Flutter Intercept." }),
    ]);
    expect(one({ http: list() })).not.toContain('native-client');
  });

  it('passthrough: certain only when the connections are surely of this app', () => {
    expect(explainNoTraffic(facts({ apps: [app({ unread: ['bank.example'] })] }))).toEqual([expect.objectContaining({ reason: 'passthrough', certain: true, action: 'show-tunnels', text: 'Connections of this app to bank.example are passed on without being read.' })]);
    expect(one({ unread: ['bank.example'], shared: true })).toEqual(['passthrough?']);
    expect(one({ unread: ['bank.example'], requests: 2, seen: true })).not.toContain('passthrough');
  });

  it('the notes of the entry: maybes', () => {
    expect(one({ notes: ['own-connections'] })).toEqual(['nothing-sent?', 'bypass?']);
    expect(one({ notes: ['grpc'], http: list() })).toEqual(['nothing-sent', 'bypass?']);
    expect(one({ backgroundIsolate: true })).toEqual(['nothing-sent?', 'bypass?']);
  });
});

describe('filtered', () => {
  it('certain only for the empty panel', () => {
    const a = app({ requests: 3, seen: true });
    expect(explainNoTraffic(facts({ apps: [a], requests: 3 }))).toEqual([{ reason: 'filtered', certain: true, text: 'There are 3 requests, but the filters of the panel hide them.', fix: 'Clear the filters.', action: 'clear-filters' }]);
    expect(said(facts({ apps: [a], requests: 3, panelEmpty: false }))).toEqual(['filtered?']);
    expect(explainNoTraffic(facts({ apps: [app({ requests: 1 })], requests: 1 }))[0].text).toBe('There is 1 request, but the filters of the panel hide it.');
  });

  it('not without requests; and an app without any still gets its own answer', () => {
    expect(one({})).not.toContain('filtered');
    expect(said(facts({ requests: 3, apps: [app({ requests: 3, seen: true }), app({ name: 'admin', skipped: { code: 'release' } })] }))).toEqual(['filtered', 'release']);
    // asked elsewhere: the one with traffic is fine, so only the other is explained
    expect(said(facts({ requests: 3, panelEmpty: false, apps: [app({ requests: 3, seen: true }), app({ name: 'admin', skipped: { code: 'release' } })] }))).toEqual(['release']);
  });
});

describe('nothing-sent', () => {
  it('certain when the list of the app is on and empty; it says so of the list, which DevTools can empty', () => {
    const [a] = explainNoTraffic(facts({ apps: [app({ http: list({ keptMs: 41_900 }) })] }));
    expect(a).toMatchObject({ reason: 'nothing-sent', certain: true, text: "The app's own list of HTTP requests, turned on 41 seconds ago, is empty." });
    expect(explainNoTraffic(facts({ apps: [app({ http: list({ keptMs: 125_000 }) })] }))[0].text).toContain('turned on 2 minutes ago');
  });

  it.each<[string, Partial<AppFact>]>([
    ['the list was off', { http: list({ keptMs: 0 }) }],
    ['it was only just turned on', { http: list({ keptMs: 4000 }) }],
    ['the list could not be read', {}],
    ['it has requests that nobody can place', { http: list({ through: 1 }) }],
    ['a background isolate may have sent some', { http: list(), backgroundIsolate: true }],
    ['the page of a browser', { device: 'web' }],
  ])('only a maybe: %s', (_name, a) => {
    expect(one(a)[0]).toBe('nothing-sent?');
    expect(one(a)).not.toContain('nothing-sent');
  });

  it('the debugger holds the app', () => {
    expect(explainNoTraffic(facts({ apps: [app({ stopped: true })] }))).toEqual([expect.objectContaining({ reason: 'nothing-sent', certain: true, fix: 'Press Continue in the debugger.' })]);
    expect(one({ stopped: true, requests: 2, seen: true })).not.toContain('nothing-sent');
  });

  it('still being built; or gone without a word', () => {
    expect(explainNoTraffic(facts({ apps: [app({ up: false })] }))[0]).toMatchObject({ certain: false, text: expect.stringContaining('first build') });
    expect(explainNoTraffic(facts({ apps: [app({ up: false, since: NOW - 60 * 60_000 })] }))[0].text).not.toContain('first build');
  });

  it('a browser: localhost is a maybe of its own, and for no other app', () => {
    expect(one({ device: 'web' })).toEqual(['nothing-sent?', 'bypass?']);
    expect(one({ device: 'macos' })).toEqual(['nothing-sent?']);
  });
});

it('unknown: requests that failed in the app, or wait; not for an app that sent none', () => {
  expect(explainNoTraffic(facts({ apps: [app({ http: list({ failed: 2 }) })] }))).toEqual([expect.objectContaining({ reason: 'unknown', certain: false, text: '2 requests of this app failed before a server was reached.' })]);
  expect(explainNoTraffic(facts({ apps: [app({ http: list({ pending: 1 }) })] }))[0].text).toBe('A request of this app still waits for an answer.');
  expect(one({ http: list() })).toEqual(['nothing-sent']);
});

describe('several apps', () => {
  it('each has its name and its own answer; the same answer is one', () => {
    const f = facts({ apps: [app({ name: 'shop', skipped: { code: 'release' } }), app({ name: 'admin', reach: 'no-reverse' }), app({ name: 'kiosk', skipped: { code: 'release' } })] });
    expect(explainApps(f).map((x) => [x.answer.reason, x.answer.app, x.apps])).toEqual([['release', 'shop, kiosk', [0, 2]], ['no-reverse', 'admin', [1]]]);
    expect(explainNoTraffic(facts({ apps: [app()] }))[0].app).toBeUndefined();
  });

  it('one without traffic beside one with traffic', () => {
    expect(explainNoTraffic(facts({ requests: 5, panelEmpty: false, apps: [app({ requests: 5, seen: true }), app({ name: 'admin', http: list() })] }))).toEqual([expect.objectContaining({ reason: 'nothing-sent', certain: true, app: 'admin' })]);
  });
});

describe('limits', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => app({ name: `app${i}`, http: list({ keptMs: 10_000 + 1000 * i }) }));

  it('at most five, certain ones first, never none', () => {
    const f = facts({ requests: 1, apps: [app({ name: 'maybe' }), app({ name: 'web', device: 'web' }), ...many(8)] });
    const answers = explainNoTraffic(f);
    expect(answers).toHaveLength(MAX_ANSWERS);
    expect(answers.every((a) => a.certain)).toBe(true);
    expect(said(facts({ apps: [app({ name: 'a' }), app({ name: 'b', stopped: true })] }))).toEqual(['nothing-sent', 'nothing-sent?']);
    expect(explainNoTraffic(facts({ apps: [app({ requests: 1, seen: true })], requests: 0, panelEmpty: false }))).toEqual([expect.objectContaining({ reason: 'unknown', certain: false })]);
  });

  it('an action that the host cannot do is left out; the answer stays', () => {
    const [a] = explainNoTraffic(facts({ can: ['turn-on'] }));
    expect(a.reason).toBe('no-app');
    expect('action' in a).toBe(false);
  });

  it('only the last ten launches count', () => {
    const old = launch({ code: 'release' });
    expect(said(facts({ launches: [old, ...Array.from({ length: 10 }, () => launch({ result: 'rewrite', started: true }))] }))).toEqual(['no-app', 'no-app?']);
  });

  it('hostile names and reasons: short, on one line, without a path, an address or a token', () => {
    const evil = `\u202e/Users/jo/secret\n${'9'.repeat(50)} 203.0.113.9 [2001:db8::1] https://u:p@h.example/x?token=abc C:\\Users\\jo\\x \\\\srv\\share\\y ${'z/'.repeat(3000)}`;
    for (const code of ['launch-failed', 'launch-skipped'] as const) {
      for (const a of explainNoTraffic(facts({ apps: [app({ name: evil, skipped: { code, reason: evil } }), app({ name: 'x'.repeat(5000), stopped: true })] }))) {
        expect(a.text.length).toBeLessThanOrEqual(MAX_TEXT);
        expect(a.app!.length).toBeLessThanOrEqual(100);
        expect(a.text).not.toMatch(/[\u0000-\u001f\u202e]|Users|203\.0|2001:|token=abc|srv|https?:|9{20}/);
        expect(a.app).not.toMatch(/[\u0000-\u001f\u202e]/);
      }
    }
  });
});

it('the words: one short sentence, no dash from a typesetter, no word of the trade', () => {
  const skipped = (['off', 'web-off', 'attached', 'release', 'test', 'web-server', 'own-browser-profile', 'no-lan', 'launch-failed', 'launch-skipped', 'started-before'] as const).map((code) => app({ skipped: { code, reason: 'x' } }));
  const others = [
    ...(['no-reverse', 'lan-closed', 'old-port', 'wrong-device'] as const).map((reach) => app({ reach })),
    app({ http: list() }), app({ http: list({ around: [{ host: 'a.example', own: true }] }) }), app({ http: list({ failed: 1 }) }), app({ http: list({ pending: 2 }) }), app({ native: true }), app({ unread: ['a.example'] }),
    app({ device: 'web' }), app({ up: false }), app({ notes: ['grpc', 'own-connections'], backgroundIsolate: true }), app({ stopped: true }),
    ...(['android-device', 'ios-device', 'other'] as const).map((device) => app({ device, reach: 'unknown', notes: ['unreachable'] })),
  ];
  const seen = new Set<NoTrafficReason>();
  const all = [facts(), facts({ enabled: false }), facts({ ide: 'other' }), facts({ requests: 2 }), facts({ launches: [launch({ result: 'rewrite' })] })];
  for (const on of [true, false]) {
    for (const a of [...skipped, ...others]) all.push(facts({ enabled: on, webEnabled: on, apps: [a] }));
    for (const a of skipped) if (a.skipped!.code !== 'started-before') all.push(facts({ enabled: on, webEnabled: on, knowsAll: false, launches: [launch({ code: a.skipped!.code as LaunchFact['code'], reason: 'x' })] }));
  }
  for (const f of all) {
    for (const a of explainNoTraffic(f)) {
      seen.add(a.reason);
      for (const t of [a.text, a.fix ?? 'X.']) {
        expect(t).toMatch(/^[A-Z0-9][^\n]*\.$/);
        expect(t).not.toMatch(/[\u2013\u2014]|proxy port|dart-define|VM service|\bDAP\b|isolate's|undefined|null/);
        expect(t.length).toBeLessThanOrEqual(MAX_TEXT);
      }
    }
  }
  // every reason of the contract is given somewhere
  expect([...seen].sort()).toEqual(['attached', 'bypass', 'filtered', 'lan-closed', 'launch-failed', 'launch-skipped', 'native-client', 'no-app', 'no-lan', 'no-reverse', 'nothing-sent', 'off', 'own-browser-profile', 'passthrough', 'release', 'started-before', 'test', 'unknown', 'web-off', 'web-server', 'wrong-device']);
});
