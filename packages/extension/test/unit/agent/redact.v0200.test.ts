// CONTRACTS §28.3 / §8: what the report's author found getting through the agents' redaction, with the variations someone who wants a
// secret to get through would try; what must stay readable; and that hostile input costs no more than its length.
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { cleanMessage, Secrets } from '../../../src/report/clean';
import { restoreRedactedJson, restoreRedactedQuery } from '../../../src/agent/shared';
import { redactBodyText, redactFrameText, redactGraphqlDocument, redactHeaders, redactJsonText, redactLogLine, redactText, redactUrl, redactUrlsIn } from '../../../src/agent/redact';
import { redactRecord } from '../../../src/agent/tools/store';
import { redactExchange, redactJsonValue } from '../../../src/agent/samples';
import { expectWithin } from '../timing';

const enc = encodeURIComponent;
const twice = (s: string) => enc(enc(s));
const JSON_CT = { 'content-type': 'application/json' };
const FORM_CT = { 'content-type': 'application/x-www-form-urlencoded' };
const json = (v: unknown) => redactBodyText(JSON.stringify(v), JSON_CT);
const body = (text: string, type = 'application/json') => redactBodyText(text, { 'content-type': type });
const S = 'canary1x';
const API = 'https://api.example/x';
// Put together here so that no scanner takes them for real ones.
const PEM = (kind = 'RSA ') => `-----BEGIN ${kind}${'PRIVATE'} KEY-----\nMIIcanary1x\nabc=\n-----END ${kind}${'PRIVATE'} KEY-----`;
const SK = ['sk', 'live', 'canary1x99'].join('_');
const OPAQUE = ['Zx9aB3dE5fG7hJ9k', 'L1mN3pQ5rS7tcanary1xU9v'].join('');

/** [what, the redacted text, what must still be in it] */
type Row = [string, () => string, ...string[]];
const hides = (name: string, rows: Row[]) =>
  describe(name, () => {
    it.each(rows)('%s', (_n, run, ...kept) => {
      const out = run();
      expect(out).not.toMatch(/canary/i);
      expect(out).toMatch(/redacted/);
      for (const k of kept) expect(out).toContain(k);
    });
  });

