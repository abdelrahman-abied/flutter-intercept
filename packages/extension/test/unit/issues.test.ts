import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { analyzeTraffic, ISSUE_DEFAULTS, type TrafficIssue } from '../../src/analysis/issues';
import { bestOf, TIME_SCALE } from './timing';

const API = 'https://api.example.com';
const T = 1_760_000_000_000;

/** One finished exchange: `at` / `end` in ms relative to T. */
function x(id: string, method: string, path: string, at: number, end: number, extra: Partial<Exchange> = {}): Exchange {
  return {
    id,
    startedAt: T + at,
    durationMs: end - at,
    method,
    url: path.startsWith('/') ? `${API}${path}` : path,
    requestHeaders: {},
    status: 200,
    responseHeaders: { 'content-type': 'application/json' },
    state: 'completed',
    ...extra,
  };
}
const open = (id: string, method: string, path: string, at: number, extra: Partial<Exchange> = {}): Exchange => {
  const { durationMs: _d, status: _s, responseHeaders: _h, ...rest } = x(id, method, path, at, at);
  return { ...rest, state: 'pending', ...extra };
};
const body = (text: string): Partial<Exchange> => ({ requestBody: { text, encoding: 'utf8' } });
const from = (fn: string, line = 10, appFrame = 1): Partial<Exchange> => ({
  source: { frames: [...Array.from({ length: appFrame }, () => ({ fn: 'DioMixin.fetch', uri: 'package:dio/src/dio_mixin.dart', line: 1 })), { fn, uri: 'package:app/api.dart', line, column: 5 }], appFrame },
});
const n1 = (count: number, step = 50, extra: (i: number) => Partial<Exchange> = () => from('Api.user'), path = (i: number) => `/users/${i}`): Exchange[] =>
  Array.from({ length: count }, (_, i) => x(`u${i}`, 'GET', path(i), i * step, i * step + 30, extra(i)));
const brief = (issues: TrafficIssue[]) => issues.map((i) => `${i.kind} ${i.method} ${i.route} [${i.ids.join(' ')}]`);

