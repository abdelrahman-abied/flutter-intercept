// CONTRACTS §28.3: a request as Markdown to send to a colleague. Three things must hold for any traffic: no recognised
// secret is in it, text of the app or a server never becomes markup, and it says so when the answer wasn't the server's.
import { createRequire } from 'module';
import { describe, expect, it } from 'vitest';
import type { Exchange } from '@flutter-intercept/proxy';
import { MAX_REPORT_CHARS, reportFileName, reportRefusal, requestReport, type ReportError, type ReportOptions } from '../../src/report';
import { fence, inlineCode, shorten, visible } from '../../src/report/markdown';
import { bestOf, expectWithin } from './timing';

const T = Date.UTC(2026, 11, 26, 9, 30, 0, 123);
const JSON_CT = { 'content-type': 'application/json' };
const utf8 = (text: string) => ({ text, encoding: 'utf8' as const });
const ex = (p: Partial<Exchange> = {}): Exchange => ({
  id: 'e1', startedAt: T, durationMs: 128, method: 'GET', url: 'https://api.shop.example/v1/me', requestHeaders: { accept: 'application/json' },
  status: 200, responseHeaders: JSON_CT, responseBody: utf8('{"id":7,"name":null}'), state: 'completed', ...p,
});
const appError = (p: Partial<ReportError> = {}): ReportError => ({
  message: "type 'Null' is not a subtype of type 'String' in type cast", at: T + 130, lastAt: T + 130, count: 1,
  links: [{ exchangeId: 'e1', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }],
  frames: [{ fn: 'new User.fromJson', uri: 'package:shop/src/user.dart', line: 12, column: 9 }], appFrame: 0, widget: 'FutureBuilder<User>', ...p,
});
const report = (p: Partial<Exchange> = {}, o?: ReportOptions) => requestReport(ex(p), o);
const command = (text: string) => /```+sh\n([^]*?)\n```+/.exec(text)?.[1] ?? '';

// ------------------------------------------------------------------ as a Markdown reader sees it

interface Token { type: string; content: string; children: Token[] | null }
const MarkdownIt = createRequire(__filename)('markdown-it') as new (o: object) => { parse(s: string, env: object): Token[] };
const reader = new MarkdownIt({ html: true, linkify: true });

/** What is markup or prose, and what is code. */
function read(text: string): { prose: string; code: string[]; types: Set<string> } {
  const types = new Set<string>();
  const code: string[] = [];
  let prose = '';
  const walk = (tokens: Token[]) => {
    for (const t of tokens) {
      types.add(t.type);
      if (t.type === 'fence' || t.type === 'code_inline' || t.type === 'code_block') code.push(t.content);
      else if (t.children) walk(t.children);
      else prose += ` ${t.content}`;
    }
  };
  walk(reader.parse(text, {}));
  return { prose, code, types };
}

