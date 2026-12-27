// The value an error is about: the key in the source line, and its place in a JSON body.
import { describe, expect, it } from 'vitest';
import { spellings, subjectAt, type Subject, type SubjectKind } from '../../src/errors/expression';
import { MAX_VALUES, oddItem, rootType, scanKey, walkJson, type Budget, type KeyQuery } from '../../src/errors/json';
import type { JsonType } from '../../src/errors/message';
import { bestOf, expectWithin, TIME_SCALE } from './timing';

/** `code` with ▲ right before the character Dart's column points at (columns measured with Dart 3.14.4). */
function at(code: string, kind?: SubjectKind): Partial<Subject> | undefined {
  const lines = code.split('\n');
  const own = lines.findIndex((l) => l.includes('▲'));
  const column = lines[own].indexOf('▲') + 1;
  lines[own] = lines[own].replace('▲', '');
  return subjectAt((o) => lines[own + o], column, kind);
}
const key = (name: string, more: Partial<Subject> = {}) => ({ names: [name], literal: true, item: false, siblings: [], ...more });

describe('the key an error points at', () => {
  it('reads casts and implicit casts', () => {
    expect(at("  final x = json['n'] ▲as String;")).toEqual(key('n'));
    expect(at('  final x = json["n"] ▲as String;')).toEqual(key('n'));
    expect(at("  String ▲x = json['n'];")).toEqual(key('n'));
    expect(at("  String ▲x = json['n'] ?? '';")).toEqual(key('n'));
    expect(at("  f(json['n'] ▲?? '');")).toEqual(key('n'));
    expect(at("  f(json▲['n']);")).toEqual(key('n'));
    expect(at("  g(name: m▲['n'], o: m['o']);")).toEqual(key('n', { siblings: ['o'] }));
    expect(at("      id: json['id'] as int, name: json['name'] ▲as String,")).toEqual(key('name', { siblings: ['id'] }));
    expect(at("  for (final e in json▲['n']) print(e);")).toEqual(key('n'));
    expect(at("  DateTime.parse(json▲['n']);")).toEqual(key('n'));
    expect(at("  s += json▲['price'];")).toEqual(key('price'));
    expect(at("  final x = (json['n']) ▲as String;")).toEqual(key('n'));
    expect(at("  final x = json['n']! ▲as String;")).toEqual(key('n'));
  });

  it('reads nested keys', () => {
    expect(at("  (json['address'] as Map<String, dynamic>?)?['city'] ▲as String")).toEqual(key('city', { parent: ['address'] }));
    expect(at("  (json['address'] ▲as Map<String, dynamic>)['city'] as String")).toEqual(key('address'));
    expect(at("  json['address']['city'] ▲as String")).toEqual(key('city', { parent: ['address'] }));
    expect(at("  json['data'][0]['name'] ▲as String")).toEqual(key('name', { parent: ['data'] }));
    // called on null: what stands before is null
    expect(at("  print(json['address']▲['city']);", 'receiver')).toEqual(key('address'));
    expect(at("  print(json['n'].▲length);", 'receiver')).toEqual(key('n'));
    expect(at("  print(json['n'] ▲+ 1);", 'receiver')).toEqual(key('n'));
  });

  it('reads lists and their items', () => {
    const item = key('tags', { item: true });
    expect(at("  (json['tags'] as List).map((e) => e ▲as String).toList()")).toEqual(item);
    expect(at("  (json['tags'] as List<dynamic>?)?.map<String>((e) => e ▲as String)")).toEqual(item);
    expect(at("  print(▲List<String>.from(json['tags']));")).toEqual(item);
    expect(at("  json['tags'][0] ▲as String")).toEqual({ ...item, indexed: true });
    expect(at("  print(json['tags'][0]▲['x']);", 'receiver')).toEqual({ ...item, indexed: true });
    expect(at("  json['tags'].first ▲as String")).toEqual(item);
    expect(at("  for (final e in (json['tags'] as List)) { final String ▲s = e; }")).toEqual(item);
    expect(at("      tags: (json['tags'] as List<dynamic>)\n          .map((e) => e ▲as String)\n          .toList(),")).toEqual(item);
  });

  it("reads what stands after a `!` in front, and what `toString()` was called on", () => {
    for (const code of ["  if (▲!json['on']) return;", "  return ▲!json['on'];", "  final x = a && ▲!json['on'];", "  f(() => ▲!json['on'], json['b']);", "  return ▲!(json['on']);"]) expect([code, at(code)?.names]).toEqual([code, ['on']]);
    expect(at("  if (▲!json['flags']['on']) return;")).toEqual(key('on', { parent: ['flags'] }));
    expect(at("  if (▲!(json['flags'] as Map)['on']) return;")).toEqual(key('on', { parent: ['flags'] }));
    expect(at("  f(json['n']▲!.length, json['on']);")).toEqual(key('n', { siblings: ['on'] })); // behind it: a null check
    expect(at("  num.▲parse(json['n'].toString());")).toEqual(key('n'));
    for (const code of ["  num.▲parse(json['n'].toString(2));", '  num.▲parse(toString());', '  ▲!', '  if (▲!', '  if (▲![', '  if (▲!(']) expect([code, at(code)?.names ?? []]).toEqual([code, []]);
  });

  it('reads generated code of json_serializable and freezed', () => {
    const file = (line: string) => `_$UserImpl _$$UserImplFromJson(Map<String, dynamic> json) => _$UserImpl(\n      id: (json['id'] as num).toInt(),\n${line}\n      address: Address.fromJson(json['address'] as Map<String, dynamic>),\n    );\n\nMap<String, dynamic> _$$UserImplToJson(_$UserImpl instance) =>\n    <String, dynamic>{'other': json['other']};`;
    expect(at(file("      name: json['name'] ▲as String,"))).toEqual(key('name', { siblings: ['id', 'address'] }));
    expect(at(file("      at: DateTime.▲parse(json['created_at'] as String),"))).toEqual(key('created_at', { siblings: ['id', 'address'] }));
    expect(at(file("      level: ▲$enumDecode(_$LevelEnumMap, json['level']),"))).toEqual(key('level', { siblings: ['id', 'address'] }));
    const checked = "User _$UserFromJson(Map<String, dynamic> json) =>\n    $checkedCreate('User', json, ($checkedConvert) {\n      final val = User(\n        $checkedConvert('id', (v) => (v as num).toInt()),\n        $checkedConvert('name', (v) => v ▲as String),\n        $checkedConvert(\n            'tags',\n            (v) => (v as List<dynamic>).map((e) => e as String).toList()),\n      );\n      return val;\n    });";
    expect(at(checked)).toEqual(key('name', { siblings: ['id', 'tags'] }));
    expect(at(checked.replace('▲', '').replace('e as String', 'e ▲as String'))).toEqual(key('tags', { item: true, siblings: ['id', 'name'] }));
  });

  it('reads fields used later', () => {
    const field = (names: string[], more: Partial<Subject> = {}) => ({ names, literal: false, item: false, siblings: [], ...more });
    expect(at('  Text(user.city▲!)')?.names).toContain('city');
    expect(at('  print(u.a!.createdAt▲!.year);')).toEqual(field(['createdAt', 'created_at', 'created-at', 'createdat', 'CreatedAt']));
    expect(at('  items▲!.first')).toEqual(field(['items', 'Items'], { document: 'maybe' }));
    expect(at('  list.map((e) => e ▲as String)')).toEqual(field(['list', 'List'], { item: true, document: 'maybe', generic: true }));
    expect(at('  load((user) => user▲!)')?.names).toEqual([]);
    expect(at('  Text(snap.data▲!.name)')).toEqual(field(['data', 'Data'], { generic: true, document: 'maybe' }));
    expect(at("  widget.items!.▲first['x']", 'receiver')).toEqual(field(['items', 'Items']));
    expect(spellings('_userID')).toEqual(['userID', 'user_id', 'user-id', 'userid', 'UserID']);
  });

  it('says nothing about code it does not understand', () => {
    for (const code of ["  final x = foo(json['id'], ab ▲as String);", "  String ▲x = json['a'] ?? json['b'];", "  String ▲x = ok ? json['a'] : json['b'];", "  f(json['a'] ?? json['b'], (json['a'] ?? json['b']) ▲as String)", "  json['pre$x'] ▲as String", '  json[name] ▲as String', "  load(json['id']) ▲as String", '  ▲', "▲  json['n'] as String", '  [] ▲as String', '  )]}▲!']) {
      expect([code, at(code)?.names ?? []]).toEqual([code, []]);
    }
    expect(subjectAt(() => undefined, 3)).toBeUndefined();
    expect(subjectAt(() => 'x', 3)).toBeUndefined();
    expect(subjectAt(() => 'x', -1)).toBeUndefined();
  });

  it('takes other keys only from the same object and the same function', () => {
    const code = (own: string) => `class A {\n  factory A.a(Map m) {\n    m['before'];\n  }\n  factory A.fromJson(Map<String, dynamic> json) {\n    final p = json['one'], q = args['tab'];\n${own}\n    // json['comment']\n    return A(json['two'], json['one']);\n  }\n  A.b(Map json) : x = json['after'];\n}`;
    expect(at(code("    json['name'] ▲as String;"))).toEqual(key('name', { siblings: ['one', 'two'] }));
    expect(at(code("    args['id'] ▲as String;"))).toEqual(key('id', { siblings: ['tab'] }));
    // one member on one line: only itself
    expect(at("  factory A.a(Map json) => A(json['x']);\n  factory A.b(Map json) => A(json['y'], json▲['z']);")).toEqual(key('z', { siblings: ['y'] }));
  });

  it('is fast on long and odd lines', async () => {
    await expectWithin(() => {
      for (const unit of ['!', '!(', '!a[0]', '.toString()', '(', ')', '[', "'", '"', "json['a']", '((e) => e', '.map((e) => ', 'e as ', '<', '>', '$checkedConvert(', 'x.', '? ']) {
        const line = unit.repeat(1000).slice(0, 990);
        for (const c of [1, 500, 989]) subjectAt(() => line, c);
      }
    }, 400);
  });
});

