// CONTRACTS §26.3. A wrong `likely` sends someone to the wrong request, so half of this file is about what must not be linked.
import { describe, expect, it } from 'vitest';
import type { Exchange, StackFrame } from '@flutter-intercept/proxy';
import { parseDartStack } from '@flutter-intercept/proxy/source';
import { linkError, type LinkInput } from '../../src/errors/link';
import type { ErrorLink } from '../../src/errors';
import { bestOf, expectWithin, TIME_SCALE } from './timing';

const T = 1_798_228_000_000;
const API = 'https://api.test';

/** A finished request, times relative to T; the error is at T. */
function ex(id: string, path: string, start: number, end: number, body: unknown, extra: Partial<Exchange> = {}): Exchange {
  return {
    id, method: 'GET', url: path.startsWith('/') ? API + path : path, startedAt: T + start, durationMs: end - start, requestHeaders: {}, status: 200, state: 'completed',
    responseBody: { text: typeof body === 'string' ? body : JSON.stringify(body), encoding: 'utf8' },
    ...extra,
  };
}
const from = (...fns: string[]): Partial<Exchange> => ({
  source: { frames: [{ fn: 'IOClient.send', uri: 'package:http/src/io_client.dart', line: 1, column: 1 }, ...fns.map((fn): StackFrame => ({ fn, uri: 'package:app/api.dart', line: 5, column: 5 }))], appFrame: 1 },
});
const failed = (status: number): Partial<Exchange> => ({ status });

const NULL_STRING = "type 'Null' is not a subtype of type 'String' in type cast";
/** user.dart: every line that errors point at. */
const LINES: Record<string, string> = {
  'user.dart:1': '  factory User.fromJson(Map<String, dynamic> json) {',
  'user.dart:2': '    return User(',
  'user.dart:3': "      json['id'] as int,",
  'user.dart:4': "      json['name'] as String,",
  'user.dart:5': "      (json['address'] as Map<String, dynamic>)['city'] as String,",
  'user.dart:6': "      (json['tags'] as List).map((e) => e as String).toList(),",
  'user.dart:7': '    );',
  'user.dart:8': '  }',
  'price.dart:1': "  factory Price.fromJson(Map<String, dynamic> json) => Price(json['total']);",
  'page.dart:10': '  Widget build(BuildContext context) => Text(user.city!);',
  'page.dart:20': '  Widget build(BuildContext context) => Text(snapshot.data!.name);',
  'page.dart:30': '  Widget build(BuildContext context) => Text(state.error!);',
  'page.dart:40': '    return Text(widget.selected!);',
  'page.dart:50': "    final id = args['id'] as int;",
  'page.dart:60': "    final at = DateTime.parse(json['created_at'] as String);",
  'page.dart:70': '    final list = jsonDecode(r.body) as List<dynamic>;',
  'page.dart:80': "    print(data['items']);",
  'page.dart:90': "    print(json['address']['city']);",
  'page.dart:100': '    final first = orders.first;',
  'page.dart:110': "    final n = int.parse(text);",
};
/** Lines of page.dart are of different functions: nothing around them. */
const line = (uri: string, n: number) => LINES[`${uri.replace('package:app/', '')}:${n}`];

/** An error whose first app frame points at the first `mark` in that line. */
function err(message: string, place?: [string, number, string], ...callers: string[]): LinkInput {
  const top = place ? [`#0      new X.y (package:app/${place[0]}:${place[1]}:${LINES[`${place[0]}:${place[1]}`].indexOf(place[2]) + 1})`] : [];
  const frames = parseDartStack([...top, ...callers.map((fn, i) => `#${i + 1}      ${fn} (package:app/api.dart:9:9)`)].join('\n'));
  return { at: T, message, frames, ...(frames.length ? { appFrame: 0 } : {}) };
}
const NAME: [string, number, string] = ['user.dart', 4, 'as String'];

const link = (e: LinkInput, exchanges: Exchange[], packages: string[] = ['app']): ErrorLink[] => linkError(e, exchanges, { sourceLine: line, appPackages: () => packages });
const brief = (links: ErrorLink[]) => links.map((l) => `${l.confidence} ${l.exchangeId}`);
const user = (o: object = {}) => ({ id: 1, name: 'Sara', address: { city: 'Cairo' }, tags: ['a'], ...o });