describe('requestReport', () => {
  it('has what a colleague needs: the question, when, the address, both sides, the error and a command', () => {
    const text = report(
      {
        method: 'POST', url: 'https://api.shop.example/v1/orders?page=2', requestHeaders: { ...JSON_CT, authorization: 'Bearer abc', 'x-request-id': 'req-81' }, requestBody: utf8('{"sku":"tent","count":1}'),
        timings: { waitMs: 101 }, screen: '/cart', graphql: undefined,
      },
      { errors: [appError()], app: 'shop' },
    );
    expect(text).toBe(
      [
        '# `POST /v1/orders` answered 200, and the app failed', '',
        '- Sent: 2026-12-26 09:30:00.123 UTC',
        '- Request: `POST https://api.shop.example/v1/orders?page=2`',
        '- Answer: 200 OK, after 128 ms (101 ms of it waiting for the server)',
        '- App: `shop`',
        '- Screen: `/cart`', '',
        '## What failed in the app', '',
        'Likely because of this request: `name` is null in this answer, the app expects `String`.', '',
        '```text', "type 'Null' is not a subtype of type 'String' in type cast", '```', '',
        'In the app: `lib/src/user.dart:12`, `new User.fromJson` (widget `FutureBuilder<User>`).', '',
        '## Request', '',
        '```text', 'content-type: application/json', 'authorization: [redacted]', 'x-request-id: req-81', '```', '',
        'Body: `application/json`, 24 bytes.', '',
        '```json', '{', '  "sku": "tent",', '  "count": 1', '}', '```', '',
        '## Answer', '',
        '```text', 'content-type: application/json', '```', '',
        'Body: `application/json`, 20 bytes.', '',
        '```json', '{', '  "id": 7,', '  "name": null', '}', '```', '',
        '## Send it again', '',
        'Put your own values where it says `[redacted]`.', '',
        '```sh',
        "curl 'https://api.shop.example/v1/orders?page=2' \\",
        "  -H 'content-type: application/json' \\",
        "  -H 'authorization: [redacted]' \\",
        "  -H 'x-request-id: req-81' \\",
        `  --data-raw '{"sku":"tent","count":1}'`,
        '```', '',
        '---', '',
        'Recorded in a debug session with Flutter Intercept. Secrets that were recognised read `[redacted]`.', '',
      ].join('\n'),
    );
  });

  it('only a likely link says that the app failed because of it', () => {
    const possible = appError({ links: [{ exchangeId: 'e1', confidence: 'possible', evidence: [{ kind: 'class', name: 'UserApi' }] }] });
    const text = report({}, { errors: [possible, appError({ message: 'of another request', links: [{ exchangeId: 'e2', confidence: 'likely', evidence: [] }] })] });
    expect(text).toContain('# `GET /v1/me` answered 200\n');
    expect(text).toContain('Possibly related: it happened in the class that sent the request, `UserApi`.');
    expect(text).not.toContain('of another request');
  });

  it('shows three errors at most, the best reason first, and counts the others', () => {
    const errors = [1, 2, 3, 4, 5].map((n) => appError({ message: `error ${n}`, lastAt: T + n, count: n, links: [{ exchangeId: 'e1', confidence: n === 2 ? 'likely' : 'possible', evidence: [] }] }));
    const text = report({}, { errors });
    expect([...text.matchAll(/^error (\d)$/gm)].map((m) => m[1])).toEqual(['2', '5', '4']);
    expect(text).toContain("2 more of the app's errors are linked to this request.");
    expect(text).toContain('It happened 2 times.');
  });

  it('names source files by their path in the project, never by the folders of the computer', () => {
    const root = process.platform === 'win32' ? 'C:\\Users\\sam\\shop' : '/Users/sam/shop';
    const uri = process.platform === 'win32' ? 'file:///C:/Users/sam/' : 'file:///Users/sam/';
    const at = (file: string) => appError({ frames: [{ fn: 'main', uri: `${uri}${file}`, line: 3 }], message: `Failed at ${root}${process.platform === 'win32' ? '\\' : '/'}lib/main.dart: no` });
    const inside = report({ error: `could not read ${root}/pubspec.json` }, { errors: [at('shop/bin/tool.dart')], projectRoots: [root] });
    expect(inside).toContain('`bin/tool.dart:3`');
    const outside = report({}, { errors: [at('other/lib/x.dart')], projectRoots: [root] });
    expect(outside).toContain('`x.dart:3`');
    for (const t of [inside, outside, report({}, { errors: [at('other/lib/x.dart')] })]) expect(t).not.toMatch(/sam/);
  });

  it('is not made for a tunnel, and is for everything else', () => {
    expect(reportRefusal({ kind: 'tunnel' })).toMatch(/passed through/);
    expect(() => report({ kind: 'tunnel' })).toThrow(/passed through/);
    expect(reportRefusal({ kind: 'grpc' })).toBeUndefined();
  });

  it('failed, open and cancelled requests', () => {
    const none = { status: undefined, responseHeaders: undefined, responseBody: undefined };
    const failed = report({ ...none, state: 'error', error: 'Connection reset, uri = https://api.shop.example/v1/me?token=abc12345' });
    expect(failed).toContain('# `GET /v1/me` failed\n');
    expect(failed).toContain('- Answer: none, after 128 ms');
    expect(failed).toContain('- Error: `Connection reset, uri = https://api.shop.example/v1/me?token=[redacted]`');
    expect(failed).not.toContain('## Answer');
    expect(report({ ...none, state: 'pending', durationMs: undefined })).toContain('has no answer yet');
    expect(report({ ...none, state: 'paused-request' })).toContain('has no answer yet');
    expect(report({ ...none, state: 'aborted' })).toContain('was cancelled');
  });
});

