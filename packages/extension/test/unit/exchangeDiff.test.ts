import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { exchangeDiffTexts } from '../../src/recordings/exchangeDiff';
import { bestOf, TIME_SCALE } from './timing';

const T = 1_760_000_000_000;
function ex(p: Partial<Exchange> = {}): Exchange {
  return {
    id: 'e',
    startedAt: T,
    durationMs: 40,
    method: 'GET',
    url: 'https://api.example.com/v1/me',
    requestHeaders: {},
    status: 200,
    responseHeaders: {},
    state: 'completed',
    ...p,
  };
}
const json = (text: string): Partial<Exchange> => ({ responseHeaders: { 'content-type': 'application/json' }, responseBody: { text, encoding: 'utf8' } });
const sent = (text: string, type: string): Partial<Exchange> => ({ method: 'POST', requestHeaders: { 'content-type': type }, requestBody: { text, encoding: 'utf8' } });
const both = (a: Partial<Exchange>, b: Partial<Exchange>): [string, string] => {
  const { left, right } = exchangeDiffTexts(ex(a), ex(b));
  return [left, right];
};
/** The trimmed lines that hold a mark or `what`. */
const lines = (text: string, what = '[redacted') => text.split('\n').filter((l) => l.includes(what)).map((l) => l.trim());

const JWT1 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMQ';
const JWT2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyIn0.c2lnbmF0dXJlMg';

describe('exchangeDiffTexts', () => {
  it('is the normal form of the recording diff: no volatile headers, sorted, pretty JSON, literals kept', () => {
    const { left, right } = exchangeDiffTexts(
      ex({
        url: 'https://api.example.com/v1/users/2?expand=a',
        requestHeaders: { Authorization: 'Bearer abcdefghijklmnop1234', accept: 'application/json', 'x-request-id': 'r-1', cookie: 'sid=abc; theme=dark' },
        responseHeaders: { date: 'Mon', 'content-type': 'application/json', 'set-cookie': ['sid=xyz; Path=/; HttpOnly; Max-Age=60'], etag: 'W/"1"', 'x-b3-traceid': '1', 'content-length': '70' },
        responseBody: { text: '{"price":1.0,"big":12345678901234567890,"token":"t-secret","list":[]}', encoding: 'utf8' },
      }),
      ex({
        url: 'https://api.example.com/v1/users/2?expand=a',
        requestHeaders: { accept: 'application/json', authorization: 'Bearer zzzzzzzzzzzzzzzz9999', 'X-Request-Id': 'r-2', Cookie: 'sid=abc; theme=light' },
        status: 500,
        state: 'mocked',
        responseHeaders: { 'content-type': 'application/json', date: 'Tue' },
        responseBody: { text: '{ "price": 1.5, "big": 12345678901234567891, "token": "t-secret", "list": [1] }', encoding: 'utf8' },
      }),
    );
    expect(left).toBe(
      [
        'GET https://api.example.com/v1/users/2?expand=a',
        '    accept: application/json',
        '    authorization: [redacted, differs]',
        '    cookie: sid=[redacted]; theme=[redacted, differs]',
        '→ 200',
        '    content-type: application/json',
        '    set-cookie: sid=[redacted]; Path=/; HttpOnly',
        '',
        '    {',
        '      "price": 1.0,',
        '      "big": 12345678901234567890,',
        '      "token": "[redacted]",',
        '      "list": []',
        '    }',
        '',
      ].join('\n'),
    );
    expect(right).toBe(
      [
        'GET https://api.example.com/v1/users/2?expand=a',
        '    accept: application/json',
        '    authorization: [redacted, differs]',
        '    cookie: sid=[redacted]; theme=[redacted, differs]',
        '→ 500 (mocked)',
        '    content-type: application/json',
        '',
        '    {',
        '      "price": 1.5,',
        '      "big": 12345678901234567891,',
        '      "token": "[redacted]",',
        '      "list": [',
        '        1',
        '      ]',
        '    }',
        '',
      ].join('\n'),
    );
  });

  it('gives equal texts for requests that differ only in what is left out', () => {
    const [l, r] = both({ id: 'a', durationMs: 5, requestHeaders: { traceparent: '1', 'X-A': '1' }, ...json('{"a":1}') }, { id: 'b', startedAt: T + 9, requestHeaders: { traceparent: '2', 'x-a': '1' }, responseHeaders: { 'content-type': 'application/json', etag: 'z' }, responseBody: { text: '{ "a": 1 }', encoding: 'utf8' } });
    expect(l).toBe(r);
  });
});

