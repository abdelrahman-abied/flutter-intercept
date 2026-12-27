// CONTRACTS §26.9: which endpoints the resilience check offers, and that a rule matches one of them and nothing else.
import { describe, expect, it } from 'vitest';
import type { Exchange, RuleAction } from '@flutter-intercept/proxy';
import { applyOps } from '@flutter-intercept/proxy/jsonpath';
import { compileRules, findRule, matches } from '@flutter-intercept/proxy/rules';
import { isIdSegment, routeTemplate } from '../../src/codegen/route';
import { BROKEN_JSON, caseApplies, changedFromRecorded, checkRule, endpointKeyOf, faultCandidates, planEndpoints } from '../../src/faults/plan';
import { FAULT_CASES, isCheckRuleId, report, type FaultRun } from '../../src/faults';
import { expectWithin } from './timing';

let n = 0;
const get = (url: string, over: Partial<Exchange> = {}): Exchange => ({
  id: `e${++n}`, startedAt: 1000 + n, durationMs: 5, method: 'GET', url, requestHeaders: {}, status: 200, responseHeaders: { 'content-type': 'application/json' },
  responseBody: { text: '{"id":1,"name":"Ann"}', encoding: 'utf8' }, state: 'completed', ...over,
});
const body = (text: string, over: Partial<Exchange> = {}) => get('https://api.example.com/x', { responseBody: { text, encoding: 'utf8' }, ...over });
const plan = (list: Exchange[]) => planEndpoints(list, faultCandidates(list).map((c) => c.key));
const matchOf = (...urls: string[]) => plan(urls.map((u) => get(u)))[0].match;

describe('what is offered', () => {
  it("the app's own GETs with a 2xx JSON answer, by route, the last called first", () => {
    const list = [
      get('https://api.example.com/users/1?x=1'),
      get('https://api.example.com/users/2'),
      get('https://API.example.com:443/users/3', { status: 500 }),
      get('https://api.example.com/orders?page=2'),
      get('http://api.example.com:8080/orders'),
      get('https://api.example.com/orders/'),
    ];
    const c = faultCandidates([...list].reverse()); // in any order
    expect(c.map((x) => [x.method, x.host, x.route, x.count])).toEqual([
      ['GET', 'api.example.com', '/orders/', 1],
      ['GET', 'api.example.com:8080', '/orders', 1],
      ['GET', 'api.example.com', '/orders', 1],
      ['GET', 'api.example.com', '/users/{id}', 3],
    ]);
    expect(new Set(c.map((x) => x.key)).size).toBe(4);
    expect(Object.keys(c[0]).sort()).toEqual(['count', 'host', 'key', 'method', 'route']);
  });

  it('names the app that called it last, of the calls that say whose they are (CONTRACTS §27.2)', () => {
    const list = [get('https://api.example.com/a', { app: 'android:1' }), get('https://api.example.com/a', { app: 'ios:2' }), get('https://api.example.com/a'), get('https://api.example.com/b')];
    for (const l of [list, [...list].reverse()]) expect(faultCandidates(l).map((c) => [c.route, c.app, 'app' in c])).toEqual([['/b', undefined, false], ['/a', 'ios:2', true]]);
  });

  it.each<[string, Partial<Exchange>]>([
    ['POST', { method: 'POST' }],
    ['HEAD', { method: 'HEAD' }],
    ['404', { status: 404 }],
    ['no answer yet', { state: 'pending', status: undefined }],
    ['no body', { status: 204, responseBody: undefined }],
    ['an empty body', { responseBody: { text: ' \n', encoding: 'utf8' } }],
    ['an image', { responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: 'AAAA', encoding: 'base64' } }],
    ['a page', { responseHeaders: { 'content-type': 'text/html' }, responseBody: { text: '<html></html>', encoding: 'utf8' } }],
    ['text', { responseHeaders: { 'content-type': 'text/plain' }, responseBody: { text: 'ok', encoding: 'utf8' } }],
    ['a body the panel got left out', { responseBody: { text: '', encoding: 'utf8', omitted: true, bytes: 9000, head: '{' } }],
    ['sent from the editor', { initiator: 'editor' }],
    ['sent by an agent', { initiator: 'agent' }],
    ['the browser itself', { browserInternal: true }],
    ['a WebSocket', { kind: 'websocket' }],
    ['an event stream', { kind: 'sse' }],
    ['past the proxy', { captured: 'vm-profile' }],
    ['an answer of the check itself', { matchedRuleId: 'fault-check-x-1' }],
    ['a GraphQL operation without a name', { graphql: { operationType: 'query' } }],
    ['a GraphQL batch', { graphql: { operationName: 'A', batch: 2 } }],
  ])('not offered: %s', (_name, over) => {
    expect(faultCandidates([get('https://api.example.com/x', over)])).toEqual([]);
  });

  it.each(['ftp://a.example.com/x', 'https://user:pw@a.example.com/x', 'https://a.example.com/{id}', 'https://a.example.com/a*b', 'https://a.example.com/a\\b', 'https:///x', 'nonsense', '', `https://a.example.com/${'x'.repeat(5000)}`])('not offered: %s', (url) => {
    expect(faultCandidates([get(url)])).toEqual([]);
    expect(endpointKeyOf(get(url))).toBeUndefined();
  });

  it('JSON under another type, or none', () => {
    for (const type of ['application/problem+json; charset=utf-8', 'text/json', 'text/plain', undefined]) {
      expect(faultCandidates([get('https://a.example.com/x', { responseHeaders: type ? { 'Content-Type': type } : {} })]), String(type)).toHaveLength(1);
    }
  });

  it('at most 30; a secret in the path is not shown', () => {
    expect(faultCandidates(Array.from({ length: 40 }, (_, i) => get(`https://a.example.com/p-${'abcdefghij'[i % 10]}${'xyzw'[Math.floor(i / 10)]}`)))).toHaveLength(30);
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
    const [c] = faultCandidates([get(`https://a.example.com/magic/${jwt}`)]);
    expect(c.route).toMatch(/^\/magic\//);
    expect(JSON.stringify(c)).not.toContain(jwt);
  });

  it('1 000 requests take a moment', async () => {
    const list = Array.from({ length: 1000 }, (_, i) => get(`https://a.example.com/r${i % 60}/x/${i}`, { responseBody: { text: `{"a":"${'x'.repeat(50_000)}"}`, encoding: 'utf8' } }));
    await expectWithin(() => faultCandidates(list), 40);
  });
});