describe('duplicates', () => {
  it('leaves out a file read in pieces', () => {
    const piece = (id: string, at: number, headers: Record<string, string>) => x(id, 'GET', '/files/7', at, at + 400, { status: 206, requestHeaders: headers });
    const all = (header: string) => [0, 1, 2, 3].map((i) => piece(`p${i}`, i * 50, { [header]: `bytes=${i * 100}-${i * 100 + 99}` }));
    expect(analyzeTraffic(all('Range'))).toEqual([]);
    expect(analyzeTraffic(all('x-range'))).toHaveLength(1);
  });

  it('reports identical requests that overlap, with what the later ones cost', () => {
    const answer: Partial<Exchange> = { responseBody: { text: 'é123', encoding: 'utf8' } };
    const [i, ...rest] = analyzeTraffic([x('a', 'GET', '/me?v=1', 0, 100, answer), x('b', 'GET', '/me?v=1', 40, 160, answer)]);
    expect(rest).toEqual([]);
    expect(i).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{16}$/),
      kind: 'duplicate', method: 'GET', host: 'api.example.com', route: '/me', count: 2, ids: ['a', 'b'], windowMs: 40, extraMs: 120, extraBytes: 5,
    });
  });

  it('reports a request that repeats one still pending or held at a breakpoint', () => {
    expect(brief(analyzeTraffic([open('a', 'GET', '/me', 0), x('b', 'GET', '/me', 5000, 5100)]))).toEqual(['duplicate GET /me [a b]']);
    expect(brief(analyzeTraffic([open('a', 'GET', '/me', 0, { state: 'paused-response', status: 200 }), open('b', 'GET', '/me', 900)]))).toEqual(['duplicate GET /me [a b]']);
  });

  it('reports a double submit, but not two different submits', () => {
    const post = (id: string, at: number, text: string) => x(id, 'POST', '/orders', at, at + 300, body(text));
    expect(brief(analyzeTraffic([post('a', 0, '{"item":1}'), post('b', 120, '{"item":1}')]))).toEqual(['duplicate POST /orders [a b]']);
    expect(analyzeTraffic([post('a', 0, '{"item":1}'), post('b', 120, '{"item":2}')])).toEqual([]);
    expect(analyzeTraffic([post('a', 0, '{"item":1}'), x('b', 'POST', '/orders', 120, 400)])).toEqual([]);
  });

  it('needs three within the window when they do not overlap', () => {
    const me = (id: string, at: number) => x(id, 'GET', '/me', at, at + 50);
    expect(analyzeTraffic([me('a', 0), me('b', 500)])).toEqual([]);
    expect(brief(analyzeTraffic([me('a', 0), me('b', 900), me('c', 2000)]))).toEqual(['duplicate GET /me [a b c]']);
    expect(analyzeTraffic([me('a', 0), me('b', 900), me('c', 2001)])).toEqual([]);
    expect(analyzeTraffic([me('a', 0), me('b', 60_000), me('c', 120_000)])).toEqual([]);
    expect(analyzeTraffic([me('a', 0), me('b', 500)], { duplicateMin: 2 })).toHaveLength(1);
    expect(analyzeTraffic([me('a', 0), me('b', 900), me('c', 2000)], { duplicateWindowMs: 1000 })).toEqual([]);
  });

  it('does not take a request sent right after the answer for an overlap (the end is recorded a little late)', () => {
    expect(analyzeTraffic([x('a', 'GET', '/me', 0, 103), x('b', 'GET', '/me', 100, 200)])).toEqual([]);
    // a fast local answer still overlaps
    expect(analyzeTraffic([x('a', 'GET', '/me', 0, 4), x('b', 'GET', '/me', 2, 6)])).toHaveLength(1);
  });

  it('is about method, whole URL and body: HEAD, another query or another host is another request', () => {
    expect(analyzeTraffic([x('a', 'GET', '/me', 0, 100), x('b', 'HEAD', '/me', 10, 100), x('c', 'GET', '/me?x=1', 20, 100), x('d', 'GET', 'https://b.example.com/me', 30, 100)])).toEqual([]);
    expect(brief(analyzeTraffic([x('a', 'HEAD', '/me', 0, 100), x('b', 'head', '/me#top', 10, 100)]))).toEqual(['duplicate HEAD /me [a b]']);
  });

  it('treats a request after a failed identical one as its retry', () => {
    for (const failed of [{ status: 500 }, { status: 503 }, { status: 401 }, { status: 408 }, { status: 429 }, { status: undefined, state: 'error' as const, error: 'reset' }, { status: undefined, state: 'blocked' as const }]) {
      const tries = [0, 200, 400, 600].map((at, i) => x(`t${i}`, 'GET', '/me', at, at + 100, i < 3 ? failed : {}));
      expect(analyzeTraffic(tries), JSON.stringify(failed)).toEqual([]);
    }
    // 404 is an answer, not a failure to repeat
    expect(analyzeTraffic([0, 200, 400].map((at, i) => x(`t${i}`, 'GET', '/me', at, at + 100, { status: 404 })))).toHaveLength(1);
  });

  it('reports the overlapping first attempts of an expired token, not the retries after the refresh', () => {
    const list = [
      ...['a1', 'a2', 'a3'].map((id, i) => x(id, 'GET', '/me', i * 10, 100 + i, { status: 401 })),
      x('r', 'POST', '/auth/refresh', 105, 300, body('{"refresh_token":"r"}')),
      ...['b1', 'b2', 'b3'].map((id, i) => x(id, 'GET', '/me', 310 + i, 400)),
    ];
    expect(brief(analyzeTraffic(list))).toEqual(['duplicate GET /me [a1 a2 a3]']);
    // one request, one refresh, one retry
    expect(analyzeTraffic([list[0], list[3], list[4]])).toEqual([]);
  });

  it('lets one failure excuse one retry only', () => {
    expect(brief(analyzeTraffic([x('a', 'GET', '/me', 0, 100, { status: 500 }), x('b', 'GET', '/me', 200, 300), x('c', 'GET', '/me', 210, 300)]))).toEqual(['duplicate GET /me [b c]']);
    // failures long ago don't hide a burst
    expect(brief(analyzeTraffic([x('a', 'GET', '/me', 0, 100, { status: 500 }), ...['b', 'c', 'd'].map((id, i) => x(id, 'GET', '/me', 60_000 + i * 200, 60_100 + i * 200))]))).toEqual(['duplicate GET /me [b c d]']);
  });

  it('does not count 304 answers', () => {
    const poll = [0, 300, 600, 900].map((at, i) => x(`p${i}`, 'GET', '/feed', at, at + 50, i ? { status: 304 } : {}));
    expect(analyzeTraffic(poll)).toEqual([]);
  });

  it('compares truncated bodies by the kept text, the kept length and the declared length', () => {
    const put = (id: string, at: number, text: string, truncated: boolean, length: string) => x(id, 'PUT', '/file', at, 500, { requestBody: { text, encoding: 'utf8', truncated }, requestHeaders: { 'Content-Length': length } });
    expect(analyzeTraffic([put('a', 0, 'aaaa', true, '9'), put('b', 10, 'aaaa', true, '9')])).toHaveLength(1);
    expect(analyzeTraffic([put('a', 0, 'aaaa', true, '9'), put('b', 10, 'aaaa', true, '8')])).toEqual([]);
    expect(analyzeTraffic([put('a', 0, 'aaaa', true, '9'), put('b', 10, 'aaab', true, '9')])).toEqual([]);
    expect(analyzeTraffic([put('a', 0, 'aaaa', true, '4'), put('b', 10, 'aaaa', false, '4')])).toEqual([]);
  });

  it('never answers with the hash of an older exchange that had the same id', () => {
    const pair = (one: string, two: string, at = 0) => [x('same-1', 'POST', '/o', at, at + 100, body(one)), x('same-2', 'POST', '/o', at + 10, at + 100, body(two))];
    expect(analyzeTraffic(pair('{"n":1}', '{"n":1}'))).toHaveLength(1);
    expect(analyzeTraffic(pair('{"n":1}', '{"n":2}'))).toEqual([]); // same ids, times and lengths
    expect(analyzeTraffic(pair('{"n":2}', '{"n":2}'))).toHaveLength(1);
    expect(analyzeTraffic(pair('{"n":2}', '{"n":3}', 5))).toEqual([]);
  });

  it('names the call site only when all share it', () => {
    const at = (id: string, start: number, extra: Partial<Exchange>) => x(id, 'GET', '/me', start, 100, extra);
    const [same] = analyzeTraffic([at('a', 0, {}), at('b', 1, from('Api.me', 12, 3)), at('c', 2, from('Api.me', 12))]);
    expect(same.source).toEqual({ exchangeId: 'b', frame: 3, fn: 'Api.me', location: 'package:app/api.dart:12:5' }); // the trace of `a` isn't there yet
    const [two] = analyzeTraffic([at('a', 0, from('Home.load', 1)), at('b', 1, from('Profile.load', 2))]);
    expect(two).toMatchObject({ count: 2, ids: ['a', 'b'] });
    expect(two.source).toBeUndefined();
  });

  it('keeps one issue per id: a later burst joins it, and its first request is not extra', () => {
    const burst = (n: number, at: number, path = '/me') => [x(`${n}a`, 'GET', path, at, at + 100), x(`${n}b`, 'GET', path, at + 10, at + 100)];
    const once = analyzeTraffic(burst(1, 0));
    const [twice, ...none] = analyzeTraffic([...burst(1, 0), ...burst(2, 30_000)]);
    expect(none).toEqual([]);
    expect(twice).toMatchObject({ id: once[0].id, count: 4, ids: ['1a', '1b', '2a', '2b'], windowMs: 30_010, extraMs: 180 });
    // two ids of one route are one issue too
    expect(brief(analyzeTraffic([...burst(1, 0, '/users/1'), ...burst(2, 5, '/users/2')]))).toEqual(['duplicate GET /users/{id} [1a 2a 1b 2b]']);
  });
});