// ------------------------------------------------------------------ JSON

const plenty = (): Budget => ({ chars: 1e9, values: 1e9 });
const is = (...types: JsonType[]): KeyQuery['wrong'] => (t) => types.includes(t);
const ask = (body: unknown, q: Partial<KeyQuery>, budget = plenty()) =>
  scanKey(typeof body === 'string' ? body : JSON.stringify(body), { names: ['name'], siblings: [], missing: false, wrong: is('Null'), ...q }, budget);

describe('a key in a JSON body', () => {
  it('finds the wrong value and says where', () => {
    expect(ask({ name: null }, {})).toEqual({ present: false, end: 'complete', wrong: { path: 'name', type: 'Null', shape: true } });
    expect(ask({ users: [{ name: 'a' }, { name: 'b' }, { name: null }, { name: null }] }, {}).wrong?.path).toBe('users[2].name');
    expect(ask([[{ a: { name: null } }]], {}).wrong?.path).toBe('[0][0].a.name');
    expect(ask({ name: 'a' }, {})).toEqual({ present: true, end: 'complete' });
    expect(ask({ other: null }, {})).toEqual({ present: false, end: 'complete' });
    expect(ask({ tags: ['a', 5, 6] }, { names: ['tags'], item: true, wrong: is('int') }).wrong?.path).toBe('tags[1]');
    expect(ask({ tags: [['a'], {}] }, { names: ['tags'], item: true, wrong: is('Map') }).wrong?.path).toBe('tags[1]');
    expect(ask({ tags: ['a'] }, { names: ['tags'], item: true, wrong: is('int') })).toEqual({ present: true, end: 'complete' });
    expect(ask({ created_at: null }, { names: spellings('createdAt') }).wrong?.path).toBe('created_at');
    // `json['tags'][0]` of a Map is null; `for (final t in json['tags'])` of a Map is another error
    expect(ask({ tags: {} }, { names: ['tags'], item: true, indexed: true }).wrong).toEqual({ path: 'tags', type: 'Map', shape: true, notList: true });
    expect(ask({ tags: {} }, { names: ['tags'], item: true }).wrong).toBeUndefined();
    expect(ask({ tags: {} }, { names: ['tags'], item: true, indexed: true, wrong: is('int') }).wrong).toBeUndefined();
    expect(ask({ tags: [null] }, { names: ['tags'], item: true, indexed: true }).wrong).toEqual({ path: 'tags[0]', type: 'Null', shape: true });
  });

  it('tells int from double as Dart does', () => {
    const type = (n: string) => (['int', 'double'] as const).find((t) => ask(`{"name":${n}}`, { wrong: is(t) }).wrong);
    expect(['12', '-0', '0', '9223372036854775807', '-9223372036854775808', '1234567890123456789'].map(type)).toEqual(Array(6).fill('int'));
    expect(['12.0', '1e3', '1E3', '9223372036854775808', '-9223372036854775809', '12345678901234567890'].map(type)).toEqual(Array(6).fill('double'));
  });

  it('looks under the right parent', () => {
    const body = { city: null, address: { city: 'Cairo' }, list: [{ city: null }] };
    expect(ask(body, { names: ['city'], parent: ['address'] })).toEqual({ present: true, end: 'complete' });
    expect(ask(body, { names: ['city'], parent: ['list'] }).wrong?.path).toBe('list[0].city');
    expect(ask(body, { names: ['city'], parent: ['other'] })).toEqual({ present: false, end: 'complete' });
  });

  it('knows the object by its other keys', () => {
    const q = { siblings: ['id', 'email', 'avatar', 'phone'] };
    expect(ask({ label: { name: null } }, q).wrong).toMatchObject({ shape: false });
    expect(ask({ x: { name: null }, user: { id: 1, email: 'a', avatar: 'b', name: null } }, q).wrong).toEqual({ path: 'user.name', type: 'Null', shape: true });
    expect(ask({ category: { id: 1, name: 'fine' } }, q).present).toBe(false);
  });

  it('counts a missing key only where the object is the one the code reads', () => {
    const q = { missing: true, siblings: ['id', 'email', 'avatar'] };
    expect(ask({ user: { id: 1, email: 'a' } }, q).missing).toEqual({ path: 'user.name', sure: 3 });
    expect(ask({ noise: 1 }, q).missing).toBeUndefined();
    expect(ask({ id: 1, title: 'x' }, q).missing).toBeUndefined();
    expect(ask({ id: 1 }, { missing: true, siblings: ['id'] }).missing).toEqual({ path: 'name', sure: 2 });
    expect(ask({ a: { b: 1 } }, { missing: true }).missing).toEqual({ path: 'name', sure: 1 });
    // the other items of the list have it
    expect(ask({ users: [{ name: 'a' }, { x: 1 }, { name: 'c' }] }, { missing: true }).missing).toEqual({ path: 'users[1].name', sure: 3 });
    expect(ask([{ name: 'a' }, { id: 1 }], {}).missing).toBeUndefined();
  });

  it('shows no key that is data', () => {
    expect(ask({ 'sara@example.com': { 4711: { name: null } } }, {}).wrong?.path).toBe('*.*.name');
    let deep: object = { name: null };
    for (let i = 0; i < 50; i++) deep = { ['k'.repeat(50)]: deep };
    const path = ask(deep, {}).wrong!.path;
    expect(path.length).toBeLessThanOrEqual(200);
    expect(path).toMatch(/^….*\.name$/);
  });

  it('reads JSON as strictly as jsonDecode', () => {
    const end = (text: string) => ask(text, {}).end;
    for (const ok of ['{}', '[]', ' [ ] ', '{"a":{},"b":[]}', '"x"', 'null', '-1.5e+3', '{"a\\"b":"c\\\\"}', '[1 , 2]\n']) expect([ok, end(ok)]).toEqual([ok, 'complete']);
    for (const bad of ['<html>', '{"a":1}}', '{"a":1,}', '[1,]', '[,]', '{,}', '{"a" 1}', '{a:1}', '[1 2]', '{"a":}', ']', 'nope', '{"a":1]', "{'a':1}", '{"a":1} x']) expect([bad, end(bad)]).toEqual([bad, 'invalid']);
    for (const cut of ['', '{', '{"a', '{"a"', '{"a":', '{"a":tr', '[1,', '[{"name":null},{"na', '"a\\"']) expect([cut, end(cut)]).toEqual([cut, 'cut']);
    expect(ask('[{"name":null},{"na', {}).wrong?.path).toBe('[0].name'); // a truncated body still shows what it holds
  });

  it('finds the odd item of a list', () => {
    expect(oddItem('[1, 2, "x", 3]', is('String'), plenty())).toEqual({ index: 2, type: 'String' });
    expect(oddItem('["x"]', is('String'), plenty())).toBeUndefined();
    expect(oddItem('[{"a":"x"}, 1]', is('String'), plenty())).toBeUndefined();
    expect(oddItem('{"a":[1,"x"]}', is('String'), plenty())).toBeUndefined();
    expect(['{}', ' [', 'null', '<p>', '12', '', ' '].map(rootType)).toEqual(['Map', 'List', 'Null', 'String', 'String', undefined, undefined]);
  });
});

