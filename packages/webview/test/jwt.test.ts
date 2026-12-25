// JSON Web Tokens read for the panel (CONTRACTS §25.2). Every token here is made up in the test.
import { describe, expect, it } from 'vitest';
import { bearerToken, claimText, decodeJwt, JWT_MAX_CHARS, JWT_MAX_DEPTH, JWT_MAX_HEADER_CHARS, localDateTime, looksLikeJwt } from '../src/jwt';
import { TIME_SCALE } from './time-scale';

const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes as Uint8Array).toString('base64url');
const token = (claims: unknown, header: unknown = { alg: 'none' }, sig = 'c2ln') =>
  `${b64(typeof header === 'string' ? header : JSON.stringify(header))}.${b64(typeof claims === 'string' ? claims : JSON.stringify(claims))}.${sig}`;

describe('decodeJwt', () => {
  it('reads header, claims and the time claims in a fixed order', () => {
    const jwt = decodeJwt(token({ iat: 100, sub: '42', exp: 200, nbf: 150 }, { alg: 'HS256', typ: 'JWT' }))!;
    expect(JSON.parse(jwt.header)).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(jwt.claims).toBe('{\n  "iat": 100,\n  "sub": "42",\n  "exp": 200,\n  "nbf": 150\n}');
    expect(jwt.times).toEqual([{ claim: 'exp', at: 200_000 }, { claim: 'iat', at: 100_000 }, { claim: 'nbf', at: 150_000 }]);
  });

  it('reads base64url: "-", "_" and every length without padding', () => {
    for (const s of ['', 'a', 'ab', 'abc', '>>>???', '\u00ff\u00fe~~']) {
      const t = token({ s });
      expect(JSON.parse(decodeJwt(t)!.claims), t).toEqual({ s });
    }
    const url = token({ s: '>>>???ûïÿ' });
    expect(url).toMatch(/[-_]/);
    expect(JSON.parse(decodeJwt(url)!.claims)).toEqual({ s: '>>>???ûïÿ' });
  });

  it('reads UTF-8 text', () => {
    expect(decodeJwt(token({ name: 'عبد الله 🚀 Ünïcode' }))!.claims).toContain('عبد الله 🚀 Ünïcode');
  });

  it('keeps big numbers as sent', () => {
    expect(decodeJwt(token('{"id":12345678901234567890,"f":1.0}'))!.claims).toBe('{\n  "id": 12345678901234567890,\n  "f": 1.0\n}');
  });

  it('reads an unsigned token (empty signature)', () => {
    expect(decodeJwt(token({ a: 1 }, { alg: 'none' }, ''))).toBeDefined();
  });

  it('is undefined for everything that is not a whole JWT', () => {
    const t = token({ a: 1 });
    const bad: Record<string, string> = {
      empty: '', word: 'hello', 'two segments': 'a.b', 'three words': 'www.example.com', 'version number': '1.2.3',
      'text before': `Bearer ${t}`, 'space around': ` ${t}`, 'line break after': `${t}\n`, 'four segments': `${t}.x`,
      'encrypted token (JWE)': `${t}.a.b`, padding: `${b64('{"alg":"none"}')}=.${b64('{}')}.x`,
      'standard base64': `${b64('{}')}.ab+/.x`, 'impossible length': `${b64('{"alg":"none"}')}.abcde.x`,
      'header is a list': token({}, '[1]'), 'claims are a list': token('[1]'), 'claims are text': token('"x"'), 'claims are null': token('null'),
      'claims are not JSON': token('{a:1}'), 'cut JSON': token('{"a":'),
      'claims are not UTF-8': `${b64('{"alg":"none"}')}.${b64(Uint8Array.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]))}.x`,
      'too long': token({ a: 'x'.repeat(JWT_MAX_CHARS) }),
    };
    for (const [name, text] of Object.entries(bad)) expect(decodeJwt(text), name).toBeUndefined();
  });

  it('claims nested very deeply are shown as sent: indenting them would make 450 MB of 40 KB (REVIEW-17 #2)', () => {
    const nested = (n: number) => `{"a":${'['.repeat(n)}"}]"${']'.repeat(n)}}`;
    expect(decodeJwt(token(nested(15_000)))!.claims).toBe(nested(15_000));
    expect(decodeJwt(token(nested(JWT_MAX_DEPTH)))!.claims).toBe(nested(JWT_MAX_DEPTH));
    expect(decodeJwt(token(nested(JWT_MAX_DEPTH - 1)))!.claims.split('\n')).toHaveLength(2 * JWT_MAX_DEPTH + 1);
  });

  it('gives no time for claims that are not a usable number, and takes the last duplicate like JSON.parse', () => {
    expect(decodeJwt(token('{"exp":"100","iat":null,"nbf":1e300}'))!.times).toEqual([]);
    expect(decodeJwt(token('{"exp":-1e400}'))!.times).toEqual([]);
    expect(decodeJwt(token('{"exp":1,"e\\u0078p":2}'))!.times).toEqual([{ claim: 'exp', at: 2000 }]);
  });

  it('stays quick and quiet with hostile input', () => {
    const deep = token(`${'['.repeat(40_000)}`);
    const nested = token(`{"a":${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}}`);
    const started = performance.now();
    for (const t of [deep, nested, `${'a'.repeat(60_000)}.${'.'.repeat(100)}`, '__proto__.constructor.x', token('{"__proto__":{"exp":5}}')]) {
      expect(() => decodeJwt(t)).not.toThrow();
    }
    expect(decodeJwt(token('{"__proto__":{"exp":5}}'))!.times).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000 * TIME_SCALE);
  });
});