describe('N+1', () => {
  it('reports one request per id from one call site', () => {
    const [i, ...rest] = analyzeTraffic(n1(5));
    expect(rest).toEqual([]);
    expect(i).toMatchObject({ kind: 'n+1', method: 'GET', host: 'api.example.com', route: '/users/{id}', count: 5, ids: ['u0', 'u1', 'u2', 'u3', 'u4'], windowMs: 200, extraMs: 120 });
    expect(i.source).toEqual({ exchangeId: 'u0', frame: 1, fn: 'Api.user', location: 'package:app/api.dart:10:5' });
    expect(analyzeTraffic(n1(4))).toEqual([]);
    expect(analyzeTraffic(n1(3), { nPlusOneMin: 3 })).toHaveLength(1);
  });

  it('needs ten without a call site', () => {
    expect(analyzeTraffic(n1(9, 50, () => ({})))).toEqual([]);
    const [i] = analyzeTraffic(n1(10, 50, () => ({})));
    expect(i).toMatchObject({ kind: 'n+1', count: 10 });
    expect(i.source).toBeUndefined();
  });

  it('keeps call sites apart', () => {
    expect(analyzeTraffic(n1(8, 50, (i) => from(i % 2 ? 'Api.user' : 'Api.friend', i % 2)))).toEqual([]);
    expect(analyzeTraffic(n1(10, 50, (i) => from('Api.user', i % 2))).map((i) => i.count)).toEqual([5, 5]);
  });

  it('is broken by a gap, not by a slow answer', () => {
    expect(analyzeTraffic(n1(5, 1000))).toHaveLength(1);
    expect(analyzeTraffic(n1(8, 50).map((e, i) => (i < 4 ? e : { ...e, startedAt: e.startedAt + 1100 })))).toEqual([]);
    expect(analyzeTraffic(n1(5, 50).map((e) => ({ ...e, durationMs: 9000 })))).toHaveLength(1);
    // the gap also counts from a duplicate in between
    const users = n1(6, 600);
    const [n, d] = analyzeTraffic([...users, x('dup', 'GET', '/users/2', 1210, 1300, from('Api.user'))]).sort((a, b) => (a.kind < b.kind ? 1 : -1));
    expect(brief([n, d])).toEqual(['n+1 GET /users/{id} [u0 u1 u3 u4 u5]', 'duplicate GET /users/{id} [u2 dup]']);
  });

  it('finds one parameter that varies, unless it is paging', () => {
    const by = (q: (i: number) => string) => analyzeTraffic(n1(6, 50, () => from('Api.posts'), (i) => `/posts?${q(i)}`));
    expect(brief(by((i) => `userId=${i}&expand=author`))).toEqual(['n+1 GET /posts [u0 u1 u2 u3 u4 u5]']);
    expect(brief(by((i) => `expand=author&userId=${i}&page=${i}`))).toHaveLength(1);
    for (const p of ['page', 'offset', 'cursor', 'limit', 'skip', 'after', 'before', 'start', 'PAGE', 'pageToken', 'page_size', 'page%5Bnumber%5D']) expect(by((i) => `${p}=${i * 20}&sort=asc`), p).toEqual([]);
    expect(by((i) => `userId=${i}&seen=${i * 7}`)).toEqual([]); // two parameters
    expect(by((i) => `userId=${i % 4}&page=${i}`)).toEqual([]); // six URLs, four users
    // the odd one out doesn't hide the others, and isn't listed
    expect(brief(by((i) => (i === 3 ? 'userId=3&draft=1' : `userId=${i}`)))).toEqual(['n+1 GET /posts [u0 u1 u2 u4 u5]']);
  });

  it.each(['q', 'searchTerm', 'keyword'])('is not searching while the user types (%s)', (name) => {
    expect(analyzeTraffic(n1(8, 150, undefined, (i) => `/products?${name}=${'shirt123'.slice(0, i + 1)}&lang=en`))).toEqual([]);
  });

  it('is not paging below an id, nor the same URL again and again', () => {
    expect(analyzeTraffic(n1(8, 50, () => from('Api.posts'), (i) => `/users/7/posts?page=${i}`))).toEqual([]);
    expect(brief(analyzeTraffic(n1(8, 50, () => from('Api.posts'), (i) => `/users/${i}/posts?page=1`)))).toHaveLength(1);
    expect(analyzeTraffic(n1(8, 900, () => from('Api.status'), () => '/jobs/7')).map((i) => i.kind)).toEqual(['duplicate']);
  });

  // REVIEW-17 #9
  it.each(['_', 'cb', 'nonce', 'cacheBuster'])('a parameter that only gets past a cache (%s) is no id: the requests are duplicates', (name) => {
    expect(brief(analyzeTraffic(n1(4, 300, undefined, (i) => `/status?${name}=r${i}`)))).toEqual(['duplicate GET /status [u0 u1 u2 u3]']);
    expect(brief(analyzeTraffic(n1(6, 50, undefined, (i) => `/posts?userId=${i}&${name}=r${i}`)))).toEqual(['n+1 GET /posts [u0 u1 u2 u3 u4 u5]']);
  });

  it('`t` and `ts` are cache busters only when they hold a time', () => {
    expect(analyzeTraffic(n1(6, 300, undefined, (i) => `/status?ts=${T + i * 300}`)).map((i) => i.kind)).toEqual(['duplicate']);
    expect(analyzeTraffic(n1(6, 300, undefined, (i) => `/translate?t=${i}`)).map((i) => i.kind)).toEqual(['n+1']);
  });

  it('page numbers in the path are paging', () => {
    expect(analyzeTraffic(n1(8, 50, undefined, (i) => `/items/page/${i}`))).toEqual([]);
    expect(analyzeTraffic(n1(8, 50, undefined, (i) => `/items/${i}/page/1`))).toHaveLength(1);
  });

  it('keeps GraphQL operations apart', () => {
    const op = (operationName: string): Partial<Exchange> => ({ ...body(`{"query":"query ${operationName} { x }"}`), graphql: { operationName, operationType: 'query' } as Exchange['graphql'] });
    const issues = analyzeTraffic([x('a1', 'POST', '/graphql', 0, 100, op('A')), x('b1', 'POST', '/graphql', 1, 100, op('B')), x('a2', 'POST', '/graphql', 2, 100, op('A')), x('b2', 'POST', '/graphql', 3, 100, op('B'))]);
    expect(brief(issues).sort()).toEqual(['duplicate POST /graphql (A) [a1 a2]', 'duplicate POST /graphql (B) [b1 b2]']);
    expect(new Set(issues.map((i) => i.id)).size).toBe(2);
    expect(brief(analyzeTraffic([x('p', 'POST', '/graphql', 0, 100, op('<b>x')), x('q', 'POST', '/graphql', 1, 100, op('<b>x'))]))).toEqual(['duplicate POST /graphql [p q]']);
  });

  it('gives an exchange to one issue only: duplicate wins', () => {
    const twice = n1(6).flatMap((e) => [e, { ...e, id: `${e.id}b`, startedAt: e.startedAt + 5 }]);
    const issues = analyzeTraffic(twice);
    expect(issues.map((i) => [i.kind, i.count])).toEqual([['duplicate', 12]]);
  });
});