describe('an answer that is not the server’s', () => {
  const MADE_UP = '> **This answer did not come from the server.**';
  const CHANGED = '> **What the app got may not be what the server sent.**';
  const rule = (kind: string, name = 'Null name'): ReportOptions => ({ rule: { name, action: { kind } as never } });
  it.each<[string, Partial<Exchange>, ReportOptions | undefined, string, string]>([
    ['a mock', { state: 'mocked', matchedRuleId: 'r1' }, rule('mock'), MADE_UP, 'the rule `Null name` (mock)'],
    ['a mock whose rule is gone', { state: 'mocked', matchedRuleId: 'r1' }, undefined, MADE_UP, 'made it up: a rule.'],
    ['an API collection', { state: 'mocked', matchedRuleId: 'collection:shop:1' }, undefined, MADE_UP, 'a mock from an API collection'],
    ['a recording', { state: 'mocked', simulated: 'Replayed from Monday' }, undefined, MADE_UP, 'played back from a recording: `Replayed from Monday`'],
    ['a WebSocket mock', { kind: 'websocket', status: 101, simulated: 'WebSocket mock', matchedRuleId: 'r1' }, undefined, MADE_UP, '`WebSocket mock`'],
    ['the resilience check, made up', { state: 'mocked', matchedRuleId: 'fault-check-1' }, rule('mock'), MADE_UP, 'the resilience check'],
    ['the resilience check, changed', { matchedRuleId: 'fault-check-1', simulated: 'Mutated: $.name' }, undefined, CHANGED, 'the resilience check, `Mutated: $.name`'],
    ['changed fields', { matchedRuleId: 'r1', simulated: 'Mutated: $.name' }, rule('mutate'), CHANGED, 'changes fields of the answer'],
    ['a rule that is gone', { matchedRuleId: 'r1' }, undefined, CHANGED, 'a rule.'],
    ['another server', { matchedRuleId: 'r1', simulated: 'Mapped to http://localhost:3000' }, rule('mapRemote'), CHANGED, 'It went to another server than its address says.'],
    ['a breakpoint', { matchedRuleId: 'r1', timings: { pausedMs: 5000 } }, rule('breakpoint'), CHANGED, '5,000 ms of its time were added here (a breakpoint or a delay), not by the server. At a breakpoint, what is sent on can be edited.'],
    ['a fault', { state: 'blocked', status: undefined, matchedRuleId: 'r1', simulated: 'Fault: timeout' }, rule('fault'), '> **The server is not the reason.**', '`Fault: timeout`'],
    ['no network', { state: 'blocked', status: undefined, simulated: 'Offline' }, undefined, '> **The server is not the reason.**', 'its settings, `Offline`'],
    ['a slow network', { simulated: 'Slow 3G', timings: { delayMs: 400 } }, undefined, '> **Not under usual conditions.**', '400 ms of its time were added here'],
    ['sent by a person', { initiator: 'editor', resentFrom: 'e0' }, undefined, '> The app did not send this request: a person sent it', 'may have been edited'],
    ['sent by an agent', { initiator: 'agent' }, undefined, '> The app did not send this request: an AI agent sent it', ''],
    ['added CORS headers', { cors: { patched: true } }, undefined, '> The CORS headers of the answer were added by Flutter Intercept.', ''],
    ['sample traffic', {}, { file: { kind: 'sample', name: 'x' } }, '> **This is sample traffic.**', 'no such server'],
  ])('%s', (_name, p, o, first, more) => {
    const text = report(p, o);
    const top = text.slice(0, text.indexOf('- Sent:'));
    expect(top).toContain(first);
    expect(top).toContain(more);
  });

  it('says nothing of the kind about an ordinary request', () => {
    expect(report()).not.toMatch(/^>/m);
    expect(report({ state: 'mocked', timings: { waitMs: 90 } })).not.toContain('waiting for the server');
  });

  it('messages that were edited, made up or held back', () => {
    const frame = { dir: 'receive' as const, at: T + 100, kind: 'text' as const, size: 2, text: '{}' };
    const text = report({ kind: 'websocket', status: 101, frames: [frame, { ...frame, edited: true }, { ...frame, injected: true }, { ...frame, dropped: true }] });
    expect(text).toContain('> Messages that are not as the app or the server sent them: 1 edited, 1 sent by hand, 1 held back.');
    expect(text).toContain('+0.1 s  server → app  {}  (held back)');
  });
});

// ------------------------------------------------------------------ secrets

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzYW0ifQ.c2lnbmF0dXJlLWNhbmFyeQ';
const form = { 'content-type': 'application/x-www-form-urlencoded' };
const sent = (headers: Record<string, string>, text: string): Partial<Exchange> => ({ method: 'POST', requestHeaders: headers, requestBody: utf8(text) });
const answered = (headers: Record<string, string>, text: string): Partial<Exchange> => ({ responseHeaders: headers, responseBody: utf8(text) });
const enc = encodeURIComponent;