describe('secrets that differ', () => {
  it('compares header values by name, also in repeated headers and inside a value', () => {
    const [l, r] = both(
      { requestHeaders: { 'x-api-key': ['k-one', 'k-two'], 'X-Trace': `user ${JWT1} v1`, 'x-note': `same ${JWT1} left` } },
      { requestHeaders: { 'x-api-key': ['k-one', 'k-2'], 'x-trace': `user ${JWT2} v1`, 'x-note': `same ${JWT1} right` } },
    );
    expect(lines(l)).toEqual(['x-api-key: [redacted, differs]', 'x-api-key: [redacted]', 'x-note: same [redacted] left', 'x-trace: user [redacted, differs] v1']);
    expect(lines(r)).toEqual(['x-api-key: [redacted, differs]', 'x-api-key: [redacted]', 'x-note: same [redacted] right', 'x-trace: user [redacted, differs] v1']);
  });

  it('marks nothing where the other side has no such place', () => {
    const [l, r] = both({ requestHeaders: { authorization: 'Bearer a' }, ...json('{"token":"a","n":1}') }, json('{"n":1}'));
    expect(lines(l)).toEqual(['authorization: [redacted]', '"token": "[redacted]",']);
    expect(lines(r)).toEqual([]);
  });

  it('compares user info, path segments, query parameters and fragments of the URL', () => {
    const url = (user: string, jwt: string, token: string, frag: string) => ({ url: `https://${user}@api.example.com/reset/${jwt}/x?a=1&token=${token}&token=t2&flag#access_token=${frag}&state=1` });
    expect(both(url('ann:pw', JWT1, 't1', 'f'), url('ann:pw', JWT1, 't1', 'f')).map((t) => t.split('\n')[0])).toEqual(Array(2).fill('GET https://[redacted]@api.example.com/reset/[redacted]/x?a=1&token=[redacted]&token=[redacted]&flag#access_token=[redacted]&state=1'));
    expect(both(url('ann:pw', JWT1, 't1', 'f'), url('bob:pw', JWT2, 't9', 'g')).map((t) => t.split('\n')[0])).toEqual(
      Array(2).fill('GET https://[redacted, differs]@api.example.com/reset/[redacted, differs]/x?a=1&token=[redacted, differs]&token=[redacted]&flag#access_token=[redacted, differs]&state=1'),
    );
    // by name, not by position; and a name without a value
    expect(both({ url: 'https://h/p?token=a&page=1' }, { url: 'https://h/p?page=1&token=a' }).flatMap((t) => lines(t))).toEqual(['GET https://h/p?token=[redacted]&page=1', 'GET https://h/p?page=1&token=[redacted]']);
    expect(both({ url: 'https://h/p?token' }, { url: 'https://h/p?token=a' }).flatMap((t) => lines(t))).toEqual(Array(2).fill('GET https://h/p?token=[redacted, differs]'));
  });

  it('redacts URLs in header values parameter by parameter', () => {
    const [l, r] = both({ responseHeaders: { location: 'https://app.example.com/cb?state=1&token=short1' } }, { responseHeaders: { location: 'https://app.example.com/cb?state=2&token=short2' } });
    expect(lines(l)).toEqual(['location: https://app.example.com/cb?state=1&token=[redacted, differs]']);
    expect(lines(r)).toEqual(['location: https://app.example.com/cb?state=2&token=[redacted, differs]']);
  });

  it('compares JSON values by path, whatever their type, order of keys or formatting', () => {
    const [l, r] = both(
      json(`{"pin":1234,"otp":"1234","user":{"password":"a","session":{"id":1,"k":[1, 2]}},"list":[{"token":"x"},{"token":"y"}],"text":"see ${JWT1} ok","same":"\\u0041"}`),
      json(`{"otp":1234, "pin": 1234,"user":{"session":{ "id": 1, "k":[1,2] },"password":"b"},"list":[{"token":"x"},{"token":"z"}],"text":"see ${JWT2} ok","same":"A"}`),
    );
    expect(lines(l)).toEqual([
      '"pin": "[redacted]",', '"otp": "[redacted, differs]",', '"password": "[redacted, differs]",', '"session": "[redacted]"',
      '"token": "[redacted]"', '"token": "[redacted, differs]"', '"text": "see [redacted, differs] ok",',
    ]);
    expect(lines(r)).toEqual([
      '"otp": "[redacted, differs]",', '"pin": "[redacted]",', '"session": "[redacted]",', '"password": "[redacted, differs]"',
      '"token": "[redacted]"', '"token": "[redacted, differs]"', '"text": "see [redacted, differs] ok",',
    ]);
  });

  it('tells large numbers and repeated keys apart', () => {
    expect(both(json('{"pin":12345678901234567890}'), json('{"pin":12345678901234567891}')).flatMap((t) => lines(t))).toEqual(Array(2).fill('"pin": "[redacted, differs]"'));
    expect(lines(both(json('{"pin":1,"pin":2}'), json('{"pin":1,"pin":3}'))[0])).toEqual(['"pin": "[redacted]",', '"pin": "[redacted, differs]"']);
  });

  it('does not take a value that was already redacted for the same secret', () => {
    expect(both({ requestHeaders: { authorization: '[redacted]' }, ...json('{"token":"[redacted]"}') }, { requestHeaders: { authorization: 'Bearer a' }, ...json('{"token":"a"}') }).map((t) => lines(t))).toEqual(
      Array(2).fill(['authorization: [redacted, differs]', '"token": "[redacted, differs]"']),
    );
  });

  it('compares form fields, GraphQL arguments and free text', () => {
    const form = (p: string, v: string) => sent(`user=ann&password=${p}&v=${v}`, 'application/x-www-form-urlencoded');
    expect(both(form('a', '1'), form('b', '2')).map((t) => lines(t))).toEqual([['user=ann&password=[redacted, differs]&v=1'], ['user=ann&password=[redacted, differs]&v=2']]);

    const gql = (p: string, name: string) => sent(JSON.stringify({ query: `mutation { login(name: "${name}", password: "${p}") { id } }` }), 'application/json');
    const args = (mark: string, name: string) => [`"query": "mutation { login(name: \\"${name}\\", password: \\"${mark}\\") { id } }"`];
    expect(both(gql('a', 'x'), gql('b', 'x')).map((t) => lines(t))).toEqual([args('[redacted, differs]', 'x'), args('[redacted, differs]', 'x')]);
    expect(both(gql('a', 'x'), gql('a', 'y')).map((t) => lines(t))).toEqual([args('[redacted]', 'x'), args('[redacted]', 'y')]);
    const get = (p: string) => ({ url: `https://h/graphql?query=${encodeURIComponent(`{ login(password: "${p}") { id } }`)}` });
    expect(lines(both(get('a'), get('b'))[0])[0]).toContain('password%3A%20%22[redacted, differs]%22');
    expect(lines(both(get('a'), get('a'))[0])[0]).toContain('password%3A%20%22[redacted]%22');

    const text = (...t: string[]) => sent(t.map((x) => `log ${x}.`).join('\n'), 'text/plain');
    expect(both(text(JWT1, JWT1), text(JWT1, JWT2)).map((t) => lines(t))).toEqual(Array(2).fill(['log [redacted].', 'log [redacted, differs].']));
    // one more in front: the others are found by value
    expect(both(text(JWT1), text(JWT2, JWT1)).map((t) => lines(t))).toEqual([['log [redacted].'], ['log [redacted, differs].', 'log [redacted].']]);
  });

  it('compares truncated JSON, which is no longer valid', () => {
    const cut = (pin: string, token: string) => ({ ...json(''), responseBody: { text: `{"pin": ${pin}, "token": "${token}", "rest": "abc`, encoding: 'utf8' as const, truncated: true } });
    const [l] = both(cut('1', 'a'), cut('1', 'b'));
    expect(lines(l)).toEqual(['{"pin": "[redacted]", "token": "[redacted, differs]", "rest": "abc']);
    expect(l).toContain('[truncated at the 5 MB capture limit]');
    expect(lines(both(cut('1', 'a'), json('{"pin":1,"token":"c"}'))[0])).toEqual(['{"pin": "[redacted]", "token": "[redacted, differs]", "rest": "abc']);
  });

  it('compares form-data parts by name, as text or binary', () => {
    const form = (password: string, meta: string) =>
      ['--b1', 'Content-Disposition: form-data; name="password"', '', password, '--b1', 'content-disposition: form-data; name="meta"', 'content-type: application/json', '', meta, '--b1', 'content-disposition: form-data; name="f"; filename="a.bin"', '', 'xyz', '--b1--', ''].join('\r\n');
    const text = (p: string, m: string) => sent(form(p, m), 'multipart/form-data; boundary=b1');
    const binary = (p: string, m: string): Partial<Exchange> => ({ ...text(p, m), requestBody: { text: Buffer.from(form(p, m)).toString('base64'), encoding: 'base64' } });
    for (const make of [text, binary]) {
      expect(both(make('é1', '{"pin":1,"a":1}'), make('é2', '{"pin":1,"a":2}')).map((t) => lines(t))).toEqual([
        ['[redacted, differs]', '{"pin":"[redacted]","a":1}'],
        ['[redacted, differs]', '{"pin":"[redacted]","a":2}'],
      ]);
      expect(lines(both(make('é1', '{"pin":1}'), make('é1', '{"pin":2}'))[0])).toEqual(['[redacted]', '{"pin":"[redacted, differs]"}']);
    }
    expect(both(text('a', '{}'), text('b', '{}'))[0]).toContain('[file a.bin, 3 bytes]');
  });

  it('never shows a raw secret, its hash or its length', () => {
    const secret = 'S3cretValueNumber0ne';
    const make = (s: string): Partial<Exchange> => ({
      method: 'POST',
      url: `https://u:${s}@h.example.com/p?api_key=${s}&next=1#access_token=${s}`,
      requestHeaders: { authorization: `Bearer ${s}`, 'proxy-authorization': s, cookie: `sid=${s}; ${s}`, 'x-session': s, referer: `https://h/?token=${s}`, 'content-length': '20', 'sec-websocket-protocol': `access_token, ${s}`, 'content-type': 'application/json' },
      requestBody: { text: JSON.stringify({ password: s, deep: [{ secret: { v: s } }], auth: `Bearer ${s}` }), encoding: 'utf8' },
      responseHeaders: { 'set-cookie': [`sid=${s}; Path=/`, s], 'content-type': 'application/x-www-form-urlencoded' },
      responseBody: { text: `refresh_token=${s}&ok=1`, encoding: 'utf8' },
      error: `failed, uri = https://h/x?token=${s}`,
    });
    const [l, r] = both(make(secret), make('Another0ne'));
    const [same] = both(make(secret), make(secret));
    for (const t of [l, r, same]) expect(t).not.toMatch(/S3cret|Another0ne|sha256|\b20\b|\b10\b/);
    expect(same).not.toContain('differs');
    expect(lines(l).filter((x) => !x.includes('[redacted, differs]'))).toEqual([]);
    // URL, 6 request headers, 3 body fields, error, 2 cookies, response body
    expect(lines(l)).toHaveLength(14);
  });
});