describe('what is considered', () => {
  it('leaves out other senders, browser traffic, streams, tunnels, preflights and media', () => {
    const many = (extra: Partial<Exchange>, path = '/me') => Array.from({ length: 4 }, (_, i) => x(`m${i}`, 'GET', path, i, 100, extra));
    expect(analyzeTraffic(many({}))).toHaveLength(1);
    for (const extra of [
      { initiator: 'agent' }, { initiator: 'editor', resentFrom: 'a' }, { browserInternal: true }, { kind: 'websocket' }, { kind: 'sse' }, { kind: 'grpc' }, { kind: 'tunnel' }, { method: 'OPTIONS' }, { method: 'options' },
      ...['image/png', 'IMAGE/SVG+XML; charset=utf-8', 'video/mp4', 'audio/mpeg', 'font/woff2', 'application/font-woff', 'application/x-font-ttf'].map((t) => ({ responseHeaders: { 'Content-Type': t } })),
      { responseHeaders: { 'content-type': ['image/png'] } },
    ] as Partial<Exchange>[]) expect(analyzeTraffic(many(extra)), JSON.stringify(extra)).toEqual([]);
    // images that are still loading
    expect(analyzeTraffic(Array.from({ length: 12 }, (_, i) => open(`i${i}`, 'GET', `/photos/${i}/thumb.png?w=80`, i)))).toEqual([]);
    expect(analyzeTraffic(many({}, '/report.png'))).toHaveLength(1); // the type says JSON
  });

  it('gives the same result for any order, newest issue first, and at most maxIssues', () => {
    const list = [...n1(5), x('a', 'GET', '/me', 9000, 9100), x('b', 'GET', '/me', 9010, 9100), x('c', 'GET', '/old', 0, 100), x('d', 'GET', '/old', 1, 100)];
    const issues = analyzeTraffic(list);
    expect(issues.map((i) => i.route)).toEqual(['/me', '/users/{id}', '/old']);
    expect(analyzeTraffic([...list].reverse())).toEqual(issues);
    expect(analyzeTraffic(list, { maxIssues: 1 })).toEqual(issues.slice(0, 1));
    expect(analyzeTraffic([])).toEqual([]);
    expect(ISSUE_DEFAULTS).toEqual({ duplicateMin: 3, duplicateWindowMs: 2000, nPlusOneMin: 5, nPlusOneGapMs: 1000, maxIssues: 100 });
  });

  it('counts all of a large issue and lists the 200 oldest', () => {
    const [i] = analyzeTraffic(n1(3000, 2));
    expect(i).toMatchObject({ kind: 'n+1', count: 3000 });
    expect(i.ids).toHaveLength(200);
    expect(i.ids[0]).toBe('u0');
  });
});