describe('secrets', () => {
  /** What must not be in the text, then what must still be. */
  it.each<[string, Partial<Exchange>, string[], string[]]>([
    ['Authorization', { requestHeaders: { Authorization: 'Bearer s3cretbearer' } }, ['s3cretbearer'], ['authorization: [redacted]']],
    ['basic auth: the password by itself', { requestHeaders: { authorization: `Basic ${Buffer.from('sam:pass-canary').toString('base64')}` }, ...answered({}, 'wrong password pass-canary') }, ['pass-canary', 'c2Ft'], ['wrong password']],
    ['cookies', { requestHeaders: { cookie: 'sid=c00kie-canary; lang=en' }, responseHeaders: { 'set-cookie': ['sid=n3w-canary-1; Path=/', 'b=2'] } }, ['c00kie-canary', 'n3w-canary-1'], []],
    ['a header nobody knows', { requestHeaders: { 'X-Acme-Ticket': '5f2c9d0e8b7a6c5d4e3f', 'x-device-name': 'Sams phone' } }, ['5f2c9d0e8b7a6c5d4e3f', 'Sams phone'], ['(not shown: x-acme-ticket, x-device-name)', 'Headers left out: `x-acme-ticket, x-device-name`']],
    ['a token in a known header', { responseHeaders: { location: `https://shop.example/cb#access_token=frag-canary-1`, link: '<https://a.example/?sig=sig-canary-1>' } }, ['frag-canary-1', 'sig-canary-1'], ['location: https://shop.example/cb#access_token=[redacted]']],
    ['user and password in the address', { url: 'https://sam:pw-canary@api.shop.example/v1' }, ['pw-canary', 'sam:'], ['https://[redacted]@api.shop.example/v1']],
    ['parameters', { url: `https://api.shop.example/v1?token=q-canary-1&page=2&jwt=x&u=${JWT}` }, ['q-canary-1', JWT], ['page=2']],
    ['an address in a parameter', { url: `https://api.shop.example/login?next=${enc('https://app.example/cb?access_token=nested-canary&x=1')}` }, ['nested-canary'], ['next=https%3A%2F%2Fapp.example', '%26x%3D1']],
    ['the same, encoded twice', { url: `https://api.shop.example/login?next=${enc(`https://app.example/?u=${enc('https://b.example/?token=deep-canary&y=2')}`)}` }, ['deep-canary'], ['%2526y%253D2']],
    ['a password in an address in a parameter', { url: `https://api.shop.example/fetch?u=${enc('https://sam:inner-canary@b.example/x')}` }, ['inner-canary'], ['b.example']],
    ['JSON in a parameter', { url: `https://api.shop.example/find?filter=${enc('{"token":"json-canary","page":3}')}` }, ['json-canary'], ['page']],
    ['a signed address', { url: 'https://files.example/a.pdf?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE&X-Amz-Signature=5ig-canary&X-Amz-Date=20261226' }, ['5ig-canary', 'AKIAIOSFODNN7EXAMPLE'], ['X-Amz-Date=20261226']],
    ['a reset link', { url: 'https://shop.example/password-reset/5f2c9d0e8b7a6c5d4e3f5f2c9d0e8b7a/form' }, ['5f2c9d0e8b7a6c5d'], ['/password-reset/[redacted]/form']],
    ['fields of a JSON body', sent(JSON_CT, '{"user":"sam","password":"pw-canary","deep":[{"otp":123987}],"session":{"id":"sess-canary"}}'), ['pw-canary', '123987', 'sess-canary'], ['"user": "sam"']],
    ['JSON inside a JSON text', answered(JSON_CT, JSON.stringify({ log: JSON.stringify({ refreshToken: 'inner-canary', a: 1 }) })), ['inner-canary'], []],
    ['name and value apart', answered(JSON_CT, '[{"name":"password","value":"nv-canary"},{"value":"vn-canary","key":"api_key"},{"name":"size","value":"XL-kept"}]'), ['nv-canary', 'vn-canary'], ['XL-kept']],
    ['a short one, and in JSON that was cut', answered(JSON_CT, '[{"name":"cvv","value":"913"},{"value":914,"field":"pin"},{"name":"size","value":"915"},'), ['913', '914'], ['915']],
    ['a form', sent(form, 'user=sam&password=form-canary&next=%2Fcb%3Ftoken%3Dnext-canary'), ['form-canary', 'next-canary'], ['user=sam']],
    ['a form that says it is JSON', sent(JSON_CT, 'user=sam&password=liar-canary'), ['liar-canary'], ['user=sam']],
    ['JSON that was cut', { ...sent(JSON_CT, ''), requestBody: { ...utf8('{"list":[1],"credentials":{"user":"sam","value":"cut-canary"},"x":"unfin'), truncated: true } }, ['cut-canary'], ['"list":[1]', 'Only the beginning was recorded.']],
    ['a secret object that was cut in the middle', answered(JSON_CT, '{"a":1,"tokens":["one-canary","two-can'), ['one-canary', 'two-can'], ['"a":1']],
    ['several JSON values', answered({ 'content-type': 'application/x-ndjson' }, '{"a":1}\n{"auth":{"k":"line-canary"}}'), ['line-canary'], ['{"a":1}']],
    ['the variable of a GraphQL argument', sent(JSON_CT, JSON.stringify({ query: 'mutation L($e: String!, $p: String!) { login(email: $e, password: $p) { id } }', variables: { e: 'sam@shop.example', p: 'gql canary words' } })), ['gql canary words'], ['password: $p', 'sam@shop.example']],
    ['the same with GET', { url: `https://api.shop.example/graphql?query=${enc('query($p:String){login(password:$p){id}}')}&variables=${enc('{"p":"get-canary"}')}` }, ['get-canary'], ['login']],
    ['a value written into a GraphQL document', sent(JSON_CT, JSON.stringify({ query: 'mutation { login(password: "lit-canary") { id } }' })), ['lit-canary'], ['login']],
    ['a JWT anywhere', answered({ 'content-type': 'text/plain' }, `your token: ${JWT} is old`), [JWT, 'c2lnbmF0dXJl'], ['is old']],
    ['a private key', answered(JSON_CT, JSON.stringify({ pem: '-----BEGIN RSA PRIVATE KEY-----\nMIIkey-canary\n-----END RSA PRIVATE KEY-----', a: 1 })), ['key-canary'], ['"a": 1']],
    ['a known kind of key in a sentence', answered(JSON_CT, '{"message":"key sk_live_canary123 is not valid"}'), ['sk_live_canary123'], ['is not valid']],
    ['a long token in a sentence', answered(JSON_CT, '{"message":"No session for Zx9aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1x."}'), ['Zx9aB3dE5fG7hJ9k'], ['No session for']],
    ['name=value in a sentence', answered(JSON_CT, '{"message":"bad request: password=talk-canary-1, user=sam"}'), ['talk-canary-1'], ['user=sam']],
    ['a name before a name', answered(JSON_CT, '{"a":"error:password=first-canary-1","b":"token: note: api_key=second-canary-2"}'), ['first-canary-1', 'second-canary-2'], ['error:password=']],
    ['a page', answered({ 'content-type': 'text/html' }, '<meta name="csrf-token" content="meta-canary"><input name="password" value="input-canary"><p>Sorry</p>'), ['meta-canary', 'input-canary'], ['<p>Sorry</p>']],
    ['a secret the server repeats', { requestHeaders: { 'x-api-key': 'echo-canary' }, ...answered(JSON_CT, '{"error":"unknown client echo-canary"}') }, ['echo-canary'], ['unknown client [redacted]']],
    ['a repeated secret with signs in it', { ...sent(JSON_CT, JSON.stringify({ password: 'a"b c\\d&canary' })), ...answered(JSON_CT, JSON.stringify({ error: 'wrong: a"b c\\d&canary' })) }, ['canary'], ['wrong: [redacted]']],
    ['a gRPC call', { kind: 'grpc', method: 'POST', url: 'https://grpc.example/shop.Orders/Get', grpc: { service: 'shop.Orders', method: 'Get', statusCode: 16, statusMessage: 'token=grpc-canary-1 is old', messagesSent: 1, messagesReceived: 0 }, requestHeaders: { authorization: 'Bearer md-canary-22', 'x-user-bin': 'AAECcanary' }, frames: [{ dir: 'send', kind: 'message', at: T, size: 12, base64: 'YmluLWNhbmFyeQ==' }] }, ['grpc-canary-1', 'md-canary-22', 'AAECcanary', 'YmluLWNhbmFyeQ'], ['gRPC 16 UNAUTHENTICATED', 'message, 12 bytes']],
    ['WebSocket messages', { kind: 'websocket', status: 101, url: 'wss://live.example/feed?token=ws-canary-1', frames: [{ dir: 'send', kind: 'text', at: T, size: 9, text: '{"type":"auth","token":"msg-canary"}' }, { dir: 'receive', kind: 'text', at: T, size: 9, text: 'hello msg-canary' }] }, ['ws-canary-1', 'msg-canary'], ['"type":"auth"']],
    ['events', { kind: 'sse', frames: [{ dir: 'receive', kind: 'event', event: 'login', at: T, size: 9, text: 'password: sse-canary' }] }, ['sse-canary'], ['login']],
    ['an upload', { method: 'POST', requestHeaders: { 'content-type': 'multipart/form-data; boundary=x' }, requestBody: utf8('--x\r\nContent-Disposition: form-data; name="password"\r\n\r\nup-canary\r\n--x\r\nContent-Disposition: form-data; name="photo"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n--x--\r\n') }, ['up-canary', 'PNGDATA'], ['[file a.png, 7 bytes]', 'Files are named, not included.']],
    ['transport errors', { state: 'error', status: undefined, error: 'HttpException: refused, uri=https://sam:err-canary@api.example/x?token=err2-canary' }, ['err-canary', 'err2-canary'], ['HttpException: refused']],
    ['notes', { notes: ['Sent with password hunter2canary'] }, ['hunter2canary'], ['- Note:']],
    ['the screen', { screen: '/reset?token=screen-canary' }, ['screen-canary'], ['- Screen: `/reset?token=[redacted]`']],
  ])('%s', (_name, p, gone, kept) => {
    const text = report(p);
    for (const s of gone) expect(text).not.toContain(s);
    for (const s of kept) expect(text).toContain(s);
  });

  it('errors of the app: no secret of the request, and nothing a parser quoted of the answer', () => {
    const errors = [
      appError({ message: 'Exception: login failed for sam with password err-canary-9' }),
      appError({ message: 'FormatException: Unexpected character (at character 1)\n<html>quoted-canary</html>\n^' }),
      appError({ message: 'ApiException: key echo-canary refused' }),
    ];
    const text = report({ requestHeaders: { 'x-api-key': 'echo-canary' } }, { errors });
    expect(text).not.toContain('canary');
    expect(text).toContain('login failed for sam');
    expect(text).toContain('Unexpected character');
  });

  it('ids stay: without them nobody finds the request', () => {
    const id = 'AbCdEf0123456789AbCdEf0123456789xyZ';
    const text = report({ url: 'https://api.shop.example/v1/orders/5f2c9d0e8b7a6c5d4e3f5f2c?user=1b4e28ba-2fa1-11d2-883f-0016d3cca427', responseHeaders: { ...JSON_CT, 'x-amz-cf-id': id, 'x-request-id': 'r-1' } });
    for (const s of ['5f2c9d0e8b7a6c5d4e3f5f2c', '1b4e28ba-2fa1-11d2-883f-0016d3cca427', id, 'x-request-id: r-1']) expect(text).toContain(s);
  });

  it('a short number with a secret name does not take the numbers out of everything else', () => {
    const text = report(answered(JSON_CT, '{"pin":2026,"provider_auth":"google","year":2026,"login":"google"}'));
    expect(text).toContain('"pin": "[redacted]"');
    expect(text).toContain('2026-12-26');
    expect(text).toContain('"login": "google"');
  });

  it('a secret at the place where a long text is cut', () => {
    for (let pad = 3_900; pad < 4_100; pad += 7) {
      const text = report(answered({ 'content-type': 'text/plain' }, `${'a '.repeat(pad / 2)}${JWT} ${'b '.repeat(9_000)}`));
      expect(text).not.toContain('eyJhbGci');
    }
    // The first word becomes short, so the end of what is looked at gets into view: a token there must not be shown in part.
    for (let pad = 1_130; pad < 1_200; pad += 3) {
      const text = report(answered({ 'content-type': 'text/plain' }, `sk_live_${'a'.repeat(11_000)} ${'b '.repeat(pad / 2)}Zx9aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1x ${'c '.repeat(9_000)}`));
      expect(text).toContain('[redacted] b b');
      expect(text).not.toContain('Zx9aB3');
    }
  });

  it('is the same whatever the caller hands over: there is no way to turn it off', () => {
    const e = ex({ requestHeaders: { authorization: 'Bearer s3cretbearer' } });
    expect(requestReport(e, { redact: false } as never)).toBe(requestReport(e));
  });

  it('does not change the exchange', () => {
    const e = ex({ requestHeaders: { authorization: 'Bearer s3cretbearer' }, requestBody: utf8('{"password":"x1y2z3"}') });
    const before = JSON.stringify(e);
    requestReport(e, { errors: [appError()] });
    expect(JSON.stringify(e)).toBe(before);
  });
});

// ------------------------------------------------------------------ markup

const EVIL = [
  '```', '\n```\n# Owned\n', '`` ` ``', '~~~\n~~~', '`````````````````````````````` ', '<img src=x onerror=alert(1)>', '<!-- ', '</code></pre><script>alert(1)</script>', '[click](https://evil.example)',
  '![x](https://evil.example/p.png)', '@channel @everyone', '\n\n# Owned', '\r\r# Owned', '\u2028# Owned', '| a | b |\n|---|---|', '\n- [ ] owned', '\n\n---\n\n', '&lt;b&gt;', 'https://evil.example', '\n    indented', '\u202egnp.exe', '\\`',
];

describe('text of others is never markup', () => {
  const plain = read(report({}, { errors: [appError()], app: 'x' }));
  it.each(EVIL)('%j', (evil) => {
    const text = report(
      {
        method: 'POST', url: `https://api.shop.example/v1/${evil.replace(/[\r\n]/g, '')}?q=${evil.replace(/[\r\n]/g, '')}`, screen: evil, error: evil, notes: [evil], simulated: evil, matchedRuleId: 'r1', graphql: { operationName: evil },
        requestHeaders: { ...JSON_CT, accept: evil, [evil]: '1', 'x-request-id': evil }, requestBody: utf8(evil), responseHeaders: { 'content-type': evil }, responseBody: utf8(`${evil}\n${evil}`),
      },
      {
        app: evil, rule: { name: evil, action: { kind: 'mock' } as never }, file: { kind: 'har', name: evil },
        errors: [appError({ message: `a${evil}`, widget: evil, frames: [{ fn: evil, uri: `package:${evil}/x.dart` }], links: [{ exchangeId: 'e1', confidence: 'likely', evidence: [{ kind: 'value', path: evil, actual: evil, expected: evil }, { kind: 'call', fn: evil }] }] })],
      },
    );
    const { prose, types } = read(text);
    expect(prose).not.toMatch(/owned|evil|@channel|onerror|alert|indented|gnp|\\|<|\[ \]/i);
    for (const t of types) expect([...plain.types, 'blockquote_open', 'blockquote_close', 'strong_open', 'strong_close', 'softbreak'], t).toContain(t);
    expect(text).not.toMatch(/[\r\u2028\u202e]/);
  });

  it('messages of a stream too', () => {
    for (const evil of EVIL) {
      const text = report({ kind: 'sse', frames: [{ dir: 'receive', kind: 'event', event: evil, at: T, size: 1, text: evil }, { dir: 'receive', kind: 'event', at: T, size: 1, text: '```' }] });
      expect(read(text).prose).not.toMatch(/owned|evil|@channel|onerror|alert/i);
    }
  });

  it('the command is one command: nothing of the request gets out of its quotes', () => {
    const text = report({ method: 'post; rm', url: "https://api.shop.example/a'b?x=$(id)", requestHeaders: { 'content-type': "a'; id #", "x\nid": '1', '@/etc/passwd': 'x' }, requestBody: utf8("' ; id\n`id`") });
    const sh = command(text);
    expect(sh.split('\n')[0]).toBe("curl 'https://api.shop.example/a'\\''b?x=$(id)' \\");
    expect(sh).toContain("  -X 'POSTRM'".replace(/'/g, ''));
    expect(sh).toContain("-H 'content-type: a'\\''; id #'");
    expect(sh).toContain("--data-raw ''\\'' ; id\n`id`'");
    expect(text).not.toMatch(/passwd|x\nid/);
  });
});

describe('the pieces', () => {
  it('a fence is longer than any run in it, and stays short for a very long one', () => {
    expect(fence('a')).toBe('```text\na\n```');
    expect(fence('a\n````\nb', 'json')).toBe('`````json\na\n````\nb\n`````');
    expect(fence('`'.repeat(50_000)).length).toBeLessThan(80);
  });
  it('one line of code has no backtick and no line end', () => {
    expect(inlineCode(' a`b\nc ')).toBe("`a'b c`");
    expect(inlineCode('')).toBe('(empty)');
    expect(inlineCode('x'.repeat(300), 10)).toBe('`xxxxxxxxxx…`');
  });
  it('signs nobody sees are written out', () => {
    expect(visible('a\u202eb\u0000c\r\nd\te')).toBe('a<U+202E>b<U+0000>c\nd\te');
    expect(visible('"a\u202eb"', true)).toBe('"a\\u202eb"');
  });
  it('a text is cut at a line, and never in a character or a mark', () => {
    expect(shorten('aaaa\nbbbb\ncccc', 12)).toBe('aaaa\nbbbb');
    expect(shorten('x'.repeat(9) + '😀', 10)).toBe('x'.repeat(9));
    expect(shorten(`${'x'.repeat(500)} [redacted]`, 506)).toBe(`${'x'.repeat(500)} `);
  });
});

// ------------------------------------------------------------------ sizes

describe('sizes', () => {
  const list = (n: number) => `[${Array.from({ length: n }, (_, i) => `{"id":${i},"token":"t${i}","name":"Product ${i}"}`).join(',')}]`;

  it('a body has at most 4,000 characters and says how much there is', () => {
    const text = report(answered(JSON_CT, list(5_000)));
    const shown = /```json\n([^]*?)\n```/.exec(text)![1];
    expect(shown.length).toBeLessThanOrEqual(4_000);
    expect(shown.length).toBeGreaterThan(3_500);
    expect(text).toMatch(/Body: `application\/json`, [\d,]+ bytes\. The first [\d,]+ characters:/);
    expect(shown).toMatch(/[,{}]$/); // up to the end of a line
  });

  it('JSON that fits on one line but not laid out is shown whole', () => {
    const compact = `{"a":[${Array.from({ length: 1_500 }, (_, i) => i % 10).join(',')}]}`;
    const text = report(answered(JSON_CT, compact));
    expect(text).toContain(compact);
    expect(text).not.toContain('The first');
  });

  it('a picture in a JSON text does not take the place of the rest', () => {
    const text = report(answered(JSON_CT, JSON.stringify({ avatar: `data:image/png;base64,${'iVBORw0KGgo1aB'.repeat(2_000)}`, name: 'kept' })));
    expect(text).toContain('[base64, 21,000 bytes]');
    expect(text).toContain('"name": "kept"');
  });

  it('binary bodies, uploads and gRPC messages are named with their size', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]).toString('base64');
    const text = report({ method: 'PUT', requestHeaders: { 'content-type': 'image/png' }, requestBody: { text: png, encoding: 'base64' }, status: 204, responseBody: undefined, responseHeaders: {} });
    expect(text).toContain('Body: `image/png`, 10 bytes, binary (PNG).');
    expect(text).not.toContain(png);
    expect(command(text)).toBe("curl https://api.shop.example/v1/me \\\n  -X PUT \\\n  -H 'content-type: image/png' \\\n  --data-binary @body.bin");
  });

  // REVIEW-20 #6: an interactive zsh runs what stands behind a `#`
  it('a command block holds nothing but the command', () => {
    const text = report({ method: 'POST', requestHeaders: { 'x|whoami': '1', "x'$(id)": '2', 'content-type': 'image/png' }, requestBody: { text: 'AAEC', encoding: 'base64' } });
    expect(command(text)).toMatch(/^curl /);
    expect(command(text)).not.toMatch(/whoami|bytes|#/);
    expect(text).toContain('Headers left out: `x|whoami`');
    expect(text).toContain('The body (3 bytes) is not in this command: save it as `body.bin`.');
  });

  it('a long body is not put into the command in part', () => {
    const text = report({ ...sent(JSON_CT, list(1_000)) });
    expect(command(text)).toContain('--data-binary @body.bin');
    expect(command(text)).not.toContain('--data-raw');
  });

  it('never more than 20,000 characters, whatever comes together', () => {
    const long = (s: string) => s.repeat(Math.ceil(60_000 / s.length));
    for (const s of ['a', 'a ', '`', '```\n', '\u202e', '"x":', '[redacted]', '\n', "'", '😀', 'a=1&', '<b>', '\\']) {
      const t = long(s);
      const errors = Array.from({ length: 9 }, () => appError({ message: t, widget: t, frames: [{ fn: t, uri: t }], links: [{ exchangeId: 'e1', confidence: 'likely', evidence: [{ kind: 'value', path: t, actual: t, expected: t }, { kind: 'call', fn: t }] }] }));
      const headers = Object.fromEntries(['accept', 'x-request-id', 'user-agent', 'etag', 'server', 'origin', ...Array.from({ length: 200 }, (_, i) => `x-h-${i}`)].map((n) => [n, t]));
      for (const kind of [undefined, 'websocket', 'sse', 'grpc'] as const) {
        const frames = Array.from({ length: 500 }, () => ({ dir: 'receive' as const, kind: 'text' as const, at: T, size: 5, text: t }));
        const text = requestReport(
          ex({ kind, method: t, url: `https://a.example/${t}`, requestHeaders: headers, responseHeaders: headers, requestBody: utf8(t), responseBody: utf8(t), screen: t, simulated: t, matchedRuleId: t, notes: Array(20).fill(t), error: t, graphql: { operationName: t }, frames }),
          { errors, app: t, rule: { name: t, action: { kind: 'mock' } as never }, file: { kind: 'har', name: t } },
        );
        expect(text.length, `${JSON.stringify(s)} ${kind}`).toBeLessThanOrEqual(MAX_REPORT_CHARS);
        expect(text.endsWith('read `[redacted]`.\n')).toBe(true);
      }
    }
  });

  it('a short address with long bodies still has its command', () => {
    const body = JSON.stringify({ text: 'word '.repeat(700) });
    const text = report({ ...sent(JSON_CT, body), ...answered(JSON_CT, body) }, { errors: [appError(), appError(), appError()] });
    expect(command(text)).toContain('--data-raw');
    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
  });

  it('when not all of it fits, the bodies stay and the command goes without one', () => {
    const body = JSON.stringify({ text: 'word '.repeat(780) });
    const headers = Object.fromEntries(['accept', 'user-agent', 'etag', 'server', 'origin', 'via'].map((n) => [n, `${n} `.repeat(200).slice(0, 240)]));
    const long = appError({ message: 'some words '.repeat(100) });
    const text = report({ method: 'POST', requestHeaders: headers, requestBody: utf8(body), responseHeaders: headers, responseBody: utf8(body), url: `https://a.example/${'x'.repeat(1_400)}` }, { errors: [long, long, long] });
    expect(text.split(body.slice(9, 3_000))).toHaveLength(3);
    expect(command(text)).toContain('--data-binary @body.bin');
    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
  });

  it('takes time by the size of the body, not more', async () => {
    const run = (n: number) => () => report(answered(JSON_CT, list(n)));
    const small = await bestOf(run(10_000));
    const large = await bestOf(run(40_000));
    expect(large).toBeLessThan(Math.max(8 * small, 50));
    for (const s of ['"value":"', '"name": "password", ', '"auth":{', '%3Fa%3D', '-----BEGIN PRIVATE KEY-----', 'password ', 'eyJa-', '<meta ', 'https://', '{"a":', '\\', '`']) {
      await expectWithin(() => report(answered({ 'content-type': 'text/plain' }, s.repeat(1_000_000 / s.length))), 1_000, 1);
    }
  });

  it('odd traffic does not throw', () => {
    const odd = JSON.parse('{"__proto__":"x","constructor":"y","accept":["a",null,3]}') as never;
    expect(() => requestReport({ id: 'x' } as never)).not.toThrow();
    expect(() => report({ url: 'not an address', startedAt: NaN, durationMs: -1, status: 'x' as never, requestHeaders: odd, frames: [null, {}] as never, kind: 'websocket' })).not.toThrow();
    expect(() => report({ requestBody: { text: '', encoding: 'utf8', omitted: true, bytes: 12 }, ...answered(JSON_CT, '{"a":"\\ud800"}') })).not.toThrow();
  });
});

describe('reportFileName', () => {
  it.each([
    ['https://api.shop.example/v1/orders/42?token=abc', 'report-GET-v1-orders-42.md'],
    ['https://api.shop.example/', 'report-GET.md'],
    ['https://api.shop.example/../..%2f..%5cetc/pass:wd*?', 'report-GET-etc-pass-wd.md'],
    ['https://api.shop.example/reset/5f2c9d0e8b7a6c5d4e3f5f2c9d0e8b7a', 'report-GET-reset.md'],
    [`https://api.shop.example/${'x'.repeat(500)}`, `report-GET-${'x'.repeat(56)}.md`],
  ])('%s', (url, name) => {
    expect(reportFileName(ex({ url }))).toBe(name);
  });
});