describe('a rule matches its endpoint and nothing else', () => {
  it.each<[string[], string[], string[]]>([
    [
      ['https://api.example.com/users/42'],
      ['https://api.example.com/users/7', 'https://api.example.com/users/-1?expand=all', 'https://api.example.com/users/42?'],
      ['https://api.example.com/users/me', 'https://api.example.com/users/', 'https://api.example.com/users', 'https://api.example.com/users/42/', 'https://api.example.com/users/42/posts', 'https://api.example.com/users/4a', 'https://api.example.com/Users/42',
        'http://api.example.com/users/42', 'https://api.example.com:8443/users/42', 'https://apiXexample.com/users/42', 'https://api.example.com.evil.example/users/42', 'https://evil.example/?u=https://api.example.com/users/42', 'wss://api.example.com/users/42'],
    ],
    [
      ['https://api.example.com/a/3f2504e0-4f89-41d3-9a0c-0305e82c3301/b/12'],
      ['https://api.example.com/a/7c9e6679-7425-40de-944b-e07fc1f90ae7/b/1?q=1', 'https://api.example.com/a/01ARZ3NDEKTSV4RRFFQ69G5FAV/b/3'],
      ['https://api.example.com/a/latest/b/12', 'https://api.example.com/a/a-long-name-without-digits/b/12', 'https://api.example.com/a/7c9e6679-7425-40de-944b-e07fc1f90ae7/b/new', 'https://api.example.com/a/7c9e6679-7425-40de-944b-e07fc1f90ae7/x/b/12'],
    ],
    [
      ['https://api.example.com/c/9f1c2ab4', 'https://api.example.com/c/17'],
      ['https://api.example.com/c/deadbee1', 'https://api.example.com/c/99'],
      ['https://api.example.com/c/deadbeef', 'https://api.example.com/c/archived', 'https://api.example.com/c/9f1c2ab'],
    ],
    [['https://api.example.com/'], ['https://api.example.com/?a=1'], ['https://api.example.com/a', 'https://api.example.com', 'https://api.example.com//']],
    [['http://127.0.0.1:3000/a.b/(c)+d'], ['http://127.0.0.1:3000/a.b/(c)+d?x'], ['http://127.0.0.1:3000/aXb/(c)+d', 'http://127.0.0.1:3000/a.b/(c)d', 'http://127.0.0.1:30001/a.b/(c)+d']],
  ])('%j', (seen, yes, no) => {
    const m = matchOf(...seen);
    for (const u of [...seen, ...yes]) expect(matches(m, 'GET', u), u).toBe(true);
    for (const u of no) expect(matches(m, 'GET', u), u).toBe(false);
    for (const method of ['POST', 'HEAD', 'OPTIONS', 'CONNECT']) expect(matches(m, method, seen[0])).toBe(false);
  });

  it('random URLs: what it matches always has the same origin and route', () => {
    let seed = 7;
    const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % k;
    const parts = ['users', 'me', '42', '-7', '1', '9f1c2ab4', 'deadbeef', 'abcdefabcdefabcd', '3f2504e0-4f89-41d3-9a0c-0305e82c3301', '00000000-0000-0000-0000-000000000000', '01ARZ3NDEKTSV4RRFFQ69G5FAV', 'dGhpcyBpcyAx0A==', 'dGhpcyBpcyAx%3D', 'a-very-long-segment-name', 'v1', '', 'a.b', '%7Bid%7D', '4%32', 'x'.repeat(120), `${'9'.repeat(120)}`, `a1${'b'.repeat(120)}`, 'é'];
    const url = () => `${['https://a.example.com', 'http://a.example.com', 'https://b.example.com:8443'][rnd(3)]}${Array.from({ length: 1 + rnd(4) }, () => `/${parts[rnd(parts.length)]}`).join('')}${['', '?q=1', '?a=/users/42'][rnd(3)]}`;
    const key = (u: string) => `${new URL(u).origin} ${routeTemplate(u.replace(/^[a-z]+:\/\/[^/]*/, ''))}`;
    const urls = [...new Set(Array.from({ length: 1500 }, url))];
    const planned = plan(urls.map((u) => get(u)));
    expect(planned).toHaveLength(30);
    for (const p of planned) {
      const own = urls.filter((u) => matches(p.match, 'GET', u));
      expect(new Set(own.map(key)).size, p.match.url).toBe(1);
      expect(own.every((u) => endpointKeyOf(get(u)) === p.key)).toBe(true);
      // the rule index of the proxy (§24.5) finds it for the same URLs
      const rules = compileRules([{ id: 'a', enabled: true, match: p.match, action: { kind: 'cors' } }]);
      expect(urls.filter((u) => findRule(rules, 'GET', u))).toEqual(own);
    }
  });

  it('each kind of id only matches what the route calls an id', () => {
    for (const seen of ['42', '3f2504e0-4f89-41d3-9a0c-0305e82c3301', '9f1c2ab4']) {
      const m = matchOf(`https://a.example.com/${seen}`);
      for (const s of ['0', '-', '--1', '1-', 'a1', 'abc12345', 'abcdefgh', 'abcdef12', 'a_1_b_2_c_3_d_4_e', '1111111111111111', 'aaaaaaaaaaaaaaaa', 'aaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaa1=', '________________', 'zzzzzzzzzzzzzzz1===']) {
        if (matches(m, 'GET', `https://a.example.com/${s}`)) expect(isIdSegment(s), `${seen}: ${s}`).toBe(true);
      }
    }
  });

  it('an address too long for a rule regex: the one the app called last', () => {
    const long = `https://api.example.com/${'a-long-name/'.repeat(25)}`;
    const m = matchOf(`${long}41`, `${long}42?page=1`);
    expect(matches(m, 'GET', `${long}42?page=2`)).toBe(true);
    expect(matches(m, 'GET', `${long}42`)).toBe(false); // less than the endpoint, never more
    expect(matches(m, 'GET', `${long}421?page=1`)).toBe(false);
    expect(matches(matchOf(`${long}42`), 'GET', `${long}421`)).toBe(false);
  });

  it('GraphQL over GET: one operation', () => {
    const url = (op: string) => `https://a.example.com/graphql?query=${encodeURIComponent(`query ${op} { me { id } }`)}&operationName=${op}`;
    const list = ['GetUser', 'GetCart'].map((op) => get(url(op), { graphql: { operationName: op, operationType: 'query' } }));
    const [cart, user] = plan(list);
    expect([cart.route, user.route]).toEqual(['/graphql (GetCart)', '/graphql (GetUser)']);
    expect(matches(user.match, 'GET', url('GetUser'))).toBe(true);
    expect(matches(user.match, 'GET', url('GetCart'))).toBe(false);
  });
});