describe('the value the error names', () => {
  it('picks the response that has it, among those that do not', () => {
    const all = [ex('ok', '/users/1', -300, -200, user()), ex('bad', '/users/2', -290, -100, user({ name: null })), ex('other', '/x', -50, -10, { noise: 1 })];
    expect(link(err(NULL_STRING, NAME), all)).toEqual([{ exchangeId: 'bad', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }] }]);
  });

  it('a request from a field of a State (`final page = load();`) is one of that class', () => {
    const e: LinkInput = { at: T, message: 'Null check operator used on a null value', frames: parseDartStack(`#0      _PageState.build (package:app/page.dart:30:${LINES['page.dart:30'].indexOf('!') + 1})`), appFrame: 0 };
    const at = (fn: string): Partial<Exchange> => ({ source: { frames: [{ fn, uri: 'package:app/page.dart', line: 5, column: 5 }], appFrame: 0 } });
    const all = (fn: string) => [ex('a', '/a', -300, -200, { error: null }, at(fn))];
    for (const fn of ['_PageState.initState', 'new _PageState']) expect(brief(link(e, all(fn))), fn).toEqual(['possible a']);
    for (const fn of ['new _OtherState', '_PageState', 'main']) expect(brief(link(e, all(fn))), fn).toEqual([]);
  });

  it('names a missing key, only in an object like the one the code reads', () => {
    const { name: _n, ...noName } = user();
    const e = err(NULL_STRING, NAME);
    expect(link(e, [ex('a', '/users/1', -300, -200, noName)])).toEqual([{ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'missing' }] }]);
    // Every other answer in the world lacks a name as well.
    expect(link(e, [ex('a', '/noise', -300, -200, { noise: 1 }), ex('b', '/o', -300, -200, { id: 1 }), ex('c', '/l', -300, -200, [])])).toEqual([]);
  });

  it('finds the one bad item of a list, and the one item without the key', () => {
    const items = (bad: object) => ({ users: [user(), user(), bad, user()] });
    expect(link(err(NULL_STRING, NAME), [ex('a', '/users', -9, -5, items(user({ name: null })))])[0].evidence).toEqual([{ kind: 'value', path: 'users[2].name', expected: 'String', actual: 'Null' }]);
    expect(link(err(NULL_STRING, NAME), [ex('a', '/users', -9, -5, items({ x: 1 }))])[0].evidence).toEqual([{ kind: 'value', path: 'users[2].name', expected: 'String', actual: 'missing' }]);
  });

  it('follows nested keys', () => {
    const e = err(NULL_STRING, ['user.dart', 5, 'as String']);
    // `city: null` next to the address is another city
    expect(link(e, [ex('a', '/u', -9, -5, { ...user(), city: null })])).toEqual([]);
    expect(link(e, [ex('a', '/u', -9, -5, user({ address: { city: null } }))])[0].evidence).toEqual([{ kind: 'value', path: 'address.city', expected: 'String', actual: 'Null' }]);
    const called = err('NoSuchMethodError: The method \'[]\' was called on null.\nReceiver: null\nTried calling: []("city")', ['page.dart', 90, "['city']"]);
    expect(link(called, [ex('a', '/u', -9, -5, user({ address: null })), ex('b', '/v', -9, -5, user({ address: { city: null } }))])).toEqual([
      { exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'address', actual: 'Null' }] },
    ]);
  });

  it('looks at the items of a list, and at 12 against 12.0', () => {
    const e = err("type 'int' is not a subtype of type 'String' in type cast", ['user.dart', 6, 'as String']);
    expect(link(e, [ex('a', '/u', -9, -5, user({ tags: ['a', 5] })), ex('b', '/u2', -9, -5, user({ id: 5 }))])[0]).toMatchObject({ exchangeId: 'a', evidence: [{ kind: 'value', path: 'tags[1]', actual: 'int' }] });
    const total = err("type 'int' is not a subtype of type 'double'", ['price.dart', 1, "['total']"]);
    expect(brief(link(total, [ex('double', '/p/1', -5, -3, '{"total":12.0}'), ex('int', '/p/2', -9, -5, '{"total":12}')]))).toEqual(['likely int']);
    expect(link(total, [ex('double', '/p/1', -5, -3, '{"total":12.0}')])).toEqual([]);
  });

  it('understands json_serializable: the error names the key', () => {
    const e = err(`CheckedFromJsonException\nCould not create \`User\`.\nThere is a problem with "first_name".\n${NULL_STRING}`);
    expect(link(e, [ex('a', '/me', -9, -5, { first_name: null }), ex('b', '/x', -8, -4, { first_name: 'Ali' })])).toEqual([
      { exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'first_name', expected: 'String', actual: 'Null' }] },
    ]);
    const date = err('CheckedFromJsonException\nCould not create `Order`.\nThere is a problem with "at".\nInvalid date format');
    expect(brief(link(date, [ex('good', '/o/1', -9, -5, { at: '2026-12-25T10:00:00Z' }), ex('bad', '/p/2', -90, -50, { at: '25/12/2026' })]))).toEqual(['likely bad']);
    const level = err('CheckedFromJsonException\nCould not create `User`.\nThere is a problem with "level".\n`gold` is not one of the supported values: silver, bronze');
    expect(link(level, [ex('a', '/o/1', -9, -5, { level: 'silver' }), ex('b', '/p/2', -90, -50, { level: 'gold' })])).toEqual([{ exchangeId: 'b', confidence: 'likely', evidence: [{ kind: 'quote' }] }]);
    // the object is known by the other keys the generated code converts
    const code = ["  _$UserFromJson(json) => $checkedCreate('User', json, ($checkedConvert) {", "        id: $checkedConvert('id', (v) => (v as num).toInt()),", "        name: $checkedConvert('first_name', (v) => v as String),", "        mail: $checkedConvert('email', (v) => v as String?),", '      });'];
    const missing = { ...e, frames: [{ fn: '_$UserFromJson', uri: 'package:app/user.g.dart', line: 1, column: 27 }], appFrame: 0 };
    const deps = { sourceLine: (_: string, n: number) => code[n - 1], appPackages: () => ['app'] };
    expect(linkError(missing, [ex('a', '/me', -9, -5, { id: 3, email: null }), ex('b', '/x', -8, -4, { id: 4, theme: 'dark' })], deps)).toMatchObject([{ exchangeId: 'a', confidence: 'likely', evidence: [{ path: 'first_name', actual: 'missing' }] }]);
    const required = err('MissingRequiredKeysException: Required keys are missing: name, id.');
    expect(link(required, [ex('a', '/o/1', -9, -5, { users: [{ name: null }, { x: 1 }] })])[0]).toMatchObject({ confidence: 'likely', evidence: [{ path: 'users[1].name', actual: 'missing' }] });
  });

  it('reads a value that could not be parsed', () => {
    const e = err('FormatException: Invalid date format\n31/12/2026', ['page.dart', 60, 'parse']);
    expect(link(e, [ex('a', '/a', -9, -5, { created_at: '2026-12-31' }), ex('b', '/b', -90, -50, { created_at: '31/12/2026' })])).toEqual([{ exchangeId: 'b', confidence: 'likely', evidence: [{ kind: 'quote' }] }]);
    // no key in sight: the value alone is a hint
    const n = err('FormatException: Invalid radix-10 number (at character 1)\n12.500,00\n^', ['page.dart', 110, 'parse']);
    expect(brief(link(n, [ex('a', '/a', -9, -5, { total: '12.500,00' })]))).toEqual(['possible a']);
    expect(brief(link(err('FormatException: Invalid double\nabc', ['page.dart', 110, 'parse']), [ex('a', '/a', -9, -5, { x: 'abc' })]))).toEqual([]);
  });

  it('checks the whole document only for the request of the same function', () => {
    const e = err("type '_Map<String, dynamic>' is not a subtype of type 'List<dynamic>' in type cast", ['page.dart', 70, 'as List'], 'Api.orders');
    const all = [ex('map', '/a', -9, -5, {}, from('Api.other')), ex('mine', '/orders', -90, -50, { error: 'x' }, from('Api.orders')), ex('list', '/orders', -900, -700, [], from('Api.orders'))];
    expect(link(e, all)).toEqual([{ exchangeId: 'mine', confidence: 'likely', evidence: [{ kind: 'call', fn: 'Api.orders' }, { kind: 'value', path: '$', expected: 'List<dynamic>', actual: 'Map' }] }]);
    expect(link(e, all.slice(0, 1))).toEqual([]);
    // data['items'] on a List: the error says "String", but means the key
    const indexed = err("type 'String' is not a subtype of type 'int' of 'index'", ['page.dart', 80, "['items']"], 'Api.orders');
    expect(link(indexed, [ex('text', '/t', -9, -5, { items: 'text' }), ex('list', '/orders', -90, -50, [1], from('Api.orders'))])).toEqual([
      { exchangeId: 'list', confidence: 'likely', evidence: [{ kind: 'call', fn: 'Api.orders' }, { kind: 'value', path: '$', expected: 'Map', actual: 'List' }] },
    ]);
  });

  it('explains "No element" by an empty list', () => {
    const e = err('Bad state: No element', ['page.dart', 100, 'first'], 'Api.load');
    expect(link(e, [ex('a', '/a', -9, -5, { orders: [] }), ex('b', '/b', -9, -5, { orders: [1] }), ex('c', '/c', -9, -5, { tabs: [] })])).toEqual([{ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'orders', actual: 'empty List' }] }]);
    expect(brief(link(e, [ex('a', '/a', -9, -5, ' [ ] ')]))).toEqual(['possible a']);
    expect(brief(link(e, [ex('a', '/a', -9, -5, '[]', from('Api.load'))]))).toEqual(['likely a']);
    expect(link(e, [ex('a', '/a', -9, -5, '[[]]')])).toEqual([]);
  });
});