hides('addresses inside addresses', [
  ['a token', () => redactUrl(`${API}?next=${enc(`https://app.example/cb?access_token=${S}&x=1`)}&page=2`), 'next=https%3A%2F%2Fapp.example%2Fcb%3F', '%26x%3D1', '&page=2'],
  ['encoded twice', () => redactUrl(`${API}?next=${enc(`https://a.example/?u=${enc(`https://b.example/?token=${S}&y=2`)}`)}`), '%2526y%253D2'],
  ['the whole address encoded twice', () => redactUrl(`${API}?next=${twice(`https://b.example/?token=${S}`)}`), 'b.example'],
  ['encoded three times', () => redactUrl(`${API}?next=${enc(twice(`https://b.example/?token=${S}`))}`)],
  ['deeper than anyone looks', () => redactUrl(`${API}?next=${Array.from({ length: 9 }).reduce<string>((u) => `https://a.example/?u=${enc(u)}`, `https://a.example/?token=${S}`)}`)],
  ['not encoded at all', () => redactUrl(`${API}?next=https://app.example/cb?access_token=${S}`), 'https://app.example/cb?'],
  ['lower-case escapes', () => redactUrl(`${API}?next=https%3a%2f%2fapp.example%2f%3ftoken%3d${S}`)],
  ['a broken escape beside it', () => redactUrl(`${API}?next=${enc(`https://app.example/?token=${S}`)}%FF`)],
  ['a broken escape and a name that is encoded', () => redactUrl(`${API}?next=https%3A%2F%2Fapp.example%2F%3Fpass%77ord%3D${S}%zz`)],
  ['in the fragment inside', () => redactUrl(`${API}?next=${enc(`https://app.example/#id_token=${S}`)}`)],
  ['in the fragment outside', () => redactUrl(`${API}#next=${enc(`/cb?token=${S}`)}`)],
  ['a relative address', () => redactUrl(`${API}?next=${enc(`/cb?token=${S}`)}`), '%2Fcb'],
  ['a relative address without a slash', () => redactUrl(`${API}?next=${enc(`cb?token=${S}`)}`)],
  ['parameters without an address', () => redactUrl(`${API}?state=${enc(`a=1&token=${S}`)}`), 'a%3D1'],
  ['separated by semicolons', () => redactUrl(`${API}?state=a%3D1%3Btoken%3D${S}`)],
  ['user and password', () => redactUrl(`${API}?u=${enc(`https://sam:${S}@b.example/y`)}`), 'b.example%2Fy'],
  ['user and password with a quote and a space', () => redactUrl(`${API}?u=${enc(`https://sam:a' ${S}@b.example/y`)}`), 'b.example'],
  ['user and password of a database', () => redactUrl(`${API}?u=${enc(`postgres://sam:${S}@db.example/shop`)}`), 'db.example'],
  ['user and password, twice', () => redactUrl(`${API}?u=${twice(`https://sam:${S}@b.example/y`)}`), 'b.example'],
  ['in a path segment', () => redactUrl(`https://proxy.example/get/${enc(`https://b.example/?token=${S}`)}/raw`), '/raw'],
  ['user and password in a path', () => redactUrl(`https://proxy.example/get/https://sam:${S}@b.example/y`), 'b.example/y'],
  ['a text that ends before the @', () => redactText(`cannot open https://sam:${S}`), 'cannot open'],
  ['a pair beside an encoded address', () => redactText(`(pin:${S},next=%2Fcb%3Ftoken%3D${S})`), '(pin:'],
  ['the rest of a value that is only half encoded', () => redactText(`see %3Ftoken%3Dabc/${S} now`), ' now'],
  ['parameters of a segment, one of them encoded', () => redactUrl(`https://a.example/x;%3Fa=1;token=${S}`)],
  ['JSON in a parameter of any name', () => redactUrl(`${API}?filter=${enc(`{"token":"${S}","page":3}`)}`), 'page'],
  ['a form', () => redactBodyText(`user=sam&next=${enc(`/cb?token=${S}`)}`, FORM_CT), 'user=sam'],
  ['a JSON text', () => json({ next: `${API}?next=${enc(`https://b.example/?token=${S}`)}` })],
  ['a header', () => String(redactHeaders({ location: `${API}?next=${enc(`https://b.example/?token=${S}`)}` })!.location)],
  ['by itself in a text', () => redactText(`cannot open https%3A%2F%2Fb.example%2F%3Ftoken%3D${S} now`), 'cannot open', ' now'],
  ['user and password by themselves in a text', () => redactText(`cannot open https%3A%2F%2Fsam%3A${S}%40b.example%2Fy now`), 'b.example', ' now'],
  ['part of an address in a text', () => redactUrlsIn(`rest: %2Fcb%3Ftoken%3D${S} now`), ' now'],
  ['a log line', () => redactLogLine(`go ${API}?next=${enc(`https://b.example/?token=${S}`)}`)],
]);

const LOGIN = 'mutation L($e: String!, $p: String!) { login(email: $e, password: $p) { id } }';
hides('GraphQL variables under another name', [
  ['the variable of a password argument', () => json({ query: LOGIN, variables: { e: 'sam@shop.example', p: S } }), 'sam@shop.example', 'password: $p'],
  ['variables before the document', () => json({ variables: { p: S }, query: LOGIN })],
  ['a comma, a comment and a line end between', () => json({ query: 'mutation($p:String){login(password:,#c\n $p){id}}', variables: { p: S } })],
  ['in a list', () => json({ query: 'mutation($p:String){a(tokens: [$p]){id}}', variables: { p: S } })],
  ['in an object', () => json({ query: 'mutation($p:String){a(credentials: {value: $p}){id}}', variables: { p: S } })],
  ['an object, a number', () => json({ query: 'mutation($p:P,$n:Int){a(auth: $p, pin: $n){id}}', variables: { p: { a: [S] }, n: 99 } })],
  ['several at once', () => json([{ query: '{a}' }, { query: LOGIN, variables: { p: S } }])],
  ['a WebSocket message', () => redactFrameText(JSON.stringify({ type: 'subscribe', payload: { query: LOGIN, variables: { p: S } } }))],
  ['escaped names', () => body(`{"qu\\u0065ry":"mutation(\\u0024p:String){login(password:\\u0024p){id}}","variables":{"\\u0070":"${S}"}}`)],
  ['variables as a text', () => json({ query: LOGIN, variables: JSON.stringify({ p: S }) })],
  ['cut in the variables', () => body(JSON.stringify({ query: LOGIN, variables: { p: S } }).slice(0, -4))],
  ['cut in the document', () => body(`{"variables":{"p":"${S}"},"query":"mutation($p:String){login(password:$p){id`)],
  ['GET', () => redactUrl(`${API}?query=${enc(LOGIN)}&variables=${enc(JSON.stringify({ p: S }))}`)],
  ['GET, variables first', () => redactUrl(`${API}?variables=${enc(JSON.stringify({ p: S }))}&query=${enc(LOGIN)}`)],
  ['decoded values', () => JSON.stringify(redactJsonValue({ query: LOGIN, variables: { p: S } }))],
  ['a literal in an object', () => redactGraphqlDocument(`mutation { a(credentials: {user: "${S}", x: {y: ["${S}"]}}, b: "ok") { id } }`), 'b: "ok"'],
]);

hides('JSON that is cut, or several values', [
  ['a secret object', () => body(`{"list":[1],"credentials":{"user":"sam","value":"${S}"},"x":"unfin`), '"list":[1]'],
  ['a secret object that is cut itself', () => body(`{"a":1,"tokens":["${S}","canary-tw`), '"a":1'],
  ['with brackets in its texts', () => body(`{"auth":{"a":"}]","b":"\\"}","c":"${S}"},"x":"unf`), '"x":"unf'],
  ['an escaped name', () => body(`{"cr\\u0065dentials":{"v":"${S}"},"p\\u0061ssword":"${S}","x":`)],
  ['lines', () => body(`{"a":1}\n{"auth":{"k":"${S}"}}\n{"b":2}`, 'application/x-ndjson'), '{"a":1}\n', '\n{"b":2}'],
  ['values without anything between', () => body(`{"a":1}{"auth":{"k":"${S}"}}`), '{"a":1}'],
  ['an object over several lines after one that is whole', () => body(`{"a":1}\n{\n  "auth": {\n    "k": "${S}"\n  },\n`)],
  ['garbage first', () => body(`)]}',\n{"auth":{"k":"${S}"},"b":2}`), '"b":2'],
  ['a comment and a comma too many', () => body(`{"a":1, // x\n "auth":{"k":"${S}",},}`), '"a":1'],
  ['an address in cut JSON', () => body(`{"next":"${API}?token=${S}&p=2","x":`), 'p=2'],
  ['an address that is cut', () => body(`{"a":1,"next":"${API}?p=2&token=${S}`), 'p=2'],
  ['a long token in cut JSON', () => body(`{"access":"${OPAQUE}","list":["${OPAQUE}",`)],
  ['JSON in a text in cut JSON', () => body(`{"log":${JSON.stringify(JSON.stringify({ auth: { k: S } }))},"x":`)],
  ['a document in cut JSON', () => body(`{"query":"mutation{login(password:\\"${S}\\"){id}}","x":`)],
  ['a document that is cut', () => body(`{"query":"mutation{login(password:\\"${S}`)],
  ['a raw line end in a text', () => body(`{"password":"a\n${S}","b":2}`), '"b":2'],
  ['single quotes', () => body(`{'user':'sam','password':'${S}'}`), 'sam'],
  ['no quotes', () => body(`{user: sam, password: ${S}}`), 'user: sam'],
  ['a WebSocket message', () => redactFrameText(`{"a":1}\n{"auth":{"k":"${S}"}}`), '{"a":1}'],
  ['more brackets than a parser takes', () => body(`${'['.repeat(100_000)}{"auth":{"k":"${S}"}}`)],
  ['far down in JSON in texts', () => json({ a: JSON.stringify({ a: JSON.stringify({ a: JSON.stringify({ a: JSON.stringify({ a: JSON.stringify({ token: S }) }) }) }) }) })],
]);

hides('name and value apart', [
  ['name first', () => json([{ name: 'password', value: S }, { name: 'size', value: 'XL' }]), 'XL', '"name":"password"'],
  ['value first', () => json({ value: S, key: 'api_key' })],
  ['others between', () => json({ name: 'password', type: 'text', required: true, value: S })],
  ['other spellings', () => json([{ Name: 'X-Auth-Token', Value: S }, { field: 'cvv', val: 913 }, { type: 'password', value: S }, { label: 'API Key', value: S }])],
  ['a list or an object as the value', () => json([{ name: 'authorization', value: [S] }, { name: 'cookie', value: { a: S } }])],
  ['one word as text, content or data', () => json([{ name: 'token', content: S }, { id: 'password', text: S }, { key: 'session', data: S }])],
  ['escaped', () => body(`{"n\\u0061me":"p\\u0061ssword","value":"${S}"}`)],
  ['cut after it', () => body(`[{"name":"password","value":"${S}"},{"value":"${S}","name":"otp"},{"na`)],
  ['cut in it', () => body(`[{"name":"password","required":true,"value":"canary1`), '"required":true'],
  ['cut before the end of its object', () => body(`[{"value":"${S}","name":"password","x`)],
  ['after garbage', () => body(`)]}'\n[{"name":"password","x":1,"value":"${S}"},{"value":"${S}","name":"otp"}]`)],
  ['decoded values', () => JSON.stringify(redactJsonValue([{ name: 'password', value: S }]))],
  ['a form in JSON in a parameter', () => redactUrl(`${API}?f=${enc(JSON.stringify([{ name: 'pin', value: S }]))}`)],
]);

hides('private keys', [
  ['in JSON', () => json({ pem: PEM(), a: 1 }), '"a":1'],
  ['of other kinds', () => json([PEM(''), PEM('EC '), PEM('OPENSSH '), PEM('ENCRYPTED '), PEM('PGP ').replace(/KEY-/g, 'KEY BLOCK-')])],
  ['in JSON that is cut', () => body(`{"a":1,"pem":${JSON.stringify(PEM()).slice(0, 60)}`), '"a":1'],
  ['in a text', () => body(`here:\n${PEM()}\nbye`, 'text/plain'), 'here:', 'bye'],
  ['without its end', () => body(`here:\n${PEM().slice(0, 50)}`, 'text/plain'), 'here:'],
  ['line ends written out twice', () => json({ env: JSON.stringify({ k: PEM().replace(/\n/g, '\\n') }) })],
  ['in a parameter', () => redactUrl(`${API}?k=${enc(PEM())}`)],
  ['in a message', () => redactText(`bad key ${PEM()} given`), ' given'],
]);

hides('forms with another content type', [
  ['JSON', () => body(`user=sam&password=${S}`), 'user=sam'],
  ['with signs in it', () => body(`user=sam&password=a,'"${S};x&b=2`), 'user=sam', 'b=2'],
  ['with a space', () => body(`user=sam&password=my ${S}&b=2`), 'b=2'],
  ['only one', () => body(`password=a,${S}`)],
  ['encoded name', () => body(`user=sam&p%61ssword=${S}`), 'user=sam'],
  ['a name in brackets', () => body(`user[name]=sam&user[password]=${S}`), 'user[name]=sam'],
  ['an address inside', () => body(`a=1&next=${enc(`/x?token=${S}`)}`), 'a=1'],
  ['none', () => redactBodyText(`user=sam&password=a,${S}`), 'user=sam'],
  ['text', () => body(`user=sam&password=a,${S}`, 'text/plain'), 'user=sam'],
  ['as a JSON text', () => body(JSON.stringify(`user=sam&password=${S}`)), 'user=sam'],
]);

hides('a name and its value in a sentence', [
  ['after another name', () => json({ message: `bad request: password=${S}, user=sam` }), 'bad request', 'user=sam'],
  ['in a text body', () => body(`bad request: password=${S}, user=sam`, 'text/plain'), 'user=sam'],
  ['without a digit', () => json({ message: 'bad request: password=canary' })],
  ['with a colon', () => json({ message: `error:password: ${S}` })],
  ['three names', () => json({ message: `token: note: api_key=${S}` })],
  ['in quotes', () => json({ message: `bad password="my ${S} x" given` }), ' given'],
  ['in single quotes', () => json({ message: `{'user': 'sam', 'password': 'my ${S}'}` }), 'sam'],
  ['quotes that are escaped', () => redactText(`body was {\\"password\\":\\"${S}\\"}`)],
  ['as Dart prints a map', () => json({ message: `Exception: {user: sam, password: ${S}}` }), 'user: sam'],
  ['a command', () => json({ message: `mysql --password=${S} -u sam` }), '-u sam'],
  ['an arrow', () => json({ message: `[password => ${S}]` })],
  ['in brackets', () => json({ message: `invalid user[password]=${S}` })],
  ['a scheme', () => json({ message: `sent authorization: Token ${S}` })],
  ['a transport error', () => redactText(`Failed: password=${S}`), 'Failed:'],
  ['a WebSocket message', () => redactFrameText(`login failed: password=${S}`), 'login failed'],
  ['a header', () => String(redactHeaders({ 'x-error': `bad request: password=${S}` })!['x-error']), 'bad request'],
  ['a parameter', () => redactUrl(`${API}?error_description=${enc(`bad request: password=${S}`)}`), 'bad%20request'],
  ['a short code', () => json({ message: 'cvv: 913canary' })],
  ['a scheme at the end of the value', () => redactLogLine(`auth: type=Bearer ${S}`)],
  ['what begins as if it was hidden', () => json({ message: `password=[redacted]${S}` })],
  ['a known kind of key', () => json({ message: `key ${SK} is not valid` }), 'is not valid'],
  ['more than anyone looks at', () => json({ message: `bad: password=${'x'.repeat(9_000)}${S}` })],
]);

hides('REVIEW-20 #7: all of a header line in a text', [
  ['a bearer', () => body(`Authorization: Bearer ${S}`, 'text/plain')],
  ['a digest', () => body(`GET / HTTP/1.1\r\n  Authorization: Digest username="a", response="${S}"\r\nAccept: x`, 'text/plain'), 'Accept: x'],
  ['cookies', () => body(`> Cookie: a=b; x=${S}\n< Set-Cookie: sid=1; y=${S}\nHost: h`, 'text/plain'), 'Host: h'],
  ['in a command', () => body(`curl -H 'Authorization: Bearer ${S}' https://a.example`, 'text/plain'), 'https://a.example'],
  ['one name in the place of a value', () => redactText(`no Authorization: Cookie: ${S}`)],
  ['and with a scheme', () => redactText(`no Cookie: Cookie: Bearer ${S}`)],
]);

hides('REVIEW-20 #8: answers that say what was wrong with which value', [
  ['express-validator', () => json({ errors: [{ type: 'field', value: S, msg: 'Invalid value', path: 'password', location: 'body' }] }), 'Invalid value'],
  ['Spring', () => json({ errors: [{ field: 'password', rejectedValue: S, message: 'too short' }] }), 'too short'],
  ['FastAPI', () => json({ detail: [{ type: 'string_too_short', loc: ['body', 'password'], msg: 'String should have', input: S }] }), 'String should have'],
  ['a list of secrets', () => json({ loc: ['body', 'tokens', 0], input: S })],
  ['JSON Patch', () => json([{ op: 'replace', path: '/user/password', value: S }, { op: 'replace', path: '/city', value: 'Paris' }]), 'Paris'],
  ['a path with dots', () => json({ path: '$.user["password"]', value: { a: S } })],
  ['old and new', () => json({ field: 'password', oldValue: S, newValue: S })],
  ['decoded', () => JSON.stringify(redactJsonValue({ loc: ['body', 'password'], input: S }))],
  ['cut', () => body(`{"detail":[{"loc":["body","password"],"input":"${S}`)],
  ['after garbage', () => body(`)]}'\n{"loc":["body","password"],"input":"${S}"}`)],
]);

hides('REVIEW-20 #11: records of a store', [['variables', () => JSON.stringify(redactRecord({ id: 1, query: LOGIN, variables: { p: S } }))]]);

hides('REVIEW-20 #5: a name and its value, wherever they stand in the sentence', ['login failed with password', 'login failed for password', 'with password', 'Bad token', 'Invalid token', 'user sam has token'].map((t): Row => [t, () => cleanMessage(`${t} ${S}`, new Secrets(), (p) => p), t]));

// ------------------------------------------------------------------ what is no secret

describe('REVIEW-20 #9: a name that only holds the letters of a secret one', () => {
  it.each([
    [{ name: 'Passenger', value: 3 }], [{ key: 'compass', value: 'north' }], [{ id: 'author', content: 'Tolkien' }], [{ m: 'x = y; author=Sam' }], [{ key: 'session_count', value: 12 }],
    [{ path: '/auth/city', value: 'Paris' }], [{ loc: ['token', 'city'], input: 'Paris' }], [{ path: ['password'], expected: 'string', received: 'undefined' }],
  ])('%j', (v) => {
    expect(json(v)).toBe(JSON.stringify(v));
    expect(redactJsonValue(v)).toEqual(v);
  });

  it.each(['author=', 'password=', 'dbpass=', 'user_pass=', 'sessionkey=', 'newpassword='])('%s in a sentence', (name) => {
    expect(json({ m: `x = y; ${name}Sam1` }).includes('Sam1')).toBe(name === 'author=');
  });
});

describe('what is no secret stays as it is', () => {
  it.each([
    ['Invalid token: expired'], ['Password: must be 8 characters or longer'], ['auth: ok'], ['Token: {token}'], ['passed: 120, failed: 3'], ['author: J. K. 1965'], ['session: 3 of 5'],
    ['see https://docs.example/a?b=1#c'], ['12:30:45'], ['a=b, c=d'], ['Token refresh: https://auth.example/x1'], ['x == y'], ['50% = half %3D'], ['wrong password'], ['sessionCount: 1200'], ['auth: 401'], ['connect to http://localhost:8080 or http://[::1]:80, http://localhost:*/x'],
    ['-----BEGIN PUBLIC KEY-----\nMIIabc\n-----END PUBLIC KEY-----'], ['ask-live_chat'],
  ])('%j', (text) => {
    expect(json({ message: text })).toBe(JSON.stringify({ message: text }));
    expect(redactJsonValue({ message: text })).toEqual({ message: text });
  });

  it.each([
    [{ field: 'password', message: 'is too short' }], [{ name: 'password', label: 'Password', type: 'password', value: '' }], [{ name: 'token', value: null }, { name: 'auth', value: true }],
    [{ id: 'password', text: 'Enter your password' }], [{ name: 'email', value: 'x1' }], [{ value: 'x1', other: 'password' }], [{ label: 'Did you forget your password today?', value: 5 }],
    [{ query: 'query($p:Int){a(page:$p){id}}', variables: { p: 5 } }], [{ query: LOGIN, other: { p: 5 } }], [{ query: 'red shoes: size 5', variables: { p: 1 } }], [{ key: 'auth', data: { a: 1 } }],
  ])('%j', (...v) => {
    expect(json(v)).toBe(JSON.stringify(v));
    expect(redactJsonValue(v)).toEqual(v);
  });

  it('addresses, byte for byte', () => {
    for (const u of [
      `${API}?next=${enc('https://app.example/cb?a=1&b=2')}`, `${API}?next=https://app.example/a%20b?x=1`, `${API}?q=a%3Db&f=%7B%22a%22%3A1%7D`, `${API}?q=100%25%20=x&e=sam%40shop.example`,
      'https://a.example/users/sam%40shop.example/a%3Db', `${API}?b=YWJjZA==&t=2026-12-26T10:00:00%2B02:00`, `${API}?q=${enc('red: 5')}`, `${API}?next=%FF%zz`,
    ]) expect(redactUrl(u)).toBe(u);
  });

  it('JSON, cut JSON and lines, byte for byte', () => {
    for (const t of ['{"a": 1.0, "b": [1e400, "x\\u0041\\/y"', '{"a":1}\n\n{"b":"c:d"}\r\n', '{"a":"x', '{"a', '{', '[', '"', '{"a":1,}', '{"a":\n', '{"u":"https:\\/\\/x.example\\/?a=1","b"', 'a=b c', '=', '&&=&', '<a href="/x?y=1">z</a>']) {
      expect(body(t)).toBe(t);
      expect(body(t, 'text/plain')).toBe(t);
    }
  });

  it('a second time changes nothing', () => {
    for (const t of [`{"a":"${API}?next=${enc(`/x?token=${S}`)}","password":"${S}","m":"bad: password=${S}"}`, `password=${S}&b=1`, `bad request: password=${S}, x`]) {
      const once = body(t);
      expect(body(once)).toBe(once);
    }
    const url = redactUrl(`${API}?next=${enc(`https://a.example/?u=${enc(`/x?token=${S}`)}`)}`);
    expect(redactUrl(url)).toBe(url);
  });
});

describe('a line of a script', () => {
  const HEX = '5f2c9d0e8b7a6c5d4e3f5f2c9d0e8b7a';
  it.each([
    `GET https://api.example.com/v1/orders/${HEX}`, `GET https://api.example/v1/userOrders/${HEX}/items?page=2`, `GET /v1/userOrders/${HEX}`, `loaded orders/${HEX}`,
    `see https://files.example/a/${HEX.toUpperCase()}`, 'GET https://api.example/v1/orders/1b4e28ba-2fa1-11d2-883f-0016d3cca427',
  ])('keeps %s', (line) => expect(redactLogLine(line)).toBe(line));

  it('still takes the bytes of a message', () => {
    for (const b64 of ['CgZzYW0/MTISCGNhbmFyeTF4', 'AAECAwQFBgcICQ/oLDA0ODw=', 'CghjYW5hcnkxeBIEYWJjZA==']) {
      expect(redactLogLine(`message ${b64}`)).not.toContain(b64);
      expect(redactLogLine(`https://api.example/v1/${b64.replace(/\//g, '')}`)).not.toContain(b64.replace(/\//g, ''));
    }
  });
});

describe('a value that goes back as the agent saw it', () => {
  it('is the original one, also when only a part of it was hidden', () => {
    const url = `${API}?next=${enc(`https://a.example/?u=${enc(`/x?token=${S}`)}`)}&p=1`;
    expect(restoreRedactedQuery(redactUrl(url).replace('p=1', 'p=2'), url)).toBe(url.replace('p=1', 'p=2'));
    const v = { next: `${API}?token=${S}`, list: [{ name: 'password', value: S }], n: 1 };
    expect(restoreRedactedJson({ ...(redactJsonValue(v) as object), n: 2 }, v)).toEqual({ ...v, n: 2 });
    expect(restoreRedactedJson({ next: `${API}?token=[redacted]&x=1` }, v)).toEqual({ next: `${API}?token=[redacted]&x=1` });
  });
});

describe('REVIEW-20 #3, #4: what goes back must stay hidden', () => {
  const field = { name: 'password', value: [S] };
  const login = { query: LOGIN, variables: { p: [S] } };
  it.each<[string, unknown, unknown]>([
    ['a list', { name: 'x', value: ['[redacted]'] }, field],
    ['a list in a list', { name: 'x', value: [['[redacted]']] }, { name: 'password', value: [[S]] }],
    ['an object in a list', { name: 'x', value: [{ k: '[redacted]' }] }, { name: 'password', value: [{ k: S }] }],
    ['an object', { name: 'x', value: { k: { z: '[redacted]' } } }, { name: 'password', value: { k: { z: S } } }],
    ['a list one level down', { a: [{ value: ['[redacted]'] }] }, { a: [field] }],
    ['a list under a path', { path: '/city', input: ['[redacted]'] }, { path: '/password', input: [S] }],
    ['a list as a variable', { query: '{a}', variables: { p: ['[redacted]'] } }, login],
    ['an object as a variable', { query: '{a}', variables: { p: { q: '[redacted]' } } }, { query: LOGIN, variables: { p: { q: S } } }],
    ['variables as a text', { query: '{a}', variables: '{"p":"[redacted]"}' }, { query: LOGIN, variables: JSON.stringify({ p: S }) }],
  ])('%s', (_n, written, stored) => {
    expect(JSON.stringify(redactJsonValue(restoreRedactedJson(written, stored)))).not.toContain(S);
    expect(JSON.stringify(redactRecord(restoreRedactedJson(written, stored)))).not.toContain(S);
  });

  it('and does go back where it stays so', () => {
    expect(restoreRedactedJson({ name: 'password', value: ['[redacted]', 'b'] }, field)).toEqual({ name: 'password', value: [S, 'b'] });
    expect(restoreRedactedJson({ ...login, variables: { p: '[redacted]', e: 1 } }, login)).toEqual({ ...login, variables: { p: [S], e: 1 } });
    const text = { query: LOGIN, variables: JSON.stringify({ p: S }) };
    expect(restoreRedactedJson(redactJsonValue(text), text)).toEqual(text);
  });

  it('variables of an address only beside their document', () => {
    const url = `${API}?query=${enc(LOGIN)}&variables=${enc(JSON.stringify({ p: S }))}&x=1`;
    const seen = redactUrl(url);
    expect(restoreRedactedQuery(seen.replace('x=1', 'x=2'), url)).toBe(url.replace('x=1', 'x=2'));
    expect(restoreRedactedQuery(`${API}?query=${enc(LOGIN)}&variables=[redacted]`, url)).toBe(url.replace('&x=1', ''));
    const variables = seen.slice(seen.indexOf('variables='), seen.indexOf('&x=1'));
    for (const v of ['variables=[redacted]', variables]) for (const q of [`query=${enc('{ me(p: $p) }')}&`, '']) expect(redactUrl(restoreRedactedQuery(`${API}?${q}${v}`, url))).not.toContain(S);
  });
});

it('text and decoded values are shown alike', () => {
  const v = { a: [{ name: 'otp', value: 5 }], q: { query: LOGIN, variables: { p: S, e: 'x' } }, u: `${API}?next=${enc(`/x?token=${S}`)}`, m: `bad: password=${S}`, s: JSON.stringify({ auth: 1 }), password: null };
  expect(JSON.parse(redactJsonText(JSON.stringify(v)))).toEqual(redactJsonValue(v));
  const e = redactExchange({ id: 'e', startedAt: 1, method: 'POST', url: API, requestHeaders: JSON_CT, requestBody: { text: JSON.stringify(v), encoding: 'utf8' }, state: 'completed' } as Exchange);
  expect(JSON.stringify(e)).not.toContain('canary');
});

// ------------------------------------------------------------------ hostile sizes

describe('REVIEW-20 #1, #2, #10: what once cost more than its length', () => {
  const document = (n: number) => `{l(${Array.from({ length: n }, (_, i) => `token:$v${i}`).join()})}`;
  it.each<[string, () => string]>([
    ['many names above many open objects', () => body(`{"query":"${document(80_000)}","variables":{"b":1},"z":${'{"a":'.repeat(3_000)}1`)],
    ['many names beside many variables', () => body(`{"query":"${document(20_000)}",${'"variables":"{}",'.repeat(20_000)}"z":1}`)],
    ['the same in an address', () => redactUrl(`${API}?query=${enc(document(20_000))}${'&variables={}'.repeat(20_000)}`)],
    ['the same, cut', () => redactUrl(`${API}?query=${enc(document(20_000))}${'&variables={'.repeat(100_000)}`)],
    ['names without a value', () => json({ m: 'password:'.repeat(550_000) })],
    ['names with a value that is hidden already', () => json({ m: 'password=[redacted]='.repeat(250_000) })],
    ['bad escapes', () => body('"\\x"'.repeat(1_250_000))],
  ])('%s', async (_n, run) => {
    await expectWithin(run, 3_000, 1);
  }, 60_000);

  it('more variables than anyone counts are all hidden', () => {
    expect(json({ query: document(2_000), variables: { v1999: S, other: S } })).not.toContain(S);
    expect(redactUrl(`${API}?query=${enc(document(2_000))}&variables=${enc(JSON.stringify({ v1999: S }))}`)).not.toContain(S);
    expect(JSON.stringify(redactJsonValue({ query: document(2_000), variables: { v1999: S } }))).not.toContain(S);
  });

  it('escapes read as JSON does', () => {
    for (const v of ['\b\f\n\r\t"\\/é😀', '\\u0041', 'a\\']) expect(body(`${JSON.stringify({ password: 1, m: `token=${S} ${v}` })},`)).toContain(JSON.stringify(` ${v}`).slice(1, -1));
  });
});

describe('5 MB of anything takes time by its length', () => {
  const fill = (s: string, n = 5_000_000) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const PIECES = [
    '"', '\\"', '"a":', '"auth":{', '"auth":[', '{"a":', '[', '{"name":"password",', '{"name":"password","value":', '"value":"x",', '{"query":"{a(password:$p)}","variables":{"p":', '{"variables":{', 'password=', 'password:',
    'a:', '-', '--a-', 'a-', '=', '&', 'a=1&', '%', '%25', '%3D', '%3A%2F%2F', 'https%3A%2F%2F', 'https%3A%2F%2Fa%3A', '%3Ftoken%3D', 'https://', 'https://a@', '/a?', '/?a=/', '?a=', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', 'eyJ',
    'sk-', 'x', 'x ', '(', '<a ', 'A1b', "'", "password='", 'password=\\"', '/a1', 'a/', '\n', '{}\n', '{"a":1}\n', '"a":"b",', '$p', '#', '\\', '\\\\"',
  ];
  it.each(PIECES)('%j', async (piece) => {
    const text = fill(piece);
    for (const run of [() => body(text), () => body(`{"a":"x",${text}`), () => body(text, 'text/plain'), () => redactUrl(`${API}?a=${text}`), () => redactBodyText(`query=${text}&a=${text}`, FORM_CT), () => redactFrameText(text)]) {
      await expectWithin(run, 6_000, 1);
    }
  }, 120_000);
});