describe('the bad answers', () => {
  const actions = (e: Exchange, older: Exchange[] = []) => {
    const [p] = plan([...older, e]);
    return Object.fromEntries(FAULT_CASES.map((c) => [c, caseApplies(p, c) ? checkRule(p, c, '1')!.action : undefined])) as Record<(typeof FAULT_CASES)[number], RuleAction | undefined>;
  };
  const after = (text: string, a: RuleAction | undefined) => (a?.kind === 'mutate' ? applyOps(JSON.parse(text), a.ops).value : a);

  it('made up here: status, delay; once', () => {
    const a = actions(body('{"a":1}'));
    expect(a['error-500']).toMatchObject({ kind: 'mock', status: 500, headers: { 'content-type': 'application/json' } }); // no-store: the proxy's part
    expect(a.unauthorized).toMatchObject({ kind: 'mock', status: 401 });
    expect(a.timeout).toMatchObject({ kind: 'mock', status: 504, delayMs: 35_000 });
    expect(a.offline).toEqual({ kind: 'fault', fault: 'dns' });
    expect(a['broken-json']).toEqual({ kind: 'mock', status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"resilienceCheck": [1, 2,' });
    expect(() => JSON.parse(BROKEN_JSON)).toThrow(); // it ends in the middle; what Dart says of it: errors.link.test.ts
    const rule = checkRule(plan([body('{"a":1}')])[0], 'offline', 'x')!;
    expect(rule).toMatchObject({ enabled: true, times: 2, name: 'Resilience check: offline' }); // once more for a browser that resends
    for (const c of ['error-500', 'unauthorized', 'timeout', 'empty', 'null-fields', 'wrong-types', 'broken-json'] as const) expect(checkRule(plan([body('{"a":1}')])[0], c, 'x')!.times).toBe(1);
    expect(isCheckRuleId(rule.id)).toBe(true);
    expect(isCheckRuleId('r1')).toBe(false);
  });

  it.each<[string, unknown, unknown]>([
    ['{"id":1,"name":"A","tags":["x"]}', {}, { id: null, name: null, tags: null }],
    ['{"items":[{"id":1}],"total":1}', { items: [], total: 1 }, { items: null, total: null }],
    ['{"data":{"items":[{"id":1}],"page":1},"ok":true}', { data: { items: [], page: 1 }, ok: true }, { data: null, ok: null }],
    ['{"odd key":[{"id":1}]}', { 'odd key': [] }, { 'odd key': null }],
    ['[{"id":1,"a":{"b":2}},{"id":2}]', [], [{ id: null, a: null }, { id: null }]],
    ['[1,2]', [], undefined],
    ['[]', undefined, undefined],
    ['{}', undefined, undefined],
    ['{"a":null}', {}, undefined],
  ])('%s', (text, empty, nulls) => {
    const a = actions(body(text));
    expect(after(text, a.empty)).toEqual(empty);
    expect(after(text, a['null-fields'])).toEqual(nulls);
  });

  it('text that is no object or list, or broken, has neither', () => {
    for (const text of ['"ok"', '5', 'null', '{"a":']) {
      const a = actions(get('https://api.example.com/x', { responseBody: { text, encoding: 'utf8' } }));
      expect([a.empty, a['null-fields'], a['wrong-types']]).toEqual([undefined, undefined, undefined]);
      expect(a['error-500']).toBeDefined();
    }
  });

  it('an empty list now, items before: the older answer tells the form', () => {
    expect(after('{"items":[{"id":1}]}', actions(body('{"items":[]}'), [body('{"items":[{"id":1}]}')]).empty)).toEqual({ items: [] });
    expect(after('[{"id":1}]', actions(body('[]'), [body('[{"id":1}]')])['null-fields'])).toEqual([{ id: null }]);
  });

  it('an answer that was only kept in part is judged by how it starts', () => {
    const cut = (text: string) => actions(get('https://api.example.com/x', { responseBody: { text, encoding: 'utf8', truncated: true } }));
    expect(after('[{"id":1}]', cut('[{"id":1},{"i')['null-fields'])).toEqual([{ id: null }]);
    expect(after('{"a":1}', cut('{"a":1,"b').empty)).toEqual({});
  });

  it('so is one that went through a rule of the user: behind ours a mapRemote would go to the wrong server', () => {
    const mapped = actions(body('{"id":1.0}', { state: 'completed', matchedRuleId: 'staging', status: 200 }));
    expect(mapped['null-fields']).toMatchObject({ kind: 'mock', status: 200, body: '{"id":null}' });
    expect(mapped.empty).toMatchObject({ kind: 'mock', body: '{}' });
    expect(actions(body('{"id":1.0}', { state: 'completed', status: 200 })).empty).toMatchObject({ kind: 'mutate' });
  });

  it('a mocked answer is changed here: no request goes to a server that may not exist', () => {
    const mocked = (text: string) => actions(body(text, { state: 'mocked', matchedRuleId: 'r1', status: 201 }));
    const text = (a: RuleAction | undefined) => (a?.kind === 'mock' ? a.body : a);
    const wrapped = mocked('{"total": 3.0, "items": [{"id": 1}], "big": 12345678901234567890}');
    expect(wrapped.empty).toMatchObject({ kind: 'mock', status: 201 });
    expect(text(wrapped.empty)).toBe('{"total": 3.0, "items": [], "big": 12345678901234567890}'); // numbers as written
    expect(text(wrapped['null-fields'])).toBe('{"total":null,"items":null,"big":null}');
    expect(text(mocked('[{"id":1,"p":1.0},2.0]')['null-fields'])).toBe('[{"id":null,"p":null},2.0]');
    expect(text(mocked('{"a":1}').empty)).toBe('{}');
    expect(text(mocked('{"__proto__":1,"a":2}')['null-fields'])).toBe('{"__proto__":null,"a":null}');
  });
});

describe('wrong types (CONTRACTS §28.4)', () => {
  const action = (...newestLast: Exchange[]) => plan(newestLast)[0].changed['wrong-types'];
  /** The real answer `text` as the app gets it. */
  const change = (text: string, a: RuleAction | undefined) => (a?.kind === 'mutate' ? applyOps(JSON.parse(text), a.ops).value : a);
  const wrong = (text: string) => change(text, action(body(text)));
  const mock = (text: string, over: Partial<Exchange> = {}) => body(text, { state: 'mocked', matchedRuleId: 'r1', ...over });
  const textOf = (a: RuleAction | undefined) => (a?.kind === 'mock' ? a.body : a);

  it.each<[string, unknown]>([
    ['{"s":"a","i":1,"d":1.5,"t":true,"f":false,"l":["x"],"o":{"a":1},"n":null}', { s: 1, i: 'text', d: 'text', t: 'text', f: 'text', l: {}, o: [], n: null }],
    ['[{"id":1,"o":{"b":"x"}},{"id":2,"o":{}}]', [{ id: 'text', o: [] }, { id: 'text', o: [] }]],
    ['{"items":[{"id":1}],"total":1}', { items: {}, total: 'text' }], // the scope of `null-fields`: not the items inside
    ['{"odd key.[*]":"x","":2,"it\'s":"y"}', { 'odd key.[*]': 1, '': 'text', "it's": 1 }],
    ['[{"id":1},"x",7]', [{ id: 'text' }, 'x', 7]],
    ['{"a":null}', undefined],
    ['{}', undefined],
    ['[]', undefined],
    ['[1,"x",[{"a":1}]]', undefined],
    ['[null,{}]', undefined],
  ])('%s', (text, want) => {
    expect(wrong(text)).toEqual(want);
    expect(caseApplies(plan([body(text)])[0], 'wrong-types')).toBe(want !== undefined);
  });

  it('a field that is a text in one answer and a number in another is left alone; 1 and 1.5 are both numbers', () => {
    const a = action(body('{"id":1,"code":"A1","price":2}'), body('{"id":2,"code":7,"price":2.5}'));
    expect(change('{"id":3,"code":"B","price":1}', a)).toEqual({ id: 'text', code: 'B', price: 'text' });
    expect(wrong('[{"id":1,"v":"x"},{"id":2,"v":3},{"id":3,"v":"y"}]')).toEqual([{ id: 'text', v: 'x' }, { id: 'text', v: 3 }, { id: 'text', v: 'y' }]);
    expect(action(body('{"v":1}'), body('{"v":"x"}'))).toBeUndefined(); // nothing is left
  });

  it('null stays: a real answer keeps the fields that are null or missing in one of the seen ones', () => {
    // the proxy's `set` would also write where there is null or no such field
    expect(wrong('[{"id":1,"nick":null},{"id":2,"nick":"x","at":"y"}]')).toEqual([{ id: 'text', nick: null }, { id: 'text', nick: 'x', at: 'y' }]);
    expect(change('{"id":1,"nick":null}', action(body('{"id":1,"nick":null}'), body('{"id":2,"nick":"x"}')))).toEqual({ id: 'text', nick: null });
    // in a recorded one the nulls are seen, so there every value is changed
    const recorded = action(mock('[{"id":1,"nick":null},{"id":2,"nick":"x","at":"y"}]'));
    expect(textOf(recorded)).toBe('[{"id":"text","nick":null},{"id":"text","nick":1,"at":1}]');
  });

  it('at most 20 fields, the first ones: a rule has no more operations', () => {
    const many = JSON.stringify(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}`, i])));
    const real = action(body(many));
    expect(real).toMatchObject({ kind: 'mutate' });
    expect((real as { ops: unknown[] }).ops).toHaveLength(20);
    expect((real as { ops: { path: string }[] }).ops[19].path).toBe('$.f19');
    expect(Object.values(JSON.parse(textOf(action(mock(many))) as string)).filter((v) => v === 'text')).toHaveLength(20);
  });

  it('a recorded answer is changed as it is written: spaces, numbers, order and escapes stay', () => {
    const a = action(mock('{ "big": 12345678901234567890,\n  "price": 1.0, "name" : "A\\u00e9",\r\n "none": null, "on": true, "l": [ 1, 2 ], "o": { "p": 1.50 } }', { status: 203 }));
    expect(a).toMatchObject({ kind: 'mock', status: 203, headers: { 'content-type': 'application/json' } });
    expect(textOf(a)).toBe('{ "big": "text",\n  "price": "text", "name" : 1,\r\n "none": null, "on": "text", "l": {}, "o": [] }');
    const mixed = plan([mock('{"id": 1.0, "code": 7}'), mock('{"id": 2.0, "code": "x", "n": 3.10}')])[0].changed['wrong-types'];
    expect(textOf(mixed)).toBe('{"id": "text", "code": "x", "n": "text"}'); // `code` differs: as written
  });

  it('a rule of the user answers: from what is recorded, no server is asked', () => {
    const list = [body('{"id":1,"nick":null}'), body('{"id":2}', { matchedRuleId: 'staging' })];
    expect(action(...list)).toMatchObject({ kind: 'mock', body: '{"id":"text"}' });
    const real = [body('{"id":1,"nick":null}')];
    expect(action(...real)).toMatchObject({ kind: 'mutate' });
    expect(changedFromRecorded(real, plan(real)[0].key)['wrong-types']).toMatchObject({ kind: 'mock', body: '{"id":"text","nick":null}' });
    expect(changedFromRecorded([], plan(real)[0].key)).toEqual({});
  });

  it('an answer that was only kept in part, or a very long one: as far as it goes', () => {
    const cut = (text: string, over: Partial<Exchange> = {}) => body(text, { responseBody: { text, encoding: 'utf8', truncated: true }, ...over });
    expect(change('[{"id":1,"name":"a"}]', action(cut('[{"id":1,"name":"a"},{"id":2,"na')))).toEqual([{ id: 'text', name: 1 }]);
    expect(change('{"a":1,"b":"x","c":[],"d":1}', action(cut('{"a":1,"b":"x","c":[1,')))).toEqual({ a: 'text', b: 1, c: {}, d: 1 });
    expect(change('[{"id":1}]', action(cut('[{"id":1,"na')))).toEqual([{ id: 'text' }]);
    expect(action(cut('{"a":1,"b', { state: 'mocked', matchedRuleId: 'r1' }))).toBeUndefined(); // no whole text to change
    const long = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => ({ id: i, name: 'x'.repeat(20) })));
    expect(long.length).toBeGreaterThan(1024 * 1024);
    expect(action(body(long))).toEqual({ kind: 'mutate', ops: [{ path: '$[*].id', op: 'set', valueJson: '"text"' }, { path: '$[*].name', op: 'set', valueJson: '1' }] });
  });

  it('object and list from one endpoint: as the newest answer', () => {
    expect(action(body('[{"id":1}]'), body('{"error":"x"}'))).toEqual({ kind: 'mutate', ops: [{ path: '$.error', op: 'set', valueJson: '1' }] });
    expect(action(body('{"error":"x"}'), body('[{"id":1}]'))).toEqual({ kind: 'mutate', ops: [{ path: '$[*].id', op: 'set', valueJson: '"text"' }] });
    expect(action(body('{"id":1}'), body('[]'))).toEqual({ kind: 'mutate', ops: [{ path: '$.id', op: 'set', valueJson: '"text"' }] });
  });

  it('names a server made to confuse: nothing but fields', () => {
    const text = '{"__proto__":1,"constructor":"x","a":1,"a":"y"}';
    const changed = applyOps(JSON.parse(text), (action(body(text)) as { ops: Parameters<typeof applyOps>[1] }).ops).value as object;
    expect(JSON.stringify(changed)).toBe('{"__proto__":"text","constructor":1,"a":1}'); // given twice: the last one counts
    expect(({} as Record<string, unknown>).text).toBeUndefined();
    expect(textOf(action(mock(text)))).toBe('{"__proto__":"text","constructor":1,"a":1,"a":1}');
    expect(wrong(`{"${'k'.repeat(5000)}":1,"id":2}`)).toMatchObject({ id: 'text', ['k'.repeat(5000)]: 1 }); // no path that long
  });

  it('30 endpoints with long answers take a moment', async () => {
    const text = JSON.stringify(Array.from({ length: 1500 }, (_, i) => ({ id: i, name: 'x'.repeat(60), on: true, tags: ['a'], o: {} })));
    const list = Array.from({ length: 150 }, (_, i) => get(`https://a.example.com/r${i % 30}/x`, { responseBody: { text, encoding: 'utf8' }, ...(i % 2 ? { state: 'mocked' as const } : {}) }));
    const keys = faultCandidates(list).map((c) => c.key);
    expect(keys).toHaveLength(30);
    await expectWithin(() => planEndpoints(list, keys), 600);
  });
});

describe('report', () => {
  it('a table without values', () => {
    const run: FaultRun = {
      state: 'stopped', restart: false, startedAt: 5,
      endpoints: [
        { key: 'k1', method: 'GET', host: 'api.example.com', route: '/users/{id}', cases: { offline: { state: 'ok', exchangeId: 'secret-id' }, 'error-500': { state: 'error', exchangeId: 'x', errorId: 'err-1' }, empty: { state: 'waiting' } } },
        { key: 'k2', method: 'GET', host: 'api.example.com', route: '/a|b`<img>`\n# x', cases: { empty: { state: 'not-applicable' }, 'null-fields': { state: 'not-called' } } },
      ],
    };
    expect(report(run)).toBe(
      [
        '## Resilience check',
        '',
        '2 endpoints, 5 tests, without restarting the app: 1 app error, 1 ok, 1 not called, 1 not applicable, 1 not tested. Stopped before the end.',
        '',
        '| Method | Host | Route | Bad answer | Result |',
        '| --- | --- | --- | --- | --- |',
        '| `GET` | `api.example.com` | `/users/{id}` | 500 error | **app error** |',
        '| `GET` | `api.example.com` | `/users/{id}` | offline | ok |',
        '| `GET` | `api.example.com` | `/users/{id}` | empty answer | not tested |',
        "| `GET` | `api.example.com` | `/a\\|b'<img>' # x` | empty answer | not applicable |",
        "| `GET` | `api.example.com` | `/a\\|b'<img>' # x` | null fields | not called |",
        '',
      ].join('\n'),
    );
  });
});