describe('what the error quotes', () => {
  const format = (place: string, text: string, mark = 0) => `FormatException: Unexpected character (at ${place})\n${text}\n${' '.repeat(mark)}^`;

  it('finds the body jsonDecode could not read', () => {
    const html = ex('html', '/a', -9, -5, '<!DOCTYPE html>\n<html></html>', failed(500));
    expect(link(err(format('character 1', '<!DOCTYPE html>')), [html, ex('json', '/b', -5, -3, {})])).toEqual([{ exchangeId: 'html', confidence: 'likely', evidence: [{ kind: 'quote' }] }]);
    expect(brief(link(err(format('character 1', 'OK')), [ex('a', '/a', -9, -5, 'OK'), ex('b', '/b', -9, -5, 'OK, more')]))).toEqual(['likely a']);
    // "Unexpected end of input" of an empty body: many have none
    const empty = 'FormatException: Unexpected end of input (at character 1)\n\n^';
    expect(link(err(empty), [ex('a', '/a', -9, -5, '')])).toHaveLength(1);
    expect(brief(link(err(empty), [ex('a', '/a', -9, -5, '')]))).toEqual(['possible a']);
    expect(brief(link(err(empty, ['page.dart', 70, 'jsonDecode'], 'Api.a'), [ex('a', '/a', -9, -5, '', from('Api.a')), ex('b', '/b', -5, -3, '')]))).toEqual(['likely a']);
  });

  it('checks the place, as Dart cuts it', () => {
    const long = `{"${'a'.repeat(100)}": x, "${'b'.repeat(100)}": 1}`;
    const shown = `...${long.slice(105 - 36, 105 + 36)}...`;
    const other = `{"x":1,${long.slice(1)}`;
    expect(brief(link(err(format('character 106', shown, 39)), [ex('other', '/o', -5, -3, other.replace('a'.repeat(100), 'a'.repeat(99))), ex('a', '/a', -9, -5, long)]))).toEqual(['likely a']);
    const lines = '{\n "a": 1,\r\n "bbbbbbbb": }\r\n}';
    expect(brief(link(err(format('line 3, character 14', ' "bbbbbbbb": }', 13)), [ex('a', '/a', -9, -5, lines), ex('b', '/b', -5, -3, '{\n "bbbbbbbb": }')]))).toEqual(['likely a']);
  });

  it('checks the place anywhere in a long line', () => {
    const body = `{"items":[${Array.from({ length: 60 }, (_, i) => `{"id":${i},"t":"item ${i}"}`).join()}]`;
    const end = body.length;
    for (const at of [3, 74, 75, 700, end - 76, end - 75, end - 74, end - 1]) {
      const [a, b] = at < 75 ? [0, 75] : end - at < 75 ? [end - 75, end] : [at - 36, at + 36];
      const shown = `${a ? '...' : ''}${body.slice(a, b)}${b < end ? '...' : ''}`;
      expect([at, brief(link(err(format(`character ${at + 1}`, shown)), [ex('a', '/a', -9, -5, body)]))]).toEqual([at, ['likely a']]);
    }
  });

  it('finds the message of a failed answer, and a body shown whole', () => {
    const e404 = ex('a', '/orders/9', -9, -5, { message: 'Order 9 does not exist', code: 7 }, failed(404));
    expect(link(err('Exception: Order 9 does not exist'), [e404])).toEqual([{ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'quote' }] }]);
    expect(brief(link(err('Exception: Failed: {"message":"Order 9 does not exist","code":7}'), [e404]))).toEqual(['likely a']);
    // the same words in a good answer are content
    expect(link(err('Exception: Order 9 does not exist'), [{ ...e404, status: 200 }])).toEqual([]);
    expect(link(err('Exception: Not Found'), [ex('a', '/x', -9, -5, { title: 'Not Found' }, failed(404))])).toEqual([]);
  });
});