describe('other bodies and kinds', () => {
  it('shows binary bodies as size and a short hash', () => {
    const png = (b64: string): Partial<Exchange> => ({ responseHeaders: { 'content-type': 'image/png' }, responseBody: { text: b64, encoding: 'base64' } });
    const [l, r] = both(png('iVBORw0KGgo='), png('iVBORw0KGgs='));
    expect(l).toContain('    [binary 8 bytes, sha256 4c4b6a3be131…]');
    expect(lines(r, 'binary')).not.toEqual(lines(l, 'binary'));
  });

  it('says what happened to a request without an answer', () => {
    const state = (p: Partial<Exchange>) => lines(both({ status: undefined, ...p }, {})[0], '→')[0];
    expect(state({ state: 'aborted' })).toBe('→ no status (aborted)');
    expect(state({ state: 'pending', durationMs: undefined, responseHeaders: undefined })).toBe('→ no status (pending)');
    expect(state({ state: 'paused-response', status: 200 })).toBe('→ 200 (paused at a breakpoint)');
    expect(state({ state: 'blocked' })).toBe('→ no status (blocked)');
    const [l] = both({ status: undefined, state: 'error', error: 'refused: https://ann:pw@h/x?token=abc' }, {});
    expect(l).toContain('→ no status (error)\n    error: refused: https://[redacted]@h/x?token=[redacted]\n');
  });

  it('shows WebSocket and SSE frames one per line and compares their secrets by direction and number', () => {
    const ws = (token: string, n: number): Partial<Exchange> => ({
      kind: 'websocket', url: 'wss://h/ws', status: 101,
      frames: [
        { dir: 'send', at: T + 100, kind: 'text', text: `{"token":"${token}","n":${n}}`, size: 9 },
        { dir: 'receive', at: T + 200, kind: 'binary', base64: 'AAEC', size: 3 },
        { dir: 'receive', at: T + 300, kind: 'text', text: '{"token":"same"}', size: 9 },
        { dir: 'send', at: T + 400, kind: 'close', closeCode: 1000, size: 0 },
      ],
    });
    const [l, r] = both(ws('a', 1), ws('b', 2));
    expect(l.split('→ 101\n')[1]).toBe(
      ['', '    frames: 4', '    +0.1s send text {"token":"[redacted, differs]","n":1}', '    +0.2s receive binary [binary 3 bytes, sha256 ae4b3280e56e…]', '    +0.3s receive text {"token":"[redacted]"}', '    +0.4s send close 1000', ''].join('\n'),
    );
    expect(lines(r, 'send text')).toEqual(['+0.1s send text {"token":"[redacted, differs]","n":2}']);
    const sse = both({ kind: 'sse', framesDropped: 2, frames: [{ dir: 'receive', at: T, kind: 'event', event: 'price', id: '7', text: 'x', size: 1 }] }, {})[0];
    expect(sse).toContain('    frames: 1 (2 older not recorded)\n    +0.0s event price id … x\n');
  });

  it('shows the status and messages of a gRPC call, and never its binary metadata', () => {
    const call = (code: number, bin: string): Partial<Exchange> => ({
      kind: 'grpc', method: 'POST', url: 'https://h/pkg.Users/Get', requestHeaders: { 'x-blob-bin': bin, te: 'trailers' },
      grpc: { service: 'pkg.Users', method: 'Get', statusCode: code, messagesSent: 1, messagesReceived: 0 },
      frames: [{ dir: 'send', at: T, kind: 'message', base64: 'CAE=', size: 2 }],
    });
    const [l, r] = both(call(0, 'AAEC'), call(14, 'AAED'));
    expect(l).toContain('→ 200, gRPC 0 OK\n');
    expect(r).toContain('→ 200, gRPC 14 UNAVAILABLE\n');
    expect(lines(l)).toEqual(['x-blob-bin: [redacted, differs]']);
    expect(l).toContain('+0.0s send message [binary 2 bytes');
  });

  it('shows a tunnel without headers, bodies or frames', () => {
    const [l, r] = both({ kind: 'tunnel', method: 'CONNECT', url: 'https://bank.example.com:443', status: undefined, tunnelBytes: { sent: 10, received: 20 } }, json('{"a":1}'));
    expect(l).toBe('CONNECT https://bank.example.com:443\n→ no status\n    tunnel, not decrypted (no headers or bodies): 10 bytes sent, 20 received\n');
    expect(r).toContain('"a": 1');
  });
});