describe('safety', () => {
  it('shows no query values, user info or secrets of the path', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    const issues = analyzeTraffic([
      x('a', 'GET', `https://ann:hunter2@API.example.com:443/reset/${jwt}/x?token=t0ps3cret`, 0, 100),
      x('b', 'GET', `https://ann:hunter2@api.example.com/reset/${jwt}/x?token=t0ps3cret`, 1, 100),
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ host: 'api.example.com', route: '/reset/[redacted]/x' });
    expect(JSON.stringify(issues)).not.toMatch(/hunter2|ann|t0ps3cret|eyJ/);
  });

  it('survives hostile input', () => {
    const pairs = (url: string, extra: Partial<Exchange> = {}) => [x('p', 'GET', url, 0, 100, extra), x('q', 'GET', url, 1, 100, extra)];
    for (const url of ['', 'not a url', '//x/y', 'ftp://h/x', 'https://', 'https://user:pa/ss@host/x', 'https://user:pass\\@host/x', 'https://ex ample/x', 'https://[::1/x', 'javascript:alert(1)']) expect(analyzeTraffic([x('p', 'GET', 'https://a/', 0, 9), ...pairs(url).map((e) => ({ ...e, url }))]), url).toEqual([]);
    expect(analyzeTraffic(pairs('https://[::1]:8080/%E0%A4%A/x'))[0]).toMatchObject({ host: '[::1]:8080', route: '/%E0%A4%A/x' });
    expect(analyzeTraffic(pairs(`/${'a/'.repeat(1500)}`))[0].route.length).toBeLessThan(600);
    expect(analyzeTraffic(pairs(`/${'a/'.repeat(5000)}`))).toEqual([]); // too long to look at every second

    const proto = JSON.parse('{"__proto__":"image/png","constructor":"x"}') as Record<string, string>;
    expect(analyzeTraffic(pairs('/__proto__?__proto__=1&constructor=2', { requestHeaders: proto, responseHeaders: proto }))).toHaveLength(1);
    expect(brief(analyzeTraffic(n1(5, 10, () => from('__proto__'), (i) => `/p?__proto__=${i}`)))).toHaveLength(1);

    const odd = [null, undefined, {}, { id: 1 }, x('n', 'GET', '/me', NaN, 1), { ...x('m', 'GET', '/me', 0, 1), method: 7 }, { ...x('s', 'GET', '/me', 0, 1), source: { frames: null, appFrame: 3 } }, { ...x('s2', 'GET', '/me', 5000, 5001), source: { frames: [], appFrame: -1 }, responseHeaders: null, requestHeaders: null, requestBody: { text: 5 } }];
    expect(analyzeTraffic(odd as unknown as Exchange[])).toEqual([]);
    const same = x('one', 'GET', '/me', 0, 100);
    expect(analyzeTraffic([same, { ...same }])).toEqual([]); // one exchange listed twice
    expect(analyzeTraffic(n1(5), { nPlusOneMin: NaN, duplicateMin: -4, maxIssues: undefined })).toHaveLength(1);
  });

  it('stays fast with huge queries', async () => {
    const big = Array.from({ length: 14 }, (_, i) => `k${i}=${'v'.repeat(250)}`).join('&');
    const list = n1(500, 1, () => from('Api.q'), (i) => `/q?${big}&userId=${i}`);
    const wide = n1(500, 1, () => from('Api.w'), (i) => `/w?${Array.from({ length: 300 }, (_, j) => `p${j}=${i}`).join('&')}`).map((e) => ({ ...e, id: `w${e.id}` }));
    expect(analyzeTraffic([...list, ...wide]).map((i) => [i.route, i.count])).toEqual([['/q', 500]]);
    expect(await bestOf(() => analyzeTraffic([...list, ...wide]))).toBeLessThan(500 * TIME_SCALE);
  });

  it('analyses 1 000 exchanges with 2 KB bodies well under 50 ms', async () => {
    const pad = 'x'.repeat(2000);
    const make = () =>
      Array.from({ length: 1000 }, (_, i) =>
        i % 2
          ? x(`e${i}`, 'POST', '/graphql', i * 20, i * 20 + 80, { ...body(`{"q":"${pad}","n":${10_000 + (i % 50 < 4 ? 1 : i)}}`), ...from('Api.query'), responseBody: { text: `{"a":"${pad}"}`, encoding: 'utf8' } })
          : x(`e${i}`, 'GET', `/users/${i % 300}/posts?page=1`, i * 20, i * 20 + 80, { ...from('Api.posts'), responseBody: { text: `{"a":"${pad}"}`, encoding: 'utf8' } }),
      );
    const list = make();
    const t0 = performance.now();
    const issues = analyzeTraffic(list);
    const first = performance.now() - t0;
    expect(issues.map((i) => i.kind).sort()).toEqual(['duplicate', 'n+1']);
    const warm = await bestOf(() => analyzeTraffic(list.map((e) => ({ ...e }))), 10); // new snapshots, as the host gets them
    console.log(`analyzeTraffic, 1000 exchanges with 2 KB bodies: first ${first.toFixed(1)} ms, warm ${warm.toFixed(1)} ms (target 10 ms)`);
    expect(warm).toBeLessThan(50 * TIME_SCALE);
  });
});