describe('bearerToken', () => {
  it('takes the token of the Bearer scheme only', () => {
    expect(bearerToken('Bearer a.b.c')).toBe('a.b.c');
    expect(bearerToken('bearer   a.b.c ')).toBe('a.b.c');
    for (const v of ['', 'Bearer', 'Bearer ', 'Basic a.b.c', 'a.b.c', 'Bearer a.b.c, x=y', 'Bearer a b', 'XBearer a.b.c']) expect(bearerToken(v), v).toBeUndefined();
  });
});

describe('claimText', () => {
  const REQ = 1_700_000_000_500; // half a second into a second, as real requests are
  const S = 1_700_000_000;
  const at = (claim: 'exp' | 'iat' | 'nbf', seconds: number) => claimText(claim, (S + seconds) * 1000, REQ);

  it('says whether the token was valid when the request was sent', () => {
    expect(at('exp', -180)).toEqual({ text: 'expired 3 min before this request', bad: true });
    expect(at('exp', 3600)).toEqual({ text: 'expires 1 h after this request', bad: false });
    expect(at('exp', 0)).toEqual({ text: 'expired less than 1 s before this request', bad: true }); // RFC 7519: "on or after"
    expect(at('nbf', -60)).toEqual({ text: 'valid since 1 min before this request', bad: false });
    expect(at('nbf', 90)).toEqual({ text: 'not valid until 1 min after this request', bad: true });
    expect(at('iat', -5)).toEqual({ text: 'issued 5 s before this request', bad: false });
    expect(at('iat', 5)).toEqual({ text: 'issued 5 s after this request', bad: false });
  });

  it('uses the unit that fits', () => {
    const H = 3600, D = 24 * H;
    const span = (s: number) => at('exp', s).text.replace(/^expires (.*) after this request$/, '$1');
    expect([59, 60, 59 * 60 + 59, H, 2 * H + 300, D - 1, D, 3 * D + 4 * H, 30 * D, 365 * D, 5000 * 365 * D].map(span)).toEqual(
      ['59 s', '1 min', '59 min', '1 h', '2 h 5 min', '23 h 59 min', '1 day', '3 days 4 h', '30 days', '1 year', '5,000 years']);
  });
});

it('localDateTime is local time to the second', () => {
  expect(localDateTime(new Date(2026, 0, 5, 7, 8, 9).getTime())).toBe('2026-01-05 07:08:09');
});

describe('looksLikeJwt', () => {
  it('says yes to every token that can be decoded, without reading the claims', () => {
    for (const t of [token({ a: 1 }), token({}, { alg: 'none' }, ''), token(' {"a":1}'), token({ s: 'ûïÿ'.repeat(300) })]) {
      expect(looksLikeJwt(t)).toBe(true);
      expect(decodeJwt(t)).toBeDefined();
    }
    expect(looksLikeJwt(token('{"a":'))).toBe(true); // only "Decode" finds out
  });
  it('says no to other text, claims that are no object, and headers that are too long', () => {
    for (const t of ['', 'www.example.com', '1.2.3', 'Bearer x', token('[1]'), token('"x"'), token({}, '[1]'), `${token({})}.x.y`, token({ a: 'x'.repeat(JWT_MAX_CHARS) }),
      token({}, { alg: 'x', x5c: 'a'.repeat(JWT_MAX_HEADER_CHARS) })]) expect(looksLikeJwt(t), t.slice(0, 40)).toBe(false);
  });
});