describe('hostile bodies', () => {
  const MB = 1024 * 1024;
  it('are read in bounded time, without recursion and without prototype keys', async () => {
    const bodies = {
      nested: '['.repeat(MB),
      'nested objects': '{"name":'.repeat(MB / 8),
      closed: `${'['.repeat(MB / 2)}${']'.repeat(MB / 2)}`,
      keys: `{${Array.from({ length: 60_000 }, (_, i) => `"key${i}":${i}`).join()}}`,
      'one key': `{"${'k'.repeat(MB)}":1}`,
      'same key': `{${'"name":1,'.repeat(MB / 9)}"name":null}`,
      proto: `[${'{"__proto__":{"name":null},"constructor":{"prototype":{"x":1}}},'.repeat(10_000)}{}]`,
      escapes: `{"name":"${'\\"'.repeat(MB / 2)}"}`,
      backslashes: `{"name":"${'\\\\'.repeat(MB / 2)}"}`,
      spaces: `{${' '.repeat(MB)}}`,
      number: `[${'9'.repeat(MB)}]`,
      numbers: `[${'1,'.repeat(MB / 2)}1]`,
    };
    for (const [name, body] of Object.entries(bodies)) {
      const ms = await bestOf(() => void ask(body, { missing: true, siblings: ['id', 'name2'], parent: ['x'] }));
      expect([name, ms < 60 * TIME_SCALE]).toEqual([name, true]);
    }
    expect(ask(bodies.proto, {}).wrong?.path).toBe('[0].__proto__.name');
    expect(({} as { name?: unknown }).name).toBeUndefined();
  });

  it('are not read further than allowed', () => {
    let values = 0;
    const visit = { open: () => undefined, close: () => undefined, key: () => undefined, value: () => void values++ };
    expect(walkJson(`[${'1,'.repeat(MAX_VALUES * 2)}1]`, visit, plenty())).toBe('limit');
    expect(values).toBe(MAX_VALUES - 1);
    const budget = { chars: 1000, values: 1e9 };
    expect(ask(`[${'{"name":1},'.repeat(1000)}{"name":null}]`, {}, budget)).toEqual({ present: true, end: 'limit' });
    expect(budget.chars).toBeLessThanOrEqual(0);
  });
});