// The two answers of the resilience check (CONTRACTS §28.4). Lines, columns and texts as Dart 3.14.4 and dio 5.11 give them.
describe('wrong types and a text that ends too early', () => {
  const WRONG = '{"id":"text","name":1,"at":1,"price":"text","active":"text","level":1,"items":{},"tags":{},"owner":[]}';
  const GOOD = '{"id":7,"name":"Mona","at":"2026-01-01","price":2.5,"active":true,"level":"gold","items":[{"id":1}],"tags":["a"],"owner":{"id":1,"name":"x"}}';
  const isNot = (a: string, b: string, more = '') => `type '${a}' is not a subtype of type '${b}'${more}`;
  const noMember = (type: string, member: string) => `NoSuchMethodError: Class '${type}' has no instance ${member}.`;
  const MAP = '_Map<String, dynamic>';
  it.each<[string, string, string, string | undefined, string]>([
    ["  return json['name'] ▲as String;", isNot('int', 'String', ' in type cast'), 'name', 'String', 'int'],
    ["  final String ▲name = json['name'];", isNot('int', 'String'), 'name', 'String', 'int'],
    ["  return json['name'].▲toUpperCase();", noMember('int', "method 'toUpperCase'"), 'name', undefined, 'int'],
    ["  return DateTime.parse(json▲['at']);", isNot('int', 'String'), 'at', 'String', 'int'],
    ["  return (json['price'] ▲as num).toDouble();", isNot('String', 'num', ' in type cast'), 'price', 'num', 'String'],
    ["  return json['price'].▲toDouble();", noMember('String', "method 'toDouble'"), 'price', undefined, 'String'],
    ["  return json['price'] ▲+ 1;", isNot('int', 'String', " of 'other'"), 'price', 'num', 'String'],
    ["  if (json▲['active']) return 1;", isNot('String', 'bool'), 'active', 'bool', 'String'],
    ["  return ▲!json['active'];", isNot('String', 'bool'), 'active', 'bool', 'String'],
    ["  return (json['items'] ▲as List).map((e) => Item.fromJson(e)).toList();", isNot(MAP, 'List<dynamic>', ' in type cast'), 'items', 'List<dynamic>', 'Map'],
    ["  return json['items'].▲map((e) => Item.fromJson(e)).toList();", isNot('(dynamic) => Item', '(String, dynamic) => MapEntry<dynamic, dynamic>', " of 'transform'"), 'items', 'List', 'Map'],
    ["  return List<String>.from(json▲['tags']);", isNot(MAP, 'Iterable<dynamic>'), 'tags', 'Iterable<dynamic>', 'Map'],
    ["  return json['tags'][0].▲length;", "NoSuchMethodError: The getter 'length' was called on null.\nReceiver: null", 'tags', 'List', 'Map'],
    ["  return Item.fromJson(json▲['owner']);", isNot('List<dynamic>', 'Map<String, dynamic>'), 'owner', 'Map<String, dynamic>', 'List'],
    ["  return json['owner']▲['name'];", isNot('String', 'int', " of 'index'"), 'owner', 'Map', 'List'],
  ])('%s', (code, message, path, expected, actual) => {
    const at = code.indexOf('▲');
    const e: LinkInput = { at: T, message, frames: [{ fn: 'read', uri: 'package:app/read.dart', line: 1, column: at + 1 }], appFrame: 0 };
    const deps = { sourceLine: () => code.replace('▲', ''), appPackages: () => ['app'] };
    const all = (body: string) => [ex('good', '/good', -900, -800, GOOD), ex('bad', '/bad', -300, -200, body), ex('late', '/late', -9, -5, '{"ok":true}')];
    expect(linkError(e, all(WRONG), deps)).toEqual([{ exchangeId: 'bad', confidence: 'likely', evidence: [{ kind: 'value', path, ...(expected ? { expected } : {}), actual }] }]);
    expect(linkError(e, all(GOOD), deps)).toEqual([]);
  });

  it('an enum and a number that got another value: the error shows it', () => {
    const deps = (line: string) => ({ sourceLine: () => line, appPackages: () => ['app'] });
    const all = [ex('good', '/good', -900, -800, GOOD), ex('bad', '/bad', -300, -200, WRONG)];
    const read = (message: string, code: string): ErrorLink[] =>
      linkError({ at: T, message, frames: [{ fn: 'read', uri: 'package:app/read.dart', line: 1, column: code.indexOf('▲') + 1 }], appFrame: 0 }, all, deps(code.replace('▲', '')));
    const quote = [{ exchangeId: 'bad', confidence: 'likely', evidence: [{ kind: 'quote' }] }];
    expect(read('Invalid argument(s): `1` is not one of the supported values: gold, silver', "  level: ▲$enumDecode(_$LevelEnumMap, json['level']),")).toEqual(quote);
    expect(read('FormatException: Invalid double\ntext', "  return double.▲parse(json['price'].toString());")).toEqual(quote);
  });

  it('a text that ends too early, shown or only counted', () => {
    const text = '{"resilienceCheck": [1, 2,';
    const all = [ex('bad', '/bad', -30, -20, text), ex('other', '/other', -9, -5, '{"resilienceCheck": [1, 2]'), ex('whole', '/whole', -9, -5, JSON.stringify({ a: 'x'.repeat(18) }))];
    expect(all[2].responseBody!.text).toHaveLength(26);
    const quote = [{ exchangeId: 'bad', confidence: 'likely', evidence: [{ kind: 'quote' }] }];
    expect(link(err(`FormatException: Unexpected end of input (at character 27)\n${text}\n${' '.repeat(26)}^\n`), all)).toEqual(quote);
    const counted = (n: number) => err(`DioException [unknown]: null\nError: FormatException: Unexpected end of input (at offset ${n})`);
    // `other` ends after 26 bytes as well and is as broken: only the time can tell them apart, and it is too close
    expect(brief(link(counted(26), all)).sort()).toEqual(['possible bad', 'possible other']);
    expect(link(counted(26), [all[0], all[2]])).toEqual(quote);
    expect(link(counted(25), all)).toEqual([]);
    // bytes, not characters
    expect(brief(link(counted(13), [ex('a', '/a', -9, -5, '{"n":"سارة'), ex('b', '/b', -9, -5, '{"n":"sarah",')]))).toEqual(['likely b']);
    expect(brief(link(counted(14), [ex('a', '/a', -9, -5, '{"n":"سارة')]))).toEqual(['likely a']);
    expect(brief(link(counted(0), [ex('a', '/a', -9, -5, '')]))).toEqual(['possible a']); // many answers have no body
  });
});