describe('hostile input', () => {
  it('keeps names like __proto__ and never throws', () => {
    const headers = JSON.parse('{"__proto__":"p","constructor":"c","x-token":"t"}') as Record<string, string>;
    const [l] = both({ requestHeaders: headers, ...json('{"__proto__":{"token":"a"},"constructor":{"token":"b"}}') }, { requestHeaders: headers, ...json('{"__proto__":{"token":"a"},"constructor":{"token":"c"}}') });
    expect(lines(l, ': ').slice(0, 3)).toEqual(['__proto__: p', 'constructor: c', 'x-token: [redacted]']);
    expect(lines(l, '"token"')).toEqual(['"token": "[redacted]"', '"token": "[redacted, differs]"']);

    const odd = [
      {}, { url: undefined, method: undefined, requestHeaders: null, state: undefined }, { url: '%%%?%=1&token=%E0%A4%A#%', frames: 'x', kind: 'sse' }, { kind: 'websocket', frames: [null, {}] },
      { requestBody: { text: 5 }, responseBody: { text: '{"token":', encoding: 'utf8' } }, { responseBody: { text: `${'['.repeat(20_000)}"${JWT1}"`, encoding: 'utf8' } }, { requestHeaders: { cookie: ';;=;a', 'set-cookie': '' } },
      { ...sent('--b\r\ntoken', 'multipart/form-data; boundary=b') }, { ...sent(`x\n--b\n\npassword`, 'multipart/form-data; boundary="b"') }, { ...sent('[redacted][redacted]"[redacted]"', 'text/plain') },
    ];
    for (const a of odd) for (const b of odd) expect(() => both(a as Partial<Exchange>, b as Partial<Exchange>)).not.toThrow();
  });

  it('handles bodies with very many secrets and very long ones in time', async () => {
    const many = (n: number) => json(`[${Array.from({ length: 50_000 }, (_, i) => `{"token":"t${i % n}"}`).join(',')}]`);
    const long = (c: string) => json(`{"a":"${'x'.repeat(4_000_000)}","token":"${c}"}`);
    const tabs = sent(`${'token "'.repeat(50_000)}${JWT1}`, 'text/plain');
    const ms = await bestOf(() => {
      expect(both(many(7), many(8))[0]).toContain('more characters]');
      both(long('a'), long('b'));
      both(tabs, { ...tabs, requestBody: { ...tabs.requestBody!, text: `${tabs.requestBody!.text} ${JWT2}` } });
    }, 2);
    expect(ms).toBeLessThan(5000 * TIME_SCALE);
  });

  // REVIEW-17 #2: the place of a secret was the text of its whole path, once per secret
  it('a long key with many secrets below it, and long keys inside each other', async () => {
    const wide = (v: number) => json(`{"${'k'.repeat(500_000)}":{${Array.from({ length: 35_000 }, (_, i) => `"pin${i}":${v}`).join()}}}`);
    const deep = (v: string) => json(`${`{"token":"${v}","${'n'.repeat(5000)}":`.repeat(200)}1${'}'.repeat(200)}`);
    const part = (v: string) => sent(`--b\r\nContent-Disposition: form-data; name="${'p'.repeat(100_000)}"\r\nContent-Type: application/json\r\n\r\n[${Array.from({ length: 5000 }, () => `{"pin":"${v}"}`).join()}]\r\n--b--`, 'multipart/form-data; boundary=b');
    const ms = await bestOf(() => {
      both(wide(1), wide(2));
      expect(both(deep('a'), deep('b'))[0].match(/redacted, differs/g)!.length).toBeGreaterThan(20);
      both(part('a'), part('b'));
    }, 2);
    expect(ms).toBeLessThan(3000 * TIME_SCALE);
  });

  it('tells long keys with the same start apart', () => {
    const k = 'k'.repeat(300);
    const body = (a: string, b: string) => json(`{"${k}1":{"pin":"${a}"},"${k}2":{"pin":"${b}"}}`);
    expect(lines(both(body('1', '2'), body('1', '3'))[0], '"pin"')).toEqual(['"pin": "[redacted]"', '"pin": "[redacted, differs]"']);
  });

  // REVIEW-17 #3: laid out, this is a thousand times its size
  it('deep JSON is laid out only as far as it is shown, and what is left out is counted', async () => {
    const deep = (n: number) => json(`${'['.repeat(511)}${'1,'.repeat(n)}1${']'.repeat(511)}`);
    let text = '';
    const ms = await bestOf(() => (text = both(deep(500_000), {})[0]), 2);
    expect(ms).toBeLessThan(2500 * TIME_SCALE);
    expect(text.length).toBeLessThan(320_000);
    // 510 opening lines, 500 001 values, closing lines: counted without writing them
    expect(text).toMatch(/\[… 5\d{8} more characters\]/);
  });
});

// REVIEW-17 #1
describe('marks: false', () => {
  it('is the same text whatever the other side holds, also where it is cut, sorted and counted', () => {
    const pad = 'y'.repeat(300_000);
    const side = (pw: string): Partial<Exchange> => ({
      method: 'POST',
      requestHeaders: { 'content-type': 'application/json', 'x-token': [pw, 'fixed'], cookie: `sid=${pw}` },
      requestBody: { text: JSON.stringify({ password: pw, pad }), encoding: 'utf8' },
      responseBody: { text: `not json "pin":"${pw}" ${pad}`, encoding: 'utf8' },
      kind: 'websocket',
      frames: [{ dir: 'send', at: T, kind: 'text', text: `{"token":"${pw}","p":"${'z'.repeat(3000)}"}`, size: 1 }],
    });
    const of = (guess: string) => exchangeDiffTexts(ex(side('hunter22')), ex(side(guess)), { marks: false });
    const right = of('hunter22');
    expect(of('hunter21')).toEqual(right);
    expect(right.left).toBe(right.right);
    expect(right.left).not.toContain('differs');
    expect(exchangeDiffTexts(ex(side('hunter22')), ex(side('hunter21'))).left).toContain('[redacted, differs]');
  });
});

// REVIEW-17 #8
describe('credentials in less usual places', () => {
  it.each<[string, Partial<Exchange>]>([
    ['a Set-Cookie attribute', { responseHeaders: { 'set-cookie': 'a=1; Path=/x?token=S3cretValue' } }],
    ['an OAuth code', { url: 'https://h/cb?code=4/0AX4XfS3cretValue&state=1' }],
    ['a path parameter', { url: 'https://h/cart;jsessionid=S3cretValue;v=1/items' }],
    ['a Refresh header', { responseHeaders: { refresh: '0; url=/next?token=S3cretValue' } }],
    ['a Link header', { responseHeaders: { link: '<https://h/x?page=2&token=S3cretValue>; rel="next"' } }],
    ['JSON in a JSON string', json(JSON.stringify({ payload: JSON.stringify({ inner: JSON.stringify({ token: 'S3cretValue' }) }) }))],
    ['a URL in JSON', json('{"next":"https://h/x?token=S3cretValue"}')],
    ['a relative URL in JSON', json('{"next":"/x?token=S3cretValue"}')],
    ['a form sent as text', sent('user=ann&password=S3cretValue', 'text/plain')],
    ['a line of text', sent('password: S3cretValue', 'text/plain')],
    ['XML', sent('<login><password>S3cretValue</password></login>', 'application/xml')],
    ['an HTML field', sent('<input type="hidden" name="csrf_token" value="S3cretValue">', 'text/html')],
    ['a JSON body that is cut', { responseHeaders: { 'content-type': 'application/json' }, responseBody: { text: '{"a":1,"password":"S3cretVal', encoding: 'utf8', truncated: true } }],
    ['an error text', { state: 'error', error: 'failed: {"password":"S3cretValue"}' }],
  ])('%s', (_what, e) => {
    const texts = both(e, {}).join('\n');
    expect(texts).not.toMatch(/S3cretVal/);
    expect(texts).toContain('[redacted');
  });

  it('keeps what only looks like one', () => {
    const [l] = both({ url: 'https://h/x;v=2/a?code=EG&zip=12345', responseHeaders: { link: '<https://h/x?page=2>; rel="next"' }, ...sent('<item><name>Tea</name></item>', 'application/xml') }, {});
    expect(l).toContain('/x;v=2/a?code=EG&zip=12345');
    expect(l).toContain('<name>Tea</name>');
    expect(l).not.toContain('[redacted');
  });
});