describe('status, address and duration', () => {
  const DIO = (status: number) => `DioException [bad response]: This exception was thrown because the response has a status code of ${status} and RequestOptions.validateStatus was configured to throw for this status code.`;

  it('finds the status the error names', () => {
    const all = [ex('ok', '/a', -8, -4, {}), ex('nf', '/b', -9, -5, {}, failed(404)), ex('old', '/c', -9000, -8000, {}, failed(404))];
    expect(link(err(DIO(404)), all)).toEqual([{ exchangeId: 'nf', confidence: 'likely', evidence: [{ kind: 'http', detail: 'status', status: 404 }] }]);
    expect(link(err(DIO(500)), all)).toEqual([]);
    expect(brief(link(err('Exception: Request failed with status: 404.'), all))).toEqual(['likely nf']);
    // "code: 404" may be anything: only together with the function
    expect(brief(link(err('AppError(code: 404)'), all))).toEqual(['possible nf']);
    expect(brief(link(err('AppError(code: 404)', undefined, 'Api.b'), [{ ...all[1], ...from('Api.b') }]))).toEqual(['likely nf']);
  });

  it('does not choose between two answers with that status', () => {
    const two = [ex('a', '/a', -30, -20, {}, failed(404)), ex('b', '/b', -20, -10, {}, failed(404))];
    expect(brief(link(err(DIO(404)), two))).toEqual(['possible b', 'possible a']);
    // two of one endpoint: the later one
    expect(brief(link(err(DIO(404)), [ex('1', '/users/1', -30, -20, {}, failed(404)), ex('2', '/users/2', -20, -10, {}, failed(404))]))).toEqual(['likely 2']);
    // the error follows its answer at once
    expect(brief(link(err(DIO(404)), [ex('a', '/a', -2000, -1900, {}, { ...failed(404), ...from('Api.a') }), ex('b', '/b', -20, -10, {}, failed(404))]))).toEqual(['likely b']);
  });

  it('finds the address', () => {
    const reset = ex('r', '/a?x=1', -50, -4, '', { status: undefined, state: 'error', error: 'aborted' });
    const e = err('ClientException: Connection closed before full header was received, uri=https://api.test/a?x=1');
    expect(link(e, [reset, ex('ok', '/a?x=2', -8, -4, {})])).toEqual([{ exchangeId: 'r', confidence: 'likely', evidence: [{ kind: 'http', detail: 'url' }] }]);
    expect(brief(link(err('HttpException: x, uri = https://API.test:443/a?x=1'), [reset]))).toEqual(['likely r']);
    // the same address answered well long ago: that wasn't it
    expect(link(e, [ex('ok', '/a?x=1', -9000, -8000, {})])).toEqual([]);
    const socket = 'SocketException: Connection refused (OS Error: Connection refused, errno = 61), address = api.test, port = 443';
    expect(brief(link(err(socket), [reset]))).toEqual(['possible r']);
    expect(link(err(socket), [ex('ok', '/a', -8, -4, {})])).toEqual([]);
    expect(link(err(socket.replace('443', '8080')), [reset])).toEqual([]);
    expect(link(err('SocketException: x, address = , port = '), [reset])).toEqual([]);
    expect(brief(link(err("DioException [connection error]: The connection errored: Failed host lookup: 'api.test'", undefined, 'Api.a'), [{ ...reset, ...from('Api.a') }]))).toEqual(['likely r']);
  });

  it('finds the request the app gave up on', () => {
    const e = err('TimeoutException after 0:00:10.000000: Future not completed');
    const open = (id: string, path: string, start: number): Exchange => ({ ...ex(id, path, start, 0, ''), state: 'pending', durationMs: undefined, status: undefined, responseBody: undefined });
    expect(link(e, [open('a', '/slow', -9950), open('b', '/x', -3000), ex('c', '/y', -10_000, -9000, {})])).toEqual([{ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'http', detail: 'timeout' }] }]);
    expect(brief(link(e, [ex('late', '/slow', -10_000, 5000, {})]))).toEqual(['likely late']); // answered by now
    const receive = err('DioException [receive timeout]: The request took longer than 0:00:10.000000 to receive data. It was aborted.');
    expect(brief(link(receive, [ex('a', '/slow', -10_030, -20, '', { state: 'error', status: undefined })]))).toEqual(['likely a']);
    // a server that is down: which of them it was, nobody can say
    expect(brief(link(e, [open('a', '/a', -10_000), open('b', '/b', -9990)]))).toEqual(['possible b', 'possible a']);
    // hardly any wait: whatever failed or is open just now has lasted that long
    const reset = ex('b', '/b', -10, -1, '', { state: 'error', status: undefined });
    expect(brief(link(err('TimeoutException after 0:00:00.500000'), [open('a', '/a', -520), reset]))).toEqual(['likely a']);
    for (const s of ['00.000000', '00.020000', '00.100000']) expect([s, brief(link(err(`TimeoutException after 0:00:${s}`), [open('a', '/a', -110)]))]).toEqual([s, ['possible a']]);
    expect(brief(link(err('TimeoutException after 0:00:00.000000'), [reset]))).toEqual(['possible b']);
    // answered in time: something else timed out
    expect(link(e, [ex('a', '/slow', -10_000, -300, {})])).toEqual([]);
  });

  it("links the cookbook's `throw Exception('Failed to load album')` to the failed answer of that function", () => {
    const e = err('Exception: Failed to load album', undefined, 'fetchAlbum');
    const all = [ex('ok', '/albums/1', -300, -200, {}, from('fetchAlbum')), ex('bad', '/albums/2', -90, -5, {}, { ...failed(404), ...from('fetchAlbum') })];
    expect(link(e, all)).toEqual([{ exchangeId: 'bad', confidence: 'likely', evidence: [{ kind: 'call', fn: 'fetchAlbum' }, { kind: 'http', detail: 'status', status: 404 }] }]);
    // an error page read as if it were a user
    expect(link(err(NULL_STRING, NAME, 'Api.user'), [ex('a', '/users/9', -9, -5, { error: 'gone' }, { ...failed(404), ...from('Api.user') })])[0]).toMatchObject({ confidence: 'likely', evidence: [{ kind: 'call' }, { kind: 'http', status: 404 }] });
    // another function's failure, or one of long ago, is no reason
    expect(brief(link(e, [{ ...all[1], ...from('fetchOther') }]))).toEqual([]);
    expect(brief(link(e, [{ ...all[1], durationMs: 10, startedAt: T - 5000 }]))).toEqual(['possible bad']);
    // and a caller of both says nothing about which
    expect(brief(link(err('Bad state: x', undefined, 'HomePage.load'), [{ ...all[1], ...from('fetchAlbum', 'HomePage.load') }]))).toEqual(['possible bad']);
  });
});

describe('no false links', () => {
  it('says nothing without evidence, however close in time', () => {
    const near = [ex('a', '/a', -9, -1, user()), ex('b', '/b', -8, -1, { x: null })];
    for (const m of ['Bad state: No selected tab', 'A RenderFlex overflowed by 200 pixels on the right.', "LateInitializationError: Field 'token' has not been initialized.", 'setState() called after dispose()', '']) expect([m, link(err(m, ['page.dart', 40, 'return']), near)]).toEqual([m, []]);
  });

  it('is at best possible for the same function, nothing for the same class', () => {
    const e = err('Bad state: No selected tab', undefined, 'HomePage.build.<anonymous closure>');
    expect(link(e, [ex('a', '/a', -9, -1, {}, from('Api.a', 'HomePage.build'))])).toEqual([{ exchangeId: 'a', confidence: 'possible', evidence: [{ kind: 'call', fn: 'HomePage.build' }] }]);
    expect(link(e, [ex('a', '/a', -9, -1, {}, from('Api.a', 'HomePage.load'))])).toEqual([]);
    // Everything runs below main(); that it is in both stacks says nothing.
    expect(link(err('Bad state: x', undefined, 'main'), [ex('a', '/a', -9, -1, {}, from('Api.a', 'main'))])).toEqual([]);
    expect(brief(link(err('Bad state: x', undefined, 'main'), [ex('a', '/a', -9, -1, {}, from('main'))]))).toEqual(['possible a']);
  });

  it('takes no answer whose value is fine', () => {
    // same function, but the name is there
    expect(link(err(NULL_STRING, NAME, 'Api.user'), [ex('a', '/users/1', -9, -5, user(), from('Api.user'))])).toEqual([]);
    // the JSON came from a file, and another answer has a null name in an object of another kind
    expect(link(err(NULL_STRING, NAME), [ex('a', '/me', -9, -5, { label: { name: null, color: 'red' } })])).toEqual([]);
    // a body with an error in it is not JSON for the app either
    expect(link(err(NULL_STRING, NAME), [ex('a', '/users/1', -9, -5, `${JSON.stringify(user({ name: null }))},`)])).toEqual([]);
  });

  it('does not blame a response for a field every class has', () => {
    const e = err('Null check operator used on a null value', ['page.dart', 20, '!']);
    expect(link(e, [ex('a', '/a', -9, -5, { data: null }), ex('b', '/b', -9, -5, '')])).toEqual([]);
    expect(brief(link(err('Null check operator used on a null value', ['page.dart', 20, '!'], 'Api.a'), [ex('a', '/a', -9, -5, { data: null }, from('Api.a'))]))).toEqual(['possible a']);
    expect(link(err('Null check operator used on a null value', ['page.dart', 30, '!']), [ex('a', '/a', -9, -5, { items: [], error: null })])).toEqual([]);
  });

  it('does not blame a response for lacking what is no part of it', () => {
    // widget.selected! : no response has it
    expect(brief(link(err('Null check operator used on a null value', ['page.dart', 40, '!'], 'Api.a'), [ex('a', '/a', -9, -5, user(), from('Api.a'))]))).toEqual(['possible a']);
    // args['id']: route arguments, read in the function that sends the request
    const args = link(err("type 'Null' is not a subtype of type 'int' in type cast", ['page.dart', 50, 'as int'], 'Api.a'), [ex('a', '/a', -9, -5, { total: 1 }, from('Api.a'))]);
    expect(brief(args)).toEqual(['possible a']);
    expect(args[0].evidence).toEqual([{ kind: 'call', fn: 'Api.a' }, { kind: 'value', path: 'id', expected: 'int', actual: 'missing' }]);
  });

  it('does not choose between two endpoints that explain it equally well', () => {
    const e = err('Null check operator used on a null value', ['page.dart', 10, '!']);
    const two = [ex('a', '/profile', -5000, -4900, { city: null }), ex('b', '/shops', -200, -100, { shops: [{ city: null }] })];
    expect(brief(link(e, two))).toEqual(['possible b', 'possible a']); // a build comes any time later: that b is newer proves nothing
    expect(brief(link(e, two.slice(0, 1)))).toEqual(['likely a']);
    const three = ['/a', '/b', '/c', '/d'].map((p, i) => ex(p, p, -100 + i, -50 + i, { city: null }));
    expect(link(e, three)).toHaveLength(3);
    // but the function in the stack decides
    expect(brief(link(err('Null check operator used on a null value', ['page.dart', 10, '!'], 'Api.a'), [{ ...two[0], ...from('Api.a') }, two[1]]))).toEqual(['likely a']);
  });

  it('tells GraphQL operations apart', () => {
    const gql = (id: string, operationName: string, end: number) => ex(id, '/graphql', end - 10, end, { data: { user: user({ name: null }) } }, { method: 'POST', graphql: { operationName } as Exchange['graphql'] });
    expect(brief(link(err(NULL_STRING, NAME), [gql('a', 'Me', -20), gql('b', 'Friends', -10)]))).toEqual(['possible b', 'possible a']);
    expect(brief(link(err(NULL_STRING, NAME), [gql('a', 'Me', -20), gql('b', 'Me', -10)]))).toEqual(['likely b']);
  });
});

describe('candidates', () => {
  const bad = user({ name: null });
  const e = err(NULL_STRING, NAME);

  it('are the app’s own requests, answered before the error and at most 2 minutes ago', () => {
    const cases: [Exchange, boolean][] = [
      [ex('a', '/a', -120_010, -119_990, bad), true],
      [ex('a', '/a', -120_100, -120_010, bad), false],
      [ex('a', '/a', -10, 30, bad), true], // the host notes the end a moment after the app has it
      [ex('a', '/a', -10, 80, bad), false],
      [ex('a', '/a', 1, 5, bad), false],
      [ex('a', '/a', -10, -5, bad, { state: 'pending' }), false],
      [ex('a', '/a', -10, -5, bad, { state: 'paused-response' }), false],
      [ex('a', '/a', -10, -5, bad, { state: 'mocked' }), true],
      [ex('a', '/a', -10, -5, bad, { initiator: 'agent' }), false],
      [ex('a', '/a', -10, -5, bad, { initiator: 'editor' }), false],
      [ex('a', '/a', -10, -5, bad, { browserInternal: true }), false],
      [ex('a', '/a', -10, -5, bad, { kind: 'tunnel' }), false],
      [ex('a', '/a', -10, -5, bad, { responseBody: { text: Buffer.from(JSON.stringify(bad)).toString('base64'), encoding: 'base64' } }), false],
      [ex('a', '/a', -10, -5, bad, { responseBody: { text: JSON.stringify([bad, bad]).slice(0, -20), encoding: 'utf8', truncated: true } }), true],
      [ex('a', '/a', -10, -5, JSON.stringify(bad) + ' '.repeat(1024 * 1024)), false],
    ];
    for (const [x, linked] of cases) expect([x.state, x.kind, x.startedAt - T, link(e, [x]).length > 0]).toEqual([x.state, x.kind, x.startedAt - T, linked]);
  });

  it('are streams too, by their function only', () => {
    const ws = ex('ws', 'wss://api.test/live', -60_000, 0, bad, { kind: 'websocket', state: 'completed', durationMs: undefined, status: 101, frames: [{ dir: 'receive', at: T - 5, kind: 'text', text: JSON.stringify(bad), size: 9 }, { dir: 'receive', at: T + 5, kind: 'text', size: 1 }] });
    const grpc = ex('grpc', 'https://api.test/shop.Cart/Get', -30, -10, bad, { kind: 'grpc', method: 'POST' });
    const sse = ex('sse', '/events', -60_000, 60_000, bad, { kind: 'sse', state: 'pending', frames: [{ dir: 'receive', at: T - 5, kind: 'event', text: 'x', size: 1 }] });
    expect(link(e, [ws, grpc, sse])).toEqual([]);
    for (const x of [ws, grpc, sse]) expect(brief(link(err('Bad state: x', undefined, 'Api.listen'), [{ ...x, ...from('Api.listen') }]))).toEqual([`possible ${x.id}`]);
    expect(link(err('HTTP 404'), [{ ...grpc, status: 404 }])).toEqual([]);
  });

  it('may be any shape: nothing throws', () => {
    const odd = [null, undefined, 1, {}, { id: 'a' }, { id: 'a', url: 5, startedAt: T }, { id: 'b', url: 'not a url', startedAt: T - 5, source: { frames: 'x' } }, { id: 'c', url: 'x://', startedAt: T - 5, durationMs: -5, source: { appFrame: 9, frames: [null, {}] }, responseBody: { text: 5 }, frames: 7, kind: 'websocket' }];
    for (const m of [NULL_STRING, 'x, uri=http://%', "Failed host lookup: 'x'", 'TimeoutException after 0:00:01.0', 'FormatException: x (at character 9)\nabc\n^', 'status 404', 'Bad state: No element']) {
      expect(() => link(err(m, NAME, 'Api.user'), odd as unknown as Exchange[])).not.toThrow();
    }
    expect(link({ at: T, message: NULL_STRING, frames: [], appFrame: 3 }, [ex('a', '/a', -9, -5, bad)])).toEqual([]);
  });

  it('knows app code without a package list', () => {
    const x = ex('a', '/a', -9, -5, {}, from('Api.a'));
    expect(brief(link(err('Bad state: x', undefined, 'Api.a'), [x], []))).toEqual(['possible a']);
    const dio: Partial<Exchange> = { source: { appFrame: 0, frames: [{ fn: 'DioMixin.fetch', uri: 'package:dio/src/dio_mixin.dart' }] } };
    const inDio: LinkInput = { at: T, message: 'x', frames: [{ fn: 'DioMixin.fetch', uri: 'package:dio/src/dio_mixin.dart' }] };
    expect(link(inDio, [ex('a', '/a', -9, -5, {}, dio)], [])).toEqual([]);
  });
});

describe('time', () => {
  it('takes at most 20 ms per error', async () => {
    const e = err(NULL_STRING, NAME, 'Api.user');
    const list = (n: number, text: string) => JSON.stringify(Array.from({ length: n }, (_, i) => user({ id: i, bio: text })));
    const worlds: Record<string, Exchange[]> = {
      '200 of 1 MB': Array.from({ length: 200 }, (_, i) => ex(`${i}`, `/users/${i}/x`, -1000 + i, -999 + i, list(7000, 'x'.repeat(60)).slice(0, 1024 * 1024 - 5), { ...from('Api.user'), responseBody: undefined })),
      '5000 small': Array.from({ length: 5000 }, (_, i) => ex(`${i}`, `/users/${i}`, -5000 + i, -4999 + i, user(), from('Api.user', 'Page.load', 'main'))),
      '200 of numbers': Array.from({ length: 200 }, (_, i) => ex(`${i}`, `/n/${i}`, -1000 + i, -999 + i, `{"name":"a","n":[${'1,'.repeat(100_000)}1]}`)),
      '200 without the key': Array.from({ length: 200 }, (_, i) => ex(`${i}`, `/n/${i}`, -1000 + i, -999 + i, `{"n":[${'1,'.repeat(400_000)}1]}`)),
      '200 of escapes': Array.from({ length: 200 }, (_, i) => ex(`${i}`, `/n/${i}`, -1000 + i, -999 + i, `{"id":1,"address":2,"n":"${'\\"'.repeat(400_000)}"}`)),
    };
    const big = list(7000, 'x'.repeat(60)).slice(0, 1024 * 1024 - 5);
    for (const x of worlds['200 of 1 MB']) x.responseBody = { text: big, encoding: 'utf8', truncated: true };
    for (const [name, all] of Object.entries(worlds)) {
      const ms = await bestOf(() => void link(e, all), 5);
      expect([name, ms < 20 * TIME_SCALE]).toEqual([name, true]);
    }
    // REVIEW-18 #2: what a server can make of the text search. The bodies differ, as separate answers do.
    const MB = 1024 * 1024 - 300;
    const bodies = (n: number, text: string, extra: Partial<Exchange> = {}) => Array.from({ length: n }, (_, i) => ex(`${i}`, `/q/${i}/x`, -1000 + i, -999 + i, Buffer.from(`${text}#${i}`).toString(), extra));
    const quote = (place: string, text: string) => err(`FormatException: Unexpected character (at ${place})\n${text}\n^`);
    const hostile: [string, LinkInput, Exchange[]][] = [
      ['line breaks', quote(`line ${MB + 1}, character 1`, '#zz'), bodies(200, '\n'.repeat(MB))],
      ['short lines', quote(`line ${MB / 4}, character 1`, '#zz'), bodies(200, 'ab\n'.repeat(MB / 3))],
      ['one long line', quote('character 100', `...${'a'.repeat(71)}b...`), bodies(200, 'a'.repeat(MB))],
      ['a needle that almost fits', quote('character 5', `b${'a'.repeat(70)}`), bodies(200, 'a'.repeat(MB))],
      ['bytes of a body cut off', err(`FormatException: Unexpected end of input (at offset ${MB + 8})`), Array.from({ length: 200 }, (_, i) => ex(`${i}`, `/q/${i}/x`, -1000 + i, -999 + i, `[${'1,'.repeat((MB + 6) / 2)}1`))],
      ['blanks', quote('character 1', ''), bodies(200, ' '.repeat(MB))],
      ['blanks, any error', err('Exception: something else went wrong'), bodies(200, ' '.repeat(MB))],
      ['blanks before a key', e, bodies(200, `${'\n'.repeat(MB)}"name":`)],
      ['strings of failed answers', err(`Exception: ${'a'.repeat(1980)}`), bodies(200, `["${`${'a'.repeat(9)}b","`.repeat(4500)}"]`, failed(500))],
      ['objects without the key', err(NULL_STRING, NAME, 'Api.user'), bodies(200, `${'{"kkkkkkkkkkkkkkkkkkkk":'.repeat(11)}[${'{"zz":1},'.repeat(5000)}1]${'}'.repeat(11)}`, from('Api.user'))],
    ];
    for (const [name, error, all] of hostile) {
      const ms = await bestOf(() => void link(error, all), 5);
      expect([name, ms < 20 * TIME_SCALE ? 'in time' : ms]).toEqual([name, 'in time']);
    }
    // …and still finds the place in a real, long, indented one
    const pretty = `${JSON.stringify(Array.from({ length: 5000 }, (_, i) => user({ id: i })), null, 2).slice(0, -1)}x`;
    const lines = pretty.split('\n').length;
    expect(brief(link(quote(`line ${lines}, character 1`, 'x'), [ex('a', '/a', -9, -5, pretty)]))).toEqual(['possible a']);
    expect(brief(link(quote(`line ${lines - 3}, character 7`, pretty.split('\n')[lines - 4]), [ex('a', '/a', -9, -5, pretty)]))).toEqual(['likely a']);
    await expectWithin(() => void link(err('x'.repeat(2000)), worlds['200 of 1 MB']), 20);
  });
});
